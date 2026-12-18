// Real SDK in Chromium: two browser profiles (contacts-a, contacts-b) on one
// origin, linked over the SDK's BroadcastChannel tab transport, driving the
// Contacts web screen (through tests/harness/ when the running shell does not
// list Contacts yet). Needs the running dev server:
//   node apps/contacts/tests/browser.mjs [http://localhost:5173/]
// Set SHOT=/path/prefix to save screenshots. Not covered: Bonjour, WebRTC
// Direct, the Mac app, the iPhone, or a network break (tabs on one origin
// cannot be separated); the Node replica tests cover offline edits.
import { chromium } from 'playwright';
import assert from 'node:assert/strict';

const origin = process.argv[2] ?? 'http://localhost:5173/';
const shot = async (page, name) => {
  if (!process.env.SHOT) return;
  await page.waitForTimeout(400);
  await page.screenshot({ path: `${process.env.SHOT}-${name}.png`, fullPage: true });
};
const FAKE = 'off1q' + 'x'.repeat(39);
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
  await a.goto(origin + '?profile=contacts-a');
  await b.goto(origin + '?profile=contacts-b');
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
  console.log('linked contacts-a and contacts-b');

  // Is Contacts installed in this dev server's shell? A server started before
  // apps/contacts existed does not list it; then use tests/harness.
  await a.getByLabel('Find apps').fill('contacts');
  await button(a, 'Contacts').click();
  const inShell = await a
    .locator('.contacts')
    .waitFor({ timeout: 3000 })
    .then(() => true)
    .catch(() => false);
  const harness = new URL(`/@fs${process.cwd()}/apps/contacts/tests/harness/index.html`, origin).href;
  const open = async (page, profile) => {
    if (inShell) {
      await page.goto(origin + '?profile=' + profile);
      await page.getByLabel('Find apps').fill('contacts');
      await button(page, 'Contacts').click();
    } else await page.goto(harness + '?profile=' + profile);
    await page.locator('.contacts-head').waitFor();
  };
  console.log(inShell ? 'Contacts is listed in the shell' : 'shell does not list Contacts yet; using tests/harness');
  await open(a, 'contacts-a');
  await open(b, 'contacts-b');
  const item = (page, name) => page.locator('.contacts-item', { hasText: name });

  // A adds a card.
  await button(a, 'New contact').click();
  await a.getByLabel('First name').fill('Jo');
  await a.getByLabel('Last name').fill('March');
  await button(a, 'Add phone').click();
  await a.getByLabel('phone 1', { exact: true }).fill('+1 555 0100');
  await button(a, 'Save').click();
  await a.locator('.contacts-card h2', { hasText: 'Jo March' }).waitFor();
  console.log('A added Jo March');

  // B opens the editor and changes the number, leaving it open…
  await item(b, 'Jo March').click();
  await button(b, 'Edit').click();
  await b.getByLabel('phone 1', { exact: true }).fill('+1 555 0199');
  // …while A changes the name and saves.
  await button(a, 'Edit').click();
  await a.getByLabel('First name').fill('Josephine');
  await button(a, 'Save').click();
  await a.locator('.contacts-card h2', { hasText: 'Josephine March' }).waitFor();
  // B's open editor takes the new name and keeps its own number.
  await b.getByText('Updated with changes from another device.').waitFor();
  assert.equal(await b.getByLabel('First name').inputValue(), 'Josephine');
  assert.equal(await b.getByLabel('phone 1', { exact: true }).inputValue(), '+1 555 0199');
  await shot(b, 'rebased-editor');
  await button(b, 'Save').click();
  for (const page of [a, b]) {
    await page.locator('.contacts-card h2', { hasText: 'Josephine March' }).waitFor();
    await page.locator('.contacts-entry', { hasText: '+1 555 0199' }).waitFor();
  }
  console.log('both show Josephine March with +1 555 0199');

  // Two cards with the same name: the picker tells them apart.
  for (const [company, address] of [
    ['Acme', FAKE],
    ['Studio', FAKE.slice(0, -1) + 'y'],
  ]) {
    await button(a, 'New contact').click();
    await a.getByLabel('First name').fill('Alex');
    await a.getByLabel('Last name').fill('Kim');
    await a.getByLabel('Company').fill(company);
    await button(a, 'Add device address').click();
    await a.getByLabel('device address 1', { exact: true }).fill(address);
    await button(a, 'Save').click();
    await a.locator('.contacts-card', { hasText: company }).waitFor();
  }
  await item(b, 'Studio').waitFor();
  await button(b, 'Try the picker').click();
  const rows = b.locator('.contacts-picker-row', { hasText: 'Alex Kim' });
  await rows.nth(1).waitFor();
  assert.deepEqual(await rows.locator('small').allTextContents(), ['Acme', 'Studio']);
  // Jo has no device address, so the picker shows the card but cannot pick it.
  assert.equal(await b.locator('.contacts-picker-row', { hasText: 'Josephine' }).isDisabled(), true);
  await shot(b, 'picker');
  await rows.filter({ hasText: 'Studio' }).click();
  const handed = b.locator('.contacts-banner', { hasText: 'Handed to open apps' });
  await handed.waitFor();
  assert.match(await handed.textContent(), /Alex Kim .*off1qxxx…xxxxy/);
  console.log('picker chose the Studio Alex Kim by ID and address');

  // A sets a photo; B fetches the bytes from A and shows them.
  const png = Buffer.from(
    await a.evaluate(async () => {
      const c = document.createElement('canvas');
      c.width = 400;
      c.height = 300;
      const g = c.getContext('2d');
      g.fillStyle = '#6356c1';
      g.fillRect(0, 0, 400, 300);
      g.fillStyle = '#f4c542';
      g.beginPath();
      g.arc(200, 150, 90, 0, 7);
      g.fill();
      return c.toDataURL('image/png').split(',')[1];
    }),
    'base64',
  );
  await item(a, 'Josephine March').click();
  await a.locator('.contacts-card input[type=file]').setInputFiles({ name: 'jo.png', mimeType: 'image/png', buffer: png });
  await a.locator('.contacts-card img.contacts-avatar').waitFor();
  await b.locator('.contacts-overlay').waitFor({ state: 'detached' }).catch(() => {});
  await item(b, 'Josephine March').click();
  await b.locator('.contacts-card img.contacts-avatar').waitFor();
  const size = await b.locator('.contacts-card img.contacts-avatar').evaluate((img) => [img.naturalWidth, img.naturalHeight]);
  assert.deepEqual(size, [256, 256]);
  console.log('B shows the photo A set (256 x 256 JPEG fetched from A)');

  // B reloads: everything comes back from its own store.
  await open(b, 'contacts-b');
  await item(b, 'Josephine March').click();
  await b.locator('.contacts-entry', { hasText: '+1 555 0199' }).waitFor();
  await b.locator('.contacts-card img.contacts-avatar').waitFor();
  console.log('B reloaded with the merged card and the cached photo');
  await shot(b, 'card');
  assert.deepEqual(errors, []);
  console.log('PASS');
} finally {
  await browser.close();
}
