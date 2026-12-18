// Real SDK replica tests (createReplicas from @suite/workspace/replicas): the
// engine's WebAssembly build in Node behind real Workspaces, joined by
// in-memory links a test can cut. Signaling uses the SDK's own encrypted
// messages, ephemeral sends and the workspace inbox. Media is the FakeMedia
// stand-in (no WebRTC in Node); the real WebRTC session is exercised by
// tests/browser.mjs in Chromium.
//
// Three replicas: Alice's Mac and Alice's phone (linked into one personal
// space) and Bob, a separate person.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createReplicas, type Replicas } from '@suite/workspace/replicas';
import type { Workspace } from '@suite/workspace';
import { CallManager, type Options } from '../shared/calls';
import { encodePacket, newCallId } from '../shared/protocol';
import { FakeMedia, type FakeOptions } from './fake';
import { RingWatcher } from '../../../clients/shared/rings';

const MAC = 0,
  PHONE = 1,
  BOB = 2;

async function withPeople(fn: (net: Replicas) => Promise<void>, durable = false) {
  const net = await createReplicas({
    count: 3,
    names: ['alice-mac', 'alice-phone', 'bob'],
    link: false,
    durable,
  });
  try {
    const [mac, phone, bob] = net.workspaces;
    await mac.create();
    await phone.join(await mac.issue());
    await net.waitFor(() => phone.snapshot().space === mac.snapshot().space, 'the phone to join');
    await bob.create();
    await fn(net);
  } finally {
    for (const m of managers.splice(0)) await m.close().catch(() => {});
    FakeMedia.all = [];
    await net.close();
  }
}

const managers: CallManager[] = [];
async function meet(w: Workspace, media: FakeOptions = {}, opts: Options = {}) {
  const m = new CallManager(w, () => new FakeMedia(media), {
    tickMs: 25,
    endedMs: 60_000,
    ...opts,
  });
  await m.open();
  managers.push(m);
  return m;
}
const phase = (m: CallManager) => m.snapshot().call?.phase ?? null;
const outcome = (m: CallManager) => m.snapshot().call?.outcome ?? null;
const released = () => FakeMedia.all.every((f) => f.closed && !f.micHeld && !f.camHeld);

test('first demo (real SDK signaling): the Mac video-calls the phone, both connect, mute shows, hang-up releases media', () =>
  withPeople(async (net) => {
    const [mac, phone] = net.workspaces;
    const a = await meet(mac);
    const b = await meet(phone);
    const id = (await a.call(net.addresses[PHONE], { video: true }))!;
    assert.equal(phase(a), 'outgoing');
    await net.waitFor(() => phase(b) === 'incoming', 'the phone to ring');
    assert.equal(b.snapshot().call!.id, id);
    assert.equal(b.snapshot().call!.peer, net.addresses[MAC]);
    assert.equal(b.snapshot().call!.video, true);
    await net.waitFor(
      () => b.snapshot().names[net.addresses[MAC]] === 'My device',
      'the linked Mac to be named',
    );

    await b.accept({ video: true });
    await net.waitFor(() => phase(a) === 'connected' && phase(b) === 'connected', 'both connected');
    const [ma, mb] = FakeMedia.all;
    assert.ok(ma.micHeld && ma.camHeld && mb.micHeld && mb.camHeld, 'both capture audio and video');
    assert.equal(a.snapshot().call!.remoteCam, true);

    b.setMic(false);
    await net.waitFor(() => a.snapshot().call!.remoteMic === false, 'the mute to show on the Mac');
    assert.equal(mb.micOn, false);
    await a.setCamera(false);
    assert.equal(ma.camHeld, false, 'turning the camera off releases it');
    await net.waitFor(
      () => b.snapshot().call!.remoteCam === false,
      'camera off to show on the phone',
    );
    await a.setCamera(true);
    await net.waitFor(() => b.snapshot().call!.remoteCam === true, 'camera on again');

    await b.hangup();
    await net.waitFor(() => outcome(a) === 'completed' && outcome(b) === 'completed', 'both ended');
    assert.ok(released(), 'microphone and camera released on both devices');
    for (const m of [a, b]) {
      const log = m.snapshot().log;
      assert.equal(log.length, 1);
      assert.equal(log[0].id, id);
      assert.ok(log[0].connected! > 0);
    }
    assert.equal(a.snapshot().log[0].dir, 'out');
    assert.equal(b.snapshot().log[0].dir, 'in');
    await a.close();
    await b.close();
  }));

