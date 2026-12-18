import type { Documents } from '@suite/workspace';
import type { HashUses } from '../../drive/shared/retention';
import { listAllSlides } from './deck';

// Read-only answers other apps may ask Slides. Nothing here writes or creates
// a Slides document, and nothing reads a document it has not listed.

/**
 * Whether Slides wants each hash kept on this device, for the cache rule in
 * Drive's `retention.ts`. Slides has no "Keep on this device": every image
 * on any slide, deleted slides (restorable) and trashed decks included, is
 * fetched automatically and wanted here, so `keepHere` equals `referenced`.
 * An image removed from a slide (a tombstone) no longer counts. `holders`:
 * the devices the slide records list.
 */
export async function slideCacheUse(
  data: Documents,
  space: string,
  _address: string,
  hashes: readonly string[],
): Promise<HashUses> {
  const out: HashUses = new Map(
    hashes.map((h) => [h, { referenced: false, keepHere: false, holders: [] as string[] }]),
  );
  for (const s of await listAllSlides(data, space))
    for (const img of s.images) {
      const use = out.get(img.ref.hash);
      if (!use) continue;
      use.referenced = use.keepHere = true;
      for (const h of s.holders[img.ref.hash] ?? []) if (!use.holders.includes(h)) use.holders.push(h);
    }
  for (const use of out.values()) use.holders.sort();
  return out;
}
