import { hasDoc, listDocsByPrefix, type AppMessage, type EngineEvent, type Workspace } from '@suite/workspace';
import { listContactChoices } from '../../contacts/shared/export';
import { inlineHashes } from './attachments';
import { fromBase64, matches, toBase64 } from './bytes';
import {
  C,
  INBOX_PREFIX,
  MAIL_INBOX,
  MAX_WIRE_BYTES,
  SCHEMA,
  SENT_PREFIX,
  holderKey,
  inboxDoc,
  parseWire,
  sentDoc,
  utf8Length,
  type Letter,
  type Wire,
  type WireAttachment,
  type WireLetter,
} from './schema';
import { attachment, int, readLetter, text } from './store';

// Delivers this device's outbox and files incoming letters.
//
// Delivery is separate from history. A sent letter is copied to the person's
// other devices as `mail.sent.<id>` through the personal space, but only the
// device that pressed Send (`meta.from`) delivers it, as an encrypted SDK
// message to each recipient's device. The recipient's Mail stores it once as
// `mail.inbox.<id>` in the recipient's own space and answers with a receipt.
// Only that receipt marks a recipient `delivered`.
//
// Closed Mail. The launcher unmounts closed apps, so the postman reads its
// packets through the workspace inbox (`onMessage` with `MAIL_INBOX`): a
// letter or receipt that reaches a device while Mail is closed is held there
// and replayed when Mail opens.
//
// Retries. The SDK keeps an unacknowledged message in its own outbox and sends
// it when the recipient returns, but its acknowledgement only proves that the
// recipient's engine got it, not that Mail stored it (the recipient may never
// have opened Mail on that device, or its inbox bound may have dropped it).
// So the postman still resends until a receipt arrives (the same scheme as
// Chat's outbox):
//   - once on Send;
//   - at once when the recipient's Mail shows it is open: it says `hello` on
//     opening, and any letter or receipt from that device counts too;
//   - shortly after the recipient's device reappears;
//   - otherwise with backoff while the recipient stays in reach, doubling
//     from `retryMs` up to `maxRetryMs`.
// It never piles copies onto a recipient who is away, which would fill the
// SDK's per-peer queue. Every copy carries the same letter ID, and the
// receiver keeps the first and re-acknowledges the rest.

export type PostmanOptions = {
  /** First wait for a receipt before resending while the recipient is in reach; doubles per try. Default 20 s. */
  retryMs?: number;
  /** Longest wait between resends. Default 10 min. */
  maxRetryMs?: number;
  /** A resend triggered by the recipient's Mail showing up waits at least this long after the last try. Default 1 s. */
  minGapMs?: number;
  /** Wait this long after a recipient reappears before resending, so the SDK's queued copy can land first. Default 5 s. */
  graceMs?: number;
  /** Called after Mail changes a document, with its name. */
  onChange?: (doc: string) => void;
  /** Called with a plain-language problem. */
  onProblem?: (message: string) => void;
  now?: () => number;
};

type Flight = { doc: string; address: string };

export function letterWire(letter: WireLetter): string {
  const payload: Wire = { v: 1, app: 'mail', type: 'letter', letter };
  return JSON.stringify(payload);
}
export function helloWire(): string {
  const payload: Wire = { v: 1, app: 'mail', type: 'hello' };
  return JSON.stringify(payload);
}
export function receiptWire(id: string): string {
  const payload: Wire = { v: 1, app: 'mail', type: 'receipt', id };
  return JSON.stringify(payload);
}

/** Plain words for an SDK `message_failed` reason. */
export function explainFailure(reason: string) {
  if (/lifetime|expired/i.test(reason)) return 'The recipient was away too long. Retry when they are nearby.';
  if (/capacity|evict/i.test(reason)) return 'Too many messages were waiting for this recipient. Retry when they are nearby.';
  if (/retries|ack/i.test(reason)) return 'The recipient did not answer. It will retry when they are nearby.';
  return `Delivery failed (${reason}). It will retry when the recipient is nearby.`;
}

export class Postman {
  private off: (() => void) | null = null;
  private offMessages: (() => void) | null = null;
  private timer?: ReturnType<typeof setInterval>;
  private graceTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private inflight = new Map<string, Flight>();
  // Outcomes that arrived before `send` returned their message ID.
  private early = new Map<string, EngineEvent>();
  private queue: Promise<unknown> = Promise.resolve();
  private passing = false;
  private again: Set<string> | 'all' | null = null;
  private readonly retryMs: number;
  private readonly maxRetryMs: number;
  private readonly minGapMs: number;
  private readonly graceMs: number;
  private lastNudge = new Map<string, number>();
  private readonly now: () => number;

