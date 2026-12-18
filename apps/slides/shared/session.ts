import type { Asset } from '@suite/contracts';
import { orderBetween, type EngineEvent, type Workspace } from '@suite/workspace';
import {
  addBox,
  addSlide,
  deleteBox,
  deleteSlide,
  duplicateSlide,
  editText,
  insertImage,
  moveBox,
  moveImage,
  moveSlide,
  readDoc,
  recordHolder,
  removeImage,
  setBackground,
  touchDeck,
} from './deck';
import {
  BODY_RECT,
  BOX_MAX,
  DECK_TITLE_MAX,
  FLUSH_MS,
  NOTES_MAX,
  TITLE_MAX,
  WARN_BYTES,
  boxText,
  composeSlides,
  deckDoc,
  parseDeck,
  parseSlide,
  slideOf,
  slidePrefix,
  type Background,
  type DeckMeta,
  type Rect,
  type Slide,
} from './schema';

// One open deck: its title, slide order and every slide document, kept
// current from data_changed. Writes run one at a time. Typing is flushed on a
// throttle and when the deck closes. Framework free: the web and iPhone hooks
// and the Node tests drive the same code.

export type DeckHost = Pick<Workspace, 'data' | 'onEvent' | 'snapshot' | 'report'>;
export type Field = 'title' | 'notes' | { box: string };
export type SessionOptions = { now?: () => number; flushMs?: number };

export class DeckSession {
  ready = false;
  version = 0;
  meta: DeckMeta | null = null;
  /** Visible slides in deck order. */
  slides: Slide[] = [];
  /** Slides listed in the order map whose documents have not arrived. */
  waiting = 0;
  /** Slide IDs whose documents are near the sync limit. */
  large = new Set<string>();

  private order: Record<string, string> = {};
  private keys: { id: string; key: string }[] = [];
  private all = new Map<string, Slide>();
  private listeners = new Set<() => void>();
  private off: (() => void) | null = null;
  private loads = new Map<string, Promise<void>>();
  private again = new Set<string>();
  private writes: Promise<unknown> = Promise.resolve();
  private dirty = new Set<string>();
  private flushTimer: ReturnType<typeof setTimeout> | undefined;
  private closed = false;
  private now: () => number;

