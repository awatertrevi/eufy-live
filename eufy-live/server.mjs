// Live video of Eufy cameras for Home Assistant, only while somebody is watching.
//
// A camera is asked for its stream at the Eufy Security WS add-on when the first viewer opens it and
// told to stop when the last one leaves, which is what lets a battery camera go back to sleep. A
// HomeBase streams one camera at a time, so opening a second one on the same HomeBase takes over
// from the first. The H.264 or H.265 that arrives is turned into Motion JPEG, which every browser
// and Home Assistant's own camera proxy can pass on.
//
// A camera that eufy-clips records around the clock is different: its single RTSP slot belongs to
// that recorder, so the live view reads along with the segment being written instead.
import http from 'node:http';
import os from 'node:os';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import { readFileSync, watch } from 'node:fs';
import { join } from 'node:path';
import { cardCameras, load } from './config.mjs';

/** The version is the add-on's, read from its manifest next to this file. */
const VERSION = (() => {
  try {
    return /^version:\s*"?([\d.]+)/m.exec(readFileSync(new URL('./config.yaml', import.meta.url), 'utf8'))[1];
  } catch {
    return '0';
  }
})();
let config;
try {
  config = load();
} catch (error) {
  console.error(error.message);
  process.exit(1);
}
// name → { name, title, serial, entity, station, battery, recorded }
const cameras = config.cameras;
// eufy-clips' data directory when it runs on this machine; otherwise it may be reachable at config.clips.url.
const clips = config.clips.dir;
// The last frame each camera showed, kept across restarts.
const state = config.state;
// Nothing may keep a battery camera awake unattended: a forgotten tab, a wall tablet, or Home Assistant's own
// detail window for the entity, which shows nothing but does read the stream. The card pauses itself after
// pause_after; this is the same bound for every other reader, a little later so the card's pause comes first.
const BATTERY_VIEW_MS = (config.pauseAfter + 30) * 1000;
// Also bounds a half-open connection or a camera that never finishes waking.
const SILENCE_MS = 14_000;
const BACKLOG_BYTES = 3 * 1024 * 1024;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
/** A camera runs on a battery until the settings or the camera itself say otherwise. */
const onBattery = camera => !camera.recorded && camera.battery !== false;

// ---------------------------------------------------------------------------------------------------
// Stills

let indexedAt;
let byDevice = new Map();

const seen = new Map();

/** The last live frame of a battery camera, as { at, jpeg }, from memory or from the previous run. */
async function lastLive(name) {
  if (!seen.has(name)) {
    const path = join(state, name + '.jpg');
    seen.set(name, await Promise.all([fs.stat(path), fs.readFile(path)])
      .then(([stat, jpeg]) => ({ at: stat.mtimeMs, jpeg }), () => undefined));
  }
  return seen.get(name);
}

const eventTime = event => Date.parse(event.start.replace(' ', 'T'));

/**
 * Where eufy-clips runs on another machine, its API stands in for its files:
 * the newest event of a camera and the newest thumbnail there is, asked for at most once a minute.
 */
const asked = new Map();
function clipsApi(serial) {
  const cached = asked.get(serial);
  if (cached && Date.now() - cached.at < 60_000) return cached.answer;
  const { url, token } = config.clips;
  const get = path => fetch(`${url}/${path}${path.includes('?') ? '&' : '?'}token=${encodeURIComponent(token)}`,
    { signal: AbortSignal.timeout(8000) });
  const answer = (async () => {
    if (!token) return {};
    const list = await get(`api/events?device=${serial}&limit=5`).then(r => r.ok ? r.json() : Promise.reject(new Error(r.status)));
    const event = list[0] && { at: eventTime(list[0]), kinds: list[0].detections || [] };
    for (const item of list) {
      const picture = await get(`api/events/${item.id}/thumb.jpg?v=2`);
      if (picture.ok) return { event, thumbnail: { at: eventTime(item), jpeg: Buffer.from(await picture.arrayBuffer()) } };
    }
    return { event };
  })().catch(error => {
    console.error(`${serial}: eufy-clips: ${error.message}`);
    return {};
  });
  asked.set(serial, { at: Date.now(), answer });
  return answer;
}

