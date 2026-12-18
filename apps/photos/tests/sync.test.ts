// Real SDK replica tests (createReplicas from @suite/workspace/replicas). Each
// replica runs the Offline Protocol engine's WebAssembly build in Node behind
// a real Workspace, linked into one personal space over in-memory links. File
// bytes go through the real attachment request/provide path and the shared
// file service's hash check. Not covered: Bonjour, WebRTC, the Python and
// React Native bindings, platform storage (OPFS, Application Support), real
// image decoding, cameras or physical devices. Images are synthetic bytes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createReplicas, type Replicas } from '@suite/workspace/replicas';
import type { Workspace } from '@suite/workspace';
import { PhotoLibrary, type LibraryOptions } from '../shared/library';
import {
  addPhoto,
  addToAlbum,
  createAlbum,
  readAlbum,
  readPhoto,
  removeFromAlbum,
  renameAlbum,
  type MakeThumbnail,
} from '../shared/photos';
import { ALBUM_PREFIX, PHOTO_PREFIX, THUMB_MAX } from '../shared/schema';

const prefix = 'photos.';
const sha256 = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
// Deterministic pseudo-random bytes: a stand-in for a JPEG.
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
// Stands in for the web canvas: the first 2 KiB as a "preview".
const makeThumbnail: MakeThumbnail = async (b) => ({
  bytes: b.slice(0, 2048),
  mime: 'image/jpeg',
  width: 320,
  height: 240,
  sourceWidth: 4000,
  sourceHeight: 3000,
});

async function library(w: Workspace, net: Replicas, options: LibraryOptions = {}) {
  const lib = new PhotoLibrary(w, net.space!, options);
  await lib.start();
  return lib;
}
const photoOn = (lib: PhotoLibrary, doc: string) => lib.getState().photos.find((p) => p.doc === doc);

test('first demo: a phone photo appears on the Mac, the original downloads on demand and reopens offline', async () => {
  const net = await createReplicas({ names: ['mac', 'phone'] });
  const [mac, phone] = net.workspaces;
  const space = net.space!;
  const [macAddr, phoneAddr] = net.addresses;
  const macLib = await library(mac, net, { makeThumbnail });
  const phoneLib = await library(phone, net, { makeThumbnail });
  try {
    // The phone photographs the Mac: a 600 KB original and a 2 KB thumbnail.
    const original = jpeg(600 * 1024);
    const doc = await phoneLib.add({ bytes: original, name: 'IMG_0001.jpg', mime: 'image/jpeg', width: 4032, height: 3024, source: 'camera' });

    // The record syncs and the Mac fetches the thumbnail by itself.
    await net.waitFor(() => !!photoOn(macLib, doc), 'the photo record on the Mac');
    const seen = photoOn(macLib, doc)!;
    assert.equal(seen.source, 'camera');
    assert.equal(seen.width, 4032);
    await net.waitFor(() => macLib.availability(photoOn(macLib, doc)!, 'thumb').status === 'local', 'the thumbnail on the Mac');
    const thumb = (await mac.files.read(seen.thumb!.hash))!;
    assert.deepEqual(thumb, original.slice(0, 2048));
    assert.equal(sha256(thumb), seen.thumb!.hash);

    // The original is only advertised, never fetched without asking.
    await net.settle(300);
    assert.equal(await mac.files.read(seen.original!.hash), null);
    assert.deepEqual(macLib.availability(photoOn(macLib, doc)!, 'original'), { status: 'peer', holder: phoneAddr });

    // Open on the Mac: requested from the phone, verified by hash, stored.
    await macLib.requestOriginal(seen.id);
    assert.equal(macLib.availability(photoOn(macLib, doc)!, 'original').status, 'transferring');
    await net.waitFor(() => macLib.availability(photoOn(macLib, doc)!, 'original').status === 'local', 'the original on the Mac');
    const got = (await macLib.read(seen.original!.hash))!;
    assert.equal(got.length, original.length);
    assert.equal(sha256(got), seen.original!.hash);
    assert.deepEqual(got, original);

    // The Mac records that it now holds both, and the phone learns it.
    await net.waitFor(async () => {
      const p = await readPhoto(phone.data, space, doc);
      return !!p?.holders[seen.original!.hash]?.includes(macAddr) && !!p.holders[seen.thumb!.hash]?.includes(macAddr);
    }, 'holder records on the phone');
    await net.converge({ prefix });

    // The phone goes away. The cached original still opens on the Mac, also from a fresh screen.
    net.offline(phone);
    await net.settle(100);
    assert.deepEqual(await macLib.read(seen.original!.hash), original);
    const reopened = await library(mac, net);
    assert.equal(reopened.availability(photoOn(reopened, doc)!, 'original').status, 'local');
    assert.deepEqual(await reopened.read(seen.original!.hash), original);
    await reopened.close();
  } finally {
    await macLib.close();
    await phoneLib.close();
    await net.close();
  }
});

