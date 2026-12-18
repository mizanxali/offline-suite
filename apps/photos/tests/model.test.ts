// In-memory fixture tests (createTestWorkspace) and pure state machine tests.
// The fixture is one device with no networking, merging or persistence; see
// sync.test.ts for real SDK replicas.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createTestWorkspace } from '@suite/workspace/testing';
import type { Integration } from '@suite/contracts';
import {
  IDLE,
  availability,
  candidates,
  describe,
  pickHolder,
  step,
  type Peers,
} from '../shared/availability';
import {
  addPhoto,
  addToAlbum,
  assetOf,
  createAlbum,
  deleteForever,
  listAlbums,
  listPhotos,
  readAlbum,
  readPhoto,
  removeFromAlbum,
  renameAlbum,
  setAlbumTrashed,
  setFavorite,
  setTrashed,
  withFallback,
  type MakeThumbnail,
} from '../shared/photos';
import { PhotoLibrary } from '../shared/library';
import {
  THUMB_MAX,
  cleanName,
  filterPhotos,
  formatBytes,
  mimeFromName,
  parseAlbum,
  parsePhoto,
  photoDoc,
} from '../shared/schema';

async function fixture() {
  const w = await createTestWorkspace();
  return { w, space: w.snapshot().space!, data: w.data, self: w.snapshot().address };
}
const bytes = (n: number, seed = 1) => Uint8Array.from({ length: n }, (_, i) => (i * 31 + seed) % 256);
// Stands in for the web canvas: a fixed small preview.
const fakeThumb: MakeThumbnail = async (b) => ({
  bytes: b.slice(0, 900),
  mime: 'image/jpeg',
  width: 320,
  height: 240,
  sourceWidth: 4000,
  sourceHeight: 3000,
});

test('a photo is its own versioned document with metadata in separate keys', async () => {
  const { w, space, data, self } = await fixture();
  const original = bytes(5000);
  const doc = await addPhoto(
    w,
    space,
    { bytes: original, name: 'Mac.jpg', mime: 'image/jpeg', width: 4032, height: 3024, taken: 1000, source: 'camera' },
    fakeThumb,
    'p1',
  );
  assert.equal(doc, 'photos.photo.p1');
  assert.deepEqual(await data.listDocs(space), [doc]);
  assert.deepEqual(await data.mapGet(space, doc, 'meta', 'v'), { kind: 'int', value: 1 });
  assert.deepEqual(await data.mapGet(space, doc, 'meta', 'name'), { kind: 'text', value: 'Mac.jpg' });
  const p = (await readPhoto(data, space, doc))!;
  assert.equal(p.width, 4032);
  assert.equal(p.taken, 1000);
  assert.equal(p.source, 'camera');
  assert.equal(p.original!.size, 5000);
  assert.equal(p.original!.mime, 'image/jpeg');
  assert.equal(p.thumb!.size, 900);
  assert.notEqual(p.thumb!.hash, p.original!.hash);
  assert.equal(p.thumbWidth, 320);
  // Both hashes are in the shared file cache and recorded as held here.
  assert.deepEqual(await w.files.read(p.original!.hash), original);
  assert.deepEqual(await w.files.read(p.thumb!.hash), original.slice(0, 900));
  assert.deepEqual(p.holders[p.original!.hash], [self]);
  assert.deepEqual(p.holders[p.thumb!.hash], [self]);
  await w.close();
});

test('a tiny original is its own thumbnail; a large one without a generator has none', async () => {
  const { w, space, data } = await fixture();
  const small = (await readPhoto(
    data,
    space,
    await addPhoto(w, space, { bytes: bytes(2000), name: 's.png', mime: 'image/png' }),
  ))!;
  assert.equal(small.thumb!.hash, small.original!.hash);
  const big = (await readPhoto(
    data,
    space,
    await addPhoto(w, space, { bytes: bytes(THUMB_MAX + 1), name: 'b.jpg', mime: 'image/jpeg' }),
  ))!;
  assert.equal(big.thumb, null);
  // A generator that fails or returns too much falls back the same way.
  const tooBig: MakeThumbnail = async (b) => ({ bytes: b, mime: 'image/jpeg', width: 1, height: 1 });
  assert.equal(await withFallback(tooBig)(bytes(THUMB_MAX + 5), 'image/jpeg'), null);
  const broken: MakeThumbnail = async () => {
    throw Error('decode failed');
  };
  assert.equal((await withFallback(broken)(bytes(10), 'image/jpeg'))!.bytes.length, 10);
  assert.equal(await withFallback(broken)(bytes(10), 'application/pdf'), null);
  await assert.rejects(addPhoto(w, space, { bytes: new Uint8Array(), name: 'x', mime: 'image/png' }));
  await w.close();
});

