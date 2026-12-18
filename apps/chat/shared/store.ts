import { listDocsByPrefix, type AppMessage, type EngineEvent, type Workspace } from '@suite/workspace';
import type { Integration } from '@suite/contracts';
import { contactsForAddress, listContactChoices } from '../../contacts/shared/export';
import { UNKNOWN, cleanName, fromContact, labelPeople } from './contacts';
import {
  MAX_MEMBERS,
  MAX_RECEIPT_IDS,
  MAX_TEXT,
  MAX_TITLE,
  CHAT_INBOX,
  encodePacket,
  isAddress,
  parsePacket,
  type MessagePacket,
  type ReceiptState,
} from './protocol';
import {
  BATCH_SIZE,
  CONV_PREFIX,
  LOCAL_SPACE,
  LOG_PREFIX,
  SCHEMA_VERSION,
  advances,
  compareMessages,
  convDoc,
  decodeMember,
  directId,
  encodeAttempt,
  encodeMember,
  encodeMessage,
  isConversationId,
  logDoc,
  logPrefix,
  newId,
  outKey,
  parseBatch,
  type Attempt,
  type Conversation,
  type Delivery,
  type Member,
  type Message,
} from './schema';

// Chat's transcript and delivery engine. Framework free, so the web and
// iPhone screens and the Node tests drive the same code.
//
// - Messages are SDK messages (encrypted, acknowledged, retried by the SDK).
// - The transcript is stored locally, keyed by message ID, and written once.
//   A retried send reuses the ID, so the receiver stores it once and answers
//   with a receipt again.
// - Delivery: queued (accepted locally) → sent (the peer's device acknowledged
//   the SDK message) → delivered (the peer's Chat stored it and sent a receipt)
//   → read. A message the device acknowledged but Chat never receipted (for
//   example Chat was closed on that device) is resent with backoff, and at once
//   when that peer's Chat says hello or writes.
// - Typing indicators are ephemeral and expire; losing the link clears them.
// - People: Contacts owns the cards. Chat keeps each participant's contact ID
//   and address plus a cached name, and re-reads names through Contacts'
//   read-only interface (`apps/contacts/shared/export.ts`): by contact ID for
//   chosen people, by device address for incoming senders.

export type Host = Pick<
  Workspace,
  'data' | 'send' | 'onEvent' | 'onMessage' | 'onIntegration' | 'snapshot' | 'report'
>;
export type StoreOptions = {
  now?: () => number;
  /** Timer for typing expiry and resends. 0 disables it (tests call `tick`). Default 1000. */
  tickMs?: number;
  /** First wait for a receipt before resending; doubles per attempt. Default 20 s. */
  resendMs?: number;
  /** Longest wait between resends. Default 10 min. */
  maxResendMs?: number;
  /** How long a remote typing indicator lasts without a refresh. Default 6 s. */
  typingTtlMs?: number;
  /** How often this device repeats "still typing". Default 2.5 s. */
  typingEveryMs?: number;
  /** Data space for the transcript. Default the device-local `chat.local`. */
  space?: string;
  /** Debounce for re-reading names after a contact card changes. Default 300 ms. */
  contactsMs?: number;
  /** Replaces `host.send`, for tests that drop packets. */
  transmit?: (peer: string, content: string, ephemeral: boolean) => Promise<string>;
};

/** A resend triggered by the peer showing up waits at least this long after the last attempt. */
const EAGER_MS = 1500;
const CONTACT_PREFIX = 'contacts.card.';
const NEW_CONTACT = 'New contact';
const EARLY_LIMIT = 256;

export class ChatStore {
  ready = false;
  /** Bumped on every visible change. */
  version = 0;
  /** Newest activity first. */
  conversations: Conversation[] = [];
  /** People handed over by Contacts while Chat was open. */
  contacts: Member[] = [];
  /** A conversation the UI should open (set when Contacts picks someone). */
  focus: string | null = null;
  readonly space: string;