/** What eufy-clips last recorded for a camera, as { at, kinds }; kinds is empty for plain motion. */
async function lastEvent(serial) {
  if (!clips) return config.clips.url ? (await clipsApi(serial)).event : undefined;
  await eventThumbnail(serial);
  const event = byDevice.get(serial)?.[0];
  return event && { at: eventTime(event), kinds: event.detections || [] };
}

/** The newest event thumbnail eufy-clips has on disk, as { at, jpeg }: reading it never wakes a camera. */
async function eventThumbnail(serial) {
  if (!clips) return config.clips.url ? (await clipsApi(serial)).thumbnail : undefined;
  const index = join(clips, 'events.json');
  const { mtimeMs } = await fs.stat(index);
  if (mtimeMs !== indexedAt) {
    const events = JSON.parse(await fs.readFile(index, 'utf8'));
    const updated = new Map();
    for (const { serial: id } of cameras.values()) {
      updated.set(id, events.filter(e => e.device === id && /^[A-Z0-9]+-\d+$/.test(e.id))
        .sort((a, b) => b.start.localeCompare(a.start)));
    }
    byDevice = updated;
    indexedAt = mtimeMs;
  }
  for (const event of byDevice.get(serial) || []) {
    try {
      const jpeg = await fs.readFile(join(clips, 'cache', event.id + '.v2.jpg'));
      return { at: eventTime(event), jpeg };
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
}

/**
 * A still says what it is in a JPEG comment, so the overview can caption it without a second request
 * that might describe another picture: { at, source: recording | live | event, event, viewers }.
 */
function captioned(jpeg, caption) {
  const text = Buffer.from(JSON.stringify(caption));
  const head = Buffer.from([0xff, 0xfe, text.length + 2 >> 8, text.length + 2 & 255]);
  return Buffer.concat([jpeg.subarray(0, 2), head, text, jpeg.subarray(2)]);
}

let blank;

/** A camera nobody has watched yet and that has no event still gets a picture: an empty one. */
function placeholder() {
  blank ??= new Promise(resolve => {
    const child = spawn(config.ffmpeg, [
      '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=0x1c1e22:s=640x360',
      '-frames:v', '1', '-q:v', '5', '-f', 'mjpeg', 'pipe:1',
    ], { stdio: ['ignore', 'pipe', 'ignore'] });
    const out = [];
    child.stdout.on('data', chunk => out.push(chunk));
    child.on('error', () => resolve(undefined));
    child.on('close', () => resolve(out.length ? Buffer.concat(out) : undefined));
  });
  return blank;
}

const stills = new Map();

/** A wired camera is recording anyway, so its still is the newest keyframe of the archive. */
function recordedStill(serial) {
  const cached = stills.get(serial);
  if (cached && Date.now() - cached.at < 8000) return cached.jpeg;
  const jpeg = (async () => {
    const edge = await liveEdge(serial);
    if (!edge) return undefined;
    const data = await fs.readFile(edge.path);
    const video = [];
    createDemuxer()(data.subarray(edge.offset), part => video.push(part.data));
    return new Promise(resolve => {
      const child = spawn(config.ffmpeg, [
        '-hide_banner', '-loglevel', 'error', '-f', 'h264', '-i', 'pipe:0',
        '-frames:v', '1', '-vf', `scale=${config.width}:-2`, '-q:v', '5', '-f', 'mjpeg', 'pipe:1',
      ], { stdio: ['pipe', 'pipe', 'ignore'] });
      const out = [];
      child.stdout.on('data', chunk => out.push(chunk));
      child.on('error', () => resolve(undefined));
      child.on('close', () => resolve(out.length ? Buffer.concat(out) : undefined));
      child.stdin.on('error', () => {});
      child.stdin.end(Buffer.concat(video));
    });
  })().catch(error => {
    console.error(`${serial}: still: ${error.message}`);
  });
  stills.set(serial, { at: Date.now(), jpeg });
  return jpeg;
}

// ---------------------------------------------------------------------------------------------------
// Reading along with the recorder

const PACKET = 188;
const pad = n => String(n).padStart(2, '0');
/** The recorder names a segment after the local second it starts in: "20261213-143730.ts". */
const segmentName = date => `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-` +
  `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}.ts`;

/**
 * Just enough MPEG-TS to lift the H.264 out of a segment. Calls back per video packet with its
 * payload, whether it starts a frame, whether that frame is a keyframe, and the frame's clock.
 */
function createDemuxer() {
  let videoPid;
  return (buffer, each) => {
    for (let at = 0; at + PACKET <= buffer.length; at += PACKET) {
      if (buffer[at] !== 0x47) continue;
      const adaptation = buffer[at + 3] >> 4 & 3;
      if (!(adaptation & 1)) continue;
      const end = at + PACKET;
      let payload = at + 4;
      let key = false;
      if (adaptation & 2) {
        const length = buffer[at + 4];
        key = length > 0 && Boolean(buffer[at + 5] & 0x40);
        payload += 1 + length;
      }
      const pid = (buffer[at + 1] & 0x1f) << 8 | buffer[at + 2];
      const start = Boolean(buffer[at + 1] & 0x40) && payload + 14 <= end &&
        buffer.readUIntBE(payload, 3) === 1;
      let pts;
      if (start) {
        const stream = buffer[payload + 3];
        if (videoPid === undefined && stream >= 0xe0 && stream <= 0xef) videoPid = pid;
        if (pid !== videoPid) continue;
        if (buffer[payload + 7] & 0x80) {
          const b = buffer.subarray(payload + 9, payload + 14);
          pts = (b[0] >> 1 & 7) * 2 ** 30 + (b[1] << 22) + (b[2] >> 1 << 15) + (b[3] << 7) + (b[4] >> 1);
        }
        payload += 9 + buffer[payload + 8];
      } else if (pid !== videoPid) continue;
      if (payload < end) each({ at, start, key: start && key, pts, data: buffer.subarray(payload, end) });
    }
  };
}

/**
 * Where to start watching: the last keyframe the recorder has written. The archive directory holds
 * months of segments, so the two newest are found by name instead of by listing it.
 */
async function liveEdge(serial) {
  const dir = join(clips, 'segments', serial);
  const now = Date.now();
  const names = [];
  for (let s = -2; s < 75; s++) names.push(segmentName(new Date(now - s * 1000)));
  const found = (await Promise.all(names.map(async name => {
    try {
      const stat = await fs.stat(join(dir, name));
      return { name, mtimeMs: stat.mtimeMs };
    } catch {
      return undefined;
    }
  }))).filter(Boolean).slice(0, 2);
  let edge;
  let rate;
  for (const { name, mtimeMs } of found) {
    // A segment the recorder stopped writing has no present to show, only what was last seen.
    if (now - mtimeMs > 10_000) break;
    const path = join(dir, name);
    const data = await fs.readFile(path);
    let key;
    let frames = 0;
    let first;
    let last;
    createDemuxer()(data, part => {
      if (!part.start) return;
      if (part.key) key = part.at;
      if (part.pts === undefined) return;
      frames++;
      first ??= part.pts;
      last = part.pts;
    });
    if (!edge && key !== undefined) edge = { name, path, offset: key };
    if (frames > 20 && last > first && (!rate || frames > rate.frames)) {
      rate = { frames, fps: Math.round((frames - 1) * 90000 / (last - first)) };
    }
  }
  if (!edge) return undefined;
  return { ...edge, dir, newest: found[0].name, fps: rate?.fps || 15 };
}

function followRecording(serial, video, ended) {
  let closed = false;
  let next;
  let watcher;
  (async () => {
    // The recorder loses its camera now and then and is back within half a minute: wait for it.
    let edge;
    while (!closed && !(edge = await liveEdge(serial))) await sleep(1000);
    if (closed) return;
    let { name, offset } = edge;
    // On a segment boundary the newest file may not hold a keyframe yet.
    if (edge.newest > name) next = edge.newest;
    // Told about the next segment instead of looking for it: listing this directory takes too long.
    watcher = watch(edge.dir, (event, file) => {
      if (/^\d{8}-\d{6}\.ts$/.test(file || '') && file > name && (!next || file > next)) next = file;
    });
    watcher.on('error', () => ended('lost sight of the archive'));
    const demux = createDemuxer();
    const chunk = Buffer.alloc(512 * 1024);
    let handle = await fs.open(edge.path);
    let drained = false;
    try {
      while (!closed) {
        const { bytesRead } = await handle.read(chunk, 0, chunk.length, offset);
        const whole = bytesRead - bytesRead % PACKET;
        if (whole) {
          offset += whole;
          drained = false;
          const parts = [];
          demux(chunk.subarray(0, whole), part => parts.push(part.data));
          if (parts.length) video(Buffer.concat(parts), { fps: edge.fps, codec: 'h264', key: true });
        } else if (next && drained) {
          // This segment has been read to its end and the recorder has moved on.
          await handle.close();
          name = next;
          next = undefined;
          offset = 0;
          drained = false;
          handle = await fs.open(join(edge.dir, name));
        } else if (next) {
          // The tail of this segment may have landed after the read that came back empty.
          drained = true;
        } else {
          await sleep(40);
        }
      }
    } finally {
      await handle.close();
    }
  })().catch(error => ended('archive: ' + error.message));
  return {
    waking: () => false,
    close(done) {
      closed = true;
      watcher?.close();
      done();
    },
  };
}

// ---------------------------------------------------------------------------------------------------
// Waking a battery camera

function watchStation(serial, video, ended) {
  const socket = new WebSocket(config.eufyWs);
  let requested = false;
  let streaming = false;
  let closing;
  let closeTimer;
  const send = (command, params = {}) => socket.send(JSON.stringify({
    command, messageId: command, ...params,
  }));
  socket.addEventListener('error', () => ended('WebSocket error'));
  socket.addEventListener('close', ({ code }) => {
    clearTimeout(closeTimer);
    if (closing) closing();
    else ended('WebSocket closed ' + code);
  });
  socket.addEventListener('message', ({ data }) => {
    const message = JSON.parse(data);
    if (closing) {
      if (message.messageId === 'device.stop_livestream') socket.close();
      return;
    }
    if (message.type === 'version') {
      send('set_api_schema', { schemaVersion: 15 });
    } else if (message.type === 'result') {
      if (!message.success) return ended(`${message.messageId}: ${message.errorCode}`);
      if (message.messageId === 'set_api_schema') {
        requested = true;
        send('device.start_livestream', { serialNumber: serial });
      }
    } else if (message.event?.serialNumber === serial) {
      const event = message.event;
      if (event.event === 'livestream stopped') return ended('station ended stream');
      if (event.event !== 'livestream video data') {
        // What the station says while a camera wakes up (or fails to) is the only clue when no video follows.
        if (!streaming && event.event !== 'livestream audio data') {
          const { source, event: name, serialNumber, ...rest } = event;
          console.log(`${serial}: ${name} ${JSON.stringify(rest).slice(0, 160)}`);
        }
        return;
      }
      streaming = true;
      const frame = Buffer.from(event.buffer.data);
      const codec = event.metadata.videoCodec === 'H265' ? 'hevc' : 'h264';
      // Joining a stream somebody else started lands mid-GOP: wait for the parameter sets.
      const unit = frame.length > 4 && frame.readUInt32BE(0) === 1 ? frame[4] : undefined;
      const key = unit !== undefined && (codec === 'hevc' ? [32, 33].includes(unit >> 1 & 63) : (unit & 31) === 7);
      video(frame, { fps: event.metadata.videoFPS || 15, codec, key });
    }
  });
  return {
    // The station rejects a stop until the camera has actually started.
    waking: () => requested && !streaming,
    close(done) {
      closing = done;
      if (requested && socket.readyState === WebSocket.OPEN) {
        send('device.stop_livestream', { serialNumber: serial });
        closeTimer = setTimeout(() => socket.close(), 2000);
      } else if (socket.readyState === WebSocket.CLOSED) {
        done();
      } else {
        socket.close();
      }
    },
  };
}

const resetAt = new Map();

/**
 * A station's P2P session can stay "connected" while it no longer delivers anything: every command
 * then waits in the add-on's send queue until it ages out, hours later, and no camera wakes up.
 * Closing the session empties that queue and the next request connects afresh, so a camera that
 * gives no video has its station reconnected, at most once every two minutes.
 */
function reconnectStation(station) {
  if (Date.now() - (resetAt.get(station) || 0) < 120_000) return;
  resetAt.set(station, Date.now());
  const socket = new WebSocket(config.eufyWs);
  const steps = [
    ['set_api_schema', { schemaVersion: 15 }],
    ['station.disconnect', { serialNumber: station }],
    ['station.connect', { serialNumber: station }],
  ];
  const timer = setTimeout(() => socket.close(), 15000);
  const next = () => {
    const step = steps.shift();
    if (!step) return socket.close();
    socket.send(JSON.stringify({ command: step[0], messageId: step[0], ...step[1] }));
  };
  socket.addEventListener('message', ({ data }) => {
    const message = JSON.parse(data);
    if (message.type === 'version' || message.type === 'result') next();
  });
  socket.addEventListener('error', () => {});
  socket.addEventListener('close', () => clearTimeout(timer));
  console.log(`${station}: no video from this station, asked the add-on to reconnect it`);
}

// ---------------------------------------------------------------------------------------------------
// One camera being watched

function startEncoder({ fps, codec }, viewers, stop, keep, count) {
  // Three cameras at full size fill a Pi 4's four cores: a camera opened while another is being
  // watched gets a smaller picture. (On Wi-Fi the Pi managed one camera; it needs its cable.)
  const width = sessions.size > 1 ? config.widthShared : config.width;
  const child = spawn(config.ffmpeg, [
    '-hide_banner', '-loglevel', 'error', '-probesize', '32', '-analyzeduration', '0',
    '-threads', '1', '-flags', 'low_delay', '-f', codec, '-framerate', String(fps), '-i', 'pipe:0',
    // Turning H.264 into JPEGs is what this costs on a Pi 4: about 23 ms a frame for scaling and
    // encoding, on top of decoding. Ten frames a second and the cheap scaler keep a camera at half
    // a core, so three can be watched at once; the default scaler alone adds a third to that.
    // Two of every three frames, picked by number: every camera sends 15 a second, but they arrive
    // in bursts and some streams carry a different rate in their own headers, so thinning by arrival
    // time or by timestamp both throw away far more than a third.
    '-filter_threads', '1', '-vf', `select=lt(mod(n\\,3)\\,2),scale=${width}:-2:flags=fast_bilinear`,
    '-fps_mode', 'passthrough', '-c:v', 'mjpeg',
    '-threads', '1', '-huffman', 'default', '-q:v', '10', '-f', 'mpjpeg', '-boundary_tag', 'frame',
    '-flush_packets', '1', 'pipe:1',
  ], { stdio: ['pipe', 'pipe', 'inherit'] });
  child.on('error', () => stop('encoder failed'));
  child.on('exit', () => stop('encoder exited'));
  child.stdin.on('error', () => stop('encoder pipe closed'));
  // Publish complete multipart frames, so a reader that joins mid-stream never gets half a JPEG.
  // Frames come in bursts of up to a second and one is larger than a socket takes at once, so a
  // reader may fall a few seconds of video behind before it starts skipping frames; skipping any
  // sooner throws most of every burst away.
  let pending = Buffer.alloc(0);
  child.stdout.on('data', chunk => {
    pending = Buffer.concat([pending, chunk]);
    while (pending.length) {
      const end = pending.indexOf('\r\n\r\n');
      if (end < 0) break;
      const length = /Content-length: (\d+)/i.exec(pending.toString('ascii', 0, end));
      if (!length || Number(length[1]) > 2000000) return stop('invalid encoder output');
      const next = end + 4 + Number(length[1]) + 2;
      if (pending.length < next) break;
      const part = pending.subarray(0, next);
      pending = pending.subarray(next);
      keep(part.subarray(end + 4, next - 2));
      for (const viewer of viewers) {
        if (viewer.writableLength < BACKLOG_BYTES) viewer.write(part);
        else count.skipped++;
      }
      count.encoded++;
    }
  });
  return child;
}

function openFeed(name, camera, viewers, finished) {
  const started = Date.now();
  let encoder;
  let lastSeen;
  let firstAt;
  let announced;
  let arrived = 0;
  const count = { encoded: 0, skipped: 0 };
  let stopped = false;
  const watchdog = setTimeout(() => {
    if (!encoder && camera.station) reconnectStation(camera.station);
    stop(`no video for ${SILENCE_MS / 1000} s`);
  }, SILENCE_MS);

  function stop(reason) {
    if (stopped) return;
    stopped = true;
    clearTimeout(watchdog);
    encoder?.stdin.destroy();
    encoder?.kill();
    // What a camera showed last is newer than its last event: keep it for the overview.
    if (lastSeen && !camera.recorded) {
      const jpeg = Buffer.from(lastSeen);
      seen.set(name, { at: Date.now(), jpeg });
      fs.writeFile(join(state, name + '.jpg'), jpeg).catch(error => console.error(`${name}: ${error.message}`));
    }
    source.close(() => {
      const seconds = (Date.now() - firstAt) / 1000;
      const rate = arrived > 1 ? `, ${(arrived / seconds).toFixed(1)} of ${announced} announced frames/s in, ` +
        `${(count.encoded / seconds).toFixed(1)}/s out, ${count.skipped} skipped for a slow viewer` : '';
      console.log(`${name}: ${reason} after ${Date.now() - started} ms${rate}`);
      finished(Boolean(encoder));
    });
  }

  function video(data, format) {
    if (stopped) return;
    if (!viewers.size) return stop('left during wake-up');
    if (!encoder) {
      if (!format.key) return;
      firstAt = Date.now();
      announced = format.fps;
      encoder = startEncoder(format, viewers, stop, jpeg => (lastSeen = jpeg), count);
      console.log(`${name}: first frame after ${Date.now() - started} ms`);
    }
    watchdog.refresh();
    arrived += format.frames || 1;
    if (encoder.stdin.writableLength > 1024 * 1024) return stop('encoder stalled');
    encoder.stdin.write(data);
  }

  // Deferred so `source` exists before a source can report that it ended.
  const open = camera.recorded ? followRecording : watchStation;
  const source = open(camera.serial, video, reason => setImmediate(stop, reason));
  // If the last viewer leaves while a battery camera is still waking, the first frame stops it.
  return () => {
    if (encoder || !source.waking()) stop('last viewer left');
  };
}

const sessions = new Map();

/** A last part that is text instead of a picture tells the card why the stream ends. */
function dismiss(viewer, message) {
  viewer.end(`--frame\r\nContent-type: text/plain\r\nContent-length: ${Buffer.byteLength(message)}\r\n\r\n${message}\r\n`);
}

function joinLive(name, camera, response) {
  let session = sessions.get(name);
  if (!session) {
    const viewers = new Set();
    let failures = 0;
    let retry;
    let releaseFeed;
    let over = false;
    let settle;
    const ended = new Promise(resolve => (settle = resolve));
    function finish() {
      over = true;
      clearTimeout(retry);
      if (sessions.get(name) === session) sessions.delete(name);
      for (const viewer of viewers) viewer.destroy();
      settle();
    }
    function connect() {
      if (over) return;
      if (!viewers.size) return finish();
      releaseFeed = openFeed(name, camera, viewers, hadVideo => {
        releaseFeed = undefined;
        failures = hadVideo ? 0 : failures + 1;
        if (!over && viewers.size && failures < 3) retry = setTimeout(connect, 300);
        else finish();
      });
    }
    session = {
      viewers,
      ended,
      release() {
        if (releaseFeed) releaseFeed();
        else finish();
      },
      /** Another camera on the same HomeBase is wanted: say so, and let go of the station. */
      takeOver(title) {
        over = true;
        for (const viewer of viewers) dismiss(viewer, `The HomeBase switched to ${title}.`);
        viewers.clear();
        if (releaseFeed) releaseFeed();
        else finish();
        // A camera that is still waking cannot be stopped yet; the station drops it for the next one.
        return Promise.race([ended, sleep(2500)]);
      },
    };
    sessions.set(name, session);
    const busy = [...sessions].filter(([other, s]) => other !== name && camera.station &&
      cameras.get(other).station === camera.station).map(([, s]) => s.takeOver(camera.title));
    Promise.all(busy).then(connect);
  }
  // The parts are those of multipart/x-mixed-replace, but not under that name: WebKit hands such a
  // response to an <img> only and cancels it for fetch, and the card has to read the stream itself.
  response.writeHead(200, {
    'Content-Type': 'application/octet-stream',
    'Cache-Control': 'no-store',
  });
  response.setTimeout(20000, () => response.destroy());
  response.flushHeaders();
  session.viewers.add(response);
  const limit = onBattery(camera) ? setTimeout(() => dismiss(response, 'Paused to save the battery.'), BATTERY_VIEW_MS) : undefined;
  response.on('close', () => {
    clearTimeout(limit);
    if (session.viewers.delete(response) && !session.viewers.size) session.release();
  });
}

const server = http.createServer(async (req, res) => {
  const match = /^\/([a-z0-9_-]+)\/(latest\.jpg|live\.mjpeg)$/.exec(req.url);
  const camera = match && cameras.get(match[1]);
  // Only Home Assistant asks; where the port is not reachable from outside (an add-on) nobody else can.
  const allowed = !config.allow || req.socket.remoteAddress?.replace(/^::ffff:/, '') === config.allow;
  if (!allowed || req.method !== 'GET' || !camera) {
    res.writeHead(404).end();
    return;
  }
  if (match[2] === 'live.mjpeg') return joinLive(match[1], camera, res);
  try {
    let still;
    const jpeg = camera.recorded && await recordedStill(camera.serial);
    if (jpeg) {
      still = { at: Date.now(), source: 'recording', jpeg };
    } else {
      const [live, event] = await Promise.all([lastLive(match[1]), eventThumbnail(camera.serial)]);
      if ((live?.at || 0) > (event?.at || 0)) still = { ...live, source: 'live' };
      else if (event || live) still = event ? { ...event, source: 'event' } : { ...live, source: 'live' };
    }
    if (!still) {
      const jpeg = await placeholder();
      if (!jpeg) return res.writeHead(404).end();
      still = { at: null, source: 'none', jpeg };
    }
    const caption = {
      at: still.at,
      source: still.source,
      event: await lastEvent(camera.serial).catch(() => undefined) || null,
      viewers: sessions.get(match[1])?.viewers.size || 0,
    };
    res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'no-cache' }).end(captioned(still.jpeg, caption));
  } catch (error) {
    console.error(`${match[1]}: still: ${error.message}`);
    res.writeHead(503).end();
  }
});

