// Real SDK replicas in Node (createReplicas, link: false): Alice publishes a
// wiki in her personal space and shares the release into a reader space
// with Bob, who is not one of her devices. Carol is not invited, or is a
// second reader. Covers the shared logic the "Share with a person" panel and
// the reader mode call (`shareSite`, `syncReaders`, `listSharedSites`,
// `SiteModel` over a reader space). Not covered: the screens themselves,
// Bonjour, WebRTC, the Python and React Native bindings or physical devices.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createReplicas, type Replicas } from '@suite/workspace/replicas';
import type { Workspace } from '@suite/workspace';
import {
  listReleases,
  publish,
  readSnapshot,
  readSite,
  listPages,
  createSite,
} from '../shared/store';
import {
  fetchSharedImage,
  listSharedSites,
  shareRelease,
  shareSite,
  syncReaders,
} from '../shared/share';
import { resolveView } from '../shared/view';
import { SiteModel } from '../shared/site';
import { imageMarkup } from '../shared/markup';
import { C, pageDoc } from '../shared/schema';
import { encodePng } from '../shared/png';

function saved(w: Workspace) {
  const hashes = new Set<string>();
  const unavailable = new Set<string>();
  w.onEvent((e) => {
    if (e.type === 'asset_saved' && typeof e.hash === 'string') hashes.add(e.hash);
    if (e.type === 'data_attachment_unavailable' && typeof e.hash === 'string') unavailable.add(e.hash);
  });
  return { hashes, unavailable };
}

test('a published release shared into a reader space opens for an invited person, with its image', async () => {
  const net = await createReplicas({ count: 3, names: ['alice', 'bob', 'carol'], link: false });
  try {
    const [alice, bob, carol] = net.workspaces;
    for (const w of net.workspaces) await w.create();
    const [, b] = net.addresses;
    const own = alice.snapshot().space!;
    const site = await createSite(alice, own, { title: 'Field station', sample: true });
    const release = await publish(alice, own, site);
    assert.ok(release.assets.length >= 1, 'the sample wiki has an image');

    const readers = await alice.createSpace('Field station readers');
    await alice.invite(readers, b);
    await shareRelease(alice, own, readers, site, release.id);
    await assert.rejects(() => shareRelease(alice, own, own, site, release.id));

    // Bob reads the release from the reader space; drafts stayed private.
    await net.waitFor(async () => (await readSite(bob.data, readers, site))?.current === release.id, 'the pointer');
    await net.waitFor(async () => (await listReleases(bob.data, readers, site)).length === 1, 'the manifest');
    const [got] = await listReleases(bob.data, readers, site);
    assert.equal(got.id, release.id);
    await net.waitFor(async () => {
      for (const p of got.pages) if (!(await readSnapshot(bob.data, readers, site, p.snap))) return false;
      return true;
    }, 'every page');
    assert.deepEqual(await listPages(bob.data, readers, site), [], 'no draft pages in the reader space');
    const snaps = new Set(got.pages.map((p) => p.snap));
    let view = resolveView(release.id, [got], (s) => snaps.has(s), () => false);
    assert.equal(view.shown, null, 'not shown until the image is here');
    assert.equal(view.target?.assetsMissing.length, got.assets.length);

    // The image comes from Alice's device, which granted it to the space.
    const bobSaved = saved(bob);
    for (const image of got.assets) await fetchSharedImage(bob, readers, image);
    await net.waitFor(() => got.assets.every((a) => bobSaved.hashes.has(a.hash)), 'the image');
    const here = new Set<string>();
    for (const a of got.assets) if (await bob.files.has(a.hash)) here.add(a.hash);
    view = resolveView(release.id, [got], (s) => snaps.has(s), (h) => here.has(h));
    assert.equal(view.shown?.id, release.id);
    assert.equal(view.upToDate, true);

    // Carol is not in the space: she cannot ask there, and a direct ask is declined.
    assert.deepEqual(await listReleases(carol.data, readers, site), []);
    await assert.rejects(() => fetchSharedImage(carol, readers, got.assets[0]));
    const carolSaved = saved(carol);
    const image = got.assets[0];
    await carol.files.requestShared(image.holders[0], image.hash, image.size);
    await net.waitFor(() => carolSaved.unavailable.has(image.hash), 'a refusal');
    assert.equal(await carol.files.has(image.hash), false);
  } finally {
    await net.close();
  }
});

