import { hasDoc, listDocsByPrefix, type Documents, type Workspace } from '@suite/workspace';
import type { Asset, Integration } from '@suite/contracts';
import { pickHolder, type Peers } from './availability';
import {
  ALBUM_PREFIX,
  C,
  ORIGINAL_MAX,
  PHOTO_PREFIX,
  SCHEMA,
  THUMB_MAX,
  albumDoc,
  attachment,
  cleanName,
  holderKey,
  isImageMime,
  newId,
  parseAlbum,
  parsePhoto,
  photoDoc,
  type Album,
  type Photo,
  type Ref,
  type Source,
} from './schema';

// Portable photo and album operations over the shared document and file
// APIs. Every operation flushes before returning, since each is one discrete
// user action.

const int = (value: number) => ({ kind: 'int', value: Math.round(value) }) as const;
const bool = (value: boolean) => ({ kind: 'bool', value }) as const;
const text = (value: string) => ({ kind: 'text', value }) as const;
const now = () => Date.now();

/** The parts of a Workspace the photo operations use. */
export type PhotoHost = Pick<Workspace, 'data' | 'files' | 'snapshot'>;

export type Image = {
  bytes: Uint8Array;
  name: string;
  mime: string;
  width?: number;
  height?: number;
  taken?: number;
  source?: Source;
};
/**
 * A preview and its pixel size. `sourceWidth`/`sourceHeight` are the
 * original's dimensions when the maker decoded it (0 or absent if unknown).
 */
export type Thumb = {
  bytes: Uint8Array;
  mime: string;
  width: number;
  height: number;
  sourceWidth?: number;
  sourceHeight?: number;
};
/**
 * Makes a small preview from original bytes, or null when the platform
 * cannot. The web screen scales with a canvas. Platforms without an image
 * library fall back to `smallOriginalThumb`.
 */
export type MakeThumbnail = (bytes: Uint8Array, mime: string) => Promise<Thumb | null>;

/** Uses a tiny original as its own thumbnail: same hash, no second copy. */
export const smallOriginalThumb: MakeThumbnail = async (bytes, mime) =>
  bytes.length <= THUMB_MAX && isImageMime(mime) ? { bytes, mime, width: 0, height: 0 } : null;

/** The thumbnail maker, falling back to the original when it is small. */
export const withFallback =
  (make?: MakeThumbnail): MakeThumbnail =>
  async (bytes, mime) => {
    const made = make ? await make(bytes, mime).catch(() => null) : null;
    if (made && made.bytes.length > 0 && made.bytes.length <= THUMB_MAX) return made;
    return smallOriginalThumb(bytes, mime);
  };

export async function readPhoto(data: Documents, space: string, doc: string) {
  // Reading a name this device does not hold would create an empty copy.
  if (!(await hasDoc(data, space, doc))) return null;
  return parsePhoto(doc, await data.docJson(space, doc));
}
export async function readAlbum(data: Documents, space: string, doc: string) {
  if (!(await hasDoc(data, space, doc))) return null;
  return parseAlbum(doc, await data.docJson(space, doc));
}
// A name another device removed refuses reads, so skip records that fail.
export async function listPhotos(data: Documents, space: string) {
  const docs = await listDocsByPrefix(data, space, PHOTO_PREFIX);
  const all = await Promise.all(docs.map((d) => readPhoto(data, space, d).catch(() => null)));
  return all.filter((p): p is Photo => p !== null);
}
export async function listAlbums(data: Documents, space: string) {
  const docs = await listDocsByPrefix(data, space, ALBUM_PREFIX);
  const all = await Promise.all(docs.map((d) => readAlbum(data, space, d).catch(() => null)));
  return all.filter((a): a is Album => a !== null);
}

/**
 * Stores the original (and a thumbnail when one can be made) in the shared
 * file cache and writes the photo's record. Returns the document name.
 */
