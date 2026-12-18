// Real SDK in Chromium: two durable browser profiles (sites-a, sites-b) on
// one origin, linked over the SDK's BroadcastChannel tab transport from the
// shell's Devices panel. The Sites view is mounted through tests/harness/
// (the same `openClient` runtime and real SDK node as the shell), or through
// the shell itself when it already lists Sites. A creates the sample wiki and
// publishes it; B opens the published version, receives the image by itself,
// follows a page link, and still sees the published text after A edits the
// draft. B then reloads and the image renders from its own cache.
// Needs the running dev server:
//   node apps/sites/tests/browser.mjs [http://localhost:5173/]
// Not covered: Bonjour, WebRTC Direct, the Mac app, iPhone, or a network
// break (tabs on one origin cannot be separated). The Node replica tests
// cover those flows with the same engine.
import { chromium } from 'playwright';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

const origin = process.argv[2] ?? 'http://localhost:5173/';
const sha = (x) => createHash('sha256').update(Buffer.from(x)).digest('hex');
const browser = await chromium.launch();
try {
  const ctx = await browser.newContext({
    permissions: ['clipboard-read', 'clipboard-write'],
    viewport: { width: 1360, height: 900 },
  });
  const errors = [];
  ctx.on('page', (page) => {
    page.on('pageerror', (e) => errors.push(e.message));
    page.setDefaultTimeout(20000);
  });
  const a = await ctx.newPage(),
    b = await ctx.newPage();
  const button = (page, name) => page.getByRole('button', { name, exact: true });
  await a.goto(origin + '?profile=sites-a');
  await b.goto(origin + '?profile=sites-b');
  await a.locator('.tile').first().waitFor();
  await b.locator('.tile').first().waitFor();

  // Link the two profiles from Devices.
  await a.locator('.connection').click();
  await b.locator('.connection').click();
  await a.waitForTimeout(500);
  if ((await a.locator('.device').count()) < 2) {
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
    console.log('linked sites-a and sites-b');
  } else console.log('sites-a and sites-b were already linked');
  await button(a, 'Close devices').click();
  await button(b, 'Close devices').click();

  await a.getByLabel('Find apps').fill('sites');
  await button(a, 'Sites').click();
  const inShell = await a
    .locator('.sites-head')
    .waitFor({ timeout: 3000 })
    .then(() => true)
    .catch(() => false);
  const harness = new URL(`/@fs${process.cwd()}/apps/sites/tests/harness/index.html`, origin).href;
  const openSites = async (page, profile) => {
    if (inShell) {
      await page.goto(origin + '?profile=' + profile);
      await page.getByLabel('Find apps').fill('sites');
      await button(page, 'Sites').click();
    } else await page.goto(harness + '?profile=' + profile);
    await page.locator('.sites-head').waitFor();
  };
  console.log(
    inShell ? 'Sites is listed in the shell' : 'shell does not list Sites yet; using tests/harness',
  );
  await openSites(a, 'sites-a');
  await openSites(b, 'sites-b');

  // A: create the sample wiki and publish it.
  await button(a, 'Sample wiki').click();
  await a.getByLabel('Page text').waitFor();
  await a.locator('.sites-preview img').waitFor();
  const site = await a.getByLabel('Site', { exact: true }).inputValue();
  await button(a, 'Publish').click();
  await a.getByText('Version 1 is up to date').waitFor();
  const imageA = await a
    .locator('.sites-preview img')
    .evaluate(async (img) =>
      Array.from(new Uint8Array(await (await fetch(img.src)).arrayBuffer())),
    );
  console.log(`A published version 1 of site ${site} with a ${imageA.length} byte image`);

  // B: open that site's published version. The image arrives by itself.
  await b
    .getByLabel('Site', { exact: true })
    .locator(`option[value="${site}"]`)
    .waitFor({ state: 'attached' });
  await b.getByLabel('Site', { exact: true }).selectOption(site);
  await button(b, 'Published').click();
  await b.locator('.sites-view h1', { hasText: 'Field station wiki' }).waitFor();
  await b.locator('.sites-view img').waitFor();
  const imageB = await b
    .locator('.sites-view img')
    .evaluate(async (img) =>
      Array.from(new Uint8Array(await (await fetch(img.src)).arrayBuffer())),
    );
  assert.equal(sha(imageB), sha(imageA));
  console.log(
    'B shows the published home page; image sha256 matches A:',
    sha(imageA).slice(0, 16) + '…',
  );

  // Follow a page link inside the content.
  await b
    .locator('.sites-view')
    .getByRole('button', { name: 'Getting started', exact: true })
    .click();
  await b.locator('.sites-view h1', { hasText: 'Getting started' }).waitFor();
  console.log('B followed a link to "Getting started"');

  // A edits the draft. B's published view does not change; its draft view does.
  const area = a.getByLabel('Page text');
  await area.click();
  await area.evaluate((el) => el.setSelectionRange(el.value.length, el.value.length));
  await a.keyboard.type('\n\nDraft line from A <script>alert(1)</script>');
  await area.blur();
  await a.getByText('Draft differs from version 1').waitFor();
  await b.locator('.sites-nav').getByRole('button', { name: 'Home', exact: true }).click();
  await b.locator('.sites-view h1', { hasText: 'Field station wiki' }).waitFor();
  await button(b, 'Draft').click();
  await b.locator('.sites-preview', { hasText: 'Draft line from A' }).waitFor();
  assert.equal(await b.locator('.sites-preview script').count(), 0);
  await button(b, 'Published').click();
  await b.locator('.sites-view h1', { hasText: 'Field station wiki' }).waitFor();
  assert.equal(await b.locator('.sites-view', { hasText: 'Draft line from A' }).count(), 0);
  console.log(
    'A draft edit reached B as a draft only; the published page is unchanged; the typed <script> is text',
  );

  // Reload B: the published site and image open from its own storage.
  await openSites(b, 'sites-b');
  await b.getByLabel('Site', { exact: true }).selectOption(site);
  await button(b, 'Published').click();
  await b.locator('.sites-view img').waitFor();
  console.log('after reload, B renders the published site and image from its cache');
  await b.waitForTimeout(400);
  await b.screenshot({ path: process.env.SITES_SCREENSHOT ?? '/tmp/sites-b.png' });
  await a.screenshot({
    path: (process.env.SITES_SCREENSHOT ?? '/tmp/sites-b.png').replace('-b', '-a'),
  });
  assert.deepEqual(errors, []);
  console.log('no page errors');
} finally {
  await browser.close();
}
