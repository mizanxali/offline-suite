// Real SDK in Chromium: two durable browser profiles (docs-a, docs-b) on one
// origin, linked over the SDK's BroadcastChannel tab transport, editing one
// document through the Docs web view. Needs a running dev server:
//   npm run dev            (in another terminal)
//   node apps/docs/tests/browser.mjs [http://localhost:5173]
// Not covered: Bonjour, WebRTC Direct, the Mac app, iPhone, or a network break
// (tabs on one origin cannot be separated); the Node replica tests cover the
// separate-and-reconnect merge with the same engine.
import { chromium } from 'playwright';
import assert from 'node:assert/strict';

const origin = process.argv[2] ?? 'http://localhost:5173/';
const browser = await chromium.launch();
try {
  const ctx = await browser.newContext({
    permissions: ['clipboard-read', 'clipboard-write'],
    viewport: { width: 1280, height: 900 },
  });
  const errors = [];
  ctx.on('page', (page) => {
    page.on('pageerror', (e) => errors.push(e.message));
    page.setDefaultTimeout(15000);
  });
  const a = await ctx.newPage(),
    b = await ctx.newPage();
  const button = (page, name) => page.getByRole('button', { name, exact: true });
  await a.goto(origin + '?profile=docs-a');
  await b.goto(origin + '?profile=docs-b');
  await a.locator('.tile').first().waitFor();
  await b.locator('.tile').first().waitFor();

  // Link the two profiles exactly as a person would, from Devices.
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
  console.log('linked docs-a and docs-b');

  for (const page of [a, b]) {
    await page.getByLabel('Find apps').fill('docs');
    await button(page, 'Docs').click();
  }
  await button(a, 'New document').click();
  const body = (page) => page.getByLabel('Document text');
  const value = (page) => body(page).inputValue();
  const waitText = (page, text) =>
    page.waitForFunction(
      (t) => document.querySelector('textarea[aria-label="Document text"]')?.value === t,
      text,
    );
  await a.getByLabel('Title').fill('Shared 🌊 notes');
  await expectEnabled(body(a));
  await body(a).click();
  await a.keyboard.type('Hello 🌊 from A.\nSecond line 👨‍👩‍👧.');
  await b.getByRole('button', { name: 'Shared 🌊 notes' }).click();
  await waitText(b, 'Hello 🌊 from A.\nSecond line 👨‍👩‍👧.');
  console.log('A → B typing arrived:', JSON.stringify(await value(b)));

  // B types in the middle of the first paragraph; A's caret, at the end, must stay at the end.
  await body(a).click();
  await a.keyboard.press('ControlOrMeta+End');
  await body(b).click();
  await b.evaluate(() => {
    const el = document.querySelector('textarea[aria-label="Document text"]');
    const at = el.value.indexOf(' from');
    el.setSelectionRange(at, at);
  });
  await b.keyboard.type(' there');
  const together = 'Hello 🌊 there from A.\nSecond line 👨‍👩‍👧.';
  await waitText(a, together);
  const caret = await a.evaluate(() => {
    const el = document.querySelector('textarea[aria-label="Document text"]');
    return [el.selectionStart, el.value.length];
  });
  assert.equal(caret[0], caret[1], 'A caret stayed at the end through B’s edit');
  console.log('B → A typing arrived and A’s caret stayed put:', JSON.stringify(together));

  // Both type at once into different parts of the same paragraph.
  await a.evaluate(() => {
    const el = document.querySelector('textarea[aria-label="Document text"]');
    el.setSelectionRange(5, 5);
  });
  await b.evaluate(() => {
    const el = document.querySelector('textarea[aria-label="Document text"]');
    const at = el.value.indexOf('.\n');
    el.setSelectionRange(at, at);
  });
  await Promise.all([a.keyboard.type(' big', { delay: 15 }), b.keyboard.type(' 🎉', { delay: 15 })]);
  const merged = 'Hello big 🌊 there from A 🎉.\nSecond line 👨‍👩‍👧.';
  await waitText(a, merged);
  await waitText(b, merged);
  console.log('simultaneous typing merged on both:', JSON.stringify(merged));

  if (process.env.SHOT) await a.screenshot({ path: process.env.SHOT });
  // Reload B: durable text and title come back from its own store.
  await b.reload();
  await b.getByLabel('Find apps').fill('docs');
  await button(b, 'Docs').click();
  await b.getByRole('button', { name: 'Shared 🌊 notes' }).click();
  await waitText(b, merged);
  console.log('B reloaded with the merged text');
  assert.deepEqual(errors, []);
  console.log('PASS');
} finally {
  await browser.close();
}

async function expectEnabled(locator) {
  for (let i = 0; i < 100; i++) {
    if (await locator.isEnabled()) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw Error('editor never became ready');
}