test('the library adds a thumbnail to a photo another device could not preview', async () => {
  const { w, space } = await fixture();
  const doc = await addPhoto(w, space, { bytes: bytes(THUMB_MAX + 100), name: 'phone.jpg', mime: 'image/jpeg' });
  const lib = new PhotoLibrary(w, space, { makeThumbnail: fakeThumb });
  await lib.start();
  const p = lib.getState().photos.find((x) => x.doc === doc)!;
  assert(p.thumb, 'backfilled thumbnail');
  assert.equal(p.thumb.size, 900);
  assert.equal(p.width, 4000);
  assert.equal(lib.availability(p, 'thumb').status, 'local');
  assert.equal(lib.availability(p, 'original').status, 'local');
  await lib.close();
  await w.close();
});

test('favorites, trash, restore and delete forever', async () => {
  const { w, space, data } = await fixture();
  const a = await addPhoto(w, space, { bytes: bytes(10, 1), name: 'a', mime: 'image/png', taken: 1 }, undefined, 'a');
  const b = await addPhoto(w, space, { bytes: bytes(10, 2), name: 'b', mime: 'image/png', taken: 2 }, undefined, 'b');
  await setFavorite(data, space, a, true);
  await setTrashed(data, space, b, true);
  let photos = await listPhotos(data, space);
  assert.deepEqual(filterPhotos(photos, [], { kind: 'all' }).map((p) => p.id), ['a']);
  assert.deepEqual(filterPhotos(photos, [], { kind: 'favorites' }).map((p) => p.id), ['a']);
  assert.deepEqual(filterPhotos(photos, [], { kind: 'trash' }).map((p) => p.id), ['b']);
  await setTrashed(data, space, b, false);
  photos = await listPhotos(data, space);
  // Newest taken first.
  assert.deepEqual(filterPhotos(photos, [], { kind: 'all' }).map((p) => p.id), ['b', 'a']);
  await deleteForever(data, space, b);
  assert.deepEqual((await listPhotos(data, space)).map((p) => p.id), ['a']);
  await w.close();
});

test('albums keep one key per member, rename and trash separately', async () => {
  const { w, space, data } = await fixture();
  const ids = ['x', 'y', 'z'];
  for (const [i, id] of ids.entries())
    await addPhoto(w, space, { bytes: bytes(10, i), name: id, mime: 'image/png', taken: i }, undefined, id);
  const album = await createAlbum(data, space, '  Trip  ', ['x'], 'al');
  assert.equal(album, 'photos.album.al');
  await addToAlbum(data, space, album, ['z', 'x']);
  let a = (await readAlbum(data, space, album))!;
  assert.equal(a.name, 'Trip');
  assert.deepEqual(a.members, ['x', 'z']);
  assert.deepEqual(Object.keys((await data.docJson(space, album)) as object).sort(), ['members', 'meta']);
  await removeFromAlbum(data, space, album, ['x']);
  await renameAlbum(data, space, album, 'Holiday');
  a = (await readAlbum(data, space, album))!;
  assert.deepEqual(a.members, ['z']);
  assert.equal(a.name, 'Holiday');
  const photos = await listPhotos(data, space);
  assert.deepEqual(filterPhotos(photos, [a], { kind: 'album', id: 'al' }).map((p) => p.id), ['z']);
  // A trashed photo leaves album views; an unknown album shows nothing.
  await setTrashed(data, space, photoDoc('z'), true);
  assert.deepEqual(filterPhotos(await listPhotos(data, space), [a], { kind: 'album', id: 'al' }), []);
  assert.deepEqual(filterPhotos(photos, [a], { kind: 'album', id: 'nope' }), []);
  await setAlbumTrashed(data, space, album, true);
  assert.equal((await listAlbums(data, space))[0].trashed, true);
  await w.close();
});