// ---------------------------------------------------------------------------------------------------
// Starting up

/** Asks the Eufy add-on a series of questions on one connection; the answers come back in that order. */
function askEufy(commands, timeout = 15_000) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(config.eufyWs);
    const queue = [['set_api_schema', { schemaVersion: 15 }], ...commands];
    const answers = [];
    let asked = -1;
    const timer = setTimeout(() => {
      socket.close();
      reject(new Error('the Eufy add-on did not answer'));
    }, timeout);
    const next = () => {
      asked++;
      if (asked < queue.length) {
        socket.send(JSON.stringify({ command: queue[asked][0], messageId: String(asked), ...queue[asked][1] }));
      } else {
        clearTimeout(timer);
        socket.close();
        resolve(answers);
      }
    };
    socket.addEventListener('message', ({ data }) => {
      const message = JSON.parse(data);
      if (message.type === 'version') return next();
      if (message.type !== 'result' || message.messageId !== String(asked)) return;
      // An answer the add-on refuses (a serial it does not know) is undefined, not the end of the series.
      if (asked > 0) answers.push(message.success ? message.result : undefined);
      next();
    });
    socket.addEventListener('error', () => {
      clearTimeout(timer);
      reject(new Error(`cannot reach the Eufy add-on at ${config.eufyWs}`));
    });
  });
}

