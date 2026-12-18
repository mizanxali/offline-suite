// Cache eviction and reference counting across apps (`shared/retention.ts`,
// `shared/cache.ts`). The first tests use the in-memory fixture
// (createTestWorkspace: one device, so no other device can hold a copy).
// The last ones use real SDK replicas (createReplicas), where another linked
// device can hold the bytes and holder records replicate.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createTestWorkspace } from '@suite/workspace/testing';
import { createReplicas } from '@suite/workspace/replicas';
import type { Workspace } from '@suite/workspace';
import { encodeText } from '../shared/bytes';
import { deleteForeverAndFree, setKeepHere } from '../shared/cache';
import { importFile, listEntries, readEntry, recordHolder, setKeep } from '../shared/drive';
import { driveCacheUse } from '../shared/export';
import {
  CACHE_CONSUMERS,
  decide,
  describeRelease,
  releaseBytes,
  type CacheConsumer,
  type HashUse,
} from '../shared/retention';
import { PREFIX } from '../shared/schema';
import { Transfers } from '../shared/transfers';
import { PhotoLibrary } from '../../photos/shared/library';
import { addPhoto, readPhoto, setKept } from '../../photos/shared/photos';
import { exampleAsset } from '../../slides/shared/assets';
import { SlideImageCache } from '../../slides/shared/cache';
import { createDeck, insertImage, readSlides, removeImage } from '../../slides/shared/deck';
import { addAttachment, createDraft, removeAttachment } from '../../mail/shared/store';

const pdf = (tag = '') =>
  encodeText(`%PDF-1.4\n1 0 obj<</Type/Catalog>>endobj\n% ${tag}\ntrailer<</Root 1 0 R>>\n%%EOF\n`);

const use = (o: Partial<HashUse> = {}): HashUse => ({ referenced: false, keepHere: false, holders: [], ...o });

test('the rule: wanted anywhere keeps, unknown keeps, the last copy stays, otherwise evict', () => {
  const h = 'a'.repeat(64);
  const net = { address: 'me', devices: ['me', 'mac'] };
  const only = (u: HashUse | null) => decide(h, [{ app: 'drive', use: use() }, { app: 'photos', use: u }], net);
  assert.deepEqual(only(use({ referenced: true, keepHere: true })), {
    hash: h,
    evict: false,
    why: 'wanted',
    by: ['photos'],
    holders: [],
  });
  assert.equal(only(null).why, 'unknown');
  // Referenced, and only this device (or an unlinked one) holds it: never evict.
  assert.equal(only(use({ referenced: true, holders: ['me'] })).why, 'last_copy');
  assert.equal(only(use({ referenced: true, holders: ['me', 'old-laptop'] })).why, 'last_copy');
  const elsewhere = only(use({ referenced: true, holders: ['mac', 'me'] }));
  assert.deepEqual(elsewhere, { hash: h, evict: true, why: 'held_elsewhere', holders: ['mac'] });
  assert.equal(only(use()).why, 'unreferenced');
  assert.equal(describeRelease({ ...elsewhere, freed: true }, () => 'The Mac'), 'Removed from this device. The Mac still has it.');
});

test('fixture: Keep on this device off never evicts the only copy; Delete forever frees it', async () => {
  const w = await createTestWorkspace();
  try {
    const space = w.snapshot().space!;
    const doc = await importFile(w, space, { bytes: pdf('only'), name: 'Only.pdf' });
    let e = (await readEntry(w.data, space, doc))!;
    const hash = e.current!.hash;
    await setKeepHere(w, space, e, true);
    e = (await readEntry(w.data, space, doc))!;
    assert.deepEqual(e.keep, ['test-device']);
    // While kept, Drive itself wants the bytes here.
    assert.equal((await driveCacheUse(w.data, space, 'test-device', [hash])).get(hash)!.keepHere, true);

    const off = await setKeepHere(w, space, e, false);
    assert.equal(off.releases[0].why, 'last_copy');
    assert.match(off.note!, /no other device has a copy/);
    assert.equal(await w.files.has(hash), true);
    e = (await readEntry(w.data, space, doc))!;
    assert.deepEqual(e.keep, []);
    assert.deepEqual(e.holders[hash], ['test-device'], 'the holder record stays with the bytes');

    // Trash keeps the record, so the bytes stay.
    const trashed = await releaseBytes(w, space, [hash]);
    assert.equal(trashed[0].why, 'last_copy');

    const gone = await deleteForeverAndFree(w, space, [e]);
    assert.deepEqual(gone, [{ hash, evict: true, why: 'unreferenced', holders: [], freed: true }]);
    assert.equal(await w.files.has(hash), false);
    assert.equal(await w.files.read(hash), null);
    // Evicting again is harmless and reports that nothing was here.
    assert.equal((await releaseBytes(w, space, [hash]))[0].freed, false);
  } finally {
    await w.close();
  }
});

