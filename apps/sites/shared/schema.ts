import { documentId, type Asset } from '@suite/contracts';
import { PAGE_ID } from './markup';
import { sha256 } from './sha256';

// Document layout for Offline Sites, schema version 1.
//
// Draft (editable, merges):
//   sites.site.<site>            map meta      v, title, created, home (page ID)
//                                map assets    <hash> -> attachment {hash, size, name, mime}
//                                map holders   `<hash>:<address>` -> int ms
//                                map published current -> release ID (LWW pointer)
//   sites.page.<site>.<page>     map meta      v, title, parent ('' = top), order, trashed, created
//                                text body     page text (see markup.ts)
//
// Published (written once, never edited):
//   sites.release.<site>.<rel>   map manifest  json -> text (the Manifest below), digest -> sha256(json)
//   sites.snap.<site>.<sha256>   map page      json -> text {v, title, body}; the name is its hash
//
// A release is a complete, immutable description of the site at one moment.
// Unchanged pages share snapshot documents between releases. The site's
// `published.current` pointer chooses which release readers should see.
// Readers keep showing the previous complete release until every snapshot
// and image of the new one is on the device.
export const SCHEMA = 1;
export const SITE_PREFIX = 'sites.site.';
export const pagePrefix = (site: string) => `sites.page.${site}.`;
export const releasePrefix = (site: string) => `sites.release.${site}.`;
export const snapPrefix = (site: string) => `sites.snap.${site}.`;
export const sitePrefixes = (site: string) => [
  SITE_PREFIX + site,
  pagePrefix(site),
  releasePrefix(site),
  snapPrefix(site),
];

export const C = {
  meta: 'meta',
  assets: 'assets',
  holders: 'holders',
  published: 'published',
  /** Personal space only: reader spaces (`group:…`) this site is shared into, -> int ms. */
  readers: 'readers',
  body: 'body',
  manifest: 'manifest',
  page: 'page',
} as const;

/** Pages per site. Keeps the manifest far below the 32 KiB group snapshot limit. */
export const MAX_PAGES = 60;
/** Characters per page body. Keeps each page and snapshot document small. */
export const MAX_BODY = 8000;
export const MAX_TITLE = 120;
/** The shared file service's per-file limit. */
export const ASSET_MAX = 8 * 1024 * 1024;
/** Above this, a fetch needs a direct 1:1 session (the shared service picks it). */
export const GROUP_BLOB_MAX = 1024 * 1024;
/** Raster formats only: an SVG can carry script, so it is not accepted as a site image. */
export const IMAGE_MIMES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'] as const;
export const isImageMime = (m: string) => (IMAGE_MIMES as readonly string[]).includes(m);

export const ID = /^[a-zA-Z0-9_-]{1,40}$/;
export const validHash = (v: unknown): v is string =>
  typeof v === 'string' && /^[0-9a-f]{64}$/.test(v);
export const siteDoc = (site: string) => documentId('sites', 'site', site);
export const pageDoc = (site: string, page: string) =>
  documentId('sites', 'page', `${site}.${page}`);
export const releaseDoc = (site: string, rel: string) =>
  documentId('sites', 'release', `${site}.${rel}`);
export const snapDoc = (site: string, sha: string) => documentId('sites', 'snap', `${site}.${sha}`);
/** A group space id, as `workspace.createSpace` returns it. */
export const READER_SPACE = /^group:[a-zA-Z0-9-]{1,100}$/;
export const holderKey = (hash: string, address: string) => hash + ':' + address;

/** The part of a document name after `prefix`, when it is a valid ID. */
export function tail(doc: string, prefix: string) {
  if (!doc.startsWith(prefix)) return null;
  const id = doc.slice(prefix.length);
  return ID.test(id) ? id : null;
}

// Hermes lacks crypto.randomUUID, so use time plus randomness.
export function newId() {
  const rand = Array.from({ length: 8 }, () => Math.floor(Math.random() * 36).toString(36));
  return Date.now().toString(36) + '-' + rand.join('');
}