test('reading an unknown photo or album creates no empty copy', async () => {
  const { w, space, data } = await fixture();
  assert.equal(await readPhoto(data, space, 'photos.photo.none'), null);
  assert.equal(await readAlbum(data, space, 'photos.album.none'), null);
  assert.deepEqual(await data.listDocs(space), []);
  await w.close();
});

test('parsing tolerates malformed and partial records', () => {
  const h = 'a'.repeat(64);
  assert.equal(parsePhoto('keep.note.x', {}), null);
  assert.equal(parsePhoto('photos.photo.bad/id', {}), null);
  const p = parsePhoto('photos.photo.p', {
    files: { original: { hash: 'nothex', size: 4 }, thumb: { hash: h, size: 0 } },
    holders: { [h + ':off1a']: 5, nocolon: 1, [h + ':']: 2, ['b'.repeat(64) + ':off1b']: 'x' },
    kept: { off1a: true, off1b: false },
    meta: { name: 7, trashed: 'yes' },
  })!;
  assert.equal(p.original, null);
  assert.equal(p.thumb, null);
  assert.deepEqual(p.holders, { [h]: ['off1a'] });
  assert.deepEqual(p.kept, ['off1a']);
  assert.equal(p.name, '');
  assert.equal(p.trashed, false);
  assert.equal(p.version, 1);
  const a = parseAlbum('photos.album.a', { members: { p2: 5, p1: 5, 'bad key': 1, p3: 'x' } })!;
  assert.deepEqual(a.members, ['p1', 'p2']);
  assert.equal(a.name, 'Untitled album');
  assert.equal(mimeFromName('IMG_1.HEIC'), 'image/heic');
  assert.equal(mimeFromName('x'), 'application/octet-stream');
  assert.equal(cleanName('\u0000 ../a.jpg \n'), '../a.jpg');
  assert.equal(cleanName('   '), 'Photo');
  assert.equal(formatBytes(2.5 * 1024 * 1024), '2.5 MB');
});

test('transfer state machine', () => {
  let s = step(IDLE, { type: 'request', from: 'phone', at: 1 });
  assert.deepEqual(s, { phase: 'requesting', from: 'phone', at: 1, tried: ['phone'] });
  // A refusal from a device we are not waiting on is ignored.
  assert.equal(step(s, { type: 'unavailable', from: 'ipad', reason: 'declined', at: 2 }), s);
  // A refusal moves on to the next holder, then fails when none is left.
  s = step(s, { type: 'unavailable', from: 'phone', reason: 'declined', at: 2, next: 'ipad' });
  assert.deepEqual(s, { phase: 'requesting', from: 'ipad', at: 2, tried: ['phone', 'ipad'] });
  s = step(s, { type: 'unavailable', from: 'ipad', reason: 'declined', at: 3, epoch: 4 });
  assert.deepEqual(s, { phase: 'failed', reason: 'declined', at: 3, tried: ['phone', 'ipad'], epoch: 4 });
  // Retry keeps the tried list; timeout fails; late bytes still count.
  s = step(step(s, { type: 'reset' }), { type: 'request', from: 'phone', at: 5 });
  assert.equal(s.phase, 'requesting');
  s = step(s, { type: 'timeout', at: 9 });
  assert.equal(s.phase === 'failed' && s.reason, 'timeout');
  assert.deepEqual(step(s, { type: 'saved' }), { phase: 'done' });
  assert.deepEqual(step({ phase: 'done' }, { type: 'request', from: 'x', at: 1 }), { phase: 'done' });
  assert.deepEqual(step({ phase: 'done' }, { type: 'reset' }), { phase: 'done' });
  assert.deepEqual(step(IDLE, { type: 'timeout', at: 1 }), IDLE);
});