/**
 * The HomeBase a camera is on and whether it runs on a battery are the camera's to tell: whatever the
 * settings leave out is asked from the Eufy add-on. Whether a camera *has* a battery is asked rather
 * than read from its battery level, which may not be known yet.
 */
async function learn() {
  const unknown = [...cameras.values()].filter(camera =>
    !camera.recorded && (camera.station === undefined || camera.battery === undefined));
  if (!unknown.length) return;
  const answers = await askEufy(unknown.flatMap(({ serial }) => [
    ['device.get_properties', { serialNumber: serial }],
    ['device.has_property', { serialNumber: serial, propertyName: 'battery' }],
  ]));
  unknown.forEach((camera, index) => {
    const properties = answers[index * 2]?.properties;
    if (!properties) {
      console.error(`${camera.name}: the Eufy add-on has no device with serial ${camera.serial}`);
      return;
    }
    camera.station ??= properties.stationSerialNumber;
    camera.battery ??= answers[index * 2 + 1]?.exists;
  });
}

/** With no cameras in the settings yet, say which ones there are, ready to paste. */
async function suggest() {
  const [listening] = await askEufy([['start_listening', {}]]);
  const serials = listening?.state?.devices || [];
  const answers = await askEufy(serials.flatMap(serial => [
    ['device.get_commands', { serialNumber: serial }],
    ['device.get_properties', { serialNumber: serial }],
  ]), 30_000);
  const lines = [];
  serials.forEach((serial, index) => {
    if (!answers[index * 2]?.commands?.includes('start_livestream')) return;
    const { name = '', model = '' } = answers[index * 2 + 1]?.properties || {};
    const slug = name.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || serial.toLowerCase();
    lines.push(`  - name: ${slug}\n    serial: ${serial}        # ${name.trim()}, ${model}`);
  });
  console.log(lines.length
    ? `No cameras in the settings yet. The Eufy add-on knows these:\n\ncameras:\n${lines.join('\n')}\n`
    : 'No cameras in the settings yet, and the Eufy add-on knows no camera either.');
}

