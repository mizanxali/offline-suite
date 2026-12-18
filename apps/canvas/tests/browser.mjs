// Real SDK in Chromium: two browser profiles (canvas-a, canvas-b) on one
// origin, linked over the SDK's BroadcastChannel tab transport, drawing on one
// board through the Canvas web view. Needs the dev server already running:
//   npm run dev            (in another terminal)
//   node apps/canvas/tests/browser.mjs [http://localhost:5173/]
// SHOTS=/tmp/canvas saves screenshots. Not covered: Bonjour, WebRTC Direct,
// the Mac app, iPhone, or a network break (tabs on one origin cannot be
// separated); the Node replica tests cover offline and reconnect.
import { chromium } from 'playwright';
import assert from 'node:assert/strict';

const origin = process.argv[2] ?? 'http://localhost:5173/';
const shots = process.env.SHOTS;
const browser = await chromium.launch();
try {
  const ctx = await browser.newContext({
    permissions: ['clipboard-read', 'clipboard-write'],
    viewport: { width: 1280, height: 900 },
  });
  const errors = [];
  ctx.on('page', (page) => {
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
    page.setDefaultTimeout(15000);
  });
  const a = await ctx.newPage(),
    b = await ctx.newPage();
  const button = (page, name) => page.getByRole('button', { name, exact: true });
  await a.goto(origin + '?profile=canvas-a');
  await b.goto(origin + '?profile=canvas-b');
  await a.locator('.tile').first().waitFor();
  await b.locator('.tile').first().waitFor();

  // Link the two profiles as a person would, from Devices.
  await a.locator('.connection').click();
  await b.locator('.connection').click();
  await button(a, 'Create link code').click();
  await a.bringToFront();
  await button(a, 'Copy link code').click();
  await button(a, 'Copied').waitFor();
  const code = await a.evaluate(() => navigator.clipboard.readText());
  await b.bringToFront();
  await b.locator('summary').click();
  await b.getByLabel('Link code', { exact: true }).fill(code);
  await button(b, 'Join').click();
  await b.locator('.device').nth(1).waitFor();
  await a.locator('.device').nth(1).waitFor();
  await button(a, 'Close devices').click();
  await button(b, 'Close devices').click();
  console.log('linked canvas-a and canvas-b');

  for (const page of [a, b]) {
    await page.getByLabel('Find apps').fill('canvas');
    await button(page, 'Canvas').click();
  }
  await button(a, 'New board').first().click();
  await a.locator('.cv-stage svg').waitFor();
  await a.getByLabel('Board title').fill('Shared sketch');
  await a.getByLabel('Board title').press('Enter');
  // B opens the most recently edited board on its own.
  await b.locator('.cv-stage svg').waitFor();
  await b.waitForFunction(() => document.querySelector('select[aria-label="Board"]')?.selectedOptions[0]?.text === 'Shared sketch');
  console.log('B opened the board A created');

  const durable = (page) => page.locator('.cv-svg path[opacity="1"]').count();
  const previews = (page) => page.locator('.cv-svg path[opacity="0.6"]').count();
  const box = await a.locator('.cv-stage').boundingBox();
  const at = (x, y) => [box.x + x, box.y + y];

  // A draws slowly. Before the pointer lifts, B shows the live preview.
  await a.bringToFront();
  await a.mouse.move(...at(120, 200));
  await a.mouse.down();
  for (let i = 1; i <= 40; i++) await a.mouse.move(...at(120 + i * 12, 200 + Math.sin(i / 4) * 60), { steps: 2 });
  await b.waitForFunction(() => document.querySelectorAll('.cv-svg path[opacity="0.6"]').length === 1);
  await b.locator('.cv-live').waitFor();
  assert.equal(await durable(b), 0, 'nothing durable on B while A is still drawing');
  if (shots) await b.screenshot({ path: `${shots}-b-live.png` });
  console.log('B shows the stroke while A is still drawing');
  await a.mouse.up();
  await b.waitForFunction(() => document.querySelectorAll('.cv-svg path[opacity="1"]').length === 1);
  await b.waitForFunction(() => !document.querySelectorAll('.cv-svg path[opacity="0.6"]').length);
  const [da, db] = await Promise.all(
    [a, b].map((p) => p.locator('.cv-svg path[opacity="1"]').first().getAttribute('d')),
  );
  assert.equal(da, db, 'B holds the same durable stroke as A');
  console.log('B replaced the preview with the durable stroke');

  // A rectangle and an arrow in other colors.
  await button(a, 'Rectangle').click();
  await button(a, 'Blue').click();
  await a.mouse.move(...at(200, 320));
  await a.mouse.down();
  await a.mouse.move(...at(420, 450), { steps: 8 });
  await a.mouse.up();
  await button(a, 'Arrow').click();
  await a.mouse.move(...at(500, 420));
  await a.mouse.down();
  await a.mouse.move(...at(700, 330), { steps: 8 });
  await a.mouse.up();
  await b.waitForFunction(() => document.querySelectorAll('.cv-svg path[opacity="1"]').length === 3);
  console.log('shapes arrived on B');

  // B adds a sticky note and types; A sees the text.
  await b.bringToFront();
  await button(b, 'Sticky note').click();
  const bbox = await b.locator('.cv-stage').boundingBox();
  await b.mouse.click(bbox.x + 860, bbox.y + 160);
  const noteB = b.getByLabel('Note text');
  await noteB.waitFor();
  await noteB.click();
  await b.keyboard.type('Ship it 🚀', { delay: 20 });
  await a.waitForFunction(() => document.querySelector('textarea[aria-label="Note text"]')?.value === 'Ship it 🚀');
  console.log('sticky note text reached A');
  if (shots) await a.screenshot({ path: `${shots}-a.png` });

  // A erases the freehand stroke; it disappears on B.
  await a.bringToFront();
  await button(a, 'Eraser').click();
  await a.mouse.move(...at(120 + 20 * 12 - 5, 120));
  await a.mouse.down();
  await a.mouse.move(...at(120 + 20 * 12 + 5, 300), { steps: 12 });
  await a.mouse.up();
  await b.waitForFunction(() => document.querySelectorAll('.cv-svg path[opacity="1"]').length === 2);
  console.log('erase reached B');

  // B reloads: everything comes back from its own durable store.
  await b.reload();
  await b.getByLabel('Find apps').fill('canvas');
  await button(b, 'Canvas').click();
  await b.waitForFunction(() => document.querySelectorAll('.cv-svg path[opacity="1"]').length === 2);
  await b.waitForFunction(() => document.querySelector('textarea[aria-label="Note text"]')?.value === 'Ship it 🚀');
  if (shots) await b.screenshot({ path: `${shots}-b-reloaded.png` });
  console.log('B reloaded the board from durable data');
  assert.equal(await previews(b), 0);
  assert.deepEqual(errors, []);
  console.log('PASS');
} finally {
  await browser.close();
}
