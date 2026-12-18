// Real SDK replica tests (createReplicas from @suite/workspace/replicas). Each
// replica runs the Offline Protocol engine's WebAssembly build in Node behind
// a real Workspace, linked into one personal space over in-memory links.
// Presentation state and remote taps travel as real ephemeral messages, and
// image bytes as real attachment transfers through the shared file service.
// Not covered: Bonjour, WebRTC, the Python and React Native bindings,
// platform storage and physical devices.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createReplicas, type Replicas } from '@suite/workspace/replicas';
import type { Workspace } from '@suite/workspace';
import { AssetTracker, exampleAsset, exampleBytes } from '../shared/assets';
import { createDeck, listDecks } from '../shared/deck';
import { PresenterLink, RemoteLink, type LinkOptions } from '../shared/present';
import { Presenter, Remote } from '../shared/remote';
import { DeckSession } from '../shared/session';

const opts = { prefix: 'slides.' };
const hex = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');

async function withNet(fn: (net: Replicas) => Promise<void>, durable = false) {
  const net = await createReplicas({ names: ['mac', 'phone'], durable });
  try {
    await fn(net);
  } finally {
    await net.close();
  }
}

async function open(w: Workspace, space: string, deck: string) {
  const s = new DeckSession(w, space, deck, { flushMs: 20 });
  await s.open();
  return s;
}

/** A deck with titled slides, created on `w` and replicated. */
async function seed(net: Replicas, w: Workspace, titles: string[]) {
  const space = net.space!;
  const { deck } = await createDeck(w.data, space, titles[0]);
  const s = await open(w, space, deck);
  let last = s.slides[0].id;
  for (const t of titles.slice(1)) last = (await s.addSlide(last, { title: t }))!;
  await s.close();
  await net.converge(opts);
  return deck;
}

const titles = (s: DeckSession) => s.slides.map((x) => x.title);

function present(w: Workspace, s: DeckSession, extra: LinkOptions = {}) {
  const link = new PresenterLink(w, new Presenter(s.deck, s.slides.map((x) => x.id)), { heartbeatMs: 100, ...extra });
  link.start();
  return link;
}
function remote(w: Workspace, extra: LinkOptions = {}) {
  const link = new RemoteLink(w, new Remote(), { tickMs: 30, ...extra });
  link.start();
  return link;
}

test('first demo: the phone edits a title, then controls the Mac presentation', () =>
  withNet(async (net) => {
    const [mac, phone] = net.workspaces;
    const space = net.space!;
    const deck = await seed(net, mac, ['Offline Slides', 'Why offline', 'How it syncs', 'Demo']);
    const m = await open(mac, space, deck);
    const p = await open(phone, space, deck);
    assert.deepEqual(titles(p), ['Offline Slides', 'Why offline', 'How it syncs', 'Demo']);

    // 1. The phone edits a title; the Mac shows it.
    const second = p.slides[1];
    await p.editText(second.id, 'title', 'Why offline', 'Why offline matters');
    await p.flush();
    await net.waitFor(() => m.slide(second.id)?.title === 'Why offline matters', 'the title on the Mac');

    // 2. The Mac presents; the phone finds it and advances it twice.
    const show = present(mac, m);
    const ctl = remote(phone);
    await net.waitFor(() => ctl.status() === 'live', 'the remote to join');
    assert.equal(ctl.shown(), m.slides[0].id);
    assert.equal(ctl.remote.presenter, net.addresses[0]);
    assert.ok(await ctl.tap('next', p.slides.map((x) => x.id)));
    await net.waitFor(() => show.presenter.slide === second.id, 'the Mac to show slide 2');
    // The Mac's audience view shows the phone's edited title on that slide.
    assert.equal(m.slide(show.presenter.slide)!.title, 'Why offline matters');
    await net.waitFor(() => ctl.remote.pending === null, 'the tap to be acknowledged');
    assert.ok(await ctl.tap('next', p.slides.map((x) => x.id)));
    await net.waitFor(() => show.presenter.index === 2, 'slide 3');
    await net.waitFor(() => ctl.remote.state?.index === 2 && ctl.shown() === m.slides[2].id, 'the phone to follow');
    assert.deepEqual(show.connectedRemotes(), [net.addresses[1]]);

    // 3. The Mac's own keys move the phone too.
    show.prev();
    await net.waitFor(() => ctl.remote.state?.index === 1, 'the phone to see slide 2');
    show.stop();
    await net.waitFor(() => ctl.status() === 'searching', 'the remote to see the end');
    ctl.stop();
    await Promise.all([m.close(), p.close()]);
  }));

