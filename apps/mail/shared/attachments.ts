import type { Asset, Integration } from '@suite/contracts';
import type { Documents, EngineEvent, Workspace } from '@suite/workspace';
import { listDriveAssets } from '../../drive/shared/export';
import { listPhotoAssets } from '../../photos/shared/export';
import { encodeText, matches } from './bytes';
import { MAX_INLINE_BYTES, cleanFileName, validHash, type Attachment } from './schema';

// Attachment bytes. A draft or letter stores only a reference (hash, size,
// name, MIME type) and the devices that hold the bytes. This device fetches
// missing bytes through `workspace.files` and checks length and SHA-256 again
// before showing or sending them: from a linked holder, or from another
// person's device that shared them with this one (a received letter's
// sender, see `inlineHashes`).

export const GROUP_LIMIT = 1024 * 1024;

export type Net = { address: string; devices: string[]; nearby: string[] };
export type Availability =
  | { state: 'local' }
  | { state: 'peer'; holder: string }
  | { state: 'transferring'; holder: string; waiting: boolean }
  | { state: 'unavailable'; reason: string; holders: string[] };

/** Plain words for a failed or impossible transfer. */
export function explain(reason: string) {
  switch (reason) {
    case 'declined':
      return 'The other device no longer has this file.';
    case 'timeout':
    case 'no_answer':
      return 'No answer from the device that holds this file.';
    case 'peer_gone':
      return 'The device holding this file disconnected.';
    case 'hash_mismatch':
    case 'damaged':
      return 'The bytes that arrived did not match. Try again.';
    case 'no_holder':
      return 'No device has these bytes. The copy that arrived did not match, so ask the sender to send it again.';
    case 'not_linked':
      return 'Only on a device that is not linked to this workspace. The sender’s device can share it when it is in reach.';
    case 'away':
      return 'Only on a device that is not connected right now.';
    case 'request_failed':
      return 'The request could not be sent. Check that both devices are connected.';
    default:
      return `The transfer failed (${reason}).`;
  }
}

/** Pure availability rule for one attachment, shared by both screens. */
export function availability(
  holders: string[],
  net: Net,
  local: boolean,
  pending?: { holder: string },
  failure?: string,
): Availability {
  if (local) return { state: 'local' };
  if (pending) return { state: 'transferring', holder: pending.holder, waiting: !net.nearby.includes(pending.holder) };
  const others = holders.filter((h) => h !== net.address);
  const linked = others.filter((h) => net.devices.includes(h));
  // Another person's device, such as a letter's sender, serves only what it shared with this one.
  const shared = others.filter((h) => !net.devices.includes(h));
  const near = [...linked, ...shared].filter((h) => net.nearby.includes(h));
  if (failure) return { state: 'unavailable', reason: explain(failure), holders: linked.length ? linked : shared };
  if (near.length) return { state: 'peer', holder: near[0] };
  if (!others.length) return { state: 'unavailable', reason: explain('no_holder'), holders: [] };
  if (!linked.length) return { state: 'unavailable', reason: explain('not_linked'), holders: [] };
  return { state: 'unavailable', reason: explain('away'), holders: linked };
}

export function describe(a: Availability, name: (address: string) => string) {
  switch (a.state) {
    case 'local':
      return 'On this device · verified';
    case 'peer':
      return `Missing here · available from ${name(a.holder)}`;
    case 'transferring':
      return a.waiting ? `Waiting for ${name(a.holder)}` : `Receiving from ${name(a.holder)}`;
    case 'unavailable':
      return `Missing · ${a.reason}`;
  }
}

type Pending = {
  holder: string;
  timer: ReturnType<typeof setTimeout>;
  waiters: { resolve: () => void; reject: (e: Error) => void }[];
};

/**
 * This device's view of attachment bytes: which hashes are cached and
 * verified, which are being fetched, and why a fetch failed.
 */
export class AttachmentBytes {
  private local = new Set<string>();
  private checked = new Set<string>();
  private pending = new Map<string, Pending>();
  private failures = new Map<string, string>();
  private listeners = new Set<() => void>();
  private off: (() => void) | null = null;
  private version = 0;

