// Shell hand-offs shared by the web, Mac and iPhone shells (clients/shared):
// `ai.selection` routing, the incoming-call watcher and its notification.
// Pure logic with a fake event host and a fake notifier: no SDK, no React
// rendering. The real-SDK path (a ring seen by the shell, then answered in
// Meet from the inbox) is in apps/meet/tests/sync.test.ts.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { AppId, Integration } from '@suite/contracts';
import { inboxPolicies } from '@suite/contracts';
import type { EngineEvent } from '@suite/workspace';
import type { Notifications, Scheduled } from '@suite/notifications';
import { routeIntegration } from '../clients/shared/handoffs';
import { RingNotices, RingWatcher, ringNoticeId, type IncomingRing } from '../clients/shared/rings';
import { takeSelection } from '../apps/ai/shared/handoff';
import { MEET_INBOX, encodePacket, newCallId } from '../apps/meet/shared/protocol';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(check: () => boolean, what: string, ms = 2000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('Timed out waiting for ' + what);
    await sleep(5);
  }
}

test('ai.selection opens AI with the selection held, unless AI is open or missing', () => {
  const all = () => true;
  const sel: Integration = { v: 1, type: 'ai.selection', sourceId: 'keep.note.a1b2', revision: 'r1', text: 'Pack' };
  takeSelection();
  assert.equal(routeIntegration(sel, 'keep', all), 'ai');
  assert.deepEqual(takeSelection(), sel, 'held for AI to take on mount');
  assert.equal(takeSelection(), null, 'taken once');

  assert.equal(routeIntegration(sel, null, all), 'ai', 'from the launcher too');
  takeSelection();
  // AI listens itself while open, so holding again would replay it on its next mount.
  assert.equal(routeIntegration(sel, 'ai', all), null);
  assert.equal(takeSelection(), null);
  assert.equal(routeIntegration(sel, 'docs', (id: AppId) => id !== 'ai'), null, 'AI not installed');
  assert.equal(routeIntegration({ ...sel, text: '  ' }, 'docs', all), null, 'nothing selected');
  assert.equal(takeSelection(), null);
  const other: Integration = { v: 1, type: 'asset.pick', requestId: 'r' };
  assert.equal(routeIntegration(other, 'docs', all), null, 'not a hand-off');
});

test('Meet holds rings from the first launch: its opt-in is the contract value', () => {
  assert.deepEqual(inboxPolicies.meet, { keep: ['meet.ring', 'meet.cancel'], maxCount: 60, maxBytes: 64 * 1024 });
  assert.equal(MEET_INBOX, inboxPolicies.meet);
});

const ME = 'off1me000000000000000000000';
const ALICE = 'off1alice00000000000000000000';
const BOB = 'off1bob0000000000000000000000';

function host() {
  const fns = new Set<(e: EngineEvent) => void>();
  return {
    onEvent: (fn: (e: EngineEvent) => void) => (fns.add(fn), () => void fns.delete(fn)),
    snapshot: () => ({ address: ME, space: null, devices: [ME], nearby: [], deviceInfo: {}, problem: null, joining: false }),
    data: null as never,
    emit(sender: string, body: object | string, timestamp = Date.now()) {
      const content = typeof body === 'string' ? body : encodePacket(body as never);
      fns.forEach((fn) => fn({ type: 'message_received', sender, content, timestamp } as EngineEvent));
    },
    get listeners() {
      return fns.size;
    },
  };
}
const ring = (call: string, extra: object = {}) => ({
  type: 'meet.ring',
  call,
  at: Date.now(),
  ttl: 45_000,
  video: true,
  ...extra,
});

test('ring watcher: shows a ring with the caller name until the caller cancels', async () => {
  const h = host();
  const w = new RingWatcher(h, { nameOf: async (a) => (a === ALICE ? 'Alice' : '?') });
  let changes = 0;
  w.subscribe(() => changes++);
  const id = newCallId();
  h.emit(ALICE, ring(id));
  await until(() => w.snapshot() !== null, 'the ring');
  const r = w.snapshot()!;
  assert.equal(r.call, id);
  assert.equal(r.from, ALICE);
  assert.equal(r.name, 'Alice');
  assert.equal(r.video, true);
  assert.ok(r.deadline > Date.now() + 40_000 && r.deadline <= Date.now() + 45_000);

  h.emit(ALICE, ring(id));
  assert.equal(w.snapshot(), r, 'a repeat changes nothing');
  h.emit(BOB, { type: 'meet.cancel', call: id });
  assert.equal(w.snapshot(), r, 'another device cannot cancel it');
  h.emit(ALICE, { type: 'meet.cancel', call: id });
  assert.equal(w.snapshot(), null, 'cancelled');
  h.emit(ALICE, ring(id));
  await sleep(20);
  assert.equal(w.snapshot(), null, 'a late repeat of an ended call never shows');
  assert.equal(changes, 2);
  w.close();
  assert.equal(h.listeners, 0);
});