test('a call between two people: decline, then a call back that connects', () =>
  withPeople(async (net) => {
    const [mac, , bob] = net.workspaces;
    const a = await meet(mac);
    const b = await meet(bob);
    await a.call(net.addresses[BOB], { video: false });
    await net.waitFor(() => phase(b) === 'incoming', 'Bob to ring');
    assert.equal(b.snapshot().names[net.addresses[MAC]], '', 'a stranger has no name');
    await b.decline();
    await net.waitFor(() => outcome(a) === 'declined', 'the Mac to see the decline');
    assert.equal(outcome(b), 'declined');
    assert.ok(released());

    a.dismiss();
    b.dismiss();
    await b.call(net.addresses[MAC], { video: false });
    await net.waitFor(() => phase(a) === 'incoming', 'Alice to ring');
    await a.accept({ video: false });
    await net.waitFor(() => phase(a) === 'connected' && phase(b) === 'connected', 'connected');
    assert.equal(FakeMedia.all.at(-1)!.camHeld, false, 'an audio call never opens the camera');
    await a.close();
    await net.waitFor(
      () => outcome(b) === 'completed',
      'closing Meet ends the call on the other side',
    );
    assert.ok(released());
    assert.deepEqual(
      b.snapshot().log.map((r) => [r.dir, r.outcome]),
      [
        ['out', 'completed'],
        ['in', 'declined'],
      ],
    );
    await b.close();
  }));

test('out of reach: the ring fails at once, then rings when the callee returns; unanswered calls end as no answer / missed', () =>
  withPeople(async (net) => {
    const [mac, , bob] = net.workspaces;
    const a = await meet(mac, {}, { repeatMs: 200, ringMs: 4000 });
    const b = await meet(bob, {}, { silenceMs: 1500 });
    net.offline(BOB);
    await a.call(net.addresses[BOB], { video: false });
    await net.waitFor(
      () => a.snapshot().call?.reachable === false,
      'the ring to report out of reach',
    );
    await net.settle(300);
    assert.equal(phase(b), null, 'nothing rings while out of reach');
    net.online(BOB);
    await net.waitFor(() => phase(b) === 'incoming', 'Bob to ring once back in reach');
    await net.waitFor(() => a.snapshot().call?.reachable === true, 'reachable again');
    await net.waitFor(() => outcome(a) === 'no-answer', 'the caller to give up', 8000);
    await net.waitFor(() => outcome(b) === 'missed', 'a missed call on Bob');
    assert.equal(b.snapshot().log[0].outcome, 'missed');
    assert.ok(released());

    // A ring whose caller vanished without a cancel stops after the silence window.
    b.dismiss();
    const vanished = newCallId();
    await mac.send(
      net.addresses[BOB],
      encodePacket({
        type: 'meet.ring',
        call: vanished,
        at: Date.now(),
        ttl: 45_000,
        video: false,
      }),
      true,
    );
    await net.waitFor(() => phase(b) === 'incoming', 'the one-off ring');
    await net.waitFor(() => outcome(b) === 'missed', 'the ring to stop without repeats', 4000);
    await a.close();
    await b.close();
  }));

