import { documentId } from '@suite/contracts';

// Document layout for Offline Photos, schema version 1.
//
// One document per photo, `photos.photo.<id>`:
//   map files    original -> attachment {hash, size, name, mime}
//                thumb    -> attachment {hash, size, name, mime} (optional; may be
//                            the original's own hash when the original is tiny)
//   map meta     v (int), name (text), mime (text), width / height (int px),
//                taken / created (int ms), source ('camera' | 'import'),
//                favorite / trashed (bool), thumb_w / thumb_h (int px)
//   map holders  `<hash>:<address>` -> int ms. A device that stores the bytes
//                behind a hash says so here. One key per device and hash, so
//                two devices recording themselves never collide.
//   map kept     `<address>` -> bool. "Keep on this device": that device fetches
//                the original whenever a holder is reachable and keeps it.
//
// One document per album, `photos.album.<id>`:
//   map meta     v (int), name (text), created (int ms), trashed (bool)
//   map members  `<photoId>` -> int ms added. One key per photo, so two devices
//                adding different photos offline both survive the merge.
//
// Bytes never enter a document. They live in `workspace.files`, keyed by
// content hash, which Drive shares: a PDF or photo imported in either app is
// stored once per device.
export const SCHEMA = 1;
export const PHOTO_PREFIX = 'photos.photo.';
export const ALBUM_PREFIX = 'photos.album.';
export const C = {
  files: 'files',
  meta: 'meta',
  holders: 'holders',
  kept: 'kept',
  members: 'members',
} as const;

/** Longest edge of a generated thumbnail, in pixels. */
export const THUMB_EDGE = 320;
/**
 * Upper bound for thumbnail bytes. Well under the 1 MiB group blob cap, so a
 * thumbnail always travels over the personal space without a direct session.
 * An original at or below this size is used as its own thumbnail.
 */
export const THUMB_MAX = 256 * 1024;
/** The shared file service's per-file limit. */
export const ORIGINAL_MAX = 8 * 1024 * 1024;
/** Above this, a fetch needs a direct 1:1 session (the shared service picks it). */
export const GROUP_BLOB_MAX = 1024 * 1024;

export type Ref = { hash: string; size: number; name: string; mime: string };
export type Source = 'camera' | 'import';
export type Photo = {
  id: string;
  doc: string;
  version: number;
  name: string;
  mime: string;
  width: number;
  height: number;
  taken: number;
  created: number;
  source: Source;
  favorite: boolean;
  trashed: boolean;
  original: Ref | null;
  thumb: Ref | null;
  thumbWidth: number;
  thumbHeight: number;
  /** hash -> addresses that recorded holding those bytes. */
  holders: Record<string, string[]>;
  /** Addresses that asked to keep the original. */
  kept: string[];
};
export type Album = {
  id: string;
  doc: string;
  version: number;
  name: string;
  created: number;
  trashed: boolean;
  /** Photo IDs, oldest addition first (ties by ID). */
  members: string[];
  added: Record<string, number>;
};

export const photoDoc = (id: string) => documentId('photos', 'photo', id);
export const albumDoc = (id: string) => documentId('photos', 'album', id);
const tail = (doc: string, prefix: string) => {
  if (!doc.startsWith(prefix)) return null;
  const id = doc.slice(prefix.length);
  return /^[a-zA-Z0-9_-]+$/.test(id) ? id : null;
};
export const photoId = (doc: string) => tail(doc, PHOTO_PREFIX);
export const albumId = (doc: string) => tail(doc, ALBUM_PREFIX);

// Hermes lacks crypto.randomUUID, so use time plus randomness.
export function newId() {
  const rand = Array.from({ length: 8 }, () => Math.floor(Math.random() * 36).toString(36));
  return Date.now().toString(36) + '-' + rand.join('');
}

export const validHash = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v);
export const holderKey = (hash: string, address: string) => hash + ':' + address;

type Json = Record<string, unknown>;
const obj = (v: unknown): Json =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {};
const num = (v: unknown, d = 0) => (typeof v === 'number' && Number.isFinite(v) ? v : d);
const str = (v: unknown, d = '') => (typeof v === 'string' ? v : d);

/** An attachment reference from `docJson` or `mapGet`, or null when malformed. */
export function parseRef(v: unknown): Ref | null {
  const r = obj(v);
  if (!validHash(r.hash) || !Number.isSafeInteger(r.size) || (r.size as number) < 1) return null;
  return { hash: r.hash, size: r.size as number, name: str(r.name), mime: str(r.mime) };
}
export const attachment = (r: Ref) =>
  ({ kind: 'attachment', hash: r.hash, size: r.size, name: r.name, mime: r.mime }) as const;

