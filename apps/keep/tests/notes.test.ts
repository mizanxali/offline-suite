// In-memory fixture tests (createTestWorkspace). The fixture has no
// networking, conflict resolution or real persistence; see sync.test.ts for
// real SDK replicas.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createTestWorkspace } from '@suite/workspace/testing';
import {
  addItem,
  addLabel,
  aiSelection,
  createNote,
  deleteForever,
  editText,
  listNotes,
  moveItem,
  readNote,
  rebase,
  removeItem,
  removeLabel,
  setArchived,
  setColor,
  setDone,
  setItemText,
  setPinned,
  setTrashed,
  stepTarget,
} from '../shared/notes';
import { allLabels, filterNotes, noteDoc, parseNote, revision, sortNotes } from '../shared/schema';
import { textEdit } from '@suite/workspace';

async function fixture() {
  const w = await createTestWorkspace();
  const space = w.snapshot().space!;
  return { w, space, data: w.data };
}

test('a note is its own versioned document with collaborative title and body', async () => {
  const { w, space, data } = await fixture();
  const doc = await createNote(data, space, { title: 'Packing', body: 'Bring 🧦', color: 'mint' }, 'n1');
  assert.equal(doc, 'keep.note.n1');
  assert.equal(doc, noteDoc('n1'));
  assert.deepEqual(await data.listDocs(space), [doc]);
  assert.deepEqual(await data.mapGet(space, doc, 'meta', 'v'), { kind: 'int', value: 1 });
  assert.equal(await data.textValue(space, doc, 'body'), 'Bring 🧦');
  const note = (await readNote(data, space, doc))!;
  assert.equal(note.title, 'Packing');
  assert.equal(note.color, 'mint');
  assert.equal(note.version, 1);
  assert.equal(note.pinned, false);
  // Edits are character offsets, emoji included.
  let body = await editText(data, space, doc, 'body', 'Bring 🧦', 'Bring 🧦 and 🧤');
  assert.equal(body, 'Bring 🧦 and 🧤');
  body = await editText(data, space, doc, 'body', body, 'Bring 🧤');
  assert.equal(body, 'Bring 🧤');
  await w.close();
});

test('a stale local edit is moved past a change that arrived meanwhile', async () => {
  const { w, space, data } = await fixture();
  const doc = await createNote(data, space, { body: 'milk eggs' }, 'n2');
  // Another device appends while this textarea still shows 'milk eggs'.
  await data.textInsert(space, doc, 'body', 9, ' bread');
  const merged = await editText(data, space, doc, 'body', 'milk eggs', 'oat milk eggs');
  assert.equal(merged, 'oat milk eggs bread');
  // A remote change before the local edit shifts it.
  await data.textInsert(space, doc, 'body', 0, '- ');
  const again = await editText(data, space, doc, 'body', 'oat milk eggs bread', 'oat milk eggs bread jam');
  assert.equal(again, '- oat milk eggs bread jam');
  assert.deepEqual(rebase(textEdit('ab', 'aXb'), textEdit('ab', 'aYb')), { start: 1, remove: 0 });
  assert.deepEqual(rebase(textEdit('abcd', 'ad'), textEdit('abcd', 'aZd')), { start: 1, remove: 1 });
  await w.close();
});

test('checklist: add, check and reorder keep completion and order apart', async () => {
  const { w, space, data } = await fixture();
  const doc = await createNote(data, space, { title: 'Trip', items: ['Passport', 'Charger', 'Snacks'] }, 'n3');
  let note = (await readNote(data, space, doc))!;
  assert.deepEqual(note.items.map((i) => i.text), ['Passport', 'Charger', 'Snacks']);
  const [passport, charger, snacks] = note.items.map((i) => i.id);

  // Checking changes completion only.
  await setDone(data, space, doc, charger, true);
  note = (await readNote(data, space, doc))!;
  assert.deepEqual(note.items.map((i) => [i.text, i.done]), [
    ['Passport', false],
    ['Charger', true],
    ['Snacks', false],
  ]);
  const before = await data.mapGet(space, doc, 'item_order', charger);
  await setDone(data, space, doc, charger, false);
  assert.deepEqual(await data.mapGet(space, doc, 'item_order', charger), before);

  // Add after an item and at the end.
  const tickets = await addItem(data, space, doc, 'Tickets', passport);
  const towel = await addItem(data, space, doc, 'Towel');
  note = (await readNote(data, space, doc))!;
  assert.deepEqual(note.items.map((i) => i.text), ['Passport', 'Tickets', 'Charger', 'Snacks', 'Towel']);

  // Reordering writes only the moved item's position.
  await setDone(data, space, doc, snacks, true);
  await moveItem(data, space, doc, towel, 0);
  note = (await readNote(data, space, doc))!;
  assert.deepEqual(note.items.map((i) => i.text), ['Towel', 'Passport', 'Tickets', 'Charger', 'Snacks']);
  assert.equal(note.items.find((i) => i.id === snacks)!.done, true);

  // Step moves skip items in the other completion group.
  await setDone(data, space, doc, tickets, true);
  note = (await readNote(data, space, doc))!;
  const target = stepTarget(note.items, charger, -1)!;
  await moveItem(data, space, doc, charger, target);
  note = (await readNote(data, space, doc))!;
  assert.deepEqual(
    note.items.filter((i) => !i.done).map((i) => i.text),
    ['Towel', 'Charger', 'Passport'],
  );
  assert.equal(stepTarget(note.items, towel, -1), null);

  await setItemText(data, space, doc, passport, 'Passport + visa');
  await removeItem(data, space, doc, towel);
  note = (await readNote(data, space, doc))!;
  assert.deepEqual(note.items.map((i) => i.text), ['Charger', 'Passport + visa', 'Tickets', 'Snacks']);
  await w.close();
});