/** Puts the card where Home Assistant serves it as /local/eufy-live/, with the list of cameras it reads. */
async function installCard() {
  if (!config.cardDir) return;
  const www = join(config.cardDir, '..');
  const fresh = await fs.stat(www).then(() => false, () => true);
  await fs.mkdir(config.cardDir, { recursive: true });
  await fs.copyFile(new URL('./eufy-live-card.js', import.meta.url), join(config.cardDir, 'eufy-live-card.js'));
  await fs.writeFile(join(config.cardDir, 'eufy-live-cameras.json'),
    JSON.stringify(cardCameras(config, VERSION), null, 1) + '\n');
  return fresh;
}

await fs.mkdir(state, { recursive: true });
server.listen(config.port, config.host, async () => {
  const host = config.host === '0.0.0.0' || config.host === '::' ? os.hostname() : config.host;
  console.log(`eufy-live ${VERSION} on ${config.host}:${config.port}, Eufy add-on at ${config.eufyWs}`);
  for (const { name, entity } of cameras.values()) {
    console.log(`${name} (${entity}): MJPEG http://${host}:${config.port}/${name}/live.mjpeg, ` +
      `still image http://${host}:${config.port}/${name}/latest.jpg`);
  }
  try {
    const fresh = await installCard();
    if (config.cardDir) {
      console.log(`Card written to ${config.cardDir}: dashboard resource /local/eufy-live/eufy-live-card.js?v=${VERSION}` +
        (fresh ? '. Home Assistant only serves /local/ when its www directory existed at start-up: restart it once.' : ''));
    }
  } catch (error) {
    console.error(`card: ${error.message}`);
  }
  // The Eufy add-on may start after this one: keep asking until it has answered.
  for (let attempt = 0; ; attempt++) {
    try {
      if (cameras.size) await learn();
      else await suggest();
      break;
    } catch (error) {
      if (!attempt) console.error(error.message + '; trying again every 30 s');
      await sleep(30_000);
    }
  }
  for (const camera of cameras.values()) {
    if (camera.recorded) console.log(`${camera.name}: reads along with the recording of eufy-clips`);
    else console.log(`${camera.name}: ${camera.battery === false ? 'mains power' : 'battery'}, station ${camera.station || 'unknown'}`);
  }
  await installCard().catch(() => {});
});

// A restart must not leave a camera streaming: let every stream be stopped before the process goes.
for (const signal of ['SIGTERM', 'SIGINT']) {
  process.once(signal, () => {
    server.close();
    const open = [...sessions.values()];
    for (const session of open) for (const viewer of session.viewers) viewer.destroy();
    Promise.race([Promise.all(open.map(session => session.ended)), sleep(3000)]).then(() => process.exit(0));
  });
}
