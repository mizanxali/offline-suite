import { ROOT, sortEntries, type Entry } from './schema';

// The folder tree as every device derives it from parent IDs alone.
//
// Two devices moving folders offline can make a loop (A into B on the Mac,
// B into A on the phone). Neither move is lost: every device breaks the loop
// at the same place, the entry with the smallest ID, which then shows at the
// top level until someone moves it. An entry whose parent is missing (not
// arrived yet, deleted forever, or not a folder) also shows at the top level.

export type Tree = {
  entries: Map<string, Entry>;
  /** The parent each entry is shown in, after repairing loops and orphans. */
  parent: Map<string, string>;
  /** Entries shown in a folder, untrashed, folders first. */
  children(folder: string): Entry[];
  /** Folders from the top level down to `id`, excluding the top level itself. */
  path(id: string): Entry[];
  /** Whether the entry or one of its folders is in the trash. */
  inTrash(id: string): boolean;
  /** Entries trashed themselves (not via a folder), for the Trash view. */
  trash(): Entry[];
  /** `id` and everything inside it. */
  descendants(id: string): Set<string>;
  /** Whether the entry's shown parent differs from the stored one. */
  repaired(id: string): boolean;
};

export function buildTree(list: Iterable<Entry>): Tree {
  const entries = new Map<string, Entry>();
  for (const e of list) entries.set(e.id, e);
  const parent = new Map<string, string>();
  for (const e of entries.values()) {
    const p = entries.get(e.parent);
    parent.set(e.id, p && p.kind === 'folder' && p.id !== e.id ? p.id : ROOT);
  }
  // Break loops deterministically: walk up from each entry; a revisit means a
  // loop, which is cut at its smallest ID.
  const done = new Set<string>();
  for (const start of [...entries.keys()].sort()) {
    const seen: string[] = [];
    const onPath = new Set<string>();
    let id = start;
    while (id !== ROOT && !done.has(id)) {
      if (onPath.has(id)) {
        const loop = seen.slice(seen.indexOf(id));
        parent.set(
          loop.reduce((a, b) => (b < a ? b : a)),
          ROOT,
        );
        break;
      }
      onPath.add(id);
      seen.push(id);
      id = parent.get(id) ?? ROOT;
    }
    seen.forEach((s) => done.add(s));
  }
  const kids = new Map<string, Entry[]>();
  for (const e of entries.values()) {
    const p = parent.get(e.id)!;
    if (!kids.has(p)) kids.set(p, []);
    kids.get(p)!.push(e);
  }
  const trashCache = new Map<string, boolean>();
  const inTrash = (id: string): boolean => {
    if (trashCache.has(id)) return trashCache.get(id)!;
    const e = entries.get(id);
    const value = !!e && (e.trashed || inTrash(parent.get(id) ?? ROOT));
    trashCache.set(id, value);
    return value;
  };
  return {
    entries,
    parent,
    children: (folder) => sortEntries((kids.get(folder) ?? []).filter((e) => !e.trashed)),
    path(id) {
      const out: Entry[] = [];
      for (let at = id; at !== ROOT && entries.has(at); at = parent.get(at) ?? ROOT)
        out.unshift(entries.get(at)!);
      return out;
    },
    inTrash,
    trash: () =>
      sortEntries(
        [...entries.values()].filter((e) => e.trashed && !inTrash(parent.get(e.id) ?? ROOT)),
      ),
    descendants(id) {
      const out = new Set<string>([id]);
      const queue = [id];
      while (queue.length)
        for (const child of kids.get(queue.pop()!) ?? [])
          if (!out.has(child.id)) {
            out.add(child.id);
            queue.push(child.id);
          }
      return out;
    },
    repaired: (id) => (entries.get(id)?.parent ?? ROOT) !== (parent.get(id) ?? ROOT),
  };
}

/** Folders an entry may move into: not itself, not inside itself, not trashed. */
export function moveTargets(tree: Tree, id: string) {
  const blocked = tree.descendants(id);
  return sortEntries(
    [...tree.entries.values()].filter(
      (e) => e.kind === 'folder' && !blocked.has(e.id) && !tree.inTrash(e.id),
    ),
  ).map((folder) => ({
    folder,
    label: tree
      .path(folder.id)
      .map((f) => f.name)
      .join(' / '),
  }));
}

export function canMove(tree: Tree, id: string, target: string) {
  if (target === ROOT) return tree.entries.has(id);
  const folder = tree.entries.get(target);
  return (
    !!folder &&
    folder.kind === 'folder' &&
    !tree.inTrash(target) &&
    tree.entries.has(id) &&
    !tree.descendants(id).has(target)
  );
}
