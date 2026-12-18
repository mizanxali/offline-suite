import { documentId } from '@suite/contracts';

// Document layout for one Drive entry, `drive.entry.<id>`, schema version 1.
// Folders and files are both entries. There is no index or folder listing
// document: a folder's children are the entries whose `parent` names it, so
// concurrent creates, renames and moves never touch the same key.
//
//   map meta      v (int), kind ('folder' | 'file'), name (text),
//                 parent (text entry ID, '' for the top level),
//                 trashed (bool), created / edited (int ms), by (text address),
//                 head (text revision ID, files only)
//   map rev_file  <revId> -> attachment { hash, size, name, mime }
//   map rev_at    <revId> -> int ms
//   map rev_by    <revId> -> text device address that added it
//   map rev_base  <revId> -> text revision it replaced ('' for the first)
//   map rev_set_aside <revId> -> true when a person resolved a conflict
//                 against it. It stays in the history.
//   map holders   <hash>@<address> -> int ms, a device that held the bytes
//   map keep      <address> -> bool, "Keep on this device" for that device
//
// Name, parent and trash are separate keys, so a rename on one device and a
// move on another both survive. Revisions are never edited, only added, so
// two devices replacing a file offline leave two tips, which the screens
// show as a conflict with both versions openable. Bytes live in
// `workspace.files`, addressed by SHA-256, shared with Photos.
//
// A collection name belongs to exactly one type for the life of a document.
export const SCHEMA = 1;
export const PREFIX = 'drive.entry.';
export const ROOT = '';
/** The shared file adapter's per-file limit. */
export const MAX_FILE = 8 * 1024 * 1024;
/** Above this, a fetch needs a direct 1:1 session instead of the personal space. */
export const GROUP_LIMIT = 1024 * 1024;
export const MAX_NAME = 200;
export const C = {
  meta: 'meta',
  file: 'rev_file',
  at: 'rev_at',
  by: 'rev_by',
  base: 'rev_base',
  aside: 'rev_set_aside',
  holders: 'holders',
  keep: 'keep',
} as const;

export type EntryKind = 'folder' | 'file';
export type Revision = {
  id: string;
  hash: string;
  size: number;
  mime: string;
  /** The file name when this revision was added. Display text only. */
  name: string;
  at: number;
  by: string;
  base: string;
  setAside: boolean;
};
export type Entry = {
  id: string;
  doc: string;
  version: number;
  kind: EntryKind;
  name: string;
  parent: string;
  trashed: boolean;
  created: number;
  edited: number;
  by: string;
  /** All revisions, oldest first. */
  revisions: Revision[];
  /** The revision shown and opened by default. */
  current: Revision | null;
  /** Two or more tips nobody has resolved yet, newest first. Empty without a conflict. */
  conflicts: Revision[];
  /** hash -> addresses of devices that reported holding those bytes. */
  holders: Record<string, string[]>;
  /** Devices that asked to keep this file. */
  keep: string[];
};

export const entryDoc = (id: string) => documentId('drive', 'entry', id);
export const entryId = (doc: string) =>
  doc.startsWith(PREFIX) && doc.length > PREFIX.length ? doc.slice(PREFIX.length) : null;

// IDs only need to be unique and stable. Hermes lacks crypto.randomUUID.
export function newId() {
  const rand = Array.from({ length: 10 }, () => Math.floor(Math.random() * 36).toString(36));
  return Date.now().toString(36) + '-' + rand.join('');
}

/**
 * A name safe to show and store: no path separators or control characters,
 * collapsed whitespace and at most 200 characters. Names are display text
 * only. Bytes are addressed by hash.
 */
