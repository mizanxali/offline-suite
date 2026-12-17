// In-memory fixture (`createTestWorkspace`): one device, no networking, no
// merge, no persistence. Covers the session's own behaviour: document list,
// rename, autosave throttling, reopen, trash, AI selection and how remote
// changes written straight to the store reach an open editor.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createTestWorkspace } from '@suite/workspace/testing';
import type { EngineEvent } from '@suite/workspace';
import { createDocument, listDocuments, readStructure, readText } from '../shared/store';
import { BODY, sectionName } from '../shared/schema';
import { open, type, backspace } from './helpers';

test('create, list, rename and edit a document', async () => {
  const w = await createTestWorkspace();
  const space = w.snapshot().space!;
  const first = await createDocument(w.data, space, 'Plans', 1000);
  const second = await createDocument(w.data, space, '', 2000);
  assert.deepEqual(
    (await listDocuments(w.data, space)).map((d) => [d.id, d.title]),
    [
      [second, ''],
      [first, 'Plans'],
    ],
  );
  const s = open(w, first);
  await s.open();
  assert.equal(s.getState().phase, 'ready');
  assert.equal(s.getState().title, 'Plans');
  type(s, 0, 'Hello 🌊 world');
  backspace(s, [...'Hello 🌊 world'].length, 6);
  type(s, [...s.getState().text].length, '!');
  s.setTitle('Plans for Friday');
  await s.idle();
  assert.equal(s.getState().text, 'Hello 🌊!');
  assert.equal(await readText(w.data, space, first), 'Hello 🌊!');
  assert.equal((await listDocuments(w.data, space)).find((d) => d.id === first)?.title, 'Plans for Friday');
  await s.close();
  await w.close();
});

test('autosave flushes on a throttle, not per keystroke, and once more on close', async () => {
  const w = await createTestWorkspace();
  const space = w.snapshot().space!;
  const id = await createDocument(w.data, space);
  const flushes: EngineEvent[] = [];
  const off = w.onEvent((e) => {
    if (e.type === 'data_changed' && String(e.doc_id).startsWith('docs.section.')) flushes.push(e);
  });
  const s = open(w, id, { flushMs: 60 });
  await s.open();
  type(s, 0, 'twenty-six keystrokes long');
  assert.equal(s.getState().save, 'saving');
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(s.getState().save, 'saved');
  assert.equal(flushes.length, 1, 'one flush for a burst of typing');
  type(s, 0, '>');
  await s.close(); // editing stops: flush immediately
  assert.equal(flushes.length, 2);
  assert.equal(await readText(w.data, space, id), '>twenty-six keystrokes long');
  off();
  await w.close();
});

test('restart: a reopened session reads the saved text and title from the store', async () => {
  const w = await createTestWorkspace();
  const space = w.snapshot().space!;
  const id = await createDocument(w.data, space);
  let s = open(w, id);
  await s.open();
  type(s, 0, 'Survives 👨‍👩‍👧');
  s.setTitle('Kept');
  await s.close();
  s = open(w, id);
  await s.open();
  assert.equal(s.getState().text, 'Survives 👨‍👩‍👧');
  assert.equal(s.getState().title, 'Kept');
  // Cursor positions are transient: a reopened document starts at the top.
  assert.deepEqual(s.getState().selection, { start: 0, end: 0 });
  await s.close();
  await w.close();
});

test('a remote change reaches the editor and the local selection moves with it', async () => {
  const w = await createTestWorkspace();
  const space = w.snapshot().space!;
  const id = await createDocument(w.data, space);
  const s = open(w, id);
  await s.open();
  type(s, 0, 'Bring snacks 🍪');
  await s.idle();
  s.select({ start: 6, end: 12 }); // "snacks"
  // Another device's change, written into the same section and flushed.
  const [section] = (await readStructure(w.data, space, id)).sections;
  const name = sectionName(id, section.id);
  await w.data.textInsert(space, name, BODY, 0, '🌊 ');
  await w.data.flush(space, name);
  await s.idle();
  const st = s.getState();
  assert.equal(st.text, '🌊 Bring snacks 🍪');
  assert.deepEqual(st.selection, { start: 8, end: 14 });
  assert.deepEqual(s.selectionUtf16(), { start: 9, end: 15 });
  assert(st.remote && st.remote.length === 1);
  await s.close();
  await w.close();
});

