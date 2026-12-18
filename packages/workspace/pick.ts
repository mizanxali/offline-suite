import type { Asset, Integration } from '@suite/contracts';
import type { Workspace } from './index';

// Picking a Drive file or a photo from another app.
//
// `asset.selected` is transient and the shell mounts one app at a time, so an
// app cannot wait for Drive or Photos to hand it something. Instead it asks
// the host, which shows a picker over the current app (the app stays mounted)
// and answers the request:
//
//   app                         host (web, Mac or iPhone shell)
//   pickAsset(w, { accept }) ──► asset.pick { requestId, accept }
//                                 lists Drive files and photos, the person chooses
//   resolves Asset | null    ◄── asset.picked { requestId, asset | null }
//
// Answers for other requests, answers after settling and plain
// `asset.selected` hand-offs are ignored. Everything travels through
// `workspace.publish` and `workspace.onIntegration`, in process only.

export type AssetPick = Extract<Integration, { type: 'asset.pick' }>;
export type AssetPicked = Extract<Integration, { type: 'asset.picked' }>;
type Bus = Pick<Workspace, 'publish' | 'onIntegration'>;

export type PickOptions = {
  /** MIME types or patterns such as `image/*`. Omit for any file. */
  accept?: string[];
  /** Heading for the picker, such as "Insert an image". */
  title?: string;
  /** Aborting resolves the pick with null and closes the host's picker. */
  signal?: AbortSignal;
};

/** No host is serving pick requests for this workspace (for example a test or a bare harness). */
export class PickUnavailable extends Error {
  constructor() {
    super('Choosing from Drive or Photos is not available here.');
    this.name = 'PickUnavailable';
  }
}

const HASH = /^[0-9a-f]{64}$/;
const MAX = 8 * 1024 * 1024;

/** Whether `mime` satisfies `accept` (exact types, `type/*` or `*` and `*\/*`). No `accept` allows all. */
export function matchesAccept(mime: string, accept?: readonly string[]) {
  if (!accept || !accept.length) return true;
  const m = mime.trim().toLowerCase().split(';')[0];
  return accept.some((raw) => {
    const a = raw.trim().toLowerCase();
    if (a === '*' || a === '*/*') return true;
    if (a.endsWith('/*')) return m.startsWith(a.slice(0, -1));
    return a === m;
  });
}

/** A well-formed `Asset`: hex SHA-256, a size within the shared 8 MiB limit, text fields and a holder. */
export function isAsset(value: unknown): value is Asset {
  const a = value as Record<string, unknown> | null;
  return (
    !!a &&
    typeof a === 'object' &&
    typeof a.hash === 'string' &&
    HASH.test(a.hash) &&
    Number.isSafeInteger(a.size) &&
    (a.size as number) >= 1 &&
    (a.size as number) <= MAX &&
    typeof a.mime === 'string' &&
    typeof a.name === 'string' &&
    typeof a.holder === 'string' &&
    a.holder.length > 0
  );
}

export type Reach = { address: string; devices: string[]; nearby: string[] };

/**
 * The `holder` to put in an `Asset`: this device when its cache has the
 * bytes, otherwise a linked device that reported holding them, nearby first.
 * Falls back to any reported holder (an unlinked one cannot serve, and the
 * consumer will say so), then to this device.
 */
export function chooseHolder(holders: readonly string[], net: Reach, local: boolean) {
  if (local) return net.address;
  const others = holders.filter((h) => h !== net.address);
  const linked = others.filter((h) => net.devices.includes(h));
  return linked.find((h) => net.nearby.includes(h)) ?? linked[0] ?? others[0] ?? net.address;
}

/** Where the bytes are as the picker can honestly tell. `checking` until this device's cache was read. */
export type Whereabouts =
  | { state: 'checking' }
  | { state: 'local' }
  | { state: 'nearby'; holder: string }
  | { state: 'away'; holder: string }
  | { state: 'nowhere' };

/**
 * `local` is the result of reading this device's cache (null while unread).
 * A holder record alone never counts as "on this device": records can outlive
 * a cleared cache.
 */
export function whereabouts(
  holders: readonly string[],
  net: Reach,
  local: boolean | null,
): Whereabouts {
  if (local) return { state: 'local' };
  if (local === null) return { state: 'checking' };
  const linked = holders.filter((h) => h !== net.address && net.devices.includes(h));
  const near = linked.find((h) => net.nearby.includes(h));
  if (near) return { state: 'nearby', holder: near };
  if (linked.length) return { state: 'away', holder: linked[0] };
  return { state: 'nowhere' };
}

