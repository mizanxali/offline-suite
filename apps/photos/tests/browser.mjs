// Real SDK in Chromium: two durable browser profiles (photos-a, photos-b) on
// one origin, linked over the SDK's BroadcastChannel tab transport from the
// shell's Devices panel. The Photos view is then mounted through
// tests/harness/ (the same `openClient` runtime and real SDK node as the
// shell), or through the shell itself when it already lists Photos: a dev
// server started before apps/photos existed does not pick the module up until
// it restarts. Every run uses a fresh browser context. A imports
// a real PNG through the Photos web view; B shows the record, fetches the
// canvas-made thumbnail by itself, and downloads the original only when the
// photo is opened. Needs the running dev server:
//   node apps/photos/tests/browser.mjs [http://localhost:5173/]
// Not covered: Bonjour, WebRTC Direct, the Mac app, iPhone, or a network break
// (tabs on one origin cannot be separated). The Node replica tests cover those
// flows with the same engine.
import { chromium } from 'playwright';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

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
    page.setDefaultTimeout(20000);
  });
  const a = await ctx.newPage(),
    b = await ctx.newPage();
  const button = (page, name) => page.getByRole('button', { name, exact: true });
  await a.goto(origin + '?profile=photos-a');
  await b.goto(origin + '?profile=photos-b');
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
    console.log('linked photos-a and photos-b');
  } else console.log('photos-a and photos-b were already linked');
  await button(a, 'Close devices').click();
  await button(b, 'Close devices').click();

  // Is Photos installed in this dev server's shell?
  await a.getByLabel('Find apps').fill('photos');
  await button(a, 'Photos').click();
  const inShell = await a
    .locator('.photos-head')
    .waitFor({ timeout: 3000 })
    .then(() => true)
    .catch(() => false);
  const harness = new URL(`/@fs${process.cwd()}/apps/photos/tests/harness/index.html`, origin).href;
  const openPhotos = async (page, profile) => {
    if (inShell) {
      await page.goto(origin + '?profile=' + profile);
      await page.getByLabel('Find apps').fill('photos');
      await button(page, 'Photos').click();
    } else await page.goto(harness + '?profile=' + profile);
    await page.locator('.photos-head').waitFor();
  };
  console.log(inShell ? 'Photos is listed in the shell' : 'shell does not list Photos yet; using tests/harness');
  // One tab per profile: reopen each page on the Photos view.
  await openPhotos(a, 'photos-a');
  await openPhotos(b, 'photos-b');

  // A noisy 640 x 480 PNG: far over the 256 KB thumbnail limit, under 1 MiB.
  const png = Buffer.from(
    await a.evaluate(async () => {
      const c = document.createElement('canvas');
      c.width = 640;
      c.height = 480;
      const ctx = c.getContext('2d');
      const img = ctx.createImageData(640, 480);
      let x = 1;
      for (let i = 0; i < img.data.length; i++) {
        x = (Math.imul(x, 1103515245) + 12345) >>> 0;
        img.data[i] = i % 4 === 3 ? 255 : x >>> 24;
      }
      ctx.putImageData(img, 0, 0);
      ctx.fillStyle = '#d44f67';
      ctx.fillRect(200, 140, 240, 200);
      const blob = await new Promise((r) => c.toBlob(r, 'image/png'));
      return Array.from(new Uint8Array(await blob.arrayBuffer()));
    }),
  );
  const name = `mac-${Date.now()}.png`;
  console.log(`importing ${name}, ${png.length} bytes`);
  assert(png.length > 256 * 1024 && png.length < 1024 * 1024);
  await a.locator('input[type=file][multiple]').setInputFiles({ name, mimeType: 'image/png', buffer: png });
  const tileA = a.getByRole('button', { name: `Open ${name}` });
  await tileA.locator('img').waitFor();
  console.log('A shows its own thumbnail');

  // B: record, then the thumbnail arrives by itself.
  const tileB = b.getByRole('button', { name: `Open ${name}` });
  await tileB.waitFor();
  await tileB.locator('img').waitFor();
  const thumbBytes = await tileB.locator('img').evaluate(async (img) => (await (await fetch(img.src)).arrayBuffer()).byteLength);
  console.log(`B fetched the thumbnail automatically (${thumbBytes} bytes, JPEG)`);
  assert(thumbBytes < 256 * 1024);
  const badge = await tileB.locator('.photos-badge').textContent();
  assert.match(badge, /On another device/);
  console.log('B original before opening:', badge.trim());

  // Opening the photo on B asks for the original, then shows it.
  await tileB.click();
  await b.locator('.photos-state.local').waitFor();
  const shown = await b.locator('.photos-stage img').evaluate(async (img) => Array.from(new Uint8Array(await (await fetch(img.src)).arrayBuffer())));
  const sha = (x) => createHash('sha256').update(Buffer.from(x)).digest('hex');
  assert.equal(sha(shown), sha(png));
  console.log('B downloaded the original on demand; sha256 matches A:', sha(png).slice(0, 16) + '…');

  // Albums: B makes one with the photo; A sees it.
  b.once('dialog', (d) => d.accept('Browser trip'));
  await b.getByRole('button', { name: 'New album with this photo' }).click();
  await a.getByRole('button', { name: /^Browser trip/ }).first().waitFor();
  console.log('album created on B appears on A');

  // Reload B: the original still opens from the local cache.
  await openPhotos(b, 'photos-b');
  await b.getByRole('button', { name: `Open ${name}` }).click();
  await b.locator('.photos-state.local').waitFor();
  await b.locator('.photos-stage img').waitFor();
  console.log('after reload, B opens the cached original');
  assert.deepEqual(errors, []);
  console.log('no page errors');
} finally {
  await browser.close();
}
