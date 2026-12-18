import type { Asset } from '@suite/contracts';
import type { Documents } from '@suite/workspace';
import { chooseHolder, matchesAccept, type Reach } from '@suite/workspace/pick';
import { guessMime } from './bytes';
import { listEntries, readEntry } from './drive';
import type { HashUses } from './retention';
import { entryDoc, holdersOf, type Entry } from './schema';
import { buildTree } from './tree';

// The Drive producer interface for Mail, Slides, Sites, Docs and the shell's
// file picker.
//
// Consumers import this file (and through it `drive.ts`, `schema.ts`,
// `tree.ts` and `bytes.ts`). Between them they import only `@suite/workspace`
// and `@suite/contracts`. Everything here reads: nothing writes a Drive
// document, and nothing reads a document it has not listed, because reading a
// missing name creates an empty local copy.
//
// A consumer stores the `Asset` reference (hash, size, MIME type, name,
// holder) in its own document and fetches bytes through `workspace.files`.
// The entry ID is for showing where a file came from, not for re-reading it:
// a later revision is a different file.

export type DriveAsset = {
  app: 'drive';
  /** Stable entry ID. The document is `drive.entry.<id>`. */
  id: string;
  doc: string;
  /**
   * The current revision as the contract's `Asset`. `holder` assumes the
   * bytes are here only when this device recorded holding them. Call
   * `driveAssetFor` once the cache has been checked.
   */
  asset: Asset;
  /** Devices that reported holding the current revision's bytes, sorted. */
  holders: string[];
  /** Whether this device's address is among `holders`. A record, not proof: check the cache. */
  claimedHere: boolean;
  /** Folder names from the top level, such as `Trips / 2026`. Empty at the top level. */
  folder: string;
  edited: number;
  /** Two or more versions nobody has chosen between yet. `asset` is the one Drive shows. */
  conflict: boolean;
};

function toDriveAsset(entry: Entry, folder: string, net: Reach): DriveAsset | null {
  const rev = entry.current;
  if (entry.kind !== 'file' || !rev) return null;
  const holders = holdersOf(entry, rev);
  const claimedHere = holders.includes(net.address);
  const mime = rev.mime || guessMime(entry.name);
  return {
    app: 'drive',
    id: entry.id,
    doc: entry.doc,
    asset: {
      hash: rev.hash,
      size: rev.size,
      mime,
      name: entry.name,
      holder: chooseHolder(holders, net, claimedHere),
    },
    holders,
    claimedHere,
    folder,
    edited: Math.max(entry.edited, rev.at),
    conflict: entry.conflicts.length > 1,
  };
}

/**
 * Files this device holds records for, excluding trashed files and files in
 * a trashed folder. Sorted by most recently edited, then name. `accept`
 * filters by MIME type (`image/*`, `application/pdf`, …).
 */
export async function listDriveAssets(
  data: Documents,
  space: string,
  net: Reach,
  options: { accept?: readonly string[] } = {},
) {
  const tree = buildTree(await listEntries(data, space));
  const out: DriveAsset[] = [];
  for (const entry of tree.entries.values()) {
    if (entry.kind !== 'file' || tree.inTrash(entry.id)) continue;
    const folder = tree
      .path(tree.parent.get(entry.id) ?? '')
      .map((f) => f.name)
      .join(' / ');
    const item = toDriveAsset(entry, folder, net);
    if (item && matchesAccept(item.asset.mime, options.accept)) out.push(item);
  }
  return out.sort(
    (a, b) =>
      b.edited - a.edited ||
      a.asset.name.localeCompare(b.asset.name, undefined, { numeric: true, sensitivity: 'base' }) ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
}

/** One file by entry ID, or null when this device does not hold it, it is a folder, trashed or unreadable. */
export async function readDriveAsset(data: Documents, space: string, id: string, net: Reach) {
  try {
    const entry = await readEntry(data, space, entryDoc(id));
    if (!entry || entry.trashed) return null;
    return toDriveAsset(entry, '', net);
  } catch {
    return null;
  }
}

/** The `Asset` to hand over once this device's cache was checked: itself as holder when the bytes are here. */
export function driveAssetFor(item: DriveAsset, net: Reach, local: boolean): Asset {
  return { ...item.asset, holder: chooseHolder(item.holders, net, local) };
}

/**
 * Whether Drive wants each hash kept on this device, for the cache rule in
 * `retention.ts`. Read-only. `referenced`: any revision of any entry,
 * trashed or not, points at it. `keepHere`: an entry this device keeps
 * ("Keep on this device") has it as its current or a conflicting version.
 * `holders`: the devices Drive's records explicitly list (the uploader is not
 * assumed).
 */
export async function driveCacheUse(
  data: Documents,
  space: string,
  address: string,
  hashes: readonly string[],
): Promise<HashUses> {
  const entries = await listEntries(data, space);
  const out: HashUses = new Map(
    hashes.map((h) => [h, { referenced: false, keepHere: false, holders: [] as string[] }]),
  );
  for (const e of entries) {
    const tips = e.current ? [e.current, ...e.conflicts] : [];
    const kept = e.keep.includes(address);
    for (const rev of e.revisions) {
      const use = out.get(rev.hash);
      if (!use) continue;
      use.referenced = true;
      if (kept && tips.some((t) => t.id === rev.id)) use.keepHere = true;
      for (const h of e.holders[rev.hash] ?? []) if (!use.holders.includes(h)) use.holders.push(h);
    }
  }
  for (const use of out.values()) use.holders.sort();
  return out;
}
