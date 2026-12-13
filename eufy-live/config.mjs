// Where the settings come from and what they default to.
//
// As a Home Assistant add-on the settings are the add-on's options (/data/options.json). Run by hand or
// under systemd they are a JSON file named on the command line, with the same keys.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export const ADDON_OPTIONS = '/data/options.json';

const text = value => typeof value === 'string' ? value.trim() : '';
const number = (value, fallback) => Number.isFinite(Number(value)) && Number(value) > 0 ? Number(value) : fallback;

/** "front-door" → "Front door": what a camera is called until the settings say otherwise. */
const titled = name => name[0].toUpperCase() + name.slice(1).replace(/[_-]+/g, ' ');

/**
 * Turns the raw settings into what the service works with. `addon` says the service runs as an add-on,
 * which decides where its files go when the settings do not say; `env` is the process environment.
 */
export function normalize(raw, { addon = false, env = {}, cwd = '.', exists = existsSync } = {}) {
  const fail = message => { throw new Error('settings: ' + message); };
  const list = Array.isArray(raw.cameras) ? raw.cameras
    : Object.entries(raw.cameras || {}).map(([name, camera]) => ({ name, ...camera }));
  const cameras = new Map();
  for (const camera of list) {
    const name = text(camera.name);
    // The name is the camera's place in the address: /<name>/live.mjpeg.
    if (!/^[a-z0-9][a-z0-9_-]*$/.test(name)) {
      fail(`camera name "${camera.name ?? ''}" must be lowercase letters, digits, "-" or "_"`);
    }
    if (cameras.has(name)) fail(`camera name "${name}" is used twice`);
    const serial = text(camera.serial);
    if (!serial) fail(`camera "${name}" has no serial`);
    cameras.set(name, {
      name,
      serial,
      title: text(camera.title) || titled(name),
      // The camera entity Home Assistant has for this stream, which the card needs to link a serial to.
      entity: text(camera.entity) || `camera.${name.replace(/-/g, '_')}_live`,
      // Left out, both are asked from the Eufy add-on: the HomeBase a camera is on, and whether it runs
      // on a battery. Until the answer is in, a camera counts as a battery camera.
      station: text(camera.station) || undefined,
      battery: typeof camera.battery === 'boolean' ? camera.battery : undefined,
      // A camera that eufy-clips records around the clock: the live view reads along with that recording.
      recorded: Boolean(camera.recorded),
    });
  }

  const clipsDir = text(raw.clips_dir);
  for (const camera of cameras.values()) {
    if (camera.recorded && !clipsDir) fail(`camera "${camera.name}" is "recorded", which needs clips_dir`);
  }

  const width = Math.round(number(raw.width, 1280));
  const pauseAfter = Math.round(number(raw.pause_after, 180));
  // An add-on that maps Home Assistant's configuration directory finds it here.
  const haConfig = ['/homeassistant', '/config'].find(dir => addon && exists(dir));
  const installCard = raw.install_card !== false;
  return {
    eufyWs: text(raw.eufy_ws) || 'ws://402f1039-eufy-security-ws:3000',
    cameras,
    host: text(raw.host) || '0.0.0.0',
    port: Math.round(number(raw.port, 8791)),
    // Only this address may ask for pictures; empty means whoever can reach the port.
    allow: text(raw.allow) || undefined,
    width,
    // A camera opened while another is being watched gets a smaller picture.
    widthShared: Math.round(number(raw.width_shared, width * 0.75 - width * 0.75 % 2)),
    pauseAfter,
    state: env.STATE_DIRECTORY || text(raw.state_dir) || (addon ? '/data' : join(cwd, 'state')),
    ffmpeg: env.FFMPEG || text(raw.ffmpeg) || 'ffmpeg',
    clips: {
      dir: clipsDir || undefined,
      url: text(raw.clips_url).replace(/\/+$/, '') || undefined,
      token: env.EUFY_CLIPS_TOKEN || text(raw.clips_token) || undefined,
      // The dashboard path Eufy Clips is embedded on, for "Recordings" on a live view.
      dashboard: text(raw.clips_dashboard) || undefined,
    },
    // Where the card and the list of cameras it reads are written, for Home Assistant to serve as /local/….
    cardDir: text(raw.card_dir) || (installCard && haConfig ? join(haConfig, 'www', 'eufy-live') : undefined),
  };
}

/** The list the card reads next to itself: which entity shows which Eufy serial. */
export function cardCameras(config, version) {
  const cameras = {};
  for (const camera of config.cameras.values()) {
    cameras[camera.serial] = { entity: camera.entity, title: camera.title };
    // A camera on mains power may be watched for as long as you like.
    if (!camera.recorded && camera.battery !== false) cameras[camera.serial].pause_after = config.pauseAfter;
  }
  return { version, ...(config.clips.dashboard && { clips_path: config.clips.dashboard }), cameras };
}

export function load(argv = process.argv, env = process.env) {
  const file = argv[2] || (existsSync(ADDON_OPTIONS) ? ADDON_OPTIONS : undefined);
  if (!file) throw new Error('settings: name a JSON file, for instance `node server.mjs config.json`');
  return normalize(JSON.parse(readFileSync(file, 'utf8')), { addon: !argv[2], env, cwd: process.cwd() });
}
