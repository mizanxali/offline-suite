// A durable, per-app inbox for SDK messages, owned by the host's Workspace.
//
// The launcher unmounts closed apps, and the SDK delivers each
// `message_received` once, to whatever is listening. The inbox routes every
// message tagged `{ app: '<slug>', type: '<kind>' }` to that app's
// `onMessage` handlers only. While an app has no handler, it keeps the
// message types the app opted into (`keep`), in arrival order, and hands them
// to the next handler that attaches.
//
// Storage: one small document per held message in the data space
// `workspace.local`. A space name that is neither a peer address nor a group
// ID never leaves the device (SDK API reference, "Replicated documents"), so
// held messages survive restarts with the SDK's sealed store, on every client,
// without native code, and are never copied to linked devices.
//
// Live traffic: the SDK's `message_received` does not say whether the sender
// used an ephemeral send, so persistence is decided by packet type. Only the
// types an app lists in `keep` are held. Typing indicators, hellos, heartbeats
// and pointer previews are delivered to open handlers and otherwise dropped.

import { apps, type AppId } from '@suite/contracts';
import type { DataValue, EngineEvent } from '@offline-protocol/web';
import type { Documents } from './index';

/** The device-local data space holding policies and held messages. */
export const INBOX_SPACE = 'workspace.local';
const POLICY_DOC = 'workspace.inbox.policy';
const POLICIES = 'apps';
const HELD = /^workspace\.inbox\.([a-z]{1,20})\.(\d{12})$/;
const heldDoc = (app: string, seq: number) => `workspace.inbox.${app}.${String(seq).padStart(12, '0')}`;

export const INBOX_LIMITS = {
  /** Default and largest number of held messages per app. */
  count: 100,
  maxCount: 1000,
  /** Default and largest bytes of held content per app (UTF-8). */
  bytes: 512 * 1024,
  maxBytes: 4 * 1024 * 1024,
  /** Largest single message the inbox holds. A larger one is delivered live only. */
  message: 512 * 1024,
  /** Longest content the router parses at all. */
  route: 1024 * 1024,
  /** How long a replay waits for a handler's promise before moving on. */
  handlerMs: 10_000,
} as const;

/**
 * An app's explicit opt-in to holding messages while it is closed. Saved on
 * the device, so it applies after a restart and while the app is closed.
 */
export type InboxPolicy = {
  /** Packet `type`s worth holding. Never list live-only types such as typing or heartbeats. */
  keep: string[];
  /** Most held messages; the oldest is dropped first. Default 100, at most 1000. */
  maxCount?: number;
  /** Most bytes of held content; the oldest is dropped first. Default 512 KiB, at most 4 MiB. */
  maxBytes?: number;
};
type Policy = Required<InboxPolicy>;

/** A message tagged for one app. `packet` is validated only as an object with this `app` and a string `type`. */
export type AppMessage = {
  app: AppId;
  type: string;
  packet: Record<string, unknown> & { app: AppId; type: string };
  /** The raw content, for apps that validate it with their own parser. */
  content: string;
  /** The SDK-authenticated sender address. Never trust a sender field inside the packet. */
  from: string;
  /** The SDK message ID ('' when absent). Retries by the app use new IDs, so dedupe by your own ID. */
  id: string;
  /** The SDK's receive timestamp in ms, else when the inbox saw it. */
  at: number;
  /** True when the message was held while no handler was attached. */
  replayed: boolean;
  /** The original `message_received` event. */
  event: EngineEvent;
};
export type MessageHandler = (message: AppMessage) => void | Promise<unknown>;
export type InboxStatus = { policy: Policy | null; held: number; bytes: number; dropped: number };

type Item = { app: AppId; type: string; packet: AppMessage['packet']; content: string; event: EngineEvent; bytes: number };
type Entry = { doc: string; seq: number; bytes: number; id: string };
type Sub = { handler: MessageHandler; ready: boolean; active: boolean; pending: Item[] };

const APP_IDS = new Set<string>(apps.map((a) => a[0]));
const text = (value: string): DataValue => ({ kind: 'text', value });
const int = (value: number): DataValue => ({ kind: 'int', value });

/** UTF-8 length without TextEncoder, which older Hermes builds lack. */
export function utf8Bytes(s: string) {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
      n += 4;
      i++;
    } else n += 3;
  }
  return n;
}

