import {
  hasDoc,
  listDocsByPrefix,
  orderBetween,
  textEdit,
  type Documents,
} from '@suite/workspace';
import type { Integration } from '@suite/contracts';
import {
  C,
  PREFIX,
  SCHEMA,
  byOrder,
  cleanLabel,
  newId,
  noteDoc,
  parseNote,
  revision,
  type Color,
  type Item,
  type Note,
} from './schema';

// Portable note operations over the shared document API. Discrete actions
// flush before returning. Typing goes through `editText`, which leaves
// flushing to a throttle in the caller.

const now = () => Date.now();
const int = (value: number) => ({ kind: 'int', value: Math.round(value) }) as const;
const bool = (value: boolean) => ({ kind: 'bool', value }) as const;
const text = (value: string) => ({ kind: 'text', value }) as const;

async function stamp(data: Documents, space: string, doc: string) {
  await data.mapSet(space, doc, C.meta, 'edited', int(now()));
}

// Reading a name this device does not hold would create an empty local copy,
// so check first.
export async function readNote(data: Documents, space: string, doc: string) {
  if (!(await hasDoc(data, space, doc))) return null;
  return parseNote(doc, await data.docJson(space, doc));
}

// A name another device removed refuses reads, so skip notes that fail.
export async function listNotes(data: Documents, space: string) {
  const docs = await listDocsByPrefix(data, space, PREFIX);
  const notes = await Promise.all(
    docs.map((doc) => readNote(data, space, doc).catch(() => null)),
  );
  return notes.filter((n): n is Note => n !== null);
}

export type Draft = {
  title?: string;
  body?: string;
  items?: string[];
  color?: Color;
  pinned?: boolean;
  labels?: string[];
};
export async function createNote(data: Documents, space: string, draft: Draft = {}, id = newId()) {
  const doc = noteDoc(id);
  const t = now();
  await data.createDoc(space, doc);
  await data.mapSet(space, doc, C.meta, 'v', int(SCHEMA));
  await data.mapSet(space, doc, C.meta, 'created', int(t));
  await data.mapSet(space, doc, C.meta, 'edited', int(t));
  await data.mapSet(space, doc, C.meta, 'color', text(draft.color ?? 'default'));
  if (draft.pinned) await data.mapSet(space, doc, C.meta, 'pinned', bool(true));
  if (draft.title) await data.textInsert(space, doc, C.title, 0, draft.title);
  if (draft.body) await data.textInsert(space, doc, C.body, 0, draft.body);
  let key: string | null = null;
  for (const line of draft.items ?? []) {
    if (!line.trim()) continue;
    const itemId = newId();
    key = orderBetween(key, null);
    await data.mapSet(space, doc, C.text, itemId, text(line.trim()));
    await data.mapSet(space, doc, C.order, itemId, text(key));
  }
  for (const label of draft.labels ?? []) {
    const l = cleanLabel(label);
    if (l) await data.mapSet(space, doc, C.labels, l, bool(true));
  }
  await data.flush(space, doc);
  return doc;
}

// Applies the user's edit from `before` to `after` to the shared text. When
// another device changed the text since `before` was read, the local edit is
// moved past the remote change instead of overwriting it. Returns the merged
// value. Positions are Unicode code points, as in the SDK.
export async function editText(
  data: Documents,
  space: string,
  doc: string,
  field: typeof C.title | typeof C.body,
  before: string,
  after: string,
) {
  if (before === after) return data.textValue(space, doc, field);
  const current = await data.textValue(space, doc, field);
  const local = textEdit(before, after);
  const { start, remove } =
    current === before ? local : rebase(local, textEdit(before, current));
  const length = Array.from(current).length;
  const at = Math.min(start, length);
  const n = Math.min(remove, length - at);
  if (n > 0) await data.textDelete(space, doc, field, at, n);
  if (local.insert) await data.textInsert(space, doc, field, at, local.insert);
  await stamp(data, space, doc);
  return data.textValue(space, doc, field);
}

type Edit = { start: number; remove: number; insert: string };
// Maps a local edit's range through a concurrent remote edit. Both ranges are
// in the coordinates of the common base text.
export function rebase(local: Edit, remote: Edit) {
  const added = Array.from(remote.insert).length;
  const rEnd = remote.start + remote.remove;
  // At the remote position itself the local edit stays in front of the
  // remote insertion, and never removes it.
  const map = (p: number) =>
    p <= remote.start ? p : p >= rEnd ? p + added - remote.remove : remote.start + added;
  const start = map(local.start);
  const end = map(local.start + local.remove);
  return { start, remove: Math.max(0, end - start) };
}

async function setMeta(
  data: Documents,
  space: string,
  doc: string,
  key: string,
  value: ReturnType<typeof bool | typeof text>,
) {
  await data.mapSet(space, doc, C.meta, key, value);
  await stamp(data, space, doc);
  await data.flush(space, doc);
}
export const setColor = (data: Documents, space: string, doc: string, color: Color) =>
  setMeta(data, space, doc, 'color', text(color));
export const setPinned = (data: Documents, space: string, doc: string, pinned: boolean) =>
  setMeta(data, space, doc, 'pinned', bool(pinned));
export const setArchived = (data: Documents, space: string, doc: string, archived: boolean) =>
  setMeta(data, space, doc, 'archived', bool(archived));
