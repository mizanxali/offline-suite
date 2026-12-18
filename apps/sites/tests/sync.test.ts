// Real SDK replica tests (createReplicas from @suite/workspace/replicas). Each
// replica runs the Offline Protocol engine's WebAssembly build in Node behind
// a real Workspace, linked into one personal space over in-memory links that
// a test can cut. Image bytes go through the real attachment request/provide
// path and the shared file service's hash check. Not covered: Bonjour,
// WebRTC, the Python and React Native bindings, platform storage, screens or
// physical devices.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createReplicas, type Replicas } from '@suite/workspace/replicas';
import type { Workspace } from '@suite/workspace';
import type { Asset } from '@suite/contracts';
import { SiteModel, type ModelOptions } from '../shared/site';
import { parse, pageLinks, assetRefs, imageMarkup } from '../shared/markup';
import { C, pageDoc } from '../shared/schema';
import { createSite, listPages, publish, readSite, setPageMeta } from '../shared/store';
import { sampleBanner, encodePng } from '../shared/png';

const prefix = 'sites.';
const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');

async function open(w: Workspace, net: Replicas, site: string, options: ModelOptions = {}) {
  const m = new SiteModel(w, net.space!, site, { timeoutMs: 2000, ...options });
  await m.start();
  return m;
}
/** The published page a reader shows for `id`, from verified snapshots only. */
function shownPage(m: SiteModel, id: string) {
  const s = m.getState();
  const entry = s.view.shown?.pages.find((p) => p.id === id);
  return entry ? (s.snapshots.get(entry.snap) ?? null) : null;
}
async function appendBody(w: Workspace, space: string, site: string, page: string, text: string) {
  const doc = pageDoc(site, page);
  const n = Array.from(await w.data.textValue(space, doc, C.body)).length;
  await w.data.textInsert(space, doc, C.body, n, text);
  await w.data.flush(space, doc);
}
function png(seed: number) {
  const rgb = new Uint8Array(64 * 48 * 3);
  for (let i = 0; i < rgb.length; i++) rgb[i] = (i * seed) & 0xff;
  return encodePng(64, 48, rgb);
}

test('first demo: a wiki published on the Mac is browsed on the phone after the Mac disconnects, across a restart', async () => {
  const net = await createReplicas({ names: ['mac', 'phone'], durable: true });
  let [mac, phone] = net.workspaces;
  const space = net.space!;
  const site = await createSite(mac, space, { title: 'Field station', sample: true });
  const macModel = await open(mac, net, site);
  let phoneModel = await open(phone, net, site);
  try {
    const release = await macModel.publish();
    assert.equal(release.number, 1);
    const image = release.assets[0];

    // The phone receives the release and fetches the image by itself.
    await net.waitFor(
      () =>
        phoneModel.getState().view.upToDate && phoneModel.getState().view.shown?.id === release.id,
      'the release on the phone',
    );
    const bytes = (await phone.files.read(image.hash))!;
    assert.equal(sha(bytes), image.hash);
    assert.deepEqual(bytes, sampleBanner());
    // The phone records itself as a holder, so it could serve the image too.
    await net.waitFor(
      async () =>
        !!(await readSite(mac.data, space, site))?.holders[image.hash]?.includes(net.addresses[1]),
      'the phone holder record',
    );
    await net.converge({ prefix });

    // The Mac leaves. The phone navigates: home -> linked page, with the image.
    net.offline(mac);
    await net.settle(100);
    const browse = (m: SiteModel) => {
      const shown = m.getState().view.shown!;
      const home = shownPage(m, shown.home)!;
      const blocks = parse(home.body);
      assert.match(home.title, /Home/);
      assert.deepEqual(assetRefs(blocks), [image.hash]);
      const links = pageLinks(blocks);
      assert.ok(links.length >= 2);
      const next = shownPage(m, links[0])!;
      assert.equal(next.title, 'Getting started');
      assert.ok(pageLinks(parse(next.body)).includes(shown.home), 'and a link back home');
      assert.deepEqual(m.availability(image.hash), { status: 'local' });
    };
    browse(phoneModel);
    assert.deepEqual(await phoneModel.read(image.hash), sampleBanner());

    // Restart the phone with the Mac still away.
    phoneModel.close();
    phone = await net.restart(1);
    phoneModel = await open(phone, net, site);
    assert.equal(phoneModel.getState().view.shown?.id, release.id);
    assert.ok(phoneModel.getState().view.upToDate);
    browse(phoneModel);
    assert.equal(sha((await phoneModel.read(image.hash))!), image.hash);
  } finally {
    macModel.close();
    phoneModel.close();
    await net.close();
  }
});

