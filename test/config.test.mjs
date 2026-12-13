import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cardCameras, normalize } from '../eufy-live/config.mjs';

const none = { exists: () => false };

test('a camera needs only a name and a serial', () => {
  const config = normalize({ cameras: [{ name: 'front-door', serial: ' T1 ' }] }, none);
  assert.deepEqual(config.cameras.get('front-door'), {
    name: 'front-door', serial: 'T1', title: 'Front door', entity: 'camera.front_door_live',
    station: undefined, battery: undefined, recorded: false,
  });
  assert.equal(config.eufyWs, 'ws://402f1039-eufy-security-ws:3000');
  assert.deepEqual([config.port, config.width, config.widthShared, config.pauseAfter], [8791, 1280, 960, 180]);
});

test('cameras may be a list (add-on options) or a map by name', () => {
  const config = normalize({ cameras: { pool: { serial: 'T2', title: 'Pool', battery: false, station: 'S1' } } }, none);
  const pool = config.cameras.get('pool');
  assert.deepEqual([pool.title, pool.battery, pool.station], ['Pool', false, 'S1']);
});

test('what an add-on leaves empty counts as left out', () => {
  const config = normalize({ cameras: [{ name: 'a', serial: 'T1', station: '', title: '' }], clips_url: '', allow: '' }, none);
  assert.equal(config.cameras.get('a').station, undefined);
  assert.equal(config.cameras.get('a').title, 'A');
  assert.equal(config.clips.url, undefined);
  assert.equal(config.allow, undefined);
});

test('names that cannot be part of an address are refused', () => {
  for (const name of ['Front', 'a b', '', '-a', 'a/b']) {
    assert.throws(() => normalize({ cameras: [{ name, serial: 'T1' }] }, none), /camera name/);
  }
  assert.throws(() => normalize({ cameras: [{ name: 'a', serial: 'T1' }, { name: 'a', serial: 'T2' }] }, none), /twice/);
  assert.throws(() => normalize({ cameras: [{ name: 'a' }] }, none), /no serial/);
});

test('a recorded camera needs the directory of eufy-clips', () => {
  assert.throws(() => normalize({ cameras: [{ name: 'a', serial: 'T1', recorded: true }] }, none), /clips_dir/);
  const config = normalize({ cameras: [{ name: 'a', serial: 'T1', recorded: true }], clips_dir: '/var/lib/eufy-clips' }, none);
  assert.equal(config.clips.dir, '/var/lib/eufy-clips');
});

test('where the files go: an add-on keeps its state in /data and installs the card', () => {
  const addon = normalize({ cameras: [] }, { addon: true, exists: dir => dir === '/homeassistant' });
  assert.equal(addon.state, '/data');
  assert.equal(addon.cardDir, '/homeassistant/www/eufy-live');
  assert.equal(normalize({ cameras: [], install_card: false }, { addon: true, exists: () => true }).cardDir, undefined);
  const alone = normalize({ cameras: [] }, { cwd: '/srv/eufy-live', exists: () => true });
  assert.equal(alone.state, '/srv/eufy-live/state');
  assert.equal(alone.cardDir, undefined);
  assert.equal(normalize({ cameras: [] }, { env: { STATE_DIRECTORY: '/var/lib/x' } }).state, '/var/lib/x');
});

test('the token of eufy-clips may come from the environment', () => {
  const config = normalize({ cameras: [], clips_url: 'https://clips.example/' }, { env: { EUFY_CLIPS_TOKEN: 'abc' } });
  assert.deepEqual([config.clips.url, config.clips.token], ['https://clips.example', 'abc']);
});

test('the card is told to pause battery cameras, and only those', () => {
  const config = normalize({
    pause_after: 120,
    clips_dashboard: '/dashboard-clips/clips',
    clips_dir: '/clips',
    cameras: [
      { name: 'unknown', serial: 'T1' },
      { name: 'battery', serial: 'T2', battery: true },
      { name: 'mains', serial: 'T3', battery: false },
      { name: 'recorded', serial: 'T4', recorded: true },
    ],
  }, none);
  assert.deepEqual(cardCameras(config, '1.2.3'), {
    version: '1.2.3',
    clips_path: '/dashboard-clips/clips',
    cameras: {
      T1: { entity: 'camera.unknown_live', title: 'Unknown', pause_after: 120 },
      T2: { entity: 'camera.battery_live', title: 'Battery', pause_after: 120 },
      T3: { entity: 'camera.mains_live', title: 'Mains' },
      T4: { entity: 'camera.recorded_live', title: 'Recorded' },
    },
  });
});
