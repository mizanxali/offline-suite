import type { Asset } from '@suite/contracts';
import type { EngineEvent, Workspace } from '@suite/workspace';
import { encodePng, matches, sniffImage } from './bytes';
import type { ImageRef } from './schema';

// Image bytes for slides. A slide stores only a reference (hash, size, name,
// MIME type) and a list of devices that hold the bytes. This tracker finds
// out whether the bytes are in this device's cache, shows them as missing
// when they are not, fetches them from a linked holder, and verifies length
// and SHA-256 before anything is drawn. Framework free.

export type AssetHost = Pick<Workspace, 'files' | 'onEvent' | 'snapshot'>;

export type AssetStatus =
  | { status: 'checking' }
  | { status: 'local'; mime: string }
  /** Not on this device. A linked holder is nearby; nothing requested yet. */
  | { status: 'peer'; holder: string }
  | { status: 'transferring'; from: string; waiting: boolean }
  | { status: 'missing'; reason: string; holders: string[] };

type Entry = {
  ref: ImageRef;
  holders: string[];
  /** null while the cache is being checked. */
  local: boolean | null;
  mime: string;
  transfer: { from: string; at: number; tried: string[] } | null;
  failed: { reason: string; tried: string[] } | null;
};

export type TrackerOptions = {
  now?: () => number;
  /** Fetch automatically from a nearby holder. Default true. */
  auto?: boolean;
  /** Request timeout up to 1 MiB; larger files get three times as long. */
  timeoutMs?: number;
  /** Called after verified bytes arrive, to record this device as a holder. */
  onSaved?: (hash: string) => void;
  /** Interval for timeouts. 0 disables the timer (tests call tick). */
  tickMs?: number;
};

const GROUP_LIMIT = 1024 * 1024;

export class AssetTracker {
  version = 0;
  private entries = new Map<string, Entry>();
  private listeners = new Set<() => void>();
  private off: (() => void) | null = null;
  private timer: ReturnType<typeof setInterval> | undefined;
  private closed = false;
  private now: () => number;

