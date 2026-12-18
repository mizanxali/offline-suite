import { fromByteArray, toByteArray } from 'base64-js';
import type { EngineEvent } from '@offline-protocol/web';
import type { Documents, Snapshot } from './index';

export interface Storage {
  hash(bytes: Uint8Array): Promise<string>;
  provide(space: string, peer: string, hash: string, bytes: Uint8Array): Promise<void>;
  read(key: string): Promise<Uint8Array | null>;
  write(key: string, bytes: Uint8Array): Promise<void>;
  /** Whether `key` is cached, without reading its bytes. */
  has(key: string): Promise<boolean>;
  /** Drops `key` from the cache. Removing a missing key is not an error. */
  remove(key: string): Promise<void>;
}
export { fromByteArray, toByteArray };
const groupLimit = 1024 * 1024;
const fileLimit = 8 * groupLimit;
const valid = (hash: string) => /^[0-9a-f]{64}$/.test(hash);
const peerAddress = (v: unknown): v is string => typeof v === 'string' && /^off1[0-9a-z]{8,100}$/.test(v);
const groupSpace = (v: unknown): v is string =>
  typeof v === 'string' && /^group:[a-zA-Z0-9-]{1,100}$/.test(v);

/** Members of a group space this device holds, or null when it holds none. */
export type Members = (space: string) => Promise<string[] | null>;

/** Personal-space documents that record what this person shares, one per peer or group space. */
export const SHARE_PREFIX = 'workspace.share.';
const shareDoc = (scope: string) => SHARE_PREFIX + scope.replace(':', '.');
const GRANTS = 'hashes';
/** A received blob from outside the personal space is kept only if asked for within this time. */
const askedFor = 15 * 60 * 1000;

// A hash identifies bytes, but knowing it grants nothing. A device serves
// cached bytes to:
//   - its own linked devices, in the personal space or their direct sessions;
//   - another person's device (a peer address), over a direct session, for
//     hashes this person explicitly shared with that address (`share`);
//   - members of a group space, in that space or a direct session, for hashes
//     this person explicitly shared into that space.
// Grants live in this person's personal space, so they survive restarts,
// reach their other devices and are withdrawn everywhere by `unshare`.
// Received bytes from outside the personal space are kept only when this
// device asked that peer for that hash (`requestShared`), and every received
// blob must hash to its name.
export class Files {
  private asked = new Map<string, number>();
  constructor(
    private storage: Storage,
    private data: Documents,
    private snapshot: () => Snapshot,
    private members: Members = async () => null,
  ) {}
  private key(space: string, hash: string) {
    if (!valid(hash) || !/^group:[a-zA-Z0-9-]+$/.test(space)) throw Error('Invalid asset key');
    return space.slice(6) + '-' + hash;
  }
  private space() {
    const { space } = this.snapshot();
    if (!space) throw Error('Link or create a workspace first');
    return space;
  }
  async put(bytes: Uint8Array) {
    const space = this.space();
    if (!bytes.length || bytes.length > fileLimit)
      throw Error('Choose a nonempty file up to 8 MiB');
    const copy = Uint8Array.from(bytes);
    const hash = await this.storage.hash(copy);
    await this.storage.write(this.key(space, hash), copy);
    return { hash, size: copy.length, holder: this.snapshot().address };
  }
  read(hash: string) {
    return this.storage.read(this.key(this.space(), hash));
  }
  /** Whether this device caches the bytes, without reading them. Not a hash check: `read` and verify before trusting them. */
  has(hash: string) {
    return this.storage.has(this.key(this.space(), hash));
  }
  /**
   * Drops the cached bytes on this device only. References, holder records
   * and grants are the app's to update; peers that ask afterwards are declined.
   */
  evict(hash: string) {
    return this.storage.remove(this.key(this.space(), hash));
  }
  async request(holder: string, hash: string, size: number) {
    const space = this.space(),
      state = this.snapshot();
    if (!valid(hash) || !state.devices.includes(holder) || holder === state.address)
      throw Error('Invalid asset or holder');
    if (!Number.isSafeInteger(size) || size < 1 || size > fileLimit)
      throw Error('Unsupported size');
    if (size > groupLimit) await this.data.fetchAttachment(holder, hash);
    else await this.data.fetchAttachmentFrom(space, holder, hash);
  }