// ---- Share with a person, re-publish, remove, reader mode -------------------

const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
function png(seed: number) {
  const rgb = new Uint8Array(40 * 30 * 3);
  for (let i = 0; i < rgb.length; i++) rgb[i] = (i * seed + 11) & 0xff;
  return encodePng(40, 30, rgb);
}
async function open(w: Workspace, space: string, site: string) {
  const m = new SiteModel(w, space, site, { timeoutMs: 3000 });
  await m.start();
  return m;
}
/** Links `joiner` into `owner`'s personal space with a link code. */
async function link(net: Replicas, owner: Workspace, joiner: Workspace) {
  await joiner.join(await owner.issue());
  await net.waitFor(() => joiner.snapshot().space === owner.snapshot().space, 'link');
  await net.waitFor(async () => {
    await owner.refresh();
    await joiner.refresh();
    return owner.snapshot().devices.length === 2 && joiner.snapshot().devices.length === 2;
  }, 'rosters');
}
/** Adds a new image to the home page and returns its hash. */
async function addImage(m: SiteModel, w: Workspace, space: string, seed: number) {
  const bytes = png(seed);
  const ref = await m.addImage({ bytes, name: `Plot ${seed}.png`, mime: 'image/png' });
  const home = m.getState().site!.home;
  const doc = pageDoc(m.site, home);
  const n = Array.from(await w.data.textValue(space, doc, C.body)).length;
  await w.data.textInsert(space, doc, C.body, n, '\n\n' + imageMarkup(`Plot ${seed}`, ref.hash) + '\n');
  await w.data.flush(space, doc);
  await m.touch(home);
  return { hash: ref.hash, bytes };
}
/** Waits until a reader model shows `release` complete, fetching what is missing. */
async function shows(net: Replicas, m: SiteModel, release: string, what: string) {
  await net.waitFor(async () => {
    const s = m.getState();
    if (s.view.shown?.id === release && s.view.upToDate) return true;
    if (s.view.target?.assetsMissing.length) await m.fetchMissing();
    return false;
  }, what);
}