/**
 * The app a `message_received` is tagged for, with its packet, or null for
 * anything else: other events, non-JSON content, arrays, unknown apps or a
 * missing `type`.
 */
export function routeMessage(event: EngineEvent): Omit<Item, 'bytes'> | null {
  if (event.type !== 'message_received' || typeof event.sender !== 'string') return null;
  const content = event.content;
  if (typeof content !== 'string' || content.length > INBOX_LIMITS.route || content[0] !== '{') return null;
  let raw: unknown;
  try {
    raw = JSON.parse(content);
  } catch {
    return null;
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const p = raw as Record<string, unknown>;
  if (typeof p.app !== 'string' || !APP_IDS.has(p.app)) return null;
  if (typeof p.type !== 'string' || !p.type || p.type.length > 64) return null;
  return { app: p.app as AppId, type: p.type, packet: p as AppMessage['packet'], content, event };
}

function normalise(policy: InboxPolicy): Policy {
  const keep = policy.keep;
  if (!Array.isArray(keep) || !keep.length || keep.length > 32)
    throw new TypeError('An inbox policy keeps 1 to 32 packet types');
  for (const t of keep)
    if (typeof t !== 'string' || !t || t.length > 64) throw new TypeError('Invalid packet type in an inbox policy');
  const bound = (v: number | undefined, fallback: number, min: number, max: number, name: string) => {
    const n = v ?? fallback;
    if (!Number.isInteger(n) || n < min || n > max) throw new RangeError(`${name} must be an integer from ${min} to ${max}`);
    return n;
  };
  return {
    keep: [...new Set(keep)].sort(),
    maxCount: bound(policy.maxCount, INBOX_LIMITS.count, 1, INBOX_LIMITS.maxCount, 'maxCount'),
    maxBytes: bound(policy.maxBytes, INBOX_LIMITS.bytes, 1024, INBOX_LIMITS.maxBytes, 'maxBytes'),
  };
}
function assertApp(app: string): asserts app is AppId {
  if (!APP_IDS.has(app)) throw new TypeError(`Unknown app ${app}`);
}

export class Inbox {
  private policies = new Map<AppId, Policy>();
  private held = new Map<AppId, Entry[]>();
  private dropped = new Map<AppId, number>();
  private subs = new Map<AppId, Set<Sub>>();
  private seq = 0;
  private chain: Promise<void> = Promise.resolve();
  private closed = false;

  constructor(
    private data: Documents,
    private problem: (message: string) => void = () => {},
  ) {
    this.run(() => this.load(), 'Could not read messages held for closed apps.');
  }

  // Every read and write runs in one queue, so arrival order, policy changes
  // and replays never interleave.
  private run(task: () => Promise<void>, failure = 'Could not hold a message for a closed app.') {
    const next = this.chain.then(task).catch(() => {
      if (!this.closed) this.problem(failure);
    });
    this.chain = next;
    return next;
  }

  /** Feed every engine event here. Only app-tagged `message_received` events are used. */
  receive = (event: EngineEvent) => {
    if (this.closed) return;
    const routed = routeMessage(event);
    if (!routed) return;
    // Decide when it reaches the front of the queue: a handler may attach or detach meanwhile.
    void this.run(() => this.dispatch({ ...routed, bytes: utf8Bytes(routed.content) }));
  };

  /**
   * Receives this app's messages only. Held messages are replayed first, in
   * arrival order, then live ones follow. Each held message goes to one
   * attaching handler and is removed once that handler returns or its promise
   * settles (at most 10 s), so a crash mid-replay can deliver it again: keep
   * deduping by your own IDs. With `policy`, also saves the app's opt-in to
   * holding those packet types while it is closed. Omit `policy` to leave the
   * saved opt-in as it is. Returns the unsubscribe function.
   */
  subscribe(app: AppId, handler: MessageHandler, policy?: InboxPolicy | null) {
    assertApp(app);
    // Throws for an invalid policy before anything is attached.
    if (policy) normalise(policy);
    if (this.closed) return () => {};
    const sub: Sub = { handler, ready: false, active: true, pending: [] };
    let set = this.subs.get(app);
    if (!set) this.subs.set(app, (set = new Set()));
    set.add(sub);
    if (policy !== undefined) void this.register(app, policy);
    void this.run(() => this.drain(app, sub), 'Could not deliver held messages.');
    return () => {
      sub.active = false;
      this.subs.get(app)?.delete(sub);
    };
  }

  /** Saves (or with null, removes) an app's opt-in. Removing it also drops what was held. */
  register(app: AppId, policy: InboxPolicy | null): Promise<void> {
    assertApp(app);
    const next = policy ? normalise(policy) : null;
    return this.run(async () => {
      const before = this.policies.get(app) ?? null;
      if (JSON.stringify(before) === JSON.stringify(next)) return;
      if (next) await this.data.mapSet(INBOX_SPACE, POLICY_DOC, POLICIES, app, text(JSON.stringify(next)));
      else await this.data.mapDelete(INBOX_SPACE, POLICY_DOC, POLICIES, app);
      await this.data.flush(INBOX_SPACE, POLICY_DOC);
      if (next) {
        this.policies.set(app, next);
        await this.trim(app, next);
      } else {
        this.policies.delete(app);
        for (const e of this.held.get(app) ?? []) await this.data.deleteDoc(INBOX_SPACE, e.doc);
        this.held.delete(app);
      }
    });
  }

  /** The saved opt-in and what is held now. Do not await it inside a handler during a replay. */
  async status(app: AppId): Promise<InboxStatus> {
    assertApp(app);
    let out: InboxStatus = { policy: null, held: 0, bytes: 0, dropped: 0 };
    await this.run(async () => {
      const held = this.held.get(app) ?? [];
      out = {
        policy: this.policies.get(app) ?? null,
        held: held.length,
        bytes: held.reduce((n, e) => n + e.bytes, 0),
        dropped: this.dropped.get(app) ?? 0,
      };
    });
    return out;
  }

  /** Resolves once every message and policy change seen so far is handled. */
  async idle() {
    for (;;) {
      const c = this.chain;
      await c;
      if (c === this.chain) return;
    }
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    for (const set of this.subs.values()) for (const s of set) s.active = false;
    this.subs.clear();
    // Let an in-progress write finish, but never wait on a stuck handler for long.
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([this.chain, new Promise((r) => (timer = setTimeout(r, 2000)))]);
    clearTimeout(timer);
  }

  private async load() {
    const names = await this.data.listDocs(INBOX_SPACE);
    if (names.includes(POLICY_DOC)) {
      const all = ((await this.data.docJson(INBOX_SPACE, POLICY_DOC)) as Record<string, unknown>)[POLICIES];
      if (all && typeof all === 'object')
        for (const [app, json] of Object.entries(all as Record<string, unknown>)) {
          if (!APP_IDS.has(app) || typeof json !== 'string') continue;
          try {
            this.policies.set(app as AppId, normalise(JSON.parse(json) as InboxPolicy));
          } catch {
            /* An unreadable policy counts as no opt-in. */
          }
        }
    }
    const found: { app: AppId; entry: Entry }[] = [];
    for (const doc of names) {
      const m = HELD.exec(doc);
      if (!m) continue;
      const seq = Number(m[2]);
      this.seq = Math.max(this.seq, seq);
      const bytes = await this.data.mapGet(INBOX_SPACE, doc, 'm', 'bytes');
      const id = await this.data.mapGet(INBOX_SPACE, doc, 'm', 'id');
      if (!APP_IDS.has(m[1]) || !this.policies.has(m[1] as AppId) || bytes?.kind !== 'int') {
        // Opted out, or a write that never finished: drop it.
        await this.data.deleteDoc(INBOX_SPACE, doc);
        continue;
      }
      found.push({ app: m[1] as AppId, entry: { doc, seq, bytes: bytes.value, id: id?.kind === 'text' ? id.value : '' } });
    }
    found.sort((a, b) => a.entry.seq - b.entry.seq);
    for (const { app, entry } of found) {
      const list = this.held.get(app) ?? [];
      list.push(entry);
      this.held.set(app, list);
    }
    for (const [app, policy] of this.policies) await this.trim(app, policy);
  }

  private message(item: Item, replayed: boolean): AppMessage {
    const e = item.event;
    return {
      app: item.app,
      type: item.type,
      packet: item.packet,
      content: item.content,
      from: e.sender as string,
      id: typeof e.message_id === 'string' ? e.message_id : '',
      at: typeof e.timestamp === 'number' ? e.timestamp : Date.now(),
      replayed,
      event: e,
    };
  }

  private async call(sub: Sub, m: AppMessage, wait: boolean) {
    try {
      const out = sub.handler(m);
      if (!out || typeof (out as Promise<unknown>).then !== 'function') return;
      const settled = Promise.resolve(out).catch(() => undefined);
      if (!wait) return;
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([settled, new Promise((r) => (timer = setTimeout(r, INBOX_LIMITS.handlerMs)))]);
      clearTimeout(timer);
    } catch {
      /* A handler that throws must not stop the others or the queue. */
    }
  }

  private async dispatch(item: Item) {
    const subs = [...(this.subs.get(item.app) ?? [])];
    if (subs.length) {
      for (const s of subs) {
        if (s.ready) await this.call(s, this.message(item, false), false);
        else s.pending.push(item);
      }
      return;
    }
    const policy = this.policies.get(item.app);
    if (policy?.keep.includes(item.type)) await this.hold(item, policy);
  }

  private async hold(item: Item, policy: Policy) {
    const count = (n: number) => this.dropped.set(item.app, (this.dropped.get(item.app) ?? 0) + n);
    if (item.bytes > Math.min(policy.maxBytes, INBOX_LIMITS.message)) return count(1);
    const id = typeof item.event.message_id === 'string' ? item.event.message_id : '';
    const list = this.held.get(item.app) ?? [];
    // The SDK can deliver one message twice. Hold it once.
    if (id && list.some((e) => e.id === id)) return;
    const seq = ++this.seq;
    const doc = heldDoc(item.app, seq);
    const { content: _content, ...event } = item.event;
    const set = (k: string, v: DataValue) => this.data.mapSet(INBOX_SPACE, doc, 'm', k, v);
    await set('v', int(1));
    await set('event', text(JSON.stringify(event)));
    await set('content', text(item.content));
    await set('id', text(id));
    // Written last: a document without it is an unfinished write and is dropped on load.
    await set('bytes', int(item.bytes));
    await this.data.flush(INBOX_SPACE, doc);
    list.push({ doc, seq, bytes: item.bytes, id });
    this.held.set(item.app, list);
    await this.trim(item.app, policy);
  }

  /** Drops the oldest held messages until the app is within its bounds. */
  private async trim(app: AppId, policy: Policy) {
    const list = this.held.get(app);
    if (!list) return;
    let bytes = list.reduce((n, e) => n + e.bytes, 0);
    while (list.length && (list.length > policy.maxCount || bytes > policy.maxBytes)) {
      const oldest = list.shift()!;
      bytes -= oldest.bytes;
      this.dropped.set(app, (this.dropped.get(app) ?? 0) + 1);
      await this.data.deleteDoc(INBOX_SPACE, oldest.doc);
    }
  }

  private async read(app: AppId, entry: Entry): Promise<Item | null> {
    const content = await this.data.mapGet(INBOX_SPACE, entry.doc, 'm', 'content');
    const event = await this.data.mapGet(INBOX_SPACE, entry.doc, 'm', 'event');
    if (content?.kind !== 'text' || event?.kind !== 'text') return null;
    const full = { ...(JSON.parse(event.value) as EngineEvent), content: content.value };
    const routed = routeMessage(full);
    return routed && routed.app === app ? { ...routed, bytes: entry.bytes } : null;
  }

  private async drain(app: AppId, sub: Sub) {
    const list = this.held.get(app) ?? [];
    while (sub.active && list.length) {
      const entry = list[0];
      const item = await this.read(app, entry).catch(() => null);
      if (item) await this.call(sub, this.message(item, true), true);
      // Delivered (or unreadable): remove it, unless the list changed meanwhile.
      if (list[0] === entry) list.shift();
      await this.data.deleteDoc(INBOX_SPACE, entry.doc);
    }
    if (!list.length) this.held.delete(app);
    // Messages that arrived while this handler was attaching, in order.
    while (sub.pending.length) {
      const item = sub.pending.shift()!;
      if (sub.active) {
        await this.call(sub, this.message(item, false), false);
        continue;
      }
      // Detached before it was ready. Another handler has (or will get) it; otherwise hold it.
      if (this.subs.get(app)?.size) continue;
      const policy = this.policies.get(app);
      if (policy?.keep.includes(item.type)) await this.hold(item, policy);
    }
    sub.ready = sub.active;
  }
}
