import { hasDoc, listDocsByPrefix, textEdit, type Documents } from '@suite/workspace';
import {
  BATCH_BUDGET,
  BOARD_PREFIX,
  MAX_TITLE,
  NOTE_SIZE,
  NOTE_TEXT_MAX,
  NOTES_PER_DOC,
  SCHEMA,
  batchNumber,
  boardDoc,
  encodePos,
  encodeStroke,
  newId,
  noteDoc,
  notePrefix,
  noteText,
  parseBoard,
  parseNoteBatch,
  parseStrokeBatch,
  sortBoards,
  strokeDoc,
  strokePrefix,
  type Board,
  type Note,
  type NoteColor,
  type StrokeRecord,
} from './schema';

// Portable board operations over the shared document API. Every write
// flushes before returning except note typing, which the session throttles.

const int = (value: number) => ({ kind: 'int', value: Math.round(value) }) as const;
const bool = (value: boolean) => ({ kind: 'bool', value }) as const;
const text = (value: string) => ({ kind: 'text', value }) as const;

/** Reads a document this device holds, without creating an empty copy of one it does not. */
export async function readDoc(data: Documents, space: string, doc: string) {
  if (!(await hasDoc(data, space, doc))) return null;
  return data.docJson(space, doc);
}

// ---- Boards ---------------------------------------------------------------------

export async function listBoards(data: Documents, space: string, includeDeleted = false) {
  const docs = await listDocsByPrefix(data, space, BOARD_PREFIX);
  const boards = await Promise.all(
    docs.map(async (doc) => parseBoard(doc, await data.docJson(space, doc).catch(() => null))),
  );
  return sortBoards(boards.filter((b): b is Board => !!b && (includeDeleted || !b.deleted)));
}

export async function readBoard(data: Documents, space: string, board: string) {
  const json = await readDoc(data, space, boardDoc(board));
  return json ? parseBoard(boardDoc(board), json) : null;
}

export async function createBoard(data: Documents, space: string, title = '', id = newId(), now = Date.now()) {
  const doc = boardDoc(id);
  await data.createDoc(space, doc);
  await data.mapSet(space, doc, 'meta', 'v', int(SCHEMA));
  await data.mapSet(space, doc, 'meta', 'created', int(now));
  await data.mapSet(space, doc, 'meta', 'edited', int(now));
  const t = title.trim().slice(0, MAX_TITLE);
  if (t) await data.textInsert(space, doc, 'title', 0, t);
  await data.flush(space, doc);
  return id;
}

/** Marks a board edited so other devices open the most recent one. Does not flush. */
export async function touchBoard(data: Documents, space: string, board: string, now = Date.now()) {
  if (await hasDoc(data, space, boardDoc(board)))
    await data.mapSet(space, boardDoc(board), 'meta', 'edited', int(now));
}

/**
 * Renames from `before` (what the user last saw) to `after` as one character
 * edit, rebased past a concurrent rename so neither is lost.
 */
export async function renameBoard(data: Documents, space: string, board: string, before: string, after: string) {
  const doc = boardDoc(board);
  await editShared(data, space, doc, 'title', before, after.slice(0, MAX_TITLE), MAX_TITLE);
  await data.flush(space, doc);
}

/** A deletion field rather than removeDoc, so a concurrent edit cannot revive it. */
export async function deleteBoard(data: Documents, space: string, board: string, deleted = true) {
  const doc = boardDoc(board);
  await data.mapSet(space, doc, 'meta', 'deleted', bool(deleted));
  await data.flush(space, doc);
}

// ---- Stroke batches ---------------------------------------------------------------

/** This device's newest batch under `prefix`, and how full it is. */
export async function ownBatch(data: Documents, space: string, prefix: string, tag: string) {
  let n = 0;
  for (const doc of await listDocsByPrefix(data, space, prefix + tag + '-')) {
    const k = batchNumber(doc, prefix, tag);
    if (k && k > n) n = k;
  }
  return { n, doc: n ? prefix + tag + '-' + n : null };
}

/** Payload size of a document: the larger of the SDK's measure and its JSON. */
export async function docBytes(data: Documents, space: string, doc: string) {
  if (!(await hasDoc(data, space, doc))) return 0;
  const [size, json] = await Promise.all([data.docSize(space, doc), data.docJson(space, doc)]);
  return Math.max(size, JSON.stringify(json).length);
}

