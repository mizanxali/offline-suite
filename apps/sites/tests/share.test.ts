// Real SDK replicas in Node (createReplicas, link: false): Alice publishes a
// wiki in her personal space and shares the release into a reader space
// with Bob, who is not one of her devices. Carol is not invited. Not
// covered: the screens (no "Share with a person" button yet), Bonjour,
// WebRTC, the Python and React Native bindings or physical devices.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createReplicas } from '@suite/workspace/replicas';
import type { Workspace } from '@suite/workspace';
import { listReleases, publish, readSnapshot, readSite, listPages, createSite } from '../shared/store';
import { fetchSharedImage, shareRelease } from '../shared/share';
import { resolveView } from '../shared/view';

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