  constructor(
    private host: AssetHost,
    readonly space: string,
    private opts: TrackerOptions = {},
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

  /** Starts listening. Safe to call again after close (React StrictMode remounts). */
  start() {
    this.closed = false;
    this.off?.();
    clearInterval(this.timer);
    this.off = this.host.onEvent(this.onEvent);
    const tick = this.opts.tickMs ?? 1000;
    if (tick > 0) this.timer = setInterval(() => this.tick(), tick);
  }
  close() {
    this.closed = true;
    this.off?.();
    clearInterval(this.timer);
  }

  /**
   * The images currently shown, with the holders each slide records. New
   * hashes are checked against the cache; missing ones are fetched from a
   * nearby holder when `auto` is on.
   */
  watch(refs: { ref: ImageRef; holders: string[] }[]) {
    let changed = false;
    for (const { ref, holders } of refs) {
      const e = this.entries.get(ref.hash);
      if (!e) {
        this.entries.set(ref.hash, {
          ref,
          holders: [...new Set(holders)],
          local: null,
          mime: ref.mime,
          transfer: null,
          failed: null,
        });
        void this.check(ref.hash);
        changed = true;
      } else {
        const more = holders.filter((h) => !e.holders.includes(h));
        if (more.length) {
          e.holders = [...e.holders, ...more];
          changed = true;
          if (e.local === false && !e.transfer) this.auto(ref.hash);
        }
      }
    }
    if (changed) this.emit();
  }

  private peers() {
    const s = this.host.snapshot();
    return { self: s.address, devices: s.devices, nearby: s.nearby };
  }
  /** Linked holders other than this device, nearby ones first. */
  candidates(hash: string, exclude: string[] = []) {
    const e = this.entries.get(hash);
    if (!e) return [];
    const p = this.peers();
    const linked = e.holders.filter((h) => h !== p.self && p.devices.includes(h) && !exclude.includes(h));
    const near = linked.filter((h) => p.nearby.includes(h));
    return [...near, ...linked.filter((h) => !near.includes(h))];
  }

  status(hash: string): AssetStatus {
    const e = this.entries.get(hash);
    if (!e || e.local === null) return { status: 'checking' };
    if (e.local) return { status: 'local', mime: e.mime };
    const p = this.peers();
    if (e.transfer) return { status: 'transferring', from: e.transfer.from, waiting: !p.nearby.includes(e.transfer.from) };
    const holders = this.candidates(hash);
    if (e.failed) return { status: 'missing', reason: e.failed.reason, holders };
    if (!holders.length) return { status: 'missing', reason: 'no_holder', holders };
    if (!p.nearby.includes(holders[0])) return { status: 'missing', reason: 'holder_away', holders };
    return { status: 'peer', holder: holders[0] };
  }

  /** Reads cached bytes and checks them against the reference. Null when absent or wrong. */
  async read(hash: string): Promise<Uint8Array | null> {
    const e = this.entries.get(hash);
    if (!e) return null;
    let bytes: Uint8Array | null = null;
    try {
      bytes = await this.host.files.read(hash);
    } catch {
      bytes = null;
    }
    if (!bytes) {
      // Evicted or cleared since it was checked.
      if (e.local) {
        e.local = false;
        this.emit();
        this.auto(hash);
      }
      return null;
    }
    if (!(await matches(bytes, e.ref))) {
      e.local = false;
      e.failed = { reason: 'damaged', tried: [] };
      this.emit();
      return null;
    }
    const mime = sniffImage(bytes);
    if (!mime) {
      e.local = false;
      e.failed = { reason: 'not_image', tried: [] };
      this.emit();
      return null;
    }
    e.mime = mime;
    return bytes;
  }

  /**
   * Asks the cache (`files.has`, no read) first, so a missing image shows as
   * missing at once. Present bytes are then read and verified before they
   * count as local.
   */
  private async check(hash: string) {
    const e = this.entries.get(hash);
    if (!e) return;
    const here = await this.host.files.has(hash).catch(() => false);
    if (this.closed) return;
    const bytes = here ? await this.read(hash) : null;
    if (this.closed) return;
    if (bytes) {
      e.local = true;
      e.failed = null;
    } else if (e.local === null) e.local = false;
    this.emit();
    if (!bytes) this.auto(hash);
  }

  private auto(hash: string) {
    if (this.opts.auto === false) return;
    const e = this.entries.get(hash);
    if (!e || e.local !== false || e.transfer || (e.failed && e.failed.reason !== 'holder_away' && e.failed.reason !== 'no_holder'))
      return;
    const first = this.candidates(hash)[0];
    if (first && this.peers().nearby.includes(first)) void this.request(hash);
  }

  /**
   * Asks a holder for the bytes. An explicit request also goes to a holder
   * that is away; the SDK keeps it and completes it when they reconnect.
   */
  async request(hash: string, exclude: string[] = []) {
    const e = this.entries.get(hash);
    if (!e || e.local) return;
    const from = this.candidates(hash, exclude)[0];
    if (!from) {
      e.transfer = null;
      e.failed = { reason: 'no_holder', tried: exclude };
      this.emit();
      return;
    }
    const tried = [...new Set([...exclude, from])];
    e.transfer = { from, at: this.now(), tried };
    e.failed = null;
    this.emit();
    try {
      await this.host.files.request(from, hash, e.ref.size);
    } catch {
      if (e.transfer?.from === from) {
        e.transfer = null;
        e.failed = { reason: 'rejected', tried };
        this.emit();
      }
    }
  }

  /** Request timeouts. Late bytes are still accepted afterwards. */
  tick(now = this.now()) {
    const limit = this.opts.timeoutMs ?? 30_000;
    for (const e of this.entries.values()) {
      if (!e.transfer) continue;
      if (now - e.transfer.at > (e.ref.size > GROUP_LIMIT ? 3 * limit : limit)) {
        e.failed = { reason: 'timeout', tried: e.transfer.tried };
        e.transfer = null;
        this.emit();
      }
    }
  }

  private onEvent = (e: EngineEvent) => {
    if (this.closed) return;
    if (e.type === 'neighbor_discovered') {
      for (const hash of this.entries.keys()) {
        const entry = this.entries.get(hash)!;
        if (entry.failed && (entry.failed.reason === 'holder_away' || entry.failed.reason === 'timeout' || entry.failed.reason === 'peer_gone'))
          entry.failed = null;
        this.auto(hash);
      }
      this.emit();
      return;
    }
    if (e.type === 'neighbor_lost') {
      this.emit();
      return;
    }
    const hash = e.hash;
    if (typeof hash !== 'string' || !this.entries.has(hash)) return;
    const entry = this.entries.get(hash)!;
    if (e.type === 'asset_saved' && e.space_id === this.space) void this.saved(hash);
    else if (e.type === 'data_attachment_unavailable' && typeof e.peer_id === 'string') {
      if (!entry.transfer || entry.transfer.from !== e.peer_id) return;
      const tried = entry.transfer.tried;
      const next = this.candidates(hash, tried)[0];
      if (next) void this.request(hash, tried);
      else {
        entry.transfer = null;
        entry.failed = { reason: typeof e.reason === 'string' ? e.reason : 'declined', tried };
        this.emit();
      }
    }
  };

  private async saved(hash: string) {
    const e = this.entries.get(hash);
    if (!e) return;
    const bytes = await this.read(hash);
    if (this.closed) return;
    e.transfer = null;
    if (bytes) {
      e.local = true;
      e.failed = null;
      this.opts.onSaved?.(hash);
    }
    this.emit();
  }

  /** Forgets an image whose bytes this device evicted, so a later `watch` checks it afresh. */
  drop(hash: string) {
    if (this.entries.delete(hash)) this.emit();
  }

  /** Forgets a failure and asks again. */
  retry(hash: string) {
    const e = this.entries.get(hash);
    if (!e) return;
    e.failed = null;
    if (e.local === null) return;
    void this.check(hash).then(() => {
      if (!e.local && !e.transfer) void this.request(hash);
    });
  }
}

/** Plain-language availability for one image. `name` labels a device address. */
export function describe(a: AssetStatus, name: (address: string) => string = (x) => x) {
  switch (a.status) {
    case 'checking':
      return 'Checking this device…';
    case 'local':
      return 'On this device · verified';
    case 'peer':
      return `Not on this device · available from ${name(a.holder)}`;
    case 'transferring':
      return a.waiting ? `Waiting for ${name(a.from)}` : `Receiving from ${name(a.from)}`;
    case 'missing':
      switch (a.reason) {
        case 'no_holder':
          return 'Missing: no linked device has this image';
        case 'holder_away':
          return `Missing: ${name(a.holders[0])} is away`;
        case 'declined':
        case 'evicted':
          return 'Missing: the other device no longer has it';
        case 'timeout':
          return 'Missing: the transfer timed out';
        case 'peer_gone':
          return 'Missing: the other device disconnected';
        case 'damaged':
        case 'hash_mismatch':
          return 'Missing: the bytes did not match their hash';
        case 'not_image':
          return 'Missing: the file is not an image';
        case 'rejected':
          return 'Missing: the request could not be sent';
        default:
          return 'Missing';
      }
  }
}

// ---- Labelled example records ---------------------------------------------------------

export const EXAMPLES = [
  { key: 'amber', name: 'Example image (sample) – amber.png', from: [181, 109, 5], to: [255, 214, 140] },
  { key: 'sea', name: 'Example image (sample) – sea.png', from: [15, 90, 92], to: [180, 230, 220] },
] as const;
export type ExampleKey = (typeof EXAMPLES)[number]['key'];

/** Bytes of a generated example PNG: a gradient with a horizon, the same on every device. */
export function exampleBytes(key: ExampleKey) {
  const ex = EXAMPLES.find((e) => e.key === key) ?? EXAMPLES[0];
  const W = 160,
    H = 90;
  return encodePng(W, H, (x, y) => {
    const t = y / (H - 1);
    const mix = (i: number) => Math.round(ex.from[i] * (1 - t) + ex.to[i] * t);
    const sun = (x - 112) ** 2 + (y - 34) ** 2 < 14 ** 2;
    const hill = y > 62 + 8 * Math.sin(x / 17);
    if (sun) return [255, 246, 220];
    if (hill) return [Math.round(mix(0) * 0.55), Math.round(mix(1) * 0.55), Math.round(mix(2) * 0.55)];
    return [mix(0), mix(1), mix(2)];
  });
}

/**
 * Stores a labelled example image in the file cache and returns it as an
 * `Asset`, as Drive or Photos would publish one. Keeps slide previews working
 * before those apps are present.
 */
export async function exampleAsset(files: Workspace['files'], key: ExampleKey): Promise<Asset> {
  const ex = EXAMPLES.find((e) => e.key === key) ?? EXAMPLES[0];
  const stored = await files.put(exampleBytes(key));
  return { hash: stored.hash, size: stored.size, holder: stored.holder, name: ex.name, mime: 'image/png' };
}

/** Stores image bytes the person picked and returns an `Asset` for a slide. */
export async function importImage(files: Workspace['files'], bytes: Uint8Array, name: string): Promise<Asset> {
  const mime = sniffImage(bytes);
  if (!mime) throw Error('Choose a PNG, JPEG, GIF or WebP image.');
  const stored = await files.put(bytes);
  return { hash: stored.hash, size: stored.size, holder: stored.holder, name, mime };
}
