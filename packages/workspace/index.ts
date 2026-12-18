import { Files, type Storage } from './files';
import { DEVICES_DOC, forgetDevice, publishDevice, readDevices, type DeviceInfo } from './devices';
import { Inbox, type InboxPolicy, type MessageHandler } from './inbox';
import type { DataStore, EngineEvent } from '@offline-protocol/web';
import { apps, inboxPolicies, type AppId, type Integration } from '@suite/contracts';

export {
  INBOX_LIMITS,
  INBOX_SPACE,
  routeMessage,
  type AppMessage,
  type InboxPolicy,
  type InboxStatus,
  type MessageHandler,
} from './inbox';
export {
  DEVICES_DOC,
  deviceLabel,
  parseDevice,
  readDevices,
  type DeviceInfo,
  type DeviceKind,
} from './devices';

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
  /** Brand and model each linked device published, by address (see `describe`). */
  deviceInfo: Record<string, DeviceInfo>;
  problem: string | null;
  joining: boolean;
};
type Listener = (event: EngineEvent) => void;
/** A group space this device is a member of. `id` is also its data space. */
export type SpaceInfo = { id: string; name: string | null; members: string[] };
/** The SDK's groups, which are also data spaces. */
export interface Groups {
  /** Creates a group this device administers and returns its id (`group:…`). */
  create(name: string): Promise<string>;
  invite(space: string, peer: string): Promise<void>;
  remove(space: string, peer: string): Promise<void>;
  /** Members of a group this device holds, or null. */
  info(space: string): Promise<SpaceInfo | null>;
  /** Candidate group ids. The workspace keeps only those `info` answers for. */
  list(): Promise<string[]>;
  /** Starts a secure session so the peer's key package arrives for an invite. */
  connect(peer: string): Promise<void>;
}
export interface Adapter {
  address: string;
  data: Documents;
  storage: Storage;
  groups: Groups;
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
/** Written by `createSpace` in each group space: map `meta` with the space's `name`. */
export const SPACE_DOC = 'workspace.space.v1';

export class Workspace {
  readonly data: Documents;
  readonly files: Files;
  /** Durable per-app message inbox. Most apps only need `onMessage`. */
  readonly inbox: Inbox;
  private state: Snapshot;
  private listeners = new Set<() => void>();
  private events = new Set<Listener>();
  private integrations = new Set<(event: Integration) => void>();
  private detach: () => void;
  private generation = 0;
  private self: DeviceInfo | null = null;
  private infoVersion = 0;
  private closed = false;
  private timer?: ReturnType<typeof setTimeout>;
  private budget: {
    state: DocumentBudget['state'];
    at: number;
    timer?: ReturnType<typeof setTimeout>;
  } = {
    state: 'ok',
    at: 0,
  };
  private constructor(private adapter: Adapter) {
    this.data = adapter.data;
    this.state = {
      address: adapter.address,
      space: null,
      devices: [],
      nearby: [],
      deviceInfo: {},
      problem: null,
      joining: false,
    };
    this.files = new Files(adapter.storage, this.data, this.snapshot, async (space) =>
      space === this.state.space ? null : ((await adapter.groups.info(space))?.members ?? null),
    );
    // Before listening: an adapter may replay early events synchronously.
    this.inbox = new Inbox(this.data, (problem) => this.report(problem));
    // Hold each app's durable messages from the first start, before the app is ever opened here.
    for (const [app, policy] of Object.entries(inboxPolicies))
      void this.inbox.register(app as AppId, policy);
    this.detach = adapter.listen(this.receive);
  }
  static async open(adapter: Adapter) {
    const workspace = new Workspace(adapter);
    try {
      await workspace.refresh();
      // Held messages loaded and startup opt-ins saved before any app attaches.
      await workspace.inbox.idle();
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
  /**
   * This app's tagged messages only (`{ app, type }` JSON objects), from the
   * SDK-authenticated sender. With `policy`, the workspace also holds the
   * listed packet types on this device while no handler is attached (the app
   * is closed) and replays them, oldest first, when one attaches. The opt-in
   * is saved and survives restarts. `onEvent` still sees every event.
   */
  onMessage = (app: AppId, handler: MessageHandler, policy?: InboxPolicy | null) =>
    this.inbox.subscribe(app, handler, policy);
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
      case 'data_attachment_unavailable':
        void this.files.handle(event).catch(() => {});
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
      case 'data_changed':
        if (event.space_id === this.state.space) {
          this.checkBudget();
          if (event.doc_id === DEVICES_DOC) void this.loadDevices();
        }
        break;
      case 'data_doc_removed':
        if (event.space_id === this.state.space && event.doc_id === DEVICES_DOC)
          void this.loadDevices();
        break;
      case 'data_doc_unsyncable':
        this.report('A document is too large to sync. Split it into smaller sections.');
        break;
      case 'fatal':
        this.report('The local engine stopped. Reopen the workspace.');
        break;
    }
    this.inbox.receive(event);
    this.events.forEach((fn) => fn(event));
  };
  async refresh() {
    const version = ++this.generation;
    const [space, devices] = await Promise.all([
      this.adapter.personalSpaceId(),
      this.adapter.listLinkedDevices(),
    ]);
    if (version === this.generation) this.patch({ space, devices });
    this.checkBudget();
    void this.announce();
  }
  /**
   * Publishes this device's brand and model to its linked devices. Clients
   * call it once at startup; the entry is written when a personal space exists
   * (now or after creating or joining one) and only when it changed.
   */
  describe(info: DeviceInfo) {
    this.self = info;
    void this.announce();
  }
  private async announce() {
    const space = this.state.space;
    if (!space || this.closed) return;
    try {
      if (this.self) await publishDevice(this.data, space, this.state.address, this.self);
    } catch {
      // Naming is cosmetic: devices still list by address.
    }
    await this.loadDevices();
  }
  private async loadDevices() {
    const space = this.state.space,
      version = ++this.infoVersion;
    if (!space || this.closed) return;
    try {
      const deviceInfo = await readDevices(this.data, space);
      if (version === this.infoVersion && space === this.state.space && !this.closed)
        this.patch({ deviceInfo });
    } catch {
      // Keep the last names shown.
    }
  }
  /**
   * Warns through `problem` when the personal space nears the SDK's document
   * ceiling, at most once a minute and once per level, since past it new
   * records from other devices silently stop arriving here.
   */
  private checkBudget() {
    const b = this.budget;
    if (b.timer || this.closed) return;
    b.timer = setTimeout(
      () => {
        b.timer = undefined;
        b.at = Date.now();
        const space = this.state.space;
        if (!space) return;
        void documentBudget(this.data, space)
          .then(({ state, total, limit, byApp }) => {
            if (state === b.state || space !== this.state.space) return;
            b.state = state;
            if (state === 'ok') return;
            const [top] = Object.entries(byApp).sort((x, y) => y[1] - x[1]);
            const most = top
              ? `, most from ${apps.find((a) => a[0] === top[0])?.[1] ?? top[0]}`
              : '';
            this.report(
              state === 'full'
                ? `This workspace has reached its ${limit}-document limit${most}. New items from other devices no longer arrive here. Delete old items to make room.`
                : `This workspace holds ${total} of ${limit} documents${most}. Delete old items before it fills up.`,
            );
          })
          .catch(() => {});
      },
      Math.max(0, b.at + 60_000 - Date.now()),
    );
    (b.timer as { unref?: () => void }).unref?.();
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
    const space = this.state.space;
    if (space) await forgetDevice(this.data, space, address).catch(() => {});
    await this.refresh();
  }

