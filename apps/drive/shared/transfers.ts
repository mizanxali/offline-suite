import type { EngineEvent, Workspace } from '@suite/workspace';
import { matches } from './bytes';
import { GROUP_LIMIT } from './schema';

// Where a file's bytes are, as this device sees them, and the downloads it
// has asked for. Bytes come from `workspace.files`, which verifies a received
// blob's hash before caching it and emits `asset_saved`. This class adds the
// person-facing states, timeouts, retries and a second hash check on read.

export type Availability =
  /** This device's cache has not answered yet. */
  | { state: 'checking' }
  /** The bytes are in this device's cache. */
  | { state: 'local' }
  /** Not here, but a linked device that holds them is connected now. */
  | { state: 'peer'; holders: string[]; note?: string }
  /** A request is out. */
  | { state: 'transferring'; holder: string; since: number; direct: boolean }
  /** Nobody connected holds them, or the last request failed. */
  | { state: 'unavailable'; reason: string; holders: string[] };

export type Ref = { hash: string; size: number };
export type Reachability = { address: string; devices: string[]; nearby: string[] };

/** Plain-language reasons for `data_attachment_unavailable`. */
export function explain(reason: string) {
  switch (reason) {
    case 'declined':
      return 'The other device no longer has this version.';
    case 'timeout':
    case 'no_answer':
      return 'No answer from the device that holds this file.';
    case 'peer_gone':
      return 'The device holding this file disconnected.';
    case 'hash_mismatch':
    case 'damaged':
      return 'The bytes that arrived did not match. Try again.';
    case 'evicted':
      return 'The download was replaced by newer requests. Try again.';
    case 'not_linked':
      return 'This file was added by a device that is no longer linked.';
    case 'request_failed':
      return 'The request could not be sent. Check that both devices are connected.';
    default:
      return `The transfer failed (${reason}).`;
  }
}

/**
 * Pure availability rule, shared by both screens and tested directly.
 * `holders` are the devices that reported holding the bytes. `local` is the
 * answer of this device's cache (`files.has`), null until it answered.
 */
export function availability(
  ref: Ref,
  holders: string[],
  net: Reachability,
  local: boolean | null,
  pending?: { holder: string; since: number },
  failure?: string,
): Availability {
  if (local) return { state: 'local' };
  if (pending)
    return {
      state: 'transferring',
      holder: pending.holder,
      since: pending.since,
      direct: ref.size > GROUP_LIMIT,
    };
  if (local === null && !failure) return { state: 'checking' };
  const others = holders.filter((h) => h !== net.address);
  const linked = others.filter((h) => net.devices.includes(h));
  const reachable = linked.filter((h) => net.nearby.includes(h));
  if (reachable.length && !failure) return { state: 'peer', holders: reachable };
  if (reachable.length && failure)
    return { state: 'peer', holders: reachable, note: explain(failure) };
  if (failure) return { state: 'unavailable', reason: explain(failure), holders: linked };
  if (!others.length)
    return {
      state: 'unavailable',
      reason: 'No device has reported holding this file.',
      holders: [],
    };
  if (!linked.length) return { state: 'unavailable', reason: explain('not_linked'), holders: [] };
  return {
    state: 'unavailable',
    reason: 'Only on a device that is not connected right now.',
    holders: linked,
  };
}

type Pending = {
  holder: string;
  since: number;
  timer: ReturnType<typeof setTimeout>;
  waiters: { resolve: () => void; reject: (e: Error) => void }[];
};

export class TransferError extends Error {
  constructor(readonly reason: string) {
    super(explain(reason));
    this.name = 'TransferError';
  }
}

export type TransferOptions = {
  /** How long to wait for a reply before showing "no answer". Default 20 s, or 60 s for a direct transfer. */
  timeoutMs?: number;
  /** Called once per newly cached hash, to record this device as a holder. */
  onSaved?: (hash: string) => void;
};

export class Transfers {
  /** hash -> whether this device's cache has the bytes, as `files.has` last answered. */
  private known = new Map<string, boolean>();
  private asking = new Map<string, Promise<boolean>>();
  private pending = new Map<string, Pending>();
  private failures = new Map<string, string>();
  private listeners = new Set<() => void>();
  private version = 0;
  private off: () => void;
  private closed = false;

