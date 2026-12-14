// The whole service against a stand-in for the Eufy Security WS add-on: a camera is woken for the
// first viewer, its video comes out as JPEGs, and it is told to stop when the last viewer leaves.
// Needs ffmpeg; without it these tests are skipped.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { eufyStandIn, h264Frames } from './stand-in.mjs';

const ffmpeg = process.env.FFMPEG || 'ffmpeg';
const skip = spawnSync(ffmpeg, ['-version']).status === 0 ? false : 'ffmpeg not found';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const until = async (condition, ms = 5000) => {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(25)) if (condition()) return true;
  return false;
};

const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));

/** Reads a live stream part by part until `enough` says so, then leaves. */
async function watch(url, enough) {
  const controller = new AbortController();
  const response = await fetch(url, { signal: controller.signal });
  const parts = [];
  let buffer = Buffer.alloc(0);
  try {
    for await (const chunk of response.body) {
      buffer = Buffer.concat([buffer, chunk]);
      for (;;) {
        const end = buffer.indexOf('\r\n\r\n');
        if (end < 0) break;
        const header = buffer.toString('latin1', 0, end);
        const length = Number(/content-length:\s*(\d+)/i.exec(header)[1]);
        if (buffer.length < end + 4 + length + 2) break;
        parts.push({ type: /content-type:\s*(\S+)/i.exec(header)[1], body: buffer.subarray(end + 4, end + 4 + length) });
        buffer = buffer.subarray(end + 4 + length + 2);
      }
      if (enough(parts)) break;
    }
  } catch (error) {
    if (error.name !== 'AbortError') throw error;
  }
  controller.abort();
  return { parts, type: response.headers.get('content-type') };
}

const caption = jpeg => JSON.parse(jpeg.subarray(6, 4 + jpeg.readUInt16BE(4)).toString());

let eufy;
let service;
let base;
const log = [];

before(async () => {
  if (skip) return;
  const frames = h264Frames(['-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=15'], { ffmpeg });
  const camera = battery => ({ frames, station: 'BASE', battery });
  eufy = eufyStandIn(new Map([['PORCH', camera(true)], ['GARDEN', camera(true)], ['MAINS', camera(false)]]));
  const eufyPort = await listen(eufy.server);
  const probe = http.createServer();
  const port = await listen(probe);
  await new Promise(resolve => probe.close(resolve));
  const dir = mkdtempSync(join(tmpdir(), 'eufy-live-test-'));
  writeFileSync(join(dir, 'config.json'), JSON.stringify({
    eufy_ws: `ws://127.0.0.1:${eufyPort}`,
    host: '127.0.0.1',
    port,
    state_dir: join(dir, 'state'),
    card_dir: join(dir, 'www', 'eufy-live'),
    width: 320,
    cameras: [
      { name: 'porch', serial: 'PORCH' },
      { name: 'garden', serial: 'GARDEN', title: 'Garden' },
      { name: 'hall', serial: 'MAINS' },
      { name: 'ghost', serial: 'GHOST' },
    ],
  }));
  service = spawn(process.execPath, [fileURLToPath(new URL('../eufy-live/server.mjs', import.meta.url)), join(dir, 'config.json')],
    { env: { ...process.env, STATE_DIRECTORY: '' }, stdio: ['ignore', 'pipe', 'pipe'] });
  service.stdout.on('data', chunk => log.push(...chunk.toString().split('\n').filter(Boolean)));
  service.stderr.on('data', chunk => log.push(...chunk.toString().split('\n').filter(Boolean)));
  base = `http://127.0.0.1:${port}`;
  service.dir = dir;
  assert.ok(await until(() => log.some(line => line.startsWith('ghost: battery')), 10000), 'service started:\n' + log.join('\n'));
});

after(() => {
  service?.kill();
  eufy?.server.closeAllConnections();
  eufy?.server.close();
});

