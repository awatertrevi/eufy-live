// Takes the screenshots in docs/screenshots from the demo, in WebKit (the engine of the Home Assistant apps).
// Home Assistant must be set up (`node demo/home-assistant.mjs`) and demo.mjs must not be running: this
// script starts it itself, once without and once with Eufy Clips. Needs Playwright: `npm install --no-save playwright`
// and `npx playwright install webkit`.
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { webkit } from 'playwright';
import { PORTS } from './cameras.mjs';

const url = `http://localhost:${PORTS.homeAssistant}`;
const token = readFileSync(new URL('.run/token', import.meta.url), 'utf8');
const out = fileURLToPath(new URL('../docs/screenshots/', import.meta.url));
mkdirSync(out, { recursive: true });
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/** The demo from a clean slate, so every tile says what cameras.mjs gives it. */
async function demo(...args) {
  const child = spawn(process.execPath, [fileURLToPath(new URL('demo.mjs', import.meta.url)), ...args], { stdio: 'ignore' });
  const ready = () => fetch(`http://127.0.0.1:${PORTS.service}/hallway/latest.jpg`).then(r => r.ok, () => false);
  for (let attempt = 0; !await ready(); attempt++) {
    if (attempt > 100) throw new Error('the demo did not start');
    await sleep(300);
  }
  await sleep(1500);
  return () => new Promise(resolve => child.once('exit', resolve).kill('SIGTERM'));
}

const browser = await webkit.launch();
async function open({ width, height, scale, dark = false }) {
  const context = await browser.newContext({
    viewport: { width, height }, deviceScaleFactor: scale, colorScheme: dark ? 'dark' : 'light', locale: 'en-GB',
  });
  // Signed in the way Home Assistant's own page keeps a session.
  await context.addInitScript(tokens => localStorage.setItem('hassTokens', tokens), JSON.stringify({
    access_token: token, token_type: 'Bearer', expires_in: 86400, expires: Date.now() + 86400000, hassUrl: url, clientId: url + '/',
  }));
  const page = await context.newPage();
  await page.goto(url + '/dashboard-cameras/cameras');
  // Every tile has its picture and its caption.
  await page.locator('eufy-live-tile img.shown').nth(4).waitFor();
  await page.locator('eufy-live-tile .secondary:not(:empty)').nth(4).waitFor();
  await sleep(1500);
  return page;
}
/** Waits until the pop-up really shows live video. */
async function live(page) {
  await page.waitForFunction(() => window.eufyLive.card?.frames > 5, null, { timeout: 30000 });
  await sleep(600);
}
const tile = (page, title) => page.locator('eufy-live-tile', { hasText: title }).locator('.picture');
const shot = (page, name) => page.screenshot({ path: out + name + '.png' });
const DESKTOP = { width: 1440, height: 880, scale: 1.5 };
const PHONE = { width: 390, height: 800, scale: 2, dark: true };

let stop = await demo();
const desktop = await open(DESKTOP);
await shot(desktop, 'overview');
const phone = await open(PHONE);
await shot(phone, 'phone-overview');
await tile(phone, 'Driveway').click();
await live(phone);
await shot(phone, 'phone-live');
await phone.context().close();

// The doorbell's picture is 4:3: a taller window shows all of it.
await desktop.setViewportSize({ width: DESKTOP.width, height: 1010 });
await tile(desktop, 'Front door').click();
await live(desktop);
await shot(desktop, 'live');
await desktop.keyboard.press('Escape');
// A battery camera left open: three minutes in a real house, a few seconds here.
await desktop.setViewportSize(DESKTOP);
await desktop.evaluate(() => window.eufyLive.open({ entity: 'camera.garden_live', title: 'Garden', pause_after: 4 }));
await desktop.waitForFunction(() => window.eufyLive.card?.paused);
await desktop.locator('section[role=dialog] .close').blur();
await sleep(400);
const box = await desktop.locator('section[role=dialog]').boundingBox();
await desktop.screenshot({ path: out + 'paused.png',
  clip: { x: box.x - 28, y: box.y - 28, width: box.width + 56, height: box.height + 56 } });
await desktop.context().close();
await stop();

stop = await demo('--clips');
const clips = await open(DESKTOP);
await shot(clips, 'with-eufy-clips');
await clips.context().close();
await stop();
await browser.close();
