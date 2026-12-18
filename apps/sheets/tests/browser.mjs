// Real SDK in Chromium: two browser profiles (sheets-a, sheets-b) on one
// origin, linked over the SDK's BroadcastChannel tab transport, editing one
// sheet through the Sheets web view. Needs the running dev server:
//   node apps/sheets/tests/browser.mjs [http://localhost:5173/]
// SHOT=/path/prefix also saves screenshots. Not covered: Bonjour, WebRTC
// Direct, the Mac app, iPhone, a network break (tabs on one origin cannot be
// separated) or Forms (the Node tests seed Forms documents instead).
import { chromium } from 'playwright';
import assert from 'node:assert/strict';

const origin = process.argv[2] ?? 'http://localhost:5173/';
const browser = await chromium.launch();
try {
  const ctx = await browser.newContext({
    permissions: ['clipboard-read', 'clipboard-write'],
    viewport: { width: 1360, height: 900 },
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
  await a.goto(origin + '?profile=sheets-a');
  await b.goto(origin + '?profile=sheets-b');
  await a.locator('.tile').first().waitFor();
  await b.locator('.tile').first().waitFor();

  // Link the two profiles from Devices.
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
  console.log('linked sheets-a and sheets-b');

  for (const page of [a, b]) {
    await page.getByLabel('Find apps').fill('sheets');
    await button(page, 'Sheets').click();
  }
  const cell = (page, key) => page.locator(`.sheets-grid td[data-cell="${key}"]`);
  const waitCell = (page, key, text) =>
    page.waitForFunction(
      ([k, t]) => document.querySelector(`.sheets-grid td[data-cell="${k}"]`)?.textContent === t,
      [key, text],
    );
  const bars = (page) =>
    page.$$eval('.sheets-chart svg rect', (rs) => rs.map((r) => Number(r.getAttribute('height')).toFixed(1)));

  // First demo: the sample budget's total and chart on both profiles.
  await button(a, 'Sample budget').click();
  await waitCell(a, 'B7', '585');
  await waitCell(b, 'B7', '585');
  assert.equal((await bars(a)).length, 4);
  assert.deepEqual(await bars(b), await bars(a));
  console.log('sample sheet arrived on B with total 585 and the same 4 bars');

  // A edits Train by typing into the cell; B recalculates and redraws.
  const before = await bars(b);
  await cell(a, 'B2').click();
  await a.keyboard.type('400');
  await a.keyboard.press('Enter');
  await waitCell(a, 'B7', '865');
  await waitCell(b, 'B7', '865');
  await b.waitForFunction(
    (old) => JSON.stringify([...document.querySelectorAll('.sheets-chart svg rect')].map((r) => Number(r.getAttribute('height')).toFixed(1))) !== old,
    JSON.stringify(before),
  );
  assert.deepEqual(await bars(b), await bars(a));
  console.log('A typed 400 into B2: both show 865 and both charts redrew');

  // B writes a formula through the formula bar; A sees the value.
  await cell(b, 'D2').click();
  await b.getByLabel('Contents of D2').fill('=B7/COUNT(B2:B5)');
  await b.getByLabel('Contents of D2').press('Enter');
  await waitCell(b, 'D2', '216.25');
  await waitCell(a, 'D2', '216.25');
  console.log('B wrote =B7/COUNT(B2:B5) in D2: both show 216.25');

  // Errors are visible and explained.
  await cell(a, 'E1').click();
  await a.keyboard.type('=E1+1');
  await a.keyboard.press('Enter');
  await waitCell(a, 'E1', '#CYCLE!');
  await cell(a, 'E1').click();
  await a.getByText('#CYCLE! E1 refers to itself.').waitFor();
  console.log('a self-reference shows #CYCLE! with an explanation');

  // Switch the chart to a line on B; A follows.
  await button(b, 'Line').click();
  await a.waitForFunction(() => document.querySelectorAll('.sheets-chart svg polyline').length === 1);
  console.log('B switched the chart to a line; A redrew it');

  if (process.env.SHOT) {
    await a.screenshot({ path: process.env.SHOT + '-a.png' });
    await button(a, 'Form responses').click();
    await a.screenshot({ path: process.env.SHOT + '-forms.png' });
    await button(a, 'Grid').click();
  }

  // Reload B: the sheet comes back from its own store.
  await b.reload();
  await b.getByLabel('Find apps').fill('sheets');
  await button(b, 'Sheets').click();
  await waitCell(b, 'B7', '865');
  await waitCell(b, 'D2', '216.25');
  console.log('B reloaded with the merged sheet');
  assert.deepEqual(errors, []);
  console.log('PASS');
} finally {
  await browser.close();
}
