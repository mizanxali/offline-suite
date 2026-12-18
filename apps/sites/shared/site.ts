import type { EngineEvent, Workspace } from '@suite/workspace';
import type { Asset } from '@suite/contracts';
import { AssetTracker, describe, type Availability, type Peers } from './assets';
import { assetRefs, parse } from './markup';
import {
  pageDoc,
  pagePrefix,
  releasePrefix,
  sitePrefixes,
  siteDoc,
  snapPrefix,
  compareReleases,
  validHash,
  type Manifest,
  type Page,
  type SiteInfo,
  type Snapshot,
} from './schema';
import {
  addContractAsset,
  addImageBytes,
  checkDraft,
  draftDiffers,
  draftRelease,
  listPages,
  listReleases,
  publish,
  readPage,
  readRelease,
  readSite,
  readSnapshot,
  recordHolder,
  type Check,
  type DraftRelease,
} from './store';
import { syncReaders } from './share';
import { arrange, type Placed } from './tree';
import { resolveView, type ReaderView } from './view';

// One open site: its draft pages, its published releases and the images
// both need. Shared by the web and iPhone screens and the tests. No React,
// DOM or React Native imports.
//
// Images of the release readers should see are fetched automatically from a
// nearby holder. Draft images are fetched the same way so previews work.
//
// A model over a reader space (a group space another person shared the site
// into) is read only: it shows published releases, never writes, and asks
// the space's members for images. In the personal space, this device's
// holder records are withdrawn when its cache no longer has the bytes.

export type SiteState = {
  ready: boolean;
  /** A site someone shared with this device: published versions only, no drafts, no writes. */
  readOnly: boolean;
  /** Null when the site record is not (or no longer) on this device. */
  site: SiteInfo | null;
  /** Live draft pages in reading order. */
  tree: Placed<Page>[];
  trashed: Page[];
  releases: Manifest[];
  /** Verified published page snapshots by hash. */
  snapshots: ReadonlyMap<string, Snapshot>;
  view: ReaderView;
  draft: DraftRelease | null;
  /** Publishing now would change what readers see. */
  dirty: boolean;
  check: Check;
  peers: Peers;
  /** Site documents the SDK reported as too large to reach other devices. */
  unsyncable: string[];
  version: number;
};

export type ModelOptions = { timeoutMs?: number; autoFetch?: boolean };

export class SiteModel {
  readonly tracker: AssetTracker;
  /** True in a reader space: nothing is written, drafts and publishing are off. */
  readonly readOnly: boolean;
  private info: SiteInfo | null = null;
  private pages = new Map<string, Page>();
  private releases = new Map<string, Manifest>();
  private snapshots = new Map<string, Snapshot>();
  private unsyncable = new Set<string>();
  private listeners = new Set<() => void>();
  private offs: (() => void)[] = [];
  private ready = false;
  private closed = false;
  private version = 0;
  private state: SiteState;
  private prefixes: string[];

  constructor(
    readonly w: Workspace,
    readonly space: string,
    readonly site: string,
    private options: ModelOptions = {},
  ) {
    this.prefixes = sitePrefixes(site);
    this.readOnly = space !== w.snapshot().space;
    this.tracker = new AssetTracker(w, space, {
      timeoutMs: options.timeoutMs,
      onSaved: (hash) => void this.claim(hash),
      onMissing: (hash) => void this.withdraw([hash]),
    });
    this.state = this.build();
  }

