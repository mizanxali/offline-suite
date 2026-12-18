// The `asset.pick` request/response between an app and the shell's picker.
// In-memory fixture (createTestWorkspace): one device, in-process events only.
// This file is in the root tsconfig, so the `@ts-expect-error` lines below are
// checked by `npm run typecheck`.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { Asset, Integration } from '@suite/contracts';
import { createTestWorkspace } from '@suite/workspace/testing';
import {
  PickUnavailable,
  answerPick,
  canPickAssets,
  chooseHolder,
  isAsset,
  matchesAccept,
  pickAsset,
  servePicks,
  whereabouts,
  type AssetPick,
} from '@suite/workspace/pick';
import { importFile } from '../apps/drive/shared/drive';
import { addPhoto } from '../apps/photos/shared/photos';
import { assetFor, describeWhereabouts, inCache, loadPickable } from '../clients/shared/pickable';

const hash = (c: string) => c.repeat(64).slice(0, 64);
const asset = (over: Partial<Asset> = {}): Asset => ({
  hash: hash('a'),
  size: 10,
  mime: 'image/png',
  name: 'Sea.png',
  holder: 'off1mac',
  ...over,
});
const tick = () => new Promise((r) => setTimeout(r, 0));

// A host that records requests and lets the test answer them.
function host(w: Awaited<ReturnType<typeof createTestWorkspace>>) {
  const seen: (AssetPick | null)[] = [];
  const stop = servePicks(w, (r) => seen.push(r));
  return { seen, stop, open: () => seen.at(-1) ?? null };
}

test('pickAsset: without a host it refuses instead of waiting forever', async () => {
  const w = await createTestWorkspace();
  try {
    assert.equal(canPickAssets(w), false);
    await assert.rejects(pickAsset(w), PickUnavailable);
    const h = host(w);
    assert.equal(canPickAssets(w), true);
    h.stop();
    h.stop(); // idempotent
    assert.equal(canPickAssets(w), false);
  } finally {
    await w.close();
  }
});

test('pickAsset: the matching answer resolves; other requests, plain hand-offs and late answers are ignored', async () => {
  const w = await createTestWorkspace();
  const h = host(w);
  const events: Integration[] = [];
  const off = w.onIntegration((e) => events.push(e));
  try {
    const picking = pickAsset(w, { accept: ['image/*'], title: 'Insert an image' });
    const request = h.open()!;
    assert.equal(request.type, 'asset.pick');
    assert.deepEqual(request.accept, ['image/*']);
    assert.equal(request.title, 'Insert an image');

    let settled = false;
    void picking.then(() => (settled = true));
    // A stale or mismatched request ID, a plain `asset.selected` hand-off and a
    // malformed answer for another request change nothing.
    answerPick(w, 'pick-someone-else', asset({ name: 'Wrong.png' }));
    w.publish({ v: 1, type: 'asset.selected', asset: asset({ name: 'Handoff.png' }) });
    w.publish({ v: 1, type: 'asset.picked', requestId: request.requestId + 'x', asset: null });
    await tick();
    assert.equal(settled, false);
    assert.equal(h.open()?.requestId, request.requestId, 'the host still shows the picker');

    answerPick(w, request.requestId, asset());
    assert.deepEqual(await picking, asset());
    assert.equal(h.open(), null, 'answering closes the host picker');

    // A second answer to a settled request is ignored, and the next pick is new.
    answerPick(w, request.requestId, asset({ name: 'Late.png' }));
    const next = pickAsset(w, { accept: ['image/*'] });
    assert.notEqual(h.open()!.requestId, request.requestId);
    answerPick(w, request.requestId, asset({ name: 'Stale.png' }));
    answerPick(w, h.open()!.requestId, asset({ name: 'Second.png' }));
    assert.equal((await next)?.name, 'Second.png');
    assert.equal(events.filter((e) => e.type === 'asset.pick').length, 2);
  } finally {
    off();
    h.stop();
    await w.close();
  }
});