test('a keystroke typed while a remote change sits unread in the store is rebased onto it', async () => {
  const w = await createTestWorkspace();
  const space = w.snapshot().space!;
  const id = await createDocument(w.data, space);
  const s = open(w, id);
  await s.open();
  type(s, 0, 'abc');
  await s.idle();
  const [section] = (await readStructure(w.data, space, id)).sections;
  // The store gains "XY" at the start, but the editor has not refreshed yet.
  await w.data.textInsert(space, sectionName(id, section.id), BODY, 0, 'XY');
  type(s, 3, '!'); // typed after "c" in the editor's view
  await s.idle();
  assert.equal(await readText(w.data, space, id), 'XYabc!');
  assert.equal(s.getState().text, 'XYabc!');
  await s.close();
  await w.close();
});

test('remote changes wait while an input method composes', async () => {
  const w = await createTestWorkspace();
  const space = w.snapshot().space!;
  const id = await createDocument(w.data, space);
  const s = open(w, id);
  await s.open();
  type(s, 0, 'ab');
  await s.idle();
  s.pause();
  const [section] = (await readStructure(w.data, space, id)).sections;
  const name = sectionName(id, section.id);
  await w.data.textInsert(space, name, BODY, 2, 'Z');
  await w.data.flush(space, name);
  await s.idle();
  assert.equal(s.getState().text, 'ab');
  s.resume();
  await s.idle();
  assert.equal(s.getState().text, 'abZ');
  await s.close();
  await w.close();
});

test('trash hides a document from the list and can be undone', async () => {
  const w = await createTestWorkspace();
  const space = w.snapshot().space!;
  const id = await createDocument(w.data, space, 'Old');
  const s = open(w, id);
  await s.open();
  await s.setTrashed(true);
  assert.deepEqual(await listDocuments(w.data, space), []);
  await s.setTrashed(false);
  assert.equal((await listDocuments(w.data, space)).length, 1);
  await s.close();
  await w.close();
});

test('an explicit selection is offered to AI with its source ID and revision', async () => {
  const w = await createTestWorkspace();
  const space = w.snapshot().space!;
  const id = await createDocument(w.data, space);
  const s = open(w, id);
  await s.open();
  type(s, 0, 'Summarise 🌊 this');
  assert.equal(s.selectionForAI(), null);
  s.selectUtf16(10, 12); // the wave, in UTF-16 units
  const event = s.selectionForAI()!;
  assert.equal(event.type, 'ai.selection');
  assert.equal(event.sourceId, 'docs.doc.' + id);
  assert.equal(event.text, '🌊');
  type(s, 0, 'Please ');
  assert.notEqual(s.selectionForAI()?.revision, event.revision);
  await s.close();
  await w.close();
});

test('long text is split into sections that each stay under the budget', async () => {
  const w = await createTestWorkspace();
  const space = w.snapshot().space!;
  const id = await createDocument(w.data, space);
  const s = open(w, id, { splitTextBytes: 120 });
  await s.open();
  let text = '';
  for (let i = 0; i < 10; i++) {
    const line = `Line ${i} 🌱 with enough words to grow.\n`;
    // Paste a whole line at once: one edit, then a flush.
    s.input(text + line);
    text += line;
    await s.idle();
  }
  const st = await readStructure(w.data, space, id);
  assert(st.sections.length >= 4, String(st.sections.length));
  assert(st.sections.every((p) => Buffer.byteLength(p.text) <= 120));
  assert.equal(st.sections.map((p) => p.text).join(''), text);
  // Editing across a section boundary still produces the expected text.
  const cut = st.sections[0].text.length - 3;
  s.input(text.slice(0, cut) + text.slice(cut + 10));
  await s.idle();
  assert.equal(await readText(w.data, space, id), text.slice(0, cut) + text.slice(cut + 10));
  await s.close();
  await w.close();
});