  getState = () => this.state;
  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  };
  private build(): SiteState {
    const all = [...this.pages.values()];
    const releases = [...this.releases.values()];
    const snapOk = (sha: string) => this.snapshots.has(sha);
    const view = resolveView(this.info?.current ?? null, releases, snapOk, this.tracker.isLocal);
    const draft = this.info && !this.readOnly ? draftRelease(this.info, all) : null;
    const s = this.w.snapshot();
    return {
      ready: this.ready,
      readOnly: this.readOnly,
      site: this.info,
      tree: arrange(all.filter((p) => !p.trashed)),
      trashed: all.filter((p) => p.trashed).sort((a, b) => a.title.localeCompare(b.title)),
      releases: releases.sort(compareReleases),
      snapshots: new Map(this.snapshots),
      view,
      draft,
      dirty: !!this.info && !!draft && draftDiffers(this.info, draft, view.target?.release ?? null),
      check: this.info && !this.readOnly
        ? checkDraft(this.info, all, [...s.devices, s.address])
        : { problems: [], warnings: [] },
      peers: this.tracker.peers(),
      unsyncable: [...this.unsyncable].sort(),
      version: ++this.version,
    };
  }
  private emit() {
    if (this.closed) return;
    this.state = this.build();
    this.listeners.forEach((fn) => fn());
  }

  // ---- lifecycle ------------------------------------------------------

  async start() {
    // React StrictMode starts, closes and starts again.
    this.closed = false;
    this.offs.forEach((off) => off());
    this.tracker.start();
    this.offs = [
      this.w.onEvent(this.onEvent),
      this.tracker.subscribe(() => {
        this.emit();
        void this.pump();
      }),
    ];
    try {
      const { data } = this.w;
      this.info = await readSite(data, this.space, this.site);
      for (const p of await listPages(data, this.space, this.site)) this.pages.set(p.doc, p);
      for (const r of await listReleases(data, this.space, this.site)) this.releases.set(r.id, r);
      await this.loadSnapshots();
    } catch {
      this.w.report('Could not read this site.');
    }
    if (this.closed) return;
    this.ready = true;
    this.emit();
    await this.withdraw();
    await this.pump();
  }

  close() {
    this.closed = true;
    this.offs.forEach((off) => off());
    this.offs = [];
    this.tracker.close();
  }

  private ours(doc: string) {
    return this.prefixes.some((p) => doc === p || doc.startsWith(p));
  }

  private onEvent = (e: EngineEvent) => {
    if (
      this.closed ||
      e.space_id !== this.space ||
      typeof e.doc_id !== 'string' ||
      !this.ours(e.doc_id)
    )
      return;
    if (e.type === 'data_changed' || e.type === 'data_doc_removed') void this.refresh(e.doc_id);
    else if (e.type === 'data_doc_unsyncable') {
      this.unsyncable.add(e.doc_id);
      this.emit();
    }
  };

  /** Rereads one site document after a change on any device. */
  async refresh(doc: string) {
    const { data } = this.w;
    try {
      if (doc === siteDoc(this.site)) this.info = await readSite(data, this.space, this.site);
      else if (doc.startsWith(pagePrefix(this.site))) {
        const p = await readPage(data, this.space, this.site, doc);
        if (p) this.pages.set(doc, p);
        else this.pages.delete(doc);
      } else if (doc.startsWith(releasePrefix(this.site))) {
        const r = await readRelease(data, this.space, this.site, doc);
        if (r) this.releases.set(r.id, r);
        await this.loadSnapshots();
      } else if (doc.startsWith(snapPrefix(this.site))) {
        const sha = doc.slice(snapPrefix(this.site).length);
        if (validHash(sha) && !this.snapshots.has(sha)) {
          const s = await readSnapshot(data, this.space, this.site, sha);
          if (s) this.snapshots.set(sha, s);
        }
      }
    } catch {
      // A removed name refuses reads.
      if (doc.startsWith(pagePrefix(this.site))) this.pages.delete(doc);
    }
    this.emit();
    await this.pump();
  }

  /** Reads every published snapshot the known releases name. They are immutable, so once is enough. */
  private async loadSnapshots() {
    const want = new Set<string>();
    for (const r of this.releases.values()) for (const p of r.pages) want.add(p.snap);
    for (const sha of want) {
      if (this.snapshots.has(sha)) continue;
      const s = await readSnapshot(this.w.data, this.space, this.site, sha).catch(() => null);
      if (s) this.snapshots.set(sha, s);
    }
  }

  // ---- images ---------------------------------------------------------

  /** Every linked device known to hold `hash`: site records plus release manifests. */
  holdersOf(hash: string) {
    const all = new Set(this.info?.holders[hash] ?? []);
    for (const r of this.releases.values())
      for (const a of r.assets) if (a.hash === hash) a.holders.forEach((h) => all.add(h));
    return [...all].sort();
  }
  private sizeOf(hash: string) {
    const ref = this.info?.assets[hash];
    if (ref) return ref.size;
    for (const r of this.releases.values())
      for (const a of r.assets) if (a.hash === hash) return a.size;
    return 1;
  }
  availability(hash: string): Availability {
    return this.tracker.status(hash, this.holdersOf(hash));
  }
  describe(hash: string, name?: (address: string) => string) {
    return describe(this.availability(hash), name, this.readOnly);
  }
  retry(hash: string) {
    return this.tracker.retry(hash, this.sizeOf(hash), this.holdersOf(hash));
  }
  read(hash: string) {
    return this.tracker.read(hash);
  }

  /** Records this device as a holder once it has bytes the site uses. */
  private async claim(hash: string) {
    if (this.readOnly) return;
    const self = this.w.snapshot().address;
    const used =
      !!this.info?.assets[hash] ||
      [...this.releases.values()].some((r) => r.assets.some((a) => a.hash === hash));
    if (!used || this.info?.holders[hash]?.includes(self)) return;
    try {
      await recordHolder(this.w.data, this.space, this.site, hash, self);
      this.info = await readSite(this.w.data, this.space, this.site);
      this.emit();
    } catch {
      /* The record is an optimisation; the bytes are already stored. */
    }
  }

  private checked = new Set<string>();
  /**
   * Withdraws this device's holder records for images whose bytes are no
   * longer in its cache (cleared or evicted), checked with `files.has`
   * without reading them. Each hash is checked once per open unless `hashes`
   * names it. Peers then stop asking this device first.
   */
  async withdraw(hashes?: string[]) {
    if (this.readOnly || !this.info) return [];
    const self = this.w.snapshot().address;
    const mine = Object.entries(this.info.holders)
      .filter(([h, list]) => list.includes(self) && (hashes ? hashes.includes(h) : !this.checked.has(h)))
      .map(([h]) => h);
    const gone: string[] = [];
    for (const hash of mine) {
      this.checked.add(hash);
      if (this.closed) break;
      const here = await this.w.files.has(hash).catch(() => true);
      if (here) continue;
      try {
        await recordHolder(this.w.data, this.space, this.site, hash, self, false);
        gone.push(hash);
      } catch {
        /* Try again next time the site opens. */
      }
    }
    if (gone.length) {
      this.info = await readSite(this.w.data, this.space, this.site).catch(() => this.info);
      this.emit();
    }
    return gone;
  }

  private pumping = false;
  private again = false;
  /** Automatic fetches: the target release's images, then images the draft shows. */
  async pump() {
    if (this.closed || this.options.autoFetch === false) return;
    if (this.pumping) {
      this.again = true;
      return;
    }
    this.pumping = true;
    try {
      do {
        this.again = false;
        const wanted = new Set<string>();
        const target = this.state.view.target?.release;
        if (target) target.assets.forEach((a) => wanted.add(a.hash));
        for (const p of this.pages.values())
          if (!p.trashed)
            for (const h of assetRefs(parse(p.body))) if (this.info?.assets[h]) wanted.add(h);
        for (const hash of wanted) {
          if (this.closed) return;
          await this.tracker.ensure(hash, this.sizeOf(hash), this.holdersOf(hash), true);
        }
      } while (this.again && !this.closed);
    } finally {
      this.pumping = false;
    }
  }

  /** Fetches every missing image of the release readers should see, including from holders that are away. */
  async fetchMissing() {
    const target = this.state.view.target?.release;
    if (!target) return;
    for (const a of target.assets)
      if (!this.tracker.isLocal(a.hash))
        await this.tracker.ensure(a.hash, a.size, this.holdersOf(a.hash), false);
  }

  // ---- actions --------------------------------------------------------

  private writable() {
    if (this.readOnly) throw Error('This site was shared with you. Only its publisher can change it.');
  }
  async addImage(image: { bytes: Uint8Array; name: string; mime: string }) {
    this.writable();
    const ref = await addImageBytes(this.w, this.space, this.site, image);
    this.tracker.stored(ref.hash);
    await this.refresh(siteDoc(this.site));
    return ref;
  }
  /** Adds an image chosen in Drive or Photos (`asset.selected`). */
  async addAsset(asset: Asset) {
    this.writable();
    const ref = await addContractAsset(this.w.data, this.space, this.site, asset);
    await this.refresh(siteDoc(this.site));
    await this.tracker.ensure(ref.hash, ref.size, this.holdersOf(ref.hash), false);
    return ref;
  }
  /**
   * Publishes the draft, then moves the pointer in every reader space this
   * site is shared into that this device is in (`syncReaders`). A failed
   * re-share does not undo the publish; it is reported and retried the next
   * time Sites opens or a publish arrives.
   */
  async publish() {
    this.writable();
    const m = await publish(this.w, this.space, this.site);
    this.releases.set(m.id, m);
    await this.loadSnapshots();
    await this.refresh(siteDoc(this.site));
    if (this.info?.readers.length) {
      const { failed } = await syncReaders(this.w, this.space, this.site).catch((e) => ({
        failed: [{ error: (e as Error).message }],
      }));
      if (failed.length) this.w.report('Published, but could not update everyone you shared it with.');
    }
    return m;
  }
  /** Rereads a page this screen just changed, without waiting for the change event. */
  async touch(page: string) {
    await this.refresh(pageDoc(this.site, page));
  }
  page(id: string) {
    return [...this.pages.values()].find((p) => p.id === id) ?? null;
  }
}