test('pickAsset: cancel by the person, abort by the app, a newer request, a host that goes away', async () => {
  const w = await createTestWorkspace();
  const h = host(w);
  try {
    // The person dismisses the picker.
    const first = pickAsset(w);
    answerPick(w, h.open()!.requestId, null);
    assert.equal(await first, null);
    assert.equal(h.open(), null);

    // The app gives up: the pick resolves null and the host closes.
    const controller = new AbortController();
    const aborted = pickAsset(w, { signal: controller.signal });
    assert.ok(h.open());
    controller.abort();
    assert.equal(await aborted, null);
    assert.equal(h.open(), null);
    // Already aborted: nothing is published.
    const before = h.seen.length;
    assert.equal(await pickAsset(w, { signal: controller.signal }), null);
    assert.equal(h.seen.length, before);

    // A newer request supersedes an open one, which resolves null.
    const older = pickAsset(w);
    const newer = pickAsset(w);
    assert.equal(await older, null);
    answerPick(w, h.open()!.requestId, asset({ name: 'Newer.png' }));
    assert.equal((await newer)?.name, 'Newer.png');

    // The host unmounts with a request open: the app is not left waiting.
    const orphan = pickAsset(w);
    h.stop();
    assert.equal(await orphan, null);
  } finally {
    h.stop();
    await w.close();
  }
});

test('pickAsset: an answer that is not a valid asset, or not of an accepted type, is refused', async () => {
  const w = await createTestWorkspace();
  const h = host(w);
  try {
    const wrongType = pickAsset(w, { accept: ['image/png', 'image/jpeg'] });
    answerPick(w, h.open()!.requestId, asset({ mime: 'application/pdf' }));
    await assert.rejects(wrongType, /cannot be used here/);

    const broken = pickAsset(w);
    answerPick(w, h.open()!.requestId, asset({ hash: 'not-a-hash' }));
    await assert.rejects(broken, /cannot be used here/);

    // The result is a plain copy, not the published object.
    const sent = asset();
    const copy = pickAsset(w);
    answerPick(w, h.open()!.requestId, sent);
    const got = await copy;
    assert.deepEqual(got, sent);
    assert.notEqual(got, sent);
  } finally {
    h.stop();
    await w.close();
  }
});

test('accept patterns, asset validation, holder choice and honest whereabouts', () => {
  assert.equal(matchesAccept('image/png', ['image/*']), true);
  assert.equal(matchesAccept('IMAGE/PNG', ['image/png']), true);
  assert.equal(matchesAccept('image/svg+xml', ['image/png', 'image/jpeg']), false);
  assert.equal(matchesAccept('application/pdf', ['image/*']), false);
  assert.equal(matchesAccept('application/pdf', ['*/*']), true);
  assert.equal(matchesAccept('application/pdf', []), true);
  assert.equal(matchesAccept('text/plain; charset=utf-8', ['text/plain']), true);
  assert.equal(isAsset(asset()), true);
  assert.equal(isAsset(asset({ size: 0 })), false);
  assert.equal(isAsset(asset({ size: 9 * 1024 * 1024 })), false);
  assert.equal(isAsset(asset({ holder: '' })), false);
  assert.equal(isAsset(null), false);

  const net = { address: 'me', devices: ['me', 'mac', 'ipad'], nearby: ['ipad'] };
  assert.equal(chooseHolder(['mac', 'ipad'], net, true), 'me');
  assert.equal(chooseHolder(['mac', 'ipad'], net, false), 'ipad', 'nearby first');
  assert.equal(
    chooseHolder(['me', 'mac'], net, false),
    'mac',
    'a record for this device is not the bytes',
  );
  assert.equal(chooseHolder(['stranger'], net, false), 'stranger');
  assert.equal(chooseHolder([], net, false), 'me');

  assert.deepEqual(whereabouts(['me'], net, null), { state: 'checking' });
  assert.deepEqual(
    whereabouts(['me'], net, false),
    { state: 'nowhere' },
    'a stale claim is not "on this device"',
  );
  assert.deepEqual(whereabouts(['mac'], net, true), { state: 'local' });
  assert.deepEqual(whereabouts(['mac', 'ipad'], net, false), { state: 'nearby', holder: 'ipad' });
  assert.deepEqual(whereabouts(['mac'], net, false), { state: 'away', holder: 'mac' });
  assert.deepEqual(whereabouts(['stranger'], net, false), { state: 'nowhere' });
  assert.match(
    describeWhereabouts({ state: 'away', holder: 'mac' }, (a) => a.toUpperCase()),
    /on MAC, away/,
  );
});

