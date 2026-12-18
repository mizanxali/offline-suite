import type { Workspace, EngineEvent } from '@suite/workspace';
import type { Asset } from '@suite/contracts';
import {
  IDLE,
  availability,
  candidates,
  pickHolder,
  step,
  type Availability,
  type Peers,
  type Transfer,
  type TransferEvent,
} from './availability';
import { describeRelease, releaseBytes, type Release } from '../../drive/shared/retention';
import {
  addPhoto,
  assetOf,
  deleteForever as removePhoto,
  listAlbums,
  listPhotos,
  readAlbum,
  readPhoto,
  recordHolder,
  selectedEvent,
  setKept,
  setThumbnail,
  withFallback,
  type Image,
  type MakeThumbnail,
} from './photos';
import {
  ALBUM_PREFIX,
  GROUP_BLOB_MAX,
  PHOTO_PREFIX,
  sortAlbums,
  sortPhotos,
  type Album,
  type Photo,
} from './schema';

// The Photos controller shared by the web and iPhone screens and the tests.
// It has no React, DOM or React Native imports.
//
// Sync order: photo records (metadata plus attachment references) replicate
// as documents. Thumbnails are fetched automatically from a nearby holder,
// a few at a time. Originals are fetched only when asked (open, download,
// "Keep on this device"). Every fetched or imported hash is recorded in the
// photo's `holders` map so any linked device can serve it later.

export type Kind = 'thumb' | 'original';
export type LibraryOptions = {
  /** Platform thumbnail maker. Also lets this device add thumbnails other devices could not make. */
  makeThumbnail?: MakeThumbnail;
  /** Fetch thumbnails without being asked. Default true. */
  autoThumbnails?: boolean;
  /** Give up on a fetch after this long. Default 60 s, three times that above 1 MiB. */
  timeoutMs?: number;
  /** Most automatic fetches at once. Default 3. */
  concurrency?: number;
};
export type LibraryState = {
  ready: boolean;
  photos: Photo[];
  albums: Album[];
  /** Hashes whose bytes this device's cache has (`files.has`, or stored or received since). */
  local: ReadonlySet<string>;
  /** Photo ID -> what turning "Keep on this device" off did, when there is something to say. */
  notes: ReadonlyMap<string, string>;
  transfers: ReadonlyMap<string, Transfer>;
  peers: Peers;
  version: number;
};

export class PhotoLibrary {
  private photos = new Map<string, Photo>();
  private albums = new Map<string, Album>();
  private local = new Set<string>();
  /** Hashes already looked up in the local cache. */
  private probed = new Set<string>();
  private notes = new Map<string, string>();
  private transfers = new Map<string, Transfer>();
  private timers = new Map<string, ReturnType<typeof setTimeout>>();
  private sizes = new Map<string, number>();
  private backfilled = new Set<string>();
  private listeners = new Set<() => void>();
  private offs: (() => void)[] = [];
  private nearby = new Set<string>();
  /** Increments when a device comes into range, so failed thumbnails retry once per arrival. */
  private epoch = 0;
  private ready = false;
  private closed = false;
  private pumping = false;
  private again = false;
  private version = 0;
  private state: LibraryState;
  private options: Required<Omit<LibraryOptions, 'makeThumbnail'>> & LibraryOptions;

  constructor(
    readonly w: Workspace,
    readonly space: string,
    options: LibraryOptions = {},
  ) {
    this.options = { autoThumbnails: true, timeoutMs: 60_000, concurrency: 3, ...options };
    this.state = this.build();
  }

  // ---- state ----------------------------------------------------------

