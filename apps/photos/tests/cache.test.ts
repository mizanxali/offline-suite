// Exact availability (`files.has`) and cache eviction for Photos, with the
// shared rule in Drive's `retention.ts`. Fixture tests use createTestWorkspace
// (one device, no networking). Real SDK tests use createReplicas, where a
// second linked device can hold the original.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createTestWorkspace } from '@suite/workspace/testing';
import { createReplicas, type Replicas } from '@suite/workspace/replicas';
import type { Workspace } from '@suite/workspace';
import { PhotoLibrary, type LibraryOptions } from '../shared/library';
import { readPhoto, type MakeThumbnail } from '../shared/photos';
import { photoCacheUse } from '../shared/export';
import { importFile, readEntry, setKeep } from '../../drive/shared/drive';
import { releaseBytes } from '../../drive/shared/retention';

function jpeg(n: number, seed = 7) {
  const out = new Uint8Array(n);
  let x = seed;
  for (let i = 0; i < n; i++) {
    x = (Math.imul(x, 1103515245) + 12345) >>> 0;
    out[i] = x >>> 24;
  }
  out.set([0xff, 0xd8, 0xff, 0xe0]);
  return out;
}
const makeThumbnail: MakeThumbnail = async (b) => ({ bytes: b.slice(0, 2048), mime: 'image/jpeg', width: 320, height: 240 });

async function library(w: Workspace, space: string, options: LibraryOptions = {}) {
  const lib = new PhotoLibrary(w, space, options);
  await lib.start();
  return lib;
}
const photoOn = (lib: PhotoLibrary, doc: string) => lib.getState().photos.find((p) => p.doc === doc);

test('fixture: availability comes from the cache, not holder records, in both directions', async () => {
  const w = await createTestWorkspace();
  const space = w.snapshot().space!;
  try {
    // Drive stored these bytes; Photos has a record of them but no holder record yet.
    const first = await library(w, space, { makeThumbnail });
    const doc = await first.add({ bytes: jpeg(300_000), name: 'a.jpg', mime: 'image/jpeg' });
    const p = photoOn(first, doc)!;
    await first.close();
    await w.data.mapDelete(space, doc, 'holders', `${p.original!.hash}:test-device`);
    await w.data.flush(space, doc);
    let reads = 0;
    const read = w.files.read.bind(w.files);
    w.files.read = async (h) => {
      reads++;
      return read(h);
    };
    const lib = await library(w, space);
    assert.equal(lib.availability(photoOn(lib, doc)!, 'original').status, 'local');
    assert.equal(reads, 0, 'the cache was asked with has, nothing was read');
    // …and this device records itself as a holder again.
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual((await readPhoto(w.data, space, doc))!.holders[p.original!.hash], ['test-device']);
    await lib.close();
  } finally {
    await w.close();
  }
});

test('fixture: Keep off keeps the only copy and says why; Delete forever frees what no app uses', async () => {
  const w = await createTestWorkspace();
  const space = w.snapshot().space!;
  try {
    const lib = await library(w, space, { makeThumbnail });
    const doc = await lib.add({ bytes: jpeg(300_000, 3), name: 'b.jpg', mime: 'image/jpeg' });
    const p = photoOn(lib, doc)!;
    const [o, t] = [p.original!.hash, p.thumb!.hash];
    assert.notEqual(o, t);
    // Photos always wants thumbnails here; originals only when kept.
    const uses = await photoCacheUse(w.data, space, 'test-device', [o, t]);
    assert.deepEqual([uses.get(o)!.keepHere, uses.get(t)!.keepHere], [false, true]);

    await lib.keep(p.id, true);
    const off = await lib.keep(p.id, false);
    assert.equal(off[0].why, 'last_copy');
    assert.match(lib.keepNote(p.id)!, /no other device has a copy/);
    assert.equal(lib.getState().notes.get(p.id), lib.keepNote(p.id));
    assert.equal(await w.files.has(o), true);

    // A small original is its own thumbnail, so it always stays.
    const small = await lib.add({ bytes: jpeg(2_000, 4), name: 's.jpg', mime: 'image/jpeg' });
    const sp = photoOn(lib, small)!;
    assert.equal(sp.thumb!.hash, sp.original!.hash);
    await lib.keep(sp.id, false);
    assert.match(lib.keepNote(sp.id)!, /its own preview/);

    // The same original is also a Drive file: Delete forever in Photos frees
    // the thumbnail but keeps the original, which Drive still points at.
    const driveDoc = await importFile(w, space, { bytes: (await w.files.read(o))!, name: 'b.jpg' });
    const gone = await lib.deleteForever(p.id);
    const byHash = new Map(gone.map((r) => [r.hash, r]));
    assert.equal(byHash.get(t)!.evict, true);
    assert.equal(byHash.get(o)!.why, 'last_copy');
    assert.equal(await w.files.has(t), false);
    assert.equal(await w.files.has(o), true);
    assert.equal(photoOn(lib, doc), undefined);
    assert.equal((await readEntry(w.data, space, driveDoc))!.current!.hash, o);
    // Drive keeping it here makes it "wanted" rather than merely referenced.
    await setKeep(w.data, space, driveDoc, 'test-device', true);
    const wanted = await releaseBytes(w, space, [o]);
    assert.deepEqual(wanted[0].evict ? [] : [wanted[0].why, wanted[0].by], ['wanted', ['drive']]);
    // A small photo deleted forever frees its single hash.
    assert.deepEqual((await lib.deleteForever(sp.id)).map((r) => r.evict), [true]);
    await lib.close();
  } finally {
    await w.close();
  }
});