export type AssetRef = { hash: string; size: number; name: string; mime: string };
export type SiteInfo = {
  id: string;
  doc: string;
  version: number;
  title: string;
  created: number;
  home: string;
  assets: Record<string, AssetRef>;
  /** hash -> linked addresses that recorded holding the bytes. */
  holders: Record<string, string[]>;
  /** The release readers should see, or null before the first publish. */
  current: string | null;
  /** Reader spaces (`group:…`) this site is shared into, oldest first. Personal space only. */
  readers: string[];
};
export type Page = {
  id: string;
  doc: string;
  title: string;
  parent: string;
  order: string;
  trashed: boolean;
  created: number;
  body: string;
};
export type ManifestPage = {
  id: string;
  title: string;
  parent: string;
  order: string;
  snap: string;
};
export type ManifestAsset = AssetRef & { holders: string[] };
export type Manifest = {
  v: number;
  site: string;
  id: string;
  number: number;
  published: number;
  by: string;
  title: string;
  home: string;
  /** In reading order. */
  pages: ManifestPage[];
  assets: ManifestAsset[];
};
export type Snapshot = { v: number; title: string; body: string };

type Json = Record<string, unknown>;
const obj = (v: unknown): Json =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {};
const num = (v: unknown, d = 0) => (typeof v === 'number' && Number.isFinite(v) ? v : d);
const str = (v: unknown, d = '') => (typeof v === 'string' ? v : d);

/** Display text only. Never used as a path or markup. */
export function cleanText(s: string, max = MAX_TITLE, fallback = '') {
  const v = s
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
  return v || fallback;
}

export function parseRef(v: unknown): AssetRef | null {
  const r = obj(v);
  if (!validHash(r.hash) || !Number.isSafeInteger(r.size) || (r.size as number) < 1) return null;
  return {
    hash: r.hash,
    size: r.size as number,
    name: cleanText(str(r.name), MAX_TITLE, 'Image'),
    mime: str(r.mime),
  };
}
export const attachment = (r: AssetRef) =>
  ({ kind: 'attachment', hash: r.hash, size: r.size, name: r.name, mime: r.mime }) as const;

function parseHolders(v: unknown) {
  const holders: Record<string, string[]> = {};
  for (const [key, value] of Object.entries(obj(v))) {
    const at = key.indexOf(':');
    const hash = key.slice(0, at);
    const address = key.slice(at + 1);
    if (at < 0 || !validHash(hash) || !address || typeof value !== 'number') continue;
    (holders[hash] ??= []).push(address);
  }
  for (const list of Object.values(holders)) list.sort();
  return holders;
}

// Readers of `docJson` output. Unknown or missing fields fall back to
// defaults so a partially replicated or newer record still renders.
export function parseSite(doc: string, json: unknown): SiteInfo | null {
  const id = tail(doc, SITE_PREFIX);
  if (!id) return null;
  const root = obj(json);
  const meta = obj(root[C.meta]);
  const assets: Record<string, AssetRef> = {};
  for (const [hash, v] of Object.entries(obj(root[C.assets]))) {
    const ref = parseRef(v);
    if (ref && ref.hash === hash) assets[hash] = ref;
  }
  const current = str(obj(root[C.published]).current);
  return {
    id,
    doc,
    version: num(meta.v, SCHEMA),
    title: cleanText(str(meta.title), MAX_TITLE, 'Untitled site'),
    created: num(meta.created),
    home: str(meta.home),
    assets,
    holders: parseHolders(root[C.holders]),
    current: ID.test(current) ? current : null,
    readers: Object.entries(obj(root[C.readers]))
      .filter(([k, v]) => READER_SPACE.test(k) && typeof v === 'number')
      .sort((a, b) => (a[1] as number) - (b[1] as number) || (a[0] < b[0] ? -1 : 1))
      .map(([k]) => k),
  };
}

export function parsePage(site: string, doc: string, json: unknown): Page | null {
  const id = tail(doc, pagePrefix(site));
  if (!id || !PAGE_ID.test(id)) return null;
  const root = obj(json);
  const meta = obj(root[C.meta]);
  const parent = str(meta.parent);
  return {
    id,
    doc,
    title: cleanText(str(meta.title), MAX_TITLE, 'Untitled page'),
    parent: ID.test(parent) ? parent : '',
    order: str(meta.order, 'V'),
    trashed: meta.trashed === true,
    created: num(meta.created),
    body: str(root[C.body]),
  };
}

