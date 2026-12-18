import { hasDoc, listDocsByPrefix, type Documents, type Workspace } from '@suite/workspace';
import type { Asset, Integration } from '@suite/contracts';
import { formatSize, guessMime } from './bytes';
import {
  C,
  MAX_FILE,
  PREFIX,
  ROOT,
  SCHEMA,
  cleanName,
  entryDoc,
  holdersOf,
  newId,
  parseEntry,
  type Entry,
  type Revision,
} from './schema';
import { canMove, type Tree } from './tree';

// Portable Drive operations over the shared document API and file cache.
// Every action flushes before returning: there is no typing to throttle.

const int = (value: number) => ({ kind: 'int', value: Math.round(value) }) as const;
const bool = (value: boolean) => ({ kind: 'bool', value }) as const;
const text = (value: string) => ({ kind: 'text', value }) as const;
const now = () => Date.now();

/** A problem the person can act on, with a message fit to show as is. */
export class DriveError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DriveError';
  }
}

export function tooLarge(name: string, size: number) {
  return new DriveError(
    `“${cleanName(name)}” is ${formatSize(size)}. Drive keeps files up to 8 MB (8 MiB) so a ` +
      'transfer fits in memory on the phone. Split or compress it and try again.',
  );
}
export function checkSize(name: string, size: number) {
  if (size > MAX_FILE) throw tooLarge(name, size);
  if (size < 1) throw new DriveError(`“${cleanName(name)}” is empty. Choose a file with content.`);
}

// Reading a name this device does not hold would create an empty local copy,
// so check first.
export async function readEntry(data: Documents, space: string, doc: string) {
  if (!(await hasDoc(data, space, doc))) return null;
  return parseEntry(doc, await data.docJson(space, doc));
}

// A name another device removed refuses reads, so skip entries that fail.
export async function listEntries(data: Documents, space: string) {
  const docs = await listDocsByPrefix(data, space, PREFIX);
  const entries = await Promise.all(docs.map((d) => readEntry(data, space, d).catch(() => null)));
  return entries.filter((e): e is Entry => e !== null);
}

async function touch(data: Documents, space: string, doc: string) {
  await data.mapSet(space, doc, C.meta, 'edited', int(now()));
  await data.flush(space, doc);
}

async function begin(
  data: Documents,
  space: string,
  kind: 'folder' | 'file',
  name: string,
  parent: string,
  by: string,
  id: string,
) {
  const doc = entryDoc(id);
  const t = now();
  await data.createDoc(space, doc);
  await data.mapSet(space, doc, C.meta, 'v', int(SCHEMA));
  await data.mapSet(space, doc, C.meta, 'kind', text(kind));
  await data.mapSet(
    space,
    doc,
    C.meta,
    'name',
    text(cleanName(name, kind === 'folder' ? 'Untitled folder' : 'Untitled')),
  );
  await data.mapSet(space, doc, C.meta, 'parent', text(parent));
  await data.mapSet(space, doc, C.meta, 'created', int(t));
  await data.mapSet(space, doc, C.meta, 'edited', int(t));
  await data.mapSet(space, doc, C.meta, 'by', text(by));
  return doc;
}

export async function createFolder(
  w: Workspace,
  space: string,
  name: string,
  parent = ROOT,
  id = newId(),
) {
  const doc = await begin(w.data, space, 'folder', name, parent, w.snapshot().address, id);
  await w.data.flush(space, doc);
  return doc;
}

type Ref = { hash: string; size: number; name: string; mime: string };
async function writeRevision(
  data: Documents,
  space: string,
  doc: string,
  ref: Ref,
  by: string,
  base: string,
  id = newId(),
) {
  await data.mapSet(space, doc, C.file, id, {
    kind: 'attachment',
    hash: ref.hash,
    size: ref.size,
    name: ref.name,
    mime: ref.mime,
  });
  await data.mapSet(space, doc, C.at, id, int(now()));
  await data.mapSet(space, doc, C.by, id, text(by));
  await data.mapSet(space, doc, C.base, id, text(base));
  await data.mapSet(space, doc, C.meta, 'head', text(id));
  return id;
}

