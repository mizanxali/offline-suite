import { useEffect, useState, useSyncExternalStore } from 'react';
import { routeMessage, type EngineEvent, type Workspace } from '@suite/workspace';
import type { Notifications } from '@suite/notifications';
import { contactsForAddress } from '../../apps/contacts/shared/export';
import { RING_SILENCE_MS, parsePacket, ringDeadline } from '../../apps/meet/shared/protocol';

// The shell's incoming-call watcher, shared by the web, Mac and iPhone shells.
// React only for the hook at the end, no DOM or React Native imports.
//
// The shell mounts one app at a time, so a `meet.ring` that arrives while Meet
// is closed would otherwise wait unseen in the workspace inbox. The watcher
// reads rings through `workspace.onEvent`, which sees every message without
// consuming it: the inbox still holds each ring (Meet's opt-in is in
// `inboxPolicies`), and Meet takes it when the person opens Meet from the
// banner. The watcher never answers, declines or logs a call. A ring the
// person ignores becomes a missed call in Meet's log the next time Meet opens.
//
// A ring shows until the caller cancels, its lifetime runs out (see
// `ringDeadline`), or no repeat arrived for `RING_SILENCE_MS` (the caller
// vanished, or the call was answered or declined in Meet).

export type IncomingRing = {
  call: string;
  /** The SDK-authenticated caller address. */
  from: string;
  /** Their Contacts name, "My device" or a short address. */
  name: string;
  video: boolean;
  /** This device's clock: the last moment the call may be answered. */
  deadline: number;
};

type Host = Pick<Workspace, 'onEvent' | 'snapshot' | 'data'>;
export type RingWatcherOptions = {
  now?: () => number;
  silenceMs?: number;
  /** Display name for a caller. Defaults to Contacts, then "My device", then a short address. */
  nameOf?: (address: string) => Promise<string>;
  /** Longest wait for a name before the ring shows with a short address. */
  nameWaitMs?: number;
};

const shortAddress = (a: string) => (a.length > 16 ? `${a.slice(0, 6)}…${a.slice(-5)}` : a);
const ENDED_MAX = 200;

/** A caller's label, like Meet's: their Contacts name, "My device", or the short address. */
export async function callerName(w: Pick<Workspace, 'snapshot' | 'data'>, address: string) {
  const snap = w.snapshot();
  try {
    if (snap.space) {
      const cards = await contactsForAddress(w.data, snap.space, address);
      if (cards.length) return cards[0].displayName;
    }
  } catch {
    // Names are display only.
  }
  return snap.devices.includes(address) ? 'My device' : shortAddress(address);
}

type Current = Omit<IncomingRing, 'name'> & { name: string | null; last: number };

export class RingWatcher {
  private cur: Current | null = null;
  private ring: IncomingRing | null = null;
  /** Calls that ended or were ignored here, so their repeats never show again. */
  private ended = new Set<string>();
  private paused = false;
  private closed = false;
  private timer?: ReturnType<typeof setTimeout>;
  private listeners = new Set<() => void>();
  private off: () => void;
  private o: Required<RingWatcherOptions>;

  constructor(
    private w: Host,
    options: RingWatcherOptions = {},
  ) {
    this.o = {
      now: Date.now,
      silenceMs: RING_SILENCE_MS,
      nameOf: (a) => callerName(w, a),
      nameWaitMs: 1000,
      ...options,
    };
    this.off = w.onEvent(this.event);
  }

