import type { Asset } from '@suite/contracts';
import type { Documents } from '@suite/workspace';
import { chooseHolder, matchesAccept, type Reach } from '@suite/workspace/pick';
import { listAlbums, listPhotos, readPhoto } from './photos';
import type { HashUses } from '../../drive/shared/retention';
import { mimeFromName, photoDoc, sortPhotos, type Photo, type Ref } from './schema';

// The Photos producer interface for Mail, Slides, Sites, Docs and the shell's
// file picker.
//
// Consumers import this file (and through it `photos.ts`, `schema.ts` and
// `availability.ts`). Between them they import only `@suite/workspace` and
// `@suite/contracts`. Everything here reads: nothing writes a Photos
// document, and nothing reads a document it has not listed, because reading a
// missing name creates an empty local copy.
//
// The asset is always the photo's original. A thumbnail reference is included
// for previews only; never hand it over as the photo.

export type PhotoAsset = {
  app: 'photos';
  /** Stable photo ID. The document is `photos.photo.<id>`. */
  id: string;
  doc: string;
  /**
   * The original as the contract's `Asset`. `holder` assumes the bytes are
   * here only when this device recorded holding them. Call `photoAssetFor`
   * once the cache has been checked.
   */
  asset: Asset;
  /** Devices that reported holding the original, sorted. */
  holders: string[];
  /** Whether this device's address is among `holders`. A record, not proof: check the cache. */
  claimedHere: boolean;
  /** A small preview, when one was made, and who reported holding it. */
  thumb: Ref | null;
  thumbHolders: string[];
  width: number;
  height: number;
  taken: number;
  favorite: boolean;
  /** Names of albums (not trashed) that contain the photo, sorted. */
  albums: string[];
};

function toPhotoAsset(photo: Photo, albums: string[], net: Reach): PhotoAsset | null {
  const o = photo.original;
  if (!o || photo.trashed) return null;
  const holders = [...(photo.holders[o.hash] ?? [])].sort();
  const claimedHere = holders.includes(net.address);
  const name = photo.name || o.name || 'Photo';
  const mime = photo.mime || o.mime || mimeFromName(name);
  return {
    app: 'photos',
    id: photo.id,
    doc: photo.doc,
    asset: {
      hash: o.hash,
      size: o.size,
      mime,
      name,
      holder: chooseHolder(holders, net, claimedHere),
    },
    holders,
    claimedHere,
    thumb: photo.thumb,
    thumbHolders: photo.thumb ? [...(photo.holders[photo.thumb.hash] ?? [])].sort() : [],
    width: photo.width,
    height: photo.height,
    taken: photo.taken,
    favorite: photo.favorite,
    albums,
  };
}

/**
 * Photos this device holds records for, in gallery order (newest taken
 * first), trashed photos and photos without an original excluded. `accept`
 * filters by MIME type. `album` limits the list to one album's photos.
 */
export async function listPhotoAssets(
  data: Documents,
  space: string,
  net: Reach,
  options: { accept?: readonly string[]; album?: string } = {},
) {
  const [photos, albums] = await Promise.all([listPhotos(data, space), listAlbums(data, space)]);
  const live = albums.filter((a) => !a.trashed);
  const inAlbums = new Map<string, string[]>();
  for (const album of live)
    for (const id of album.members) inAlbums.set(id, [...(inAlbums.get(id) ?? []), album.name]);
  const only = options.album ? live.find((a) => a.id === options.album) : undefined;
  if (options.album && !only) return [];
  const members = only ? new Set(only.members) : null;
  const out: PhotoAsset[] = [];
  for (const photo of sortPhotos(photos)) {
    if (members && !members.has(photo.id)) continue;
    const item = toPhotoAsset(photo, (inAlbums.get(photo.id) ?? []).sort(), net);
    if (item && matchesAccept(item.asset.mime, options.accept)) out.push(item);
  }
  return out;
}

/** Albums that are not trashed, for grouping a picker. */
export async function listPhotoAlbums(data: Documents, space: string) {
  return (await listAlbums(data, space))
    .filter((a) => !a.trashed)
    .map((a) => ({ id: a.id, name: a.name, count: a.members.length }))
    .sort((a, b) => a.name.localeCompare(b.name) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** One photo by ID, or null when this device does not hold it, it is trashed, has no original or is unreadable. */
export async function readPhotoAsset(data: Documents, space: string, id: string, net: Reach) {
  try {
    const photo = await readPhoto(data, space, photoDoc(id));
    return photo ? toPhotoAsset(photo, [], net) : null;
  } catch {
    return null;
  }
}

/** The `Asset` to hand over once this device's cache was checked: itself as holder when the bytes are here. */
export function photoAssetFor(item: PhotoAsset, net: Reach, local: boolean): Asset {
  return { ...item.asset, holder: chooseHolder(item.holders, net, local) };
}

/**
 * Whether Photos wants each hash kept on this device, for the cache rule in
 * Drive's `retention.ts`. Read-only. `referenced`: a photo, trashed or not,
 * has it as its original or thumbnail. `keepHere`: it is a thumbnail
 * (thumbnails always stay), or the original of a photo this device keeps
 * ("Keep on this device"). `holders`: the devices the photo records list.
 */
export async function photoCacheUse(
  data: Documents,
  space: string,
  address: string,
  hashes: readonly string[],
): Promise<HashUses> {
  const out: HashUses = new Map(
    hashes.map((h) => [h, { referenced: false, keepHere: false, holders: [] as string[] }]),
  );
  for (const p of await listPhotos(data, space)) {
    for (const [ref, keep] of [
      [p.original, p.kept.includes(address)],
      [p.thumb, true],
    ] as const) {
      const use = ref && out.get(ref.hash);
      if (!use) continue;
      use.referenced = true;
      if (keep) use.keepHere = true;
      for (const h of p.holders[ref.hash] ?? []) if (!use.holders.includes(h)) use.holders.push(h);
    }
  }
  for (const use of out.values()) use.holders.sort();
  return out;
}