test('share with a person: a later publish re-shares by itself and the reader sees the new release and image', async () => {
  const net = await createReplicas({ count: 2, names: ['alice', 'bob'], link: false });
  const models: SiteModel[] = [];
  try {
    const [alice, bob] = net.workspaces;
    for (const w of net.workspaces) await w.create();
    const [, b] = net.addresses;
    const own = alice.snapshot().space!;
    const bobOwn = bob.snapshot().space!;
    const site = await createSite(alice, own, { title: 'Field station', sample: true });
    const am = await open(alice, own, site);
    models.push(am);
    // Nothing to share before the first publish.
    await assert.rejects(() => shareSite(alice, own, site, { peer: b }), /Publish the site first/);
    const v1 = await am.publish();

    await assert.rejects(() => shareSite(alice, own, site, { peer: 'not-an-address' }), /off1/);
    await assert.rejects(() => shareSite(alice, own, site, { peer: alice.snapshot().address }));
    const space = await shareSite(alice, own, site, { name: 'Field station readers', peer: b });
    assert.deepEqual((await readSite(alice.data, own, site))?.readers, [space]);
    assert.deepEqual((await alice.members(space))?.sort(), net.addresses.slice().sort());
    // Sharing again into the same space with the same person changes nothing.
    assert.equal(await shareSite(alice, own, site, { space, peer: b }), space);
    assert.deepEqual((await readSite(alice.data, own, site))?.readers, [space]);
    // Alice's own site is not "shared with me" on her device.
    assert.deepEqual(await listSharedSites(alice, own), []);

    // Bob finds it in reader mode and opens it read only, with the image.
    await net.waitFor(async () => (await listSharedSites(bob, bobOwn)).length === 1, 'Bob lists the site');
    const [found] = await listSharedSites(bob, bobOwn);
    assert.equal(found.space.id, space);
    assert.equal(found.space.name, 'Field station readers');
    assert.equal(found.site.title, 'Field station');
    assert.equal(found.member, true);
    const bm = await open(bob, space, site);
    models.push(bm);
    assert.equal(bm.readOnly, true);
    await shows(net, bm, v1.id, 'v1 for Bob');
    for (const a of v1.assets) assert.equal(bm.availability(a.hash).status, 'local');

    // Alice edits, adds an image and publishes: the reader space moves by itself.
    const added = await addImage(am, alice, own, 7);
    const v2 = await am.publish();
    assert.equal(v2.number, 2);
    assert.equal((await readSite(alice.data, space, site))?.current, v2.id, 'pointer moved on publish');
    assert.ok((await alice.files.shared(space)).includes(added.hash), 'new image granted to the space');
    await shows(net, bm, v2.id, 'v2 for Bob');
    const got = await bm.read(added.hash);
    assert.ok(got);
    assert.equal(sha(got!), sha(added.bytes));
    assert.equal(bm.getState().releases.length, 2, 'Bob holds both releases');

    // A sync with nothing new moves nothing.
    assert.deepEqual((await syncReaders(alice, own)).moved, []);
  } finally {
    models.forEach((m) => m.close());
    await net.close();
  }
});

test('a publish from a linked device reaches the reader space when the member device syncs', async () => {
  const net = await createReplicas({ count: 3, names: ['alice-mac', 'alice-phone', 'bob'], link: false });
  try {
    const [mac, phone, bob] = net.workspaces;
    await mac.create();
    await bob.create();
    await link(net, mac, phone);
    const own = mac.snapshot().space!;
    const site = await createSite(mac, own, { title: 'Handbook' });
    const v1 = await publish(mac, own, site);
    const space = await shareSite(mac, own, site, { peer: net.addresses[2] });
    await net.waitFor(async () => (await readSite(bob.data, space, site))?.current === v1.id, 'v1');

    // The phone is not in the reader space, so its publish cannot move the pointer itself.
    await net.waitFor(async () => (await readSite(phone.data, own, site))?.readers.length === 1, 'readers record');
    const pm = await open(phone, own, site);
    try {
      const home = pm.getState().site!.home;
      await phone.data.textInsert(own, pageDoc(site, home), C.body, 0, 'From the phone. ');
      await phone.data.flush(own, pageDoc(site, home));
      await pm.touch(home);
      const v2 = await pm.publish();
      assert.deepEqual((await syncReaders(phone, own)).moved, [], 'the phone is not a member');
      // The Mac (what useReaderSync runs when the publish arrives) moves it.
      await net.waitFor(async () => (await readSite(mac.data, own, site))?.current === v2.id, 'publish reaches the Mac');
      await net.waitFor(async () => (await listReleases(mac.data, own, site)).some((r) => r.id === v2.id), 'manifest');
      const { moved } = await syncReaders(mac, own);
      assert.deepEqual(moved, [{ site, space, release: v2.id }]);
      await net.waitFor(async () => (await readSite(bob.data, space, site))?.current === v2.id, 'v2 for Bob');
    } finally {
      pm.close();
    }
  } finally {
    await net.close();
  }
});