test('an original over 1 MiB is fetched over a direct session on request', async () => {
  const net = await createReplicas({ names: ['mac', 'phone'] });
  const [mac, phone] = net.workspaces;
  const macLib = await library(mac, net);
  const phoneLib = await library(phone, net, { makeThumbnail });
  try {
    const original = jpeg(1536 * 1024, 3);
    const doc = await phoneLib.add({ bytes: original, name: 'big.jpg', mime: 'image/jpeg' });
    await net.waitFor(() => !!photoOn(macLib, doc) && macLib.availability(photoOn(macLib, doc)!, 'thumb').status === 'local', 'thumbnail');
    const id = photoOn(macLib, doc)!.id;
    await macLib.requestOriginal(id);
    await net.waitFor(() => macLib.availability(photoOn(macLib, doc)!, 'original').status === 'local', 'large original', 30000);
    const got = (await mac.files.read(photoOn(macLib, doc)!.original!.hash))!;
    assert.equal(sha256(got), sha256(original));
  } finally {
    await macLib.close();
    await phoneLib.close();
    await net.close();
  }
});

test('a phone without an image library: the Mac adds the thumbnail and the phone fetches it', async () => {
  const net = await createReplicas({ names: ['mac', 'phone'] });
  const [mac, phone] = net.workspaces;
  const macLib = await library(mac, net, { makeThumbnail });
  // Like the iPhone today: no generator, so only tiny originals get a preview.
  const phoneLib = await library(phone, net);
  try {
    const original = jpeg(THUMB_MAX + 4096, 11);
    const doc = await phoneLib.add({ bytes: original, name: 'IMG_0002.jpg', mime: 'image/jpeg', source: 'camera' });
    await net.waitFor(() => !!photoOn(macLib, doc), 'record');
    assert.equal(photoOn(macLib, doc)!.thumb, null);
    assert.equal(macLib.availability(photoOn(macLib, doc)!, 'thumb').status, 'none');
    await macLib.requestOriginal(photoOn(macLib, doc)!.id);
    // Once the Mac has the original it writes a thumbnail, which the phone pulls automatically.
    await net.waitFor(() => !!photoOn(phoneLib, doc)?.thumb, 'thumbnail reference on the phone');
    await net.waitFor(() => phoneLib.availability(photoOn(phoneLib, doc)!, 'thumb').status === 'local', 'thumbnail bytes on the phone');
    const t = photoOn(phoneLib, doc)!.thumb!;
    assert.deepEqual(await phone.files.read(t.hash), original.slice(0, 2048));
    await net.converge({ prefix });
  } finally {
    await macLib.close();
    await phoneLib.close();
    await net.close();
  }
});

