// The shell's error boundary in Chromium: an app that throws while rendering
// is replaced by a "stopped working" panel, the rest of the shell keeps
// working and "Reopen" mounts the app again. Keep's entry module is swapped
// for one that throws while `globalThis.crashKeep` is set. Uses a running dev
// server and a fresh profile (SHOT=/path.png saves the panel):
//   node tests/boundary.mjs [http://localhost:5173/]
// Covers the web shell, which the Mac app also uses. The phone shell's
// boundary (clients/mobile/App.tsx) is type-checked, not run.
import { chromium } from 'playwright';
import assert from 'node:assert/strict';

const origin = process.argv[2] ?? 'http://localhost:5173/';
const browser = await chromium.launch();
const errors = [];
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  page.setDefaultTimeout(12000);
  page.on('pageerror', (e) => errors.push(e.message));
  await page.route('**/apps/keep/web/index.tsx*', (route) =>
    route.fulfill({
      contentType: 'text/javascript',
      body: `export default function Keep() {
        if (globalThis.crashKeep) throw new Error('Keep test crash');
        return null;
      }`,
    }),
  );
  await page.goto(`${origin}?profile=boundary-${Date.now().toString(36)}`);
  await page.evaluate(() => (globalThis.crashKeep = true));
  const button = (name) => page.getByRole('button', { name, exact: true });
  const panel = page.locator('.crashed');

  await page.locator('[data-app="keep"]').click();
  await page.getByRole('heading', { name: 'Keep stopped working' }).waitFor();
  await page.locator('.crashed summary').click();
  if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT });
  assert.match(await page.locator('.crashed pre').innerText(), /Keep test crash/);
  // The shell around the app still works.
  await page.locator('.connection').click();
  await button('Close devices').click();
  console.log('A crashing app shows its own panel and leaves the shell working');

  await page.evaluate(() => (globalThis.crashKeep = false));
  await button('Reopen Keep').click();
  await panel.waitFor({ state: 'detached' });
  console.log('Reopen mounts the app again');

  await page.evaluate(() => (globalThis.crashKeep = true));
  await button('All apps').click();
  await page.locator('[data-app="keep"]').click();
  await panel.waitFor();
  await panel.getByRole('button', { name: 'All apps' }).click();
  await page.locator('[data-app="tasks"]').click();
  await page.locator('.module').waitFor();
  assert.equal(await panel.count(), 0, 'another app opens without the crash panel');
  console.log('Leaving a crashed app clears the panel for the next app');
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}