  /** The ring to show, or null. */
  snapshot = () => this.ring;
  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => void this.listeners.delete(fn);
  };
  close() {
    this.closed = true;
    this.off();
    clearTimeout(this.timer);
    this.cur = null;
    this.publish();
  }

  /**
   * Pause while Meet itself is on screen: Meet rings then, so the watcher
   * forgets the current ring and ignores rings. After resuming, a call still
   * ringing shows again with the caller's next repeat; one answered or declined
   * in Meet sends no more repeats and stays hidden.
   */
  setPaused(on: boolean) {
    if (this.paused === on) return;
    this.paused = on;
    if (on) this.drop();
  }

  /** The person ignored the ring. Its repeats stay hidden; Meet logs it as missed when it opens. */
  dismiss() {
    if (this.cur) this.end(this.cur.call);
  }

  private event = (e: EngineEvent) => {
    if (this.closed || this.paused) return;
    const route = routeMessage(e);
    if (!route || route.app !== 'meet') return;
    const from = e.sender as string;
    if (from === this.w.snapshot().address) return;
    const p = parsePacket(route.packet);
    if (!p) return;
    const now = this.o.now();
    const cur = this.cur;
    const same = cur && cur.call === p.call && cur.from === from;
    if (p.type === 'meet.cancel') {
      if (same) this.end(p.call);
      return;
    }
    if (p.type !== 'meet.ring') return;
    if (same) {
      cur.last = now;
      this.arm();
      return;
    }
    // One call at a time, like Meet. A second caller waits in the inbox for Meet.
    if (cur || this.ended.has(p.call)) return;
    const received = typeof e.timestamp === 'number' ? Math.min(e.timestamp, now) : now;
    const deadline = ringDeadline(p, received, now);
    if (deadline === null) return this.remember(p.call);
    const next: Current = { call: p.call, from, video: p.video, deadline, name: null, last: now };
    this.cur = next;
    this.arm();
    const named = (name: string) => {
      if (this.cur !== next || next.name !== null) return;
      next.name = name;
      this.publish();
    };
    const wait = setTimeout(() => named(shortAddress(from)), this.o.nameWaitMs);
    void this.o
      .nameOf(from)
      .catch(() => shortAddress(from))
      .then((name) => {
        clearTimeout(wait);
        named(name || shortAddress(from));
      });
  };

  private arm() {
    clearTimeout(this.timer);
    const c = this.cur;
    if (!c) return;
    const at = Math.min(c.deadline, c.last + this.o.silenceMs);
    this.timer = setTimeout(() => this.check(), Math.max(0, at - this.o.now()) + 5);
  }
  private check() {
    const c = this.cur;
    if (!c) return;
    const now = this.o.now();
    if (now >= c.deadline || now - c.last >= this.o.silenceMs) this.end(c.call);
    else this.arm();
  }
  private remember(call: string) {
    this.ended.add(call);
    if (this.ended.size > ENDED_MAX) this.ended.delete(this.ended.values().next().value!);
  }
  private end(call: string) {
    this.remember(call);
    if (this.cur?.call === call) this.drop();
  }
  private drop() {
    clearTimeout(this.timer);
    this.cur = null;
    this.publish();
  }
  private publish() {
    const c = this.cur;
    const next =
      c && c.name !== null
        ? { call: c.call, from: c.from, name: c.name, video: c.video, deadline: c.deadline }
        : null;
    if (next?.call === this.ring?.call && next?.name === this.ring?.name) return;
    this.ring = next;
    this.listeners.forEach((fn) => fn());
  }
}

/** The notification ID for a ring: `meet.ring.<call>`. */
export const ringNoticeId = (call: string) => `meet.ring.${call}`;
/** iOS refuses a trigger less than a second out, so the notice is handed over this far ahead. */
export const NOTICE_LEAD_MS = 1500;

export function ringNotice(ring: IncomingRing) {
  return {
    title: ring.video ? `Video call from ${ring.name}` : `Call from ${ring.name}`,
    body: 'Open Offline Suite and choose Open Meet to answer.',
  };
}

/**
 * Mirrors the shown ring as one OS notification: posted (quiet while the app
 * is in the foreground, where the shell's banner shows) when a ring starts,
 * and withdrawn from Notification Center when it ends. Never asks for
 * permission at a ring; Meet asks when it opens.
 */
export class RingNotices {
  private shown: string | null = null;
  constructor(
    private n: Notifications,
    private now: () => number = Date.now,
  ) {}
  async update(ring: IncomingRing | null) {
    const id = ring ? ringNoticeId(ring.call) : null;
    if (id === this.shown) return;
    const old = this.shown;
    this.shown = id;
    if (old) await this.n.dismiss(old).catch(() => {});
    if (!ring || !id) return;
    const allowed = await this.n.permission().catch(() => 'unsupported');
    if (allowed !== 'granted' || this.shown !== id) return;
    await this.n
      .schedule({ id, at: this.now() + NOTICE_LEAD_MS, ...ringNotice(ring), quietInForeground: true })
      .catch(() => {});
    // The ring ended while scheduling.
    if (this.shown !== id) await this.n.dismiss(id).catch(() => {});
  }
}

const noop = () => () => {};
const none = () => null;

/**
 * The incoming ring for the shell's banner. `paused` while Meet is on screen
 * (on iPhone, while Meet is open and the app is in the foreground). With a
 * notifier, the ring is also posted as an OS notification.
 */
export function useIncomingRing(w: Workspace, paused: boolean, notifier?: Notifications) {
  const [watcher, setWatcher] = useState<RingWatcher | null>(null);
  useEffect(() => {
    const r = new RingWatcher(w);
    setWatcher(r);
    return () => {
      r.close();
      setWatcher(null);
    };
  }, [w]);
  useEffect(() => watcher?.setPaused(paused), [watcher, paused]);
  const ring = useSyncExternalStore(watcher?.subscribe ?? noop, watcher?.snapshot ?? none);
  const [notices] = useState(() => (notifier ? new RingNotices(notifier) : null));
  useEffect(() => {
    void notices?.update(ring);
  }, [notices, ring]);
  useEffect(() => () => void notices?.update(null), [notices]);
  return { ring, dismiss: () => watcher?.dismiss() };
}