export async function addPhoto(
  w: PhotoHost,
  space: string,
  image: Image,
  makeThumb: MakeThumbnail = smallOriginalThumb,
  id = newId(),
) {
  const { bytes } = image;
  if (!bytes.length || bytes.length > ORIGINAL_MAX) throw Error('Choose a photo up to 8 MB');
  const self = w.snapshot().address;
  const name = cleanName(image.name);
  const mime = image.mime || 'application/octet-stream';
  const stored = await w.files.put(bytes);
  const original: Ref = { hash: stored.hash, size: stored.size, name, mime };
  const thumb = await withFallback(makeThumb)(bytes, mime);
  let thumbRef: Ref | null = null;
  if (thumb) {
    const same = thumb.bytes === bytes;
    const t = same ? stored : await w.files.put(thumb.bytes);
    thumbRef = { hash: t.hash, size: t.size, name: 'thumb-' + name, mime: thumb.mime };
  }
  const doc = photoDoc(id);
  const t = now();
  await w.data.createDoc(space, doc);
  const set = (key: string, value: Parameters<Documents['mapSet']>[4]) =>
    w.data.mapSet(space, doc, C.meta, key, value);
  await set('v', int(SCHEMA));
  await set('name', text(name));
  await set('mime', text(mime));
  await set('created', int(t));
  await set('taken', int(image.taken ?? t));
  await set('source', text(image.source ?? 'import'));
  const width = image.width || thumb?.sourceWidth || 0;
  const height = image.height || thumb?.sourceHeight || 0;
  if (width && height) {
    await set('width', int(width));
    await set('height', int(height));
  }
  await w.data.mapSet(space, doc, C.files, 'original', attachment(original));
  await w.data.mapSet(space, doc, C.holders, holderKey(original.hash, self), int(t));
  if (thumb && thumbRef) {
    await w.data.mapSet(space, doc, C.files, 'thumb', attachment(thumbRef));
    if (thumb.width && thumb.height) {
      await set('thumb_w', int(thumb.width));
      await set('thumb_h', int(thumb.height));
    } else if (width && height) {
      await set('thumb_w', int(width));
      await set('thumb_h', int(height));
    }
    await w.data.mapSet(space, doc, C.holders, holderKey(thumbRef.hash, self), int(t));
  }
  await w.data.flush(space, doc);
  return doc;
}

/**
 * Adds a thumbnail to a photo that has none, for example after a device
 * without an image library imported a large original. Any device that holds
 * the original can do this. Two devices doing it at once keep one thumbnail
 * (last writer wins) and both holder records stay valid for their own hash.
 */
export async function setThumbnail(w: PhotoHost, space: string, doc: string, thumb: Thumb) {
  if (!thumb.bytes.length || thumb.bytes.length > THUMB_MAX) throw Error('Thumbnail too large');
  const photo = await readPhoto(w.data, space, doc);
  if (!photo) throw Error('Photo not found');
  const stored = await w.files.put(thumb.bytes);
  const ref: Ref = { hash: stored.hash, size: stored.size, name: 'thumb-' + photo.name, mime: thumb.mime };
  await w.data.mapSet(space, doc, C.files, 'thumb', attachment(ref));
  await w.data.mapSet(space, doc, C.meta, 'thumb_w', int(thumb.width));
  await w.data.mapSet(space, doc, C.meta, 'thumb_h', int(thumb.height));
  if (!photo.width && thumb.sourceWidth && thumb.sourceHeight) {
    await w.data.mapSet(space, doc, C.meta, 'width', int(thumb.sourceWidth));
    await w.data.mapSet(space, doc, C.meta, 'height', int(thumb.sourceHeight));
  }
  await w.data.mapSet(space, doc, C.holders, holderKey(ref.hash, w.snapshot().address), int(now()));
  await w.data.flush(space, doc);
  return ref;
}

/** Records (or withdraws) that `address` stores the bytes behind `hash`. */
export async function recordHolder(
  data: Documents,
  space: string,
  doc: string,
  hash: string,
  address: string,
  holds = true,
) {
  if (holds) await data.mapSet(space, doc, C.holders, holderKey(hash, address), int(now()));
  else await data.mapDelete(space, doc, C.holders, holderKey(hash, address));
  await data.flush(space, doc);
}

/**
 * Withdraws `address`'s holder record for `hash` from every photo that lists
 * it, for example after the bytes were evicted. Used by Drive's `retention.ts`.
 */
