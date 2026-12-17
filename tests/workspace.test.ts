import test from 'node:test';
import assert from 'node:assert/strict';
import { apps, documentId, sampleResponse } from '@suite/contracts';
import { readPad, savePad, textEdit } from '@suite/workspace';
import { createTestWorkspace } from '@suite/workspace/testing';
test('each app has a unique SDK-safe prefix', () => {
  assert.equal(new Set(apps.map(([id]) => documentId(id, 'item', 'test-1'))).size, 17);
  assert.throws(() => documentId('keep', 'note', 'a/b'));
  assert.throws(() => documentId('keep', 'note', 'x'.repeat(128)));
});
test('text changes use character offsets and preserve surrounding text', async () => {
  assert.deepEqual(textEdit('a🌱b', 'a🌼b'), { start: 1, remove: 1, insert: '🌼' });
  const w = await createTestWorkspace(),
    space = w.snapshot().space!;
  let received = 0;
  const off = w.onEvent((e) => {
    if (e.type === 'data_changed') received++;
  });
  assert(await savePad(w.data, space, '', 'abc 🌿'));
  off();
  assert(await savePad(w.data, space, 'abc 🌿', 'abc 🌿!'));
  assert.equal(await savePad(w.data, space, 'abc 🌿', 'obsolete'), false);
  assert.equal(await readPad(w.data, space), 'abc 🌿!');
  assert.equal(received, 1);
  await w.close();
});
test('fixture supports maps, lists, counters, removals and integration listeners', async () => {
  const w = await createTestWorkspace(),
    s = w.snapshot().space!,
    d = w.data;
  const form = 'forms.response.demo-1';
  await d.mapSet(s, form, 'answer', 'q', { kind: 'bool', value: true });
  await d.listPush(s, form, 'people', { kind: 'text', value: 'Ana' });
  await d.counterIncrement(s, form, 'total', 1);
  assert.deepEqual(await d.docJson(s, form), { answer: { q: true }, people: ['Ana'], total: 1 });
  let count = 0;
  const off = w.onIntegration((e) => {
    if (e.type === 'forms.response') count++;
  });
  w.publish(sampleResponse);
  off();
  w.publish(sampleResponse);
  assert.equal(count, 1);
  await d.removeDoc(s, form);
  assert.deepEqual(await d.listDocs(s), []);
  await w.close();
});
test('assets keep exact bytes and refuse unsafe names or unlinked holders', async () => {
  const w = await createTestWorkspace();
  const bytes = new Uint8Array([0, 3, 255]);
  const asset = await w.files.put(bytes);
  assert.equal(asset.size, 3);
  assert.deepEqual(await w.files.read(asset.hash), bytes);
  assert.throws(() => w.files.read('../'));
  await assert.rejects(w.files.request('unknown', asset.hash, 3));
  await w.close();
});