export function cleanName(name: string, fallback = 'Untitled') {
  const clean = Array.from(
    name
      .replace(/[\u0000-\u001f\u007f/\\]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim(),
  )
    .slice(0, MAX_NAME)
    .join('')
    .trim();
  return clean && clean !== '.' && clean !== '..' ? clean : fallback;
}

type Json = Record<string, unknown>;
const obj = (v: unknown): Json =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {};
const num = (v: unknown, d = 0) => (typeof v === 'number' && Number.isFinite(v) ? v : d);
const str = (v: unknown, d = '') => (typeof v === 'string' ? v : d);
const HASH = /^[0-9a-f]{64}$/;

/** An attachment reference in `docJson` form, or null when it is not one. */
export function parseAttachment(v: unknown) {
  const o = obj(v);
  // The SDK may wrap the reference ({ kind, hash, ... }) or flatten it.
  const ref = typeof o.hash === 'string' ? o : obj(o.value);
  const hash = str(ref.hash);
  const size = num(ref.size, -1);
  if (!HASH.test(hash) || !Number.isSafeInteger(size) || size < 1) return null;
  return { hash, size, name: str(ref.name), mime: str(ref.mime) };
}

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
/** Newest first, ties broken by ID so every device picks the same order. */
export const newestFirst = (a: Revision, b: Revision) => b.at - a.at || cmp(b.id, a.id);

/**
 * Picks the current revision and any unresolved conflict. Tips are revisions
 * no other revision replaced. Tips set aside by a person are not conflicts. If
 * both devices set each other aside, every tip counts again rather than
 * hiding the file. The current revision is `head` when it is an open tip,
 * otherwise the newest open tip.
 */
export function resolveRevisions(revisions: Revision[], head: string) {
  if (!revisions.length) return { current: null, conflicts: [] as Revision[] };
  const replaced = new Set(revisions.map((r) => r.base).filter(Boolean));
  const tips = revisions.filter((r) => !replaced.has(r.id));
  let open = tips.filter((r) => !r.setAside);
  if (!open.length) open = tips.length ? tips : revisions;
  open = [...open].sort(newestFirst);
  const current = open.find((r) => r.id === head) ?? open[0];
  return { current, conflicts: open.length > 1 ? open : [] };
}

// Reads `docJson` output. Unknown or missing fields fall back to defaults so
// a partially replicated or newer entry still renders.
export function parseEntry(doc: string, json: unknown): Entry | null {
  const id = entryId(doc);
  if (!id) return null;
  const root = obj(json);
  const meta = obj(root[C.meta]);
  const files = obj(root[C.file]);
  const at = obj(root[C.at]);
  const by = obj(root[C.by]);
  const base = obj(root[C.base]);
  const aside = obj(root[C.aside]);
  const revisions: Revision[] = [];
  for (const [revId, value] of Object.entries(files)) {
    const ref = parseAttachment(value);
    if (!ref) continue;
    revisions.push({
      id: revId,
      ...ref,
      at: num(at[revId]),
      by: str(by[revId]),
      base: str(base[revId]),
      setAside: aside[revId] === true,
    });
  }
  revisions.sort((a, b) => a.at - b.at || cmp(a.id, b.id));
  // An entry with revisions is a file even if its meta has not arrived yet.
  const kind: EntryKind =
    meta.kind === 'folder'
      ? 'folder'
      : meta.kind === 'file' || revisions.length
        ? 'file'
        : 'folder';
  const { current, conflicts } = resolveRevisions(revisions, str(meta.head));
  const holders: Record<string, string[]> = {};
  for (const key of Object.keys(obj(root[C.holders]))) {
    const at = key.indexOf('@');
    const hash = key.slice(0, at);
    const address = key.slice(at + 1);
    if (at < 0 || !HASH.test(hash) || !address) continue;
    (holders[hash] ??= []).push(address);
  }
  for (const list of Object.values(holders)) list.sort();
  const keep = Object.entries(obj(root[C.keep]))
    .filter(([, v]) => v === true)
    .map(([k]) => k)
    .sort();
  return {
    id,
    doc,
    version: num(meta.v, SCHEMA),
    kind,
    name: cleanName(
      str(meta.name),
      kind === 'folder' ? 'Untitled folder' : current?.name || 'Untitled',
    ),
    parent: str(meta.parent),
    trashed: meta.trashed === true,
    created: num(meta.created),
    edited: num(meta.edited),
    by: str(meta.by),
    revisions,
    current,
    conflicts,
    holders,
    keep,
  };
}

/**
 * Devices that hold a revision's bytes: the reported holders. Only when no
 * device reported holding them is whoever added the revision assumed to,
 * because a device that evicted its copy withdraws its record.
 */
export function holdersOf(entry: Pick<Entry, 'holders'>, rev: Pick<Revision, 'hash' | 'by'>) {
  const list = entry.holders[rev.hash] ?? [];
  if (list.length) return [...list].sort();
  return rev.by ? [rev.by] : [];
}

/** Display order: folders first, then by name, then by ID. */
export function sortEntries(entries: Entry[]) {
  return [...entries].sort(
    (a, b) =>
      Number(b.kind === 'folder') - Number(a.kind === 'folder') ||
      a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }) ||
      cmp(a.id, b.id),
  );
}
