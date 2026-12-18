import type { EngineEvent, Workspace } from '@suite/workspace';
import {
  addNote,
  commitStroke,
  deleteNote,
  editNoteText,
  eraseStrokes,
  moveNote,
  readDoc,
  readNoteBatches,
  readStrokeBatches,
  setNoteColor,
} from './board';
import { distanceTo, isShape, outline, union, type Bounds, type Tool } from './geometry';
import { packPoints, shouldSample, type Point } from './points';
import {
  PreviewSender,
  PreviewStore,
  parsePreview,
  type LivePreview,
  type PreviewPacket,
} from './preview';
import {
  MAX_STROKE_CHARS,
  MAX_WIDTH,
  MIN_WIDTH,
  composeNotes,
  composeStrokes,
  decodeStroke,
  deviceTag,
  encodeStroke,
  newId,
  notePrefix,
  parseNoteBatch,
  parseStrokeBatch,
  strokePrefix,
  type Batch,
  type Note,
  type NoteBatch,
  type NoteColor,
  type Stroke,
} from './schema';

// One open board: durable strokes and notes, this device's stroke in
// progress, and live previews from other devices. Framework free, so the
// web and iPhone hooks and the Node tests drive the same code.

export type Host = Pick<Workspace, 'data' | 'send' | 'onEvent' | 'snapshot' | 'report'>;
export type SessionOptions = {
  now?: () => number;
  /** Preview packet interval while drawing. */
  previewMs?: number;
  /** Throttle for note typing flushes. */
  flushMs?: number;
  /** How often stale previews are checked. 0 disables the timer (tests call tick). */
  expireMs?: number;
  /** Replaces the ephemeral send, for tests that drop or reorder packets. */
  transmit?: (peer: string, content: string) => Promise<unknown>;
};

export type Draft = { id: string; tool: Tool; color: string; width: number; q: number; points: Point[] };

export class BoardSession {
  readonly tag: string;
  ready = false;
  /** Bumped on every visible change. */
  version = 0;
  strokes: Stroke[] = [];
  notes: Note[] = [];
  previews: LivePreview[] = [];
  draft: Draft | null = null;
  /** Finished strokes waiting for their durable record, drawn meanwhile. */
  pending: Stroke[] = [];
  bounds: Bounds | null = null;

  private batches = new Map<string, Batch>();
  private noteBatches = new Map<string, NoteBatch>();
  private known = new Set<string>();
  private erased = new Set<string>();
  /** Erased or deleted here, hidden until the tombstone is read back. */
  private hiddenStrokes = new Set<string>();
  private hiddenNotes = new Set<string>();
  private store = new PreviewStore();
  private sender: PreviewSender;
  private listeners = new Set<() => void>();
  private off: (() => void) | null = null;
  private loads = new Map<string, Promise<void>>();
  private again = new Set<string>();
  private writes: Promise<unknown> = Promise.resolve();
  private flushTimer: ReturnType<typeof setTimeout> | undefined;
  private expireTimer: ReturnType<typeof setInterval> | undefined;
  private dirtyNotes = new Set<string>();
  private mine: string[] = [];
  private closed = false;
  private now: () => number;
  private flushMs: number;