  // Group spaces: sharing with people beyond this person's own devices. A
  // group is an MLS group whose id is also a data space, so `data` calls take
  // it like the personal space. Only its creator (the admin) invites and removes.
  private groupSpace(space: string) {
    if (!/^group:[a-zA-Z0-9-]{1,100}$/.test(space) || space === this.state.space)
      throw Error('Not a shared space. Your own devices join with a link code.');
  }
  /** Creates a group space this device administers and returns its id. */
  async createSpace(name: string) {
    const label = name.trim();
    if (!label || label.length > 100) throw Error('Name the space in up to 100 characters');
    const id = await this.adapter.groups.create(label);
    // A document makes the space listable on every member and carries its name.
    await this.data.mapSet(id, SPACE_DOC, 'meta', 'name', { kind: 'text', value: label });
    await this.data.flush(id, SPACE_DOC);
    return id;
  }
  /**
   * Adds another person's device to a group space this device administers.
   * The SDK needs the peer's key package, which arrives over a secure session
   * once the peer is in reach, so this retries until `timeoutMs`.
   */
  async invite(space: string, peer: string, timeoutMs = 20000) {
    this.groupSpace(space);
    if (!/^off1[0-9a-z]{8,100}$/.test(peer) || peer === this.state.address)
      throw Error('Invite another device by its address');
    const deadline = Date.now() + timeoutMs;
    for (let attempt = 0; ; attempt++) {
      try {
        await this.adapter.groups.invite(space, peer);
        return;
      } catch (e) {
        if (!/key ?package/i.test(String(e)) || Date.now() > deadline) throw e;
        if (!attempt) await this.adapter.groups.connect(peer).catch(() => {});
        await new Promise((r) => setTimeout(r, 500));
      }
    }
  }
  /** Current members of a group space this device is in, or null. */
  async members(space: string) {
    return (await this.adapter.groups.info(space))?.members ?? null;
  }
  /** Removes a member. They keep documents they hold and get no later edits or files. */
  async removeMember(space: string, peer: string) {
    this.groupSpace(space);
    await this.adapter.groups.remove(space, peer);
  }
  /** Group spaces this device is a member of, sorted by id. Excludes the personal space. */
  async spaces(): Promise<SpaceInfo[]> {
    const ids = new Set([...(await this.adapter.groups.list()), ...(await this.data.listSpaces())]);
    const out: SpaceInfo[] = [];
    for (const id of [...ids].sort()) {
      if (!id.startsWith('group:') || id === this.state.space) continue;
      const info = await this.adapter.groups.info(id).catch(() => null);
      if (info?.members.includes(this.state.address)) out.push(info);
    }
    return out;
  }
  async close() {
    this.closed = true;
    clearTimeout(this.timer);
    clearTimeout(this.budget.timer);
    this.budget.timer = undefined;
    this.generation++;
    this.detach();
    await this.inbox.close();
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

/**
 * The SDK's document ceiling for one space on one device
 * (`MAX_DOCS_PER_SPACE` in the SDK's `protocol/data_sync.rs`). A device
 * accepts a new document name from a peer only while the documents it holds
 * in that space, plus the removed names it remembers, number fewer than this.
 * Past it, new documents offered by peers are ignored (a warning in the
 * engine log, no event) while the space keeps working. Creating documents
 * locally is never refused, but a document created past a peer's ceiling
 * does not reach that peer. The count is shared by every app in the space.
 */
export const SPACE_DOC_LIMIT = 1024;
export type DocumentBudget = {
  space: string;
  /** Documents this device lists in the space. */
  total: number;
  limit: typeof SPACE_DOC_LIMIT;
  remaining: number;
  /** Document count by name prefix before the first dot, for example `keep`. */
  byApp: Record<string, number>;
  /** `warning` from `warnAt` of the limit, `full` at the limit. */
  state: 'ok' | 'warning' | 'full';
};
/**
 * Counts this device's documents in `space` per app prefix against
 * `SPACE_DOC_LIMIT`. Removed documents leave a record that counts against the
 * ceiling for the life of the space but is not listed, so `total` is a lower
 * bound after removals: warn early.
 */
export async function documentBudget(
  data: Documents,
  space: string,
  { warnAt = 0.8 }: { warnAt?: number } = {},
): Promise<DocumentBudget> {
  const names = await data.listDocs(space);
  const byApp: Record<string, number> = {};
  for (const name of names) {
    const app = name.split('.')[0];
    byApp[app] = (byApp[app] ?? 0) + 1;
  }
  const total = names.length;
  return {
    space,
    total,
    limit: SPACE_DOC_LIMIT,
    remaining: Math.max(0, SPACE_DOC_LIMIT - total),
    byApp,
    state: total >= SPACE_DOC_LIMIT ? 'full' : total >= SPACE_DOC_LIMIT * warnAt ? 'warning' : 'ok',
  };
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
