// The service against cameras that do not exist: a stand-in for the Eufy add-on sends drawn pictures
// as video, with the wake-up time of a battery camera. For trying the card without a camera in the
// house, and for the screenshots in the README.
//
//   node demo/demo.mjs            the service on its own
//   node demo/demo.mjs --clips    as if Eufy Clips ran next to it: event stills and a Recordings button
//
// Then `node demo/home-assistant.mjs` for a throwaway Home Assistant in Docker that shows it.
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { eufyStandIn, h264Frames } from '../test/stand-in.mjs';
import { cameras, PORTS } from './cameras.mjs';

const ffmpeg = process.env.FFMPEG || 'ffmpeg';
const withClips = process.argv.includes('--clips');
const path = relative => fileURLToPath(new URL(relative, import.meta.url));
const run = path('.run/');
const scene = (camera, event) => path(`scenes/${camera.name}${event ? '-event' : ''}.jpg`);
const minutesAgo = minutes => new Date(Date.now() - minutes * 60000);

// Start from nothing each time, but leave Home Assistant's own files alone.
for (const dir of ['state', 'clips']) rmSync(run + dir, { recursive: true, force: true });
mkdirSync(run + 'state', { recursive: true });
mkdirSync(run + 'clips/cache', { recursive: true });
mkdirSync(run + 'home-assistant/www', { recursive: true });

/** A still as the service keeps it: the last frame a camera showed, dated when it was watched. */
function still(from, to, at) {
  const made = spawnSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', '-i', from, '-q:v', '4', to]);
  if (made.status !== 0) throw new Error('ffmpeg: ' + made.stderr);
  utimesSync(to, at, at);
}

console.log('Preparing the pictures…');
const devices = new Map();
const events = [];
for (const camera of cameras) {
  still(scene(camera), `${run}state/${camera.name}.jpg`, minutesAgo(camera.watched));
  // Whoever is at the door is there when you look.
  const frames = h264Frames(['-loop', '1', '-i', scene(camera, camera.name === 'front-door')], { ffmpeg, seconds: 1 });
  devices.set(camera.serial, { ...camera, name: camera.title, frames, wake: camera.battery ? 2200 : 300 });
  if (withClips && camera.event) {
    const at = minutesAgo(camera.event.ago);
    const local = new Date(at - at.getTimezoneOffset() * 60000).toISOString().slice(0, 19).replace('T', ' ');
    const id = `${camera.serial}-${Math.round(at / 1000)}`;
    events.push({ id, device: camera.serial, start: local, detections: camera.event.kinds });
    still(scene(camera, camera.event.kinds.length), `${run}clips/cache/${id}.v2.jpg`, at);
  }
}
writeFileSync(run + 'clips/events.json', JSON.stringify(events, null, 1));

const eufy = eufyStandIn(devices);
eufy.server.listen(PORTS.eufy, '127.0.0.1');

writeFileSync(run + 'config.json', JSON.stringify({
  eufy_ws: `ws://127.0.0.1:${PORTS.eufy}`,
  port: PORTS.service,
  state_dir: run + 'state',
  card_dir: run + 'home-assistant/www/eufy-live',
  cameras: cameras.map(({ name, title, serial }) => ({ name, title, serial })),
  ...(withClips && { clips_dir: run + 'clips', clips_dashboard: '/dashboard-clips/clips' }),
}, null, 1));

const service = spawn(process.execPath, [path('../eufy-live/server.mjs'), run + 'config.json'],
  { env: { ...process.env, STATE_DIRECTORY: '' }, stdio: 'inherit' });
service.on('exit', code => process.exit(code ?? 0));
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => service.kill(signal));
