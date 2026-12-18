import { isId, newId } from './schema';

// Presentation control over ephemeral messages. Pure state machines, no I/O,
// so the web and iPhone screens and the Node tests drive the same rules.
//
// The presenting device owns the position. It sends its whole state (deck,
// current slide ID, index, a sequence number) on every change and as a
// heartbeat, so a missed packet is corrected by the next one. A remote sends
// commands that name the slide it saw ("next from s2"), never bare taps, so
// a duplicate or late command changes nothing. Ephemeral sends go once over a
// live link and are never queued, so taps made while disconnected are dropped
// at the sender. On reconnecting, a remote says hello and waits for the
// current state before it may send again. The presenter remembers the
// sequence number at that hello and refuses any older command, so nothing
// from before the break can replay.
//
// Packets never contain presenter notes. A remote reads notes from its own
// copy of the deck, and an audience view never draws them.

export const MAX_PACKET = 4096;
/** Presenter heartbeat interval. */
export const HEARTBEAT_MS = 1500;
/** A remote that hears nothing for this long treats the presentation as out of reach. */
export const STALE_MS = 5000;
/** How long a remote shows its own tap before the presenter's state overrides it. */
export const PENDING_MS = 2000;
/** A hello nobody answered is repeated after this long. */
export const HELLO_RETRY_MS = 1000;

export type StatePacket = {
  v: 1;
  app: 'slides';
  type: 'present.state';
  session: string;
  deck: string;
  slide: string;
  index: number;
  count: number;
  seq: number;
  ended: boolean;
  /** remote ID -> the last command number the presenter processed from it. */
  acks: Record<string, number>;
};
export type HelloPacket = { v: 1; app: 'slides'; type: 'remote.hello'; remote: string };
export type Op = 'next' | 'prev' | 'goto';
export type CommandPacket = {
  v: 1;
  app: 'slides';
  type: 'remote.command';
  session: string;
  remote: string;
  /** Per remote, counts up from 1. */
  n: number;
  /** The presenter sequence number of the state this command was made from. */
  base: number;
  op: Op;
  /** The slide the remote showed when tapped. */
  from: string;
  /** goto: the slide to show. next/prev: the remote's guess, for display only. */
  to: string | null;
};
export type Packet = StatePacket | HelloPacket | CommandPacket;

const count = (v: unknown, max = 1e9): v is number => Number.isSafeInteger(v) && (v as number) >= 0 && (v as number) <= max;

/** Validates a received message. Anything that is not a well-formed Slides packet is null. */
export function parsePacket(content: unknown): Packet | null {
  if (typeof content !== 'string' || content.length > MAX_PACKET) return null;
  let p: Record<string, unknown>;
  try {
    const v = JSON.parse(content);
    if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
    p = v as Record<string, unknown>;
  } catch {
    return null;
  }
  if (p.v !== 1 || p.app !== 'slides') return null;
  if (p.type === 'present.state') {
    if (!isId(p.session) || !isId(p.deck) || !isId(p.slide)) return null;
    if (!count(p.index, 10000) || !count(p.count, 10000) || !count(p.seq) || typeof p.ended !== 'boolean') return null;
    if (p.count && (p.index as number) >= (p.count as number)) return null;
    const acks: Record<string, number> = {};
    const raw = p.acks && typeof p.acks === 'object' && !Array.isArray(p.acks) ? (p.acks as Record<string, unknown>) : null;
    if (!raw || Object.keys(raw).length > 16) return null;
    for (const [k, n] of Object.entries(raw)) {
      if (!isId(k) || !count(n)) return null;
      acks[k] = n;
    }
    return {
      v: 1,
      app: 'slides',
      type: 'present.state',
      session: p.session,
      deck: p.deck,
      slide: p.slide,
      index: p.index as number,
      count: p.count as number,
      seq: p.seq as number,
      ended: p.ended,
      acks,
    };
  }
  if (p.type === 'remote.hello') return isId(p.remote) ? { v: 1, app: 'slides', type: 'remote.hello', remote: p.remote } : null;
  if (p.type === 'remote.command') {
    if (!isId(p.session) || !isId(p.remote) || !isId(p.from)) return null;
    if (!count(p.n) || (p.n as number) < 1 || !count(p.base)) return null;
    if (p.op !== 'next' && p.op !== 'prev' && p.op !== 'goto') return null;
    const to = p.to === null || p.to === undefined ? null : isId(p.to) ? p.to : undefined;
    if (to === undefined || (p.op === 'goto' && !to)) return null;
    return {
      v: 1,
      app: 'slides',
      type: 'remote.command',
      session: p.session,
      remote: p.remote,
      n: p.n as number,
      base: p.base as number,
      op: p.op,
      from: p.from,
      to,
    };
  }
  return null;
}