test('asks the Eufy add-on which HomeBase a camera is on and whether it has a battery', { skip }, () => {
  assert.ok(log.includes('porch: battery, station BASE'), log.join('\n'));
  assert.ok(log.includes('hall: mains power, station BASE'));
  assert.ok(log.includes('ghost: the Eufy add-on has no device with serial GHOST'));
});

test('writes the card and the list of cameras it reads', { skip }, async () => {
  const fs = await import('node:fs/promises');
  const list = JSON.parse(await fs.readFile(join(service.dir, 'www', 'eufy-live', 'eufy-live-cameras.json'), 'utf8'));
  assert.deepEqual(list.cameras.PORCH, { entity: 'camera.porch_live', title: 'Porch', pause_after: 180 });
  assert.deepEqual(list.cameras.MAINS, { entity: 'camera.hall_live', title: 'Hall' });
  assert.ok((await fs.stat(join(service.dir, 'www', 'eufy-live', 'eufy-live-card.js'))).size > 10000);
});

test('a camera nobody has watched has an empty still that says so', { skip }, async () => {
  const response = await fetch(`${base}/porch/latest.jpg`);
  assert.equal(response.status, 200);
  assert.deepEqual(caption(Buffer.from(await response.arrayBuffer())), { at: null, source: 'none', event: null, viewers: 0 });
  assert.equal((await fetch(`${base}/nobody/latest.jpg`)).status, 404);
});

test('wakes the camera for a viewer, sends JPEGs, and stops it when the viewer leaves', { skip }, async () => {
  const started = eufy.seen.length;
  const { parts, type } = await watch(`${base}/porch/live.mjpeg`, parts => parts.length >= 5);
  // Not multipart/x-mixed-replace: WebKit cancels a fetch of that type.
  assert.equal(type, 'application/octet-stream');
  assert.ok(parts.length >= 5);
  for (const part of parts) {
    assert.equal(part.type, 'image/jpeg');
    assert.deepEqual([...part.body.subarray(0, 2)], [0xff, 0xd8]);
  }
  const commands = () => eufy.seen.slice(started).filter(m => m.serialNumber === 'PORCH').map(m => m.command);
  assert.ok(await until(() => commands().includes('device.stop_livestream')), 'the camera was told to stop');
  assert.deepEqual(commands(), ['device.start_livestream', 'device.stop_livestream']);
  assert.ok(await until(() => !eufy.streaming.size));

  // What it showed last is its still from now on.
  const still = Buffer.from(await (await fetch(`${base}/porch/latest.jpg`)).arrayBuffer());
  assert.equal(caption(still).source, 'live');
  assert.ok(Date.now() - caption(still).at < 10000);
});

test('a second camera on the same HomeBase takes over and tells the first viewer why', { skip }, async () => {
  const first = watch(`${base}/porch/live.mjpeg`, parts => parts.some(part => part.type === 'text/plain'));
  assert.ok(await until(() => eufy.streaming.has('PORCH')));
  await sleep(600);
  const second = await watch(`${base}/garden/live.mjpeg`, parts => parts.length >= 3);
  assert.ok(second.parts.length >= 3);
  const { parts } = await first;
  assert.equal(parts.at(-1).body.toString(), 'The HomeBase switched to Garden.');
  assert.ok(await until(() => !eufy.streaming.size));
});

test('stops a camera that is being watched when the service is told to quit', { skip }, async () => {
  const viewer = watch(`${base}/garden/live.mjpeg`, () => false).catch(() => {});
  assert.ok(await until(() => eufy.streaming.has('GARDEN')));
  await sleep(500);
  const started = eufy.seen.length;
  const exited = new Promise(resolve => service.once('exit', resolve));
  service.kill('SIGTERM');
  await exited;
  await viewer;
  assert.ok(await until(() => !eufy.streaming.size));
  assert.ok(eufy.seen.slice(started).some(m => m.command === 'device.stop_livestream' && m.serialNumber === 'GARDEN'));
});
