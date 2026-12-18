import type { Asset } from '@suite/contracts';
import { hasDoc, listDocsByPrefix, orderBetween, textEdit, type Documents } from '@suite/workspace';
import {
  BODY_RECT,
  DECK_PREFIX,
  IMAGE_RECT,
  DECK_TITLE_MAX,
  MAX_BOXES,
  MAX_IMAGES,
  SCHEMA,
  SLIDE_PREFIX,
  boxText,
  cleanName,
  deckDoc,
  deckOf,
  encodeRect,
  fitRect,
  newId,
  parseDeck,
  parseSlide,
  slideDoc,
  slideOf,
  slideIds,
  slidePrefix,
  type Background,
  type DeckMeta,
  type Rect,
  type Slide,
} from './schema';

// Portable deck operations over the shared document API. Every structural
// write flushes before returning. Typing does not: DeckSession throttles it.

const int = (value: number) => ({ kind: 'int', value: Math.round(value) }) as const;
const bool = (value: boolean) => ({ kind: 'bool', value }) as const;
const text = (value: string) => ({ kind: 'text', value }) as const;

/** Reads a document this device holds, without creating an empty copy of one it does not. */
export async function readDoc(data: Documents, space: string, doc: string) {
  if (!(await hasDoc(data, space, doc))) return null;
  return data.docJson(space, doc);
}

// ---- Decks -------------------------------------------------------------------------

export async function listDecks(data: Documents, space: string, includeTrashed = false) {
  const decks: DeckMeta[] = [];
  for (const doc of await listDocsByPrefix(data, space, DECK_PREFIX)) {
    const id = deckOf(doc);
    if (!id) continue;
    const json = await data.docJson(space, doc).catch(() => null);
    if (!json) continue;
    const { meta } = parseDeck(id, json);
    if (includeTrashed || !meta.trashed) decks.push(meta);
  }
  return decks.sort((a, b) => b.edited - a.edited || (a.id < b.id ? -1 : 1));
}

export async function readDeck(data: Documents, space: string, deck: string) {
  const json = await readDoc(data, space, deckDoc(deck));
  return json ? parseDeck(deck, json) : null;
}

/**
 * Every slide this device holds in every deck, deleted slides and slides of
 * trashed decks included, read from the slide documents themselves (a slide
 * can arrive before its deck).
 */
export async function listAllSlides(data: Documents, space: string) {
  const out: Slide[] = [];
  for (const doc of await listDocsByPrefix(data, space, SLIDE_PREFIX)) {
    const ids = slideIds(doc);
    if (!ids) continue;
    const json = await data.docJson(space, doc).catch(() => null);
    if (!json) continue;
    const s = parseSlide(ids.deck, ids.slide, json);
    if (s) out.push(s);
  }
  return out;
}

/** Every slide document of a deck this device holds, including deleted ones. */
export async function readSlides(data: Documents, space: string, deck: string) {
  const out: Slide[] = [];
  for (const doc of await listDocsByPrefix(data, space, slidePrefix(deck))) {
    const id = slideOf(doc, deck);
    if (!id) continue;
    const s = parseSlide(deck, id, await data.docJson(space, doc).catch(() => null));
    if (s) out.push(s);
  }
  return out;
}

/** Creates a deck with a first slide. Returns both IDs. */
export async function createDeck(data: Documents, space: string, title = '', now = Date.now()) {
  const deck = newId(now);
  const doc = deckDoc(deck);
  await data.createDoc(space, doc);
  await data.mapSet(space, doc, 'meta', 'v', int(SCHEMA));
  await data.mapSet(space, doc, 'meta', 'created', int(now));
  await data.mapSet(space, doc, 'meta', 'edited', int(now));
  const t = title.trim().slice(0, DECK_TITLE_MAX);
  if (t) await data.textInsert(space, doc, 'title', 0, t);
  await data.flush(space, doc);
  const slide = await addSlide(data, space, deck, orderBetween(null, null), { title: t, body: false, now });
  return { deck, slide };
}