  constructor(
    private host: Host,
    readonly space: string,
    readonly board: string,
    private opts: SessionOptions = {},
  ) {
    this.tag = deviceTag(host.snapshot().address);
    this.now = opts.now ?? Date.now;
    this.flushMs = opts.flushMs ?? 500;
    this.sender = new PreviewSender((p) => this.broadcast(p), opts.previewMs, { now: this.now });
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

  async open() {
    this.off = this.host.onEvent(this.onEvent);
    const expireMs = this.opts.expireMs ?? 500;
    if (expireMs > 0) this.expireTimer = setInterval(() => this.tick(), expireMs);
    const [strokes, notes] = await Promise.all([
      readStrokeBatches(this.host.data, this.space, this.board),
      readNoteBatches(this.host.data, this.space, this.board),
    ]);
    for (const b of strokes) this.batches.set(b.doc, b);
    for (const b of notes) this.noteBatches.set(b.doc, b);
    this.ready = true;
    this.compose();
  }

  /** Flushes pending note text and stops listening. Safe to call twice. */
  async close() {
    if (this.closed) return;
    this.sender.cancel();
    this.closed = true;
    this.off?.();
    clearInterval(this.expireTimer);
    this.listeners.clear();
    await this.flushNotes();
    await this.writes.catch(() => undefined);
  }

  /** Expires stale previews; runs on a timer unless expireMs is 0. */
  tick(now = this.now()) {
    if (this.store.expire(now)) this.refreshPreviews();
  }

  // ---- Durable state ---------------------------------------------------------

  private onEvent = (e: EngineEvent) => {
    if (this.closed) return;
    if (e.type === 'message_received') return this.onMessage(e);
    if (e.space_id !== this.space || typeof e.doc_id !== 'string') return;
    const doc = e.doc_id;
    if (!doc.startsWith(strokePrefix(this.board)) && !doc.startsWith(notePrefix(this.board))) return;
    if (e.type === 'data_changed') void this.reload(doc);
    else if (e.type === 'data_doc_removed') {
      this.batches.delete(doc);
      this.noteBatches.delete(doc);
      this.compose();
    }
  };

  /** Re-reads one document; overlapping calls coalesce into one more read. */
  reload(doc: string): Promise<void> {
    const running = this.loads.get(doc);
    if (running) {
      this.again.add(doc);
      return running;
    }
    const run = (async () => {
      try {
        do {
          this.again.delete(doc);
          const json = await readDoc(this.host.data, this.space, doc).catch(() => null);
          if (this.closed) return;
          if (doc.startsWith(strokePrefix(this.board))) {
            if (json) this.batches.set(doc, parseStrokeBatch(doc, json));
            else this.batches.delete(doc);
          } else if (json) this.noteBatches.set(doc, parseNoteBatch(doc, json));
          else this.noteBatches.delete(doc);
        } while (this.again.has(doc));
        this.compose();
      } finally {
        this.loads.delete(doc);
      }
    })();
    this.loads.set(doc, run);
    return run;
  }

  private compose() {
    const { strokes, erased, known } = composeStrokes(this.batches.values());
    for (const id of this.hiddenStrokes) if (erased.has(id) || !known.has(id)) this.hiddenStrokes.delete(id);
    this.strokes = this.hiddenStrokes.size ? strokes.filter((s) => !this.hiddenStrokes.has(s.id)) : strokes;
    this.erased = erased;
    this.known = known;
    this.pending = this.pending.filter((s) => !known.has(s.id) && !erased.has(s.id));
    const deleted = new Set<string>();
    for (const b of this.noteBatches.values()) for (const id of b.deleted) deleted.add(id);
    for (const id of this.hiddenNotes) if (deleted.has(id)) this.hiddenNotes.delete(id);
    this.notes = composeNotes(this.noteBatches.values()).filter((n) => !this.hiddenNotes.has(n.id));
    let b: Bounds | null = null;
    for (const s of strokes) b = union(b, s.bounds);
    for (const n of this.notes) b = union(b, { minX: n.x, minY: n.y, maxX: n.x + n.w, maxY: n.y + n.h });
    this.bounds = b;
    this.store.settle(this.isKnown, this.now());
    this.refreshPreviews(false);
    this.emit();
  }

  private isKnown = (id: string) => this.known.has(id) || this.erased.has(id);

  // ---- Previews -------------------------------------------------------------

  private peers() {
    const s = this.host.snapshot();
    return s.devices.filter((d) => d !== s.address);
  }

  private broadcast(p: PreviewPacket) {
    const content = JSON.stringify(p);
    const send = this.opts.transmit ?? ((peer: string, c: string) => this.host.send(peer, c, true));
    // An ephemeral send to a device without a live link is refused at once.
    // That is expected while a device is away, and the durable stroke follows.
    for (const peer of this.peers()) void send(peer, content).catch(() => undefined);
  }

  private onMessage(e: EngineEvent) {
    const sender = e.sender;
    if (typeof sender !== 'string') return;
    const s = this.host.snapshot();
    if (sender === s.address || !s.devices.includes(sender)) return;
    const p = parsePreview(e.content);
    if (!p || p.board !== this.board) return;
    if (this.store.receive(sender, p, this.now(), this.isKnown)) this.refreshPreviews();
  }

  private refreshPreviews(notify = true) {
    this.previews = this.store.list(this.board);
    if (notify) this.emit();
  }

  // ---- Drawing --------------------------------------------------------------------

  /**
   * Starts a stroke at world point `p`. `width` is in world units and `q` the
   * quantization exponent (qForZoom at the current zoom).
   */
  begin(tool: Tool, color: string, width: number, q: number, p: Point) {
    if (this.draft) this.cancel();
    const w = Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, Math.round(width * 10) / 10));
    this.draft = { id: newId(this.now()), tool, color, width: w, q, points: [p] };
    this.sender.begin({ board: this.board, stroke: this.draft.id, tool, color, width: w, q }, p);
    this.emit();
    return this.draft.id;
  }

  /** Adds a sampled pen point (minDist in world units) or moves a shape's corner. */
  extend(p: Point, minDist = 0) {
    const d = this.draft;
    if (!d) return;
    if (isShape(d.tool)) d.points = [d.points[0], p];
    else {
      if (!shouldSample(d.points[d.points.length - 1], p, minDist)) return;
      d.points = [...d.points, p];
    }
    this.sender.move(p);
    this.emit();
  }

  cancel() {
    if (!this.draft) return;
    this.draft = null;
    this.sender.cancel();
    this.emit();
  }

  /** Ends the stroke and persists it once. Returns the stored stroke, or null if empty. */
  finish(): Promise<Stroke | null> {
    const d = this.draft;
    if (!d) return Promise.resolve(null);
    this.draft = null;
    const tiny =
      isShape(d.tool) &&
      (d.points.length < 2 || Math.hypot(d.points[1].x - d.points[0].x, d.points[1].y - d.points[0].y) < d.width);
    if (tiny) {
      this.sender.cancel();
      this.emit();
      return Promise.resolve(null);
    }
    const pts = isShape(d.tool) ? [d.points[0], d.points[d.points.length - 1]] : d.points;
    const packed = packPoints(pts, d.q, MAX_STROKE_CHARS);
    const record = { tool: d.tool, color: d.color, width: d.width, q: packed.q, pts: packed.pts };
    const local = decodeStroke(d.id, '', encodeStroke(record));
    this.sender.end();
    if (!local) {
      this.emit();
      return Promise.resolve(null);
    }
    this.pending = [...this.pending, local];
    this.mine.push(d.id);
    this.emit();
    return this.write(async () => {
      const doc = await commitStroke(this.host.data, this.space, this.board, this.tag, d.id, record, (id) =>
        this.known.has(id),
      );
      if (doc) await this.reload(doc);
      return this.strokes.find((s) => s.id === d.id) ?? local;
    }, 'Could not save the stroke. It is still on screen; draw again to retry.');
  }

  // Writes run one at a time so batch rollover never races itself.
  private write<T>(fn: () => Promise<T>, problem: string): Promise<T | null> {
    const run = this.writes.then(fn).catch(() => {
      if (!this.closed) this.host.report(problem);
      return null;
    });
    this.writes = run;
    return run;
  }

  // ---- Erasing --------------------------------------------------------------

  /** Visible strokes within `radius` world units of `p`, topmost first. */
  hit(p: Point, radius: number) {
    const out: Stroke[] = [];
    for (let i = this.strokes.length - 1; i >= 0; i--) {
      const s = this.strokes[i];
      const b = s.bounds;
      if (p.x < b.minX - radius || p.x > b.maxX + radius || p.y < b.minY - radius || p.y > b.maxY + radius)
        continue;
      if (distanceTo(outline(s.tool, s.points), p) <= radius + s.width / 2) out.push(s);
    }
    return out;
  }

  erase(ids: string[]) {
    const targets = this.strokes.filter((s) => ids.includes(s.id)).map((s) => ({ id: s.id, doc: s.doc }));
    if (!targets.length) return Promise.resolve(null);
    // Hide at once; the tombstones make it durable.
    for (const t of targets) this.hiddenStrokes.add(t.id);
    this.strokes = this.strokes.filter((s) => !this.hiddenStrokes.has(s.id));
    this.emit();
    return this.write(async () => {
      const docs = await eraseStrokes(this.host.data, this.space, this.board, this.tag, targets, this.now());
      await Promise.all(docs.map((doc) => this.reload(doc)));
    }, 'Could not erase. Try again.');
  }

  /** Erases this device's most recent stroke from this session that is still visible. */
  undo() {
    while (this.mine.length) {
      const id = this.mine.pop()!;
      if (this.strokes.some((s) => s.id === id)) return this.erase([id]);
    }
    return Promise.resolve(null);
  }
  get canUndo() {
    return this.mine.some((id) => this.strokes.some((s) => s.id === id));
  }

  clear() {
    return this.erase(this.strokes.map((s) => s.id));
  }

  // ---- Notes ----------------------------------------------------------------------

  addNote(at: { x: number; y: number }, color: NoteColor = 'yellow', body = '') {
    return this.write(async () => {
      const { id, doc } = await addNote(this.host.data, this.space, this.board, this.tag, at, color, body);
      await this.reload(doc);
      return id;
    }, 'Could not add the note. Try again.');
  }

  private note(id: string) {
    return this.notes.find((n) => n.id === id) ?? null;
  }

  moveNote(id: string, to: { x: number; y: number; w: number; h: number }) {
    const n = this.note(id);
    if (!n) return Promise.resolve(null);
    // Show the move at once.
    this.notes = this.notes.map((x) => (x.id === id ? { ...x, ...to } : x));
    this.emit();
    return this.write(async () => {
      await moveNote(this.host.data, this.space, n, to);
      await this.reload(n.doc);
    }, 'Could not move the note.');
  }

  setNoteColor(id: string, color: NoteColor) {
    const n = this.note(id);
    if (!n) return Promise.resolve(null);
    return this.write(async () => {
      await setNoteColor(this.host.data, this.space, n, color);
      await this.reload(n.doc);
    }, 'Could not change the note color.');
  }

  deleteNote(id: string) {
    const n = this.note(id);
    if (!n) return Promise.resolve(null);
    this.hiddenNotes.add(id);
    this.notes = this.notes.filter((x) => x.id !== id);
    this.emit();
    return this.write(async () => {
      this.dirtyNotes.delete(n.doc);
      await deleteNote(this.host.data, this.space, n, this.now());
      await this.reload(n.doc);
    }, 'Could not delete the note.');
  }

  /**
   * Applies one typing edit from the text the user last saw. Flushes on a
   * throttle. Resolves to the merged text, or undefined on failure.
   */
  editNote(id: string, before: string, after: string) {
    const n = this.note(id);
    if (!n) return Promise.resolve(undefined);
    return this.write(async () => {
      const merged = await editNoteText(this.host.data, this.space, n, before, after);
      this.dirtyNotes.add(n.doc);
      clearTimeout(this.flushTimer);
      this.flushTimer = setTimeout(() => void this.flushNotes(), this.flushMs);
      return merged;
    }, 'Could not save the note text.').then((v) => v ?? undefined);
  }

  /** Flushes throttled note typing now, for example when the app is hidden. */
  async flushNotes() {
    clearTimeout(this.flushTimer);
    const docs = [...this.dirtyNotes];
    this.dirtyNotes.clear();
    for (const doc of docs) {
      await this.host.data.flush(this.space, doc).catch(() => this.host.report('Could not save a note.'));
      if (!this.closed) await this.reload(doc);
    }
  }

  /** World bounds of everything on the board, or null when it is empty. */
  contentBounds() {
    let b = this.bounds;
    for (const s of this.pending) b = union(b, s.bounds);
    return b;
  }
}
