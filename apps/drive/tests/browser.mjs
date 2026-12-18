// Real SDK in Chromium: two browser profiles (drive-a, drive-b) on one origin,
// linked over the SDK's BroadcastChannel tab transport, using the Drive web
// view. Needs the running dev server:
//   npm run dev            (in another terminal)
//   node apps/drive/tests/browser.mjs [http://localhost:5173/]
// Covers: drag-and-drop import, upload, availability on the other profile,
// download with hash verification, PDF preview, rename travelling back, a new
// folder and move, the 8 MiB message and asset.selected. Not covered:
// Bonjour, WebRTC Direct, the Mac app's WKWebView, iPhone, or a network break
// (tabs on one origin cannot be separated); the Node replica tests cover those
// merges and the offline read with the same engine.
import { chromium } from 'playwright';
import assert from 'node:assert/strict';

const origin = process.argv[2] ?? 'http://localhost:5173/';
const PDF =
  '%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n' +
  '2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n' +
  '3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]>>endobj\n' +
  'trailer<</Root 1 0 R>>\n%%EOF\n';
const browser = await chromium.launch();
try {
  const ctx = await browser.newContext({
    permissions: ['clipboard-read', 'clipboard-write'],
    viewport: { width: 1360, height: 900 },
    acceptDownloads: true,
  });
  const errors = [];
  ctx.on('page', (page) => {
    page.on('pageerror', (e) => errors.push(e.message));
    page.setDefaultTimeout(20000);
  });
  const a = await ctx.newPage(),
    b = await ctx.newPage();
  const button = (page, name) => page.getByRole('button', { name, exact: true });
  await a.goto(origin + '?profile=drive-a');
  await b.goto(origin + '?profile=drive-b');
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
  console.log('linked drive-a and drive-b');

  for (const page of [a, b]) {
    await page.getByLabel('Find apps').fill('drive');
    await button(page, 'Drive').click();
    await page.locator('.drive-head').waitFor();
  }

  // A: drag a PDF in from "Finder" (a synthetic drop with a real File).
  await a.evaluate((text) => {
    const dt = new DataTransfer();
    dt.items.add(new File([text], 'Boarding pass.pdf', { type: 'application/pdf' }));
    const target = document.querySelector('.drive');
    target.dispatchEvent(
      new DragEvent('dragover', { dataTransfer: dt, bubbles: true, cancelable: true }),
    );
    target.dispatchEvent(
      new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }),
    );
  }, PDF);
  await a.getByText('Added 1 file.').waitFor();
  const rowA = a.locator('.drive-tr', { hasText: 'Boarding pass.pdf' });
  await rowA.getByText('On this device').waitFor();
  console.log('A: dropped PDF is on this device');

  // B: the entry arrives, its bytes are available from A.
  const rowB = b.locator('.drive-tr', { hasText: 'Boarding pass.pdf' });
  await rowB.getByText('Available from a connected device').waitFor();
  console.log('B: entry arrived, available from a connected device');
  await rowB.getByRole('button', { name: 'Boarding pass.pdf', exact: true }).click();
  await button(b, 'Preview').click();
  await b.getByText('Verified: the bytes match').waitFor();
  await b.locator('iframe.drive-pdf').waitFor();
  await rowB.getByText('On this device').waitFor();
  console.log('B: downloaded, verified and previewed the PDF');
  // A learns that B now holds it too.
  await a
    .locator('.drive-tr', { hasText: 'Boarding pass.pdf' })
    .getByRole('button', { name: 'Boarding pass.pdf', exact: true })
    .click();
  await a.waitForFunction(() =>
    (document.querySelector('.drive-meta')?.textContent ?? '').includes(','),
  );

  // B renames; the new name travels back to A.
  await rowB.getByRole('button', { name: 'Rename Boarding pass.pdf' }).click();
  await b.getByLabel('New name').fill('Boarding pass Tokyo.pdf');
  await b.getByLabel('New name').press('Enter');
  await a.locator('.drive-tr', { hasText: 'Boarding pass Tokyo.pdf' }).waitFor();
  console.log('A: rename from B arrived');

  // A: new folder, then move the file into it from the Move dialog.
  await button(a, 'New folder').click();
  await a.getByLabel('New name').fill('Travel');
  await a.getByLabel('New name').press('Enter');
  await a.locator('.drive-tr', { hasText: 'Travel' }).waitFor();
  await a.getByRole('button', { name: 'Move Boarding pass Tokyo.pdf', exact: true }).click();
  await a.getByRole('dialog').getByRole('button', { name: 'Travel', exact: true }).click();
  await b
    .locator('.drive-tr', { hasText: 'Travel' })
    .getByRole('button', { name: 'Travel', exact: true })
    .click();
  await b
    .locator('.drive-tr', { hasText: 'Boarding pass Tokyo.pdf' })
    .getByText('On this device')
    .waitFor();
  console.log('B: file moved into Travel, still on this device');

  // The 8 MiB limit is explained, not silently dropped.
  await a.locator('.drive-head input[type=file]').setInputFiles({
    name: 'Holiday video.mov',
    mimeType: 'video/quicktime',
    buffer: Buffer.alloc(9 * 1024 * 1024, 1),
  });
  await a.getByText(/Holiday video\.mov” is 9\.0 MB\. Drive keeps files up to 8 MB/).waitFor();
  console.log('A: 9 MB file refused with a clear message');

  // Hand the file to another app (asset.selected). The shell does not expose
  // the workspace to the page, so this only checks the action runs cleanly;
  // the event itself is checked in model.test.ts.
  await a
    .locator('.drive-tr', { hasText: 'Travel' })
    .getByRole('button', { name: 'Travel', exact: true })
    .click();
  await a
    .locator('.drive-tr', { hasText: 'Boarding pass Tokyo.pdf' })
    .getByRole('button', { name: 'Boarding pass Tokyo.pdf', exact: true })
    .click();
  await button(a, 'Use in another app').click();

  if (process.env.SHOT) {
    await b.screenshot({ path: process.env.SHOT.replace(/(\.png)?$/, '-b.png') });
    await a.screenshot({ path: process.env.SHOT.replace(/(\.png)?$/, '-a.png') });
  }

  // B reloads: the entry, folder and cached bytes come back from its own store.
  await b.reload();
  await b.getByLabel('Find apps').fill('drive');
  await button(b, 'Drive').click();
  await b
    .locator('.drive-tr', { hasText: 'Travel' })
    .getByRole('button', { name: 'Travel', exact: true })
    .click();
  await b
    .locator('.drive-tr', { hasText: 'Boarding pass Tokyo.pdf' })
    .getByText('On this device')
    .waitFor();
  console.log('B: reloaded, file still on this device');
  assert.deepEqual(errors, []);
  console.log('PASS');
} finally {
  await browser.close();
}
