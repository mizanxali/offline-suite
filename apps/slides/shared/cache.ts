import type { EngineEvent, Workspace } from '@suite/workspace';
import { releaseBytes, type Release } from '../../drive/shared/retention';
import { listAllSlides } from './deck';
import { SLIDE_PREFIX, parseSlide, slideIds, type Slide } from './schema';

// Frees image bytes no slide uses any more. Framework free.
//
// Slides has no "Keep on this device": every image on a slide is wanted on
// every device. So when the last reference to a hash goes away (an image
// removed from its slide, or a slide or deck document removed for good), the
// bytes may leave this device's cache. Deleted slides stay restorable and keep
// their images, and so do trashed decks. The decision is Drive's shared rule
// (`retention.ts`): the bytes stay while Drive, Photos, Mail or Sites still
// want them, or while another slide (in any deck) still shows them.
//
// The index remembers which hashes each slide document showed, so a removal
// knows what it took away. Removals that happen while Slides is closed are
// found at the next start through this device's leftover holder records on
// slides whose image was removed. A slide document removed while Slides was
// closed is not found.

export type CacheHost = Pick<Workspace, 'data' | 'files' | 'snapshot' | 'onEvent'>;

export class SlideImageCache {
  /** Slide document -> hashes of the images it shows. */
  private shown = new Map<string, Set<string>>();
  private off: (() => void) | null = null;
  private closed = false;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private host: CacheHost,
    readonly space: string,
    private opts: { onEvicted?: (hashes: string[]) => void } = {},
  ) {}

  /** Indexes every slide, then frees images left behind while Slides was closed. */
  async start() {
    this.closed = false;
    this.off?.();
    this.off = this.host.onEvent(this.onEvent);
    const slides = await listAllSlides(this.host.data, this.space).catch(() => [] as Slide[]);
    const me = this.host.snapshot().address;
    const leftover = new Set<string>();
    for (const s of slides) {
      this.shown.set(s.doc, new Set(s.images.map((i) => i.ref.hash)));
      for (const [hash, holders] of Object.entries(s.holders))
        if (holders.includes(me) && !s.images.some((i) => i.ref.hash === hash)) leftover.add(hash);
    }
    if (leftover.size) await this.release([...leftover]);
  }

  close() {
    this.closed = true;
    this.off?.();
    this.off = null;
  }

  /** Waits for the releases started so far. */
  idle() {
    return this.queue;
  }

  private onEvent = (e: EngineEvent) => {
    if (this.closed || e.space_id !== this.space || typeof e.doc_id !== 'string') return;
    const doc = e.doc_id;
    if (!doc.startsWith(SLIDE_PREFIX)) return;
    if (e.type === 'data_changed') void this.track(this.rescan(doc));
    else if (e.type === 'data_doc_removed') {
      const gone = this.shown.get(doc);
      this.shown.delete(doc);
      if (gone?.size) void this.track(this.release([...gone]));
    }
  };

  private track<T>(p: Promise<T>) {
    const next = this.queue.then(() => p).catch(() => undefined);
    this.queue = next;
    return next;
  }

  /** Re-reads one slide. Hashes it no longer shows are candidates for release. */
  private async rescan(doc: string) {
    const ids = slideIds(doc);
    if (!ids) return;
    const json = await this.host.data.docJson(this.space, doc).catch(() => null);
    if (!json) return;
    const slide = parseSlide(ids.deck, ids.slide, json);
    if (!slide) return;
    const now = new Set(slide.images.map((i) => i.ref.hash));
    const before = this.shown.get(doc) ?? new Set<string>();
    this.shown.set(doc, now);
    const dropped = [...before].filter((h) => !now.has(h));
    if (dropped.length) await this.release(dropped);
  }

  /** Applies the shared rule to `hashes`. Returns what was decided. */
  async release(hashes: string[]): Promise<Release[]> {
    if (this.closed) return [];
    const out = await releaseBytes(this.host, this.space, hashes);
    const evicted = out.filter((r) => r.evict).map((r) => r.hash);
    if (evicted.length) this.opts.onEvicted?.(evicted);
    return out;
  }
}
