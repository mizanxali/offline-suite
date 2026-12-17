import { chromium } from 'playwright';
import { createServer } from 'vite';
import assert from 'node:assert/strict';

const server = await createServer({
  configFile: 'clients/web/vite.config.ts',
  server: { port: 0, host: '127.0.0.1' },
});
await server.listen();
const browser = await chromium.launch();
try {
  const page = await browser.newPage();
  // Serve an empty document so the launcher does not start a third profile.
  await page.route('**/fixture.html', (r) =>
    r.fulfill({ body: '<!doctype html>', contentType: 'text/html' }),
  );
  await page.goto(server.resolvedUrls.local[0] + 'fixture.html');
  const result = await page.evaluate(async () => {
    const { openBrowser } = await import('/runtime.ts');
    const a = await openBrowser('file-a'),
      b = await openBrowser('file-b');
    const x = a.workspace,
      y = b.workspace;
    const until = async (check, name) => {
      for (let i = 0; i < 150; i++) {
        if (await check()) return;
        await new Promise((r) => setTimeout(r, 100));
      }
      throw Error('Timed out waiting for ' + name);
    };
    try {
      await until(() => x.snapshot().nearby.includes(y.snapshot().address), 'neighbor');
      await y.join(await x.issue());
      await until(() => y.snapshot().space && x.snapshot().devices.length === 2, 'personal space');
      const data = Uint8Array.from([1, 2, 42, 255]);
      const entry = await x.files.put(data);
      if ((await y.files.read(entry.hash)) !== null)
        throw Error('File cache leaked across profiles');
      const saved = new Set();
      y.onEvent((e) => {
        if (e.type === 'asset_saved') saved.add(e.hash);
      });
      await y.files.request(entry.holder, entry.hash, entry.size);
      await until(() => saved.has(entry.hash), 'asset_saved');
      return Array.from(await y.files.read(entry.hash));
    } finally {
      await Promise.all([a.close(), b.close()]);
    }
  });
  assert.deepEqual(result, [1, 2, 42, 255]);
  console.log('SDK attachment request, verification and storage passed');
} finally {
  await browser.close();
  await server.close();
}