test('fixture: one hash in Drive, Photos, Slides and Mail is freed only when the last app lets go', async () => {
  const w = await createTestWorkspace();
  try {
    const space = w.snapshot().space!;
    // Slides' example PNG: a real image, so Photos treats it as its own thumbnail.
    const asset = await exampleAsset(w.files, 'sea');
    const bytes = (await w.files.read(asset.hash))!;
    const doc = await importFile(w, space, { bytes, name: 'Sea.png', mime: 'image/png' });
    const entry = (await readEntry(w.data, space, doc))!;
    assert.equal(entry.current!.hash, asset.hash, 'Drive and Slides share the hash');

    // Slides shows it on a slide.
    const { deck } = await createDeck(w.data, space, 'Talk');
    const slide = (await readSlides(w.data, space, deck))[0];
    const imageId = await insertImage(w.data, space, slide, asset);
    // Mail attaches it to a draft.
    const { doc: draft } = await createDraft(w.data, space, 'test-device', { subject: 'Sea' });
    await addAttachment(w.data, space, draft, asset);
    // Photos adds the same bytes. A small image is its own thumbnail.
    const photos = new PhotoLibrary(w, space, { autoThumbnails: false });
    await photos.start();
    const photoDoc = await photos.add({ bytes, name: 'Sea.png', mime: 'image/png' });
    const photoId = photos.getState().photos.find((p) => p.doc === photoDoc)!.id;

    // Drive deletes its file forever: the others still want the bytes here.
    const r1 = await deleteForeverAndFree(w, space, [entry]);
    assert.deepEqual(r1[0].evict ? [] : r1[0].by, ['photos', 'slides', 'mail']);
    assert.equal(await w.files.has(asset.hash), true);
    assert.match(describeRelease(r1[0])!, /Photos and Slides and Mail keep it here/);

    // Mail drops the attachment, Photos deletes the photo forever.
    await removeAttachment(w.data, space, draft, asset.hash);
    const r2 = await photos.deleteForever(photoId);
    assert.deepEqual(r2[0].evict ? [] : r2[0].by, ['slides']);
    assert.equal(await w.files.has(asset.hash), true);

    // Slides removes the image: no app references the hash any more.
    const cache = new SlideImageCache(w, space);
    await cache.start();
    await removeImage(w.data, space, slide, imageId);
    await cache.idle();
    assert.equal(await w.files.has(asset.hash), false);
    // Its holder records were withdrawn as the bytes went.
    assert.deepEqual((await readSlides(w.data, space, deck))[0].holders[asset.hash] ?? [], []);
    cache.close();
    await photos.close();
  } finally {
    await w.close();
  }
});

test('fixture: an app that cannot be read counts as wanting the bytes', async () => {
  const w = await createTestWorkspace();
  try {
    const space = w.snapshot().space!;
    const doc = await importFile(w, space, { bytes: pdf('broken'), name: 'Broken.pdf' });
    const e = (await readEntry(w.data, space, doc))!;
    const broken: CacheConsumer = {
      app: 'broken',
      name: 'Broken',
      uses: async () => {
        throw Error('unreadable');
      },
    };
    await w.data.removeDoc(space, doc);
    const out = await releaseBytes(w, space, [e.current!.hash], [...CACHE_CONSUMERS, broken]);
    assert.deepEqual(out[0].evict ? null : [out[0].why, out[0].by], ['unknown', ['broken']]);
    assert.equal(await w.files.has(e.current!.hash), true);
  } finally {
    await w.close();
  }
});

// ---- Real SDK replicas ---------------------------------------------------

function transfers(w: Workspace, space: string) {
  return new Transfers(w, space, {
    timeoutMs: 5000,
    onSaved: (hash) =>
      void listEntries(w.data, space)
        .then((all) => recordHolder(w.data, space, all, hash, w.snapshot().address))
        .catch(() => undefined),
  });
}

