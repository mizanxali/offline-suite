// Real SDK in Chromium: two browser profiles (forms-a, forms-b) on one origin,
// linked over the SDK's BroadcastChannel tab transport, driving the Forms web
// screen. Needs the running dev server:
//   node apps/forms/tests/browser.mjs [http://localhost:5173/]
// Set SHOT=/path/prefix to save screenshots. Not covered: Bonjour, WebRTC
// Direct, the Mac app, the iPhone, or a network break (tabs on one origin
// cannot be separated); the Node replica tests cover offline submits.
import { chromium } from 'playwright';
import assert from 'node:assert/strict';

const origin = process.argv[2] ?? 'http://localhost:5173/';
const shot = async (page, name) => {
  if (!process.env.SHOT) return;
  await page.waitForTimeout(400); // let button transitions finish
  await page.screenshot({ path: `${process.env.SHOT}-${name}.png`, fullPage: true });
};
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
  await a.goto(origin + '?profile=forms-a');
  await b.goto(origin + '?profile=forms-b');
  await a.locator('.tile').first().waitFor();
  await b.locator('.tile').first().waitFor();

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
  console.log('linked forms-a and forms-b');

  const openForms = async (page) => {
    await page.getByLabel('Find apps').fill('forms');
    await button(page, 'Forms').click();
    await page.locator('.forms').waitFor();
  };
  await openForms(a);
  await openForms(b);

  // A builds a new form from scratch and publishes version 1.
  await button(a, 'New form').click();
  await a.getByLabel('Form title').fill('Lunch poll');
  await a.getByLabel('Question 1 title').fill('Pizza or tacos?');
  await a.getByLabel('Option 1', { exact: true }).fill('Pizza');
  await a.getByLabel('Option 2', { exact: true }).fill('Tacos');
  await a.getByRole('button', { name: 'Checkboxes' }).click();
  await a.getByLabel('Question 2 title').fill('Drinks');
  await a.getByLabel('Option 1', { exact: true }).nth(1).fill('Water');
  await a.getByLabel('Option 2', { exact: true }).nth(1).fill('Soda');
  await shot(a, 'builder');
  await button(a, 'Publish form').click();
  await a.getByText('Answers go to version 1.').waitFor();
  console.log('A published "Lunch poll" v1');

  // B sees it, fills it in and submits (and clicks submit twice).
  const item = (page) => page.locator('.forms-item', { hasText: 'Lunch poll' });
  await item(b).click();
  await b.getByRole('tab', { name: 'Fill in' }).click();
  await b.getByLabel('Tacos').check();
  await b.getByLabel('Water').check();
  await b.getByLabel('Soda').check();
  const submit = button(b, 'Submit');
  await submit.dblclick();
  await b.getByText('Response recorded').waitFor();
  console.log('B submitted');

  // A's responses view counts it once and draws the chart.
  await item(a).click();
  await a.getByRole('tab', { name: /^Responses/ }).click();
  await a.locator('.forms-count', { hasText: '1' }).waitFor();
  await a.getByRole('img', { name: 'Pizza or tacos?: Pizza 0, Tacos 1' }).waitFor();
  await a.getByRole('img', { name: 'Drinks: Water 1, Soda 1' }).waitFor();
  assert.equal(await item(a).locator('small').textContent(), 'v1 · 1 response');
  console.log('A shows 1 response and the chart');
  await shot(a, 'results');

  // A edits to version 2, removing the Drinks question. B's old answer stays readable.
  await a.getByRole('tab', { name: 'Questions' }).click();
  await a.getByRole('button', { name: 'Remove question' }).nth(1).click();
  await button(a, 'Publish version 2').click();
  await a.getByText('Published version 2.').waitFor();
  await item(b).filter({ hasText: 'v2' }).waitFor();
  await a.getByRole('tab', { name: /^Responses/ }).click();
  await a.getByText('Removed question').waitFor();
  await a.locator('.forms-response summary').first().click();
  await a.getByText('(removed later)').waitFor();
  console.log('A published v2; the v1 response still shows the removed question');
  await shot(a, 'v2');

  // B reloads: the form and the single response come back from its own store.
  await b.reload();
  await openForms(b);
  await item(b).filter({ hasText: 'v2 · 1 response' }).waitFor();
  console.log('B reloaded with v2 and 1 response');
  if (process.env.SHOT) {
    await item(b).click();
    await b.getByRole('tab', { name: 'Fill in' }).click();
    await shot(b, 'fill');
  }
  assert.deepEqual(errors, []);
  console.log('PASS');
} finally {
  await browser.close();
}
