import { Files, type Storage } from './files';
import type { DataStore, EngineEvent } from '@offline-protocol/web';
import type { AppId, Integration } from '@suite/contracts';

export type Documents = Pick<
  DataStore,
  | 'listDocs'
  | 'listSpaces'
  | 'createDoc'
  | 'removeDoc'
  | 'deleteDoc'
  | 'mapGet'
  | 'mapSet'
  | 'mapDelete'
  | 'listPush'
  | 'listDelete'
  | 'listLength'
  | 'textValue'
  | 'textInsert'
  | 'textDelete'
  | 'counterIncrement'
  | 'counterValue'
  | 'docJson'
  | 'docSize'
  | 'flush'
  | 'flushAll'
  | 'fetchAttachment'
  | 'fetchAttachmentFrom'
  | 'declineAttachment'
>;
export type Snapshot = {
  address: string;
  space: string | null;
  devices: string[];
  nearby: string[];
  problem: string | null;
  joining: boolean;
};
type Listener = (event: EngineEvent) => void;
export interface Adapter {
  address: string;
  data: Documents;
  storage: Storage;
  personalSpaceId(): Promise<string | null>;
  listLinkedDevices(): Promise<string[]>;
  createPersonalSpace(): Promise<string>;
  issue(): Promise<string>;
  join(code: string): Promise<string>;
  unlink(address: string): Promise<void>;
  send(peer: string, content: string, ephemeral: boolean): Promise<string>;
  listen(fn: Listener): () => void;
  stop(): Promise<void>;
}
export type AppProps = { workspace: Workspace; appId: AppId; onClose: () => void };
export type { EngineEvent };
export const PAD = 'workspace.pad.v1';

export class Workspace {
  readonly data: Documents;
  readonly files: Files;
  private state: Snapshot;
  private listeners = new Set<() => void>();
  private events = new Set<Listener>();
  private integrations = new Set<(event: Integration) => void>();
  private detach: () => void;
  private generation = 0;
  private timer?: ReturnType<typeof setTimeout>;
  private constructor(private adapter: Adapter) {
    this.data = adapter.data;
    this.state = {
      address: adapter.address,
      space: null,
      devices: [],
      nearby: [],
      problem: null,
      joining: false,
    };
    this.files = new Files(adapter.storage, this.data, this.snapshot);
    this.detach = adapter.listen(this.receive);
  }
  static async open(adapter: Adapter) {
    const workspace = new Workspace(adapter);
    try {
      await workspace.refresh();
      return workspace;
    } catch (e) {
      await workspace.close();
      throw e;
    }
  }
  snapshot = () => this.state;
  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  };
  onEvent = (fn: Listener) => {
    this.events.add(fn);
    return () => {
      this.events.delete(fn);
    };
  };
  // In-process UI handoffs only. Durable views rebuild from source documents.
  onIntegration = (fn: (event: Integration) => void) => {
    this.integrations.add(fn);
    return () => {
      this.integrations.delete(fn);
    };
  };
  publish = (event: Integration) => this.integrations.forEach((fn) => fn(event));
  send = (peer: string, content: string, ephemeral = false) =>
    this.adapter.send(peer, content, ephemeral);
  private patch(changes: Partial<Snapshot>) {
    this.state = { ...this.state, ...changes };
    this.listeners.forEach((fn) => fn());
  }
  clearError = () => this.patch({ problem: null });
  report = (problem: string) => this.patch({ problem });
  private receive = (event: EngineEvent) => {
    const peer = event.peer_id;
    if (typeof peer === 'string') {
      if (event.type === 'neighbor_discovered')
        this.patch({ nearby: [...new Set([...this.state.nearby, peer])] });
      if (event.type === 'neighbor_lost')
        this.patch({ nearby: this.state.nearby.filter((a) => a !== peer) });
    }
    switch (event.type) {
      case 'data_attachment_requested':
      case 'data_attachment_received':
        void this.files
          .handle(event)
          .then((saved) => {
            if (saved) this.receive(saved);
          })
          .catch(() => this.report('Could not transfer a file.'));
        break;
      case 'device_linked':
      case 'device_unlinked':
        clearTimeout(this.timer);
        this.patch({ joining: false });
        void this.refresh().catch(() => this.report('Could not refresh linked devices.'));
        break;
      case 'device_link_refused':
        clearTimeout(this.timer);
        this.patch({
          joining: false,
          problem: 'Link refused. Check the other device and request a new code.',
        });
        break;
      case 'data_doc_size_warning':
        this.report('A document is nearing the storage limit.');
        break;
      case 'data_doc_unsyncable':
        this.report('A document is too large to sync. Split it into smaller sections.');
        break;
      case 'fatal':
        this.report('The local engine stopped. Reopen the workspace.');
        break;
    }
    this.events.forEach((fn) => fn(event));
  };
  async refresh() {
    const version = ++this.generation;
    const [space, devices] = await Promise.all([
      this.adapter.personalSpaceId(),
      this.adapter.listLinkedDevices(),
    ]);
    if (version === this.generation) this.patch({ space, devices });
  }
  async create() {
    await this.adapter.createPersonalSpace();
    await this.refresh();
  }
  async issue() {
    const code = await this.adapter.issue();
    await this.refresh();
    return code;
  }
  async join(code: string) {
    if (this.state.space || this.state.joining || !code.trim().startsWith('oplink1.'))
      throw Error('Cannot join with this code');
    this.patch({ joining: true, problem: null });
    this.timer = setTimeout(
      () => this.patch({ joining: false, problem: 'No reply. Reconnect and try the code again.' }),
      30000,
    );
    try {
      await this.adapter.join(code.trim());
    } catch (e) {
      clearTimeout(this.timer);
      this.patch({ joining: false });
      throw e;
    }
  }
  async unlink(address: string) {
    await this.adapter.unlink(address);
    await this.refresh();
  }
  async close() {
    clearTimeout(this.timer);
    this.generation++;
    this.detach();
    this.listeners.clear();
    this.events.clear();
    this.integrations.clear();
    try {
      await this.data.flushAll();
    } finally {
      await this.adapter.stop();
    }
  }
}