// Reads `docJson` output. Unknown or missing fields fall back to defaults so a
// partially replicated or newer record still renders.
export function parsePhoto(doc: string, json: unknown): Photo | null {
  const id = photoId(doc);
  if (!id) return null;
  const root = obj(json);
  const meta = obj(root[C.meta]);
  const files = obj(root[C.files]);
  const holders: Record<string, string[]> = {};
  for (const [key, value] of Object.entries(obj(root[C.holders]))) {
    const at = key.indexOf(':');
    const hash = key.slice(0, at);
    const address = key.slice(at + 1);
    if (at < 0 || !validHash(hash) || !address || typeof value !== 'number') continue;
    (holders[hash] ??= []).push(address);
  }
  for (const list of Object.values(holders)) list.sort();
  const kept = Object.entries(obj(root[C.kept]))
    .filter(([, v]) => v === true)
    .map(([k]) => k)
    .sort();
  const original = parseRef(files.original);
  return {
    id,
    doc,
    version: num(meta.v, SCHEMA),
    name: str(meta.name, original?.name ?? ''),
    mime: str(meta.mime, original?.mime ?? ''),
    width: num(meta.width),
    height: num(meta.height),
    taken: num(meta.taken, num(meta.created)),
    created: num(meta.created),
    source: meta.source === 'camera' ? 'camera' : 'import',
    favorite: meta.favorite === true,
    trashed: meta.trashed === true,
    original,
    thumb: parseRef(files.thumb),
    thumbWidth: num(meta.thumb_w),
    thumbHeight: num(meta.thumb_h),
    holders,
    kept,
  };
}

export function parseAlbum(doc: string, json: unknown): Album | null {
  const id = albumId(doc);
  if (!id) return null;
  const root = obj(json);
  const meta = obj(root[C.meta]);
  const added: Record<string, number> = {};
  for (const [key, value] of Object.entries(obj(root[C.members])))
    if (typeof value === 'number' && /^[a-zA-Z0-9_-]+$/.test(key)) added[key] = value;
  const members = Object.keys(added).sort((a, b) => added[a] - added[b] || cmp(a, b));
  return {
    id,
    doc,
    version: num(meta.v, SCHEMA),
    name: str(meta.name, 'Untitled album'),
    created: num(meta.created),
    trashed: meta.trashed === true,
    members,
    added,
  };
}

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
/** Gallery order: newest taken first, ties by ID, so every device agrees. */
export function sortPhotos(photos: Photo[]) {
  return [...photos].sort((a, b) => b.taken - a.taken || cmp(b.id, a.id));
}
export function sortAlbums(albums: Album[]) {
  return [...albums].sort(
    (a, b) => a.name.localeCompare(b.name) || a.created - b.created || cmp(a.id, b.id),
  );
}

export type View =
  | { kind: 'all' }
  | { kind: 'favorites' }
  | { kind: 'album'; id: string }
  | { kind: 'trash' };
/** The photos a view shows, in gallery order. Album photos keep gallery order too. */
export function filterPhotos(photos: Photo[], albums: Album[], view: View) {
  const sorted = sortPhotos(photos);
  if (view.kind === 'trash') return sorted.filter((p) => p.trashed);
  const live = sorted.filter((p) => !p.trashed);
  if (view.kind === 'favorites') return live.filter((p) => p.favorite);
  if (view.kind === 'album') {
    const album = albums.find((a) => a.id === view.id);
    if (!album) return [];
    const set = new Set(album.members);
    return live.filter((p) => set.has(p.id));
  }
  return live;
}

const IMAGE = /^image\/(jpeg|png|gif|webp|heic|heif|avif|bmp)$/;
export const isImageMime = (mime: string) => IMAGE.test(mime);
/** Best-effort MIME type from a file name, for platforms that do not report one. */
export function mimeFromName(name: string) {
  const ext = name.toLowerCase().split('.').pop() ?? '';
  return (
    {
      jpg: 'image/jpeg',
      jpeg: 'image/jpeg',
      png: 'image/png',
      gif: 'image/gif',
      webp: 'image/webp',
      heic: 'image/heic',
      heif: 'image/heif',
      avif: 'image/avif',
      bmp: 'image/bmp',
    }[ext] ?? 'application/octet-stream'
  );
}
/** Display text only. Never used as a path: bytes are addressed by hash. */
export function cleanName(name: string, fallback = 'Photo') {
  const n = name.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 120);
  return n || fallback;
}
export function formatBytes(n: number) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10 * 1024 ? 1 : 0)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}