/**
 * Picks the batch to append `bytes` to: this device's newest, or a new one
 * when that would pass the budget. Only this device appends to its batches,
 * so the check cannot race another device.
 */
export async function batchFor(data: Documents, space: string, board: string, tag: string, bytes: number) {
  const prefix = strokePrefix(board);
  const { n, doc } = await ownBatch(data, space, prefix, tag);
  if (doc && (await docBytes(data, space, doc)) + bytes + 64 <= BATCH_BUDGET) return doc;
  const next = strokeDoc(board, tag, n + 1);
  await data.createDoc(space, next);
  await data.mapSet(space, next, 'meta', 'v', int(SCHEMA));
  return next;
}

/** Whether this device already holds a record for `stroke` in any batch of `board`. */
export async function strokeExists(data: Documents, space: string, board: string, stroke: string) {
  for (const doc of await listDocsByPrefix(data, space, strokePrefix(board))) {
    const json = await data.docJson(space, doc).catch(() => null);
    if (parseStrokeBatch(doc, json).strokes.has(stroke)) return true;
  }
  return false;
}

/**
 * Persists a finished stroke exactly once, keyed by its ID. A retry, or a
 * second call after a crash between write and flush, finds the record and
 * writes nothing. `known` lets a caller that already tracks loaded strokes
 * skip the scan. Returns the batch document, or null when it already existed.
 */
export async function commitStroke(
  data: Documents,
  space: string,
  board: string,
  tag: string,
  id: string,
  record: StrokeRecord,
  known?: (id: string) => boolean,
) {
  const value = encodeStroke(record);
  if (known ? known(id) : await strokeExists(data, space, board, id)) return null;
  const doc = await batchFor(data, space, board, tag, value.length + id.length + 8);
  await data.mapSet(space, doc, 's', id, text(value));
  await data.flush(space, doc);
  await touchBoard(data, space, board);
  await data.flush(space, boardDoc(board));
  return doc;
}

/**
 * Erases strokes: a tombstone per stroke in this device's own batch, which is
 * what hides it everywhere, then the record is dropped from its home batch
 * to reclaim space. Returns the documents written.
 */
export async function eraseStrokes(
  data: Documents,
  space: string,
  board: string,
  tag: string,
  strokes: { id: string; doc?: string }[],
  now = Date.now(),
) {
  const touched = new Set<string>();
  let i = 0;
  while (i < strokes.length) {
    const doc = await batchFor(data, space, board, tag, 40);
    let room = BATCH_BUDGET - (await docBytes(data, space, doc)) - 64;
    // At least one per batch, so a full budget cannot stall the loop.
    do {
      await data.mapSet(space, doc, 'del', strokes[i].id, int(now));
      room -= strokes[i].id.length + 20;
      i++;
    } while (i < strokes.length && room > 40);
    await data.flush(space, doc);
    touched.add(doc);
  }
  for (const s of strokes)
    if (s.doc && (await hasDoc(data, space, s.doc))) {
      await data.mapDelete(space, s.doc, 's', s.id);
      touched.add(s.doc);
    }
  for (const doc of touched) await data.flush(space, doc);
  if (strokes.length) {
    await touchBoard(data, space, board, now);
    await data.flush(space, boardDoc(board));
  }
  return [...touched];
}

export async function readStrokeBatches(data: Documents, space: string, board: string) {
  const docs = await listDocsByPrefix(data, space, strokePrefix(board));
  return Promise.all(docs.map(async (doc) => parseStrokeBatch(doc, await data.docJson(space, doc).catch(() => null))));
}

// ---- Sticky notes -------------------------------------------------------------------

async function noteBatchFor(data: Documents, space: string, board: string, tag: string) {
  const prefix = notePrefix(board);
  const { n, doc } = await ownBatch(data, space, prefix, tag);
  if (doc && parseNoteBatch(doc, await data.docJson(space, doc)).count < NOTES_PER_DOC) return doc;
  const next = noteDoc(board, tag, n + 1);
  await data.createDoc(space, next);
  await data.mapSet(space, next, 'meta', 'v', int(SCHEMA));
  return next;
}

