import type { Tool } from './geometry';
import { decodePoints, dequantize, encodePoints, qStep, type Point } from './points';
import { isId, isInk, isTool, validQ, validWidth } from './schema';

// Live stroke previews over ephemeral messages. They are live only: a packet
// may be lost, duplicated or reordered, and a peer that is offline never gets
// one. The durable stroke record is the source of truth and replaces the
// preview when it arrives, so nothing here has to be reliable.
//
// Message, JSON in `workspace.send(peer, content, true)`:
//
//   { v: 1, app: 'canvas', type: 'stroke.preview',
//     board, stroke,          IDs (isId)
//     seq,                    per stroke, from 0, +1 per packet
//     phase,                  'draw' | 'end' | 'cancel'
//     tool, color, width, q,  as in the stroke record (width in world units)
//     from,                   index of the first point in `pts` within the stroke
//     pts,                    encodePoints, first point absolute, in steps of 2**q
//     total? }                'end' only: how many points the stroke had
//
// A pen packet carries the points sampled since the previous packet, so every
// packet is self-contained and can be placed by `from` alone. A shape packet
// carries both corners from 0 and replaces the previous one.

export const PREVIEW_VERSION = 1;
export const PREVIEW_TYPE = 'stroke.preview';
export type Phase = 'draw' | 'end' | 'cancel';
export type PreviewPacket = {
  v: 1;
  app: 'canvas';
  type: typeof PREVIEW_TYPE;
  board: string;
  stroke: string;
  seq: number;
  phase: Phase;
  tool: Tool;
  color: string;
  width: number;
  q: number;
  from: number;
  pts: string;
  total?: number;
};

/** Largest message accepted, in characters. Senders stay far below it. */
export const MAX_MESSAGE = 8192;
/** Points in one pen packet. */
export const MAX_CHUNK = 96;
/** Points in one preview stroke. */
export const MAX_PREVIEW_POINTS = 20_000;
/** Send at most this often per stroke while drawing. */
export const PREVIEW_INTERVAL_MS = 50;

const PHASES: Phase[] = ['draw', 'end', 'cancel'];
const isCount = (v: unknown, max: number): v is number =>
  typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= max;

/** Parses and validates a received message, or null when it is not a valid preview. */
export function parsePreview(content: unknown): PreviewPacket | null {
  if (typeof content !== 'string' || content.length > MAX_MESSAGE || content[0] !== '{') return null;
  let m: Record<string, unknown>;
  try {
    m = JSON.parse(content);
  } catch {
    return null;
  }
  if (!m || typeof m !== 'object') return null;
  if (m.v !== PREVIEW_VERSION || m.app !== 'canvas' || m.type !== PREVIEW_TYPE) return null;
  if (!isId(m.board) || !isId(m.stroke) || !isCount(m.seq, 1e7)) return null;
  if (!PHASES.includes(m.phase as Phase) || !isTool(m.tool) || !isInk(m.color)) return null;
  if (!validWidth(m.width) || !validQ(m.q) || !isCount(m.from, MAX_PREVIEW_POINTS)) return null;
  if (typeof m.pts !== 'string') return null;
  if (m.total !== undefined && !isCount(m.total, MAX_PREVIEW_POINTS)) return null;
  const ints = decodePoints(m.pts, MAX_CHUNK * 2);
  if (!ints) return null;
  if (m.tool !== 'pen' && m.phase === 'draw' && (ints.length !== 2 || m.from !== 0)) return null;
  return m as unknown as PreviewPacket;
}

type Timers = {
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (t: unknown) => void;
};

export type StrokeMeta = { board: string; stroke: string; tool: Tool; color: string; width: number; q: number };

/**
 * Turns one stroke being drawn into throttled preview packets. The first
 * point goes out at once; later points at most every `intervalMs`. `end`
 * sends what is left plus an end packet; `cancel` tells peers to drop it.
 */
export class PreviewSender {
  private meta: StrokeMeta | null = null;
  private ints: [number, number][] = [];
  private sent = 0;
  private seq = 0;
  private last = -Infinity;
  private timer: unknown = null;
  private dirty = false;
  private now: () => number;
  private setTimer: (fn: () => void, ms: number) => unknown;
  private clearTimer: (t: unknown) => void;
  constructor(
    private out: (packet: PreviewPacket) => void,
    private intervalMs = PREVIEW_INTERVAL_MS,
    timers: Timers = {},
  ) {
    this.now = timers.now ?? Date.now;
    this.setTimer = timers.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = timers.clearTimer ?? ((t) => clearTimeout(t as ReturnType<typeof setTimeout>));
  }

