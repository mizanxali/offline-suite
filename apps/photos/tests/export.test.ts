// Photos' read-only export (`shared/export.ts`), against documents made by
// Photos' own code. The first test uses the in-memory fixture
// (createTestWorkspace: one device, no networking). The second uses real SDK
// replicas (createReplicas: the WebAssembly engine in Node, two linked
// devices over in-memory links) to check that availability is reported
// honestly on a device that does not hold the original.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { Documents } from '@suite/workspace';
import { createTestWorkspace } from '@suite/workspace/testing';
import { createReplicas } from '@suite/workspace/replicas';
import { whereabouts } from '@suite/workspace/pick';
import {
  addPhoto,
  addToAlbum,
  createAlbum,
  setAlbumTrashed,
  setFavorite,
  setTrashed,
} from '../shared/photos';
import { listPhotoAlbums, listPhotoAssets, photoAssetFor, readPhotoAsset } from '../shared/export';
import { PHOTO_PREFIX, photoId, type Ref } from '../shared/schema';

const JPEG = (n: number) => Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, n, n, n]);
const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 7]);
async function snapshot(data: Documents, space: string) {
  const docs = (await data.listDocs(space)).sort();
  return JSON.stringify(
    await Promise.all(docs.map(async (d) => [d, await data.docJson(space, d)])),
  );
}

test('lists originals as assets in gallery order, with albums, filters and trash, and writes nothing', async () => {
  const w = await createTestWorkspace();
  const space = w.snapshot().space!;
  const me = w.snapshot().address;
  const net = { address: me, devices: [me], nearby: [] };
  try {
    const beach = await addPhoto(w, space, {
      bytes: JPEG(1),
      name: 'Beach.jpg',
      mime: 'image/jpeg',
      taken: 3000,
      width: 4,
      height: 3,
    });
    const logo = await addPhoto(w, space, {
      bytes: PNG,
      name: 'Logo.png',
      mime: 'image/png',
      taken: 2000,
    });
    const binned = await addPhoto(w, space, {
      bytes: JPEG(2),
      name: 'Blurry.jpg',
      mime: 'image/jpeg',
      taken: 1000,
    });
    await setTrashed(w.data, space, binned, true);
    await setFavorite(w.data, space, beach, true);
    const trip = await createAlbum(w.data, space, 'Trip');
    const tripId = trip.slice('photos.album.'.length);
    await addToAlbum(w.data, space, trip, [photoId(beach)!]);
    const gone = await createAlbum(w.data, space, 'Gone');
    await addToAlbum(w.data, space, gone, [photoId(logo)!]);
    await setAlbumTrashed(w.data, space, gone, true);

    const frozen = await snapshot(w.data, space);
    const all = await listPhotoAssets(w.data, space, net);
    assert.deepEqual(
      all.map((p) => p.asset.name),
      ['Beach.jpg', 'Logo.png'],
      'newest taken first, trash excluded',
    );
    const b = all[0];
    assert.equal(b.asset.mime, 'image/jpeg');
    assert.equal(b.asset.size, JPEG(1).length, 'the original, not the thumbnail');
    assert.equal(b.asset.holder, me);
    assert.equal(b.claimedHere, true);
    assert.deepEqual(b.albums, ['Trip']);
    assert.equal(b.favorite, true);
    assert.equal(b.width, 4);
    assert.ok(b.thumb, 'a small original is its own thumbnail');
    assert.deepEqual(all[1].albums, [], 'trashed albums are not listed');

    assert.deepEqual(
      (await listPhotoAssets(w.data, space, net, { accept: ['image/png'] })).map(
        (p) => p.asset.name,
      ),
      ['Logo.png'],
    );
    assert.deepEqual(
      (await listPhotoAssets(w.data, space, net, { album: tripId })).map((p) => p.asset.name),
      ['Beach.jpg'],
    );
    assert.deepEqual(await listPhotoAssets(w.data, space, net, { album: 'no-such-album' }), []);
    assert.deepEqual(await listPhotoAlbums(w.data, space), [
      { id: tripId, name: 'Trip', count: 1 },
    ]);

    assert.equal(
      (await readPhotoAsset(w.data, space, photoId(logo)!, net))?.asset.name,
      'Logo.png',
    );
    assert.equal(await readPhotoAsset(w.data, space, photoId(binned)!, net), null);
    assert.equal(await readPhotoAsset(w.data, space, 'missing', net), null);
    assert.equal(await readPhotoAsset(w.data, space, 'bad/id', net), null);
    assert.equal(
      await snapshot(w.data, space),
      frozen,
      'the export wrote nothing and created no documents',
    );
  } finally {
    await w.close();
  }
});

test('real SDK: a photo taken on the phone is listed on the Mac as not on this device, held by the phone', async () => {
  const net = await createReplicas({ names: ['mac', 'phone'] });
  try {
    const [mac, phone] = net.workspaces;
    const space = net.space!;
    // A large original gets a separate thumbnail, so the two hashes differ.
    const original = new Uint8Array(300 * 1024).fill(5);
    original.set([0xff, 0xd8, 0xff]);
    const thumb = { bytes: JPEG(9), mime: 'image/jpeg', width: 32, height: 24 };
    const doc = await addPhoto(
      phone,
      space,
      { bytes: original, name: 'Harbour.jpg', mime: 'image/jpeg', source: 'camera' },
      async () => thumb,
    );
    await net.converge({ prefix: PHOTO_PREFIX });
    const phoneAddr = phone.snapshot().address;
    const reach = mac.snapshot();

    const [item] = await listPhotoAssets(mac.data, space, reach);
    assert.equal(item.doc, doc);
    assert.equal(item.asset.size, original.length);
    assert.notEqual(item.asset.hash, (item.thumb as Ref).hash);
    assert.equal(item.claimedHere, false);
    assert.deepEqual(item.holders, [phoneAddr]);
    assert.equal(item.asset.holder, phoneAddr);
    assert.equal(await mac.files.read(item.asset.hash), null, 'the original is not on the Mac');
    assert.notEqual(whereabouts(item.holders, reach, false).state, 'local');
    assert.equal(photoAssetFor(item, reach, false).holder, phoneAddr);

    const [onPhone] = await listPhotoAssets(phone.data, space, phone.snapshot());
    assert.equal(onPhone.claimedHere, true);
    assert.ok(await phone.files.read(onPhone.asset.hash));
    assert.equal(photoAssetFor(onPhone, phone.snapshot(), true).holder, phoneAddr);
  } finally {
    await net.close();
  }
});