  constructor(
    private w: Workspace,
    private space: string,
    private options: PostmanOptions = {},
  ) {
    this.retryMs = options.retryMs ?? 20_000;
    this.maxRetryMs = options.maxRetryMs ?? 600_000;
    this.minGapMs = options.minGapMs ?? 1_000;
    this.graceMs = options.graceMs ?? 5_000;
    this.now = options.now ?? Date.now;
  }

  get running() {
    return this.off !== null;
  }

  start() {
    if (this.off) return;
    this.off = this.w.onEvent(this.receive);
    // Mail's own packets, held ones first.
    this.offMessages = this.w.onMessage('mail', this.message, MAIL_INBOX);
    this.timer = setInterval(() => void this.pass(), Math.max(50, Math.floor(this.retryMs / 2)));
    void this.pass();
    void this.hello();
  }

  /**
   * Tells people in reach that Mail is open here, so they resend what it
   * missed: correspondents and devices on this person's contact cards, never
   * every nearby device.
   */
  private async hello() {
    const { nearby } = this.w.snapshot();
    if (!nearby.length) return;
    const people = new Set<string>();
    for (const c of await listContactChoices(this.w.data, this.space, { requireAddress: true }).catch(() => []))
      c.addresses.forEach((a) => people.add(a.address));
    for (const doc of await listDocsByPrefix(this.w.data, this.space, 'mail.').catch(() => [] as string[])) {
      if (!doc.startsWith(SENT_PREFIX) && !doc.startsWith(INBOX_PREFIX)) continue;
      const l = await readLetter(this.w.data, this.space, doc).catch(() => null);
      if (l?.box === 'inbox') people.add(l.from);
      else l?.to.forEach((r) => people.add(r.address));
    }
    for (const peer of people)
      if (nearby.includes(peer) && this.off) await this.w.send(peer, helloWire(), true).catch(() => undefined);
  }

  /** The recipient's Mail is open right now: resend what it lacks, at most once per `minGapMs`. */
  private nudge(peer: string) {
    const now = this.now();
    if (now - (this.lastNudge.get(peer) ?? 0) < this.minGapMs) return;
    this.lastNudge.set(peer, now);
    void this.pass(new Set([peer]));
  }

  stop() {
    this.off?.();
    this.off = null;
    this.offMessages?.();
    this.offMessages = null;
    clearInterval(this.timer);
    this.graceTimers.forEach((t) => clearTimeout(t));
    this.graceTimers.clear();
  }

  /** Waits for every queued receive and delivery step. For tests and lifecycle flushes. */
  async idle() {
    for (;;) {
      const q = this.queue;
      await q;
      if (q === this.queue && !this.passing) return;
      await new Promise((r) => setTimeout(r, 5));
    }
  }

  private serial<T>(fn: () => Promise<T>) {
    const next = this.queue.then(fn);
    this.queue = next.catch((e) => {
      this.options.onProblem?.(e instanceof Error ? e.message : 'Mail could not finish a delivery step.');
    });
    return next;
  }

  private changed(doc: string) {
    this.options.onChange?.(doc);
  }

  /**
   * Tries to deliver this device's undelivered letters. `force` resends to
   * those addresses (or everyone) regardless of the retry interval and reach.
   */
  async pass(force?: Set<string> | 'all') {
    if (!this.off && !force) return;
    if (this.passing) {
      this.again = this.again === 'all' || force === 'all' ? 'all' : new Set([...(this.again ?? []), ...(force ?? [])]);
      return;
    }
    this.passing = true;
    try {
      for (let round: Set<string> | 'all' | undefined = force; ; ) {
        const docs = await listDocsByPrefix(this.w.data, this.space, SENT_PREFIX);
        for (const doc of docs) await this.deliverLetter(doc, round).catch(() => undefined);
        if (!this.again) break;
        round = this.again;
        this.again = null;
      }
    } finally {
      this.passing = false;
    }
  }

  /** Resends one letter now, for a person's **Retry**. */
  retry(letterId: string) {
    return this.deliverLetter(sentDoc(letterId), 'all');
  }

  /** Wait before the next resend while in reach: `retryMs`, doubling per try, capped. */
  backoff(tries: number) {
    return Math.min(this.retryMs * 2 ** Math.min(Math.max(tries, 1) - 1, 16), this.maxRetryMs);
  }

  private due(letter: Letter, address: string, force?: Set<string> | 'all') {
    const d = letter.delivery.find((x) => x.recipient.address === address);
    if (!d || d.state === 'delivered') return false;
    if (!d.tries || force === 'all') return true;
    const since = this.now() - d.lastTry;
    // The recipient reappeared or its Mail spoke: skip the backoff, not the minimum gap.
    if (force?.has(address)) return since >= this.minGapMs;
    // The SDK already holds a copy for a recipient who is away.
    if (!this.w.snapshot().nearby.includes(address)) return false;
    return since >= this.backoff(d.tries);
  }