export async function touchDeck(data: Documents, space: string, deck: string, now = Date.now()) {
  const doc = deckDoc(deck);
  if (!(await hasDoc(data, space, doc))) return;
  await data.mapSet(space, doc, 'meta', 'edited', int(now));
  await data.flush(space, doc);
}

/**
 * Removes a deck and every slide document of it from every device, for good.
 * The screens do not offer it yet: Delete uses `trashDeck`. A concurrent edit
 * on another device revives the documents it touched, as `removeDoc` does.
 * Images the deck used are freed by `SlideImageCache` when the removals
 * arrive, unless something else still uses them.
 */
export async function deleteDeckForever(data: Documents, space: string, deck: string) {
  for (const doc of await listDocsByPrefix(data, space, slidePrefix(deck))) await data.removeDoc(space, doc);
  if (await hasDoc(data, space, deckDoc(deck))) await data.removeDoc(space, deckDoc(deck));
}

/** A trashed flag rather than removeDoc, so a concurrent edit cannot revive it. */
export async function trashDeck(data: Documents, space: string, deck: string, trashed = true) {
  const doc = deckDoc(deck);
  await data.mapSet(space, doc, 'meta', 'trashed', bool(trashed));
  await data.flush(space, doc);
}

// ---- Slides --------------------------------------------------------------------------

export type NewSlide = { title?: string; body?: boolean | string; bg?: Background; now?: number; id?: string };

/**
 * Writes a new slide document, then its order key. A peer that receives the
 * key before the document shows "waiting for 1 slide" until it arrives.
 */
export async function addSlide(data: Documents, space: string, deck: string, key: string, opts: NewSlide = {}) {
  const now = opts.now ?? Date.now();
  const id = opts.id ?? newId(now);
  const doc = slideDoc(deck, id);
  await data.createDoc(space, doc);
  await data.mapSet(space, doc, 'meta', 'v', int(SCHEMA));
  await data.mapSet(space, doc, 'meta', 'deck', text(deck));
  await data.mapSet(space, doc, 'meta', 'created', int(now));
  if (opts.bg) await data.mapSet(space, doc, 'meta', 'bg', text(opts.bg));
  if (opts.title) await data.textInsert(space, doc, 'title', 0, opts.title);
  if (opts.body !== false) {
    const box = newId(now);
    await data.mapSet(space, doc, 'box', box, text(encodeRect(BODY_RECT)));
    await data.mapSet(space, doc, 'box_made', box, int(now));
    if (typeof opts.body === 'string' && opts.body) await data.textInsert(space, doc, boxText(box), 0, opts.body);
  }
  await data.flush(space, doc);
  await setOrder(data, space, deck, { [id]: key }, now);
  return id;
}

/** Writes order keys (one map key per slide) and marks the deck edited. */
export async function setOrder(
  data: Documents,
  space: string,
  deck: string,
  keys: Record<string, string>,
  now = Date.now(),
) {
  const doc = deckDoc(deck);
  for (const [id, key] of Object.entries(keys)) await data.mapSet(space, doc, 'order', id, text(key));
  await data.mapSet(space, doc, 'meta', 'edited', int(now));
  await data.flush(space, doc);
}

type Placed = { id: string; key: string | null };
/**
 * Where to put slide `id` so it lands at `index` among the other slides
 * (`ordered` is the current visible order, with keys). Usually one new key
 * between the neighbours. When the neighbours share a key (two devices picked
 * the same one offline) or a neighbour has none yet, every slide gets a fresh
 * key in the order shown, so the move still lands where it was dropped.
 */
export function placement(ordered: Placed[], id: string, index: number): Record<string, string> {
  const rest = ordered.filter((s) => s.id !== id);
  const i = Math.max(0, Math.min(index, rest.length));
  const prev = rest[i - 1],
    next = rest[i];
  const before = prev ? prev.key : null,
    after = next ? next.key : null;
  const broken = (prev && !before) || (next && !after) || (before !== null && after !== null && before >= after);
  if (!broken) return { [id]: orderBetween(before, after) };
  const list = [...rest];
  list.splice(i, 0, { id, key: null });
  const out: Record<string, string> = {};
  let k: string | null = null;
  for (const s of list) {
    k = orderBetween(k, null);
    if (s.key !== k) out[s.id] = k;
  }
  return out;
}