test('albums edited on both devices offline merge on reconnect', async () => {
  const net = await createReplicas({ names: ['mac', 'phone'] });
  const [mac, phone] = net.workspaces;
  const space = net.space!;
  try {
    const ids = ['a', 'b', 'c', 'd'];
    for (const [i, id] of ids.entries())
      await addPhoto(mac, space, { bytes: jpeg(500, i + 1), name: id, mime: 'image/jpeg', taken: i }, undefined, id);
    const album = await createAlbum(mac.data, space, 'Trip', ['a', 'b'], 'trip');
    await net.converge({ prefix });

    net.offline(phone);
    await addToAlbum(mac.data, space, album, ['c']);
    await removeFromAlbum(mac.data, space, album, ['a']);
    await renameAlbum(mac.data, space, album, 'Trip 2026');
    await addToAlbum(phone.data, space, album, ['d']);
    // A second album made offline on the phone survives too.
    const phoneAlbum = await createAlbum(phone.data, space, 'Phone only', ['d'], 'ph');
    await net.settle(100);
    assert.deepEqual((await readAlbum(mac.data, space, album))!.members.sort(), ['b', 'c']);
    assert.deepEqual((await readAlbum(phone.data, space, album))!.members.sort(), ['a', 'b', 'd']);

    net.online(phone);
    await net.converge({ prefix });
    for (const w of [mac, phone]) {
      const a = (await readAlbum(w.data, space, album))!;
      assert.deepEqual(a.members.sort(), ['b', 'c', 'd']);
      assert.equal(a.name, 'Trip 2026');
      assert.deepEqual((await readAlbum(w.data, space, phoneAlbum))!.members, ['d']);
    }
  } finally {
    await net.close();
  }
});

test('missing bytes, an away holder and retry', async () => {
  const net = await createReplicas({ names: ['mac', 'phone'] });
  const [mac, phone] = net.workspaces;
  const space = net.space!;
  const [, phoneAddr] = net.addresses;
  const macLib = await library(mac, net, { timeoutMs: 3000 });
  const phoneLib = await library(phone, net);
  try {
    // A record that names bytes the phone does not have: the phone declines.
    const ghost = jpeg(40_000, 5);
    const doc = await phoneLib.add({ bytes: jpeg(300, 9), name: 'ghost.jpg', mime: 'image/jpeg' });
    // With Photos closed on the phone nothing asks its cache, so the false claim stays
    // (a running library withdraws it: see model.test.ts).
    await phoneLib.close();
    const ghostHash = sha256(ghost);
    await phone.data.mapSet(space, doc, 'files', 'original', { kind: 'attachment', hash: ghostHash, size: ghost.length, name: 'ghost.jpg', mime: 'image/jpeg' });
    await phone.data.mapSet(space, doc, 'holders', ghostHash + ':' + phoneAddr, { kind: 'int', value: 1 });
    await phone.data.flush(space, doc);
    await net.waitFor(() => photoOn(macLib, doc)?.original?.hash === ghostHash, 'ghost record');
    const id = photoOn(macLib, doc)!.id;
    await macLib.requestOriginal(id);
    await net.waitFor(() => macLib.availability(photoOn(macLib, doc)!, 'original').status === 'unavailable', 'a refusal');
    assert.deepEqual(macLib.availability(photoOn(macLib, doc)!, 'original'), {
      status: 'unavailable',
      reason: 'declined',
      holders: [phoneAddr],
    });

    // A real photo whose holder is away: the thumbnail waits, the original request queues.
    net.offline(phone);
    await net.settle(100);
    const original = jpeg(400 * 1024, 21);
    const away = await addPhoto(phone, space, { bytes: original, name: 'away.jpg', mime: 'image/jpeg' }, makeThumbnail);
    assert.equal(photoOn(macLib, away), undefined);
    net.online(phone);
    await net.waitFor(() => !!photoOn(macLib, away), 'record after reconnect');
    await net.waitFor(() => macLib.availability(photoOn(macLib, away)!, 'thumb').status === 'local', 'thumbnail after reconnect');
    net.offline(phone);
    await net.settle(100);
    const awayId = photoOn(macLib, away)!.id;
    assert.deepEqual(macLib.availability(photoOn(macLib, away)!, 'original'), {
      status: 'unavailable',
      reason: 'holder_away',
      holders: [phoneAddr],
    });
    await macLib.requestOriginal(awayId);
    assert.deepEqual(macLib.availability(photoOn(macLib, away)!, 'original'), {
      status: 'transferring',
      from: phoneAddr,
      waiting: true,
    });
    // Nobody answers: the request times out and offers retry.
    await net.waitFor(() => macLib.availability(photoOn(macLib, away)!, 'original').status === 'unavailable', 'timeout', 8000);
    const failed = macLib.availability(photoOn(macLib, away)!, 'original');
    assert(failed.status === 'unavailable' && ['timeout', 'peer_gone'].includes(failed.reason), JSON.stringify(failed));
    net.online(phone);
    await net.waitFor(() => mac.snapshot().nearby.includes(phoneAddr), 'phone nearby');
    await macLib.retry(awayId, 'original');
    await net.waitFor(() => macLib.availability(photoOn(macLib, away)!, 'original').status === 'local', 'original after retry');
    assert.deepEqual(await mac.files.read(photoOn(macLib, away)!.original!.hash), original);
  } finally {
    await macLib.close();
    await phoneLib.close();
    await net.close();
  }
});