async function withNet(fn: (net: Replicas) => Promise<void>) {
  const net = await createReplicas({ names: ['mac', 'phone'] });
  try {
    await fn(net);
  } finally {
    await net.close();
  }
}

test('real SDK: Keep off frees the original (not the thumbnail) only while another device holds it', () =>
  withNet(async (net) => {
    const [mac, phone] = net.workspaces;
    const [macAddr, phoneAddr] = net.addresses;
    const space = net.space!;
    const macLib = await library(mac, space);
    const phoneLib = await library(phone, space, { makeThumbnail });
    try {
      const doc = await phoneLib.add({ bytes: jpeg(600_000, 9), name: 'IMG_1.jpg', mime: 'image/jpeg' });
      await net.waitFor(() => !!photoOn(macLib, doc) && macLib.availability(photoOn(macLib, doc)!, 'thumb').status === 'local', 'thumbnail');
      const id = photoOn(macLib, doc)!.id;
      const { original, thumb } = photoOn(macLib, doc)!;

      // The Mac keeps it, the original arrives and the Mac records itself.
      await macLib.keep(id, true);
      await net.waitFor(() => macLib.availability(photoOn(macLib, doc)!, 'original').status === 'local', 'original');
      await net.waitFor(() => photoOn(phoneLib, doc)?.holders[original!.hash]?.includes(macAddr) ?? false, 'Mac holder record');

      // Keep off on the Mac: the phone has the original, so the Mac's copy goes.
      const off = await macLib.keep(id, false);
      assert.deepEqual(off, [{ hash: original!.hash, evict: true, why: 'held_elsewhere', holders: [phoneAddr], freed: true }]);
      assert.equal(macLib.keepNote(id), 'Removed from this device. Another device still has it.');
      assert.equal(await mac.files.has(original!.hash), false);
      assert.equal(await mac.files.has(thumb!.hash), true, 'thumbnails stay');
      assert.deepEqual(macLib.availability(photoOn(macLib, doc)!, 'original'), { status: 'peer', holder: phoneAddr });
      await net.waitFor(() => !(photoOn(phoneLib, doc)?.holders[original!.hash] ?? []).includes(macAddr), 'Mac record withdrawn');

      // On the phone it is now the last copy: Keep off leaves it.
      const last = await phoneLib.keep(id, false);
      assert.equal(last[0].why, 'last_copy');
      assert.equal(await phone.files.has(original!.hash), true);
    } finally {
      await macLib.close();
      await phoneLib.close();
    }
  }));

test('real SDK: a photo deleted forever on one device frees its bytes on the other', () =>
  withNet(async (net) => {
    const [mac, phone] = net.workspaces;
    const space = net.space!;
    const macLib = await library(mac, space);
    const phoneLib = await library(phone, space, { makeThumbnail });
    try {
      const doc = await phoneLib.add({ bytes: jpeg(200_000, 13), name: 'IMG_2.jpg', mime: 'image/jpeg' });
      await net.waitFor(() => !!photoOn(macLib, doc) && macLib.availability(photoOn(macLib, doc)!, 'thumb').status === 'local', 'thumbnail');
      const { id, thumb, original } = photoOn(macLib, doc)!;
      assert.equal(await mac.files.has(thumb!.hash), true);

      const out = await phoneLib.deleteForever(id);
      assert.deepEqual(out.map((r) => r.evict), [true, true]);
      assert.equal(await phone.files.has(original!.hash), false);
      // The Mac's library sees the removal and frees its thumbnail.
      await net.waitFor(async () => !(await mac.files.has(thumb!.hash)), 'thumbnail freed on the Mac');
      assert.equal(photoOn(macLib, doc), undefined);
    } finally {
      await macLib.close();
      await phoneLib.close();
    }
  }));