let counter = 0;
/** A fresh request ID. Hermes lacks `crypto.randomUUID`, so time, a counter and randomness. */
export function newRequestId() {
  const rand = Array.from({ length: 8 }, () => Math.floor(Math.random() * 36).toString(36)).join(
    '',
  );
  return `pick-${Date.now().toString(36)}-${(counter++).toString(36)}-${rand}`;
}

// Hosts serving picks, per workspace. Kept here rather than on `Workspace`
// so the shared class stays unchanged.
const hosts = new WeakMap<object, number>();

/** Whether a host currently answers `asset.pick` for this workspace. Use it to show or hide a "Choose from Drive/Photos" action. */
export function canPickAssets(w: Bus) {
  return (hosts.get(w) ?? 0) > 0;
}

/**
 * Asks the host to let the person choose a Drive file or a photo. Resolves
 * with the chosen `Asset` (its MIME type satisfies `accept`), or null when
 * the person cancels or `signal` aborts. Rejects with `PickUnavailable` when
 * no host serves picks, and with an error when the host answers with
 * something that is not a valid asset for this request.
 *
 * The bytes may not be on this device yet: store the reference and fetch
 * from `asset.holder` as with any asset.
 */
export function pickAsset(w: Bus, options: PickOptions = {}): Promise<Asset | null> {
  const { accept, title, signal } = options;
  if (!canPickAssets(w)) return Promise.reject(new PickUnavailable());
  if (signal?.aborted) return Promise.resolve(null);
  const requestId = newRequestId();
  return new Promise<Asset | null>((resolve, reject) => {
    let done = false;
    const finish = (settle: () => void) => {
      if (done) return;
      done = true;
      off();
      signal?.removeEventListener('abort', abort);
      settle();
    };
    const off = w.onIntegration((e) => {
      if (e.type !== 'asset.picked' || e.v !== 1 || e.requestId !== requestId) return;
      const asset = e.asset;
      if (asset === null) return finish(() => resolve(null));
      if (!isAsset(asset) || !matchesAccept(asset.mime, accept))
        return finish(() => reject(new Error('The chosen file cannot be used here.')));
      finish(() =>
        resolve({
          hash: asset.hash,
          size: asset.size,
          mime: asset.mime,
          name: asset.name,
          holder: asset.holder,
        }),
      );
    });
    const abort = () => {
      if (done) return;
      finish(() => resolve(null));
      w.publish({ v: 1, type: 'asset.picked', requestId, asset: null });
    };
    signal?.addEventListener('abort', abort, { once: true });
    w.publish({
      v: 1,
      type: 'asset.pick',
      requestId,
      ...(accept?.length ? { accept: [...accept] } : {}),
      ...(title ? { title } : {}),
    });
  });
}

/**
 * Host side. Registers as the picker for this workspace and reports the open
 * request, or null when there is none. One request is open at a time: a new
 * request cancels the previous one. A request ends when anyone publishes its
 * `asset.picked`, including the requester giving up. Returns the unsubscribe
 * function.
 */
export function servePicks(w: Bus, onChange: (request: AssetPick | null) => void) {
  let open: AssetPick | null = null;
  hosts.set(w, (hosts.get(w) ?? 0) + 1);
  const off = w.onIntegration((e) => {
    if (e.v !== 1) return;
    if (e.type === 'asset.pick') {
      if (typeof e.requestId !== 'string' || !e.requestId) return;
      const previous = open;
      open = {
        v: 1,
        type: 'asset.pick',
        requestId: e.requestId,
        ...(Array.isArray(e.accept)
          ? { accept: e.accept.filter((a) => typeof a === 'string') }
          : {}),
        ...(typeof e.title === 'string' && e.title ? { title: e.title.slice(0, 80) } : {}),
      };
      if (previous)
        w.publish({ v: 1, type: 'asset.picked', requestId: previous.requestId, asset: null });
      onChange(open);
    } else if (e.type === 'asset.picked' && open && e.requestId === open.requestId) {
      open = null;
      onChange(null);
    }
  });
  let stopped = false;
  return () => {
    if (stopped) return;
    stopped = true;
    off();
    hosts.set(w, Math.max(0, (hosts.get(w) ?? 1) - 1));
    // Nobody will answer once the host is gone.
    if (open) {
      const { requestId } = open;
      open = null;
      w.publish({ v: 1, type: 'asset.picked', requestId, asset: null });
    }
  };
}

/** Host side. Answers a request with the chosen asset, or null to cancel. */
export function answerPick(w: Bus, requestId: string, asset: Asset | null) {
  w.publish({ v: 1, type: 'asset.picked', requestId, asset });
}