// A stale textarea must not overwrite a change that arrived while it was being edited.
export function textEdit(before: string, after: string) {
  const left = Array.from(before),
    right = Array.from(after);
  let start = 0,
    end = 0;
  while (start < left.length && left[start] === right[start]) start++;
  while (
    end < Math.min(left.length, right.length) - start &&
    left[left.length - end - 1] === right[right.length - end - 1]
  )
    end++;
  return {
    start,
    remove: left.length - start - end,
    insert: right.slice(start, right.length - end).join(''),
  };
}
export async function readPad(data: Documents, space: string) {
  return (await data.listDocs(space)).includes(PAD) ? data.textValue(space, PAD, 'body') : '';
}
export async function savePad(data: Documents, space: string, before: string, after: string) {
  if ((await readPad(data, space)) !== before) return false;
  const { start, remove, insert } = textEdit(before, after);
  if (remove) await data.textDelete(space, PAD, 'body', start, remove);
  if (insert) await data.textInsert(space, PAD, 'body', start, insert);
  await data.flush(space, PAD);
  return true;
}

// Portable helpers over `Documents`. They use only the shared methods, so they
// behave the same on web, macOS, iPhone, the fixture and real SDK replicas.

/**
 * Document names in `space` that start with `prefix`, sorted. Reading a
 * document that does not exist creates an empty local copy on the real SDK,
 * so list or check `hasDoc` before reading records you did not create.
 */
export async function listDocsByPrefix(data: Documents, space: string, prefix: string) {
  return (await data.listDocs(space)).filter((name) => name.startsWith(prefix)).sort();
}
/** Whether this device holds `docId`, without creating it as a read would. */
export async function hasDoc(data: Documents, space: string, docId: string) {
  return (await data.listDocs(space)).includes(docId);
}
async function collection(data: Documents, space: string, docId: string, name: string) {
  if (!(await hasDoc(data, space, docId))) return undefined;
  return ((await data.docJson(space, docId)) as Record<string, unknown>)[name];
}
/**
 * A map collection as plain values (the `docJson` form: ints and floats are
 * both numbers, bytes are number arrays, attachments keep their reference
 * fields). `{}` when the document or collection is absent. Use `mapGet` for
 * one typed value.
 */
export async function readMap(data: Documents, space: string, docId: string, name: string) {
  const value = await collection(data, space, docId, name);
  if (value === undefined) return {} as Record<string, unknown>;
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new TypeError(`${docId}/${name} is not a map`);
  return value as Record<string, unknown>;
}
/** A list collection's values in order, or `[]` when absent. */
export async function readList(data: Documents, space: string, docId: string, name: string) {
  const value = await collection(data, space, docId, name);
  if (value === undefined) return [] as unknown[];
  if (!Array.isArray(value)) throw new TypeError(`${docId}/${name} is not a list`);
  return value as unknown[];
}
/**
 * Turns a text collection from `before` into `after` with one character-offset
 * delete and insert, leaving concurrent edits elsewhere intact. Returns false
 * and changes nothing when the stored text is no longer `before`: rebase the
 * draft on the new text and try again. Does not flush.
 */
export async function applyTextEdit(
  data: Documents,
  space: string,
  docId: string,
  name: string,
  before: string,
  after: string,
) {
  const current = (await hasDoc(data, space, docId))
    ? await data.textValue(space, docId, name)
    : '';
  if (current !== before) return false;
  const { start, remove, insert } = textEdit(before, after);
  if (remove) await data.textDelete(space, docId, name, start, remove);
  if (insert) await data.textInsert(space, docId, name, start, insert);
  return true;
}

const DIGITS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
function midpoint(a: string, b: string | null): string {
  if (b !== null) {
    let n = 0;
    while ((a[n] ?? '0') === b[n]) n++;
    if (n > 0) return b.slice(0, n) + midpoint(a.slice(n), b.slice(n));
  }
  const low = a ? DIGITS.indexOf(a[0]) : 0;
  const high = b !== null ? DIGITS.indexOf(b[0]) : DIGITS.length;
  if (high - low > 1) return DIGITS[Math.round((low + high) / 2)];
  if (b !== null && b.length > 1) return b.slice(0, 1);
  return DIGITS[low] + midpoint(a.slice(1), null);
}
/**
 * A sort key strictly between `before` and `after` (either may be null for
 * the start or end), for ordering records in a map such as
 * `order[itemId] = key`. Keys compare with `<`. Two devices inserting at the
 * same place offline can produce the same key: sort by (key, id) so every
 * replica shows the same order, and move one item later if it matters.
 */
export function orderBetween(before?: string | null, after?: string | null) {
  for (const key of [before, after])
    if (key != null && (!/^[0-9A-Za-z]+$/.test(key) || key.endsWith('0')))
      throw Error('Invalid order key');
  if (before != null && after != null && before >= after) throw Error('Order keys out of order');
  return midpoint(before ?? '', after ?? null);
}