const strings = (v: unknown) =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];

/**
 * A manifest from its stored JSON and digest, or null when anything is off:
 * a digest mismatch, a page or asset that does not validate, a home page that
 * is not in the release. Readers treat null as "not published here".
 */
export function parseManifest(
  site: string,
  rel: string,
  json: unknown,
  digest: unknown,
): Manifest | null {
  if (typeof json !== 'string' || typeof digest !== 'string' || sha256(json) !== digest)
    return null;
  let m: Json;
  try {
    m = obj(JSON.parse(json));
  } catch {
    return null;
  }
  if (m.site !== site || m.id !== rel || !Array.isArray(m.pages) || !Array.isArray(m.assets))
    return null;
  if (m.pages.length < 1 || m.pages.length > MAX_PAGES) return null;
  const pages: ManifestPage[] = [];
  for (const raw of m.pages) {
    const p = obj(raw);
    if (typeof p.id !== 'string' || !PAGE_ID.test(p.id) || !validHash(p.snap)) return null;
    pages.push({
      id: p.id,
      title: cleanText(str(p.title), MAX_TITLE, 'Untitled page'),
      parent: typeof p.parent === 'string' && ID.test(p.parent) ? p.parent : '',
      order: str(p.order),
      snap: p.snap,
    });
  }
  const assets: ManifestAsset[] = [];
  for (const raw of m.assets) {
    const ref = parseRef(raw);
    if (!ref) return null;
    assets.push({ ...ref, holders: strings(obj(raw).holders) });
  }
  const home = str(m.home);
  if (!pages.some((p) => p.id === home)) return null;
  const number = num(m.number);
  if (!Number.isSafeInteger(number) || number < 1) return null;
  return {
    v: num(m.v, SCHEMA),
    site,
    id: rel,
    number,
    published: num(m.published),
    by: str(m.by),
    title: cleanText(str(m.title), MAX_TITLE, 'Untitled site'),
    home,
    pages,
    assets,
  };
}

/** The stored form of one published page. Its SHA-256 names the document. */
export const snapshotJson = (title: string, body: string) =>
  JSON.stringify({ v: SCHEMA, title, body });
export function parseSnapshot(sha: string, json: unknown): Snapshot | null {
  if (typeof json !== 'string' || sha256(json) !== sha) return null;
  try {
    const s = obj(JSON.parse(json));
    if (typeof s.title !== 'string' || typeof s.body !== 'string') return null;
    return { v: num(s.v, SCHEMA), title: s.title, body: s.body };
  } catch {
    return null;
  }
}

/** Newest release first: higher number, then later time, then larger ID. */
export function compareReleases(a: Manifest, b: Manifest) {
  return (
    b.number - a.number || b.published - a.published || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0)
  );
}

/**
 * An `asset.selected` contract record as a site image, or a reason it cannot
 * be one. Only raster images up to the shared file limit are accepted.
 */
export function assetFromContract(
  a: Asset,
): { ref: AssetRef; holder: string } | { problem: string } {
  if (!a || !validHash(a.hash)) return { problem: 'The selected file has no valid content hash.' };
  if (!Number.isSafeInteger(a.size) || a.size < 1 || a.size > ASSET_MAX)
    return { problem: 'Choose an image up to 8 MB.' };
  if (!isImageMime(a.mime))
    return { problem: 'Sites can show PNG, JPEG, GIF and WebP images only.' };
  if (typeof a.holder !== 'string' || !a.holder)
    return { problem: 'The selected file names no holder.' };
  return {
    ref: { hash: a.hash, size: a.size, mime: a.mime, name: cleanText(a.name, MAX_TITLE, 'Image') },
    holder: a.holder,
  };
}

export function formatBytes(n: number) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10 * 1024 ? 1 : 0)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}
/** Best-effort MIME type from a file name, for platforms that do not report one. */
export function mimeFromName(name: string) {
  const ext = name.toLowerCase().split('.').pop() ?? '';
  return (
    (
      {
        png: 'image/png',
        jpg: 'image/jpeg',
        jpeg: 'image/jpeg',
        gif: 'image/gif',
        webp: 'image/webp',
      } as Record<string, string>
    )[ext] ?? 'application/octet-stream'
  );
}