  constructor(
    private host: DeckHost,
    readonly space: string,
    readonly deck: string,
    private opts: SessionOptions = {},
  ) {
    this.now = opts.now ?? Date.now;
  }

  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  };
  getVersion = () => this.version;
  private emit() {
    if (this.closed) return;
    this.version++;
    this.listeners.forEach((fn) => fn());
  }

  get doc() {
    return deckDoc(this.deck);
  }
  slide(id: string | null | undefined) {
    return (id && this.slides.find((s) => s.id === id)) || null;
  }
  /** Every slide this device holds, including deleted ones. */
  allSlides() {
    return [...this.all.values()];
  }

  async open() {
    this.off = this.host.onEvent(this.onEvent);
    const data = this.host.data;
    const docs = (await data.listDocs(this.space)).filter((d) => d === this.doc || d.startsWith(slidePrefix(this.deck)));
    await Promise.all(docs.map((d) => this.reload(d)));
    this.ready = true;
    this.compose();
  }

  /** Flushes pending typing and stops listening. Safe to call twice. */
  async close() {
    if (this.closed) return;
    await this.flush();
    this.closed = true;
    this.off?.();
    this.listeners.clear();
    await this.writes.catch(() => undefined);
  }

  private onEvent = (e: EngineEvent) => {
    if (this.closed || e.space_id !== this.space || typeof e.doc_id !== 'string') return;
    const doc = e.doc_id;
    if (doc !== this.doc && !doc.startsWith(slidePrefix(this.deck))) return;
    if (e.type === 'data_changed') void this.reload(doc);
    else if (e.type === 'data_doc_removed') {
      if (doc === this.doc) this.meta = null;
      else {
        const id = slideOf(doc, this.deck);
        if (id) this.all.delete(id);
      }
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
          if (doc === this.doc) {
            if (json) {
              const d = parseDeck(this.deck, json);
              this.meta = d.meta;
              this.order = d.order;
            }
          } else {
            const id = slideOf(doc, this.deck);
            if (!id) return;
            const s = json ? parseSlide(this.deck, id, json) : null;
            if (s) this.all.set(id, s);
            else this.all.delete(id);
            if (json) await this.measure(doc, id);
          }
        } while (this.again.has(doc));
        if (this.ready) this.compose();
      } finally {
        this.loads.delete(doc);
      }
    })();
    this.loads.set(doc, run);
    return run;
  }

  private async measure(doc: string, id: string) {
    const size = await this.host.data.docSize(this.space, doc).catch(() => 0);
    if (size > WARN_BYTES) this.large.add(id);
    else this.large.delete(id);
  }

  private compose() {
    const { slides, keys, waiting } = composeSlides(this.order, this.all.values());
    this.slides = slides;
    this.keys = keys;
    this.waiting = waiting;
    this.emit();
  }

  /** Current visible order with each slide's key (null when it has none yet). */
  private placed() {
    const key = new Map(this.keys.map((k) => [k.id, k.key]));
    return this.slides.map((s) => ({ id: s.id, key: key.get(s.id) ?? null }));
  }

  // Writes run one at a time so order keys are computed from the latest state.
  private write<T>(fn: () => Promise<T>, problem: string): Promise<T | null> {
    const run = this.writes.then(fn).catch(() => {
      if (!this.closed) this.host.report(problem);
      return null;
    });
    this.writes = run;
    return run;
  }

  // ---- Slides ---------------------------------------------------------------------

  /** Adds a slide after `after` (or at the end). Returns its ID. */
  addSlide(after?: string | null, opts: { title?: string; body?: string | boolean } = {}) {
    return this.write(async () => {
      const list = this.placed();
      const i = after ? list.findIndex((s) => s.id === after) + 1 : list.length;
      const key = this.keyAt(list, i);
      const id = await addSlide(this.host.data, this.space, this.deck, key.key, { ...opts, now: this.now() });
      if (key.renumber) await moveSlide(this.host.data, this.space, this.deck, list, id, i, this.now());
      await Promise.all([this.reload(this.doc), this.reload(this.slideDocName(id))]);
      return id;
    }, 'Could not add a slide.');
  }

  private keyAt(list: { id: string; key: string | null }[], i: number) {
    const before = list[i - 1],
      next = list[i];
    const a = before ? before.key : null,
      b = next ? next.key : null;
    if ((before && !a) || (next && !b) || (a !== null && b !== null && a >= b))
      return { key: orderBetween(null, null), renumber: true };
    return { key: orderBetween(a, b), renumber: false };
  }

  private slideDocName(id: string) {
    return `${slidePrefix(this.deck)}${id}`;
  }

  duplicate(id: string) {
    const s = this.slide(id);
    if (!s) return Promise.resolve(null);
    return this.write(async () => {
      await this.flush();
      const list = this.placed();
      const i = list.findIndex((x) => x.id === id) + 1;
      const key = this.keyAt(list, i);
      const copy = await duplicateSlide(this.host.data, this.space, this.slide(id) ?? s, key.key, this.now());
      if (key.renumber) await moveSlide(this.host.data, this.space, this.deck, list, copy, i, this.now());
      await Promise.all([this.reload(this.doc), this.reload(this.slideDocName(copy))]);
      return copy;
    }, 'Could not duplicate the slide.');
  }

  /** Moves a slide so it lands at `index` in the visible order. */
  moveSlide(id: string, index: number) {
    return this.write(async () => {
      await moveSlide(this.host.data, this.space, this.deck, this.placed(), id, index, this.now());
      await this.reload(this.doc);
    }, 'Could not move the slide.');
  }

  deleteSlide(id: string) {
    const s = this.slide(id);
    if (!s) return Promise.resolve(null);
    // Hide at once; the flag makes it durable.
    this.slides = this.slides.filter((x) => x.id !== id);
    this.emit();
    return this.write(async () => {
      this.dirty.delete(s.doc);
      await deleteSlide(this.host.data, this.space, s);
      await this.reload(s.doc);
    }, 'Could not delete the slide.');
  }

  /** Deleted slides this device holds, most recent first, for restoring. */
  deleted() {
    return [...this.all.values()].filter((s) => s.deleted).sort((a, b) => b.created - a.created);
  }
  restoreSlide(id: string) {
    const s = this.all.get(id);
    if (!s) return Promise.resolve(null);
    return this.write(async () => {
      await deleteSlide(this.host.data, this.space, s, false);
      await this.reload(s.doc);
    }, 'Could not restore the slide.');
  }

  setBackground(id: string, bg: Background) {
    const s = this.slide(id);
    if (!s) return Promise.resolve(null);
    return this.write(async () => {
      await setBackground(this.host.data, this.space, s, bg);
      await this.reload(s.doc);
    }, 'Could not change the background.');
  }

  // ---- Text -----------------------------------------------------------------------

  /**
   * Applies one typing edit from the text the person last saw and merges it
   * with other devices' edits. Flushes on a throttle. Resolves to the merged
   * text, or undefined on failure.
   */
  editText(id: string, field: Field, before: string, after: string) {
    const s = this.slide(id);
    if (!s) return Promise.resolve(undefined);
    const [name, max] =
      field === 'title' ? ['title', TITLE_MAX] : field === 'notes' ? ['notes', NOTES_MAX] : [boxText(field.box), BOX_MAX];
    return this.write(async () => {
      const merged = await editText(this.host.data, this.space, s.doc, name as string, before, after, max as number);
      this.later(s.doc);
      return merged;
    }, 'Could not save your typing.').then((v) => v ?? undefined);
  }

  renameDeck(before: string, after: string) {
    return this.write(async () => {
      const merged = await editText(this.host.data, this.space, this.doc, 'title', before, after, DECK_TITLE_MAX);
      this.later(this.doc);
      return merged;
    }, 'Could not rename the deck.').then((v) => v ?? undefined);
  }

  private later(doc: string) {
    this.dirty.add(doc);
    clearTimeout(this.flushTimer);
    this.flushTimer = setTimeout(() => void this.flush(), this.opts.flushMs ?? FLUSH_MS);
  }

  /** Flushes throttled typing now, for example when the app is hidden. */
  async flush() {
    clearTimeout(this.flushTimer);
    const docs = [...this.dirty];
    this.dirty.clear();
    if (!docs.length) return;
    for (const doc of docs) {
      await this.host.data.flush(this.space, doc).catch(() => this.host.report('Could not save your typing.'));
      if (!this.closed) await this.reload(doc);
    }
    await touchDeck(this.host.data, this.space, this.deck, this.now()).catch(() => undefined);
  }

  // ---- Boxes and images ---------------------------------------------------------------

  addBox(id: string, rect: Rect = { ...BODY_RECT, y: BODY_RECT.y + 40, h: 200 }, body = '') {
    const s = this.slide(id);
    if (!s) return Promise.resolve(null);
    return this.write(async () => {
      const box = await addBox(this.host.data, this.space, this.slide(id) ?? s, rect, body, this.now());
      await this.reload(s.doc);
      return box;
    }, `Could not add a text box.`);
  }
  moveBox(id: string, box: string, rect: Rect) {
    const s = this.slide(id);
    if (!s) return Promise.resolve(null);
    this.patch(id, { boxes: s.boxes.map((b) => (b.id === box ? { ...b, rect } : b)) });
    return this.write(async () => {
      await moveBox(this.host.data, this.space, s, box, rect);
      await this.reload(s.doc);
    }, 'Could not move the text box.');
  }
  deleteBox(id: string, box: string) {
    const s = this.slide(id);
    if (!s) return Promise.resolve(null);
    this.patch(id, { boxes: s.boxes.filter((b) => b.id !== box) });
    return this.write(async () => {
      await deleteBox(this.host.data, this.space, s, box, this.now());
      await this.reload(s.doc);
    }, 'Could not delete the text box.');
  }

  insertImage(id: string, asset: Asset, rect?: Rect) {
    const s = this.slide(id);
    if (!s) return Promise.resolve(null);
    return this.write(async () => {
      const img = await insertImage(this.host.data, this.space, this.slide(id) ?? s, asset, rect, this.now());
      await this.reload(s.doc);
      return img;
    }, 'Could not place the image.');
  }
  moveImage(id: string, image: string, rect: Rect) {
    const s = this.slide(id);
    if (!s) return Promise.resolve(null);
    this.patch(id, { images: s.images.map((i) => (i.id === image ? { ...i, rect } : i)) });
    return this.write(async () => {
      await moveImage(this.host.data, this.space, s, image, rect);
      await this.reload(s.doc);
    }, 'Could not move the image.');
  }
  removeImage(id: string, image: string) {
    const s = this.slide(id);
    if (!s) return Promise.resolve(null);
    this.patch(id, { images: s.images.filter((i) => i.id !== image) });
    return this.write(async () => {
      await removeImage(this.host.data, this.space, s, image, this.now());
      await this.reload(s.doc);
    }, 'Could not remove the image.');
  }

  /** Records this device as a holder of `hash` on the slides that show it. */
  recordHolder(hash: string) {
    const self = this.host.snapshot().address;
    return this.write(async () => {
      const docs = await recordHolder(this.host.data, this.space, this.slides, hash, self, this.now());
      await Promise.all(docs.map((d) => this.reload(d)));
    }, 'Could not record the downloaded image.');
  }

  /** Every image reference on visible slides, with its recorded holders. */
  imageRefs() {
    const out = new Map<string, { ref: Slide['images'][number]['ref']; holders: string[] }>();
    for (const s of this.slides)
      for (const img of s.images) {
        const e = out.get(img.ref.hash) ?? { ref: img.ref, holders: [] };
        for (const h of s.holders[img.ref.hash] ?? []) if (!e.holders.includes(h)) e.holders.push(h);
        out.set(img.ref.hash, e);
      }
    return [...out.values()];
  }

  /** Shows a local change at once; the next reload replaces it with stored state. */
  private patch(id: string, change: Partial<Slide>) {
    this.slides = this.slides.map((s) => (s.id === id ? { ...s, ...change } : s));
    this.emit();
  }
}
