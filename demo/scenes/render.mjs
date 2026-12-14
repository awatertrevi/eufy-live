// Renders the drawings to the JPEGs the demo plays: `node demo/scenes/render.mjs` after changing an SVG.
// A scene with an "event" group is rendered twice, without and with it. Needs Playwright:
// `npm install --no-save playwright` and `npx playwright install webkit`.
import { readdirSync, readFileSync } from 'node:fs';
import { webkit } from 'playwright';

const here = new URL('.', import.meta.url);
const browser = await webkit.launch();
const page = await browser.newPage();
for (const file of readdirSync(here).filter(name => name.endsWith('.svg'))) {
  const svg = readFileSync(new URL(file, here), 'utf8');
  const [, width, height] = /viewBox="0 0 (\d+) (\d+)"/.exec(svg);
  await page.setViewportSize({ width: Number(width), height: Number(height) });
  await page.setContent(`<body style="margin:0">${svg}</body>`);
  const name = file.replace('.svg', '');
  const save = suffix => page.screenshot({ path: new URL(name + suffix + '.jpg', here).pathname, quality: 88 });
  await save('');
  if (svg.includes('id="event"')) {
    await page.evaluate(() => document.getElementById('event').setAttribute('visibility', 'visible'));
    await save('-event');
  }
}
await browser.close();
