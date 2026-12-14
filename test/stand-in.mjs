// A stand-in for the Eufy Security WS add-on: just enough of a WebSocket server to answer what
// eufy-live asks and to send a camera's video while it is "streaming". The tests run against it,
// and so does the demo (../demo), which gives it drawn pictures to send.
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import http from 'node:http';

/**
 * H.264 as the add-on passes it on: one buffer per frame, every frame a keyframe that repeats its
 * parameter sets, so a viewer can join at any frame. `input` is ffmpeg's input, such as
 * ['-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=15'] or ['-loop', '1', '-i', 'picture.jpg'].
 */
export function h264Frames(input, { ffmpeg = 'ffmpeg', seconds = 2, filter } = {}) {
  const { stdout, stderr, status } = spawnSync(ffmpeg, [
    '-hide_banner', '-loglevel', 'error', ...input, '-t', String(seconds), '-r', '15',
    ...(filter ? ['-vf', filter] : []),
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
    '-x264-params', 'keyint=1:repeat-headers=1', '-f', 'h264', 'pipe:1',
  ], { maxBuffer: 256 * 1024 * 1024 });
  if (status !== 0) throw new Error('ffmpeg: ' + stderr);
  const sps = Buffer.from([0, 0, 0, 1, 0x67]);
  const frames = [];
  for (let at = stdout.indexOf(sps); at >= 0;) {
    const next = stdout.indexOf(sps, at + 5);
    frames.push(stdout.subarray(at, next < 0 ? stdout.length : next));
    at = next;
  }
  return frames;
}

/**
 * `devices` is a Map of serial → { frames, station, battery, name, model, wake }: the video the camera
 * sends, the HomeBase it is on, whether it has a battery, and how many milliseconds it takes to wake up.
 * Returns the HTTP server to listen with, every message it was sent (`seen`), and the cameras that are
 * streaming right now (`streaming`).
 */
export function eufyStandIn(devices) {
  const seen = [];
  const streaming = new Map();
  // The add-on sends a frame as a JSON array of bytes; made once per frame rather than fifteen times a second.
  const bytes = new Map();
  const data = frame => bytes.get(frame) || bytes.set(frame, [...frame]).get(frame);
  const server = http.createServer();
  server.on('upgrade', (request, socket) => {
    const accept = createHash('sha1')
      .update(request.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`);
    const send = value => {
      const payload = Buffer.from(JSON.stringify(value));
      let head;
      if (payload.length < 126) head = Buffer.from([0x81, payload.length]);
      else if (payload.length < 65536) (head = Buffer.from([0x81, 126, 0, 0])).writeUInt16BE(payload.length, 2);
      else (head = Buffer.from([0x81, 127, 0, 0, 0, 0, 0, 0, 0, 0])).writeBigUInt64BE(BigInt(payload.length), 2);
      if (!socket.destroyed) socket.write(Buffer.concat([head, payload]));
    };
    const stop = serial => {
      clearTimeout(streaming.get(serial)?.waking);
      clearInterval(streaming.get(serial)?.timer);
      streaming.delete(serial);
    };
    const mine = new Set();
    const answer = message => {
      seen.push(message);
      const serial = message.serialNumber;
      const device = devices.get(serial);
      const result = { type: 'result', messageId: message.messageId, success: true };
      if (message.command === 'start_listening') {
        result.result = { state: { devices: [...devices.keys()] } };
      } else if (message.command?.startsWith('device.') && !device) {
        return send({ ...result, success: false, errorCode: 'device_not_found' });
      } else if (message.command === 'device.get_properties') {
        result.result = { serialNumber: serial, properties: {
          name: device.name, model: device.model, stationSerialNumber: device.station,
          ...(device.battery && { battery: 80 }),
        } };
      } else if (message.command === 'device.has_property') {
        result.result = { serialNumber: serial, exists: message.propertyName === 'battery' && Boolean(device.battery) };
      } else if (message.command === 'device.get_commands') {
        result.result = { serialNumber: serial, commands: ['start_livestream', 'stop_livestream'] };
      } else if (message.command === 'device.start_livestream') {
        // A HomeBase streams one camera at a time.
        for (const other of [...streaming.keys()]) if (devices.get(other).station === device.station) stop(other);
        let index = 0;
        mine.add(serial);
        const entry = {};
        streaming.set(serial, entry);
        entry.waking = setTimeout(() => {
          entry.timer = setInterval(() => send({
            type: 'event',
            event: {
              source: 'device', event: 'livestream video data', serialNumber: serial,
              buffer: { type: 'Buffer', data: data(device.frames[index++ % device.frames.length]) },
              metadata: { videoCodec: 'H264', videoFPS: 15 },
            },
          }), 66);
        }, device.wake || 0);
      } else if (message.command === 'device.stop_livestream') {
        stop(serial);
      }
      send(result);
    };
    let buffered = Buffer.alloc(0);
    socket.on('data', chunk => {
      buffered = Buffer.concat([buffered, chunk]);
      for (;;) {
        if (buffered.length < 2) return;
        let length = buffered[1] & 127;
        let at = 2;
        if (length === 126) { length = buffered.readUInt16BE(2); at = 4; }
        if (buffered.length < at + 4 + length) return;
        const mask = buffered.subarray(at, at + 4);
        const payload = Buffer.from(buffered.subarray(at + 4, at + 4 + length)).map((byte, i) => byte ^ mask[i % 4]);
        const opcode = buffered[0] & 15;
        buffered = buffered.subarray(at + 4 + length);
        if (opcode === 8) return socket.end();
        if (opcode === 1) answer(JSON.parse(payload.toString()));
      }
    });
    socket.on('error', () => {});
    // Like the real add-on, a client that goes away takes its streams with it.
    socket.on('close', () => mine.forEach(serial => streaming.has(serial) && stop(serial)));
    send({ type: 'version', driverVersion: 'stand-in', serverVersion: 'stand-in', minSchemaVersion: 0, maxSchemaVersion: 21 });
  });
  return { server, seen, streaming };
}