  get active() {
    return this.meta;
  }

  begin(meta: StrokeMeta, first: Point) {
    if (this.meta) this.cancel();
    this.meta = meta;
    this.ints = [];
    this.sent = 0;
    this.seq = 0;
    this.last = -Infinity;
    this.push(first);
    this.pump();
  }

  /** A pen point is appended; a shape's second corner is replaced. */
  move(p: Point) {
    if (!this.meta) return;
    if (this.meta.tool === 'pen') {
      if (this.ints.length >= MAX_PREVIEW_POINTS) return;
      this.push(p);
    } else {
      const q = qStep(this.meta.q);
      this.ints = [this.ints[0], [Math.round(p.x / q), Math.round(p.y / q)]];
      this.dirty = true;
    }
    this.pump();
  }

  end() {
    if (!this.meta) return;
    this.stopTimer();
    this.flush();
    this.emit('end', this.meta.tool === 'pen' ? this.ints.length : 0, '', this.ints.length);
    this.meta = null;
  }

  cancel() {
    if (!this.meta) return;
    this.stopTimer();
    this.emit('cancel', 0, '');
    this.meta = null;
  }

  private push(p: Point) {
    const q = qStep(this.meta!.q);
    const x = Math.round(p.x / q),
      y = Math.round(p.y / q);
    const prev = this.ints[this.ints.length - 1];
    if (prev && prev[0] === x && prev[1] === y) return;
    this.ints.push([x, y]);
    this.dirty = true;
  }

  private pump() {
    if (this.timer !== null || !this.dirty) return;
    const wait = this.last + this.intervalMs - this.now();
    if (wait <= 0) this.flush();
    else
      this.timer = this.setTimer(() => {
        this.timer = null;
        this.flush();
      }, wait);
  }

  private stopTimer() {
    if (this.timer !== null) this.clearTimer(this.timer);
    this.timer = null;
  }

  private flush() {
    if (!this.meta || !this.dirty) return;
    this.dirty = false;
    this.last = this.now();
    if (this.meta.tool !== 'pen') {
      if (this.ints.length === 2) this.emit('draw', 0, encodePoints(this.ints));
      return;
    }
    while (this.sent < this.ints.length) {
      const chunk = this.ints.slice(this.sent, this.sent + MAX_CHUNK);
      this.emit('draw', this.sent, encodePoints(chunk));
      this.sent += chunk.length;
    }
  }

  private emit(phase: Phase, from: number, pts: string, total?: number) {
    const m = this.meta!;
    const packet: PreviewPacket = {
      v: 1,
      app: 'canvas',
      type: PREVIEW_TYPE,
      board: m.board,
      stroke: m.stroke,
      seq: this.seq++,
      phase,
      tool: m.tool,
      color: m.color,
      width: m.width,
      q: m.q,
      from,
      pts,
    };
    if (total !== undefined) packet.total = total;
    this.out(packet);
  }
}

export type LivePreview = {
  stroke: string;
  board: string;
  sender: string;
  tool: Tool;
  color: string;
  width: number;
  points: Point[];
  /** The sender finished the stroke; its durable record is on the way. */
  ended: boolean;
  /** Points known out of the sender's total, when ended. */
  received: number;
  total: number | null;
};

type Entry = {
  meta: Omit<LivePreview, 'points' | 'ended' | 'received' | 'total'> & { q: number };
  chunks: Map<number, [number, number][]>;
  shapeSeq: number;
  updated: number;
  ended: boolean;
  total: number | null;
  cache: LivePreview | null;
};

export type StoreOptions = {
  /** Drop a stroke still being drawn after this long without a packet. */
  liveMs?: number;
  /** Drop an ended stroke whose durable record has not arrived after this long. */
  endedMs?: number;
  /** Most strokes held at once, and per sender. */
  maxStrokes?: number;
  maxPerSender?: number;
};

/**
 * Reassembles previews from packets that may arrive late, twice, out of order
 * or not at all, and expires them. Strokes already known durably, cancelled
 * or expired are refused, so a late packet cannot bring a preview back.
 */