test('the shell picker lists Drive files and photos through their exports and answers with a checked holder', async () => {
  const w = await createTestWorkspace();
  const space = w.snapshot().space!;
  const me = w.snapshot().address;
  const h = host(w);
  try {
    const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
    await importFile(w, space, {
      bytes: new TextEncoder().encode('quarterly numbers'),
      name: 'Report.txt',
      mime: 'text/plain',
    });
    await importFile(w, space, { bytes: png, name: 'Logo.png', mime: 'image/png' });
    await addPhoto(w, space, {
      bytes: Uint8Array.from([0xff, 0xd8, 0xff, 9, 9]),
      name: 'Beach.jpg',
      mime: 'image/jpeg',
    });
    const before = JSON.stringify(
      await Promise.all((await w.data.listDocs(space)).sort().map((d) => w.data.docJson(space, d))),
    );

    const any = await loadPickable(w, space);
    assert.deepEqual(any.drive.map((d) => d.asset.name).sort(), ['Logo.png', 'Report.txt']);
    assert.deepEqual(
      any.photos.map((p) => p.asset.name),
      ['Beach.jpg'],
    );
    const images = await loadPickable(w, space, ['image/*']);
    assert.deepEqual(
      images.drive.map((d) => d.asset.name),
      ['Logo.png'],
    );

    // The app asks; the shell checks the cache and answers with this device as holder.
    const picking = pickAsset(w, { accept: ['image/*'] });
    const photo = images.photos[0];
    assert.equal(await inCache(w, photo.asset), true);
    answerPick(w, h.open()!.requestId, assetFor(photo, w.snapshot(), true));
    const got = await picking;
    assert.equal(got?.name, 'Beach.jpg');
    assert.equal(got?.holder, me);
    assert.equal(got?.mime, 'image/jpeg');

    // Bytes that are not in this cache are not reported as here.
    assert.equal(await inCache(w, { hash: hash('f'), size: 3 }), false);

    const after = JSON.stringify(
      await Promise.all((await w.data.listDocs(space)).sort().map((d) => w.data.docJson(space, d))),
    );
    assert.equal(after, before, 'listing wrote nothing');
  } finally {
    h.stop();
    await w.close();
  }
});

test('contract types', () => {
  const pick: Integration = { v: 1, type: 'asset.pick', requestId: 'r1', accept: ['image/*'] };
  const answer: Integration = { v: 1, type: 'asset.picked', requestId: 'r1', asset: null };
  const contact: Integration = {
    v: 1,
    type: 'contacts.selected',
    id: 'c1',
    displayName: 'Ada',
    address: 'off1x',
    email: 'ada@example.com',
  };
  const due: Integration = {
    v: 1,
    type: 'tasks.due',
    id: 't1',
    title: 'Pay rent',
    due: '2026-12-31T09:30',
    zone: 'Europe/Berlin',
    complete: false,
  };
  // @ts-expect-error an answer must name its request
  const noId: Integration = { v: 1, type: 'asset.picked', asset: null };
  // @ts-expect-error accept is a list of MIME patterns
  const badAccept: Integration = { v: 1, type: 'asset.pick', requestId: 'r1', accept: 'image/*' };
  const badEmail: Integration = {
    v: 1,
    type: 'contacts.selected',
    id: 'c1',
    displayName: 'Ada',
    address: 'off1x',
    // @ts-expect-error email is text
    email: 1,
  };
  const result: Promise<Asset | null> = Promise.resolve(null);
  // @ts-expect-error pickAsset needs a workspace
  void (() => pickAsset());
  assert.ok([pick, answer, contact, due, noId, badAccept, badEmail, result].length);
});