test('removing a member: they keep what they had, and get no later versions or images', async () => {
  const net = await createReplicas({ count: 3, names: ['alice', 'bob', 'carol'], link: false });
  const models: SiteModel[] = [];
  try {
    const [alice, bob, carol] = net.workspaces;
    for (const w of net.workspaces) await w.create();
    const [a, b, c] = net.addresses;
    const own = alice.snapshot().space!;
    const site = await createSite(alice, own, { title: 'Field station', sample: true });
    const am = await open(alice, own, site);
    models.push(am);
    const v1 = await am.publish();
    const space = await shareSite(alice, own, site, { peer: b });
    await shareSite(alice, own, site, { space, peer: c });
    assert.deepEqual((await alice.members(space))?.sort(), [a, b, c].sort());
    // Only the device that created the space changes its members.
    await assert.rejects(() => bob.removeMember(space, c));

    const bm = await open(bob, space, site);
    const cm = await open(carol, space, site);
    models.push(bm, cm);
    await shows(net, bm, v1.id, 'v1 for Bob');
    await shows(net, cm, v1.id, 'v1 for Carol');

    await alice.removeMember(space, b);
    assert.deepEqual((await alice.members(space))?.sort(), [a, c].sort());
    await net.waitFor(async () => !(await bob.spaces()).some((x) => x.id === space), 'Bob removed');

    const added = await addImage(am, alice, own, 9);
    const v2 = await am.publish();
    await shows(net, cm, v2.id, 'v2 for Carol');
    await net.settle(400);
    // Bob keeps v1 and still reads it; v2 never reaches him.
    assert.equal((await readSite(bob.data, space, site))?.current, v1.id);
    assert.equal(bm.getState().view.shown?.id, v1.id);
    const [kept] = (await listSharedSites(bob, bob.snapshot().space!)).filter((x) => x.space.id === space);
    assert.equal(kept?.member, false, 'listed as no longer shared');
    // His request for the new image is refused, in the space and directly.
    await assert.rejects(() => bob.files.requestShared(a, added.hash, added.bytes.length, space));
    let refused = false;
    const off = bob.onEvent((e) => {
      if (e.type === 'data_attachment_unavailable' && e.hash === added.hash) refused = true;
    });
    await bob.files.requestShared(a, added.hash, added.bytes.length);
    await net.waitFor(() => refused, 'refusal');
    off();
    assert.equal(await bob.files.has(added.hash), false);
  } finally {
    models.forEach((m) => m.close());
    await net.close();
  }
});

test('reader mode is read only: no drafts, no publishing, no writes into the reader space', async () => {
  const net = await createReplicas({ count: 2, names: ['alice', 'bob'], link: false });
  let bm: SiteModel | null = null;
  try {
    const [alice, bob] = net.workspaces;
    for (const w of net.workspaces) await w.create();
    const own = alice.snapshot().space!;
    const site = await createSite(alice, own, { title: 'Field station', sample: true });
    const v1 = await publish(alice, own, site);
    const space = await shareSite(alice, own, site, { peer: net.addresses[1] });
    await net.waitFor(async () => (await listReleases(bob.data, space, site)).length === 1, 'release');
    const before = (await bob.data.listDocs(space)).sort();

    bm = await open(bob, space, site);
    await shows(net, bm, v1.id, 'v1 for Bob');
    const s = bm.getState();
    assert.equal(s.readOnly, true);
    assert.equal(s.draft, null);
    assert.equal(s.dirty, false);
    assert.deepEqual(s.tree, []);
    assert.deepEqual(s.check, { problems: [], warnings: [] });
    assert.deepEqual(s.site?.readers, [], 'the reader space carries no reader list');
    assert.deepEqual(s.site?.assets, {}, 'no draft assets');
    await assert.rejects(() => bm!.publish(), /shared with you/);
    await assert.rejects(() => bm!.addImage({ bytes: png(3), name: 'x.png', mime: 'image/png' }), /shared with you/);
    assert.match(bm.describe('0'.repeat(64)), /no device sharing this site/);

    // Fetching the image recorded no holder in the reader space and created no documents.
    await net.settle(300);
    assert.deepEqual((await readSite(bob.data, space, site))?.holders, {});
    assert.deepEqual((await bob.data.listDocs(space)).sort(), before);
    await net.converge({ prefix: 'sites.', space, among: [alice, bob] });
    assert.deepEqual((await readSite(alice.data, space, site))?.holders, {});
  } finally {
    bm?.close();
    await net.close();
  }
});
