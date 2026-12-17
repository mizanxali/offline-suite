// Real SDK engines in Node (the web binding's WebAssembly), linked into one
// personal space over in-memory links. No fixture: merges, membership and
// durable restarts are the SDK's own.
import test from 'node:test';
import assert from 'node:assert/strict';
import { documentId } from '@suite/contracts';
import {
  applyTextEdit,
  hasDoc,
  listDocsByPrefix,
  orderBetween,
  readList,
  readMap,
  type Documents,
  type EngineEvent,
  type Workspace,
} from '@suite/workspace';
import { createTestWorkspace } from '@suite/workspace/testing';
import { createReplicas } from '@suite/workspace/replicas';

const bool = (value: boolean) => ({ kind: 'bool', value }) as const;
const text = (value: string) => ({ kind: 'text', value }) as const;
// Order keys compare by code unit, not locale. Ties break by record ID.
const byKey = (ka: string, a: string, kb: string, b: string) =>
  ka < kb ? -1 : ka > kb ? 1 : a < b ? -1 : a > b ? 1 : 0;
function changes(w: Workspace, docId: string) {
  const seen: EngineEvent[] = [];
  const off = w.onEvent((e) => {
    if (e.type === 'data_changed' && e.doc_id === docId) seen.push(e);
  });
  return { seen, off };
}

test('two linked replicas sync text both ways and report data_changed', async () => {
  const net = await createReplicas();
  try {
    const [mac, phone] = net.workspaces;
    const space = net.space!;
    assert.equal(mac.snapshot().space, space);
    assert.equal(phone.snapshot().space, space);
    assert.deepEqual([...mac.snapshot().devices].sort(), [...net.addresses].sort());
    const id = documentId('docs', 'doc', 'sync');
    const arrived = changes(phone, id);
    await mac.data.textInsert(space, id, 'body', 0, 'Hello 🌊');
    await mac.data.flush(space, id);
    await net.converge();
    assert.equal(await phone.data.textValue(space, id, 'body'), 'Hello 🌊');
    await net.waitFor(() => arrived.seen.length > 0, 'data_changed on the phone');
    arrived.off();
    await phone.data.textInsert(space, id, 'body', 7, ' from iPhone');
    await phone.data.flush(space, id);
    await net.converge();
    assert.equal(await mac.data.textValue(space, id, 'body'), 'Hello 🌊 from iPhone');
  } finally {
    await net.close();
  }
});

test('unflushed edits stay local and converge reports the difference', async () => {
  const net = await createReplicas();
  try {
    const [mac, phone] = net.workspaces;
    const space = net.space!;
    await mac.data.textInsert(space, 'docs.doc.unflushed', 'body', 0, 'draft');
    await assert.rejects(net.converge({ timeoutMs: 300 }), /Did every writer flush/);
    assert.equal(await hasDoc(phone.data, space, 'docs.doc.unflushed'), false);
  } finally {
    await net.close();
  }
});

test('Docs: concurrent offline edits to one paragraph merge to identical text', async () => {
  const net = await createReplicas();
  try {
    const [mac, phone] = net.workspaces;
    const space = net.space!;
    const id = documentId('docs', 'section', 'intro');
    await mac.data.textInsert(space, id, 'body', 0, 'The quick fox 🦊 jumps.');
    await mac.data.mapSet(space, id, 'meta', 'title', text('Intro'));
    await mac.data.flush(space, id);
    await net.converge();

    net.offline(phone);
    // Mac edits the start of the paragraph, the phone the end, and both retitle.
    assert(
      await applyTextEdit(
        mac.data,
        space,
        id,
        'body',
        'The quick fox 🦊 jumps.',
        'The quick brown fox 🦊 jumps.',
      ),
    );
    await mac.data.mapSet(space, id, 'meta', 'title', text('Mac title'));
    await mac.data.flush(space, id);
    assert(
      await applyTextEdit(
        phone.data,
        space,
        id,
        'body',
        'The quick fox 🦊 jumps.',
        'The quick fox 🦊 jumps high 🌈.',
      ),
    );
    await phone.data.mapSet(space, id, 'meta', 'title', text('Phone title'));
    await phone.data.flush(space, id);
    await net.settle(100);
    assert.equal(await mac.data.textValue(space, id, 'body'), 'The quick brown fox 🦊 jumps.');

    net.online(phone);
    await net.converge();
    const merged = await mac.data.textValue(space, id, 'body');
    assert.equal(merged, 'The quick brown fox 🦊 jumps high 🌈.');
    assert.equal(await phone.data.textValue(space, id, 'body'), merged);
    // One writer wins the title on both replicas.
    const title = await mac.data.mapGet(space, id, 'meta', 'title');
    assert.deepEqual(await phone.data.mapGet(space, id, 'meta', 'title'), title);
    assert(['Mac title', 'Phone title'].includes((title as { value: string }).value));
  } finally {
    await net.close();
  }
});