  constructor(
    private w: Workspace,
    private space: string,
    private options: { timeoutMs?: number; onSaved?: (hash: string) => void } = {},
  ) {}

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

  start() {
    this.off ??= this.w.onEvent(this.receive);
  }
  stop() {
    this.off?.();
    this.off = null;
    for (const [hash, p] of this.pending) {
      clearTimeout(p.timer);
      p.waiters.forEach((x) => x.reject(new Error('closed')));
      this.pending.delete(hash);
    }
  }

  private receive = (e: EngineEvent) => {
    if (typeof e.hash !== 'string') return;
    if (e.type === 'asset_saved' && e.space_id === this.space) void this.verify(e.hash);
    else if (e.type === 'data_attachment_unavailable') {
      const p = this.pending.get(e.hash);
      // A direct 1:1 fetch reports the peer's address as its space.
      if (p && (e.space_id === this.space || e.space_id === p.holder))
        this.fail(e.hash, typeof e.reason === 'string' ? e.reason : 'failed');
    }
  };

  private async verify(hash: string) {
    // The shared service checked the hash on arrival. Mail checks the cache again.
    const bytes = await this.w.files.read(hash).catch(() => null);
    if (!bytes) return;
    const p = this.pending.get(hash);
    const fresh = !this.local.has(hash);
    this.local.add(hash);
    this.checked.add(hash);
    this.failures.delete(hash);
    if (p) {
      clearTimeout(p.timer);
      this.pending.delete(hash);
      p.waiters.forEach((x) => x.resolve());
    }
    if (fresh) this.options.onSaved?.(hash);
    this.changed();
  }

  private fail(hash: string, reason: string) {
    const p = this.pending.get(hash);
    if (p) {
      clearTimeout(p.timer);
      this.pending.delete(hash);
      p.waiters.forEach((x) => x.reject(new Error(explain(reason))));
    }
    this.failures.set(hash, reason);
    this.changed();
  }

  isLocal = (hash: string) => this.local.has(hash);

  /** Looks in this device's cache once per hash and checks the bytes. */
  async check(ref: Attachment) {
    if (this.local.has(ref.hash)) return true;
    if (this.checked.has(ref.hash)) return false;
    this.checked.add(ref.hash);
    const bytes = await this.w.files.read(ref.hash).catch(() => null);
    if (bytes && (await matches(bytes, ref))) {
      this.local.add(ref.hash);
      this.changed();
      return true;
    }
    if (bytes) this.failures.set(ref.hash, 'damaged');
    this.changed();
    return false;
  }

  /** Marks bytes this device just stored, such as a local import. */
  markLocal(hash: string) {
    this.local.add(hash);
    this.checked.add(hash);
    this.failures.delete(hash);
    this.changed();
  }

  status(ref: Attachment, holders: string[]) {
    return availability(holders, this.w.snapshot(), this.local.has(ref.hash), this.pending.get(ref.hash), this.failures.get(ref.hash));
  }

  /** Fetches the bytes from a linked holder, nearby first. Resolves once cached and verified. */
  download(ref: Attachment, holders: string[]) {
    if (this.local.has(ref.hash)) return Promise.resolve();
    const existing = this.pending.get(ref.hash);
    if (existing) return new Promise<void>((resolve, reject) => existing.waiters.push({ resolve, reject }));
    const net = this.w.snapshot();
    const linked = holders.filter((h) => h !== net.address && net.devices.includes(h));
    const shared = holders.filter((h) => h !== net.address && !net.devices.includes(h));
    const near = (h: string) => net.nearby.includes(h);
    // Linked devices first; another person's device only for what it shared with this one.
    const holder = linked.find(near) ?? shared.find(near) ?? linked[0] ?? shared[0];
    if (!holder) {
      this.failures.set(ref.hash, 'no_holder');
      this.changed();
      return Promise.reject(new Error(explain('no_holder')));
    }
    const wait = this.options.timeoutMs ?? (ref.size > GROUP_LIMIT ? 60_000 : 20_000);
    return new Promise<void>((resolve, reject) => {
      this.pending.set(ref.hash, {
        holder,
        timer: setTimeout(() => this.fail(ref.hash, 'no_answer'), wait),
        waiters: [{ resolve, reject }],
      });
      this.failures.delete(ref.hash);
      this.changed();
      const fetch = net.devices.includes(holder)
        ? this.w.files.request(holder, ref.hash, ref.size)
        : this.w.files.requestShared(holder, ref.hash, ref.size);
      fetch.catch(() => this.fail(ref.hash, 'request_failed'));
    });
  }

