import { documentId } from '@suite/contracts';
import { boundsOf, outline, TOOLS, type Bounds, type Tool } from './geometry';
import { decodePoints, dequantize, Q_MAX, Q_MIN, type Point } from './points';

// Document layout, schema version 1. Every name comes from documentId.
//
//   canvas.board.<board>                 one per board
//     map  meta   v (int), created, edited (int ms), deleted (bool)
//     text title  collaborative board title
//
//   canvas.strokes.<board>.<tag>-<n>     stroke batches, written by one device
//     map  meta   v (int)
//     map  s      <strokeId> -> stroke record (text, see encodeStroke)
//     map  del    <strokeId> -> erased at (int ms), tombstones written by this device
//
//   canvas.notes.<board>.<tag>-<n>       up to NOTES_PER_DOC sticky notes
//     map  meta   v (int)
//     map  pos    <noteId> -> "x,y,w,h" (text, world units; one value so a move is atomic)
//     map  color  <noteId> -> note color key (text)
//     map  made   <noteId> -> created at (int ms)
//     map  del    <noteId> -> deleted at (int ms), tombstone
//     text t.<noteId>         collaborative note text
//
// <tag> is a stable short hash of the writing device's address and <n> counts
// up from 1. A device appends only to its own newest batch and starts the next
// one before a batch reaches BATCH_BUDGET, so no document approaches the 32 KiB
// group snapshot limit. Strokes are written once and never edited. Erasing
// writes a tombstone into the eraser's own batch (and drops the record from
// its home batch to reclaim space), so a deletion is explicit, merges with
// concurrent work and survives reconnects and restarts.

export const SCHEMA = 1;
export const BOARD_PREFIX = 'canvas.board.';
export const strokePrefix = (board: string) => `canvas.strokes.${board}.`;
export const notePrefix = (board: string) => `canvas.notes.${board}.`;

/** Target payload per batch document. The SDK's group snapshot limit is 32 KiB. */
export const BATCH_BUDGET = 12 * 1024;
/** Hard cap for one encoded stroke record; longer strokes are simplified harder. */
export const MAX_STROKE_CHARS = 3 * 1024;
export const NOTES_PER_DOC = 6;
export const NOTE_TEXT_MAX = 500;
export const MAX_TITLE = 80;

const ID = /^[0-9a-z]{4,12}-[0-9a-z]{4,12}$/;
export const isId = (v: unknown): v is string => typeof v === 'string' && ID.test(v);

// Hermes has no crypto.randomUUID. Time first, so IDs sort by creation, which
// is also the drawing order of strokes. The time part never repeats or goes
// back on one device, so two strokes in the same millisecond keep their order.
let lastTime = 0;
export function newId(now = Date.now()) {
  lastTime = Math.max(lastTime + 1, Math.floor(now));
  const rand = Array.from({ length: 8 }, () => Math.floor(Math.random() * 36).toString(36));
  return lastTime.toString(36) + '-' + rand.join('');
}