test('draft edits stay out of the published version, and a reader keeps the previous complete version while a new image arrives', async () => {
  const net = await createReplicas({ names: ['mac', 'phone'] });
  const [mac, phone] = net.workspaces;
  const space = net.space!;
  const site = await createSite(mac, space, { title: 'Wiki', sample: true });
  const macModel = await open(mac, net, site);
  // No automatic fetches, so the test controls when bytes move.
  const phoneModel = await open(phone, net, site, { autoFetch: false });
  try {
    const v1 = await macModel.publish();
    await net.waitFor(
      () => !!phoneModel.getState().view.target?.release,
      'v1 manifest on the phone',
    );
    assert.equal(
      phoneModel.getState().view.shown,
      null,
      'nothing is shown before the image arrives',
    );
    assert.equal(phoneModel.availability(v1.assets[0].hash).status, 'peer');
    await phoneModel.fetchMissing();
    await net.waitFor(() => phoneModel.getState().view.upToDate, 'v1 complete on the phone');

    // A draft edit replicates as a draft but does not change what readers see.
    await appendBody(mac, space, site, v1.home, '\n\nDraft only line.');
    await net.waitFor(
      () => phoneModel.page(v1.home)?.body.includes('Draft only line.') ?? false,
      'the draft on the phone',
    );
    assert.ok(!shownPage(phoneModel, v1.home)!.body.includes('Draft only line.'));
    assert.ok(phoneModel.getState().dirty, 'the phone also sees unpublished changes');

    // v2 adds a new image. The phone gets the manifest but not yet the bytes.
    const photo = png(7);
    const ref = await macModel.addImage({ bytes: photo, name: 'Cairn.png', mime: 'image/png' });
    await appendBody(mac, space, site, v1.home, '\n\n' + imageMarkup('The second cairn', ref.hash));
    await macModel.touch(v1.home);
    const v2 = await macModel.publish();
    await net.waitFor(
      () =>
        phoneModel.getState().view.target?.id === v2.id &&
        !!phoneModel.getState().view.target?.release,
      'the v2 manifest on the phone',
    );
    let view = phoneModel.getState().view;
    assert.equal(view.shown?.id, v1.id, 'still showing v1');
    assert.equal(view.upToDate, false);
    assert.deepEqual(
      view.target!.assetsMissing.map((a) => a.hash),
      [ref.hash],
    );
    assert.ok(!shownPage(phoneModel, v1.home)!.body.includes('Draft only line.'));

    // The Mac leaves before the image moves: the phone shows why and keeps v1.
    net.offline(mac);
    await net.settle(50);
    await phoneModel.fetchMissing();
    const missing = phoneModel.availability(ref.hash);
    assert.ok(
      missing.status === 'transferring' || missing.status === 'unavailable',
      JSON.stringify(missing),
    );
    assert.match(phoneModel.describe(ref.hash), /Waiting for|Missing/);
    await net.settle(300);
    assert.equal(phoneModel.getState().view.shown?.id, v1.id);

    // The Mac returns. The image arrives and is verified, then v2 shows.
    net.online(mac);
    await net.waitFor(
      async () => {
        if (phoneModel.availability(ref.hash).status === 'unavailable')
          await phoneModel.retry(ref.hash);
        return phoneModel.getState().view.upToDate;
      },
      'v2 complete on the phone',
      15000,
    );
    view = phoneModel.getState().view;
    assert.equal(view.shown?.id, v2.id);
    assert.deepEqual(await phone.files.read(ref.hash), photo);
    assert.ok(shownPage(phoneModel, v2.home)!.body.includes('Draft only line.'));
  } finally {
    macModel.close();
    phoneModel.close();
    await net.close();
  }
});