  // ---- Sharing beyond this person's own devices ----------------------------

  private scope(scope: string) {
    const space = this.space(),
      { address } = this.snapshot();
    if (scope === space || scope === address || !(peerAddress(scope) || groupSpace(scope)))
      throw Error('Share with another device address or a group space');
    return space;
  }
  /**
   * Lets `scope` fetch the bytes named `hash` from any of this person's
   * devices that hold them. `scope` is another person's device address (they
   * fetch over a direct session) or a group space (its current members fetch
   * in that space, or over a direct session above 1 MiB). Linked devices
   * need no grant. Persists and replicates to this person's devices.
   */
  async share(scope: string, hash: string) {
    const space = this.scope(scope);
    if (!valid(hash)) throw Error('Invalid asset');
    if (await this.granted(space, scope, hash)) return;
    const doc = shareDoc(scope);
    await this.data.mapSet(space, doc, GRANTS, hash, { kind: 'int', value: Date.now() });
    await this.data.flush(space, doc);
  }
  /** Withdraws a grant. Transfers already under way may still finish. */
  async unshare(scope: string, hash: string) {
    const space = this.scope(scope);
    const doc = shareDoc(scope);
    if (!valid(hash) || !(await this.data.listDocs(space)).includes(doc)) return;
    await this.data.mapDelete(space, doc, GRANTS, hash);
    await this.data.flush(space, doc);
  }
  /** The hashes this person shares with `scope`, sorted. */
  async shared(scope: string) {
    const space = this.scope(scope);
    const doc = shareDoc(scope);
    if (!(await this.data.listDocs(space)).includes(doc)) return [];
    const json = (await this.data.docJson(space, doc)) as Record<string, unknown>;
    const grants = json[GRANTS];
    return grants && typeof grants === 'object' ? Object.keys(grants).filter(valid).sort() : [];
  }
  private async granted(space: string, scope: string, hash: string) {
    const doc = shareDoc(scope);
    if (!(await this.data.listDocs(space)).includes(doc)) return false;
    return (await this.data.mapGet(space, doc, GRANTS, hash)) !== null;
  }
  /** Whether `peer` is a current member of a group space this person shared `hash` into. */
  private async viaGroup(space: string, peer: string, hash: string) {
    const prefix = SHARE_PREFIX + 'group.';
    for (const doc of await this.data.listDocs(space)) {
      if (!doc.startsWith(prefix)) continue;
      const group = 'group:' + doc.slice(prefix.length);
      if (!groupSpace(group) || !(await this.granted(space, group, hash))) continue;
      if ((await this.members(group))?.includes(peer)) return true;
    }
    return false;
  }
  /**
   * Fetches bytes another person shared with this device. Without `space`,
   * asks `holder` over a direct session. With a group space this device is
   * in, asks a member there (above 1 MiB, over a direct session). Listen for
   * `asset_saved` or `data_attachment_unavailable` as with `request`. The
   * bytes are kept only if they arrive from `holder` within 15 minutes and
   * hash to `hash`. A linked holder without `space` uses `request`.
   */
  async requestShared(holder: string, hash: string, size: number, space?: string) {
    const own = this.space(),
      state = this.snapshot();
    if (!valid(hash) || !peerAddress(holder) || holder === state.address)
      throw Error('Invalid asset or holder');
    if (!Number.isSafeInteger(size) || size < 1 || size > fileLimit)
      throw Error('Unsupported size');
    if (space === undefined && state.devices.includes(holder))
      return this.request(holder, hash, size);
    let scope = holder;
    if (space !== undefined) {
      if (!groupSpace(space) || space === own) throw Error('Not a shared group space');
      const members = await this.members(space);
      if (!members?.includes(state.address)) throw Error('This device is not in that space');
      if (!members.includes(holder)) throw Error('That device is not in this space');
      if (size <= groupLimit) scope = space;
    }
    this.ask(scope, holder, hash);
    try {
      if (scope === holder) await this.data.fetchAttachment(holder, hash);
      else await this.data.fetchAttachmentFrom(scope, holder, hash);
    } catch (e) {
      this.asked.delete(`${scope} ${holder} ${hash}`);
      throw e;
    }
  }
  private ask(scope: string, peer: string, hash: string) {
    const now = Date.now();
    for (const [k, t] of this.asked) if (t < now) this.asked.delete(k);
    if (this.asked.size >= 256) this.asked.delete(this.asked.keys().next().value!);
    this.asked.set(`${scope} ${peer} ${hash}`, now + askedFor);
  }
  private wasAsked(scope: string, peer: string, hash: string) {
    const k = `${scope} ${peer} ${hash}`,
      t = this.asked.get(k);
    return t !== undefined && t >= Date.now();
  }