test('Keep on this device fetches the original and is recorded for that device only', async () => {
  const net = await createReplicas({ names: ['mac', 'phone'] });
  const [mac, phone] = net.workspaces;
  const space = net.space!;
  const [macAddr] = net.addresses;
  const macLib = await library(mac, net);
  const phoneLib = await library(phone, net, { makeThumbnail });
  try {
    const original = jpeg(300 * 1024, 2);
    const doc = await phoneLib.add({ bytes: original, name: 'keep.jpg', mime: 'image/jpeg' });
    await net.waitFor(() => !!photoOn(macLib, doc), 'record');
    await macLib.keep(photoOn(macLib, doc)!.id, true);
    await net.waitFor(() => macLib.availability(photoOn(macLib, doc)!, 'original').status === 'local', 'kept original');
    await net.waitFor(async () => (await readPhoto(phone.data, space, doc))!.kept.includes(macAddr), 'kept record on phone');
    assert.deepEqual((await readPhoto(phone.data, space, doc))!.kept, [macAddr]);

    // A photo kept while its holder is away arrives once the holder returns.
    net.offline(phone);
    const later = await addPhoto(phone, space, { bytes: jpeg(200 * 1024, 4), name: 'later.jpg', mime: 'image/jpeg' }, makeThumbnail);
    net.online(phone);
    await net.waitFor(() => !!photoOn(macLib, later), 'second record');
    net.offline(phone);
    await net.settle(100);
    await macLib.keep(photoOn(macLib, later)!.id, true);
    net.online(phone);
    await net.waitFor(() => macLib.availability(photoOn(macLib, later)!, 'original').status === 'local', 'kept original after reconnect', 15000);
  } finally {
    await macLib.close();
    await phoneLib.close();
    await net.close();
  }
});

test('photos, albums and downloaded originals survive a durable restart', async () => {
  const net = await createReplicas({ names: ['mac', 'phone'], durable: true });
  const space = net.space!;
  try {
    const [mac, phone] = net.workspaces;
    const phoneLib = await library(phone, net, { makeThumbnail });
    const macLib = await library(mac, net);
    const original = jpeg(500 * 1024, 8);
    const doc = await phoneLib.add({ bytes: original, name: 'restart.jpg', mime: 'image/jpeg' });
    await net.waitFor(() => !!photoOn(macLib, doc), 'record');
    const id = photoOn(macLib, doc)!.id;
    await createAlbum(mac.data, space, 'Kept', [id], 'kept');
    await macLib.requestOriginal(id);
    await net.waitFor(() => macLib.availability(photoOn(macLib, doc)!, 'original').status === 'local', 'original');
    await net.converge({ prefix });
    await macLib.close();
    await phoneLib.close();

    // Restart the Mac with the phone away.
    net.offline(1);
    const mac2 = await net.restart(0);
    assert.equal(mac2.snapshot().space, space);
    const lib = await library(mac2, net);
    try {
      const p = photoOn(lib, doc)!;
      assert.equal(p.name, 'restart.jpg');
      assert.equal(lib.availability(p, 'original').status, 'local');
      assert.equal(lib.availability(p, 'thumb').status, 'local');
      assert.deepEqual(await lib.read(p.original!.hash), original);
      assert.deepEqual(lib.getState().albums.map((a) => [a.name, a.members]), [['Kept', [id]]]);
      assert.deepEqual(
        (await mac2.data.listDocs(space)).filter((d) => d.startsWith(PHOTO_PREFIX) || d.startsWith(ALBUM_PREFIX)).sort(),
        [doc, 'photos.album.kept'].sort(),
      );
    } finally {
      await lib.close();
    }
  } finally {
    await net.close();
  }
});
