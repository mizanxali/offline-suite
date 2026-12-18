import { documentId, type Asset } from '@suite/contracts';

// Document layout, schema version 1. Every name comes from documentId.
//
//   slides.deck.<deck>                  one per deck
//     map  meta    v (int), created, edited (int ms), trashed (bool)
//     text title   collaborative deck title
//     map  order   <slideId> -> order key (text, orderBetween)
//
//   slides.slide.<deck>.<slide>         one per slide, edited independently
//     map  meta      v (int), deck (text), created (int ms), deleted (bool), bg (text)
//     text title     collaborative slide title
//     text notes     presenter notes (never sent to, or drawn in, an audience view)
//     map  box       <boxId> -> "x,y,w,h" (text, slide units; one value so a move is atomic)
//     map  box_made  <boxId> -> created (int ms), draws boxes in a stable order
//     map  box_del   <boxId> -> deleted at (int ms), tombstone
//     text b.<boxId> collaborative text of one box
//     map  img       <imageId> -> attachment reference { hash, size, name, mime }
//     map  img_pos   <imageId> -> "x,y,w,h"
//     map  img_made  <imageId> -> created (int ms)
//     map  img_del   <imageId> -> deleted at (int ms), tombstone
//     map  holders   <hash>@<address> -> int ms, a linked device that holds the bytes
//
// A slide's position is one key in the deck's `order` map, so two devices
// moving different slides offline both keep their moves, and a slide moved on
// both resolves to one place (last writer wins on its key). Ties between equal
// keys break by slide ID, so every replica shows the same order. Bytes never
// enter documents: images are references, fetched from a holder by hash.

export const SCHEMA = 1;
export const SLIDE_W = 1600;
export const SLIDE_H = 900;
export const MIN_SIZE = 40;

export const DECK_TITLE_MAX = 120;
export const TITLE_MAX = 200;
export const BOX_MAX = 1000;
export const NOTES_MAX = 4000;
export const MAX_BOXES = 8;
export const MAX_IMAGES = 6;
/** Largest image a slide references. The shared file service caps files at 8 MiB. */
export const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
/** Warn when one slide's document passes this. Group snapshots over 32 KiB do not sync. */
export const WARN_BYTES = 24 * 1024;
/** Throttle for typing flushes, about twice a second as the sync rules ask. */
export const FLUSH_MS = 450;

export const DECK_PREFIX = 'slides.deck.';
export const SLIDE_PREFIX = 'slides.slide.';
export const slidePrefix = (deck: string) => `${SLIDE_PREFIX}${deck}.`;

const ID = /^[0-9a-z]{6,24}$/;
export const isId = (v: unknown): v is string => typeof v === 'string' && ID.test(v);

// Hermes has no crypto.randomUUID. Time first so IDs sort by creation; the time
// part never repeats or goes back within one process.
let lastTime = 0;
export function newId(now = Date.now()) {
  lastTime = Math.max(lastTime + 1, Math.floor(now));
  const rand = Array.from({ length: 6 }, () => Math.floor(Math.random() * 36).toString(36));
  return lastTime.toString(36) + rand.join('');
}

export const deckDoc = (deck: string) => {
  if (!isId(deck)) throw Error('Invalid deck ID');
  return documentId('slides', 'deck', deck);
};
export const slideDoc = (deck: string, slide: string) => {
  if (!isId(deck) || !isId(slide)) throw Error('Invalid slide ID');
  return documentId('slides', 'slide', `${deck}.${slide}`);
};
export const deckOf = (doc: string) => {
  const id = doc.startsWith(DECK_PREFIX) ? doc.slice(DECK_PREFIX.length) : '';
  return isId(id) ? id : null;
};
export const slideOf = (doc: string, deck: string) => {
  const p = slidePrefix(deck);
  const id = doc.startsWith(p) ? doc.slice(p.length) : '';
  return isId(id) ? id : null;
};
/** Deck and slide IDs from any slide document name, or null. */
export const slideIds = (doc: string) => {
  if (!doc.startsWith(SLIDE_PREFIX)) return null;
  const [deck, slide, ...rest] = doc.slice(SLIDE_PREFIX.length).split('.');
  return !rest.length && isId(deck) && isId(slide) ? { deck, slide } : null;
};
export const boxText = (box: string) => 'b.' + box;

// ---- Geometry ------------------------------------------------------------------

export type Rect = { x: number; y: number; w: number; h: number };
export const TITLE_RECT: Rect = { x: 100, y: 70, w: 1400, h: 160 };
export const BODY_RECT: Rect = { x: 100, y: 270, w: 1400, h: 560 };
/** Where a new image goes by default: the right half, beside the body text. */
export const IMAGE_RECT: Rect = { x: 840, y: 270, w: 660, h: 560 };