test('stale signaling never rings: an old ring, a repeated ID and late packets for a finished call', () =>
  withPeople(async (net) => {
    const [mac, , bob] = net.workspaces;
    const b = await meet(bob);
    const to = net.addresses[BOB];
    // A ring sent five minutes ago (as a held or delayed copy would be).
    const old = newCallId();
    await mac.send(
      to,
      encodePacket({
        type: 'meet.ring',
        call: old,
        at: Date.now() - 5 * 60_000,
        ttl: 45_000,
        video: true,
      }),
      false,
    );
    await net.waitFor(
      () => b.snapshot().log.some((r) => r.id === old),
      'the old ring to be logged as missed',
    );
    assert.equal(phase(b), null, 'it did not ring');
    assert.equal(b.snapshot().log[0].outcome, 'missed');
    // The same ID again, now with a fresh clock: still never rings, logged once.
    await mac.send(
      to,
      encodePacket({ type: 'meet.ring', call: old, at: Date.now(), ttl: 45_000, video: true }),
      true,
    );
    await net.settle(300);
    assert.equal(phase(b), null);
    assert.equal(b.snapshot().log.length, 1);

    // A real call, finished; then its signaling arrives again.
    const a = await meet(mac);
    const id = (await a.call(to, { video: false }))!;
    await net.waitFor(() => phase(b) === 'incoming', 'Bob to ring');
    await b.accept({ video: false });
    await net.waitFor(() => phase(a) === 'connected', 'connected');
    await a.hangup();
    await net.waitFor(() => outcome(b) === 'completed', 'ended');
    for (const body of [
      { type: 'meet.ring', call: id, at: Date.now(), ttl: 45_000, video: false },
      { type: 'meet.accept', call: id, mic: true, cam: true },
      { type: 'meet.offer', call: id, sdp: 'v=0\r\no=- fake-offer\r\n' },
      { type: 'meet.state', call: id, mic: false, cam: false },
    ] as const)
      await mac.send(to, encodePacket(body), false);
    await net.settle(400);
    assert.equal(phase(b), 'ended', 'a finished call stays finished');
    assert.equal(b.snapshot().log.filter((r) => r.id === id).length, 1);
    assert.equal(FakeMedia.all.filter((f) => !f.closed).length, 0, 'no media was started');
    // A cancel for a ring this device never saw is a missed call, once.
    const unseen = newCallId();
    await mac.send(to, encodePacket({ type: 'meet.cancel', call: unseen }), false);
    await mac.send(to, encodePacket({ type: 'meet.cancel', call: unseen }), false);
    await net.waitFor(() => b.snapshot().log.some((r) => r.id === unseen), 'the missed call');
    await net.settle(200);
    assert.equal(b.snapshot().log.filter((r) => r.id === unseen).length, 1);
    // Packets from someone who is not in the call are ignored.
    b.dismiss();
    const c2 = (await a.call(to, { video: false }))!;
    await net.waitFor(() => phase(b) === 'incoming', 'ringing');
    const phone = net.workspaces[PHONE];
    await phone.send(to, encodePacket({ type: 'meet.cancel', call: c2 }), false);
    await net.settle(300);
    assert.equal(phase(b), 'incoming', "another device cannot cancel Alice's call");
    await a.close();
    await net.waitFor(
      () => outcome(b) === 'missed',
      'closing Meet while ringing out cancels the call',
    );
    await b.close();
  }));

test('busy: a second caller hears busy while a call is in progress', () =>
  withPeople(async (net) => {
    const [mac, phone, bob] = net.workspaces;
    const a = await meet(mac);
    const p = await meet(phone);
    const b = await meet(bob);
    await p.call(net.addresses[BOB], { video: false });
    await net.waitFor(() => phase(b) === 'incoming', 'Bob to ring');
    await b.accept({ video: false });
    await net.waitFor(() => phase(b) === 'connected', 'connected');
    await a.call(net.addresses[BOB], { video: true });
    await net.waitFor(() => outcome(a) === 'busy', 'busy');
    assert.equal(phase(b), 'connected', 'the call in progress continues');
    assert.equal(b.snapshot().log[0].outcome, 'busy');
    assert.equal(FakeMedia.all[2].closed, true, "the busy caller's media was released");
    for (const m of [a, p, b]) await m.close();
  }));