export async function addNote(
  data: Documents,
  space: string,
  board: string,
  tag: string,
  at: { x: number; y: number; w?: number; h?: number },
  color: NoteColor = 'yellow',
  body = '',
  id = newId(),
  now = Date.now(),
) {
  const doc = await noteBatchFor(data, space, board, tag);
  const pos = encodePos({ x: at.x, y: at.y, w: at.w ?? NOTE_SIZE.w, h: at.h ?? NOTE_SIZE.h });
  await data.mapSet(space, doc, 'made', id, int(now));
  await data.mapSet(space, doc, 'pos', id, text(pos));
  await data.mapSet(space, doc, 'color', id, text(color));
  const t = Array.from(body).slice(0, NOTE_TEXT_MAX).join('');
  if (t) await data.textInsert(space, doc, noteText(id), 0, t);
  await data.flush(space, doc);
  await touchBoard(data, space, board, now);
  await data.flush(space, boardDoc(board));
  return { id, doc };
}

export async function moveNote(
  data: Documents,
  space: string,
  note: Pick<Note, 'id' | 'doc'>,
  to: { x: number; y: number; w: number; h: number },
) {
  await data.mapSet(space, note.doc, 'pos', note.id, text(encodePos(to)));
  await data.flush(space, note.doc);
}

export async function setNoteColor(data: Documents, space: string, note: Pick<Note, 'id' | 'doc'>, color: NoteColor) {
  await data.mapSet(space, note.doc, 'color', note.id, text(color));
  await data.flush(space, note.doc);
}

/**
 * Deletes a note with a tombstone and empties its text to reclaim space. A
 * concurrent text edit on another device cannot bring it back, because the
 * tombstone hides the note whatever its text is.
 */
export async function deleteNote(data: Documents, space: string, note: Pick<Note, 'id' | 'doc'>, now = Date.now()) {
  await data.mapSet(space, note.doc, 'del', note.id, int(now));
  const current = await data.textValue(space, note.doc, noteText(note.id));
  const length = Array.from(current).length;
  if (length) await data.textDelete(space, note.doc, noteText(note.id), 0, length);
  await data.flush(space, note.doc);
}

/** Applies the user's text edit to a note. Does not flush. Returns the merged text. */
export function editNoteText(
  data: Documents,
  space: string,
  note: Pick<Note, 'id' | 'doc'>,
  before: string,
  after: string,
) {
  return editShared(data, space, note.doc, noteText(note.id), before, after, NOTE_TEXT_MAX);
}

export async function readNoteBatches(data: Documents, space: string, board: string) {
  const docs = await listDocsByPrefix(data, space, notePrefix(board));
  return Promise.all(docs.map(async (doc) => parseNoteBatch(doc, await data.docJson(space, doc).catch(() => null))));
}

// ---- Collaborative text ------------------------------------------------------------

type Edit = { start: number; remove: number; insert: string };
/** Maps a local edit's range through a concurrent remote edit, both relative to one base. */
export function rebase(local: Edit, remote: Edit) {
  const added = Array.from(remote.insert).length;
  const rEnd = remote.start + remote.remove;
  const map = (p: number) =>
    p <= remote.start ? p : p >= rEnd ? p + added - remote.remove : remote.start + added;
  const start = map(local.start);
  const end = map(local.start + local.remove);
  return { start, remove: Math.max(0, end - start) };
}

/**
 * Applies the edit from `before` to `after` to a shared text collection. If
 * another device changed the text since `before` was read, the edit moves
 * past that change instead of overwriting it. Insertions beyond `max`
 * characters are cut. Positions are code points, as in the SDK.
 */
export async function editShared(
  data: Documents,
  space: string,
  doc: string,
  name: string,
  before: string,
  after: string,
  max: number,
) {
  const current = await data.textValue(space, doc, name);
  if (before === after) return current;
  const local = textEdit(before, after);
  const { start, remove } = current === before ? local : rebase(local, textEdit(before, current));
  const length = Array.from(current).length;
  const at = Math.min(start, length);
  const n = Math.min(remove, length - at);
  const room = Math.max(0, max - (length - n));
  const insert = Array.from(local.insert).slice(0, room).join('');
  if (n > 0) await data.textDelete(space, doc, name, at, n);
  if (insert) await data.textInsert(space, doc, name, at, insert);
  return data.textValue(space, doc, name);
}
