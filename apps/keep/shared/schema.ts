import { documentId } from '@suite/contracts';

// Document layout for one Keep note, `keep.note.<id>`, schema version 1.
//
// Every independently editable field has its own key or collection so the
// SDK's per-key last-writer-wins maps and character-level text merge keep
// concurrent edits from different devices.
//
//   map  meta          v (int), color (text), pinned / archived / trashed (bool),
//                      created / edited (int, ms since epoch)
//   text title         collaborative title
//   text body          collaborative body
//   map  labels        <label> -> true; removal deletes the key
//   map  item_text     <itemId> -> text      checklist item wording
//   map  item_done     <itemId> -> bool      completion, keyed by stable item ID
//   map  item_order    <itemId> -> text      sort key from orderBetween, separate
//                                            from completion; ties break by item ID
//   map  item_removed  <itemId> -> true      tombstone, so a concurrent edit
//                                            cannot half-revive a removed item
//
// A collection name belongs to exactly one type for the life of a document.
export const SCHEMA = 1;
export const PREFIX = 'keep.note.';
export const C = {
  meta: 'meta',
  title: 'title',
  body: 'body',
  labels: 'labels',
  text: 'item_text',
  done: 'item_done',
  order: 'item_order',
  removed: 'item_removed',
} as const;

export const colors = {
  default: { name: 'Default', web: '#ffffff', ink: '#161e2e' },
  coral: { name: 'Coral', web: '#faafa8', ink: '#3b1512' },
  peach: { name: 'Peach', web: '#f39f76', ink: '#3b1d0c' },
  sand: { name: 'Sand', web: '#fff8b8', ink: '#33300c' },
  mint: { name: 'Mint', web: '#e2f6d3', ink: '#1b3411' },
  sage: { name: 'Sage', web: '#b4ddd3', ink: '#123129' },
  fog: { name: 'Fog', web: '#d4e4ed', ink: '#152a36' },
  storm: { name: 'Storm', web: '#aeccdc', ink: '#102838' },
  dusk: { name: 'Dusk', web: '#d3bfdb', ink: '#2c1836' },
  blossom: { name: 'Blossom', web: '#f6e2dd', ink: '#3a1c15' },
  clay: { name: 'Clay', web: '#e9e3d4', ink: '#302a19' },
  chalk: { name: 'Chalk', web: '#efeff1', ink: '#25272c' },
} as const;
export type Color = keyof typeof colors;
export const isColor = (v: unknown): v is Color => typeof v === 'string' && v in colors;

// `order` is '' when the item has no valid sort key yet; it sorts last.
export type Item = { id: string; text: string; done: boolean; order: string };
export type Note = {
  id: string;
  doc: string;
  version: number;
  title: string;
  body: string;
  color: Color;
  pinned: boolean;
  archived: boolean;
  trashed: boolean;
  created: number;
  edited: number;
  labels: string[];
  // Visible items sorted by position only. Completion never changes order.
  items: Item[];
};

export const noteDoc = (id: string) => documentId('keep', 'note', id);
export const noteId = (doc: string) => (doc.startsWith(PREFIX) ? doc.slice(PREFIX.length) : null);

// IDs only need to be unique per note and stable. Hermes lacks
// crypto.randomUUID, so use time plus randomness.
export function newId() {
  const rand = Array.from({ length: 8 }, () => Math.floor(Math.random() * 36).toString(36));
  return Date.now().toString(36) + '-' + rand.join('');
}

export const MAX_LABEL = 40;
export function cleanLabel(label: string) {
  return label.trim().replace(/\s+/g, ' ').slice(0, MAX_LABEL);
}

type Json = Record<string, unknown>;
const obj = (v: unknown): Json =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {};
const num = (v: unknown, d = 0) => (typeof v === 'number' && Number.isFinite(v) ? v : d);

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
export const byOrder = (a: Item, b: Item) =>
  (a.order ? (b.order ? cmp(a.order, b.order) : -1) : b.order ? 1 : 0) || cmp(a.id, b.id);
// The keys orderBetween accepts.
export const validKey = (v: unknown): v is string =>
  typeof v === 'string' && /^[0-9A-Za-z]+$/.test(v) && !v.endsWith('0');

// Reads `docJson` output. Unknown or missing fields fall back to defaults so
// a partially replicated or newer note still renders.
export function parseNote(doc: string, json: unknown): Note | null {
  const id = noteId(doc);
  if (!id) return null;
  const root = obj(json);
  const meta = obj(root[C.meta]);
  const text = obj(root[C.text]);
  const done = obj(root[C.done]);
  const order = obj(root[C.order]);
  const removed = obj(root[C.removed]);
  const items: Item[] = [];
  for (const [itemId, value] of Object.entries(text)) {
    if (typeof value !== 'string' || removed[itemId] === true) continue;
    // An item without a valid position sorts after positioned items, by ID.
    const key = order[itemId];
    items.push({ id: itemId, text: value, done: done[itemId] === true, order: validKey(key) ? key : '' });
  }
  items.sort(byOrder);
  const labels = Object.entries(obj(root[C.labels]))
    .filter(([, v]) => v === true)
    .map(([k]) => k)
    .sort((a, b) => a.localeCompare(b));
  return {
    id,
    doc,
    version: num(meta.v, SCHEMA),
    title: typeof root[C.title] === 'string' ? (root[C.title] as string) : '',
    body: typeof root[C.body] === 'string' ? (root[C.body] as string) : '',
    color: isColor(meta.color) ? meta.color : 'default',
    pinned: meta.pinned === true,
    archived: meta.archived === true,
    trashed: meta.trashed === true,
    created: num(meta.created),
    edited: num(meta.edited),
    labels,
    items,
  };
}

export const isEmpty = (n: Pick<Note, 'title' | 'body' | 'items'>) =>
  !n.title.trim() && !n.body.trim() && !n.items.length;

// Display order of the note grid: pinned first, then newest first.
export function sortNotes(notes: Note[]) {
  return [...notes].sort(
    (a, b) =>
      Number(b.pinned) - Number(a.pinned) ||
      b.created - a.created ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
}

export type View = { kind: 'notes' } | { kind: 'archive' } | { kind: 'trash' } | { kind: 'label'; label: string };
export function filterNotes(notes: Note[], view: View, query = '') {
  const q = query.trim().toLowerCase();
  return sortNotes(notes).filter((n) => {
    if (view.kind === 'trash') {
      if (!n.trashed) return false;
    } else if (n.trashed) return false;
    else if (view.kind === 'archive' && !n.archived) return false;
    else if (view.kind === 'notes' && n.archived) return false;
    else if (view.kind === 'label' && !n.labels.includes(view.label)) return false;
    if (!q) return true;
    return [n.title, n.body, ...n.items.map((i) => i.text), ...n.labels].some((t) =>
      t.toLowerCase().includes(q),
    );
  });
}

export function allLabels(notes: Note[]) {
  return [...new Set(notes.filter((n) => !n.trashed).flatMap((n) => n.labels))].sort((a, b) =>
    a.localeCompare(b),
  );
}

// Content revision for the Keep -> AI handoff. It changes whenever the
// note's text changes, so a result can name the revision it summarised.
export function revision(n: Pick<Note, 'title' | 'body' | 'items'>) {
  const s = JSON.stringify([n.title, n.body, n.items.map((i) => [i.id, i.text, i.done])]);
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return 'fnv1a-' + h.toString(16).padStart(8, '0');
}