/** A stable 7-character tag for a device address (FNV-1a, base 36). */
export function deviceTag(address: string) {
  let h = 0x811c9dc5;
  for (let i = 0; i < address.length; i++) {
    h ^= address.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(36).padStart(7, '0');
}

export const boardDoc = (board: string) => documentId('canvas', 'board', board);
export const strokeDoc = (board: string, tag: string, n: number) =>
  documentId('canvas', 'strokes', `${board}.${tag}-${n}`);
export const noteDoc = (board: string, tag: string, n: number) =>
  documentId('canvas', 'notes', `${board}.${tag}-${n}`);
export const boardOf = (doc: string) =>
  doc.startsWith(BOARD_PREFIX) && isId(doc.slice(BOARD_PREFIX.length))
    ? doc.slice(BOARD_PREFIX.length)
    : null;
/** The batch number of one of `tag`'s documents under `prefix`, or null. */
export function batchNumber(doc: string, prefix: string, tag: string) {
  if (!doc.startsWith(prefix + tag + '-')) return null;
  const n = Number(doc.slice(prefix.length + tag.length + 1));
  return Number.isInteger(n) && n > 0 ? n : null;
}

// ---- Colors and widths ------------------------------------------------------

export const INKS = [
  { key: '1d2b2a', name: 'Ink' },
  { key: 'd33f2f', name: 'Red' },
  { key: 'e07b1a', name: 'Orange' },
  { key: 'e2b100', name: 'Yellow' },
  { key: '1f8a4c', name: 'Green' },
  { key: '2364d2', name: 'Blue' },
  { key: '7a4cc2', name: 'Purple' },
  { key: 'ffffff', name: 'White' },
] as const;
/** Pen widths in screen pixels at the zoom the stroke is drawn at. */
export const WIDTHS = [2, 4, 8, 16] as const;
export const isInk = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{6}$/.test(v);

export const NOTE_COLORS = {
  yellow: { name: 'Yellow', fill: '#fff3a3', ink: '#3a330a' },
  pink: { name: 'Pink', fill: '#ffd1dc', ink: '#3d1520' },
  green: { name: 'Green', fill: '#cdeecf', ink: '#14321a' },
  blue: { name: 'Blue', fill: '#cfe3ff', ink: '#102846' },
  purple: { name: 'Purple', fill: '#e3d4fb', ink: '#2b1648' },
  orange: { name: 'Orange', fill: '#ffd9b0', ink: '#3e2208' },
} as const;
export type NoteColor = keyof typeof NOTE_COLORS;
export const isNoteColor = (v: unknown): v is NoteColor =>
  typeof v === 'string' && Object.prototype.hasOwnProperty.call(NOTE_COLORS, v);

// ---- Strokes ------------------------------------------------------------------

const TOOL_CODE: Record<Tool, string> = { pen: 'p', rect: 'r', ellipse: 'e', line: 'l', arrow: 'a' };
const CODE_TOOL = Object.fromEntries(Object.entries(TOOL_CODE).map(([k, v]) => [v, k])) as Record<
  string,
  Tool
>;
export const isTool = (v: unknown): v is Tool => typeof v === 'string' && (TOOLS as string[]).includes(v);

/** Stroke width is stored in tenths of a world unit. */
export const MIN_WIDTH = 0.1;
export const MAX_WIDTH = 400;
export const validWidth = (w: unknown): w is number =>
  typeof w === 'number' && Number.isFinite(w) && w >= MIN_WIDTH && w <= MAX_WIDTH;
export const validQ = (q: unknown): q is number =>
  typeof q === 'number' && Number.isInteger(q) && q >= Q_MIN && q <= Q_MAX;

/** What a stroke record carries. `pts` is encodePoints output in steps of 2**q. */
export type StrokeRecord = { tool: Tool; color: string; width: number; q: number; pts: string };
export type Stroke = StrokeRecord & {
  id: string;
  /** Decoded world points. */
  points: Point[];
  bounds: Bounds;
  /** The batch document holding the record. */
  doc: string;
};

/** `1|<tool>|<color>|<width*10>|<q>|<points>`, for example `1|p|1d2b2a|40|0|AAGE…`. */
export function encodeStroke(r: StrokeRecord) {
  if (!isTool(r.tool) || !isInk(r.color) || !validWidth(r.width) || !validQ(r.q))
    throw new TypeError('Invalid stroke');
  return [SCHEMA, TOOL_CODE[r.tool], r.color, Math.round(r.width * 10), r.q, r.pts].join('|');
}

/** Parses a stored record, or null when it is malformed or from a newer schema. */
export function decodeStroke(id: string, doc: string, text: unknown): Stroke | null {
  if (!isId(id) || typeof text !== 'string' || text.length > MAX_STROKE_CHARS + 64) return null;
  const parts = text.split('|');
  if (parts.length !== 6 || parts[0] !== String(SCHEMA)) return null;
  const tool = CODE_TOOL[parts[1]];
  const color = parts[2];
  const width = Number(parts[3]) / 10;
  const q = Number(parts[4]);
  if (!tool || !isInk(color) || !validWidth(width) || !validQ(q)) return null;
  const ints = decodePoints(parts[5]);
  if (!ints || !ints.length || (tool !== 'pen' && ints.length !== 2)) return null;
  const points = dequantize(ints, q);
  const bounds = boundsOf(outline(tool, points), width / 2)!;
  return { id, doc, tool, color, width, q, pts: parts[5], points, bounds };
}

// ---- Notes and boards ---------------------------------------------------------

export type Note = {
  id: string;
  doc: string;
  x: number;
  y: number;
  w: number;
  h: number;
  color: NoteColor;
  text: string;
  made: number;
};
export const NOTE_SIZE = { w: 200, h: 160 };
export const MIN_NOTE = 60;
export const MAX_NOTE = 2000;

export function encodePos(n: Pick<Note, 'x' | 'y' | 'w' | 'h'>) {
  const w = Math.max(MIN_NOTE, Math.min(MAX_NOTE, Math.round(n.w)));
  const h = Math.max(MIN_NOTE, Math.min(MAX_NOTE, Math.round(n.h)));
  return `${Math.round(n.x)},${Math.round(n.y)},${w},${h}`;
}
export function decodePos(v: unknown) {
  if (typeof v !== 'string') return null;
  const parts = v.split(',').map(Number);
  if (parts.length !== 4 || !parts.every(Number.isInteger)) return null;
  const [x, y, w, h] = parts;
  if (Math.abs(x) > 1e9 || Math.abs(y) > 1e9 || w < MIN_NOTE || h < MIN_NOTE || w > MAX_NOTE || h > MAX_NOTE)
    return null;
  return { x, y, w, h };
}
export const noteText = (id: string) => 't.' + id;

export type Board = { id: string; doc: string; title: string; created: number; edited: number; deleted: boolean };

type Json = Record<string, unknown>;
export const obj = (v: unknown): Json => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {});
export const num = (v: unknown, d = 0) => (typeof v === 'number' && Number.isFinite(v) ? v : d);