async function markHolder(
  data: Documents,
  space: string,
  doc: string,
  hash: string,
  address: string,
) {
  await data.mapSet(space, doc, C.holders, `${hash}@${address}`, int(now()));
}

export type Upload = { bytes: Uint8Array; name: string; mime?: string };

/** Stores the bytes by hash, then records a reference. Rejects files over 8 MiB with a clear message. */
async function store(w: Workspace, file: Upload): Promise<Ref> {
  checkSize(file.name, file.bytes.length);
  const { hash, size } = await w.files.put(file.bytes);
  const name = cleanName(file.name);
  return { hash, size, name, mime: file.mime || guessMime(name) };
}

/** Imports a new file into `parent`. Returns the entry's document name. */
export async function importFile(
  w: Workspace,
  space: string,
  file: Upload,
  parent = ROOT,
  id = newId(),
) {
  const ref = await store(w, file);
  const me = w.snapshot().address;
  const doc = await begin(w.data, space, 'file', ref.name, parent, me, id);
  await writeRevision(w.data, space, doc, ref, me, '');
  await markHolder(w.data, space, doc, ref.hash, me);
  await w.data.flush(space, doc);
  return doc;
}

/**
 * Adds a new revision on top of the current one. The old revision and its
 * bytes stay in the history. Two devices doing this offline leave two tips.
 */
export async function addRevision(w: Workspace, space: string, entry: Entry, file: Upload) {
  const ref = await store(w, file);
  const me = w.snapshot().address;
  const id = await writeRevision(w.data, space, entry.doc, ref, me, entry.current?.id ?? '');
  await markHolder(w.data, space, entry.doc, ref.hash, me);
  await touch(w.data, space, entry.doc);
  return id;
}

/** Makes an older revision current again by adding it as a new revision. No bytes move. */
export async function restoreRevision(w: Workspace, space: string, entry: Entry, rev: Revision) {
  const me = w.snapshot().address;
  const id = await writeRevision(w.data, space, entry.doc, rev, me, entry.current?.id ?? '');
  await touch(w.data, space, entry.doc);
  return id;
}

/**
 * Resolves a conflict by keeping `keep` as the current version. The other
 * tips are set aside, never deleted, and remain in the history.
 */
export async function resolveConflict(
  data: Documents,
  space: string,
  entry: Entry,
  keep: Revision,
) {
  for (const rev of entry.conflicts)
    if (rev.id !== keep.id) await data.mapSet(space, entry.doc, C.aside, rev.id, bool(true));
  await data.mapSet(space, entry.doc, C.meta, 'head', text(keep.id));
  await touch(data, space, entry.doc);
}

/**
 * Keeps both sides of a conflict: copies `rev` into a new file next to the
 * original, then sets it aside in the original. Returns the copy's document.
 */
export async function saveAsCopy(
  w: Workspace,
  space: string,
  entry: Entry,
  rev: Revision,
  label: string,
  id = newId(),
) {
  const me = w.snapshot().address;
  const dot = entry.name.lastIndexOf('.');
  const name =
    dot > 0
      ? `${entry.name.slice(0, dot)} (${label})${entry.name.slice(dot)}`
      : `${entry.name} (${label})`;
  const doc = await begin(w.data, space, 'file', name, entry.parent, me, id);
  await writeRevision(w.data, space, doc, rev, me, '');
  for (const holder of holdersOf(entry, rev))
    await markHolder(w.data, space, doc, rev.hash, holder);
  await w.data.flush(space, doc);
  await w.data.mapSet(space, entry.doc, C.aside, rev.id, bool(true));
  const rest = entry.conflicts.filter((r) => r.id !== rev.id);
  if (rest.length) await w.data.mapSet(space, entry.doc, C.meta, 'head', text(rest[0].id));
  await touch(w.data, space, entry.doc);
  return doc;
}