  /** Verified bytes, or null when they are not on this device. Throws when damaged. */
  async read(ref: Attachment) {
    const bytes = await this.w.files.read(ref.hash);
    if (!bytes) {
      this.local.delete(ref.hash);
      this.changed();
      return null;
    }
    if (!(await matches(bytes, ref))) {
      this.local.delete(ref.hash);
      this.failures.set(ref.hash, 'damaged');
      this.changed();
      throw new Error(explain('damaged'));
    }
    if (!this.local.has(ref.hash)) this.markLocal(ref.hash);
    return bytes;
  }
}

// ---- Sending ------------------------------------------------------------------

/**
 * The attachments that travel inside the letter's encrypted message: in
 * order, while they fit in `MAX_INLINE_BYTES` together. The others travel by
 * reference. The sending device grants each recipient's address those hashes
 * (`workspace.files.share`), and the recipient fetches them from it over a
 * direct session (`requestShared`), up to the file service's 8 MiB per file.
 */
export function inlineHashes(attachments: Attachment[]) {
  const inline = new Set<string>();
  let total = 0;
  for (const a of attachments)
    if (total + a.size <= MAX_INLINE_BYTES) {
      inline.add(a.hash);
      total += a.size;
    }
  return inline;
}

// ---- Sources -------------------------------------------------------------------

/** An asset from the `asset.selected` contract, or null when it is not one Mail can use. */
export function fromSelected(event: Integration): Asset | null {
  if (event.type !== 'asset.selected' || event.v !== 1) return null;
  const a = event.asset;
  if (!validHash(a.hash) || !Number.isSafeInteger(a.size) || a.size < 1 || typeof a.holder !== 'string') return null;
  return { ...a, name: cleanFileName(a.name), mime: String(a.mime).slice(0, 100) };
}

/** Stores bytes from this device (a picked file or the example) and returns the asset. */
export async function importBytes(w: Workspace, bytes: Uint8Array, name: string, mime: string): Promise<Asset> {
  const saved = await w.files.put(bytes);
  return { hash: saved.hash, size: saved.size, holder: saved.holder, name: cleanFileName(name), mime };
}

/** A real, small, labelled example file, so attachments work before Drive or Photos are set up. */
export function exampleFile() {
  const body = [
    'Example attachment from Offline Mail.',
    '',
    'Itinerary',
    '09:00  Meet at the station',
    '12:30  Lunch by the river',
    '',
    'This file was made on this device to show how attachments travel.',
  ].join('\n');
  return { name: 'Example itinerary.txt', mime: 'text/plain', bytes: encodeText(body) };
}

export type Source = { asset: Asset; app: 'drive' | 'photos'; holders: string[] };

/**
 * Files Mail can attach, through Drive's and Photos' read-only exports
 * (`apps/drive/shared/export.ts`, `apps/photos/shared/export.ts`). A derived
 * view: nothing is stored or written. The holder is this device when it
 * recorded holding the bytes; Mail checks the cache before sending.
 */
export async function attachableFiles(data: Documents, space: string, net: Net): Promise<Source[]> {
  const [drive, photos] = await Promise.all([
    listDriveAssets(data, space, net).catch(() => []),
    listPhotoAssets(data, space, net).catch(() => []),
  ]);
  return [
    ...drive.map((d): Source => ({ app: 'drive', holders: d.holders, asset: { ...d.asset, name: cleanFileName(d.asset.name) } })),
    ...photos.map((p): Source => ({ app: 'photos', holders: p.holders, asset: { ...p.asset, name: cleanFileName(p.asset.name) } })),
  ];
}
