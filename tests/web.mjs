import { chromium } from 'playwright';
import { preview } from 'vite';
import assert from 'node:assert/strict';
const server = await preview({
  configFile: 'clients/web/vite.config.ts',
  preview: { port: 0, host: '127.0.0.1' },
});
const browser = await chromium.launch();
try {
  const origin = server.resolvedUrls.local[0];
  const ctx = await browser.newContext({
    permissions: ['clipboard-read', 'clipboard-write'],
    viewport: { width: 1280, height: 850 },
  });
  const errors = [];
  ctx.on('page', (page) => {
    page.on('pageerror', (e) => errors.push(e.name));

    page.setDefaultTimeout(12000);
  });
  const a = await ctx.newPage(),
    b = await ctx.newPage();
  const button = (page, name) => page.getByRole('button', { name, exact: true });
  const device = (page) => page.locator('.connection').click();
  const close = (page) => button(page, 'Close devices').click();
  const pad = (page) => page.getByLabel('Shared pad', { exact: true });
  const expectPad = async (page, value) => {
    await page.waitForFunction((v) => document.querySelector('textarea')?.value === v, value);
  };
  await a.goto(origin + '?profile=laptop');
  await a.locator('.tile').first().waitFor();
  assert.equal(await a.locator('.tile').count(), 17);

  await a.getByLabel('Find apps').fill('docs');
  assert.equal(await a.locator('.tile').count(), 1);
  await button(a, 'Docs').click();
  await button(a, 'All apps').click();
  await a.getByLabel('Find apps').clear();
  await a.evaluate(() => navigator.serviceWorker.ready.then(() => true));
  await b.goto(origin + '?profile=phone');
  await device(a);
  await device(b);
  await button(a, 'Create link code').click();
  await a.bringToFront();
  await button(a, 'Copy link code').click();
  await button(a, 'Copied').waitFor();
  const code = await a.evaluate(() => navigator.clipboard.readText());
  assert(code.startsWith('oplink1.'));
  await b.bringToFront();
  await b.locator('summary').click();
  await b.getByLabel('Link code', { exact: true }).fill(code);
  await button(b, 'Join').click();
  await b.locator('.device').nth(1).waitFor();
  await a.locator('.device').nth(1).waitFor();
  await close(a);
  await close(b);
  console.log('Linked two durable browser profiles');
  await pad(a).fill('Hello 🌊');
  await button(a, 'Save').click();
  await expectPad(b, 'Hello 🌊');
  await pad(b).fill('Hello 🌊 from iPhone');
  await button(b, 'Save').click();
  await expectPad(a, 'Hello 🌊 from iPhone');
  console.log('Two-way real SDK text sync passed');
  await pad(b).fill('Draft on B');
  await pad(a).fill('Changed on A');
  await button(a, 'Save').click();
  await button(b, 'Load other edit').waitFor();
  assert.equal(await pad(b).inputValue(), 'Draft on B');
  await button(b, 'Load other edit').click();
  await expectPad(b, 'Changed on A');
  console.log('Unsaved drafts protected against incoming edits');
  await ctx.setOffline(true);
  await b.reload();
  await expectPad(b, 'Changed on A');
  await device(b);
  await b.locator('.device').nth(1).waitFor();
  await close(b);
  console.log('Offline reload, membership and local text passed');
  await ctx.setOffline(false);
  await device(a);
  a.on('dialog', (d) => d.accept());
  await a.getByRole('button', { name: /^Unlink/ }).click();
  await a.locator('.device').nth(1).waitFor({ state: 'detached' });
  await button(b, 'Create workspace').waitFor();
  assert.deepEqual(errors, []);
  console.log('Unlink passed');
} finally {
  await browser.close();
  server.httpServer.closeAllConnections();
  server.httpServer.close();
}
