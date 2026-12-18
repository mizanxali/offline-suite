// Real SDK in Chromium: two linked browser profiles on a running dev server.
// "mac" and "phone" are both browser profiles here; this is not a device test.
//   node apps/maps/tests/browser.mjs [http://localhost:5173/]
// Set SHOT=/path/prefix to save screenshots.
//
// Checks the first demo on the web client: the map draws with no tile or
// other network request, a pin dropped on one profile appears on the other,
// the pin survives a reload, a walking route can be saved, and live location
// reaches the other profile and disappears when sharing stops.
import { chromium } from 'playwright';
import assert from 'node:assert/strict';

const origin = process.argv[2] ?? 'http://localhost:5173/';
const run = Date.now().toString(36);
const shot = async (page, name) => {
  if (!process.env.SHOT) return;
  await page.waitForTimeout(400);
  await page.screenshot({ path: `${process.env.SHOT}-${name}.png` });
};
const browser = await chromium.launch();
const errors = [];
const requests = [];
try {
  const ctx = await browser.newContext({
    permissions: ['clipboard-read', 'clipboard-write'],
    viewport: { width: 1400, height: 950 },
  });
  ctx.on('page', (page) => {
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
    page.on('request', (r) => requests.push({ page, url: r.url() }));
    page.setDefaultTimeout(20000);
  });
  const button = (page, name) => page.getByRole('button', { name, exact: true });
  const open = async (page, name) => {
    if (await button(page, 'All apps').isVisible().catch(() => false)) await button(page, 'All apps').click();
    await page.getByLabel('Find apps').fill(name.toLowerCase());
    await page.locator('.tile', { hasText: name }).click();
  };

  const mac = await ctx.newPage();
  await mac.goto(origin + `?profile=maps-mac-${run}`);
  await mac.locator('.tile').first().waitFor();
  await button(mac, 'Create workspace').click();
  await mac.getByLabel('Shared pad').waitFor();

  const phone = await ctx.newPage();
  await phone.goto(origin + `?profile=maps-phone-${run}`);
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

  // Open Maps on both and count requests from here on.
  await open(mac, 'Maps');
  await open(phone, 'Maps');
  const map = (page) => page.locator('.maps-map canvas');
  await map(mac).waitFor();
  await map(phone).waitFor();
  await mac.waitForTimeout(500);
  const mark = requests.length;

  // Pan and zoom the map.
  const box = await map(phone).boundingBox();
  await phone.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await phone.mouse.wheel(0, -400);
  await phone.mouse.down();
  await phone.mouse.move(box.x + box.width / 2 + 120, box.y + box.height / 2 + 60, { steps: 6 });
  await phone.mouse.up();
  await phone.waitForTimeout(300);
  await shot(phone, 'zoomed');

  // Drop a pin on the "phone".
  await phone.mouse.click(box.x + box.width * 0.45, box.y + box.height * 0.42);
  await phone.getByText('Dropped pin', { exact: true }).first().waitFor();
  await button(phone, 'Save pin').click();
  const title = phone.getByLabel('Name', { exact: true });
  await title.fill('Coffee meetup');
  await phone.getByLabel('Note', { exact: true }).fill('Bring the map 🗺️');
  await phone.waitForTimeout(800);
  await shot(phone, 'pin-saved');

  // It appears on the "Mac".
  await mac.bringToFront();
  const macPin = mac.locator('.maps-pin[aria-label="Coffee meetup"]');
  await macPin.waitFor({ timeout: 30000 });
  await mac.getByText('Bring the map 🗺️').waitFor();
  console.log('Pin from phone appears on Mac');
  await shot(mac, 'pin-arrived');

  // Everything so far drew from the bundled pack.
  const beforeReload = requests.slice(mark).map((r) => r.url);
  console.log(`Requests while panning, zooming, dropping and syncing a pin: ${beforeReload.length}`);
  assert.deepEqual(beforeReload, []);

  // Survives a reload of the Mac profile.
  await mac.reload();
  await open(mac, 'Maps');
  await mac.locator('.maps-pin[aria-label="Coffee meetup"]').waitFor();
  console.log('Pin survives a reload');

  // Walking directions from a search result to the pin, saved as a route.
  await mac.locator('.maps-pin[aria-label="Coffee meetup"]').click();
  await button(mac, 'Directions').click();
  await mac.getByLabel('Search places and streets').fill('Ferry Building');
  await mac.locator('.maps-list button').first().click();
  await mac.getByText(/min · /).first().waitFor();
  const walk = await mac.locator('.maps-big').first().textContent();
  console.log('Route:', walk.trim());
  await button(mac, 'Save route').click();
  await mac.getByLabel('Route name').waitFor();
  await shot(mac, 'route');
  await phone.bringToFront();
  await phone.locator('.maps-route-tag').first().waitFor({ timeout: 30000 });
  console.log('Route reaches the phone');

  // Live location: the phone shares a chosen spot; the Mac shows it, then it goes.
    await button(phone, 'Share live location').click();
  const setSpot = phone.getByRole('button', { name: 'Set my position on the map' });
  if (await setSpot.isVisible().catch(() => false)) await setSpot.click();
  await phone.mouse.click(box.x + box.width * 0.6, box.y + box.height * 0.5);
  await mac.bringToFront();
  await mac.locator('.maps-peer').first().waitFor({ state: 'attached', timeout: 30000 });
  console.log('Live location arrives');
  await shot(mac, 'live');
  await phone.bringToFront();
  await button(phone, 'Stop sharing location').click();
  await mac.bringToFront();
  await mac.locator('.maps-peer').first().waitFor({ state: 'detached', timeout: 15000 });
  console.log('Live location removed when sharing stops');

  const during = requests.slice(mark).map((r) => r.url);
  const foreign = during.filter((u) => !u.startsWith(origin) && !u.startsWith('blob:') && !u.startsWith('data:'));
  console.log(`Requests after opening Maps, including the reload (dev-server modules): ${during.length}, other origins: ${foreign.length}`);
  assert.deepEqual(foreign, []);
  assert.ok(!during.some((u) => /tile|\.pbf|\.mvt|openstreetmap/i.test(u)), during.join('\n'));
  const relevant = errors.filter((e) => !/favicon/.test(e));
  assert.deepEqual(relevant, []);
  console.log('OK');
} finally {
  await browser.close();
}