// ---- Presenter -------------------------------------------------------------------

export type Outcome = 'applied' | 'unchanged' | 'stale' | 'duplicate' | 'ignored';

/** The presenting device's position and the remotes it has heard from. */
export class Presenter {
  readonly session: string;
  seq = 0;
  slide: string;
  order: string[];
  ended = false;
  private remotes = new Map<string, { remote: string; n: number; floor: number }>();

  constructor(
    readonly deck: string,
    order: string[],
    start?: string | null,
    session = newId(),
  ) {
    if (!order.length) throw Error('A presentation needs at least one slide');
    this.session = session;
    this.order = [...order];
    this.slide = start && order.includes(start) ? start : order[0];
  }

  get index() {
    return Math.max(0, this.order.indexOf(this.slide));
  }

  state(): StatePacket {
    const acks: Record<string, number> = {};
    for (const r of this.remotes.values()) acks[r.remote] = r.n;
    return {
      v: 1,
      app: 'slides',
      type: 'present.state',
      session: this.session,
      deck: this.deck,
      slide: this.slide,
      index: this.index,
      count: this.order.length,
      seq: this.seq,
      ended: this.ended,
      acks,
    };
  }

  /** Shows `slide`. Returns whether the position changed. */
  go(slide: string) {
    if (this.ended || !this.order.includes(slide) || slide === this.slide) return false;
    this.slide = slide;
    this.seq++;
    return true;
  }
  next() {
    const i = this.index;
    return i + 1 < this.order.length ? this.go(this.order[i + 1]) : false;
  }
  prev() {
    const i = this.index;
    return i > 0 ? this.go(this.order[i - 1]) : false;
  }

  /**
   * The deck changed while presenting: slides added, moved, deleted. The
   * current slide stays if it still exists, otherwise the one now at its
   * index. Returns whether anything a remote sees changed.
   */
  setOrder(order: string[]) {
    if (this.ended) return false;
    const same = order.length === this.order.length && order.every((id, i) => id === this.order[i]);
    if (same) return false;
    const was = this.index;
    this.order = [...order];
    if (!order.length) {
      this.ended = true;
      this.seq++;
      return true;
    }
    if (!order.includes(this.slide)) this.slide = order[Math.min(was, order.length - 1)];
    this.seq++;
    return true;
  }

  end() {
    if (this.ended) return false;
    this.ended = true;
    this.seq++;
    return true;
  }

  /**
   * A remote (re)connected. Commands it made from a state older than now
   * are refused from here on.
   */
  hello(sender: string, remote: string) {
    const prev = this.remotes.get(sender);
    this.remotes.set(sender, { remote, n: prev?.remote === remote ? prev.n : 0, floor: this.seq });
    this.trim();
  }

  command(sender: string, c: CommandPacket): Outcome {
    if (this.ended || c.session !== this.session) return 'ignored';
    let r = this.remotes.get(sender);
    if (!r || r.remote !== c.remote) {
      // Never said hello: register it, but treat this first command as stale
      // so it adopts the current state before anything it sends counts.
      this.remotes.set(sender, { remote: c.remote, n: c.n, floor: this.seq });
      this.trim();
      return 'stale';
    }
    if (c.n <= r.n) return 'duplicate';
    r.n = c.n;
    if (c.base < r.floor) return 'stale';
    if (c.op === 'goto') {
      if (!c.to || !this.order.includes(c.to)) return 'stale';
      return this.go(c.to) ? 'applied' : 'unchanged';
    }
    // A step is relative to the slide the remote saw. If the presenter has
    // moved since, the tap was meant for another slide: drop it.
    if (c.from !== this.slide) return 'stale';
    return (c.op === 'next' ? this.next() : this.prev()) ? 'applied' : 'unchanged';
  }