export async function moveSlide(
  data: Documents,
  space: string,
  deck: string,
  ordered: Placed[],
  id: string,
  index: number,
  now = Date.now(),
) {
  await setOrder(data, space, deck, placement(ordered, id, index), now);
}

/**
 * Deleting sets a flag on the slide itself. The order key stays, so a
 * concurrent move on another device cannot bring the slide back, and an
 * edit to its text merges into a slide that stays deleted.
 */
export async function deleteSlide(data: Documents, space: string, slide: Pick<Slide, 'deck' | 'doc'>, deleted = true) {
  await data.mapSet(space, slide.doc, 'meta', 'deleted', bool(deleted));
  await data.flush(space, slide.doc);
  await touchDeck(data, space, slide.deck);
}

export async function setBackground(data: Documents, space: string, slide: Pick<Slide, 'doc'>, bg: Background) {
  await data.mapSet(space, slide.doc, 'meta', 'bg', text(bg));
  await data.flush(space, slide.doc);
}

/** Copies a slide's visible content into a new slide placed right after it. */
export async function duplicateSlide(
  data: Documents,
  space: string,
  slide: Slide,
  key: string,
  now = Date.now(),
) {
  const id = await addSlide(data, space, slide.deck, key, { title: slide.title, body: false, bg: slide.bg, now });
  const doc = slideDoc(slide.deck, id);
  for (const b of slide.boxes) {
    const box = newId(now);
    await data.mapSet(space, doc, 'box', box, text(encodeRect(b.rect)));
    await data.mapSet(space, doc, 'box_made', box, int(b.made || now));
    if (b.text) await data.textInsert(space, doc, boxText(box), 0, b.text);
  }
  for (const img of slide.images) {
    const iid = newId(now);
    await data.mapSet(space, doc, 'img', iid, { kind: 'attachment', ...img.ref });
    await data.mapSet(space, doc, 'img_pos', iid, text(encodeRect(img.rect)));
    await data.mapSet(space, doc, 'img_made', iid, int(img.made || now));
    for (const h of slide.holders[img.ref.hash] ?? [])
      await data.mapSet(space, doc, 'holders', `${img.ref.hash}@${h}`, int(now));
  }
  if (slide.notes) await data.textInsert(space, doc, 'notes', 0, slide.notes);
  await data.flush(space, doc);
  return id;
}

// ---- Text boxes and images -------------------------------------------------------

export async function addBox(data: Documents, space: string, slide: Slide, rect: Rect, body = '', now = Date.now()) {
  if (slide.boxes.length >= MAX_BOXES) throw Error(`A slide holds up to ${MAX_BOXES} text boxes.`);
  const id = newId(now);
  await data.mapSet(space, slide.doc, 'box', id, text(encodeRect(rect)));
  await data.mapSet(space, slide.doc, 'box_made', id, int(now));
  if (body) await data.textInsert(space, slide.doc, boxText(id), 0, body);
  await data.flush(space, slide.doc);
  return id;
}

export async function moveBox(data: Documents, space: string, slide: Pick<Slide, 'doc'>, box: string, rect: Rect) {
  await data.mapSet(space, slide.doc, 'box', box, text(encodeRect(rect)));
  await data.flush(space, slide.doc);
}

/** A tombstone, so a concurrent edit to the box's text cannot bring it back. */
export async function deleteBox(data: Documents, space: string, slide: Pick<Slide, 'doc'>, box: string, now = Date.now()) {
  await data.mapSet(space, slide.doc, 'box_del', box, int(now));
  await data.flush(space, slide.doc);
}

/**
 * Places an image asset (from Drive, Photos, a file or an example) on a
 * slide. Stores the attachment reference and records the holder the asset
 * named, so any linked device can fetch the bytes by hash.
 */