export async function rename(data: Documents, space: string, doc: string, name: string) {
  await data.mapSet(space, doc, C.meta, 'name', text(cleanName(name)));
  await touch(data, space, doc);
}

/** Moves an entry into `target`. Refuses a move into itself or its own folders. */
export async function move(data: Documents, space: string, tree: Tree, id: string, target: string) {
  if (!canMove(tree, id, target)) throw new DriveError('A folder cannot move into itself.');
  const doc = tree.entries.get(id)!.doc;
  await data.mapSet(space, doc, C.meta, 'parent', text(target));
  await touch(data, space, doc);
}

// Trash is a field rather than a removal so a concurrent edit cannot revive a
// half-deleted entry and the person can restore it. Trashing a folder hides
// everything inside it without writing to each child.
export async function setTrashed(data: Documents, space: string, doc: string, trashed: boolean) {
  await data.mapSet(space, doc, C.meta, 'trashed', bool(trashed));
  await touch(data, space, doc);
}

/**
 * Removes entries from every replica. An entry edited concurrently on another
 * device comes back, which the screens report. This removes records only:
 * `useDrive` then frees the cached bytes with `releaseBytes` (retention.ts),
 * which keeps them while Photos, Slides, Mail or Sites still use them.
 */
export async function deleteForever(data: Documents, space: string, docs: string[]) {
  for (const doc of docs) await data.removeDoc(space, doc);
}

/** "Keep on this device": this device downloads every new revision and keeps it. */
export async function setKeep(
  data: Documents,
  space: string,
  doc: string,
  address: string,
  keep: boolean,
) {
  if (keep) await data.mapSet(space, doc, C.keep, address, bool(true));
  else await data.mapDelete(space, doc, C.keep, address);
  await data.flush(space, doc);
}

/**
 * Records that `address` now holds `hash` on every entry that references it,
 * so other devices know whom to ask. Writes nothing for entries already
 * listing it.
 */
export async function recordHolder(
  data: Documents,
  space: string,
  entries: Iterable<Entry>,
  hash: string,
  address: string,
) {
  const changed: string[] = [];
  for (const e of entries) {
    if (!e.revisions.some((r) => r.hash === hash)) continue;
    if (e.holders[hash]?.includes(address)) continue;
    await markHolder(data, space, e.doc, hash, address);
    await data.flush(space, e.doc);
    changed.push(e.doc);
  }
  return changed;
}

/**
 * Withdraws `address`'s holder claim for `hash` from every entry that lists
 * it, for example after its bytes were evicted. Used by `retention.ts`.
 */
export async function withdrawHolder(data: Documents, space: string, address: string, hash: string) {
  for (const e of await listEntries(data, space)) await dropHolder(data, space, e, hash, address);
}

/** Withdraws a holder claim this device can no longer back, such as a cleared cache. */
export async function dropHolder(
  data: Documents,
  space: string,
  entry: Entry,
  hash: string,
  address: string,
) {
  if (!entry.holders[hash]?.includes(address)) return;
  await data.mapDelete(space, entry.doc, C.holders, `${hash}@${address}`);
  await data.flush(space, entry.doc);
}

/**
 * The `asset.selected` contract event for handing a file to another app.
 * `holder` is this device when it has the bytes, otherwise a device that
 * reported holding them.
 */
export function assetSelected(
  entry: Entry,
  rev: Revision,
  me: string,
  local: boolean,
): Extract<Integration, { type: 'asset.selected' }> {
  const holders = holdersOf(entry, rev);
  const holder = local || !holders.length ? me : (holders.find((h) => h !== me) ?? holders[0]);
  const asset: Asset = { hash: rev.hash, size: rev.size, mime: rev.mime, name: entry.name, holder };
  return { v: 1, type: 'asset.selected', asset };
}