  private deliverLetter(doc: string, force?: Set<string> | 'all') {
    // Read inside the queue, so a receipt handled just before is seen.
    return this.serial(async () => {
      const letter = await readLetter(this.w.data, this.space, doc).catch(() => null);
      const me = this.w.snapshot().address;
      // Only the sending device delivers. The others show its progress.
      if (!letter || letter.box !== 'sent' || letter.from !== me) return;
      const due = letter.to.filter((r) => this.due(letter, r.address, force));
      if (!due.length) return;
      let wire: WireLetter;
      try {
        wire = await this.wireOf(letter);
      } catch (e) {
        for (const r of due) await this.record(letter.doc, r.address, { tried: true, error: (e as Error).message });
        return;
      }
      const content = letterWire(wire);
      for (const r of due) {
        if (r.address === me) {
          await this.record(letter.doc, r.address, { error: 'This is the device sending it. Choose another recipient.' });
          continue;
        }
        if (utf8Length(content) > MAX_WIRE_BYTES) {
          await this.record(letter.doc, r.address, { error: 'This letter is too large to send. Remove an attachment.' });
          continue;
        }
        try {
          const id = await this.w.send(r.address, content);
          await this.record(letter.doc, r.address, { tried: true });
          await this.track(id, { doc: letter.doc, address: r.address });
        } catch (e) {
          await this.record(letter.doc, r.address, {
            tried: true,
            error: `Could not hand the letter to the network (${e instanceof Error ? e.message : 'unknown error'}).`,
          });
        }
      }
    });
  }

  /** The letter as it travels, with verified attachment bytes inline. */
  private async wireOf(letter: Letter): Promise<WireLetter> {
    const attachments: WireAttachment[] = [];
    const inline = inlineHashes(letter.attachments);
    const me = this.w.snapshot().address;
    for (const a of letter.attachments) {
      const bytes = await this.w.files.read(a.hash).catch(() => null);
      if (!bytes) throw new Error(`“${a.name}” is not on this device any more.`);
      if (!(await matches(bytes, a))) throw new Error(`“${a.name}” on this device is damaged.`);
      if (inline.has(a.hash)) {
        attachments.push({ ...a, data: toBase64(bytes) });
        continue;
      }
      // Too large to carry: each recipient's device may fetch it from this one.
      for (const r of letter.to)
        if (r.address !== me) await this.w.files.share(r.address, a.hash).catch(() => undefined);
      attachments.push({ ...a });
    }
    return {
      id: letter.id,
      thread: letter.thread,
      replyTo: letter.replyTo,
      fromName: letter.fromName,
      subject: letter.subject,
      body: letter.body,
      sentAt: letter.sentAt,
      to: letter.to.map((r) => ({ address: r.address, name: r.name })),
      attachments,
    };
  }

  private async record(
    doc: string,
    address: string,
    change: { tried?: boolean; error?: string; reached?: boolean; delivered?: boolean },
  ) {
    const { data } = this.w;
    if (!(await hasDoc(data, this.space, doc))) return;
    const now = this.now();
    if (change.tried) {
      const v = await data.mapGet(this.space, doc, C.tries, address);
      const tries = v && (v.kind === 'int' || v.kind === 'float') ? v.value : 0;
      await data.mapSet(this.space, doc, C.tries, address, int(tries + 1));
      await data.mapSet(this.space, doc, C.lastTry, address, int(now));
    }
    if (change.reached) await data.mapSet(this.space, doc, C.reached, address, int(now));
    if (change.delivered) await data.mapSet(this.space, doc, C.delivered, address, int(now));
    await data.mapSet(this.space, doc, C.error, address, text(change.error ?? ''));
    await data.flush(this.space, doc);
    this.changed(doc);
  }

  /**
   * One Mail packet from the workspace inbox. Returns the step, so a held
   * letter leaves the inbox only once it is filed.
   */
  private message = (m: AppMessage) => {
    if (!this.off) return;
    const wire = parseWire(m.content);
    if (!wire) return;
    // Mail accepts only what the SDK decrypted from an authenticated session.
    if (m.event.encrypted === false) return;
    // Any live Mail payload means Mail is open on that device now. A replayed one says nothing about now.
    if (!m.replayed) this.nudge(m.from);
    if (wire.type === 'hello') return;
    if (wire.type === 'letter') return this.serial(() => this.accept(m.from, wire.letter)).catch(() => undefined);
    return this.serial(() => this.receipt(m.from, wire.id)).catch(() => undefined);
  };