  getState = () => this.state;
  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  };
  peers(): Peers {
    const s = this.w.snapshot();
    return { self: s.address, devices: s.devices, nearby: s.nearby };
  }
  private build(): LibraryState {
    return {
      ready: this.ready,
      photos: sortPhotos([...this.photos.values()]),
      albums: sortAlbums([...this.albums.values()]),
      local: new Set(this.local),
      notes: new Map(this.notes),
      transfers: new Map(this.transfers),
      peers: this.peers(),
      version: ++this.version,
    };
  }
  private emit() {
    if (this.closed) return;
    this.state = this.build();
    this.listeners.forEach((fn) => fn());
  }
  photo(id: string) {
    return [...this.photos.values()].find((p) => p.id === id) ?? null;
  }

  /** Where the thumbnail or original of `photo` is right now. */
  availability(photo: Photo, kind: Kind): Availability {
    const ref = kind === 'thumb' ? photo.thumb : photo.original;
    if (!ref) return { status: 'none' };
    return availability({
      hash: ref.hash,
      local: this.local.has(ref.hash),
      transfer: this.transfers.get(ref.hash) ?? IDLE,
      holders: photo.holders[ref.hash] ?? [],
      peers: this.peers(),
    });
  }

  // ---- lifecycle ------------------------------------------------------

  async start() {
    // React StrictMode starts, closes and starts again.
    this.closed = false;
    this.offs.forEach((off) => off());
    this.offs = [];
    this.nearby = new Set(this.w.snapshot().nearby);
    this.offs.push(this.w.onEvent(this.onEvent), this.w.subscribe(this.onSnapshot));
    try {
      const [photos, albums] = await Promise.all([
        listPhotos(this.w.data, this.space),
        listAlbums(this.w.data, this.space),
      ]);
      for (const p of photos) this.adopt(p);
      for (const a of albums) this.albums.set(a.doc, a);
      // Ask the cache before the first state, so nothing shows as local on a holder record alone.
      await this.probeNew();
    } catch {
      this.w.report('Could not read your photos.');
    }
    if (this.closed) return;
    this.ready = true;
    this.emit();
    await this.pump();
  }

  async close() {
    this.closed = true;
    this.offs.forEach((off) => off());
    this.offs = [];
    this.timers.forEach((t) => clearTimeout(t));
    this.timers.clear();
    // Requests in flight are forgotten so a restart asks again.
    for (const [hash, t] of this.transfers) if (t.phase === 'requesting') this.transfers.delete(hash);
  }

  /** Records a photo. Its hashes are looked up in the cache by `probeNew`, never taken from holder records. */
  private adopt(p: Photo) {
    this.photos.set(p.doc, p);
    for (const ref of [p.original, p.thumb]) if (ref) this.sizes.set(ref.hash, ref.size);
  }

  /** Asks the cache once for every hash of every photo not asked about yet. */
  private async probeNew() {
    const hashes = new Set<string>();
    for (const p of this.photos.values())
      for (const ref of [p.original, p.thumb])
        if (ref && !this.local.has(ref.hash) && !this.probed.has(ref.hash)) hashes.add(ref.hash);
    await Promise.all([...hashes].map((h) => this.probe(h)));
  }

  private async refresh(doc: string) {
    try {
      if (doc.startsWith(PHOTO_PREFIX)) {
        const p = await readPhoto(this.w.data, this.space, doc);
        if (p) {
          this.adopt(p);
          await this.probeNew();
        } else this.photos.delete(doc);
      } else {
        const a = await readAlbum(this.w.data, this.space, doc);
        if (a) this.albums.set(doc, a);
        else this.albums.delete(doc);
      }
    } catch {
      // A removed name refuses reads.
      this.photos.delete(doc);
      this.albums.delete(doc);
    }
    this.emit();
  }

  private onSnapshot = () => {
    const now = new Set(this.w.snapshot().nearby);
    const arrived = [...now].some((a) => !this.nearby.has(a));
    this.nearby = now;
    if (arrived) this.epoch++;
    this.emit();
    if (arrived) void this.pump();
  };

  private onEvent = (e: EngineEvent) => {
    if (this.closed) return;
    const doc = e.doc_id;
    if (e.space_id === this.space && typeof doc === 'string') {
      if (!doc.startsWith(PHOTO_PREFIX) && !doc.startsWith(ALBUM_PREFIX)) return;
      if (e.type === 'data_changed') void this.refresh(doc).then(() => this.pump());
      else if (e.type === 'data_doc_removed') {
        const was = this.photos.get(doc);
        this.photos.delete(doc);
        this.albums.delete(doc);
        this.emit();
        // Deleted forever on another device: free this device's copy too.
        if (was && e.by === 'peer') void this.release(refsOf(was)).catch(() => undefined);
      }
      return;
    }
    const hash = e.hash;
    if (typeof hash !== 'string') return;
    if (e.type === 'asset_saved' && e.space_id === this.space) void this.saved(hash);
    else if (e.type === 'data_attachment_unavailable' && typeof e.peer_id === 'string')
      this.unavailable(hash, e.peer_id, typeof e.reason === 'string' ? e.reason : 'unavailable');
  };

  // ---- transfers ------------------------------------------------------

  private move(hash: string, event: TransferEvent) {
    const next = step(this.transfers.get(hash) ?? IDLE, event);
    this.transfers.set(hash, next);
    if (next.phase !== 'requesting') {
      clearTimeout(this.timers.get(hash));
      this.timers.delete(hash);
    }
    return next;
  }

  private holdersOf(hash: string) {
    const all = new Set<string>();
    for (const p of this.photos.values()) for (const h of p.holders[hash] ?? []) all.add(h);
    return [...all].sort();
  }

  /** Bytes arrived (from any app) for `hash`. */
  private async saved(hash: string) {
    this.local.add(hash);
    this.probed.add(hash);
    this.move(hash, { type: 'saved' });
    this.emit();
    await this.claim(hash);
    void this.pump();
  }

  /** Writes this device into the holder records of every photo that references `hash`. */
  private async claim(hash: string) {
    const self = this.w.snapshot().address;
    for (const p of [...this.photos.values()]) {
      const refs = [p.original?.hash, p.thumb?.hash];
      if (!refs.includes(hash) || p.holders[hash]?.includes(self)) continue;
      try {
        await recordHolder(this.w.data, this.space, p.doc, hash, self);
        await this.refresh(p.doc);
      } catch {
        /* The record is an optimisation; the bytes are already stored. */
      }
    }
  }

  private unavailable(hash: string, peer: string, reason: string) {
    const t = this.transfers.get(hash);
    if (!t || t.phase !== 'requesting' || t.from !== peer) return;
    const next = pickHolder(this.holdersOf(hash), this.peers(), t.tried);
    const after = this.move(hash, {
      type: 'unavailable',
      from: peer,
      reason,
      at: Date.now(),
      next,
      epoch: this.epoch,
    });
    if (after.phase === 'requesting') this.send(hash, after.from);
    this.emit();
  }

  private send(hash: string, holder: string) {
    const size = this.sizes.get(hash) ?? 1;
    clearTimeout(this.timers.get(hash));
    const ms = this.options.timeoutMs * (size > GROUP_BLOB_MAX ? 3 : 1);
    const timer = setTimeout(() => {
      this.timers.delete(hash);
      this.move(hash, { type: 'timeout', at: Date.now(), epoch: this.epoch });
      this.emit();
    }, ms);
    (timer as { unref?: () => void }).unref?.();
    this.timers.set(hash, timer);
    this.w.files.request(holder, hash, size).catch(() => this.unavailable(hash, holder, 'rejected'));
  }

  /**
   * Asks the file cache once whether it has `hash` (`files.has`, which reads
   * nothing). Drive may already have fetched it. A holder record of this
   * device that the cache cannot back is withdrawn.
   */
  private async probe(hash: string) {
    if (this.local.has(hash)) return true;
    if (this.probed.has(hash)) return false;
    this.probed.add(hash);
    const here = await this.w.files.has(hash).catch(() => false);
    if (this.local.has(hash)) return true;
    if (!here) {
      await this.disown(hash);
      return false;
    }
    this.local.add(hash);
    this.move(hash, { type: 'saved' });
    void this.claim(hash);
    return true;
  }

  /** Withdraws this device's holder records for bytes its cache does not have. */
  private async disown(hash: string) {
    const self = this.w.snapshot().address;
    for (const p of [...this.photos.values()]) {
      if (this.local.has(hash)) return;
      if (!p.holders[hash]?.includes(self)) continue;
      try {
        await recordHolder(this.w.data, this.space, p.doc, hash, self, false);
        await this.refresh(p.doc);
      } catch {
        /* Corrected again on the next start. */
      }
    }
  }

  /**
   * Frees bytes no app wants here any more (Drive's `retention.ts`: kept
   * while Drive, Slides, Mail or Sites use them, or while no other device
   * holds a referenced copy) and forgets them locally.
   */
  private async release(hashes: string[]): Promise<Release[]> {
    const out = await releaseBytes(this.w, this.space, hashes);
    for (const r of out) {
      if (!r.evict) continue;
      this.local.delete(r.hash);
      this.probed.add(r.hash);
      clearTimeout(this.timers.get(r.hash));
      this.timers.delete(r.hash);
      this.transfers.delete(r.hash);
    }
    this.emit();
    return out;
  }

  /**
   * Starts a fetch of `hash` unless this device has it. `nearbyOnly` is for
   * automatic fetches: it waits for a holder in range instead of queueing.
   */
  private async fetch(hash: string, holders: string[], nearbyOnly: boolean) {
    if (await this.probe(hash)) {
      this.emit();
      return;
    }
    const t = this.transfers.get(hash) ?? IDLE;
    if (t.phase === 'requesting' || t.phase === 'done') return;
    const peers = this.peers();
    const holder = pickHolder(holders, peers, [], nearbyOnly);
    if (!holder) {
      if (!nearbyOnly) {
        // Nothing to ask: show why, with retry.
        this.transfers.set(hash, {
          phase: 'failed',
          reason: candidates(holders, peers).length ? 'holder_away' : 'no_holder',
          at: Date.now(),
          tried: [],
          epoch: this.epoch,
        });
        this.emit();
      }
      return;
    }
    this.move(hash, { type: 'request', from: holder, at: Date.now() });
    this.emit();
    this.send(hash, holder);
  }

  private inflight() {
    let n = 0;
    for (const t of this.transfers.values()) if (t.phase === 'requesting') n++;
    return n;
  }

  /**
   * Automatic work: fetch missing thumbnails and kept originals from nearby
   * holders, and add thumbnails this device can make for photos without one.
   */
  async pump() {
    if (this.closed) return;
    if (this.pumping) {
      this.again = true;
      return;
    }
    this.pumping = true;
    try {
      do {
        this.again = false;
        const self = this.w.snapshot().address;
        const wanted: { hash: string; holders: string[] }[] = [];
        for (const p of sortPhotos([...this.photos.values()])) {
          if (p.trashed) continue;
          if (this.options.autoThumbnails && p.thumb) wanted.push({ hash: p.thumb.hash, holders: p.holders[p.thumb.hash] ?? [] });
          if (p.original && p.kept.includes(self))
            wanted.push({ hash: p.original.hash, holders: p.holders[p.original.hash] ?? [] });
        }
        for (const { hash, holders } of wanted) {
          if (this.closed) return;
          if (this.local.has(hash)) continue;
          const t = this.transfers.get(hash) ?? IDLE;
          if (t.phase === 'requesting' || t.phase === 'done') continue;
          // A failed fetch retries on its own only after a device comes into range.
          if (t.phase === 'failed' && t.epoch >= this.epoch) continue;
          if (this.inflight() >= this.options.concurrency) break;
          await this.fetch(hash, holders, true);
        }
        await this.backfill();
      } while (this.again && !this.closed);
    } finally {
      this.pumping = false;
    }
  }

  private async backfill() {
    const make = this.options.makeThumbnail;
    if (!make) return;
    for (const p of [...this.photos.values()]) {
      if (this.closed) return;
      if (p.thumb || !p.original || p.trashed || this.backfilled.has(p.doc)) continue;
      if (!this.local.has(p.original.hash)) continue;
      this.backfilled.add(p.doc);
      try {
        const bytes = await this.w.files.read(p.original.hash);
        if (!bytes) continue;
        const thumb = await withFallback(make)(bytes, p.original.mime);
        if (!thumb) continue;
        const ref = await setThumbnail(this.w, this.space, p.doc, thumb);
        this.local.add(ref.hash);
        await this.refresh(p.doc);
      } catch {
        /* No preview for this one; the original still opens. */
      }
    }
  }

  // ---- actions --------------------------------------------------------

  /** Fetches a photo's original on demand. Watch `availability(photo, 'original')`. */
  async requestOriginal(id: string) {
    const p = this.photo(id);
    if (!p?.original) return;
    const { hash } = p.original;
    if (this.local.has(hash) && (await this.read(hash))) return;
    await this.fetch(hash, p.holders[hash] ?? [], false);
  }

  /** Clears a failure and asks again. */
  async retry(id: string, kind: Kind) {
    const p = this.photo(id);
    const ref = kind === 'thumb' ? p?.thumb : p?.original;
    if (!p || !ref) return;
    this.move(ref.hash, { type: 'reset' });
    this.probed.delete(ref.hash);
    await this.fetch(ref.hash, p.holders[ref.hash] ?? [], false);
  }

  /**
   * "Keep on this device". On: record it and fetch the original now if
   * possible. Off: free the original here when another device holds it and
   * no other app wants it here. Thumbnails always stay. The outcome is in
   * `notes`.
   */
  async keep(id: string, on: boolean) {
    const p = this.photo(id);
    if (!p) return [];
    await setKept(this.w.data, this.space, p.doc, this.w.snapshot().address, on);
    await this.refresh(p.doc);
    if (on || !p.original) {
      this.notes.delete(id);
      this.emit();
      if (on) await this.requestOriginal(id);
      return [];
    }
    const out = await this.release([p.original.hash]);
    const note =
      p.thumb?.hash === p.original.hash
        ? 'Still on this device: this small photo is also its own preview.'
        : describeRelease(out[0], () => 'Another device');
    if (note) this.notes.set(id, note);
    else this.notes.delete(id);
    this.emit();
    return out;
  }

  /** What turning "Keep on this device" off did for this photo, if anything. */
  keepNote(id: string) {
    return this.notes.get(id) ?? null;
  }

  /**
   * Delete forever: removes the record from every device, then frees the
   * original and thumbnail here unless another app still uses them.
   */
  async deleteForever(id: string) {
    const p = this.photo(id);
    if (!p) return [];
    await removePhoto(this.w.data, this.space, p.doc);
    this.photos.delete(p.doc);
    this.notes.delete(id);
    this.emit();
    return this.release(refsOf(p));
  }

  /**
   * Local bytes for `hash`, or null. A stale belief that this device holds
   * them is corrected, including its holder record.
   */
  async read(hash: string) {
    const bytes = await this.w.files.read(hash).catch(() => null);
    if (bytes) {
      if (!this.local.has(hash)) {
        this.local.add(hash);
        this.move(hash, { type: 'saved' });
        this.emit();
      }
      return bytes;
    }
    if (this.local.delete(hash)) {
      this.transfers.delete(hash);
      const self = this.w.snapshot().address;
      for (const p of [...this.photos.values()])
        if (p.holders[hash]?.includes(self))
          await recordHolder(this.w.data, this.space, p.doc, hash, self, false).catch(() => {});
      this.emit();
    }
    return null;
  }

  /** Imports or captures one photo. Returns its document name. */
  async add(image: Image) {
    const doc = await addPhoto(this.w, this.space, image, this.options.makeThumbnail ?? undefined);
    await this.refresh(doc);
    const p = this.photos.get(doc);
    for (const ref of [p?.original, p?.thumb]) if (ref) this.local.add(ref.hash);
    this.emit();
    return doc;
  }

  /** The asset contract for a photo's original, published for other apps. */
  select(id: string): Asset | null {
    const p = this.photo(id);
    if (!p?.original) return null;
    const asset = assetOf(p, this.peers(), this.local.has(p.original.hash));
    if (asset) this.w.publish(selectedEvent(asset));
    return asset;
  }
}

const refsOf = (p: Photo) =>
  [p.original?.hash, p.thumb?.hash].filter((h): h is string => typeof h === 'string');