test('Keep: an item added on Mac and a different item checked offline on the phone both survive', async () => {
  const net = await createReplicas();
  try {
    const [mac, phone] = net.workspaces;
    const space = net.space!;
    const id = documentId('keep', 'note', 'packing');
    const first = orderBetween(null, null);
    await mac.data.textInsert(space, id, 'body', 0, 'Packing');
    await mac.data.mapSet(space, id, 'order', 'sock', text(first));
    await mac.data.mapSet(space, id, 'label', 'sock', text('Socks'));
    await mac.data.mapSet(space, id, 'done', 'sock', bool(false));
    await mac.data.flush(space, id);
    await net.converge();

    net.offline(phone);
    await phone.data.mapSet(space, id, 'done', 'sock', bool(true));
    await phone.data.flush(space, id);
    await mac.data.mapSet(space, id, 'order', 'tent', text(orderBetween(first, null)));
    await mac.data.mapSet(space, id, 'label', 'tent', text('Tent'));
    await mac.data.mapSet(space, id, 'done', 'tent', bool(false));
    await mac.data.flush(space, id);

    net.online(phone);
    await net.converge();
    for (const w of [mac, phone]) {
      assert.deepEqual(await readMap(w.data, space, id, 'done'), { sock: true, tent: false });
      const order = await readMap(w.data, space, id, 'order');
      assert.deepEqual(
        Object.keys(order).sort((a, b) => byKey(order[a] as string, a, order[b] as string, b)),
        ['sock', 'tent'],
      );
    }
  } finally {
    await net.close();
  }
});

test('concurrent writes to one map key resolve to one value; lists keep both pushes', async () => {
  const net = await createReplicas();
  try {
    const [mac, phone] = net.workspaces;
    const space = net.space!;
    const id = 'sheets.cell.a1';
    net.offline(mac);
    await mac.data.mapSet(space, id, 'cell', 'value', text('mac'));
    await mac.data.listPush(space, id, 'log', text('mac'));
    await mac.data.counterIncrement(space, id, 'edits', 1);
    await mac.data.flush(space, id);
    await phone.data.mapSet(space, id, 'cell', 'value', text('phone'));
    await phone.data.listPush(space, id, 'log', text('phone'));
    await phone.data.counterIncrement(space, id, 'edits', 1);
    await phone.data.flush(space, id);
    net.online(mac);
    await net.converge();
    const value = await mac.data.mapGet(space, id, 'cell', 'value');
    assert.deepEqual(await phone.data.mapGet(space, id, 'cell', 'value'), value);
    assert.deepEqual([...(await readList(mac.data, space, id, 'log'))].sort(), ['mac', 'phone']);
    assert.equal(await mac.data.counterValue(space, id, 'edits'), 2);
  } finally {
    await net.close();
  }
});

test('a removal and a concurrent offline edit: the edit revives the document', async () => {
  const net = await createReplicas();
  try {
    const [mac, phone] = net.workspaces;
    const space = net.space!;
    const id = 'keep.note.revive';
    await mac.data.textInsert(space, id, 'body', 0, 'keep me');
    await mac.data.flush(space, id);
    await net.converge();
    net.offline(phone);
    await mac.data.removeDoc(space, id);
    await phone.data.textInsert(space, id, 'body', 7, '!');
    await phone.data.flush(space, id);
    net.online(phone);
    await net.converge();
    assert(await hasDoc(mac.data, space, id));
    assert.equal(await mac.data.textValue(space, id, 'body'), 'keep me!');
  } finally {
    await net.close();
  }
});

