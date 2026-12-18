import { orderBetween } from '@suite/workspace';

// The page tree, derived from each page's own `parent` and `order` keys.
// Every device runs the same rules on the same records, so every device draws
// the same tree, including after concurrent moves:
//
// - A parent that is missing or trashed puts the page at the top level.
// - Two devices can make A a child of B and B a child of A while apart. The
//   cycle breaks at the page with the smallest ID, which moves to the top.
// - Siblings sort by (order key, page ID), since two devices can pick the
//   same key offline.

export type TreeInput = { id: string; parent: string; order: string };
export type Placed<T extends TreeInput> = T & { depth: number; resolvedParent: string };

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
export const bySiblingOrder = (a: TreeInput, b: TreeInput) =>
  cmp(a.order, b.order) || cmp(a.id, b.id);

/** Each page's effective parent ('' for the top level) after the rules above. */
export function resolveParents(pages: TreeInput[]) {
  const ids = new Set(pages.map((p) => p.id));
  const parent = new Map<string, string>();
  for (const p of pages)
    parent.set(p.id, p.parent && ids.has(p.parent) && p.parent !== p.id ? p.parent : '');
  for (;;) {
    let broke = false;
    for (const start of [...parent.keys()].sort()) {
      const seen: string[] = [];
      let at = start;
      while (at && !seen.includes(at)) {
        seen.push(at);
        at = parent.get(at) ?? '';
      }
      if (at) {
        // `at` is on a cycle. Break it at the cycle's smallest ID.
        const cycle = seen.slice(seen.indexOf(at));
        parent.set(cycle.sort()[0], '');
        broke = true;
      }
    }
    if (!broke) return parent;
  }
}

/** Pages in reading order (depth first, siblings by order), each with its depth. */
export function arrange<T extends TreeInput>(pages: T[]): Placed<T>[] {
  const parent = resolveParents(pages);
  const children = new Map<string, T[]>();
  for (const p of pages) {
    const key = parent.get(p.id) ?? '';
    if (!children.has(key)) children.set(key, []);
    children.get(key)!.push(p);
  }
  for (const list of children.values()) list.sort(bySiblingOrder);
  const out: Placed<T>[] = [];
  const visit = (key: string, depth: number) => {
    for (const p of children.get(key) ?? []) {
      out.push({ ...p, depth, resolvedParent: parent.get(p.id) ?? '' });
      visit(p.id, depth + 1);
    }
  };
  visit('', 0);
  return out;
}

/** True when `id` is `ancestor` or sits somewhere below it. */
export function isWithin(pages: TreeInput[], id: string, ancestor: string) {
  const parent = resolveParents(pages);
  for (let at = id; at; at = parent.get(at) ?? '') if (at === ancestor) return true;
  return false;
}

const validKey = (k: string) => /^[0-9A-Za-z]+$/.test(k) && !k.endsWith('0');
/**
 * An order key between two neighbours, or null when they share a key or one
 * is malformed (a concurrent insert). Callers then renumber the siblings.
 */
export function keyBetween(before: string | null, after: string | null) {
  if ((before !== null && !validKey(before)) || (after !== null && !validKey(after))) return null;
  if (before !== null && after !== null && before >= after) return null;
  return orderBetween(before, after);
}
/** Fresh, evenly spread keys for `n` siblings. */
export function freshKeys(n: number) {
  const keys: string[] = [];
  for (let i = 0; i < n; i++) keys.push(orderBetween(keys[i - 1] ?? null, null));
  return keys;
}

export type Placement = { parent: string; order: string } | { parent: string; renumber: string[] };

/**
 * Where a page goes when it lands at `index` among `parent`'s children
 * (excluding the page itself). Returns a single key, or a full renumbering of
 * the siblings in their new order when no key fits between the neighbours.
 */
export function placeAt<T extends TreeInput>(
  pages: T[],
  id: string,
  parent: string,
  index: number,
): Placement {
  const resolved = resolveParents(pages);
  const siblings = pages
    .filter((p) => p.id !== id && (resolved.get(p.id) ?? '') === parent)
    .sort(bySiblingOrder);
  const at = Math.max(0, Math.min(index, siblings.length));
  const before = siblings[at - 1]?.order ?? null;
  const after = siblings[at]?.order ?? null;
  const key = keyBetween(before, after);
  if (key !== null) return { parent, order: key };
  const ids = siblings.map((p) => p.id);
  ids.splice(at, 0, id);
  return { parent, renumber: ids };
}

export type Move = 'up' | 'down' | 'indent' | 'outdent';

/** The placement for a toolbar move, or null when the move does nothing. */
export function planMove<T extends TreeInput>(
  pages: T[],
  id: string,
  move: Move,
): Placement | null {
  const resolved = resolveParents(pages);
  const parent = resolved.get(id);
  if (parent === undefined) return null;
  const siblings = pages.filter((p) => (resolved.get(p.id) ?? '') === parent).sort(bySiblingOrder);
  const i = siblings.findIndex((p) => p.id === id);
  switch (move) {
    case 'up':
      return i > 0 ? placeAt(pages, id, parent, i - 1) : null;
    case 'down':
      return i < siblings.length - 1 ? placeAt(pages, id, parent, i + 1) : null;
    case 'indent': {
      // Becomes the last child of the sibling above it.
      const above = siblings[i - 1];
      if (!above) return null;
      const count = pages.filter((p) => (resolved.get(p.id) ?? '') === above.id).length;
      return placeAt(pages, id, above.id, count);
    }
    case 'outdent': {
      // Becomes the sibling just after its parent.
      if (!parent) return null;
      const grand = resolved.get(parent) ?? '';
      const aunts = pages.filter((p) => (resolved.get(p.id) ?? '') === grand).sort(bySiblingOrder);
      return placeAt(pages, id, grand, aunts.findIndex((p) => p.id === parent) + 1);
    }
  }
}