test('reconnecting the remote restores the current position without replaying old taps', () =>
  withNet(async (net) => {
    const [mac, phone] = net.workspaces;
    const space = net.space!;
    const deck = await seed(net, mac, ['One', 'Two', 'Three', 'Four', 'Five', 'Six']);
    const m = await open(mac, space, deck);
    const p = await open(phone, space, deck);
    const order = p.slides.map((x) => x.id);
    const show = present(mac, m);
    // Hold back packets on demand, as a transport that kept them would.
    let hold = false;
    const held: [string, string][] = [];
    const ctl = remote(phone, {
      transmit: (peer, content) => {
        if (hold && content.includes('remote.command')) {
          held.push([peer, content]);
          return Promise.resolve('held');
        }
        return phone.send(peer, content, true);
      },
    });
    await net.waitFor(() => ctl.status() === 'live', 'the remote to join');
    await ctl.tap('next', order);
    await net.waitFor(() => show.presenter.index === 1, 'slide 2');
    await net.waitFor(() => ctl.remote.pending === null, 'the ack');

    // A tap is made as the link drops, and kept somewhere.
    hold = true;
    await ctl.tap('next', order);
    hold = false;
    net.offline(phone);
    await net.waitFor(() => ctl.status() !== 'live', 'the remote to notice');
    // Taps while disconnected are refused at once, not queued.
    for (let i = 0; i < 3; i++) assert.equal(await ctl.tap('next', order), false);
    assert.match(ctl.problem ?? '', /Not connected/);
    // The Mac carries on by itself.
    show.next();
    show.next();
    show.next();
    assert.equal(show.presenter.index, 4);
    await net.settle(150);
    assert.equal(show.presenter.index, 4, 'nothing arrived from the phone while offline');

    net.online(phone);
    await net.waitFor(() => ctl.status() === 'live', 'the remote to rejoin');
    assert.equal(ctl.shown(), order[4], 'the phone shows where the Mac is');
    assert.equal(ctl.remote.state?.index, 4);
    // Deliver the kept tap now: it was made from an old state and is refused.
    const [peer, content] = held[0];
    await phone.send(peer, content, true);
    await net.waitFor(() => show.lastOutcome === 'stale', 'the old tap to be refused');
    assert.equal(show.presenter.index, 4, 'no old tap replayed');
    // A new tap works.
    assert.ok(await ctl.tap('next', order));
    await net.waitFor(() => show.presenter.index === 5, 'slide 6');
    show.stop();
    ctl.stop();
    await Promise.all([m.close(), p.close()]);
  }));

test('lost state packets are corrected by the next heartbeat', () =>
  withNet(async (net) => {
    const [mac, phone] = net.workspaces;
    const space = net.space!;
    const deck = await seed(net, mac, ['A', 'B', 'C']);
    const m = await open(mac, space, deck);
    let dropping = false,
      dropped = 0;
    const show = present(mac, m, {
      transmit: (peer, content) => {
        if (dropping && dropped < 1) {
          dropped++;
          return Promise.resolve('dropped');
        }
        return mac.send(peer, content, true);
      },
    });
    const ctl = remote(phone);
    await net.waitFor(() => ctl.status() === 'live', 'the remote to join');
    dropping = true;
    show.go(m.slides[2].id); // this broadcast is lost
    assert.equal(dropped, 1);
    // The next heartbeat (100 ms) brings the phone up to date.
    await net.waitFor(() => ctl.remote.state?.slide === m.slides[2].id, 'the heartbeat to correct the phone');
    show.stop();
    ctl.stop();
    await m.close();
  }));

test('concurrent offline edits to one slide merge: same title, notes and body', () =>
  withNet(async (net) => {
    const [mac, phone] = net.workspaces;
    const space = net.space!;
    const deck = await seed(net, mac, ['Roadmap', 'Risks']);
    const m = await open(mac, space, deck);
    const p = await open(phone, space, deck);
    const id = m.slides[1].id;
    const box = m.slide(id)!.boxes[0].id;
    await m.editText(id, { box }, '', 'Supply chain');
    await m.flush();
    await net.waitFor(() => p.slide(id)?.boxes[0]?.text === 'Supply chain', 'the body on the phone');

    net.offline(phone);
    await m.editText(id, 'title', 'Risks', 'Top risks');
    await m.editText(id, 'notes', '', 'Mention the port strike.');
    await p.editText(id, 'title', 'Risks', 'Risks 🌊 2027');
    await p.editText(id, { box }, 'Supply chain', 'Supply chain delays');
    await Promise.all([m.flush(), p.flush()]);
    assert.equal(m.slide(id)!.title, 'Top risks');
    assert.equal(p.slide(id)!.title, 'Risks 🌊 2027');

    net.online(phone);
    await net.converge(opts);
    await net.waitFor(() => m.slide(id)?.title === p.slide(id)?.title, 'both sessions to reload');
    assert.equal(m.slide(id)!.title, 'Top risks 🌊 2027', 'both title edits survive');
    assert.equal(p.slide(id)!.notes, 'Mention the port strike.');
    assert.equal(m.slide(id)!.boxes[0].text, 'Supply chain delays');
    await Promise.all([m.close(), p.close()]);
  }));

