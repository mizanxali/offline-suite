// Real SDK in Chromium: two separate people (fresh, unlinked browser profiles
// on one origin, over the SDK's BroadcastChannel tab transport) and the
// Sites screen in the shell. A publishes the sample wiki and shares it with
// B's typed address from the Share panel. B finds it under "Shared with me",
// opens it read only with its image, and sees a later publish arrive by
// itself. A then removes B, publishes again, and B keeps the old version.
// Needs the running dev server:
//   node apps/sites/tests/share.mjs [http://localhost:5173/]
// Not covered: the Contacts picker path (the address is typed), Bonjour,
// WebRTC Direct, the Mac app, iPhone, or a network break.
import { chromium } from 'playwright';
import assert from 'node:assert/strict';

const origin = process.argv[2] ?? 'http://localhost:5173/';
const run = Date.now().toString(36);
const browser = await chromium.launch();
try {
  const ctx = await browser.newContext({
    permissions: ['clipboard-read', 'clipboard-write'],
    viewport: { width: 1360, height: 900 },
  });
  const errors = [];
  ctx.on('page', (page) => {
    page.on('pageerror', (e) => errors.push(e.message));
    page.setDefaultTimeout(30000);
  });
  const a = await ctx.newPage(),
    b = await ctx.newPage();
  const button = (page, name) => page.getByRole('button', { name, exact: true });
  const openSites = async (page, profile) => {
    await page.bringToFront();
    await page.goto(`${origin}?profile=${profile}`);
    await page.locator('.tile').first().waitFor();
    await page.getByLabel('Find apps').fill('sites');
    await button(page, 'Sites').click();
    const create = button(page, 'Create workspace on this device');
    const fresh = await create
      .waitFor({ timeout: 4000 })
      .then(() => true)
      .catch(() => false);
    if (fresh) await create.click();
    await page
      .locator('.sites-head')
      .waitFor()
      .catch(async (e) => {
        console.log((await page.locator('body').innerText()).slice(0, 600));
        throw e;
      });
  };
  await openSites(a, `sites-share-a-${run}`);
  await openSites(b, `sites-share-b-${run}`);
  const addrB = await b.locator('.sites-me code').getAttribute('title');
  const addrA = await a.locator('.sites-me code').getAttribute('title');
  assert.match(addrB, /^off1/);
  assert.notEqual(addrA, addrB);
  console.log('two separate people opened Sites');

  // A publishes and shares with B's address.
  await a.bringToFront();
  await button(a, 'Sample wiki').click();
  await a.locator('.sites-preview img').waitFor();
  await button(a, 'Publish').click();
  await a.getByText('Version 1 is up to date').waitFor();
  await a.getByRole('button', { name: /^Share/ }).first().click();
  const panel = a.getByRole('region', { name: 'Share with a person' });
  await panel.getByPlaceholder('off1…').fill(addrB);
  await panel.getByRole('button', { name: /^Share$/ }).click();
  await panel.getByText(/^Shared with them\./).waitFor({ timeout: 60000 });
  await panel.locator('.sites-reader-space li').first().waitFor();
  assert.equal(await panel.locator('.sites-reader-space li').count(), 1);
  await a.screenshot({ path: '/tmp/sites-share-panel.png' });
  console.log('A shared version 1 with B; B is listed as a reader');

  // B finds it under "Shared with me" and reads it, read only, with the image.
  await b.bringToFront();
  const pick = b.getByLabel('Site', { exact: true });
  await pick.locator('optgroup[label^="Shared with me"] option').first().waitFor({ state: 'attached' });
  // With no sites of its own, B opens the shared site by default.
  await b.locator('.sites-badge', { hasText: 'Read only' }).waitFor();
  await b.locator('.sites-view h1', { hasText: 'Field station wiki' }).waitFor();
  await b.locator('.sites-view img').waitFor({ timeout: 60000 });
  assert.equal(await button(b, 'Publish').count(), 0, 'no Publish for a reader');
  assert.equal(await button(b, 'Draft').count(), 0, 'no Draft for a reader');
  assert.equal(await b.getByLabel('Page text').count(), 0, 'no editor for a reader');
  console.log('B opened the shared site read only, and its image arrived from A');

  // A edits and publishes again: B's view moves to version 2 by itself.
  await a.bringToFront();
  await panel.getByRole('button', { name: 'Close sharing' }).click();
  const area = a.getByLabel('Page text');
  await area.click();
  await area.evaluate((el) => el.setSelectionRange(el.value.length, el.value.length));
  await a.keyboard.type('\n\nSecond edition line.');
  await area.blur();
  await a.getByText('Draft differs from version 1').waitFor();
  await button(a, 'Publish').click();
  await a.getByText('Version 2 is up to date').waitFor();
  await b.bringToFront();
  await b.locator('.sites-nav small', { hasText: 'Version 2' }).waitFor();
  await b.locator('.sites-view', { hasText: 'Second edition line.' }).waitFor();
  console.log('A published version 2; B shows it without doing anything');

  // A removes B, then publishes version 3. B keeps version 2.
  await a.bringToFront();
  await a.getByRole('button', { name: /^Share/ }).first().click();
  await panel.getByRole('button', { name: /^Remove / }).click();
  await panel.getByText(/^Removed /).waitFor();
  await panel.getByText('No one else is in this space.').waitFor();
  await panel.getByRole('button', { name: 'Close sharing' }).click();
  await area.click();
  await area.evaluate((el) => el.setSelectionRange(el.value.length, el.value.length));
  await a.keyboard.type('\n\nThird edition line.');
  await area.blur();
  await a.getByText('Draft differs from version 2').waitFor();
  await button(a, 'Publish').click();
  await a.getByText('Version 3 is up to date').waitFor();
  await b.bringToFront();
  await b.waitForTimeout(3000);
  assert.equal(await b.locator('.sites-view', { hasText: 'Third edition line.' }).count(), 0);
  await b.locator('.sites-nav small', { hasText: 'Version 2' }).waitFor();
  console.log('A removed B and published version 3; B still shows version 2');

  await a.screenshot({ path: '/tmp/sites-share-a.png' });
  await b.screenshot({ path: '/tmp/sites-share-b.png' });
  assert.deepEqual(errors, []);
  console.log('no page errors');
} finally {
  await browser.close();
}