/** Keeps a rectangle inside the slide with a minimum size. */
export function clampRect(r: Rect): Rect {
  const w = Math.round(Math.min(SLIDE_W, Math.max(MIN_SIZE, r.w)));
  const h = Math.round(Math.min(SLIDE_H, Math.max(MIN_SIZE, r.h)));
  const x = Math.round(Math.min(SLIDE_W - w, Math.max(0, r.x)));
  const y = Math.round(Math.min(SLIDE_H - h, Math.max(0, r.y)));
  return { x, y, w, h };
}
export const encodeRect = (r: Rect) => {
  const c = clampRect(r);
  return `${c.x},${c.y},${c.w},${c.h}`;
};
export function parseRect(v: unknown): Rect | null {
  if (typeof v !== 'string') return null;
  const parts = v.split(',').map(Number);
  if (parts.length !== 4 || !parts.every(Number.isFinite)) return null;
  const [x, y, w, h] = parts;
  return clampRect({ x, y, w, h });
}
/** A rectangle for an image of `aspect` (w/h), fitted into `box` and centred. */
export function fitRect(aspect: number, box: Rect = BODY_RECT): Rect {
  const a = Number.isFinite(aspect) && aspect > 0 ? aspect : 16 / 9;
  let w = box.w,
    h = w / a;
  if (h > box.h) {
    h = box.h;
    w = h * a;
  }
  return clampRect({ x: box.x + (box.w - w) / 2, y: box.y + (box.h - h) / 2, w, h });
}

// ---- Backgrounds -----------------------------------------------------------------

export const BACKGROUNDS = {
  paper: { name: 'Paper', fill: '#ffffff', ink: '#1d2422', soft: '#5d6b68' },
  sand: { name: 'Sand', fill: '#f6efe2', ink: '#2d2416', soft: '#6f6250' },
  amber: { name: 'Amber', fill: '#b56d05', ink: '#fffaf0', soft: '#ffe7c2' },
  sea: { name: 'Sea', fill: '#0f5a5c', ink: '#f1fbfa', soft: '#bfe3df' },
  night: { name: 'Night', fill: '#151c1b', ink: '#f4f1ea', soft: '#b9c2bf' },
} as const;
export type Background = keyof typeof BACKGROUNDS;
export const isBackground = (v: unknown): v is Background =>
  typeof v === 'string' && Object.prototype.hasOwnProperty.call(BACKGROUNDS, v);

// ---- Assets ------------------------------------------------------------------------

/** An image reference as stored on a slide: the attachment, without a holder. */
export type ImageRef = { hash: string; size: number; name: string; mime: string };
const HASH = /^[0-9a-f]{64}$/;

export const cleanName = (name: string) =>
  // eslint-disable-next-line no-control-regex
  name.replace(/[\u0000-\u001f\u007f/\\]/g, ' ').trim().slice(0, 120) || 'Image';

/** A validated image reference from a stored attachment (docJson form), or null. */
export function parseRef(v: unknown): ImageRef | null {
  if (!v || typeof v !== 'object') return null;
  const o = v as Record<string, unknown>;
  if (typeof o.hash !== 'string' || !HASH.test(o.hash)) return null;
  if (typeof o.size !== 'number' || !Number.isSafeInteger(o.size) || o.size < 1 || o.size > MAX_IMAGE_BYTES)
    return null;
  return {
    hash: o.hash,
    size: o.size,
    name: cleanName(typeof o.name === 'string' ? o.name : ''),
    mime: typeof o.mime === 'string' && /^image\/[a-z0-9.+-]+$/.test(o.mime) ? o.mime : 'image/*',
  };
}

/**
 * Validates an `Asset` from the shared contract (Drive or Photos). Slides only
 * accepts images within the file service's limit. Returns a reason otherwise.
 */
export function parseAsset(v: unknown): { asset: Asset } | { reason: string } {
  const ref = parseRef(v);
  const o = (v && typeof v === 'object' ? v : {}) as Record<string, unknown>;
  if (!ref) return { reason: 'This file reference is not valid or is larger than 8 MB.' };
  if (typeof o.mime !== 'string' || !o.mime.startsWith('image/'))
    return { reason: 'Slides can only show images.' };
  if (typeof o.holder !== 'string' || !o.holder || o.holder.length > 200)
    return { reason: 'The file reference does not say which device holds it.' };
  return { asset: { ...ref, mime: o.mime, holder: o.holder } };
}

// ---- Records ---------------------------------------------------------------------

export type DeckMeta = { id: string; title: string; created: number; edited: number; trashed: boolean };
export type Box = { id: string; rect: Rect; text: string; made: number };
export type SlideImage = { id: string; rect: Rect; ref: ImageRef; made: number };
export type Slide = {
  id: string;
  doc: string;
  deck: string;
  created: number;
  deleted: boolean;
  bg: Background;
  title: string;
  notes: string;
  boxes: Box[];
  images: SlideImage[];
  /** hash -> device addresses that reported holding its bytes. */
  holders: Record<string, string[]>;
};