test('slide reorder conflicts: different moves both survive, a shared move resolves to one place', () =>
  withNet(async (net) => {
    const [mac, phone] = net.workspaces;
    const space = net.space!;
    const deck = await seed(net, mac, ['A', 'B', 'C', 'D', 'E']);
    const m = await open(mac, space, deck);
    const p = await open(phone, space, deck);
    const id = (t: string) => m.slides.find((s) => s.title === t)!.id;

    // Different slides moved on each side.
    net.offline(phone);
    await m.moveSlide(id('D'), 0);
    await p.moveSlide(id('A'), 4);
    assert.deepEqual(titles(m), ['D', 'A', 'B', 'C', 'E']);
    assert.deepEqual(titles(p), ['B', 'C', 'D', 'E', 'A']);
    net.online(phone);
    await net.converge(opts);
    await net.waitFor(() => titles(m).join() === titles(p).join(), 'the same order');
    assert.deepEqual(titles(m), ['D', 'B', 'C', 'E', 'A']);

    // The same slide moved to different places: one place wins, everywhere.
    net.offline(phone);
    await m.moveSlide(id('C'), 0);
    await p.moveSlide(id('C'), 4);
    net.online(phone);
    await net.converge(opts);
    await net.waitFor(() => titles(m).join() === titles(p).join(), 'the same order');
    const after = titles(m);
    assert.equal(after.filter((t) => t === 'C').length, 1, 'shown once');
    assert.ok(after[0] === 'C' || after[4] === 'C', after.join());
    assert.deepEqual(after.filter((t) => t !== 'C'), ['D', 'B', 'E', 'A']);

    // Both insert a new slide at the same place: both survive in one order.
    net.offline(phone);
    const fromMac = (await m.addSlide(m.slides[0].id, { title: 'Mac new' }))!;
    const fromPhone = (await p.addSlide(p.slides[0].id, { title: 'Phone new' }))!;
    net.online(phone);
    await net.converge(opts);
    await net.waitFor(() => titles(m).join() === titles(p).join() && m.slides.length === 7, 'both inserts');
    const both = titles(m);
    assert.deepEqual(both.slice(1, 3).sort(), ['Mac new', 'Phone new']);
    // Moving a slide next to the tied pair still lands exactly where dropped.
    await p.moveSlide(id('A'), 2);
    await net.converge(opts);
    await net.waitFor(() => titles(m).join() === titles(p).join(), 'the same order');
    assert.equal(titles(p)[2], 'A');
    assert.ok([fromMac, fromPhone].every((x) => p.slides.some((s) => s.id === x)));

    // Delete on the Mac while the phone edits and moves the same slide.
    const e = id('E');
    net.offline(phone);
    await m.deleteSlide(e);
    await p.editText(e, 'title', 'E', 'E edited');
    await p.moveSlide(e, 0);
    await p.flush();
    net.online(phone);
    await net.converge(opts);
    await net.waitFor(() => titles(m).join() === titles(p).join(), 'the same order');
    assert.equal(titles(p).some((t) => t.startsWith('E')), false, 'the deletion holds');
    assert.equal(p.deleted()[0].title, 'E edited', 'the edit is kept on the deleted slide');
    await Promise.all([m.close(), p.close()]);
  }));

test('images: the phone shows missing bytes, then receives and verifies them; reads offline after', () =>
  withNet(async (net) => {
    const [mac, phone] = net.workspaces;
    const space = net.space!;
    const deck = await seed(net, mac, ['Photo slide']);
    const m = await open(mac, space, deck);
    const p = await open(phone, space, deck);
    const slide = m.slides[0].id;
    // The Mac places a labelled example image, as Photos or Drive would hand one over.
    const asset = await exampleAsset(mac.files, 'amber');
    await m.insertImage(slide, asset);
    await net.waitFor(() => (p.slide(slide)?.images.length ?? 0) === 1, 'the reference on the phone');
    await net.waitFor(() => phone.snapshot().nearby.includes(net.addresses[0]), 'the Mac nearby');

    const t = new AssetTracker(phone, space, { auto: false, tickMs: 0, onSaved: (h) => void p.recordHolder(h) });
    t.start();
    t.watch(p.imageRefs());
    await net.waitFor(() => t.status(asset.hash).status !== 'checking', 'the cache check');
    assert.deepEqual(t.status(asset.hash), { status: 'peer', holder: net.addresses[0] }, 'missing here, available from the Mac');
    assert.equal(await phone.files.read(asset.hash), null);

    await t.request(asset.hash);
    assert.equal(t.status(asset.hash).status === 'transferring' || t.status(asset.hash).status === 'local', true);
    await net.waitFor(() => t.status(asset.hash).status === 'local', 'the bytes on the phone');
    const bytes = (await t.read(asset.hash))!;
    assert.deepEqual(bytes, exampleBytes('amber'));
    assert.equal(hex(bytes), asset.hash, 'verified against the reference');
    // The phone records itself as a holder, so it can serve the Mac's other devices.
    await net.waitFor(() => (m.slide(slide)?.holders[asset.hash] ?? []).includes(net.addresses[1]), 'the holder record');

    // With the Mac gone, the phone still reads its verified copy.
    net.offline(mac);
    const fresh = new AssetTracker(phone, space, { tickMs: 0 });
    fresh.start();
    fresh.watch(p.imageRefs());
    await net.waitFor(() => fresh.status(asset.hash).status === 'local', 'local while the Mac is away');
    assert.equal(hex((await fresh.read(asset.hash))!), asset.hash);
    t.close();
    fresh.close();
    await Promise.all([m.close(), p.close()]);
  }));