  constructor(
    private w: Workspace,
    private space: string,
    private options: TransferOptions = {},
  ) {
    this.off = w.onEvent(this.receive);
  }

  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  };
  getVersion = () => this.version;
  private changed() {
    this.version++;
    this.listeners.forEach((fn) => fn());
  }

  /** Reattaches after `close`, as React does when it remounts an effect. */
  resume() {
    if (!this.closed) return;
    this.closed = false;
    this.off = this.w.onEvent(this.receive);
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.off();
    for (const [hash, p] of this.pending) {
      clearTimeout(p.timer);
      p.waiters.forEach((w) => w.reject(new TransferError('closed')));
      this.pending.delete(hash);
    }
  }

  private receive = (e: EngineEvent) => {
    if (this.closed || typeof e.hash !== 'string') return;
    if (e.type === 'asset_saved' && e.space_id === this.space) this.saved(e.hash);
    else if (e.type === 'data_attachment_unavailable') {
      const p = this.pending.get(e.hash);
      // A 1:1 fetch reports the peer's address as its space.
      if (p && (e.space_id === this.space || e.space_id === p.holder))
        this.fail(e.hash, typeof e.reason === 'string' ? e.reason : 'failed');
    }
  };

  private saved(hash: string) {
    const fresh = this.known.get(hash) !== true;
    this.known.set(hash, true);
    this.failures.delete(hash);
    const p = this.pending.get(hash);
    if (p) {
      clearTimeout(p.timer);
      this.pending.delete(hash);
      p.waiters.forEach((w) => w.resolve());
    }
    if (fresh) this.options.onSaved?.(hash);
    this.changed();
  }

  private fail(hash: string, reason: string) {
    const p = this.pending.get(hash);
    if (p) {
      clearTimeout(p.timer);
      this.pending.delete(hash);
      p.waiters.forEach((w) => w.reject(new TransferError(reason)));
    }
    this.failures.set(hash, reason);
    this.changed();
  }

  private know(hash: string, here: boolean) {
    if (this.known.get(hash) === here) return;
    this.known.set(hash, here);
    this.changed();
  }

  /** Marks bytes this device just stored itself, such as an import. */
  markLocal(hash: string) {
    this.known.set(hash, true);
    this.failures.delete(hash);
    this.changed();
  }

  /** Marks bytes this device just evicted. */
  markEvicted(hash: string) {
    this.known.set(hash, false);
    this.failures.delete(hash);
    this.changed();
  }

  /** The cache answered that the bytes are here. */
  isLocal(hash: string) {
    return this.known.get(hash) === true;
  }
  /** The cache answered that the bytes are not here. */
  isMissing(hash: string) {
    return this.known.get(hash) === false;
  }

  /**
   * Asks this device's cache whether it has the bytes, without reading them
   * (`files.has`). Records the answer. Not a hash check: `read` verifies.
   */
  check(hash: string): Promise<boolean> {
    const running = this.asking.get(hash);
    if (running) return running;
    const ask = this.w.files
      .has(hash)
      .catch(() => false)
      .then((here) => {
        this.asking.delete(hash);
        // Bytes that arrived meanwhile win over an older "no".
        if (!here && this.known.get(hash) === true) return true;
        this.know(hash, here);
        return here;
      });
    this.asking.set(hash, ask);
    return ask;
  }

  /**
   * Where the bytes are. Until the cache has answered for this hash the state
   * is `checking`, and the question is asked here, so every shown file gets
   * an exact answer. A holder record is never taken as proof.
   */
  status(ref: Ref, holders: string[]): Availability {
    const p = this.pending.get(ref.hash);
    const here = this.known.get(ref.hash);
    if (here === undefined && !this.closed) void this.check(ref.hash);
    return availability(
      ref,
      holders,
      this.w.snapshot(),
      here ?? null,
      p,
      this.failures.get(ref.hash),
    );
  }

  /**
   * Asks a holder for the bytes and resolves once they are cached and
   * verified. Prefers a connected holder. Rejects with a `TransferError` when
   * the holder declines, disconnects or does not answer in time.
   */
  download(ref: Ref, holders: string[]) {
    if (this.known.get(ref.hash) === true) return Promise.resolve();
    const existing = this.pending.get(ref.hash);
    if (existing)
      return new Promise<void>((resolve, reject) => existing.waiters.push({ resolve, reject }));
    const net = this.w.snapshot();
    const linked = holders.filter((h) => h !== net.address && net.devices.includes(h));
    const holder = linked.find((h) => net.nearby.includes(h)) ?? linked[0];
    if (!holder) {
      const reason = holders.some((h) => h !== net.address) ? 'not_linked' : 'no_answer';
      this.failures.set(ref.hash, reason);
      this.changed();
      return Promise.reject(new TransferError(reason));
    }
    const direct = ref.size > GROUP_LIMIT;
    const wait = this.options.timeoutMs ?? (direct ? 60_000 : 20_000);
    return new Promise<void>((resolve, reject) => {
      const p: Pending = {
        holder,
        since: Date.now(),
        timer: setTimeout(() => this.fail(ref.hash, 'no_answer'), wait),
        waiters: [{ resolve, reject }],
      };
      this.pending.set(ref.hash, p);
      this.failures.delete(ref.hash);
      this.changed();
      this.w.files.request(holder, ref.hash, ref.size).then(
        // The bytes may already be here, for example saved by Photos.
        () => undefined,
        () => this.fail(ref.hash, 'request_failed'),
      );
    });
  }

  /**
   * Reads cached bytes and checks they are exactly the referenced blob.
   * Returns null when they are not cached. Throws when they are damaged.
   */
  async read(ref: Ref) {
    const bytes = await this.w.files.read(ref.hash);
    if (!bytes) {
      this.know(ref.hash, false);
      return null;
    }
    if (!(await matches(bytes, ref))) {
      this.known.set(ref.hash, false);
      this.failures.set(ref.hash, 'damaged');
      this.changed();
      throw new TransferError('damaged');
    }
    this.know(ref.hash, true);
    return bytes;
  }

  /** Reads the bytes, downloading them first when needed. */
  async open(ref: Ref, holders: string[]) {
    const cached = await this.read(ref);
    if (cached) return cached;
    await this.download(ref, holders);
    const bytes = await this.read(ref);
    if (!bytes) throw new TransferError('no_answer');
    return bytes;
  }
}