  private convs = new Map<string, Conversation>();
  private index = new Map<string, Message>();
  private sdk = new Map<string, { msg: Message; to: string }>();
  private early = new Map<string, 'delivered' | 'failed'>();
  private batches = new Map<string, { n: number; count: number }>();
  /** conversation → sender → expires at. */
  private remoteTyping = new Map<string, Map<string, number>>();
  /** conversation → last "typing" signal sent. */
  private localTyping = new Map<string, number>();
  private listeners = new Set<() => void>();
  private offs: (() => void)[] = [];
  private timer: ReturnType<typeof setInterval> | undefined;
  private writes: Promise<unknown> = Promise.resolve();
  private lastSweep = 0;
  private closed = false;
  private labels = new Map<string, string>();
  private now: () => number;
  private o: Required<Omit<StoreOptions, 'now' | 'transmit' | 'space'>>;
  private contactsTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private host: Host,
    private opts: StoreOptions = {},
  ) {
    this.now = opts.now ?? Date.now;
    this.space = opts.space ?? LOCAL_SPACE;
    this.o = {
      tickMs: opts.tickMs ?? 1000,
      resendMs: opts.resendMs ?? 20000,
      maxResendMs: opts.maxResendMs ?? 600000,
      typingTtlMs: opts.typingTtlMs ?? 6000,
      typingEveryMs: opts.typingEveryMs ?? 2500,
      contactsMs: opts.contactsMs ?? 300,
    };
  }

  get me() {
    return this.host.snapshot().address;
  }

  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  };
  private emit() {
    if (this.closed) return;
    this.version++;
    this.listeners.forEach((fn) => fn());
  }

  // ---- Lifecycle ---------------------------------------------------------------

  async open() {
    this.offs.push(
      this.host.onEvent(this.onEvent),
      this.host.onIntegration(this.onIntegration),
      // Chat's own packets only. Messages and receipts that arrived while Chat
      // was closed are replayed first, from the workspace inbox.
      this.host.onMessage('chat', this.onPacket, CHAT_INBOX),
    );
    // Events that arrive while loading wait in the write queue behind the load.
    await this.write(() => this.load(), 'Could not read your chats.');
    this.ready = true;
    this.compose();
    if (this.closed) return;
    if (this.o.tickMs > 0) this.timer = setInterval(() => this.tick(), this.o.tickMs);
    this.hello();
    await this.write(() => this.refreshContacts(), 'Could not read contact names.');
    await this.write(() => this.sweep(), 'Could not resend a message.');
  }

  /** Stops listening, tells peers typing stopped and waits for pending writes. Safe to call twice. */
  async close() {
    if (this.closed) return;
    for (const conv of this.localTyping.keys()) this.signalTyping(conv, false);
    this.closed = true;
    this.offs.forEach((off) => off());
    clearInterval(this.timer);
    clearTimeout(this.contactsTimer);
    this.listeners.clear();
    await this.writes.catch(() => undefined);
  }

  /** Expires typing indicators and resends overdue messages. Runs on a timer unless tickMs is 0. */
  tick(now = this.now()) {
    let changed = false;
    for (const [conv, who] of this.remoteTyping)
      for (const [sender, until] of who)
        if (until <= now) {
          who.delete(sender);
          if (!who.size) this.remoteTyping.delete(conv);
          changed = true;
        }
    if (changed) this.emit();
    if (now - this.lastSweep >= this.o.resendMs / 2) {
      this.lastSweep = now;
      void this.write(() => this.sweep(), 'Could not resend a message.');
    }
  }

  // Writes run one at a time: dedupe checks and batch rollover never race.
  private write<T>(fn: () => Promise<T>, problem: string): Promise<T | null> {
    const run = this.writes.then(fn).catch(() => {
      if (!this.closed) this.host.report(problem);
      return null;
    });
    this.writes = run;
    return run;
  }

  private async load() {
    const { data } = this.host;
    const me = this.me;
    for (const doc of await listDocsByPrefix(data, this.space, CONV_PREFIX)) {
      const id = doc.slice(CONV_PREFIX.length);
      if (!isConversationId(id)) continue;
      const j = (await data.docJson(this.space, doc)) as Record<string, Record<string, unknown> | undefined>;
      const meta = j.meta ?? {};
      if (meta.v !== SCHEMA_VERSION) continue;
      const members: Member[] = [];
      for (const [address, raw] of Object.entries(j.members ?? {})) {
        const m = address !== me ? decodeMember(address, raw) : null;
        if (m) members.push(m);
      }
      this.convs.set(id, {
        id,
        kind: meta.kind === 'group' ? 'group' : 'direct',
        title: typeof meta.title === 'string' ? meta.title : '',
        members,
        created: Number(meta.created) || 0,
        updated: Number(meta.updated) || 0,
        lc: 0,
        example: meta.example === true,
        messages: [],
      });
    }
    for (const doc of await listDocsByPrefix(data, this.space, LOG_PREFIX)) {
      const rest = doc.slice(LOG_PREFIX.length);
      const dot = rest.lastIndexOf('.');
      const conv = this.convs.get(rest.slice(0, dot));
      const n = Number(rest.slice(dot + 1));
      if (!conv || !Number.isInteger(n) || n < 1) continue;
      const messages = parseBatch(conv.id, doc, me, (await data.docJson(this.space, doc)) as Record<string, unknown>);
      for (const m of messages) {
        if (this.index.has(m.id)) continue;
        this.index.set(m.id, m);
        conv.messages.push(m);
        conv.lc = Math.max(conv.lc, m.lc);
        for (const [to, a] of Object.entries(m.out)) if (a.sdk) this.sdk.set(a.sdk, { msg: m, to });
      }
      const b = this.batches.get(conv.id);
      if (!b || n > b.n) this.batches.set(conv.id, { n, count: messages.length });
    }
    for (const c of this.convs.values()) c.messages.sort(compareMessages);
  }

  private compose() {
    this.conversations = [...this.convs.values()].sort(
      (a, b) => b.updated - a.updated || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    );
    const people: Member[] = [...this.contacts];
    for (const c of this.convs.values()) people.push(...c.members);
    this.labels = labelPeople(people);
    this.emit();
  }

  // ---- Reading -----------------------------------------------------------------

  conversation(id: string | null | undefined) {
    return (id && this.convs.get(id)) || null;
  }
  message(id: string | undefined) {
    return (id && this.index.get(id)) || null;
  }
  /** A display label that tells apart two people with the same name. */
  label = (address: string) => {
    if (address === this.me) return 'You';
    return this.labels.get(address) ?? labelPeople([{ address, name: UNKNOWN }]).get(address)!;
  };
  /** Everyone Chat can start a conversation with, labelled. */
  people() {
    const seen = new Map<string, Member>();
    for (const m of [...this.contacts, ...[...this.convs.values()].flatMap((c) => c.members)])
      if (!seen.has(m.address)) seen.set(m.address, m);
    return [...seen.values()]
      .map((m) => ({ ...m, label: this.label(m.address) }))
      .sort((a, b) => Number(!!a.example) - Number(!!b.example) || a.label.localeCompare(b.label));
  }
  unread(conv: Conversation) {
    return conv.messages.reduce((n, m) => n + (!m.mine && m.seen !== 'read' ? 1 : 0), 0);
  }
  /** Addresses typing in a conversation right now. */
  typingIn(conv: string) {
    const now = this.now();
    return [...(this.remoteTyping.get(conv) ?? [])].filter(([, until]) => until > now).map(([a]) => a);
  }
  /** Whether a link to the peer is up (direct) or to any member (group). */
  reachable(conv: Conversation) {
    const nearby = this.host.snapshot().nearby;
    return conv.members.some((m) => nearby.includes(m.address));
  }

  // ---- Conversations -----------------------------------------------------------

  /** Opens (creating if needed) a direct conversation. Updates the cached name from Contacts. */
  openDirect(person: Member) {
    return this.write(async () => {
      if (!isAddress(person.address) || person.address === this.me) throw Error('Invalid address');
      const id = directId(person.address);
      const name = cleanName(person.name);
      const conv = this.convs.get(id);
      if (!conv) {
        const member: Member = { ...person, name: name || NEW_CONTACT };
        await this.createConversation(id, 'direct', '', [member], !!person.example);
      } else {
        // A name from Contacts always wins; a typed name replaces only another typed one.
        const old = conv.members[0];
        const member: Member = { ...person, name: name || old?.name || NEW_CONTACT };
        const changed = old && (old.name !== member.name || old.contactId !== person.contactId);
        if (changed && (person.contactId || !old.contactId)) {
          conv.members = [member];
          await this.host.data.mapSet(this.space, convDoc(id), 'members', member.address, {
            kind: 'text',
            value: encodeMember(member),
          });
          await this.host.data.flush(this.space, convDoc(id));
        }
      }
      this.compose();
      return id;
    }, 'Could not open the conversation.');
  }

  /** Creates a group with at least two other people. */
  createGroup(title: string, people: Member[]) {
    return this.write(async () => {
      const members = [...new Map(people.filter((p) => isAddress(p.address) && p.address !== this.me && !p.example).map((p) => [p.address, p])).values()];
      if (members.length < 2 || members.length > MAX_MEMBERS - 1) throw Error('A group needs 2 to 15 other people');
      const id = 'g-' + newId(this.now());
      await this.createConversation(id, 'group', cleanName(title), members, false);
      this.compose();
      return id;
    }, 'Could not create the group.');
  }

  private async createConversation(id: string, kind: 'direct' | 'group', title: string, members: Member[], example: boolean) {
    const { data } = this.host;
    const doc = convDoc(id);
    const now = this.now();
    await data.mapSet(this.space, doc, 'meta', 'v', { kind: 'int', value: SCHEMA_VERSION });
    await data.mapSet(this.space, doc, 'meta', 'kind', { kind: 'text', value: kind });
    await data.mapSet(this.space, doc, 'meta', 'title', { kind: 'text', value: title.slice(0, MAX_TITLE) });
    await data.mapSet(this.space, doc, 'meta', 'created', { kind: 'int', value: now });
    await data.mapSet(this.space, doc, 'meta', 'updated', { kind: 'int', value: now });
    if (example) await data.mapSet(this.space, doc, 'meta', 'example', { kind: 'bool', value: true });
    for (const m of members) await data.mapSet(this.space, doc, 'members', m.address, { kind: 'text', value: encodeMember(m) });
    await data.flush(this.space, doc);
    const conv: Conversation = { id, kind, title, members, created: now, updated: now, lc: 0, example, messages: [] };
    this.convs.set(id, conv);
    return conv;
  }

  /** Drops the conversation from this device. Nothing is sent. */
  deleteConversation(id: string) {
    return this.write(async () => {
      const conv = this.convs.get(id);
      if (!conv) return;
      const { data } = this.host;
      for (const doc of await listDocsByPrefix(data, this.space, logPrefix(id))) await data.deleteDoc(this.space, doc);
      await data.deleteDoc(this.space, convDoc(id));
      for (const m of conv.messages) {
        this.index.delete(m.id);
        for (const a of Object.values(m.out)) if (a.sdk) this.sdk.delete(a.sdk);
      }
      this.convs.delete(id);
      this.batches.delete(id);
      this.remoteTyping.delete(id);
      this.compose();
    }, 'Could not delete the conversation.');
  }

  private async touch(conv: Conversation) {
    conv.updated = Math.max(conv.updated, this.now());
    await this.host.data.mapSet(this.space, convDoc(conv.id), 'meta', 'updated', { kind: 'int', value: conv.updated });
    await this.host.data.flush(this.space, convDoc(conv.id));
  }

  /** The batch the next message goes into, starting a new one when full. */
  private async batchFor(conv: Conversation) {
    let b = this.batches.get(conv.id);
    if (!b || b.count >= BATCH_SIZE) {
      b = { n: (b?.n ?? 0) + 1, count: 0 };
      this.batches.set(conv.id, b);
      await this.host.data.mapSet(this.space, logDoc(conv.id, b.n), 'meta', 'v', { kind: 'int', value: SCHEMA_VERSION });
    }
    b.count++;
    return logDoc(conv.id, b.n);
  }

  private recipients(conv: Conversation) {
    return conv.members.filter((m) => !m.example && m.address !== this.me).map((m) => m.address);
  }

  // ---- Sending -----------------------------------------------------------------

  /** Adds a message to the transcript and sends it. Resolves to its ID, or null. */
  send(convId: string, text: string, re?: string) {
    const conv = this.convs.get(convId);
    const body = text.replace(/\s+$/, '');
    if (!conv || !body.trim() || Array.from(body).length > MAX_TEXT) return Promise.resolve(null);
    if (conv.example) {
      this.host.report('This is an example contact. Pick a real contact or paste an address to send.');
      return Promise.resolve(null);
    }
    const now = this.now();
    const recipients = this.recipients(conv);
    const msg: Message = {
      id: newId(now),
      conv: conv.id,
      from: this.me,
      text: body,
      at: now,
      lc: conv.lc + 1,
      mine: true,
      out: Object.fromEntries(recipients.map((r) => [r, { s: 'queued', t: now, n: 0 } as Attempt])),
      doc: '',
      ...(re && this.index.get(re)?.conv === conv.id ? { re } : {}),
    };
    conv.lc = msg.lc;
    conv.messages = [...conv.messages, msg].sort(compareMessages);
    this.index.set(msg.id, msg);
    this.localTyping.delete(conv.id);
    this.compose();
    return this.write(async () => {
      const { data } = this.host;
      msg.doc = await this.batchFor(conv);
      await data.mapSet(this.space, msg.doc, 'm', msg.id, { kind: 'text', value: encodeMessage(msg) });
      for (const [to, a] of Object.entries(msg.out))
        await data.mapSet(this.space, msg.doc, 'out', outKey(msg.id, to), { kind: 'text', value: encodeAttempt(a) });
      await data.flush(this.space, msg.doc);
      await this.touch(conv);
      for (const to of recipients) await this.attempt(msg, to);
      this.compose();
      return msg.id;
    }, 'Could not save the message.');
  }

  /** Sends failed (or unreceipted) copies of a message again, with the same ID. */
  retry(id: string) {
    return this.write(async () => {
      const msg = this.index.get(id);
      if (!msg?.mine) return;
      for (const [to, a] of Object.entries(msg.out)) if (advances(a.s, 'delivered')) await this.attempt(msg, to);
      this.compose();
    }, 'Could not resend the message.');
  }

  private packetFor(msg: Message): string {
    const conv = this.convs.get(msg.conv)!;
    const body: Omit<MessagePacket, 'v' | 'app'> = { type: 'chat.message', id: msg.id, text: msg.text, at: msg.at, lc: msg.lc };
    if (msg.re) body.re = msg.re;
    if (conv.kind === 'group') {
      body.conv = conv.id;
      body.title = conv.title;
      body.members = [this.me, ...conv.members.map((m) => m.address)];
    }
    return encodePacket(body);
  }

  private transmit(peer: string, content: string, ephemeral: boolean) {
    return this.opts.transmit ? this.opts.transmit(peer, content, ephemeral) : this.host.send(peer, content, ephemeral);
  }

  /** One SDK send of `msg` to `to`. Runs inside the write queue. */
  private async attempt(msg: Message, to: string) {
    const prev = msg.out[to];
    if (!prev) return;
    const next: Attempt = { s: prev.s === 'failed' ? 'queued' : prev.s, t: this.now(), n: prev.n + 1 };
    try {
      const sdkId = await this.transmit(to, this.packetFor(msg), false);
      if (typeof sdkId === 'string' && sdkId) {
        next.sdk = sdkId;
        this.sdk.set(sdkId, { msg, to });
      }
    } catch {
      // Refused before queueing (for example an address the SDK rejects).
      if (next.s === 'queued') next.s = 'failed';
    }
    msg.out = { ...msg.out, [to]: next };
    const early = next.sdk ? this.early.get(next.sdk) : undefined;
    if (early && next.sdk) {
      this.early.delete(next.sdk);
      const s = early === 'delivered' ? 'sent' : 'failed';
      if (advances(next.s, s)) msg.out = { ...msg.out, [to]: { ...next, s } };
    }
    await this.saveAttempt(msg, to);
  }

  private async saveAttempt(msg: Message, to: string, flush = true) {
    if (!msg.doc) return;
    await this.host.data.mapSet(this.space, msg.doc, 'out', outKey(msg.id, to), {
      kind: 'text',
      value: encodeAttempt(msg.out[to]),
    });
    if (flush) await this.host.data.flush(this.space, msg.doc);
  }

  /** Moves recipients' states forward. Runs inside the write queue. */
  private async advance(changes: { msg: Message; to: string; s: Delivery }[]) {
    const docs = new Set<string>();
    for (const { msg, to, s } of changes) {
      const a = msg.out[to];
      if (!a || !advances(a.s, s)) continue;
      msg.out = { ...msg.out, [to]: { ...a, s } };
      await this.saveAttempt(msg, to, false);
      docs.add(msg.doc);
    }
    for (const doc of docs) if (doc) await this.host.data.flush(this.space, doc);
    if (docs.size) this.compose();
  }

  private due(a: Attempt, now: number, eager: boolean) {
    if (eager) return now - a.t >= EAGER_MS;
    const wait = Math.min(this.o.resendMs * 2 ** Math.min(Math.max(a.n, 1) - 1, 16), this.o.maxResendMs);
    return now - a.t >= wait;
  }

  /**
   * Resends messages that have no receipt yet. Without `peer`, only to peers
   * with a live link and only once their backoff has passed. With `peer` and
   * `eager` (that peer's Chat just spoke), at once.
   */
  private async sweep(peer?: string, eager = false) {
    const now = this.now();
    const nearby = new Set(this.host.snapshot().nearby);
    let sent = 0;
    for (const conv of this.convs.values()) {
      if (conv.example) continue;
      for (const msg of conv.messages) {
        if (!msg.mine) continue;
        for (const [to, a] of Object.entries(msg.out)) {
          if (!advances(a.s, 'delivered')) continue;
          if (peer ? to !== peer : !nearby.has(to)) continue;
          if (!this.due(a, now, eager)) continue;
          await this.attempt(msg, to);
          sent++;
        }
      }
    }
    if (sent) this.compose();
  }

  // ---- Receiving ---------------------------------------------------------------

  private onIntegration = (e: Integration) => {
    if (this.closed) return;
    const person = fromContact(e, this.me);
    if (!person) return;
    this.contacts = [...this.contacts.filter((c) => c.address !== person.address), person];
    void this.openDirect(person).then((id) => {
      if (id && !this.closed) {
        this.focus = id;
        this.compose();
      }
    });
  };

  private onEvent = (e: EngineEvent) => {
    if (this.closed) return;
    switch (e.type) {
      case 'message_delivered':
      case 'message_failed': {
        const id = e.message_id;
        if (typeof id !== 'string') return;
        const kind = e.type === 'message_delivered' ? 'delivered' : 'failed';
        const hit = this.sdk.get(id);
        if (!hit) {
          // The event can beat the send call's result back. Keep it briefly.
          this.early.set(id, kind);
          if (this.early.size > EARLY_LIMIT) this.early.delete(this.early.keys().next().value!);
          return;
        }
        // A failure counts only for the latest attempt; any delivered attempt counts.
        if (kind === 'failed' && hit.msg.out[hit.to]?.sdk !== id) return;
        void this.write(
          () => this.advance([{ msg: hit.msg, to: hit.to, s: kind === 'delivered' ? 'sent' : 'failed' }]),
          'Could not update a delivery state.',
        );
        return;
      }
      case 'neighbor_lost': {
        const peer = e.peer_id;
        if (typeof peer !== 'string') return;
        let changed = false;
        // Our own "typing" signals to them were lost too: signal afresh on the next keystroke.
        for (const conv of this.localTyping.keys())
          if (this.convs.get(conv)?.members.some((m) => m.address === peer)) this.localTyping.delete(conv);
        for (const [conv, who] of this.remoteTyping)
          if (who.delete(peer)) {
            changed = true;
            if (!who.size) this.remoteTyping.delete(conv);
          }
        if (changed) this.emit();
        return;
      }
      case 'data_changed':
      case 'data_doc_removed': {
        // A contact card changed on some device: re-read names, debounced.
        const space = this.host.snapshot().space;
        if (!this.ready || !space || e.space_id !== space) return;
        if (typeof e.doc_id !== 'string' || !e.doc_id.startsWith(CONTACT_PREFIX)) return;
        clearTimeout(this.contactsTimer);
        this.contactsTimer = setTimeout(
          () => void this.write(() => this.refreshContacts(), 'Could not read contact names.'),
          this.o.contactsMs,
        );
        return;
      }
      case 'neighbor_discovered': {
        const peer = e.peer_id;
        if (typeof peer === 'string' && this.ready)
          void this.write(() => this.sweep(peer), 'Could not resend a message.');
        return;
      }
    }
  };

  /**
   * One Chat packet from the workspace inbox. Returns the write, so a replayed
   * message is removed from the inbox only once it is in the transcript.
   */
  private onPacket = (m: AppMessage) => {
    if (this.closed) return;
    const from = m.from;
    if (from === this.me || !isAddress(from)) return;
    const p = parsePacket(m.content);
    if (!p) return;
    switch (p.type) {
      case 'chat.message':
        return this.write(async () => {
          await this.receive(from, p);
          // Their Chat is open: anything of ours it missed can go now. A
          // replayed message says nothing about now.
          if (!m.replayed) await this.sweep(from, true);
        }, 'Could not save a received message.');
      case 'chat.receipt':
        return this.write(async () => {
          const changes = p.ids
            .map((id) => this.index.get(id))
            .filter((x): x is Message => !!x?.mine && !!x.out[from])
            .map((msg) => ({ msg, to: from, s: p.state as Delivery }));
          await this.advance(changes);
        }, 'Could not update a delivery state.');
      case 'chat.typing':
        return this.onTyping(from, p.conv ? p.conv : directId(from), p.on);
      case 'chat.hello':
        void this.write(() => this.sweep(from, true), 'Could not resend a message.');
        return;
    }
  };

  private known(address: string): Member {
    for (const c of this.contacts) if (c.address === address) return { ...c };
    for (const conv of this.convs.values())
      for (const m of conv.members) if (m.address === address && m.name !== UNKNOWN) return { ...m };
    return { address, name: UNKNOWN };
  }

  /** Who an address is: someone Chat already knows, else a Contacts card listing that device. */
  private async lookup(address: string): Promise<Member> {
    const m = this.known(address);
    const space = this.host.snapshot().space;
    if (m.name !== UNKNOWN || !space) return m;
    const cards = await contactsForAddress(this.host.data, space, address).catch(() => []);
    // More than one card can list a device; the first by name is shown.
    return cards[0] ? { address, name: cards[0].displayName, contactId: cards[0].id } : m;
  }

  /**
   * Re-reads every participant's name from Contacts: by stored contact ID,
   * else by a card that lists their address. Keeps the cached name when the
   * card is gone. Runs inside the write queue.
   */
  private async refreshContacts() {
    const space = this.host.snapshot().space;
    if (!space) return;
    const cards = await listContactChoices(this.host.data, space, { requireAddress: true }).catch(() => null);
    if (!cards) return;
    const byId = new Map(cards.map((c) => [c.id, c]));
    const byAddress = new Map<string, (typeof cards)[number]>();
    for (const c of cards) for (const a of c.addresses) if (!byAddress.has(a.address)) byAddress.set(a.address, c);
    let changed = false;
    for (const conv of this.convs.values()) {
      if (conv.example) continue;
      const docChanged: Member[] = [];
      conv.members = conv.members.map((m) => {
        const card = (m.contactId && byId.get(m.contactId)) || byAddress.get(m.address);
        if (!card || (card.displayName === m.name && card.id === m.contactId)) return m;
        const next: Member = { address: m.address, name: cleanName(card.displayName) || m.name, contactId: card.id };
        docChanged.push(next);
        return next;
      });
      for (const m of docChanged)
        await this.host.data.mapSet(this.space, convDoc(conv.id), 'members', m.address, { kind: 'text', value: encodeMember(m) });
      if (docChanged.length) {
        await this.host.data.flush(this.space, convDoc(conv.id));
        changed = true;
      }
    }
    if (changed) this.compose();
  }

  /** Stores a received message once. Runs inside the write queue. */
  private async receive(from: string, p: MessagePacket) {
    const me = this.me;
    const convId = p.conv ?? directId(from);
    if (p.conv && (!p.members!.includes(from) || !p.members!.includes(me))) return;
    const existing = this.index.get(p.id);
    if (existing) {
      // A retried send. Store nothing, but receipt it again: the first receipt may have been lost.
      if (existing.from === from && !existing.mine) await this.receipt(from, [p.id], existing.seen ?? 'delivered');
      return;
    }
    const { data } = this.host;
    let conv = this.convs.get(convId);
    if (!conv) {
      const members: Member[] = [];
      for (const a of p.conv ? p.members!.filter((x) => x !== me) : [from]) members.push(await this.lookup(a));
      conv = await this.createConversation(convId, p.conv ? 'group' : 'direct', cleanName(p.title ?? ''), members, false);
    } else if (conv.example) return;
    else if (p.conv) {
      // Learn members added by others, so replies reach everyone.
      const fresh = p.members!.filter((a) => a !== me && !conv!.members.some((m) => m.address === a));
      if (fresh.length && conv.members.length + fresh.length < MAX_MEMBERS) {
        for (const a of fresh) {
          const m = await this.lookup(a);
          conv.members = [...conv.members, m];
          await data.mapSet(this.space, convDoc(conv.id), 'members', a, { kind: 'text', value: encodeMember(m) });
        }
      }
    }
    if (!conv.members.some((m) => m.address === from)) return;
    const msg: Message = {
      id: p.id,
      conv: conv.id,
      from,
      text: p.text,
      at: p.at,
      lc: p.lc,
      mine: false,
      out: {},
      seen: 'delivered',
      doc: '',
      ...(p.re ? { re: p.re } : {}),
    };
    msg.doc = await this.batchFor(conv);
    await data.mapSet(this.space, msg.doc, 'm', msg.id, { kind: 'text', value: encodeMessage(msg) });
    await data.mapSet(this.space, msg.doc, 'in', msg.id, { kind: 'text', value: 'delivered' });
    await data.flush(this.space, msg.doc);
    await this.touch(conv);
    conv.lc = Math.max(conv.lc, msg.lc);
    conv.messages = [...conv.messages, msg].sort(compareMessages);
    this.index.set(msg.id, msg);
    this.remoteTyping.get(conv.id)?.delete(from);
    this.compose();
    await this.receipt(from, [msg.id], 'delivered');
  }

  private async receipt(to: string, ids: string[], state: ReceiptState) {
    for (let i = 0; i < ids.length; i += MAX_RECEIPT_IDS) {
      const content = encodePacket({ type: 'chat.receipt', ids: ids.slice(i, i + MAX_RECEIPT_IDS), state });
      // A lost receipt is recovered when the sender retries the message.
      await this.transmit(to, content, false).catch(() => undefined);
    }
  }

  /** Marks incoming messages in a conversation read and tells their senders. */
  markRead(convId: string) {
    const conv = this.convs.get(convId);
    if (!conv || conv.example || !conv.messages.some((m) => !m.mine && m.seen !== 'read')) return Promise.resolve(null);
    return this.write(async () => {
      const bySender = new Map<string, string[]>();
      const docs = new Set<string>();
      for (const m of conv.messages) {
        if (m.mine || m.seen === 'read') continue;
        m.seen = 'read';
        await this.host.data.mapSet(this.space, m.doc, 'in', m.id, { kind: 'text', value: 'read' });
        docs.add(m.doc);
        bySender.set(m.from, [...(bySender.get(m.from) ?? []), m.id]);
      }
      for (const doc of docs) await this.host.data.flush(this.space, doc);
      this.compose();
      for (const [from, ids] of bySender) await this.receipt(from, ids, 'read');
    }, 'Could not mark messages read.');
  }

  // ---- Typing ------------------------------------------------------------------

  /** Call on every draft change. Sends at most one "typing" signal per interval. */
  typing(convId: string, draft: string) {
    const conv = this.convs.get(convId);
    if (!conv || conv.example) return;
    const on = draft.trim().length > 0;
    const last = this.localTyping.get(convId);
    if (on) {
      if (last !== undefined && this.now() - last < this.o.typingEveryMs) return;
      this.localTyping.set(convId, this.now());
      this.signalTyping(convId, true);
    } else if (last !== undefined) {
      this.localTyping.delete(convId);
      this.signalTyping(convId, false);
    }
  }

  private signalTyping(convId: string, on: boolean) {
    const conv = this.convs.get(convId);
    if (!conv) return;
    const content = encodePacket({ type: 'chat.typing', on, ...(conv.kind === 'group' ? { conv: conv.id } : {}) });
    // Ephemeral: refused at once without a live link, which is fine for typing.
    for (const to of this.recipients(conv)) void this.transmit(to, content, true).catch(() => undefined);
  }

  private onTyping(from: string, convId: string, on: boolean) {
    const conv = this.convs.get(convId);
    if (!conv || !conv.members.some((m) => m.address === from)) return;
    const who = this.remoteTyping.get(convId) ?? new Map<string, number>();
    if (on) who.set(from, this.now() + this.o.typingTtlMs);
    else if (!who.delete(from)) return;
    if (who.size) this.remoteTyping.set(convId, who);
    else this.remoteTyping.delete(convId);
    this.emit();
  }

  /** Tells reachable peers this device's Chat is open, so they resend what it missed. */
  private hello() {
    const content = encodePacket({ type: 'chat.hello' });
    const peers = new Set(this.host.snapshot().nearby);
    for (const c of this.convs.values()) if (!c.example) for (const a of this.recipients(c)) peers.add(a);
    peers.delete(this.me);
    for (const peer of peers) if (isAddress(peer)) void this.transmit(peer, content, true).catch(() => undefined);
  }
}

export { summary } from './schema';