test('images: a holder that is away shows missing; it arrives by itself when the holder returns', () =>
  withNet(async (net) => {
    const [mac, phone] = net.workspaces;
    const space = net.space!;
    const deck = await seed(net, mac, ['Photo slide']);
    const m = await open(mac, space, deck);
    const p = await open(phone, space, deck);
    const slide = m.slides[0].id;
    const asset = await exampleAsset(mac.files, 'sea');
    await m.insertImage(slide, asset);
    await net.waitFor(() => (p.slide(slide)?.images.length ?? 0) === 1, 'the reference');
    net.offline(mac);
    await net.waitFor(() => !phone.snapshot().nearby.includes(net.addresses[0]), 'the Mac away');
    const t = new AssetTracker(phone, space, { tickMs: 0 });
    t.start();
    t.watch(p.imageRefs());
    await net.waitFor(() => t.status(asset.hash).status === 'missing', 'missing');
    assert.deepEqual(t.status(asset.hash), { status: 'missing', reason: 'holder_away', holders: [net.addresses[0]] });
    net.online(mac);
    await net.waitFor(() => t.status(asset.hash).status === 'local', 'fetched on reconnect');
    assert.equal(hex((await t.read(asset.hash))!), asset.hash);
    t.close();
    await Promise.all([m.close(), p.close()]);
  }));

test('durable restart keeps decks, order, text and downloaded images; the presentation does not survive', () =>
  withNet(async (net) => {
    const space = net.space!;
    let [mac, phone] = net.workspaces;
    const deck = await seed(net, mac, ['Intro', 'Middle', 'End']);
    let m = await open(mac, space, deck);
    let p = await open(phone, space, deck);
    const end = m.slides[2].id;
    await p.moveSlide(end, 0);
    await p.editText(end, 'notes', '', 'Start with the ending 👋');
    await p.flush();
    const asset = await exampleAsset(mac.files, 'amber');
    await m.insertImage(end, asset);
    await net.converge(opts);
    await net.waitFor(() => p.slide(end)?.images.length === 1, 'the image reference');
    const t = new AssetTracker(phone, space, { tickMs: 0 });
    t.start();
    t.watch(p.imageRefs());
    await net.waitFor(() => t.status(asset.hash).status === 'local', 'the bytes on the phone');
    t.close();

    const show = present(mac, m);
    const ctl = remote(phone);
    await net.waitFor(() => ctl.status() === 'live', 'the remote');
    await Promise.all([m.close(), p.close()]);
    ctl.stop();
    show.stop();

    // Restart both, the Mac first, then the phone with the Mac away.
    mac = await net.restart(0);
    net.offline(0);
    phone = await net.restart(1);
    p = await open(phone, space, deck);
    assert.deepEqual(titles(p), ['End', 'Intro', 'Middle']);
    assert.equal(p.slide(end)!.notes, 'Start with the ending 👋');
    const again = new AssetTracker(phone, space, { tickMs: 0 });
    again.start();
    again.watch(p.imageRefs());
    await net.waitFor(() => again.status(asset.hash).status === 'local', 'the cached image after restart');
    assert.equal(hex((await again.read(asset.hash))!), asset.hash);
    again.close();
    // No presentation is running after a restart: a new remote finds nothing.
    net.online(0);
    const late = remote(phone);
    await net.settle(300);
    assert.equal(late.status(), 'searching');
    late.stop();
    m = await open(mac, space, deck);
    assert.deepEqual(titles(m), ['End', 'Intro', 'Middle']);
    assert.equal((await listDecks(mac.data, space))[0].title, 'Intro');
    await Promise.all([m.close(), p.close()]);
  }, true));
