// Real SDK replica tests (createReplicas from @suite/workspace/replicas). Each
// replica runs the Offline Protocol engine's WebAssembly build in Node behind
// a real Workspace, linked into one personal space over in-memory links. This
// covers the SDK's merge, replication and durable restart, but not Bonjour,
// WebRTC, the Python or React Native bindings, or physical devices.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createReplicas } from '@suite/workspace/replicas';
import type { Workspace } from '@suite/workspace';
import {
  addItem,
  createNote,
  deleteForever,
  editText,
  listNotes,
  moveItem,
  readNote,
  setColor,
  setDone,
  setPinned,
} from '../shared/notes';
import { PREFIX } from '../shared/schema';

const opts = { prefix: PREFIX };
const items = async (w: Workspace, space: string, doc: string) =>
  (await readNote(w.data, space, doc))!.items.map((i) => (i.done ? '[x] ' : '[ ] ') + i.text);

test('first demo: the Mac adds an item while the phone checks another one offline', async () => {
  const net = await createReplicas({ names: ['mac', 'phone'] });
  try {
    const [mac, phone] = net.workspaces;
    const space = net.space!;
    const doc = await createNote(mac.data, space, { title: 'Groceries', items: ['Milk', 'Eggs'] });
    await net.converge(opts);
    const eggs = (await readNote(phone.data, space, doc))!.items[1].id;

    net.offline(phone);
    await addItem(mac.data, space, doc, 'Bread');
    await setDone(phone.data, space, doc, eggs, true);
    await net.settle();
    assert.deepEqual(await items(mac, space, doc), ['[ ] Milk', '[ ] Eggs', '[ ] Bread']);
    assert.deepEqual(await items(phone, space, doc), ['[ ] Milk', '[x] Eggs']);

    net.online(phone);
    await net.converge(opts);
    for (const w of [mac, phone])
      assert.deepEqual(await items(w, space, doc), ['[ ] Milk', '[x] Eggs', '[ ] Bread']);
  } finally {
    await net.close();
  }
});

test('offline body edits on both devices merge at character level', async () => {
  const net = await createReplicas({ names: ['mac', 'phone'] });
  try {
    const [mac, phone] = net.workspaces;
    const space = net.space!;
    const doc = await createNote(mac.data, space, { body: 'Call the plumber' });
    await net.converge(opts);
    net.offline(phone);
    await editText(mac.data, space, doc, 'body', 'Call the plumber', 'Call the plumber today');
    await mac.data.flush(space, doc);
    await editText(phone.data, space, doc, 'body', 'Call the plumber', 'Please call the plumber 🔧');
    await phone.data.flush(space, doc);
    await editText(phone.data, space, doc, 'title', '', 'House');
    await phone.data.flush(space, doc);
    net.online(phone);
    await net.converge(opts);
    const note = (await readNote(mac.data, space, doc))!;
    assert.equal(note.body, 'Please call the plumber 🔧 today');
    assert.equal(note.title, 'House');
  } finally {
    await net.close();
  }
});

test('a concurrent reorder, check, pin and color all survive', async () => {
  const net = await createReplicas({ names: ['mac', 'phone'] });
  try {
    const [mac, phone] = net.workspaces;
    const space = net.space!;
    const doc = await createNote(mac.data, space, { items: ['a', 'b', 'c'] });
    await net.converge(opts);
    const [a, , c] = (await readNote(mac.data, space, doc))!.items.map((i) => i.id);
    net.offline(phone);
    await moveItem(mac.data, space, doc, c, 0);
    await setPinned(mac.data, space, doc, true);
    await setDone(phone.data, space, doc, c, true);
    await setDone(phone.data, space, doc, a, true);
    await setColor(phone.data, space, doc, 'sage');
    net.online(phone);
    await net.converge(opts);
    for (const w of [mac, phone]) {
      const note = (await readNote(w.data, space, doc))!;
      assert.deepEqual(note.items.map((i) => (i.done ? '[x] ' : '[ ] ') + i.text), [
        '[x] c',
        '[x] a',
        '[ ] b',
      ]);
      assert.equal(note.pinned, true);
      assert.equal(note.color, 'sage');
    }
  } finally {
    await net.close();
  }
});