export async function withdrawPhotoHolder(data: Documents, space: string, address: string, hash: string) {
  for (const p of await listPhotos(data, space))
    if (p.holders[hash]?.includes(address)) await recordHolder(data, space, p.doc, hash, address, false);
}

async function setMeta(
  data: Documents,
  space: string,
  doc: string,
  key: string,
  value: Parameters<Documents['mapSet']>[4],
) {
  await data.mapSet(space, doc, C.meta, key, value);
  await data.flush(space, doc);
}
export const setFavorite = (data: Documents, space: string, doc: string, on: boolean) =>
  setMeta(data, space, doc, 'favorite', bool(on));
export const setTrashed = (data: Documents, space: string, doc: string, on: boolean) =>
  setMeta(data, space, doc, 'trashed', bool(on));
export const renamePhoto = (data: Documents, space: string, doc: string, name: string) =>
  setMeta(data, space, doc, 'name', text(cleanName(name)));

/** "Keep on this device" for one device. The library fetches kept originals. */
export async function setKept(
  data: Documents,
  space: string,
  doc: string,
  address: string,
  on: boolean,
) {
  if (on) await data.mapSet(space, doc, C.kept, address, bool(true));
  else await data.mapDelete(space, doc, C.kept, address);
  await data.flush(space, doc);
}

/**
 * Removes the record from every device. A concurrent edit elsewhere revives
 * the record, as the SDK documents for `removeDoc`. Records only:
 * `PhotoLibrary.deleteForever` then frees the bytes unless another app (Drive
 * may share the hash) still uses them.
 */
export async function deleteForever(data: Documents, space: string, doc: string) {
  await data.removeDoc(space, doc);
}

export async function createAlbum(
  data: Documents,
  space: string,
  name: string,
  photoIds: string[] = [],
  id = newId(),
) {
  const doc = albumDoc(id);
  const t = now();
  await data.createDoc(space, doc);
  await data.mapSet(space, doc, C.meta, 'v', int(SCHEMA));
  await data.mapSet(space, doc, C.meta, 'name', text(cleanName(name, 'Untitled album')));
  await data.mapSet(space, doc, C.meta, 'created', int(t));
  for (const [i, p] of photoIds.entries()) await data.mapSet(space, doc, C.members, p, int(t + i));
  await data.flush(space, doc);
  return doc;
}
export const renameAlbum = (data: Documents, space: string, doc: string, name: string) =>
  setMeta(data, space, doc, 'name', text(cleanName(name, 'Untitled album')));
export const setAlbumTrashed = (data: Documents, space: string, doc: string, on: boolean) =>
  setMeta(data, space, doc, 'trashed', bool(on));

/** Adds photos, one key each, so concurrent additions from other devices merge. */
export async function addToAlbum(data: Documents, space: string, doc: string, photoIds: string[]) {
  const t = now();
  const current = await readAlbum(data, space, doc);
  if (!current) throw Error('Album not found');
  for (const [i, p] of photoIds.entries())
    if (!(p in current.added)) await data.mapSet(space, doc, C.members, p, int(t + i));
  await data.flush(space, doc);
}
export async function removeFromAlbum(
  data: Documents,
  space: string,
  doc: string,
  photoIds: string[],
) {
  for (const p of photoIds) await data.mapDelete(space, doc, C.members, p);
  await data.flush(space, doc);
}

/**
 * The `asset.selected` contract for a photo's original, or null without one.
 * The holder is this device when it has the bytes, otherwise the best linked
 * holder (nearby first).
 */
export function assetOf(photo: Photo, peers: Peers, localOriginal: boolean): Asset | null {
  const o = photo.original;
  if (!o) return null;
  const holder = localOriginal
    ? peers.self
    : (pickHolder(photo.holders[o.hash] ?? [], peers) ?? photo.holders[o.hash]?.[0] ?? peers.self);
  return { hash: o.hash, size: o.size, mime: o.mime, name: photo.name || o.name, holder };
}
export function selectedEvent(asset: Asset): Integration {
  return { v: 1, type: 'asset.selected', asset };
}
