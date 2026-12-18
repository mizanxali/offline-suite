import type { EngineEvent, Workspace } from '@suite/workspace';
import { GROUP_BLOB_MAX, validHash } from './schema';
import { fetchSharedImage } from './share';

// Where the bytes behind a site image are, and fetching them. Bytes live in
// the shared content-hash cache (`workspace.files`), the same one Drive and
// Photos use, so an image either app already fetched is local here too.
//
// Transfer per hash:  idle -> requesting -> done | failed
// A refusal from the holder being asked moves on to the next untried holder.
// Bytes are accepted in every phase (late arrival, or another app fetched them).
//
// In the personal space the holders asked are this person's linked devices
// (`files.request`). In a reader space (a group space someone shared a site
// into) they are the space's current members, asked with `fetchSharedImage`.

export type Transfer =
  | { phase: 'idle' }
  | { phase: 'requesting'; from: string; tried: string[] }
  | { phase: 'failed'; reason: string; tried: string[]; epoch: number }
  | { phase: 'done' };
export const IDLE: Transfer = { phase: 'idle' };

export type Peers = { self: string; devices: string[]; nearby: string[] };

/** Linked holders other than this device, nearby ones first. */
export function candidates(holders: string[], peers: Peers, exclude: string[] = []) {
  const linked = [...new Set(holders)].filter(
    (h) => h !== peers.self && peers.devices.includes(h) && !exclude.includes(h),
  );
  const near = linked.filter((h) => peers.nearby.includes(h));
  return [...near, ...linked.filter((h) => !near.includes(h))];
}

export type Availability =
  | { status: 'local' }
  | { status: 'peer'; holder: string }
  | { status: 'transferring'; from: string; waiting: boolean }
  | { status: 'unavailable'; reason: string; holders: string[] };

export function availability(input: {
  local: boolean;
  transfer: Transfer;
  holders: string[];
  peers: Peers;
}): Availability {
  const { local, transfer, holders, peers } = input;
  if (local || transfer.phase === 'done') return { status: 'local' };
  if (transfer.phase === 'requesting')
    return {
      status: 'transferring',
      from: transfer.from,
      waiting: !peers.nearby.includes(transfer.from),
    };
  const linked = candidates(holders, peers);
  if (transfer.phase === 'failed')
    return { status: 'unavailable', reason: transfer.reason, holders: linked };
  if (!linked.length) return { status: 'unavailable', reason: 'no_holder', holders: [] };
  if (!peers.nearby.includes(linked[0]))
    return { status: 'unavailable', reason: 'holder_away', holders: linked };
  return { status: 'peer', holder: linked[0] };
}

/** Plain-language state for an image. `name` labels a device address. */
export function describe(
  a: Availability,
  name: (address: string) => string = (x) => x,
  reader = false,
) {
  switch (a.status) {
    case 'local':
      return 'On this device';
    case 'peer':
      return `Available from ${name(a.holder)}`;
    case 'transferring':
      return a.waiting ? `Waiting for ${name(a.from)}` : `Receiving from ${name(a.from)}`;
    case 'unavailable':
      switch (a.reason) {
        case 'no_holder':
          return reader
            ? 'Missing: no device sharing this site has this image'
            : 'Missing: no linked device has this image';
        case 'holder_away':
          return `Missing: ${name(a.holders[0])} is away`;
        case 'declined':
        case 'evicted':
          return 'Missing: the other device no longer has it';
        case 'timeout':
          return 'Missing: the transfer timed out';
        case 'peer_gone':
          return 'Missing: the other device disconnected';
        case 'rejected':
          return 'Missing: the request could not be sent';
        default:
          return 'Missing';
      }
  }
}

export type TrackerOptions = {
  /** Give up on a fetch after this long. Default 60 s, three times that above 1 MiB. */
  timeoutMs?: number;
  /** Called once bytes for `hash` are verified and stored on this device. */
  onSaved?: (hash: string) => void;
  /** Called when the cache turns out not to hold bytes this device was believed to hold. */
  onMissing?: (hash: string) => void;
};