test('crossed calls: both call each other at once and end up in one call', () =>
  withPeople(async (net) => {
    const [mac, , bob] = net.workspaces;
    const a = await meet(mac);
    const b = await meet(bob);
    const [x, y] = await Promise.all([
      a.call(net.addresses[BOB], { video: false }),
      b.call(net.addresses[MAC], { video: false }),
    ]);
    assert.ok(x && y && x !== y);
    await net.waitFor(
      () => phase(a) === 'connected' && phase(b) === 'connected',
      'one call connected',
      8000,
    );
    assert.equal(a.snapshot().call!.id, b.snapshot().call!.id);
    assert.equal(a.snapshot().call!.id, x! < y! ? x : y);
    await a.hangup();
    await net.waitFor(() => outcome(b) === 'completed', 'ended');
    assert.equal(a.snapshot().log.length, 1, 'the losing call is not logged');
    assert.equal(b.snapshot().log.length, 1);
    assert.ok(released());
    await a.close();
    await b.close();
  }));

test('Meet closed: a held ring rings when Meet opens in time, and becomes a missed call when it does not', () =>
  withPeople(async (net) => {
    const [mac, , bob] = net.workspaces;
    // Bob opened Meet once (saving its inbox opt-in) and closed it.
    await (await meet(bob)).close();
    const a = await meet(mac, {}, { repeatMs: 300 });
    await a.call(net.addresses[BOB], { video: true });
    await net.settle(700);
    assert.ok((await bob.inbox.status('meet')).held > 0, 'rings held while Meet is closed');
    const b = await meet(bob);
    await net.waitFor(() => phase(b) === 'incoming', 'the held ring to ring');
    await b.accept({ video: false });
    await net.waitFor(() => phase(a) === 'connected' && phase(b) === 'connected', 'connected');
    assert.equal(a.snapshot().call!.remoteCam, false, 'Bob answered without video');
    await b.hangup();
    await net.waitFor(() => outcome(a) === 'completed', 'ended');
    await b.close();
    await a.close();

    // Bob's Meet is closed for the whole call.
    const a2 = await meet(mac, {}, { repeatMs: 300, ringMs: 1500 });
    await a2.call(net.addresses[BOB], { video: false });
    await net.waitFor(() => outcome(a2) === 'no-answer', 'no answer');
    const b2 = await meet(bob);
    await net.waitFor(
      () => b2.snapshot().log.some((r) => r.outcome === 'missed'),
      'a missed call when Meet opens',
    );
    assert.equal(phase(b2), null, 'nothing rings');
    assert.equal(
      b2.snapshot().log.filter((r) => r.outcome === 'missed').length,
      1,
      'repeated rings make one missed call',
    );
    await a2.close();
    await b2.close();
  }));

test('Meet never opened: the shell shows the ring without taking it, and Meet opened from the banner answers', () =>
  withPeople(async (net) => {
    const [mac, , bob] = net.workspaces;
    // Bob has never opened Meet. The opt-in comes from inboxPolicies when the workspace opens.
    assert.deepEqual((await bob.inbox.status('meet')).policy?.keep, ['meet.cancel', 'meet.ring']);
    // The shell's watcher (clients/shared/rings.ts), as the web, Mac and iPhone shells run it.
    const shell = new RingWatcher(bob);
    try {
      const a = await meet(mac, {}, { repeatMs: 300 });
      const id = await a.call(net.addresses[BOB], { video: true });
      await net.waitFor(() => shell.snapshot()?.call === id, 'the shell banner');
      assert.equal(shell.snapshot()!.from, net.addresses[MAC]);
      assert.equal(shell.snapshot()!.video, true);
      assert.ok((await bob.inbox.status('meet')).held > 0, 'the ring stays in the inbox for Meet');

      // "Open Meet": the shell pauses and Meet takes the held ring.
      shell.setPaused(true);
      assert.equal(shell.snapshot(), null);
      const b = await meet(bob);
      await net.waitFor(() => phase(b) === 'incoming', 'Meet to ring');
      assert.equal(b.snapshot().call!.id, id);
      await b.accept({ video: false });
      await net.waitFor(() => phase(a) === 'connected' && phase(b) === 'connected', 'connected');
      await b.hangup();
      await net.waitFor(() => outcome(a) === 'completed', 'ended');
      await b.close();
      await a.close();
      shell.setPaused(false);
      await net.settle(400);
      assert.equal(shell.snapshot(), null, 'the finished call never shows again');

      // The caller gives up: the banner clears, and Meet later logs one missed call.
      const a2 = await meet(mac, {}, { repeatMs: 300 });
      const id2 = await a2.call(net.addresses[BOB], { video: false });
      await net.waitFor(() => shell.snapshot()?.call === id2, 'the second banner');
      await a2.hangup();
      await net.waitFor(() => shell.snapshot() === null, 'the cancel to clear the banner');
      await a2.close();
      const b2 = await meet(bob);
      await net.waitFor(
        () => b2.snapshot().log.some((r) => r.id === id2 && r.outcome === 'missed'),
        'a missed call when Meet opens',
      );
      assert.notEqual(phase(b2), 'incoming', 'nothing rings');
      await b2.close();
    } finally {
      shell.close();
    }
  }));