test('repeated moves write only the moved item and never run out of room', async () => {
  const { w, space, data } = await fixture();
  const doc = await createNote(data, space, { items: ['a', 'b', 'c'] }, 'n4');
  const first = (await readNote(data, space, doc))!.items;
  for (let i = 0; i < 80; i++) {
    const note = (await readNote(data, space, doc))!;
    // Move the last item between the first two, again and again.
    await moveItem(data, space, doc, note.items[2].id, 1);
  }
  const note = (await readNote(data, space, doc))!;
  assert.equal(new Set(note.items.map((i) => i.order)).size, 3);
  assert.equal(note.items[0].order, first[0].order);
  await w.close();
});

test('a tie two devices made offline is separated when inserting between them', async () => {
  const { w, space, data } = await fixture();
  const doc = await createNote(data, space, {}, 'tie');
  for (const id of ['x', 'y']) {
    await data.mapSet(space, doc, 'item_text', id, { kind: 'text', value: id });
    await data.mapSet(space, doc, 'item_order', id, { kind: 'text', value: 'V' });
  }
  // Also an item with no position at all, as a malformed peer could write.
  await data.mapSet(space, doc, 'item_text', 'z', { kind: 'text', value: 'z' });
  await addItem(data, space, doc, 'between', 'x');
  const note = (await readNote(data, space, doc))!;
  assert.deepEqual(note.items.map((i) => i.text), ['x', 'between', 'y', 'z']);
  assert.equal(new Set(note.items.map((i) => i.order)).size, 4);
  assert(note.items.every((i) => i.order));
  await w.close();
});

test('pins, colors, labels, archive and trash are separate keys', async () => {
  const { w, space, data } = await fixture();
  const a = await createNote(data, space, { title: 'A', labels: ['Home'] }, 'a');
  const b = await createNote(data, space, { title: 'B' }, 'b');
  await setPinned(data, space, b, true);
  await setColor(data, space, b, 'coral');
  await addLabel(data, space, b, '  Work  ');
  await addLabel(data, space, b, 'Home');
  await removeLabel(data, space, b, 'Home');
  let notes = await listNotes(data, space);
  assert.deepEqual(sortNotes(notes).map((n) => n.title), ['B', 'A']);
  assert.deepEqual(allLabels(notes), ['Home', 'Work']);
  assert.deepEqual(filterNotes(notes, { kind: 'label', label: 'Work' }).map((n) => n.title), ['B']);
  assert.deepEqual(filterNotes(notes, { kind: 'notes' }, 'a').map((n) => n.title), ['A']);

  await setArchived(data, space, a, true);
  await setTrashed(data, space, b, true);
  notes = await listNotes(data, space);
  assert.deepEqual(filterNotes(notes, { kind: 'notes' }), []);
  assert.deepEqual(filterNotes(notes, { kind: 'archive' }).map((n) => n.title), ['A']);
  assert.deepEqual(filterNotes(notes, { kind: 'trash' }).map((n) => n.title), ['B']);

  let removed = 0;
  const off = w.onEvent((e) => {
    if (e.type === 'data_doc_removed' && e.doc_id === b) removed++;
  });
  await deleteForever(data, space, b);
  off();
  assert.equal(removed, 1);
  assert.deepEqual((await listNotes(data, space)).map((n) => n.doc), [a]);
  await w.close();
});

test('notes from other apps and unknown fields are ignored safely', () => {
  assert.equal(parseNote('docs.section.x', {}), null);
  const n = parseNote('keep.note.z', {
    meta: { v: 2, color: 'neon', future: 1 },
    title: 'T',
    item_text: { i1: 'one', i2: 'two', i3: 7 },
    item_order: { i2: 'V', i3: 'W' },
    item_removed: { i1: false },
  })!;
  assert.equal(n.color, 'default');
  assert.equal(n.version, 2);
  // Unpositioned items sort after positioned ones; non-text values are skipped.
  assert.deepEqual(n.items.map((i) => i.text), ['two', 'one']);
});

test('the AI handoff carries the source document and content revision', async () => {
  const { w, space, data } = await fixture();
  const doc = await createNote(data, space, { title: 'Ideas', body: 'Solar lamp' }, 'ai');
  const note = (await readNote(data, space, doc))!;
  const whole = aiSelection(note);
  assert.equal(whole.sourceId, 'keep.note.ai');
  assert.equal(whole.text, 'Ideas\nSolar lamp');
  assert.equal(aiSelection(note, 'Solar').text, 'Solar');
  await editText(data, space, doc, 'body', 'Solar lamp', 'Solar lamp v2');
  const changed = (await readNote(data, space, doc))!;
  assert.notEqual(revision(changed), whole.revision);
  assert.equal(revision(note), whole.revision);
  await w.close();
});
