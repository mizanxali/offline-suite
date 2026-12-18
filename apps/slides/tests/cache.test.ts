// Image availability through `files.has` and eviction of images no slide uses
// (`shared/cache.ts`, with the shared rule in Drive's `retention.ts`). Fixture
// tests use createTestWorkspace (one device, no networking). The last test
// uses real SDK replicas, where an image removal replicates and both devices
// free their copies.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createTestWorkspace } from '@suite/workspace/testing';
import { createReplicas } from '@suite/workspace/replicas';
import { AssetTracker, exampleAsset } from '../shared/assets';
import { SlideImageCache } from '../shared/cache';
import {
  addSlide,
  createDeck,
  deleteDeckForever,
  deleteSlide,
  insertImage,
  readSlides,
  recordHolder,
  removeImage,
  trashDeck,
} from '../shared/deck';
import { slideCacheUse } from '../shared/export';
import { orderBetween } from '@suite/workspace';
import { importFile } from '../../drive/shared/drive';

async function fixture() {
  const w = await createTestWorkspace();
  return { w, space: w.snapshot().space! };
}

test('fixture: a missing image is known from has without reading the cache', async () => {
  const { w, space } = await fixture();
  try {
    let reads = 0;
    const files = {
      has: w.files.has.bind(w.files),
      read: async (h: string) => {
        reads++;
        return w.files.read(h);
      },
      request: w.files.request.bind(w.files),
    } as unknown as typeof w.files;
    const t = new AssetTracker({ files, onEvent: w.onEvent, snapshot: w.snapshot }, space, { tickMs: 0, auto: false });
    t.start();
    const missing = { hash: 'd'.repeat(64), size: 10, name: 'm.png', mime: 'image/png' };
    t.watch([{ ref: missing, holders: [] }]);
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(t.status(missing.hash).status, 'missing');
    assert.equal(reads, 0);
    // Present bytes are still read and verified before they count as local.
    const asset = await exampleAsset(w.files, 'amber');
    t.watch([{ ref: asset, holders: [] }]);
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(t.status(asset.hash).status, 'local');
    assert.equal(reads, 1);
    // Evicted behind the tracker's back: the next read says so.
    await w.files.evict(asset.hash);
    assert.equal(await t.read(asset.hash), null);
    assert.equal(t.status(asset.hash).status, 'missing');
    t.close();
  } finally {
    await w.close();
  }
});

test('fixture: an image is freed when no slide in any deck shows it; deleted slides and trashed decks keep theirs', async () => {
  const { w, space } = await fixture();
  try {
    const asset = await exampleAsset(w.files, 'sea');
    const { deck, slide: first } = await createDeck(w.data, space, 'One');
    const second = await addSlide(w.data, space, deck, orderBetween('a', null));
    const { deck: other } = await createDeck(w.data, space, 'Two');
    const slides = async (d: string) => readSlides(w.data, space, d);
    const s1 = (await slides(deck)).find((s) => s.id === first)!;
    const s2 = (await slides(deck)).find((s) => s.id === second)!;
    const o1 = (await slides(other))[0];
    const i1 = await insertImage(w.data, space, s1, asset);
    const i2 = await insertImage(w.data, space, s2, asset);
    const i3 = await insertImage(w.data, space, o1, asset);
    const use = await slideCacheUse(w.data, space, 'test-device', [asset.hash]);
    assert.deepEqual(use.get(asset.hash), { referenced: true, keepHere: true, holders: ['test-device'] });

    const cache = new SlideImageCache(w, space);
    await cache.start();
    // Removed from one slide: two others still show it.
    await removeImage(w.data, space, s1, i1);
    await cache.idle();
    assert.equal(await w.files.has(asset.hash), true);
    // A deleted slide is restorable, and a trashed deck too: both keep the image.
    await deleteSlide(w.data, space, s2);
    await trashDeck(w.data, space, other);
    await cache.idle();
    assert.equal((await cache.release([asset.hash]))[0].evict, false);
    assert.equal(await w.files.has(asset.hash), true);
    // The trashed deck goes for good, and the image leaves the deleted slide.
    await deleteDeckForever(w.data, space, other);
    await cache.idle();
    assert.equal(await w.files.has(asset.hash), true);
    await removeImage(w.data, space, s2, i2);
    await cache.idle();
    assert.equal(await w.files.has(asset.hash), false, 'no slide shows it any more');
    assert.deepEqual((await slides(deck)).flatMap((s) => s.holders[asset.hash] ?? []), []);
    void i3;
    cache.close();
  } finally {
    await w.close();
  }
});

test('fixture: a removal made while Slides was closed is freed at the next start; Drive can still keep the bytes', async () => {
  const { w, space } = await fixture();
  try {
    const a = await exampleAsset(w.files, 'amber');
    const b = await exampleAsset(w.files, 'sea');
    // The same bytes as `b` are also a Drive file this device holds the only copy of.
    await importFile(w, space, { bytes: (await w.files.read(b.hash))!, name: 'Sea.png' });
    const { deck } = await createDeck(w.data, space, 'Closed');
    const s = (await readSlides(w.data, space, deck))[0];
    const ia = await insertImage(w.data, space, s, a);
    const ib = await insertImage(w.data, space, s, b);
    await recordHolder(w.data, space, [s], a.hash, 'test-device');
    // No cache running: the removals leave this device's holder records behind.
    await removeImage(w.data, space, s, ia);
    await removeImage(w.data, space, s, ib);
    const cache = new SlideImageCache(w, space);
    await cache.start();
    assert.equal(await w.files.has(a.hash), false);
    assert.equal(await w.files.has(b.hash), true, 'Drive still points at it and no other device has it');
    cache.close();
  } finally {
    await w.close();
  }
});

test('real SDK: removing an image on the Mac frees it on both devices', async () => {
  const net = await createReplicas({ names: ['mac', 'phone'] });
  const [mac, phone] = net.workspaces;
  const [, phoneAddr] = net.addresses;
  const space = net.space!;
  const macCache = new SlideImageCache(mac, space);
  const phoneCache = new SlideImageCache(phone, space);
  const tracker = new AssetTracker(phone, space, { tickMs: 0 });
  try {
    await macCache.start();
    await phoneCache.start();
    tracker.start();
    const asset = await exampleAsset(mac.files, 'amber');
    const { deck } = await createDeck(mac.data, space, 'Shared');
    const s = (await readSlides(mac.data, space, deck))[0];
    const image = await insertImage(mac.data, space, s, asset);
    await net.converge({ prefix: 'slides.' });

    // The phone fetches it from the Mac and records itself as a holder.
    const onPhone = (await readSlides(phone.data, space, deck))[0];
    tracker.watch([{ ref: onPhone.images[0].ref, holders: onPhone.holders[asset.hash] ?? [] }]);
    await net.waitFor(() => tracker.status(asset.hash).status === 'local', 'phone copy');
    await recordHolder(phone.data, space, [onPhone], asset.hash, phoneAddr);
    await net.converge({ prefix: 'slides.' });
    assert.equal((await readSlides(mac.data, space, deck))[0].holders[asset.hash].length, 2);

    await removeImage(mac.data, space, s, image);
    await net.waitFor(async () => !(await mac.files.has(asset.hash)) && !(await phone.files.has(asset.hash)), 'both copies freed');
    await macCache.idle();
    await phoneCache.idle();
    await net.converge({ prefix: 'slides.' });
    assert.deepEqual((await readSlides(mac.data, space, deck))[0].holders[asset.hash] ?? [], []);
  } finally {
    tracker.close();
    macCache.close();
    phoneCache.close();
    await net.close();
  }
});
