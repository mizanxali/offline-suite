// Pure logic and in-memory fixture tests (createTestWorkspace: one device, no
// networking, merging or persistence). Merges, ephemeral delivery, transfers
// and restarts are covered by tests/sync.test.ts on the real SDK engine.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { inflateSync } from 'node:zlib';
import { createTestWorkspace } from '@suite/workspace/testing';
import { listDocsByPrefix, orderBetween } from '@suite/workspace';
import { crc32, encodePng, matches, sha256, sha256Sync, sniffImage } from '../shared/bytes';
import { AssetTracker, describe as describeAsset, exampleAsset, exampleBytes, importImage } from '../shared/assets';
import { createDeck, editText, listDecks, placement, readSlides, trashDeck } from '../shared/deck';
import {
  BOX_MAX,
  SLIDE_H,
  SLIDE_W,
  TITLE_MAX,
  clampRect,
  composeSlides,
  deckDoc,
  fitRect,
  parseAsset,
  parseRect,
  parseRef,
  parseSlide,
  slideDoc,
  type Slide,
} from '../shared/schema';
import { DeckSession } from '../shared/session';

const hex = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');

async function fixture() {
  const w = await createTestWorkspace();
  const space = w.snapshot().space!;
  return { w, space };
}

test('SHA-256 matches Node for block-boundary lengths; PNG is valid and deterministic', async () => {
  for (const n of [0, 1, 55, 56, 63, 64, 65, 119, 120, 1000, 70_000]) {
    const b = Uint8Array.from({ length: n }, (_, i) => (i * 31 + 7) & 0xff);
    assert.equal(sha256Sync(b), hex(b), `length ${n}`);
    assert.equal(await sha256(b), hex(b));
  }
  assert.equal(sha256Sync(new TextEncoder().encode('abc')), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');

  const png = exampleBytes('amber');
  assert.equal(sniffImage(png), 'image/png');
  assert.deepEqual(exampleBytes('amber'), png, 'same bytes every time, so every device gets the same hash');
  assert.notEqual(hex(exampleBytes('sea')), hex(png));
  // Walk the chunks: CRCs are right and IDAT inflates to the raw scanlines.
  const view = new DataView(png.buffer, png.byteOffset);
  let o = 8;
  const types: string[] = [];
  let idat: Uint8Array | null = null;
  while (o < png.length) {
    const len = view.getUint32(o);
    const type = String.fromCharCode(...png.subarray(o + 4, o + 8));
    assert.equal(view.getUint32(o + 8 + len), crc32(png, o + 4, o + 8 + len), `${type} CRC`);
    if (type === 'IDAT') idat = png.subarray(o + 8, o + 8 + len);
    types.push(type);
    o += 12 + len;
  }
  assert.deepEqual(types, ['IHDR', 'IDAT', 'IEND']);
  assert.equal(inflateSync(idat!).length, 90 * (1 + 160 * 3));
  // A multi-block image (more than 65535 raw bytes) also inflates.
  const big = encodePng(200, 200, () => [1, 2, 3]);
  assert.equal(sniffImage(big), 'image/png');
  assert.ok(await matches(big, { hash: hex(big), size: big.length }));
  assert.equal(await matches(big, { hash: hex(big), size: big.length - 1 }), false);
  assert.equal(sniffImage(new TextEncoder().encode('<html>')), null);
});

test('geometry: rectangles stay inside the slide; fitted images keep their aspect', () => {
  assert.deepEqual(clampRect({ x: -50, y: 880, w: 5, h: 100 }), { x: 0, y: SLIDE_H - 100, w: 40, h: 100 });
  assert.deepEqual(clampRect({ x: 10, y: 10, w: 9999, h: 9999 }), { x: 0, y: 0, w: SLIDE_W, h: SLIDE_H });
  assert.deepEqual(parseRect('10,20,300,200'), { x: 10, y: 20, w: 300, h: 200 });
  assert.equal(parseRect('1,2,3'), null);
  assert.equal(parseRect('a,b,c,d'), null);
  assert.equal(parseRect(42), null);
  const r = fitRect(1, { x: 0, y: 0, w: 1600, h: 900 });
  assert.deepEqual(r, { x: 350, y: 0, w: 900, h: 900 });
});

test('assets: contract validation and stored references', () => {
  const asset = { hash: 'a'.repeat(64), size: 1200, mime: 'image/jpeg', name: 'IMG_1.jpg', holder: 'off1abc' };
  assert.deepEqual(parseAsset(asset), { asset });
  assert.ok('reason' in parseAsset({ ...asset, mime: 'application/pdf' }));
  assert.ok('reason' in parseAsset({ ...asset, hash: 'XYZ' }));
  assert.ok('reason' in parseAsset({ ...asset, size: 9 * 1024 * 1024 }));
  assert.ok('reason' in parseAsset({ ...asset, holder: '' }));
  assert.deepEqual(parseRef({ hash: 'b'.repeat(64), size: 5, name: '../../etc\u0000', mime: 'text/html' }), {
    hash: 'b'.repeat(64),
    size: 5,
    name: '.. .. etc',
    mime: 'image/*',
  });
  assert.equal(parseRef({ hash: 'b'.repeat(64), size: 0 }), null);
});

test('order: keys between neighbours, renumbering on collisions, ties broken by ID', () => {
  const k1 = orderBetween(null, null),
    k2 = orderBetween(k1, null),
    k3 = orderBetween(k2, null);
  const list = [
    { id: 'aaaaaa', key: k1 },
    { id: 'bbbbbb', key: k2 },
    { id: 'cccccc', key: k3 },
  ];
  // Move c to the front: one new key, smaller than a's.
  const front = placement(list, 'cccccc', 0);
  assert.deepEqual(Object.keys(front), ['cccccc']);
  assert.ok(front.cccccc < k1);
  // Move a to the end.
  const end = placement(list, 'aaaaaa', 2);
  assert.ok(end.aaaaaa > k3);
  // Two devices picked the same key offline: renumber so the move still lands.
  const clash = [
    { id: 'aaaaaa', key: k1 },
    { id: 'bbbbbb', key: k2 },
    { id: 'dddddd', key: k2 },
    { id: 'cccccc', key: k3 },
  ];
  const fixed = placement(clash, 'cccccc', 2);
  const keyOf = (id: string) => fixed[id] ?? clash.find((c) => c.id === id)!.key;
  const order = ['aaaaaa', 'bbbbbb', 'cccccc', 'dddddd'].sort((x, y) => (keyOf(x) < keyOf(y) ? -1 : 1));
  assert.deepEqual(order, ['aaaaaa', 'bbbbbb', 'cccccc', 'dddddd']);

  // compose: equal keys sort by ID; a slide without a key goes last; deleted slides are hidden;
  // keys whose documents have not arrived are counted.
  const slide = (id: string, extra: Partial<Slide> = {}) => ({ ...parseSlide('deckaaa', id, { meta: { v: 1 } })!, ...extra });
  const out = composeSlides({ zzzzzz: 'V', yyyyyy: 'V', xxxxxx: 'A', gone11: 'B', later1: 'k' }, [
    slide('zzzzzz'),
    slide('yyyyyy'),
    slide('xxxxxx', { deleted: true }),
    slide('loose1', { created: 5 }),
    slide('gone11'),
  ]);
  assert.deepEqual(
    out.slides.map((s) => s.id),
    ['gone11', 'yyyyyy', 'zzzzzz', 'loose1'],
  );
  assert.equal(out.waiting, 1);
});

test('text: edits rebase past concurrent changes and respect the cap', async () => {
  const { w, space } = await fixture();
  const doc = slideDoc('deckaaa', 'slide01');
  await w.data.textInsert(space, doc, 'title', 0, 'Quarterly plan');
  // The person saw "Quarterly plan" and typed " 🚀" at the end, but another
  // edit put "Draft: " at the front first.
  await w.data.textInsert(space, doc, 'title', 0, 'Draft: ');
  const merged = await editText(w.data, space, doc, 'title', 'Quarterly plan', 'Quarterly plan 🚀', TITLE_MAX);
  assert.equal(merged, 'Draft: Quarterly plan 🚀');
  const long = 'x'.repeat(BOX_MAX + 50);
  assert.equal((await editText(w.data, space, doc, 'b.box', '', long, BOX_MAX)).length, BOX_MAX);
  await w.close();
});

test('deck session: create, add, move, duplicate, delete and restore slides; flush throttled typing', async () => {
  const { w, space } = await fixture();
  const { deck, slide: first } = await createDeck(w.data, space, 'Launch');
  assert.deepEqual(
    (await listDecks(w.data, space)).map((d) => d.title),
    ['Launch'],
  );
  const s = new DeckSession(w, space, deck, { flushMs: 10 });
  await s.open();
  assert.equal(s.meta?.title, 'Launch');
  assert.deepEqual(s.slides.map((x) => x.id), [first]);
  assert.equal(s.slides[0].title, 'Launch');

  const b = (await s.addSlide(first, { title: 'Problem' }))!;
  const c = (await s.addSlide(b, { title: 'Plan' }))!;
  const a2 = (await s.addSlide(first, { title: 'Agenda' }))!;
  assert.deepEqual(s.slides.map((x) => x.title), ['Launch', 'Agenda', 'Problem', 'Plan']);
  assert.equal(s.slide(b)!.boxes.length, 1, 'a new slide gets a body box');

  await s.moveSlide(c, 0);
  assert.deepEqual(s.slides.map((x) => x.title), ['Plan', 'Launch', 'Agenda', 'Problem']);
  await s.moveSlide(c, 3);
  assert.deepEqual(s.slides.map((x) => x.title), ['Launch', 'Agenda', 'Problem', 'Plan']);

  const copy = (await s.duplicate(b))!;
  assert.deepEqual(s.slides.map((x) => x.title), ['Launch', 'Agenda', 'Problem', 'Problem', 'Plan']);
  assert.notEqual(copy, b);

  await s.deleteSlide(a2);
  assert.deepEqual(s.slides.map((x) => x.title), ['Launch', 'Problem', 'Problem', 'Plan']);
  assert.deepEqual(s.deleted().map((x) => x.id), [a2]);
  await s.restoreSlide(a2);
  assert.deepEqual(s.slides.map((x) => x.title), ['Launch', 'Agenda', 'Problem', 'Problem', 'Plan']);

  // Typing is throttled: the store has the text at once, the flush follows.
  let flushed = 0;
  const off = w.onEvent((e) => {
    if (e.type === 'data_changed' && e.doc_id === slideDoc(deck, b)) flushed++;
  });
  await s.editText(b, 'title', 'Problem', 'Problem today');
  await s.editText(b, 'title', 'Problem today', 'Problem today!');
  assert.equal(flushed, 0);
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(flushed, 1, 'one flush per burst of typing');
  assert.equal(s.slide(b)!.title, 'Problem today!');
  await s.editText(b, 'notes', '', 'Say the number slowly.');
  await s.editText(b, { box: s.slide(b)!.boxes[0].id }, '', 'Teams lose a day a week');
  await s.close();
  off();

  const again = new DeckSession(w, space, deck);
  await again.open();
  const reopened = again.slide(b)!;
  assert.equal(reopened.notes, 'Say the number slowly.');
  assert.equal(reopened.boxes[0].text, 'Teams lose a day a week');
  await again.close();

  await trashDeck(w.data, space, deck);
  assert.deepEqual(await listDecks(w.data, space), []);
  assert.equal((await listDecks(w.data, space, true)).length, 1);
  // Reading slides creates no empty copies of documents that do not exist.
  const before = await listDocsByPrefix(w.data, space, 'slides.');
  await readSlides(w.data, space, 'nosuchdeck');
  const s2 = new DeckSession(w, space, 'nosuchdeck');
  await s2.open();
  await s2.close();
  assert.deepEqual(await listDocsByPrefix(w.data, space, 'slides.'), before);
  assert.ok(before.includes(deckDoc(deck)));
  await w.close();
});

test('boxes and images: add, move, delete; example and imported images are verified local assets', async () => {
  const { w, space } = await fixture();
  const { deck, slide } = await createDeck(w.data, space, 'Pictures');
  const s = new DeckSession(w, space, deck);
  await s.open();
  const box = (await s.addBox(slide, { x: 100, y: 300, w: 600, h: 200 }, 'Caption'))!;
  await s.moveBox(slide, box, { x: 900, y: 600, w: 600, h: 200 });
  assert.deepEqual(s.slide(slide)!.boxes.find((x) => x.id === box)!.rect, { x: 900, y: 600, w: 600, h: 200 });

  const asset = await exampleAsset(w.files, 'sea');
  assert.match(asset.name, /\(sample\)/, 'example records are labelled');
  assert.equal(asset.holder, w.snapshot().address);
  const img = (await s.insertImage(slide, asset))!;
  const shown = s.slide(slide)!;
  assert.equal(shown.images.length, 1);
  assert.deepEqual(shown.images[0].ref, { hash: asset.hash, size: asset.size, name: asset.name, mime: 'image/png' });
  assert.deepEqual(shown.holders[asset.hash], [asset.holder]);
  assert.deepEqual(s.imageRefs(), [{ ref: shown.images[0].ref, holders: [asset.holder] }]);

  const tracker = new AssetTracker(w, space, { tickMs: 0 });
  tracker.start();
  tracker.watch(s.imageRefs());
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(tracker.status(asset.hash), { status: 'local', mime: 'image/png' });
  assert.equal(describeAsset(tracker.status(asset.hash)), 'On this device · verified');
  assert.deepEqual(await tracker.read(asset.hash), exampleBytes('sea'));

  await assert.rejects(importImage(w.files, new TextEncoder().encode('not an image'), 'x.png'), /PNG, JPEG/);
  await s.moveImage(slide, img, { x: 0, y: 0, w: 320, h: 180 });
  await s.removeImage(slide, img);
  await s.deleteBox(slide, box);
  assert.equal(s.slide(slide)!.images.length, 0);
  assert.equal(s.slide(slide)!.boxes.some((b) => b.id === box), false);
  tracker.close();
  await s.close();
  await w.close();
});

test('asset tracker: missing bytes, bytes that do not match their hash, and a holder that is not linked', async () => {
  const { w, space } = await fixture();
  const good = exampleBytes('amber');
  const ref = { hash: hex(good), size: good.length, name: 'x.png', mime: 'image/png' };
  // A cache that returns other bytes under this hash, as after corruption.
  const files = {
    has: async (h: string) => h === ref.hash,
    read: async (h: string) => (h === ref.hash ? exampleBytes('sea') : null),
    request: (...a: Parameters<typeof w.files.request>) => w.files.request(...a),
  } as unknown as typeof w.files;
  const host = { files, onEvent: w.onEvent, snapshot: w.snapshot };
  const t = new AssetTracker(host, space, { tickMs: 0 });
  t.start();
  t.watch([{ ref, holders: ['off1stranger'] }]);
  await new Promise((r) => setTimeout(r, 10));
  const st = t.status(ref.hash);
  assert.equal(st.status, 'missing');
  assert.equal(describeAsset(st), 'Missing: the bytes did not match their hash');
  assert.equal(await t.read(ref.hash), null);
  // A hash nobody local holds, recorded only by an unlinked device.
  const other = { hash: 'c'.repeat(64), size: 10, name: 'y.png', mime: 'image/png' };
  t.watch([{ ref: other, holders: ['off1stranger'] }]);
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(t.status(other.hash), { status: 'missing', reason: 'no_holder', holders: [] });
  await t.request(other.hash);
  assert.deepEqual(t.status(other.hash), { status: 'missing', reason: 'no_holder', holders: [] });
  t.close();
  await w.close();
});

test('Hermes path: verification works without crypto.subtle; a restarted tracker still answers', async () => {
  const desc = Object.getOwnPropertyDescriptor(globalThis, 'crypto')!;
  const bytes = exampleBytes('amber');
  Object.defineProperty(globalThis, 'crypto', { value: {}, configurable: true, writable: true });
  try {
    assert.equal((globalThis as { crypto?: { subtle?: unknown } }).crypto?.subtle, undefined);
    assert.equal(await sha256(bytes), hex(bytes));
    assert.ok(await matches(bytes, { hash: hex(bytes), size: bytes.length }));
  } finally {
    Object.defineProperty(globalThis, 'crypto', desc);
  }

  // React StrictMode mounts, unmounts and mounts again: start, close, start.
  const { w, space } = await fixture();
  const asset = await exampleAsset(w.files, 'amber');
  const t = new AssetTracker(w, space, { tickMs: 0 });
  let seen = 0;
  t.subscribe(() => seen++);
  t.start();
  t.close();
  t.start();
  t.watch([{ ref: { hash: asset.hash, size: asset.size, name: asset.name, mime: asset.mime }, holders: [asset.holder] }]);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(t.status(asset.hash).status, 'local');
  assert.ok(seen >= 2, 'subscribers are still told about changes');
  t.close();
  await w.close();
});