test('durable replicas keep identity, membership and documents across restarts', async () => {
  const net = await createReplicas({ durable: true, names: ['mac', 'phone'] });
  try {
    const space = net.space!;
    const [macAddress] = net.addresses;
    const id = documentId('docs', 'doc', 'persist');
    await net.workspaces[0].data.textInsert(space, id, 'body', 0, 'Survives 🌱');
    await net.workspaces[0].data.flush(space, id);
    await net.converge();

    net.offline(0);
    const mac = await net.restart(0);
    assert.equal(mac.snapshot().address, macAddress);
    assert.equal(mac.snapshot().space, space);
    assert.equal(mac.snapshot().devices.length, 2);
    assert.equal(await mac.data.textValue(space, id, 'body'), 'Survives 🌱');

    // Edit while the restarted Mac is still offline, then restart the phone too.
    await mac.data.textInsert(space, id, 'body', 0, 'Still ');
    await mac.data.flush(space, id);
    const phone = await net.restart(1);
    await phone.data.textInsert(space, id, 'body', 10, '!');
    await phone.data.flush(space, id);
    net.online(0);
    await net.converge();
    assert.equal(await phone.data.textValue(space, id, 'body'), 'Still Survives 🌱!');
  } finally {
    await net.close();
  }
});

test('a small file moves between linked replicas through the shared file service', async () => {
  const net = await createReplicas();
  try {
    const [mac, phone] = net.workspaces;
    const bytes = new Uint8Array([1, 2, 3, 250]);
    const asset = await mac.files.put(bytes);
    let saved = false;
    const off = phone.onEvent((e) => {
      if (e.type === 'asset_saved' && e.hash === asset.hash) saved = true;
    });
    await phone.files.request(asset.holder, asset.hash, asset.size);
    await net.waitFor(() => saved, 'asset_saved');
    off();
    assert.deepEqual(await phone.files.read(asset.hash), bytes);
  } finally {
    await net.close();
  }
});

// The same helper contract on the fixture and on a real engine.
async function helperContract(data: Documents, space: string) {
  assert.deepEqual(await readMap(data, space, 'keep.note.none', 'done'), {});
  assert.deepEqual(await readList(data, space, 'keep.note.none', 'items'), []);
  assert.equal(await hasDoc(data, space, 'keep.note.none'), false);
  await data.mapSet(space, 'keep.note.b', 'done', 'x', bool(true));
  await data.listPush(space, 'keep.note.b', 'items', text('one'));
  await data.textInsert(space, 'keep.note.a', 'body', 0, 'a🌱b');
  await data.mapSet(space, 'docs.doc.a', 'meta', 'title', text('T'));
  await data.flushAll();
  assert.deepEqual(await listDocsByPrefix(data, space, 'keep.note.'), [
    'keep.note.a',
    'keep.note.b',
  ]);
  assert.deepEqual(await readMap(data, space, 'keep.note.b', 'done'), { x: true });
  assert.deepEqual(await readList(data, space, 'keep.note.b', 'items'), ['one']);
  await assert.rejects(readMap(data, space, 'keep.note.b', 'items'), TypeError);
  assert.equal(await applyTextEdit(data, space, 'keep.note.a', 'body', 'stale', 'x'), false);
  assert(await applyTextEdit(data, space, 'keep.note.a', 'body', 'a🌱b', 'a🌼b!'));
  assert.equal(await data.textValue(space, 'keep.note.a', 'body'), 'a🌼b!');
  await assert.rejects(data.textInsert(space, 'keep.note.a', 'body', 99, 'x'));
  await assert.rejects(data.listDelete(space, 'keep.note.b', 'items', 3, 1));
  assert((await data.listSpaces()).includes(space));
  await data.deleteDoc(space, 'docs.doc.a');
  assert.equal(await hasDoc(data, space, 'docs.doc.a'), false);
}

test('document helpers behave the same on the fixture and the real SDK', async () => {
  const fixture = await createTestWorkspace();
  await helperContract(fixture.data, fixture.snapshot().space!);
  await fixture.close();
  const net = await createReplicas({ count: 1 });
  try {
    await helperContract(net.workspaces[0].data, net.space!);
  } finally {
    await net.close();
  }
});

test('order keys sort between their neighbours', () => {
  const keys = [orderBetween(null, null)];
  let seed = 7;
  for (let i = 0; i < 500; i++) {
    seed = (seed * 48271) % 2147483647;
    const at = seed % (keys.length + 1);
    keys.splice(at, 0, orderBetween(keys[at - 1] ?? null, keys[at] ?? null));
  }
  assert.deepEqual([...keys].sort(), keys);
  assert.equal(new Set(keys).size, keys.length);
  assert(keys.every((k) => /^[0-9A-Za-z]+$/.test(k) && !k.endsWith('0')));
  assert.throws(() => orderBetween('b', 'a'));
  assert.throws(() => orderBetween('a0', null));
});