export function parseBoard(doc: string, json: unknown): Board | null {
  const id = boardOf(doc);
  if (!id) return null;
  const root = obj(json);
  const meta = obj(root.meta);
  if (num(meta.v, SCHEMA) > SCHEMA) return null;
  return {
    id,
    doc,
    title: typeof root.title === 'string' ? root.title : '',
    created: num(meta.created),
    edited: num(meta.edited, num(meta.created)),
    deleted: meta.deleted === true,
  };
}
/** Most recently edited first, ties by ID. */
export const sortBoards = (boards: Board[]) =>
  [...boards].sort((a, b) => b.edited - a.edited || b.created - a.created || (a.id < b.id ? -1 : 1));

/** One batch document's contents. */
export type Batch = { doc: string; strokes: Map<string, Stroke>; erased: Map<string, number> };
export function parseStrokeBatch(doc: string, json: unknown): Batch {
  const root = obj(json);
  const strokes = new Map<string, Stroke>();
  for (const [id, text] of Object.entries(obj(root.s))) {
    const s = decodeStroke(id, doc, text);
    if (s) strokes.set(id, s);
  }
  const erased = new Map<string, number>();
  for (const [id, at] of Object.entries(obj(root.del))) if (isId(id)) erased.set(id, num(at));
  return { doc, strokes, erased };
}

export type NoteBatch = { doc: string; notes: Map<string, Note>; deleted: Set<string>; count: number };
export function parseNoteBatch(doc: string, json: unknown): NoteBatch {
  const root = obj(json);
  const pos = obj(root.pos),
    color = obj(root.color),
    made = obj(root.made),
    del = obj(root.del);
  const notes = new Map<string, Note>();
  const deleted = new Set(Object.keys(del).filter(isId));
  const ids = new Set([...Object.keys(pos), ...Object.keys(made)].filter(isId));
  for (const id of ids) {
    if (deleted.has(id)) continue;
    const p = decodePos(pos[id]);
    if (!p) continue;
    const text = root[noteText(id)];
    notes.set(id, {
      id,
      doc,
      ...p,
      color: isNoteColor(color[id]) ? color[id] : 'yellow',
      text: typeof text === 'string' ? text : '',
      made: num(made[id]),
    });
  }
  return { doc, notes, deleted, count: ids.size };
}

/** Visible strokes across batches: every record minus every tombstone, in drawing order. */
export function composeStrokes(batches: Iterable<Batch>) {
  const all = new Map<string, Stroke>();
  const erased = new Set<string>();
  for (const b of batches) {
    for (const [id, s] of b.strokes) if (!all.has(id) || s.doc < all.get(id)!.doc) all.set(id, s);
    for (const id of b.erased.keys()) erased.add(id);
  }
  const visible = [...all.values()].filter((s) => !erased.has(s.id));
  visible.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return { strokes: visible, erased, known: new Set(all.keys()) };
}
export function composeNotes(iterable: Iterable<NoteBatch>) {
  const batches = [...iterable];
  const notes: Note[] = [];
  const deleted = new Set<string>();
  for (const b of batches) for (const id of b.deleted) deleted.add(id);
  for (const b of batches) for (const n of b.notes.values()) if (!deleted.has(n.id)) notes.push(n);
  return notes.sort((a, b) => a.made - b.made || (a.id < b.id ? -1 : 1));
}
