// Shell hand-offs in Chromium against a running dev server, with the real SDK
// over the browser transport. Two linked browser profiles ("mac" and "phone";
// not a device test).
//   node tests/handoffs.mjs [http://localhost:5173/]
// Set SHOT=/path/prefix to save screenshots.
//
// Checks:
// - A ring while Meet is closed shows the shell's incoming-call banner. "Open
//   Meet" opens Meet, which rings with the held ring, and the call connects.
// - A call the caller gives up on clears the banner, also while another app is open.
// - Keep's "Send to AI" opens AI with "Selection shared from Keep".
import { chromium } from 'playwright';
import assert from 'node:assert/strict';

const origin = process.argv[2] ?? 'http://localhost:5173/';
const run = Date.now().toString(36);
const shot = async (page, name) => {
  if (!process.env.SHOT) return;
  await page.waitForTimeout(300);
  await page.screenshot({ path: `${process.env.SHOT}-${name}.png` });
};
const browser = await chromium.launch({
  args: [
    '--use-fake-device-for-media-stream',
    '--use-fake-ui-for-media-stream',
    '--autoplay-policy=no-user-gesture-required',
  ],
});
const errors = [];
try {
  const ctx = await browser.newContext({
    permissions: ['clipboard-read', 'clipboard-write', 'camera', 'microphone'],
    viewport: { width: 1300, height: 900 },
  });
  ctx.on('page', (page) => {
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
    page.setDefaultTimeout(20000);
    // Other sessions editing shared modules make the dev server reload pages, which resets the shell.
    page.on('load', () => console.log('page load', page.url().split('?')[1]));
  });
  const button = (page, name) => page.getByRole('button', { name, exact: true });
  const open = async (page, name) => {
    if (await button(page, 'All apps').isVisible().catch(() => false))
      await button(page, 'All apps').click();
    await page.getByLabel('Find apps').fill(name.toLowerCase());
    await page.locator('.tile', { hasText: name }).click();
  };

  const mac = await ctx.newPage();
  await mac.goto(origin + `?profile=handoff-mac-${run}`);
  await mac.locator('.tile').first().waitFor();
  await button(mac, 'Create workspace').click();
  await mac.getByLabel('Shared pad').waitFor();
  const phone = await ctx.newPage();
  await phone.goto(origin + `?profile=handoff-phone-${run}`);
  await phone.locator('.tile').first().waitFor();
  await mac.bringToFront();
  await mac.locator('.connection').click();
  await phone.locator('.connection').click();
  await button(mac, 'Create link code').click();
  await button(mac, 'Copy link code').click();
  await button(mac, 'Copied').waitFor();
  const code = await mac.evaluate(() => navigator.clipboard.readText());
  await phone.bringToFront();
  await phone.locator('summary').click();
  await phone.getByLabel('Link code', { exact: true }).fill(code);
  await button(phone, 'Join').click();
  await phone.locator('.device').nth(1).waitFor();
  await button(mac, 'Close devices').click();
  await button(phone, 'Close devices').click();
  console.log('Linked two profiles');

  // The phone has never opened Meet and stays on the launcher.
  await open(mac, 'Meet');
  await mac.getByRole('heading', { name: 'Start a call' }).waitFor();
  await button(mac, 'Video call My device').click();
  const banner = phone.locator('section.incoming');
  await banner.waitFor();
  assert.match(await banner.innerText(), /My device[\s\S]*Incoming video call/);
  await shot(phone, 'banner');
  console.log('The phone shows the incoming-call banner on the launcher');
  await phone.bringToFront();
  await button(phone, 'Open Meet').click();
  await button(phone, 'Accept with video').waitFor();
  assert.equal(await banner.count(), 0, 'no banner while Meet is open');
  console.log('Open Meet rings with the held ring');
  await button(phone, 'Accept with video').click();
  const connected = (page) =>
    page
      .locator('.mt-status', { hasText: /^\d+:\d\d/ })
      .or(page.locator('.mt-status', { hasText: /· \d+:\d\d/ }));
  await connected(mac).first().waitFor({ timeout: 30000 });
  await connected(phone).first().waitFor({ timeout: 30000 });
  console.log('Connected');
  await button(phone, 'Hang up').click();
  await mac.getByText('Call ended').or(mac.getByText(/Outgoing video/)).first().waitFor();

  // Caller gives up while the phone is in Keep: the banner shows, then clears.
  await open(phone, 'Keep');
  await phone.getByLabel('Search notes').waitFor();
  if (await button(mac, 'Close').isVisible().catch(() => false)) await button(mac, 'Close').click();
  await mac.getByRole('heading', { name: 'Start a call' }).waitFor();
  await button(mac, 'Audio call My device').first().click();
  await banner.waitFor();
  assert.match(await banner.innerText(), /Incoming call/);
  await shot(phone, 'banner-keep');
  await button(mac, 'Hang up').click();
  await banner.waitFor({ state: 'detached' });
  console.log('A cancelled call clears the banner over Keep');

  // Keep's "Send to AI" opens AI with the note. Retried when a dev-server reload resets the shell.
  for (let attempt = 1; ; attempt++) {
    try {
      await phone.bringToFront();
      await open(phone, 'Keep');
      const title = 'Packing ' + attempt;
      await phone.locator('.keep-take').click();
      await phone.getByLabel('Title', { exact: true }).fill(title);
      await phone.getByRole('textbox', { name: 'Note', exact: true }).fill('Tent, stove, map');
      await button(phone, 'Add note').click();
      await phone.locator('article.keep-card', { hasText: title }).click();
      await phone.getByRole('button', { name: 'Send to AI' }).click();
      await phone.getByText('Selection shared from Keep').waitFor({ timeout: 8000 });
      break;
    } catch (e) {
      if (attempt >= 3) throw e;
      console.log('Retrying Send to AI:', e.message.split('\n')[0]);
    }
  }
  await shot(phone, 'ai');
  console.log('Send to AI opens AI with the shared note');

  const relevant = errors.filter((e) => !/favicon|Failed to load resource/.test(e));
  assert.deepEqual(relevant, [], 'no page errors');
  console.log('PASS');
} catch (e) {
  if (process.env.SHOT)
    for (const [i, page] of browser.contexts()[0]?.pages().entries() ?? [])
      await page.screenshot({ path: `${process.env.SHOT}-failed-${i}.png` }).catch(() => {});
  throw e;
} finally {
  await browser.close();
}
