import { fromByteArray, toByteArray } from 'base64-js';
import type { EngineEvent } from '@offline-protocol/web';
import type { Documents, Snapshot } from './index';

export interface Storage {
  hash(bytes: Uint8Array): Promise<string>;
  provide(space: string, peer: string, hash: string, bytes: Uint8Array): Promise<void>;
  read(key: string): Promise<Uint8Array | null>;
  write(key: string, bytes: Uint8Array): Promise<void>;
}
export { fromByteArray, toByteArray };
const groupLimit = 1024 * 1024;
const fileLimit = 8 * groupLimit;
const valid = (hash: string) => /^[0-9a-f]{64}$/.test(hash);

// A hash identifies bytes. Only the current personal space and its linked
// devices may request them, even if an unrelated peer knows the same hash.
export class Files {
  constructor(
    private storage: Storage,
    private data: Documents,
    private snapshot: () => Snapshot,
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
    const allowed = space && devices.includes(peer) && (scope === space || scope === peer);
    if (e.type === 'data_attachment_requested') {
      if (allowed) {
        try {
          const bytes = await this.storage.read(this.key(space, hash));
          if (
            bytes &&
            bytes.length <= (scope === space ? groupLimit : fileLimit) &&
            this.snapshot().space === space &&
            this.snapshot().devices.includes(peer)
          ) {
            await this.storage.provide(scope, peer, hash, bytes);
            return;
          }
        } catch {
          /* Still send a refusal on a cache miss or failed read. */
        }
      }
      await this.data.declineAttachment(scope, peer, hash);
    } else if (e.type === 'data_attachment_received' && allowed && typeof e.data === 'string') {
      if (e.data.length > 4 * Math.ceil(fileLimit / 3)) throw Error('Attachment too large');
      const bytes = toByteArray(e.data);
      if (!bytes.length || bytes.length > fileLimit || (await this.storage.hash(bytes)) !== hash)
        throw Error('Invalid attachment');
      await this.storage.write(this.key(space, hash), bytes);
      return { type: 'asset_saved', space_id: space, hash };
    }
  }
}