// Trash is a field rather than a removal so that a concurrent edit on another
// device cannot silently revive the note, and the user can restore it.
export const setTrashed = (data: Documents, space: string, doc: string, trashed: boolean) =>
  setMeta(data, space, doc, 'trashed', bool(trashed));

export async function addLabel(data: Documents, space: string, doc: string, label: string) {
  const l = cleanLabel(label);
  if (!l) return;
  await data.mapSet(space, doc, C.labels, l, bool(true));
  await stamp(data, space, doc);
  await data.flush(space, doc);
}
export async function removeLabel(data: Documents, space: string, doc: string, label: string) {
  await data.mapDelete(space, doc, C.labels, label);
  await stamp(data, space, doc);
  await data.flush(space, doc);
}

// Removes the note from every replica. An edit made concurrently on another
// device brings it back, which the screens report.
export async function deleteForever(data: Documents, space: string, doc: string) {
  await data.removeDoc(space, doc);
}

// ---- Checklist ----------------------------------------------------------

// Gives `id` a sort key at `index` of `items`, the sorted list without it.
// Keys from orderBetween never run out of room, so only `id` is written,
// except to repair items with no key or to separate a tie two devices made
// offline, which would otherwise leave no key between the neighbours.
async function place(
  data: Documents,
  space: string,
  doc: string,
  items: Item[],
  id: string,
  index: number,
) {
  const set = (itemId: string, key: string) => data.mapSet(space, doc, C.order, itemId, text(key));
  const list = items.map((i) => ({ ...i }));
  let last: string | null = null;
  for (const i of list) {
    if (!i.order) {
      i.order = orderBetween(last, null);
      await set(i.id, i.order);
    }
    last = i.order;
  }
  const a = list[index - 1]?.order ?? null;
  const b = list[index]?.order ?? null;
  if (a === null || b === null || a < b) return set(id, orderBetween(a, b));
  // A tie: re-key the tied items after the insertion point past the new one.
  let j = index;
  while (j < list.length && list[j].order <= a) j++;
  const next = list[j]?.order ?? null;
  const mine = orderBetween(a, next);
  let key = mine;
  for (let k = index; k < j; k++) {
    key = orderBetween(key, next);
    await set(list[k].id, key);
  }
  await set(id, mine);
}

// Adds an item after `after`, or at the end. Returns the new item's ID.
export async function addItem(
  data: Documents,
  space: string,
  doc: string,
  value: string,
  after?: string,
  id = newId(),
) {
  const note = await readNote(data, space, doc);
  const items = (note?.items ?? []).slice().sort(byOrder);
  const at = after ? items.findIndex((i) => i.id === after) + 1 : items.length;
  // Unknown `after` (removed meanwhile) falls back to the end.
  await data.mapSet(space, doc, C.text, id, text(value));
  await place(data, space, doc, items, id, at > 0 ? at : items.length);
  await stamp(data, space, doc);
  await data.flush(space, doc);
  return id;
}

export async function setItemText(
  data: Documents,
  space: string,
  doc: string,
  id: string,
  value: string,
) {
  await data.mapSet(space, doc, C.text, id, text(value));
  await stamp(data, space, doc);
  await data.flush(space, doc);
}

// Completion only. The item's position is untouched.
export async function setDone(data: Documents, space: string, doc: string, id: string, done: boolean) {
  await data.mapSet(space, doc, C.done, id, bool(done));
  await stamp(data, space, doc);
  await data.flush(space, doc);
}

export async function removeItem(data: Documents, space: string, doc: string, id: string) {
  await data.mapSet(space, doc, C.removed, id, bool(true));
  await stamp(data, space, doc);
  await data.flush(space, doc);
}

// Moves an item to `index` in the full position order. Only its position key
// changes, so a concurrent check or edit of the same item still applies.
export async function moveItem(
  data: Documents,
  space: string,
  doc: string,
  id: string,
  index: number,
) {
  const note = await readNote(data, space, doc);
  if (!note?.items.some((i) => i.id === id)) return;
  const rest = note.items.filter((i) => i.id !== id);
  await place(data, space, doc, rest, id, Math.max(0, Math.min(index, rest.length)));
  await stamp(data, space, doc);
  await data.flush(space, doc);
}

// Moves an item one step up or down among items with the same completion,
// which is how both screens group them, and returns the target index.
export function stepTarget(items: Item[], id: string, delta: -1 | 1) {
  const item = items.find((i) => i.id === id);
  if (!item) return null;
  const group = items.filter((i) => i.done === item.done);
  const neighbour = group[group.findIndex((i) => i.id === id) + delta];
  if (!neighbour) return null;
  const rest = items.filter((i) => i.id !== id);
  const at = rest.findIndex((i) => i.id === neighbour.id);
  return delta < 0 ? at : at + 1;
}

// ---- Keep -> AI ---------------------------------------------------------

// An explicitly selected passage with its source and revision. The AI app
// keeps the revision on its result even if the note changes meanwhile.
export function aiSelection(note: Note, selected?: string): Extract<Integration, { type: 'ai.selection' }> {
  const whole = [note.title, note.body, ...note.items.map((i) => (i.done ? '[x] ' : '[ ] ') + i.text)]
    .filter((s) => s.trim())
    .join('\n');
  return {
    v: 1,
    type: 'ai.selection',
    sourceId: note.doc,
    revision: revision(note),
    text: selected?.trim() ? selected : whole,
  };
}