test('ring watcher: ignores stale, foreign, malformed and own packets, and a second caller', async () => {
  const h = host();
  const w = new RingWatcher(h, { nameOf: async () => 'X' });
  h.emit(ALICE, ring(newCallId(), { at: Date.now() - 5 * 60_000 }));
  h.emit(ME, ring(newCallId()));
  h.emit(ALICE, { v: 1, app: 'chat', type: 'meet.ring', call: newCallId() } as never);
  h.emit(ALICE, JSON.stringify({ v: 1, app: 'meet', type: 'meet.ring', call: 'BAD', at: 1, ttl: 1, video: 1 }));
  h.emit(ALICE, 'not json');
  h.emit(ALICE, { type: 'meet.accept', call: newCallId(), mic: true, cam: true });
  await sleep(20);
  assert.equal(w.snapshot(), null);

  const first = newCallId();
  h.emit(ALICE, ring(first));
  h.emit(BOB, ring(newCallId()));
  await until(() => w.snapshot() !== null, 'the ring');
  await sleep(20);
  assert.equal(w.snapshot()!.call, first, 'one call at a time; the second waits in the inbox for Meet');
  w.close();
});

test('ring watcher: ends a ring after silence and at its deadline', async () => {
  const h = host();
  const w = new RingWatcher(h, { nameOf: async () => 'A', silenceMs: 120 });
  h.emit(ALICE, ring(newCallId()));
  await until(() => w.snapshot() !== null, 'the ring');
  await until(() => w.snapshot() === null, 'silence to end it', 1000);

  const w2 = new RingWatcher(h, { nameOf: async () => 'A' });
  const id = newCallId();
  h.emit(ALICE, ring(id, { ttl: 1000 }));
  await until(() => w2.snapshot() !== null, 'the ring');
  const keep = setInterval(() => h.emit(ALICE, ring(id, { ttl: 1000 })), 100);
  try {
    await until(() => w2.snapshot() === null, 'the deadline', 2000);
  } finally {
    clearInterval(keep);
  }
  w.close();
  w2.close();
});

test('ring watcher: pausing for Meet and ignoring the ring', async () => {
  const h = host();
  const w = new RingWatcher(h, { nameOf: async () => 'A' });
  const id = newCallId();
  h.emit(ALICE, ring(id));
  await until(() => w.snapshot() !== null, 'the ring');
  // Meet opened: it rings by itself.
  w.setPaused(true);
  assert.equal(w.snapshot(), null);
  h.emit(ALICE, ring(id));
  await sleep(20);
  assert.equal(w.snapshot(), null, 'nothing shows while Meet is open');
  // Meet closed while the call still rings: the next repeat shows it again.
  w.setPaused(false);
  h.emit(ALICE, ring(id));
  await until(() => w.snapshot()?.call === id, 'the ring again');
  w.dismiss();
  assert.equal(w.snapshot(), null, 'ignored');
  h.emit(ALICE, ring(id));
  await sleep(20);
  assert.equal(w.snapshot(), null, 'its repeats stay hidden');
  w.close();
});

test('ring watcher: a slow name lookup shows the short address', async () => {
  const h = host();
  const w = new RingWatcher(h, { nameOf: () => new Promise(() => {}), nameWaitMs: 30 });
  h.emit(ALICE, ring(newCallId()));
  await until(() => w.snapshot() !== null, 'the ring');
  assert.equal(w.snapshot()!.name, 'off1al…00000');
  w.close();
});

function fakeNotifier(permission: 'granted' | 'denied' = 'granted') {
  const log: string[] = [];
  const scheduled: Scheduled[] = [];
  let gate: Promise<void> = Promise.resolve();
  const n: Notifications & { log: string[]; scheduled: Scheduled[]; hold(): () => void } = {
    log,
    scheduled,
    hold() {
      let open!: () => void;
      gate = new Promise((r) => (open = r));
      return open;
    },
    background: true,
    foreground: () => true,
    permission: async () => (await gate, permission),
    requestPermission: async () => permission,
    schedule: async (s) => void (scheduled.push(s), log.push('schedule ' + s.id)),
    cancel: async (id) => void log.push('cancel ' + id),
    dismiss: async (id) => void log.push('dismiss ' + id),
    replace: async () => {},
    delivered: async () => false,
  };
  return n;
}
const incoming = (call: string, video = false): IncomingRing => ({ call, from: ALICE, name: 'Alice', video, deadline: 0 });

test('ring notices: one notification per ring, quiet in the foreground, withdrawn when it ends', async () => {
  const n = fakeNotifier();
  const notices = new RingNotices(n, () => 1_000_000);
  const a = newCallId();
  await notices.update(incoming(a));
  await notices.update(incoming(a));
  assert.deepEqual(n.log, ['schedule ' + ringNoticeId(a)]);
  assert.deepEqual(n.scheduled[0], {
    id: 'meet.ring.' + a,
    at: 1_001_500,
    title: 'Call from Alice',
    body: 'Open Offline Suite and choose Open Meet to answer.',
    quietInForeground: true,
  });
  await notices.update(null);
  assert.deepEqual(n.log.at(-1), 'dismiss ' + ringNoticeId(a));

  const b = newCallId();
  await notices.update(incoming(b, true));
  assert.equal(n.scheduled.at(-1)!.title, 'Video call from Alice');

  // The ring ends while permission is being read: nothing is posted.
  const c = newCallId();
  const open = n.hold();
  const pending = notices.update(incoming(c));
  await notices.update(null);
  open();
  await pending;
  assert.ok(!n.log.includes('schedule ' + ringNoticeId(c)));

  const denied = fakeNotifier('denied');
  await new RingNotices(denied).update(incoming(newCallId()));
  assert.deepEqual(denied.log, [], 'never asks or posts without permission');
});
