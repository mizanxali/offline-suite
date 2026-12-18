// Real SDK in Chromium: the shell's Drive and Photos picker (`asset.pick`)
// over Mail, Slides and Sites, then honest availability on a second linked
// profile. Uses a running dev server and fresh profiles:
//   node tests/picker.mjs [http://localhost:5173/]
// Set SHOT=/path/prefix to save screenshots. Covers the web shell only. The
// iPhone sheet (clients/mobile/AssetPicker.tsx) is type-checked, not run.
import { chromium } from 'playwright';
import assert from 'node:assert/strict';

const origin = process.argv[2] ?? 'http://localhost:5173/';
const run = Date.now().toString(36);
// A 2 × 2 PNG.
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAFklEQVR4nGP8z8Dwn4GBgYGJAQoAAP//AwB3BwH+0k4QXAAAAABJRU5ErkJggg==',
  'base64',
);
const shot = async (page, name) => {
  if (!process.env.SHOT) return;
  await page.waitForTimeout(400);
  await page.screenshot({ path: `${process.env.SHOT}-${name}.png` });
};
const browser = await chromium.launch();
const errors = [];
try {
  const ctx = await browser.newContext({
    permissions: ['clipboard-read', 'clipboard-write'],
    viewport: { width: 1280, height: 900 },
  });
  ctx.on('page', (page) => {
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
    page.setDefaultTimeout(15000);
  });
  const a = await ctx.newPage();
  const button = (page, name) => page.getByRole('button', { name, exact: true });
  const open = async (page, name) => {
    if (
      await button(page, 'All apps')
        .isVisible()
        .catch(() => false)
    )
      await button(page, 'All apps').click();
    await page.getByLabel('Find apps').fill(name.toLowerCase());
    await page.locator('.tile', { hasText: name }).click();
  };
  const picker = (page) => page.locator('dialog.picker[open]');
  const closed = (page) => page.locator('dialog.picker[open]').waitFor({ state: 'hidden' });

  await a.goto(origin + `?profile=picker-a-${run}`);
  await a.locator('.tile').first().waitFor();
  await button(a, 'Create workspace').click();
  await a.getByLabel('Shared pad').waitFor();

  await open(a, 'Drive');
  await button(a, 'Upload').waitFor();
  await a
    .locator('input[type=file][multiple]')
    .first()
    .setInputFiles([
      { name: 'Logo.png', mimeType: 'image/png', buffer: PNG },
      { name: 'Notes.txt', mimeType: 'text/plain', buffer: Buffer.from('hello') },
    ]);
  await a.getByText('Notes.txt').first().waitFor();
  await open(a, 'Photos');
  await a
    .locator('input[type=file][accept="image/*"][multiple]')
    .setInputFiles([{ name: 'Beach.png', mimeType: 'image/png', buffer: PNG }]);
  await a
    .getByText('Beach.png')
    .first()
    .waitFor()
    .catch(() => a.waitForTimeout(1500));

  // Mail: cancel keeps the draft; a pick attaches without leaving it.
  await open(a, 'Mail');
  await button(a, 'New letter').first().click();
  await a.getByLabel('Letter').fill('Draft kept while picking');
  await a.getByRole('button', { name: 'Choose from Drive/Photos' }).click();
  await picker(a).getByText('Notes.txt').waitFor();
  assert.equal(await picker(a).getByRole('heading').textContent(), 'Attach a file');
  await shot(a, 'mail-picker');
  await a.keyboard.press('Escape');
  await closed(a);
  assert.equal(await a.getByLabel('Letter').inputValue(), 'Draft kept while picking');
  await a.getByRole('button', { name: 'Choose from Drive/Photos' }).click();
  await picker(a)
    .getByRole('button', { name: /Notes\.txt.*On this device/ })
    .click();
  await closed(a);
  await a.locator('.mail').getByText('Notes.txt').first().waitFor();
  assert.equal(await a.getByLabel('Letter').inputValue(), 'Draft kept while picking');
  console.log('Mail: cancel kept the draft; Notes.txt attached from Drive');

  // Slides: images only, insert a photo. No "shared from another app" banner.
  await open(a, 'Slides');
  await button(a, 'New deck').first().click();
  await a.getByRole('button', { name: 'Choose from Drive/Photos' }).click();
  await picker(a).getByText('Beach.png').waitFor();
  await picker(a).getByRole('tab', { name: /Drive/ }).click();
  assert.deepEqual(
    await picker(a).locator('.picker-list strong').allTextContents(),
    ['Logo.png'],
    'accept filters out Notes.txt',
  );
  await picker(a)
    .getByRole('tab', { name: /Photos/ })
    .click();
  await shot(a, 'slides-picker');
  await picker(a)
    .getByRole('button', { name: /Beach\.png/ })
    .click();
  await closed(a);
  await a.locator('.sl-thumb img, .sl-slide img, img').first().waitFor();
  assert.equal(await a.getByText('was shared from another app').count(), 0);
  await shot(a, 'slides-inserted');
  console.log('Slides: Beach.png inserted from Photos');

  // Sites: an image from Drive goes into the page text.
  await open(a, 'Sites');
  await button(a, 'New site').click();
  await a.getByRole('button', { name: 'Choose from Drive/Photos' }).click();
  await picker(a).getByRole('tab', { name: /Drive/ }).click();
  await picker(a)
    .getByRole('button', { name: /Logo\.png/ })
    .click();
  await closed(a);
  await a.waitForFunction(() =>
    /!\[Logo\]\(asset:[0-9a-f]{64}\)/.test(
      document.querySelector('textarea[aria-label="Page text"]')?.value ?? '',
    ),
  );
  await shot(a, 'sites-inserted');
  console.log('Sites: Logo.png inserted from Drive');

  // A second linked profile sees the files as not on this device, held by the first.
  const b = await ctx.newPage();
  await b.goto(origin + `?profile=picker-b-${run}`);
  await b.locator('.tile').first().waitFor();
  await button(a, 'All apps').click();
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
  await button(a, 'Close devices').click();
  await button(b, 'Close devices').click();

  await open(b, 'Mail');
  await button(b, 'New letter').first().click();
  await b.getByRole('button', { name: 'Choose from Drive/Photos' }).click();
  const row = picker(b).getByRole('button', { name: /Logo\.png/ });
  await row.waitFor({ timeout: 30000 });
  await b.waitForFunction(
    () => !document.querySelector('dialog.picker[open]')?.textContent?.includes('Checking'),
  );
  const line = await row.textContent();
  console.log('Profile B sees:', line);
  assert.match(line, /Not on this device/);
  assert.doesNotMatch(line, /· On this device/);
  await shot(b, 'linked-picker');
  await picker(b).getByRole('button', { name: 'Cancel' }).click();
  await closed(b);
  console.log('Profile B: availability shown honestly');
  assert.deepEqual(errors, []);
} finally {
  if (errors.length) console.log('errors:', errors);
  await browser.close();
}