  private receive = (e: EngineEvent) => {
    switch (e.type) {
      case 'message_delivered':
      case 'message_failed': {
        if (typeof e.message_id !== 'string') return;
        const f = this.inflight.get(e.message_id);
        if (f) void this.serial(() => this.outcome(e, f)).catch(() => undefined);
        else {
          this.early.set(e.message_id, e);
          if (this.early.size > 256) this.early.delete(this.early.keys().next().value!);
        }
        return;
      }
      case 'neighbor_discovered': {
        const peer = e.peer_id;
        if (typeof peer !== 'string' || this.graceTimers.has(peer)) return;
        this.graceTimers.set(
          peer,
          setTimeout(() => {
            this.graceTimers.delete(peer);
            void this.pass(new Set([peer]));
          }, this.graceMs),
        );
        return;
      }
    }
  };

  private track(id: string, f: Flight) {
    const e = this.early.get(id);
    if (e) {
      this.early.delete(id);
      return this.outcome(e, f);
    }
    this.inflight.set(id, f);
    if (this.inflight.size > 1024) this.inflight.delete(this.inflight.keys().next().value!);
  }

  /** The SDK's verdict on one copy: transport level only, never `delivered`. */
  private async outcome(e: EngineEvent, f: Flight) {
    this.inflight.delete(e.message_id as string);
    const letter = await readLetter(this.w.data, this.space, f.doc);
    const d = letter?.delivery.find((x) => x.recipient.address === f.address);
    if (!d || d.state === 'delivered') return;
    if (e.type === 'message_failed')
      await this.record(f.doc, f.address, { error: explainFailure(String(e.reason ?? 'unknown')) });
    else if (!d.reached) await this.record(f.doc, f.address, { reached: true });
  }

  /** Stores a received letter once and acknowledges every copy. */
  private async accept(sender: string, letter: WireLetter) {
    const { data, files } = this.w;
    const me = this.w.snapshot().address;
    if (!letter.to.some((r) => r.address === me)) return;
    const doc = inboxDoc(letter.id);
    if (await hasDoc(data, this.space, doc)) {
      const from = await data.mapGet(this.space, doc, C.meta, 'from');
      // A copy from someone else claiming the same ID is ignored, not acknowledged.
      if (from?.kind === 'text' && from.value !== sender) return;
      await this.ack(sender, letter.id);
      return;
    }
    const now = this.now();
    // Bytes first: an attachment is recorded as held here only after its
    // length and SHA-256 match the reference the letter carries.
    const held: string[] = [];
    for (const a of letter.attachments) {
      // By reference: fetched later from the sender's device, recorded as its holder below.
      if (a.data === undefined) continue;
      try {
        const bytes = fromBase64(a.data);
        if (!(await matches(bytes, a))) continue;
        const saved = await files.put(bytes);
        if (saved.hash === a.hash) held.push(a.hash);
      } catch {
        /* Recorded without a holder: shown as unavailable. */
      }
    }
    const m = (k: string, v: ReturnType<typeof text | typeof int>) => data.mapSet(this.space, doc, C.meta, k, v);
    await data.createDoc(this.space, doc);
    await m('v', int(SCHEMA));
    await m('thread', text(letter.thread));
    await m('reply_to', text(letter.replyTo));
    await m('from', text(sender));
    await m('from_name', text(letter.fromName));
    await m('subject', text(letter.subject));
    await m('body', text(letter.body));
    await m('sent_at', int(letter.sentAt));
    await m('received_at', int(now));
    await m('received_by', text(me));
    for (const r of letter.to) await data.mapSet(this.space, doc, C.to, r.address, text(r.name));
    for (const a of letter.attachments) {
      const { data: _bytes, ...ref } = a;
      await data.mapSet(this.space, doc, C.att, a.hash, attachment(ref));
      if (held.includes(a.hash)) await data.mapSet(this.space, doc, C.holders, holderKey(a.hash, me), int(now));
      else if (a.data === undefined) await data.mapSet(this.space, doc, C.holders, holderKey(a.hash, sender), int(now));
    }
    await m('id', text(letter.id));
    await data.flush(this.space, doc);
    this.changed(doc);
    await this.ack(sender, letter.id);
  }

  private async ack(sender: string, id: string) {
    try {
      await this.w.send(sender, receiptWire(id));
    } catch {
      // The sender resends until a receipt arrives, and each copy is acknowledged again.
    }
  }

  private async receipt(sender: string, id: string) {
    const doc = sentDoc(id);
    const letter = await readLetter(this.w.data, this.space, doc);
    if (!letter) return;
    const d = letter.delivery.find((x) => x.recipient.address === sender);
    if (!d || d.delivered) return;
    await this.record(doc, sender, { delivered: true });
  }
}