test('concurrent offline edits and publishes converge on one consistent published version', async () => {
  const net = await createReplicas({ names: ['mac', 'phone'] });
  const [mac, phone] = net.workspaces;
  const space = net.space!;
  const site = await createSite(mac, space, { title: 'Wiki', sample: true });
  const macModel = await open(mac, net, site);
  const phoneModel = await open(phone, net, site);
  try {
    const v1 = await macModel.publish();
    await net.waitFor(
      () => phoneModel.getState().view.upToDate && phoneModel.getState().view.shown?.id === v1.id,
      'v1 on the phone',
    );
    const [home, guide] = [v1.pages[0].id, v1.pages[1].id];

    net.offline(phone);
    await appendBody(mac, space, site, home, '\n\nMac line.');
    await setPageMeta(mac.data, space, site, guide, { title: 'Start here' });
    await macModel.touch(home);
    const macRel = await publish(mac, space, site);
    await appendBody(phone, space, site, guide, '\n\nPhone line.');
    await phoneModel.touch(guide);
    const phoneRel = await publish(phone, space, site);
    assert.equal(macRel.number, 2);
    assert.equal(phoneRel.number, 2);

    net.online(phone);
    await net.converge({ prefix });
    await net.waitFor(
      () =>
        macModel.getState().view.shown?.id === phoneModel.getState().view.shown?.id &&
        phoneModel.getState().view.upToDate &&
        macModel.getState().view.upToDate,
      'both devices to show the same release',
    );
    const shown = macModel.getState().view.shown!;
    assert.ok([macRel.id, phoneRel.id].includes(shown.id));
    // The same verified page snapshots on both devices.
    for (const p of shown.pages)
      assert.deepEqual(shownPage(macModel, p.id), shownPage(phoneModel, p.id));
    // Both draft edits survived the merge, so the next publish carries both.
    const pages = await listPages(phone.data, space, site);
    const body = (id: string) => pages.find((p) => p.id === id)!.body;
    assert.ok(body(home).includes('Mac line.'));
    assert.ok(body(guide).includes('Phone line.'));
    assert.equal(pages.find((p) => p.id === guide)!.title, 'Start here');
    await phoneModel.touch(home);
    assert.ok(phoneModel.getState().dirty);
    const v3 = await phoneModel.publish();
    assert.equal(v3.number, 3);
    await net.waitFor(() => macModel.getState().view.shown?.id === v3.id, 'v3 on the Mac');
    assert.ok(shownPage(macModel, home)!.body.includes('Mac line.'));
    assert.ok(shownPage(macModel, guide)!.body.includes('Phone line.'));
  } finally {
    macModel.close();
    phoneModel.close();
    await net.close();
  }
});

test('an image selected in Photos on another device shows as missing, then is received and verified', async () => {
  const net = await createReplicas({ names: ['mac', 'phone'] });
  const [mac, phone] = net.workspaces;
  const space = net.space!;
  const [, phoneAddr] = net.addresses;
  const site = await createSite(mac, space, { title: 'Wiki' });
  const macModel = await open(mac, net, site, { timeoutMs: 1500 });
  const phoneModel = await open(phone, net, site);
  try {
    // Photos on the phone stored a picture in the shared hash cache. Sites on
    // the Mac receives its asset.selected record, which names the phone as holder.
    const photo = png(13);
    const stored = await phone.files.put(photo);
    const asset: Asset = {
      hash: stored.hash,
      size: stored.size,
      mime: 'image/png',
      name: 'IMG_0042.png',
      holder: phoneAddr,
    };

    net.offline(phone);
    await net.settle(50);
    await macModel.addAsset(asset);
    assert.equal(await mac.files.read(asset.hash), null);
    await net.waitFor(
      () => macModel.availability(asset.hash).status === 'unavailable',
      'a missing image on the Mac',
      8000,
    );
    assert.match(macModel.describe(asset.hash), /Missing/);

    net.online(phone);
    await net.waitFor(
      async () => {
        if (macModel.availability(asset.hash).status === 'unavailable')
          await macModel.retry(asset.hash);
        return macModel.availability(asset.hash).status === 'local';
      },
      'the image on the Mac',
      15000,
    );
    const got = (await mac.files.read(asset.hash))!;
    assert.equal(sha(got), asset.hash);
    assert.deepEqual(got, photo);

    // Used on a page and published, the phone already holds it, so the release is complete at once.
    const [home] = await listPages(mac.data, space, site);
    await appendBody(mac, space, site, home.id, '\n\n' + imageMarkup('From Photos', asset.hash));
    await macModel.touch(home.id);
    const rel = await macModel.publish();
    assert.deepEqual(rel.assets[0].holders.sort(), [...net.addresses].sort());
    await net.waitFor(
      () => phoneModel.getState().view.shown?.id === rel.id,
      'the release on the phone',
    );
    // Sites wrote only sites.* documents on either device.
    for (const w of [mac, phone])
      assert.ok((await w.data.listDocs(space)).every((d) => d.startsWith('sites.')));
  } finally {
    macModel.close();
    phoneModel.close();
    await net.close();
  }
});