/**
 * Tracks local bytes and transfers for one space. No React, DOM or React
 * Native imports. Call `start` once and `close` on unmount.
 */
export class AssetTracker {
  private local = new Set<string>();
  private probed = new Set<string>();
  private transfers = new Map<string, Transfer>();
  private timers = new Map<string, ReturnType<typeof setTimeout>>();
  private sizes = new Map<string, number>();
  private holders = new Map<string, string[]>();
  private listeners = new Set<() => void>();
  private offs: (() => void)[] = [];
  private nearby = new Set<string>();
  private members: string[] = [];
  /** Increments when a device comes into range, so failed automatic fetches retry once per arrival. */
  epoch = 0;
  private closed = false;
  version = 0;

  constructor(
    readonly w: Workspace,
    readonly space: string,
    private options: TrackerOptions = {},
  ) {}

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
  /** A group space someone shared a site into, rather than this person's own space. */
  get reader() {
    return this.space !== this.w.snapshot().space;
  }
  /** Who can be asked: linked devices, or the reader space's current members. */
  peers(): Peers {
    const s = this.w.snapshot();
    return { self: s.address, devices: this.reader ? this.members : s.devices, nearby: s.nearby };
  }
  /** Rereads the reader space's members. Removed members stop being asked. */
  async refreshMembers() {
    if (!this.reader) return;
    const now = ((await this.w.members(this.space).catch(() => null)) ?? []).slice().sort();
    if (now.join() === this.members.join()) return;
    this.members = now;
    this.emit();
  }

  start() {
    this.closed = false;
    this.offs.forEach((off) => off());
    this.nearby = new Set(this.w.snapshot().nearby);
    this.offs = [this.w.onEvent(this.onEvent), this.w.subscribe(this.onSnapshot)];
    void this.refreshMembers();
  }
  close() {
    this.closed = true;
    this.offs.forEach((off) => off());
    this.offs = [];
    this.timers.forEach((t) => clearTimeout(t));
    this.timers.clear();
    for (const [hash, t] of this.transfers)
      if (t.phase === 'requesting') this.transfers.delete(hash);
  }

  private onSnapshot = () => {
    const now = new Set(this.w.snapshot().nearby);
    const arrived = [...now].some((a) => !this.nearby.has(a));
    this.nearby = now;
    if (arrived) {
      this.epoch++;
      void this.refreshMembers();
    }
    this.emit();
  };

  private onEvent = (e: EngineEvent) => {
    if (this.closed || typeof e.hash !== 'string' || !validHash(e.hash)) return;
    // Bytes land in this device's cache, whichever space asked for them.
    if (
      e.type === 'asset_saved' &&
      (e.space_id === this.space || e.space_id === this.w.snapshot().space)
    )
      this.saved(e.hash);
    else if (e.type === 'data_attachment_unavailable' && typeof e.peer_id === 'string')
      this.unavailable(e.hash, e.peer_id, typeof e.reason === 'string' ? e.reason : 'unavailable');
  };

  isLocal = (hash: string) => this.local.has(hash);
  transfer = (hash: string) => this.transfers.get(hash) ?? IDLE;
  status(hash: string, holders: string[]): Availability {
    return availability({
      local: this.local.has(hash),
      transfer: this.transfer(hash),
      holders,
      peers: this.peers(),
    });
  }

  /** Marks bytes this device just stored itself (an import). */
  stored(hash: string) {
    this.local.add(hash);
    this.probed.add(hash);
    this.set(hash, { phase: 'done' });
    this.emit();
  }

  private saved(hash: string) {
    this.local.add(hash);
    this.probed.add(hash);
    this.set(hash, { phase: 'done' });
    this.emit();
    this.options.onSaved?.(hash);
  }

  private set(hash: string, t: Transfer) {
    this.transfers.set(hash, t);
    if (t.phase !== 'requesting') {
      clearTimeout(this.timers.get(hash));
      this.timers.delete(hash);
    }
  }