test('failures: a denied microphone, a lost connection and a dropped link all end cleanly', () =>
  withPeople(async (net) => {
    const [mac, , bob] = net.workspaces;
    const a = await meet(mac);
    const denied = await meet(bob, { deny: 'mic' });
    await a.call(net.addresses[BOB], { video: true });
    await net.waitFor(() => phase(denied) === 'incoming', 'ringing');
    await denied.accept({ video: true });
    await net.waitFor(() => outcome(denied) === 'failed' && outcome(a) === 'failed', 'both failed');
    assert.match(denied.snapshot().call!.note!, /microphone/);
    assert.match(a.snapshot().call!.note!, /microphone/);
    assert.ok(released());
    await denied.close();
    a.dismiss();

    // Camera denied: the call goes ahead with audio and says why.
    const b = await meet(bob, { deny: 'camera' }, { reconnectMs: 500 });
    await a.call(net.addresses[BOB], { video: true });
    await net.waitFor(() => phase(b) === 'incoming', 'ringing');
    await b.accept({ video: true });
    await net.waitFor(() => phase(a) === 'connected' && phase(b) === 'connected', 'connected');
    assert.equal(b.snapshot().call!.cam, false);
    assert.match(b.snapshot().call!.note!, /camera/);
    await net.waitFor(() => a.snapshot().call!.remoteCam === false, 'no remote video');

    // The media connection drops and does not recover.
    const fb = FakeMedia.all.at(-1)!;
    fb.set('disconnected');
    await net.waitFor(() => phase(b) === 'reconnecting', 'reconnecting');
    fb.set('connected');
    await net.waitFor(() => phase(b) === 'connected', 'recovered');
    fb.set('disconnected');
    await net.waitFor(() => outcome(b) === 'completed', 'gave up after the reconnect window');
    assert.equal(b.snapshot().call!.note, 'Connection lost');
    await net.waitFor(() => phase(a) === 'ended', 'the other side ends too');
    assert.ok(released());
    await a.close();
    await b.close();
  }));

test('restart: the call log survives and a ring from before the restart never rings again', () =>
  withPeople(async (net) => {
    const [mac, , bob] = net.workspaces;
    const a = await meet(mac);
    const b = await meet(bob);
    const id = (await a.call(net.addresses[BOB], { video: false }))!;
    await net.waitFor(() => phase(b) === 'incoming', 'ringing');
    await b.decline();
    await net.waitFor(() => outcome(a) === 'declined', 'declined');
    await a.close();
    await b.close();
    const bob2 = await net.restart(BOB);
    const b2 = await meet(bob2);
    assert.deepEqual(
      b2.snapshot().log.map((r) => [r.id, r.outcome]),
      [[id, 'declined']],
    );
    await net.workspaces[MAC].send(
      net.addresses[BOB],
      encodePacket({ type: 'meet.ring', call: id, at: Date.now(), ttl: 45_000, video: false }),
      true,
    );
    await net.settle(400);
    assert.equal(phase(b2), null);
    await b2.close();
  }, true));
