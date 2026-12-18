// Run against the shared Vite server with node tests/ui.mjs.
// A fresh Chromium profile uses the browser SDK. Narrow widths exercise responsive web only.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';

const browser = await chromium.launch();
try {
  const page = await browser.newPage({ reducedMotion: 'reduce' });
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const url = new URL(process.argv[2] ?? 'http://localhost:5173/');
  url.searchParams.set('profile', 'ui-' + Date.now());
  await page.goto(url.href);
  const search = page.getByLabel('Find apps');
  const back = page.getByRole('button', { name: 'All apps', exact: true });
  const tiles = page.locator('.tile');
  await tiles.first().waitFor();
  const names = await tiles.allTextContents();
  assert.ok(names.length);
  await search.fill('no matches');
  await page.getByRole('button', { name: 'Clear search' }).click();
  await search.fill('docs');
  await search.press('Enter');
  await page.getByRole('heading', { name: 'Docs', exact: true }).waitFor();
  await back.click();
  await page.locator('[data-app="docs"]:focus').waitFor();
  await search.fill('');
  await page.getByRole('button', { name: 'Create workspace', exact: true }).click();
  await page.getByLabel('Shared pad').waitFor();

  const overflow = [];
  for (const name of ['Workspace', ...names]) {
    if (name !== 'Workspace') {
      await page.getByRole('button', { name, exact: true }).click();
      await page.getByRole('heading', { name, exact: true }).first().waitFor();
    }
    for (const width of [320, 375, 768, 1024, 1280]) {
      await page.setViewportSize({ width, height: 812 });
      const contentWidth = await page.evaluate(() => document.documentElement.scrollWidth);
      if (contentWidth > width) overflow.push({ name, width, contentWidth });
      if (process.env.SHOT) {
        await page.screenshot({ path: `${process.env.SHOT}-${width}-${name}.png` });
      }
    }
    if (name !== 'Workspace') await back.click();
  }
  assert.deepEqual(errors, []);
  assert.deepEqual(overflow, []);
  console.log(`Launcher and ${names.length} apps fit at all five widths.`);
} finally {
  await browser.close();
}