  private trim() {
    while (this.remotes.size > 8) this.remotes.delete(this.remotes.keys().next().value!);
  }
}

// ---- Remote ---------------------------------------------------------------------------

export type RemoteStatus =
  /** Nothing heard yet, or the presentation ended. */
  | 'searching'
  /** Heard a presentation but has not had state since its last hello. */
  | 'syncing'
  | 'live'
  /** Was live, then heard nothing for STALE_MS or a send failed. */
  | 'lost';

/** A remote control's view of one presentation. */
export class Remote {
  readonly id: string;
  private n = 0;
  presenter: string | null = null;
  state: StatePacket | null = null;
  heard = -Infinity;
  /** A hello went out and no state has answered it yet. */
  private awaiting = false;
  private helloAt = -Infinity;
  private synced = false;
  private wasLive = false;
  pending: { n: number; at: number; to: string | null } | null = null;
  lastOutcome: string | null = null;

  constructor(id = newId()) {
    this.id = id;
  }

  status(now: number): RemoteStatus {
    if (!this.state || this.state.ended) return 'searching';
    if (now - this.heard > STALE_MS) return this.wasLive ? 'lost' : 'searching';
    if (!this.synced) return this.wasLive ? 'lost' : 'syncing';
    return 'live';
  }
  canSend(now: number) {
    return this.status(now) === 'live';
  }
  /** Whether a hello should go out now. */
  needsHello(now: number) {
    return (!this.awaiting || now - this.helloAt > HELLO_RETRY_MS) && this.status(now) !== 'live';
  }

  hello(now: number): HelloPacket {
    this.awaiting = true;
    this.helloAt = now;
    this.synced = false;
    return { v: 1, app: 'slides', type: 'remote.hello', remote: this.id };
  }
  /** The hello could not be sent to anyone. */
  helloFailed() {
    this.awaiting = false;
  }

  /** The slide to show: the remote's own tap while it is pending, else the presenter's. */
  shown(now: number) {
    if (!this.state) return null;
    if (this.pending && this.pending.to && now - this.pending.at < PENDING_MS) return this.pending.to;
    return this.state.slide;
  }

  /** A state packet from `sender`. Returns whether it was accepted. */
  receive(sender: string, p: StatePacket, now: number) {
    const s = this.state;
    const current = this.presenter === sender && s?.session === p.session;
    if (!current) {
      // Follow another presentation only when the current one is out of reach.
      if (s && !s.ended && this.presenter !== sender && now - this.heard <= STALE_MS) return false;
    } else if (p.seq < s!.seq) return false;
    if (!current) {
      this.pending = null;
      this.synced = false;
    }
    this.presenter = sender;
    this.state = p;
    this.heard = now;
    if (p.ended) {
      this.synced = false;
      this.awaiting = false;
      this.wasLive = false;
      this.pending = null;
      return true;
    }
    if (this.awaiting || (this.synced && current)) {
      this.synced = true;
      this.awaiting = false;
      this.wasLive = true;
    }
    const ack = p.acks[this.id] ?? 0;
    if (this.pending && ack >= this.pending.n) this.pending = null;
    return true;
  }

  /**
   * A tap. Returns the command to send, or why nothing was sent. `order` is
   * this device's copy of the deck order, used only to show the result early.
   */
  tap(op: Op, now: number, order: string[] = [], to: string | null = null): CommandPacket | { refused: string } {
    const s = this.state;
    if (!s || !this.canSend(now)) return { refused: 'Not connected to the presentation' };
    const from = this.shown(now)!;
    let target = to;
    if (op !== 'goto') {
      const i = order.indexOf(from);
      target = i < 0 ? null : (order[op === 'next' ? i + 1 : i - 1] ?? null);
      if (i >= 0 && !target) return { refused: op === 'next' ? 'This is the last slide' : 'This is the first slide' };
    } else if (!target) return { refused: 'Choose a slide' };
    this.n++;
    this.pending = { n: this.n, at: now, to: target };
    return {
      v: 1,
      app: 'slides',
      type: 'remote.command',
      session: s.session,
      remote: this.id,
      n: this.n,
      base: s.seq,
      op,
      from,
      to: target,
    };
  }

  /** The link to the presenter broke (a send failed, or it left). */
  lost() {
    this.synced = false;
    this.awaiting = false;
    this.pending = null;
  }
}