export class PreviewStore {
  private entries = new Map<string, Entry>();
  private closed = new Map<string, number>();
  private liveMs: number;
  private endedMs: number;
  private maxStrokes: number;
  private maxPerSender: number;
  constructor(opts: StoreOptions = {}) {
    this.liveMs = opts.liveMs ?? 3000;
    this.endedMs = opts.endedMs ?? 10_000;
    this.maxStrokes = opts.maxStrokes ?? 32;
    this.maxPerSender = opts.maxPerSender ?? 8;
  }

  get size() {
    return this.entries.size;
  }

  /** Adds a packet from `sender`. Returns whether anything visible changed. */
  receive(sender: string, p: PreviewPacket, now: number, isKnown: (stroke: string) => boolean = () => false) {
    if (this.closed.has(p.stroke) || isKnown(p.stroke)) return false;
    let e = this.entries.get(p.stroke);
    if (p.phase === 'cancel') {
      if (e && e.meta.sender !== sender) return false;
      this.close(p.stroke, now);
      return !!e;
    }
    if (!e) {
      if (this.entries.size >= this.maxStrokes) return false;
      let mine = 0;
      for (const x of this.entries.values()) if (x.meta.sender === sender) mine++;
      if (mine >= this.maxPerSender) return false;
      e = {
        meta: { stroke: p.stroke, board: p.board, sender, tool: p.tool, color: p.color, width: p.width, q: p.q },
        chunks: new Map(),
        shapeSeq: -1,
        updated: now,
        ended: false,
        total: null,
        cache: null,
      };
      this.entries.set(p.stroke, e);
    }
    // One stroke belongs to one sender and keeps its look.
    const m = e.meta;
    if (m.sender !== sender || m.board !== p.board || m.tool !== p.tool || m.q !== p.q) return false;
    e.updated = now;
    if (p.phase === 'end') {
      e.ended = true;
      if (p.total !== undefined) e.total = p.total;
      e.cache = null;
      return true;
    }
    const ints = decodePoints(p.pts, MAX_CHUNK * 2);
    if (!ints || !ints.length) return false;
    if (m.tool !== 'pen') {
      if (p.seq <= e.shapeSeq) return false;
      e.shapeSeq = p.seq;
      e.chunks.set(0, ints);
    } else {
      if (p.from + ints.length > MAX_PREVIEW_POINTS || e.chunks.has(p.from)) return false;
      e.chunks.set(p.from, ints);
    }
    e.cache = null;
    return true;
  }

  /** Drops previews whose durable record exists. Returns whether any were dropped. */
  settle(isKnown: (stroke: string) => boolean, now: number) {
    let changed = false;
    for (const id of [...this.entries.keys()])
      if (isKnown(id)) {
        this.close(id, now);
        changed = true;
      }
    return changed;
  }

  /** Drops stale previews. Returns whether any were dropped. */
  expire(now: number) {
    let changed = false;
    for (const [id, e] of this.entries)
      if (now - e.updated > (e.ended ? this.endedMs : this.liveMs)) {
        this.close(id, now);
        changed = true;
      }
    for (const [id, at] of this.closed) if (now - at > this.endedMs * 3) this.closed.delete(id);
    return changed;
  }

  /** Drops everything from one sender, for example after it went away. */
  dropSender(sender: string, now: number) {
    let changed = false;
    for (const [id, e] of this.entries)
      if (e.meta.sender === sender) {
        this.close(id, now);
        changed = true;
      }
    return changed;
  }

  list(board?: string): LivePreview[] {
    const out: LivePreview[] = [];
    for (const e of this.entries.values()) if (!board || e.meta.board === board) out.push(this.view(e));
    return out.sort((a, b) => (a.stroke < b.stroke ? -1 : 1));
  }

  private close(id: string, now: number) {
    this.entries.delete(id);
    this.closed.set(id, now);
  }

  private view(e: Entry): LivePreview {
    if (e.cache) return e.cache;
    // Points in index order. A missing chunk leaves a gap that the line jumps.
    const starts = [...e.chunks.keys()].sort((a, b) => a - b);
    const ints: [number, number][] = [];
    let next = 0;
    for (const s of starts) {
      const chunk = e.chunks.get(s)!;
      const skip = Math.max(0, next - s);
      for (let i = skip; i < chunk.length; i++) ints.push(chunk[i]);
      next = Math.max(next, s + chunk.length);
    }
    const { q, ...meta } = e.meta;
    e.cache = {
      ...meta,
      points: dequantize(ints, q),
      ended: e.ended,
      received: ints.length,
      total: e.total,
    };
    return e.cache;
  }
}