test('two devices adding items offline keep both, in one order', async () => {
  const net = await createReplicas({ names: ['mac', 'phone'] });
  try {
    const [mac, phone] = net.workspaces;
    const space = net.space!;
    const doc = await createNote(mac.data, space, { items: ['first'] });
    await net.converge(opts);
    net.offline(phone);
    await addItem(mac.data, space, doc, 'from mac');
    await addItem(phone.data, space, doc, 'from phone');
    net.online(phone);
    await net.converge(opts);
    const m = await items(mac, space, doc);
    assert.equal(m.length, 3);
    assert.deepEqual(new Set(m), new Set(['[ ] first', '[ ] from mac', '[ ] from phone']));
    assert.deepEqual(await items(phone, space, doc), m);
  } finally {
    await net.close();
  }
});

test('conflicting checks of the same item settle on one value everywhere', async () => {
  const net = await createReplicas({ names: ['mac', 'phone'] });
  try {
    const [mac, phone] = net.workspaces;
    const space = net.space!;
    const doc = await createNote(mac.data, space, { items: ['x'] });
    await net.converge(opts);
    const x = (await readNote(mac.data, space, doc))!.items[0].id;
    net.offline(phone);
    await setDone(mac.data, space, doc, x, true);
    await setDone(phone.data, space, doc, x, false);
    net.online(phone);
    await net.converge(opts);
    assert.deepEqual(await items(mac, space, doc), await items(phone, space, doc));
  } finally {
    await net.close();
  }
});

test('notes and checkmarks persist across a durable restart', async () => {
  const net = await createReplicas({ names: ['mac', 'phone'], durable: true });
  try {
    const [mac] = net.workspaces;
    const space = net.space!;
    const doc = await createNote(mac.data, space, { title: 'Keep me', items: ['one', 'two'] });
    const two = (await readNote(mac.data, space, doc))!.items[1].id;
    await setDone(mac.data, space, doc, two, true);
    await net.converge(opts);
    net.offline(1);
    const phone = await net.restart(1);
    assert.equal(phone.snapshot().space, space);
    assert.deepEqual(await items(phone, space, doc), ['[ ] one', '[x] two']);
    const restarted = await net.restart(0);
    assert.equal((await listNotes(restarted.data, space))[0].title, 'Keep me');
  } finally {
    await net.close();
  }
});

test('a note deleted on one device and edited offline on the other comes back', async () => {
  const net = await createReplicas({ names: ['mac', 'phone'] });
  try {
    const [mac, phone] = net.workspaces;
    const space = net.space!;
    const doc = await createNote(mac.data, space, { items: ['keep'] });
    await net.converge(opts);
    net.offline(phone);
    await deleteForever(mac.data, space, doc);
    await addItem(phone.data, space, doc, 'edited offline');
    assert.deepEqual(await listNotes(mac.data, space), []);
    let revived = false;
    const off = mac.onEvent((e) => {
      if (e.type === 'data_changed' && e.doc_id === doc) revived = true;
    });
    net.online(phone);
    await net.converge(opts);
    off();
    assert(revived);
    assert.deepEqual(await items(mac, space, doc), ['[ ] keep', '[ ] edited offline']);
  } finally {
    await net.close();
  }
});

test('reading a note this device does not hold creates no empty copy', async () => {
  const net = await createReplicas({ count: 1 });
  try {
    const [w] = net.workspaces;
    const space = net.space!;
    assert.equal(await readNote(w.data, space, 'keep.note.missing'), null);
    assert.deepEqual(await listNotes(w.data, space), []);
    assert.deepEqual(await w.data.listDocs(space), []);
  } finally {
    await net.close();
  }
});