test('availability: local, from a peer, transferring, unavailable', () => {
  const peers: Peers = { self: 'mac', devices: ['mac', 'phone', 'ipad'], nearby: ['ipad'] };
  assert.deepEqual(candidates(['phone', 'ipad', 'mac', 'stranger'], peers), ['ipad', 'phone']);
  assert.equal(pickHolder(['phone'], peers), 'phone');
  assert.equal(pickHolder(['phone'], peers, [], true), null);
  assert.equal(pickHolder(['phone', 'ipad'], peers, ['ipad']), 'phone');
  const base = { hash: 'h', local: false, transfer: IDLE, peers };
  assert.deepEqual(availability({ ...base, hash: null, holders: [] }), { status: 'none' });
  assert.deepEqual(availability({ ...base, local: true, holders: [] }), { status: 'local' });
  assert.deepEqual(availability({ ...base, holders: ['ipad'] }), { status: 'peer', holder: 'ipad' });
  assert.deepEqual(availability({ ...base, holders: ['phone'] }), {
    status: 'unavailable',
    reason: 'holder_away',
    holders: ['phone'],
  });
  assert.deepEqual(availability({ ...base, holders: ['stranger', 'mac'] }), {
    status: 'unavailable',
    reason: 'no_holder',
    holders: [],
  });
  const t = step(IDLE, { type: 'request', from: 'phone', at: 1 });
  assert.deepEqual(availability({ ...base, transfer: t, holders: ['phone'] }), {
    status: 'transferring',
    from: 'phone',
    waiting: true,
  });
  const failed = step(t, { type: 'timeout', at: 2 });
  const a = availability({ ...base, transfer: failed, holders: ['ipad'] });
  assert.equal(a.status, 'unavailable');
  assert.equal(describe(a), 'Unavailable: the transfer timed out');
  assert.equal(describe({ status: 'peer', holder: 'ipad' }, (x) => x.toUpperCase()), 'Available from IPAD');
  assert.equal(describe({ status: 'transferring', from: 'p', waiting: true }), 'Waiting for p');
});

test('selecting a photo publishes the asset.selected contract', async () => {
  const { w, space, self } = await fixture();
  const original = bytes(321);
  await addPhoto(w, space, { bytes: original, name: 'Mac.jpg', mime: 'image/jpeg' }, undefined, 'sel');
  const lib = new PhotoLibrary(w, space);
  await lib.start();
  const got: Integration[] = [];
  const off = w.onIntegration((e) => got.push(e));
  const asset = lib.select('sel')!;
  off();
  assert.equal(got.length, 1);
  assert.deepEqual(got[0], { v: 1, type: 'asset.selected', asset });
  assert.equal(asset.holder, self);
  assert.equal(asset.size, 321);
  assert.equal(asset.mime, 'image/jpeg');
  assert.equal(asset.name, 'Mac.jpg');
  assert.deepEqual(await w.files.read(asset.hash), original);
  // Without local bytes the holder is the best linked device that has them.
  const p = lib.photo('sel')!;
  const peers = { self: 'mac', devices: ['mac', self], nearby: [] };
  assert.equal(assetOf(p, peers, false)!.holder, self);
  assert.equal(lib.select('missing'), null);
  await lib.close();
  await w.close();
});

test('a holder record this device cannot back is withdrawn when the library asks the cache', async () => {
  const { w, space, data, self } = await fixture();
  const doc = await addPhoto(w, space, { bytes: bytes(10), name: 'x', mime: 'image/png' }, undefined, 'st');
  // Another record claims a hash this device never stored.
  const ghost = 'c'.repeat(64);
  await data.mapSet(space, doc, 'files', 'original', { kind: 'attachment', hash: ghost, size: 10, name: 'x', mime: 'image/png' });
  await data.mapSet(space, doc, 'holders', ghost + ':' + self, { kind: 'int', value: 1 });
  await data.flush(space, doc);
  const lib = new PhotoLibrary(w, space);
  await lib.start();
  // The cache (`files.has`) says no, so the record alone never shows as local, and it is withdrawn.
  assert.equal(lib.availability(lib.photo('st')!, 'original').status, 'unavailable');
  assert.equal((await readPhoto(data, space, doc))!.holders[ghost], undefined);
  assert.equal(await lib.read(ghost), null);
  await lib.close();
  await w.close();
});