  /** The most this device serves `peer` in `scope`, or 0 to decline. */
  private async allowance(space: string, scope: string, peer: string, hash: string) {
    const { devices } = this.snapshot();
    if (devices.includes(peer) && (scope === space || scope === peer))
      return scope === space ? groupLimit : fileLimit;
    if (scope === peer && peerAddress(peer))
      return (await this.granted(space, peer, hash)) || (await this.viaGroup(space, peer, hash))
        ? fileLimit
        : 0;
    if (groupSpace(scope) && scope !== space && (await this.granted(space, scope, hash)))
      return (await this.members(scope))?.includes(peer) ? groupLimit : 0;
    return 0;
  }

  async handle(e: EngineEvent) {
    const { space_id: scope, peer_id: peer, hash } = e;
    if (
      typeof scope !== 'string' ||
      typeof peer !== 'string' ||
      typeof hash !== 'string' ||
      !valid(hash)
    )
      return;
    const { space, devices } = this.snapshot();
    const linked = space && devices.includes(peer) && (scope === space || scope === peer);
    if (e.type === 'data_attachment_requested') {
      try {
        const limit = space ? await this.allowance(space, scope, peer, hash) : 0;
        const bytes = limit ? await this.storage.read(this.key(space!, hash)) : null;
        // The roster may have changed during the read: an unlinked device loses access.
        const now = this.snapshot();
        if (
          bytes &&
          bytes.length <= limit &&
          now.space === space &&
          (!linked || now.devices.includes(peer))
        ) {
          await this.storage.provide(scope, peer, hash, bytes);
          return;
        }
      } catch {
        /* Still send a refusal on a cache miss or failed read. */
      }
      await this.data.declineAttachment(scope, peer, hash);
    } else if (e.type === 'data_attachment_unavailable') {
      this.asked.delete(`${scope} ${peer} ${hash}`);
    } else if (e.type === 'data_attachment_received' && typeof e.data === 'string' && space) {
      const asked = !linked && this.wasAsked(scope, peer, hash);
      if (!linked && !asked) return;
      if (e.data.length > 4 * Math.ceil(fileLimit / 3)) throw Error('Attachment too large');
      const bytes = toByteArray(e.data);
      if (!bytes.length || bytes.length > fileLimit || (await this.storage.hash(bytes)) !== hash)
        throw Error('Invalid attachment');
      await this.storage.write(this.key(space, hash), bytes);
      if (asked) this.asked.delete(`${scope} ${peer} ${hash}`);
      return { type: 'asset_saved', space_id: space, hash, peer_id: peer };
    }
  }
}