const obj = (v: unknown) =>
  (v && typeof v === 'object' && !Array.isArray(v) ? v : {}) as Record<string, unknown>;
const num = (v: unknown, d = 0) => (typeof v === 'number' && Number.isFinite(v) ? v : d);
const str = (v: unknown) => (typeof v === 'string' ? v : '');

/** A sort key from another device, or null if it is not a valid orderBetween key. */
export const parseKey = (v: unknown) =>
  typeof v === 'string' && v.length <= 64 && /^[0-9A-Za-z]+$/.test(v) && !v.endsWith('0') ? v : null;

export function parseDeck(id: string, json: unknown): { meta: DeckMeta; order: Record<string, string> } {
  const root = obj(json),
    meta = obj(root.meta),
    order: Record<string, string> = {};
  for (const [slide, key] of Object.entries(obj(root.order))) {
    const k = parseKey(key);
    if (isId(slide) && k) order[slide] = k;
  }
  return {
    meta: {
      id,
      title: str(root.title).slice(0, DECK_TITLE_MAX * 2),
      created: num(meta.created),
      edited: num(meta.edited, num(meta.created)),
      trashed: meta.trashed === true,
    },
    order,
  };
}

/** One slide from its document JSON. Unknown schema versions are skipped. */
export function parseSlide(deck: string, id: string, json: unknown): Slide | null {
  const root = obj(json),
    meta = obj(root.meta);
  if (meta.v !== undefined && meta.v !== SCHEMA) return null;
  const boxDel = obj(root.box_del),
    made = obj(root.box_made),
    boxes: Box[] = [];
  for (const [bid, pos] of Object.entries(obj(root.box))) {
    const rect = parseRect(pos);
    if (!isId(bid) || !rect || boxDel[bid] !== undefined) continue;
    boxes.push({ id: bid, rect, text: str(root[boxText(bid)]), made: num(made[bid]) });
  }
  boxes.sort((a, b) => a.made - b.made || (a.id < b.id ? -1 : 1));
  const imgDel = obj(root.img_del),
    imgMade = obj(root.img_made),
    imgPos = obj(root.img_pos),
    images: SlideImage[] = [];
  for (const [iid, value] of Object.entries(obj(root.img))) {
    const ref = parseRef(value);
    if (!isId(iid) || !ref || imgDel[iid] !== undefined) continue;
    images.push({ id: iid, ref, rect: parseRect(imgPos[iid]) ?? fitRect(16 / 9), made: num(imgMade[iid]) });
  }
  images.sort((a, b) => a.made - b.made || (a.id < b.id ? -1 : 1));
  const holders: Record<string, string[]> = {};
  for (const key of Object.keys(obj(root.holders))) {
    const at = key.indexOf('@');
    const hash = key.slice(0, at),
      address = key.slice(at + 1);
    if (at !== 64 || !HASH.test(hash) || !address) continue;
    (holders[hash] ??= []).push(address);
  }
  for (const list of Object.values(holders)) list.sort();
  return {
    id,
    doc: slideDoc(deck, id),
    deck,
    created: num(meta.created),
    deleted: meta.deleted === true,
    bg: isBackground(meta.bg) ? meta.bg : 'paper',
    title: str(root.title),
    notes: str(root.notes),
    boxes,
    images,
    holders,
  };
}

/**
 * The visible slides in deck order: sorted by (order key, slide ID). A slide
 * whose key has not arrived yet goes last, by creation time. Deleted slides
 * are left out. `waiting` counts keys whose slide document has not arrived.
 */
export function composeSlides(order: Record<string, string>, slides: Iterable<Slide>) {
  const keyed: { slide: Slide; key: string }[] = [];
  const loose: Slide[] = [];
  const present = new Set<string>();
  for (const s of slides) {
    present.add(s.id);
    if (s.deleted) continue;
    const key = order[s.id];
    if (key) keyed.push({ slide: s, key });
    else loose.push(s);
  }
  keyed.sort((a, b) =>
    a.key < b.key ? -1 : a.key > b.key ? 1 : a.slide.id < b.slide.id ? -1 : a.slide.id > b.slide.id ? 1 : 0,
  );
  loose.sort((a, b) => a.created - b.created || (a.id < b.id ? -1 : 1));
  const waiting = Object.keys(order).filter((id) => !present.has(id)).length;
  return {
    slides: [...keyed.map((k) => k.slide), ...loose],
    keys: keyed.map((k) => ({ id: k.slide.id, key: k.key })),
    waiting,
  };
}

export const deckTitle = (d: Pick<DeckMeta, 'title'> | null | undefined) => d?.title.trim() || 'Untitled deck';
export const slideTitle = (s: Pick<Slide, 'title'> | null | undefined) => s?.title.trim() || 'Untitled slide';