export async function insertImage(
  data: Documents,
  space: string,
  slide: Slide,
  asset: Asset,
  rect?: Rect,
  now = Date.now(),
) {
  if (slide.images.length >= MAX_IMAGES) throw Error(`A slide holds up to ${MAX_IMAGES} images.`);
  const id = newId(now);
  await data.mapSet(space, slide.doc, 'img', id, {
    kind: 'attachment',
    hash: asset.hash,
    size: asset.size,
    name: cleanName(asset.name),
    mime: asset.mime,
  });
  await data.mapSet(space, slide.doc, 'img_pos', id, text(encodeRect(rect ?? fitRect(16 / 9, IMAGE_RECT))));
  await data.mapSet(space, slide.doc, 'img_made', id, int(now));
  if (asset.holder) await data.mapSet(space, slide.doc, 'holders', `${asset.hash}@${asset.holder}`, int(now));
  await data.flush(space, slide.doc);
  return id;
}

export async function moveImage(data: Documents, space: string, slide: Pick<Slide, 'doc'>, image: string, rect: Rect) {
  await data.mapSet(space, slide.doc, 'img_pos', image, text(encodeRect(rect)));
  await data.flush(space, slide.doc);
}

export async function removeImage(
  data: Documents,
  space: string,
  slide: Pick<Slide, 'doc'>,
  image: string,
  now = Date.now(),
) {
  await data.mapSet(space, slide.doc, 'img_del', image, int(now));
  await data.flush(space, slide.doc);
}

/** Records that `address` holds the bytes for `hash`, on every slide that shows them. */
export async function recordHolder(
  data: Documents,
  space: string,
  slides: Slide[],
  hash: string,
  address: string,
  now = Date.now(),
) {
  const docs: string[] = [];
  for (const s of slides) {
    if (!s.images.some((i) => i.ref.hash === hash) || s.holders[hash]?.includes(address)) continue;
    await data.mapSet(space, s.doc, 'holders', `${hash}@${address}`, int(now));
    await data.flush(space, s.doc);
    docs.push(s.doc);
  }
  return docs;
}

/**
 * Withdraws `address`'s holder record for `hash` from every slide that lists
 * it, for example after the bytes were evicted. Used by Drive's `retention.ts`.
 */
export async function withdrawSlideHolder(data: Documents, space: string, address: string, hash: string) {
  for (const s of await listAllSlides(data, space)) {
    if (!s.holders[hash]?.includes(address)) continue;
    await data.mapDelete(space, s.doc, 'holders', `${hash}@${address}`);
    await data.flush(space, s.doc);
  }
}

// ---- Collaborative text ----------------------------------------------------------------

type Edit = { start: number; remove: number; insert: string };
/** Maps a local edit's range through a concurrent remote edit, both relative to one base. */
export function rebase(local: Edit, remote: Edit) {
  const added = Array.from(remote.insert).length;
  const rEnd = remote.start + remote.remove;
  const map = (p: number) => (p <= remote.start ? p : p >= rEnd ? p + added - remote.remove : remote.start + added);
  const start = map(local.start);
  const end = map(local.start + local.remove);
  return { start, remove: Math.max(0, end - start) };
}

/**
 * Applies the change from `before` (what the person last saw) to `after` on a
 * shared text collection as one delete and insert. If another device changed
 * the text since, the edit moves past that change instead of overwriting it.
 * Positions are code points, as in the SDK. Insertions past `max` are cut.
 * Does not flush. Returns the merged text.
 */
export async function editText(
  data: Documents,
  space: string,
  doc: string,
  name: string,
  before: string,
  after: string,
  max: number,
) {
  const current = (await hasDoc(data, space, doc)) ? await data.textValue(space, doc, name) : '';
  if (before === after) return current;
  const local = textEdit(before, after);
  const { start, remove } = current === before ? local : rebase(local, textEdit(before, current));
  const length = Array.from(current).length;
  const at = Math.min(start, length);
  const n = Math.min(remove, length - at);
  const room = Math.max(0, max - (length - n));
  const insert = Array.from(local.insert).slice(0, room).join('');
  if (n > 0) await data.textDelete(space, doc, name, at, n);
  if (insert) await data.textInsert(space, doc, name, at, insert);
  return data.textValue(space, doc, name);
}