  private unavailable(hash: string, peer: string, reason: string) {
    const t = this.transfers.get(hash);
    if (!t || t.phase !== 'requesting' || t.from !== peer) return;
    const tried = t.tried.includes(peer) ? t.tried : [...t.tried, peer];
    const next = candidates(this.holders.get(hash) ?? [], this.peers(), tried)[0];
    if (next) {
      this.set(hash, { phase: 'requesting', from: next, tried: [...tried, next] });
      this.send(hash, next);
    } else this.set(hash, { phase: 'failed', reason, tried, epoch: this.epoch });
    this.emit();
  }

  private send(hash: string, holder: string) {
    const size = this.sizes.get(hash) ?? 1;
    clearTimeout(this.timers.get(hash));
    const ms = (this.options.timeoutMs ?? 60_000) * (size > GROUP_BLOB_MAX ? 3 : 1);
    const timer = setTimeout(() => {
      this.timers.delete(hash);
      const t = this.transfers.get(hash);
      if (t?.phase === 'requesting')
        this.set(hash, { phase: 'failed', reason: 'timeout', tried: t.tried, epoch: this.epoch });
      this.emit();
    }, ms);
    (timer as { unref?: () => void }).unref?.();
    this.timers.set(hash, timer);
    const ask = this.reader
      ? fetchSharedImage(this.w, this.space, { hash, size, holders: [holder] })
      : this.w.files.request(holder, hash, size);
    ask.catch(() => this.unavailable(hash, holder, 'rejected'));
  }

  /**
   * Looks in the local cache once, without reading the bytes
   * (`files.has`). Drive or Photos may already have fetched them.
   */
  async probe(hash: string) {
    if (this.local.has(hash)) return true;
    if (this.probed.has(hash)) return false;
    this.probed.add(hash);
    if (!(await this.w.files.has(hash).catch(() => false))) return false;
    this.local.add(hash);
    this.set(hash, { phase: 'done' });
    this.emit();
    this.options.onSaved?.(hash);
    return true;
  }

  /**
   * Starts fetching `hash` unless it is local or already moving. Automatic
   * fetches (`auto`) only ask a nearby holder, and retry a failure only after
   * a device has come into range since. Explicit fetches also queue for a
   * holder that is away, or show why nothing can be asked.
   */
  async ensure(hash: string, size: number, holders: string[], auto: boolean) {
    if (this.closed || !validHash(hash)) return;
    this.sizes.set(hash, size);
    this.holders.set(hash, [...new Set([...(this.holders.get(hash) ?? []), ...holders])]);
    if (await this.probe(hash)) return;
    if (this.reader) await this.refreshMembers();
    const t = this.transfer(hash);
    if (t.phase === 'requesting' || t.phase === 'done') return;
    if (auto && t.phase === 'failed' && t.epoch >= this.epoch) return;
    const peers = this.peers();
    const list = candidates(this.holders.get(hash)!, peers);
    const holder = list[0];
    if (!holder || (auto && !peers.nearby.includes(holder))) {
      if (!auto) {
        this.set(hash, {
          phase: 'failed',
          reason: list.length ? 'holder_away' : 'no_holder',
          tried: [],
          epoch: this.epoch,
        });
        this.emit();
      }
      return;
    }
    this.set(hash, { phase: 'requesting', from: holder, tried: [holder] });
    this.emit();
    this.send(hash, holder);
  }

  /** Clears a failure and asks again. */
  async retry(hash: string, size: number, holders: string[]) {
    if (this.transfer(hash).phase !== 'done') this.transfers.delete(hash);
    this.probed.delete(hash);
    await this.ensure(hash, size, holders, false);
  }

  /** Local bytes, or null. Corrects a stale belief that this device has them. */
  async read(hash: string) {
    const bytes = await this.w.files.read(hash).catch(() => null);
    if (bytes) {
      if (!this.local.has(hash)) {
        this.local.add(hash);
        this.set(hash, { phase: 'done' });
        this.emit();
      }
      return bytes;
    }
    if (this.local.delete(hash)) {
      this.transfers.delete(hash);
      this.probed.delete(hash);
      this.emit();
      this.options.onMissing?.(hash);
    }
    return null;
  }
}