test('real SDK: Keep off evicts only while another device holds a copy, and withdraws the holder record', async () => {
  const net = await createReplicas({ names: ['mac', 'phone'] });
  const [mac, phone] = net.workspaces;
  const [macAddr, phoneAddr] = net.addresses;
  const space = net.space!;
  const phoneT = transfers(phone, space);
  try {
    const doc = await importFile(mac, space, { bytes: pdf('shared'), name: 'Shared.pdf' });
    await net.converge({ prefix: PREFIX });
    let onPhone = (await readEntry(phone.data, space, doc))!;
    const hash = onPhone.current!.hash;
    assert.equal(await phoneT.check(hash), false);

    // The phone keeps it: it downloads, and both devices learn the phone holds it.
    await setKeepHere(phone, space, onPhone, true);
    await phoneT.download(onPhone.current!, [macAddr]);
    await net.waitFor(
      async () => (await readEntry(mac.data, space, doc))!.holders[hash]?.includes(phoneAddr) ?? false,
      'phone holder record on the Mac',
    );
    assert.equal(await phone.files.has(hash), true);

    // A Photos record on the phone that keeps the same bytes there wins over Drive's Keep off.
    const photoDoc = await addPhoto(phone, space, { bytes: (await phone.files.read(hash))!, name: 'scan', mime: 'application/pdf' });
    await setKept(phone.data, space, photoDoc, phoneAddr, true);
    onPhone = (await readEntry(phone.data, space, doc))!;
    const kept = await setKeepHere(phone, space, onPhone, false);
    assert.deepEqual(kept.releases[0].evict ? [] : [kept.releases[0].why, kept.releases[0].by], ['wanted', ['photos']]);
    assert.match(kept.note!, /Photos keeps it here/);
    assert.equal(await phone.files.has(hash), true);
    await setKept(phone.data, space, photoDoc, phoneAddr, false);

    // Keep off on the phone again: the Mac still has it, so the phone's copy goes.
    const off = await setKeepHere(phone, space, onPhone, false, (a) => (a === macAddr ? 'The Mac' : a));
    assert.deepEqual(off.releases, [{ hash, evict: true, why: 'held_elsewhere', holders: [macAddr], freed: true }]);
    assert.equal(off.note, 'Removed from this device. The Mac still has it.');
    phoneT.markEvicted(hash);
    assert.equal(await phone.files.has(hash), false);
    assert.equal(phoneT.status(onPhone.current!, [macAddr]).state, 'peer');
    await net.converge({ prefix: PREFIX });
    assert.deepEqual((await readEntry(mac.data, space, doc))!.holders[hash], [macAddr]);

    // Keep off on the Mac now: it holds the last copy, so it stays.
    const macOff = await setKeepHere(mac, space, (await readEntry(mac.data, space, doc))!, false);
    assert.equal(macOff.releases[0].why, 'last_copy');
    assert.equal(await mac.files.has(hash), true);
    // The phone's Photos record still points at the hash; its holder record was withdrawn too.
    await net.converge({ prefix: 'photos.' });
    assert.equal((await readPhoto(mac.data, space, photoDoc))!.holders[hash], undefined);
  } finally {
    phoneT.close();
    await net.close();
  }
});

test('real SDK: Delete forever frees the bytes on the deleting device and, as useDrive does on the removal, on the other', async () => {
  const net = await createReplicas({ names: ['mac', 'phone'] });
  const [mac, phone] = net.workspaces;
  const [macAddr] = net.addresses;
  const space = net.space!;
  const phoneT = transfers(phone, space);
  try {
    const doc = await importFile(mac, space, { bytes: pdf('gone'), name: 'Gone.pdf' });
    await net.converge({ prefix: PREFIX });
    const onPhone = (await readEntry(phone.data, space, doc))!;
    const hash = onPhone.current!.hash;
    await phoneT.download(onPhone.current!, [macAddr]);
    assert.equal(await phone.files.has(hash), true);
    await net.waitFor(
      async () => (await readEntry(mac.data, space, doc))!.holders[hash]?.length === 2,
      'the phone holder record on the Mac',
    );

    const removed = new Promise<void>((resolve) => {
      const off = phone.onEvent((e) => {
        if (e.type === 'data_doc_removed' && e.doc_id === doc) {
          off();
          resolve();
        }
      });
    });
    const out = await deleteForeverAndFree(mac, space, [(await readEntry(mac.data, space, doc))!]);
    assert.equal(out[0].evict && out[0].why, 'unreferenced');
    assert.equal(await mac.files.has(hash), false);
    await removed;
    // useDrive frees the removed entry's versions when the removal arrives from a peer.
    const there = await releaseBytes(phone, space, onPhone.revisions.map((r) => r.hash));
    assert.equal(there[0].evict && there[0].freed, true);
    assert.equal(await phone.files.has(hash), false);
  } finally {
    phoneT.close();
    await net.close();
  }
});
