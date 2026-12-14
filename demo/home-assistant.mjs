// A throwaway Home Assistant in Docker that shows the demo: the five cameras as MJPEG IP Cameras, the
// card as a dashboard resource and a Cameras dashboard, set up the way the README describes by hand.
// Start `node demo/demo.mjs` first; this script begins from an empty Home Assistant every time.
//
//   node demo/home-assistant.mjs          start it and set it up
//   node demo/home-assistant.mjs stop     remove it again
import { execFileSync } from 'node:child_process';
import { mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { cameras, PORTS } from './cameras.mjs';

const IMAGE = process.env.HOME_ASSISTANT_IMAGE || 'ghcr.io/home-assistant/home-assistant:stable';
const CONTAINER = 'eufy-live-demo';
const USER = { name: 'Demo', username: 'demo', password: 'eufy-live-demo' };
const url = `http://localhost:${PORTS.homeAssistant}`;
// How Home Assistant in its container reaches the service on this machine.
const service = `http://host.docker.internal:${PORTS.service}`;
const config = fileURLToPath(new URL('.run/home-assistant/', import.meta.url));
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const docker = (...args) => execFileSync('docker', args, { stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();

try { docker('rm', '-f', CONTAINER); } catch { /* there was none */ }
if (process.argv[2] === 'stop') process.exit(0);

if (!await fetch(`http://127.0.0.1:${PORTS.service}/front-door/latest.jpg`).then(r => r.ok, () => false)) {
  console.error('The demo service is not running: start `node demo/demo.mjs` first.');
  process.exit(1);
}
// Everything but www, which the service has put the card in.
mkdirSync(config, { recursive: true });
for (const name of readdirSync(config)) if (name !== 'www') rmSync(config + name, { recursive: true, force: true });

docker('run', '-d', '--name', CONTAINER, '--add-host', 'host.docker.internal:host-gateway',
  '-p', `${PORTS.homeAssistant}:8123`, '-v', `${config}:/config`,
  '-e', `TZ=${Intl.DateTimeFormat().resolvedOptions().timeZone}`, IMAGE);
process.stdout.write('Starting Home Assistant');
for (let attempt = 0; ; attempt++) {
  if (await fetch(url + '/api/onboarding').then(r => r.ok, () => false)) break;
  if (attempt > 150) throw new Error('Home Assistant did not start: docker logs ' + CONTAINER);
  process.stdout.write('.');
  await sleep(2000);
}
console.log();

// --- The first-run questions, answered ---------------------------------------------------------------
const clientId = url + '/';
const json = async (path, body, token) => {
  const response = await fetch(url + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(token && { Authorization: 'Bearer ' + token }) },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error(`${path}: ${response.status} ${await response.text()}`);
  return response.json();
};
const { auth_code: code } = await json('/api/onboarding/users', { client_id: clientId, language: 'en', ...USER });
const tokens = await fetch(url + '/auth/token', {
  method: 'POST',
  body: new URLSearchParams({ grant_type: 'authorization_code', code, client_id: clientId }),
}).then(r => r.json());
const access = tokens.access_token;
await json('/api/onboarding/core_config', {}, access);
await json('/api/onboarding/analytics', {}, access);
await json('/api/onboarding/integration', { client_id: clientId, redirect_uri: clientId }, access);

const socket = new WebSocket(url.replace('http', 'ws') + '/api/websocket');
const waiting = new Map();
let sequence = 0;
await new Promise((resolve, reject) => {
  socket.addEventListener('error', () => reject(new Error('websocket')));
  socket.addEventListener('message', ({ data }) => {
    const message = JSON.parse(data);
    if (message.type === 'auth_required') socket.send(JSON.stringify({ type: 'auth', access_token: access }));
    else if (message.type === 'auth_ok') resolve();
    else if (message.type === 'result') waiting.get(message.id)?.(message);
  });
});
const call = (type, args = {}) => new Promise((resolve, reject) => {
  const id = ++sequence;
  waiting.set(id, message => message.success ? resolve(message.result)
    : reject(new Error(`${type}: ${JSON.stringify(message.error)}`)));
  socket.send(JSON.stringify({ id, type, ...args }));
});
await call('config/core/update', { location_name: 'Demo house', unit_system: 'metric' });

// --- Per camera: the integration MJPEG IP Camera, as in the README -----------------------------------
async function flow(handler, ...steps) {
  let step = await json('/api/config/config_entries/flow', { handler, show_advanced_options: false }, access);
  for (const input of steps) {
    step = await json('/api/config/config_entries/flow/' + step.flow_id, input, access);
    if (step.errors && Object.keys(step.errors).length) throw new Error(`${handler}: ${JSON.stringify(step.errors)}`);
  }
  if (step.type !== 'create_entry') throw new Error(`${handler}: stopped at ${JSON.stringify(step).slice(0, 600)}`);
  return step.result;
}
for (const camera of cameras) {
  const entry = await flow('mjpeg', {
    mjpeg_url: `${service}/${camera.name}/live.mjpeg`,
    still_image_url: `${service}/${camera.name}/latest.jpg`,
    verify_ssl: false,
  });
  camera.entry = entry.entry_id;
  camera.entity = `camera.${camera.name.replace(/-/g, '_')}_live`;
  // Home Assistant names the entity after the address; give it the id the card expects.
  await call('config_entries/update', { entry_id: entry.entry_id, title: `${camera.title} live` });
  const made = (await call('config/entity_registry/list')).find(entity => entity.config_entry_id === entry.entry_id);
  await call('config/entity_registry/update', { entity_id: made.entity_id, new_entity_id: camera.entity, name: `${camera.title} live` });
  console.log(`${camera.title}: ${made.entity_id} → ${camera.entity}`);
}

// A battery level for the tiles to show. In a real house it comes from the Eufy integration's device;
// here a template sensor on the camera's own device plays that part.
const registered = await call('config/device_registry/list');
for (const camera of cameras.filter(camera => camera.battery)) {
  const device = registered.find(device => device.config_entries.includes(camera.entry));
  await flow('template', { next_step_id: 'sensor' }, {
    name: `${camera.title} battery`,
    state: `{{ ${camera.battery} }}`,
    unit_of_measurement: '%',
    device_class: 'battery',
    state_class: 'measurement',
    device_id: device.id,
  });
}

// --- The card and a dashboard ------------------------------------------------------------------------
await call('lovelace/resources/create', { res_type: 'module', url: '/local/eufy-live/eufy-live-card.js?v=demo' });
const groups = [];
for (const camera of cameras) {
  const { entity } = camera;
  let group = groups.find(group => group.heading === camera.group);
  if (!group) {
    groups.push(group = { heading: camera.group, cameras: [],
      icon: camera.group === 'Inside' ? 'mdi:sofa-outline' : 'mdi:home-outline' });
  }
  group.cameras.push({ entity, title: camera.title, icon: camera.icon, ...(camera.battery && { battery_of: entity }) });
}
await call('lovelace/dashboards/create', { url_path: 'dashboard-cameras', title: 'Cameras', icon: 'mdi:cctv',
  show_in_sidebar: true, require_admin: false, mode: 'storage' });
await call('lovelace/config/save', { url_path: 'dashboard-cameras', config: {
  views: [{ title: 'Cameras', path: 'cameras', type: 'panel', cards: [{ type: 'custom:eufy-live-overview', groups }] }],
} });

// For demo/screenshots.mjs, which signs in with it.
const token = await call('auth/long_lived_access_token', { client_name: 'screenshots', lifespan: 365 });
writeFileSync(fileURLToPath(new URL('.run/token', import.meta.url)), token);
socket.close();
console.log(`\n${url}/dashboard-cameras/cameras\nuser ${USER.username}, password ${USER.password}`);
