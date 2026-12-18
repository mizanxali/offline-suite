// Real SDK replicas for Node tests. Each replica runs the Offline Protocol
// engine itself (the web binding's WebAssembly module, the same code the
// browser worker runs) behind a real `Workspace`. Replicas exchange the
// engine's own link bytes over in-memory links that a test can cut and
// restore, so merges, MLS group membership, device linking and durable
// restarts are the SDK's, not a model of them.
//
// Not covered: real carriers (Bonjour, WebRTC, BroadcastChannel), wall-clock
// latency, the Python and React Native bindings and platform storage. Asset
// bytes live in memory per replica and survive `restart`. Group spaces use the
// engine's own MLS groups, as the browser worker does.
import {
  closeSync,
  existsSync,
  fstatSync,
  fsyncSync,
  ftruncateSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  rmSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { APP_LABEL } from '@suite/contracts';
import { Workspace, type Adapter, type Documents, type EngineEvent } from './index';
import type { Storage } from './files';

export type ReplicaOptions = {
  /** How many replicas to start. Default 2. */
  count?: number;
  /** Profile names, used in errors. Default `replica-0`, `replica-1`, … */
  names?: string[];
  /** Keep identity and documents in files so `restart` works. Default false. */
  durable?: boolean;
  /** Directory for durable files. Default a temporary directory that `close` removes. */
  dir?: string;
  /** Link every replica into replica 0's personal space before returning. Default true. */
  link?: boolean;
  /** Engine tick interval in ms. The browser worker uses 100. Default 10. */
  tickMs?: number;
  /** Default timeout for `converge`, `waitFor` and linking, in ms. Default 10000. */
  timeoutMs?: number;
};

export interface Replicas {
  /** One workspace per replica. `restart` replaces its entry. */
  readonly workspaces: Workspace[];
  /** Device addresses, in replica order. Stable across durable restarts. */
  readonly addresses: string[];
  /** The shared personal space, or null when created with `link: false`. */
  readonly space: string | null;
  /** Cut every link of one replica. Its local edits continue and queue. */
  offline(replica: number | Workspace): void;
  /** Reconnect a replica to every other online replica. */
  online(replica: number | Workspace): void;
  isOnline(replica: number | Workspace): boolean;
  /**
   * Wait until every online replica holds the same documents with identical
   * `docJson` in `space`, optionally only names starting with `prefix`.
   * Documents compare canonically: object keys in any order are equal.
   * `among` limits the comparison to some replicas, such as one person's
   * devices when each person has their own space.
   * Never flushes: unflushed edits do not replicate, so a missing flush times out.
   */
  converge(options?: {
    prefix?: string;
    space?: string;
    timeoutMs?: number;
    among?: (number | Workspace)[];
  }): Promise<void>;
  /** Let the engines run for `ms` (default 200), for asserting that nothing arrives. */
  settle(ms?: number): Promise<void>;
  /** Poll until `check` is true while the engines run. */
  waitFor(
    check: () => boolean | Promise<boolean>,
    label?: string,
    timeoutMs?: number,
  ): Promise<void>;
  /** Close a durable replica's workspace (flushing it) and reopen it from its files. */
  restart(replica: number | Workspace): Promise<Workspace>;
  /** Close every workspace and remove temporary files. */
  close(): Promise<void>;
}

type Frame = { link: number; data: Uint8Array; free(): void };
type Handle = {
  read(b: Uint8Array, o?: { at?: number }): number;
  write(b: Uint8Array, o?: { at?: number }): number;
  truncate(n: number): void;
  getSize(): number;
  flush(): void;
  close(): void;
};
interface Engine {
  initialize(): string;
  initializeDurable(key: Uint8Array, a: Handle, b: Handle, c: Handle, d: Handle): string;
  start(): void;
  stop(): void;
  free(): void;
  process(): void;
  openLink(): number;
  closeLink(link: number): void;
  linkReceived(link: number, bytes: Uint8Array): string | undefined;
  nextOutbound(): Frame | undefined;
  nextClosed(): number | undefined;
  pollEvent(): string | undefined;
  personalSpaceId(): string | undefined;
  listLinkedDevices(): string;
  createPersonalSpace(): string;
  createDeviceLinkCode(ttl?: number): string;
  linkDeviceWithCode(code: string): string;
  unlinkDevice(address: string): void;
  sendMessage(to: string, content: string, ephemeral: boolean): string;
  establishSecureSession(peer: string): string;
  createGroup(name: string): string;
  inviteToGroup(group: string, member: string): void;
  removeFromGroup(group: string, member: string): void;
  groupInfo(group: string): string | undefined;
  dataCreateDoc(s: string, d: string): void;
  dataDeleteDoc(s: string, d: string): void;
  dataRemoveDoc(s: string, d: string): void;
  dataListDocs(s: string): string;
  dataListSpaces(): string;
  dataMapSet(s: string, d: string, c: string, k: string, json: string): void;
  dataMapDelete(s: string, d: string, c: string, k: string): void;
  dataMapGetJson(s: string, d: string, c: string, k: string): string | undefined;
  dataListPush(s: string, d: string, c: string, json: string): void;
  dataListDelete(s: string, d: string, c: string, index: number, count: number): void;
  dataListLen(s: string, d: string, c: string): number;
  dataTextInsert(s: string, d: string, c: string, pos: number, text: string): void;
  dataTextDelete(s: string, d: string, c: string, pos: number, count: number): void;
  dataTextValue(s: string, d: string, c: string): string;
  dataCounterIncrement(s: string, d: string, c: string, n: number): void;
  dataCounterValue(s: string, d: string, c: string): number;
  dataDocJson(s: string, d: string): string;
  dataDocSize(s: string, d: string): number;
  dataFlush(s: string, d: string): void;
  dataFlushAll(): void;
  dataFetchAttachment(s: string, hash: string): void;
  dataFetchAttachmentFrom(s: string, peer: string, hash: string): void;
  dataProvideAttachment(s: string, peer: string, hash: string, bytes: Uint8Array): void;
  dataDeclineAttachment(s: string, peer: string, hash: string): void;
}
type Module = {
  initSync(input: { module: Uint8Array }): unknown;
  dataAttachmentHash(bytes: Uint8Array): string;
  WebEngine: {
    withOptions(
      app: string,
      profile: string,
      nostr: boolean,
      coldContact: boolean,
      usernames: boolean,
      ble: boolean,
    ): Engine;
  };
};

let loaded: Promise<Module> | undefined;
/** Loads the sibling SDK's web binding once per process. */
function load() {
  loaded ??= (async () => {
    const pkg = join(
      dirname(createRequire(import.meta.url).resolve('@offline-protocol/web/package.json')),
      'pkg',
    );
    const mod = (await import(pathToFileURL(join(pkg, 'offline_protocol_web.js')).href)) as Module;
    mod.initSync({ module: readFileSync(join(pkg, 'offline_protocol_web_bg.wasm')) });
    return mod;
  })();
  return loaded;
}

// The browser's OPFS sync access handle, over a plain file.
class FileHandle implements Handle {
  private fd: number;
  constructor(path: string) {
    if (!existsSync(path)) writeFileSync(path, new Uint8Array());
    this.fd = openSync(path, 'r+');
  }
  read(b: Uint8Array, o?: { at?: number }) {
    return readSync(this.fd, b, 0, b.length, o?.at ?? 0);
  }
  write(b: Uint8Array, o?: { at?: number }) {
    return writeSync(this.fd, b, 0, b.length, o?.at ?? 0);
  }
  truncate(n: number) {
    ftruncateSync(this.fd, n);
  }
  getSize() {
    return fstatSync(this.fd).size;
  }
  flush() {
    fsyncSync(this.fd);
  }
  close() {
    if (this.fd < 0) return;
    closeSync(this.fd);
    this.fd = -1;
  }
}

// The same argument checks as the browser worker: wasm-bindgen would read
// undefined as 0 and replicate a wrong edit without an error.
function position(name: string, value: number) {
  if (!Number.isInteger(value) || value < 0 || value > 0xffffffff)
    throw new TypeError(`${name} must be an integer from 0 to ${0xffffffff}, not ${value}`);
  return value;
}
function valueJson(value: unknown) {
  return JSON.stringify(value, (_, v) => {
    if (v instanceof ArrayBuffer) return Array.from(new Uint8Array(v));
    if (ArrayBuffer.isView(v))
      return Array.from(new Uint8Array(v.buffer, v.byteOffset, v.byteLength));
    return v;
  });
}
/**
 * JSON with object keys sorted at every depth. Two replicas can hold the same
 * document with its collections or map keys in a different order (a removed
 * document revived by a concurrent edit does this), and that is still the
 * same document. Array order is kept: list order is content.
 */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_, v) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, (v as Record<string, unknown>)[k]]))
      : v,
  );
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const trapped = (e: unknown) => e instanceof WebAssembly.RuntimeError;

type Route = { peer: Replica; link: number };
class Replica {
  engine!: Engine;
  address = '';
  workspace!: Workspace;
  running = false;
  online = true;
  routes = new Map<number, Route>();
  listeners = new Set<(e: EngineEvent) => void>();
  assets = new Map<string, Uint8Array>();
  handles: FileHandle[] = [];
  constructor(
    readonly net: Network,
    readonly name: string,
    readonly dir: string | null,
  ) {}

  open(mod: Module) {
    const engine = mod.WebEngine.withOptions(APP_LABEL, this.name, false, true, false, false);
    try {
      if (this.dir) {
        mkdirSync(this.dir, { recursive: true });
        const keyFile = join(this.dir, 'store-key');
        if (!existsSync(keyFile)) writeFileSync(keyFile, randomBytes(32));
        this.handles = ['mls.0', 'mls.1', 'state.0', 'state.1'].map(
          (f) => new FileHandle(join(this.dir!, f)),
        );
        const [a, b, c, d] = this.handles;
        this.address = engine.initializeDurable(new Uint8Array(readFileSync(keyFile)), a, b, c, d);
      } else this.address = engine.initialize();
      engine.start();
    } catch (e) {
      this.handles.forEach((h) => h.close());
      throw e;
    }
    this.engine = engine;
    this.running = true;
  }

  /** Runs one engine call, then moves every frame and event it produced. */
  run<T>(fn: (e: Engine) => T): T {
    if (!this.running) throw Error(`${this.name} stopped`);
    try {
      const out = fn(this.engine);
      this.net.pump();
      return out;
    } catch (e) {
      if (trapped(e)) this.net.die(e);
      throw e instanceof Error ? e : Error(String(e));
    }
  }

  emit(event: EngineEvent) {
    // Asynchronous, as the browser worker's postMessage is.
    queueMicrotask(() => this.listeners.forEach((fn) => fn(event)));
  }

  documents(): Documents {
    const r = this;
    const json = <T>(text: string) => JSON.parse(text) as T;
    return {
      createDoc: async (s, d) => r.run((e) => e.dataCreateDoc(s, d)),
      deleteDoc: async (s, d) => r.run((e) => e.dataDeleteDoc(s, d)),
      removeDoc: async (s, d) => r.run((e) => e.dataRemoveDoc(s, d)),
      listDocs: async (s) => r.run((e) => json<string[]>(e.dataListDocs(s))),
      listSpaces: async () => r.run((e) => json<string[]>(e.dataListSpaces())),
      mapSet: async (s, d, c, k, v) => r.run((e) => e.dataMapSet(s, d, c, k, valueJson(v))),
      mapDelete: async (s, d, c, k) => r.run((e) => e.dataMapDelete(s, d, c, k)),
      mapGet: async (s, d, c, k) =>
        r.run((e) => {
          const v = e.dataMapGetJson(s, d, c, k);
          return v === undefined ? null : JSON.parse(v);
        }),
      listPush: async (s, d, c, v) => r.run((e) => e.dataListPush(s, d, c, valueJson(v))),
      listDelete: async (s, d, c, i, n) =>
        r.run((e) => e.dataListDelete(s, d, c, position('index', i), position('count', n))),
      listLength: async (s, d, c) => r.run((e) => e.dataListLen(s, d, c)),
      textInsert: async (s, d, c, p, t) =>
        r.run((e) => e.dataTextInsert(s, d, c, position('position', p), t)),
      textDelete: async (s, d, c, p, n) =>
        r.run((e) => e.dataTextDelete(s, d, c, position('position', p), position('count', n))),
      textValue: async (s, d, c) => r.run((e) => e.dataTextValue(s, d, c)),
      counterIncrement: async (s, d, c, n) => {
        if (typeof n !== 'number') throw new TypeError(`amount must be a number, not ${typeof n}`);
        r.run((e) => e.dataCounterIncrement(s, d, c, n));
      },
      counterValue: async (s, d, c) => r.run((e) => e.dataCounterValue(s, d, c)),
      docJson: async (s, d) => r.run((e) => JSON.parse(e.dataDocJson(s, d))),
      docSize: async (s, d) => r.run((e) => e.dataDocSize(s, d)),
      flush: async (s, d) => r.run((e) => e.dataFlush(s, d)),
      flushAll: async () => r.run((e) => e.dataFlushAll()),
      fetchAttachment: async (s, h) => r.run((e) => e.dataFetchAttachment(s, h)),
      fetchAttachmentFrom: async (s, p, h) => r.run((e) => e.dataFetchAttachmentFrom(s, p, h)),
      declineAttachment: async (s, p, h) => r.run((e) => e.dataDeclineAttachment(s, p, h)),
    };
  }

  adapter(mod: Module): Adapter {
    const storage: Storage = {
      hash: async (b) => mod.dataAttachmentHash(Uint8Array.from(b)),
      provide: async (s, p, h, b) =>
        this.run((e) => e.dataProvideAttachment(s, p, h, Uint8Array.from(b))),
      read: async (key) => this.assets.get(key)?.slice() ?? null,
      write: async (key, b) => {
        this.assets.set(key, Uint8Array.from(b));
      },
      has: async (key) => this.assets.has(key),
      remove: async (key) => {
        this.assets.delete(key);
      },
    };
    const info = (raw: string | undefined) => {
      if (raw === undefined) return null;
      const g = JSON.parse(raw) as { group_id: string; name?: string | null; members: string[] };
      return { id: g.group_id, name: g.name ?? null, members: g.members };
    };
    return {
      address: this.address,
      data: this.documents(),
      storage,
      groups: {
        create: async (name) =>
          this.run((e) => (JSON.parse(e.createGroup(name)) as { group_id: string }).group_id),
        invite: async (g, peer) => this.run((e) => e.inviteToGroup(g, peer)),
        remove: async (g, peer) => this.run((e) => e.removeFromGroup(g, peer)),
        info: async (g) => this.run((e) => info(e.groupInfo(g))),
        // The web engine has no group listing: the workspace checks every data space.
        list: async () => [],
        connect: async (peer) => {
          this.run((e) => e.establishSecureSession(peer));
        },
      },
      personalSpaceId: async () => this.run((e) => e.personalSpaceId() ?? null),
      listLinkedDevices: async () => this.run((e) => JSON.parse(e.listLinkedDevices()) as string[]),
      createPersonalSpace: async () => this.run((e) => e.createPersonalSpace()),
      issue: async () => this.run((e) => e.createDeviceLinkCode(120)),
      join: async (code) => this.run((e) => e.linkDeviceWithCode(code)),
      unlink: async (address) => this.run((e) => e.unlinkDevice(address)),
      send: async (peer, content, ephemeral) =>
        this.run((e) => e.sendMessage(peer, content, ephemeral)),
      listen: (fn) => {
        this.listeners.add(fn);
        return () => {
          this.listeners.delete(fn);
        };
      },
      stop: async () => this.stop(),
    };
  }

  stop() {
    if (!this.running) return;
    for (const link of [...this.routes.keys()]) this.net.cut(this, link, true);
    try {
      this.engine.stop();
      this.net.pump();
    } finally {
      this.running = false;
      this.listeners.clear();
      this.engine.free();
      this.handles.forEach((h) => h.close());
      this.handles = [];
    }
  }
}

class Network implements Replicas {
  readonly list: Replica[] = [];
  space: string | null = null;
  private timer?: ReturnType<typeof setInterval>;
  private dead: unknown;
  private root: string | null = null;
  private temporary = false;
  constructor(
    private mod: Module,
    private options: Required<Pick<ReplicaOptions, 'tickMs' | 'timeoutMs'>> & ReplicaOptions,
  ) {}

  get workspaces() {
    return this.list.map((r) => r.workspace);
  }
  get addresses() {
    return this.list.map((r) => r.address);
  }

  async start(count: number) {
    const { durable, dir, names } = this.options;
    if (durable) {
      this.temporary = !dir;
      this.root = dir ?? mkdtempSync(join(tmpdir(), 'suite-replicas-'));
    }
    for (let i = 0; i < count; i++) {
      const name = names?.[i] ?? `replica-${i}`;
      if (!/^[a-zA-Z0-9_-]{1,64}$/.test(name)) throw Error('Invalid replica name ' + name);
      const r = new Replica(this, name, this.root ? join(this.root, name) : null);
      this.list.push(r);
      await this.boot(r);
    }
    this.timer = setInterval(() => this.tick(), this.options.tickMs);
    this.timer.unref?.();
    if (this.options.link !== false) await this.linkAll();
  }

  private async boot(r: Replica) {
    r.open(this.mod);
    r.workspace = await Workspace.open(r.adapter(this.mod));
    if (r.online) for (const other of this.list) if (other !== r) this.connect(r, other);
  }

  private async linkAll() {
    const [first, ...rest] = this.list;
    if (!first.workspace.snapshot().space) await first.workspace.create();
    this.space = first.workspace.snapshot().space;
    for (const r of rest) {
      if (r.workspace.snapshot().space === this.space) continue;
      const code = await first.workspace.issue();
      await r.workspace.join(code);
      await this.waitFor(() => r.workspace.snapshot().space === this.space, `${r.name} to join`);
    }
    const all = this.addresses;
    await this.waitFor(async () => {
      for (const r of this.list) await r.workspace.refresh();
      return this.list.every((r) => all.every((a) => r.workspace.snapshot().devices.includes(a)));
    }, 'every roster to list every replica');
  }

  private pick(replica: number | Workspace) {
    const r =
      typeof replica === 'number'
        ? this.list[replica]
        : this.list.find((x) => x.workspace === replica);
    if (!r) throw Error('Unknown replica');
    return r;
  }

  connect(a: Replica, b: Replica) {
    if (!a.running || !b.running || !a.online || !b.online) return;
    for (const route of a.routes.values()) if (route.peer === b) return;
    const la = a.engine.openLink(),
      lb = b.engine.openLink();
    a.routes.set(la, { peer: b, link: lb });
    b.routes.set(lb, { peer: a, link: la });
    this.pump();
  }

  /** Closes `link` on `r` and the other end. `closeOwn` is false when r's engine already closed it. */
  cut(r: Replica, link: number, closeOwn: boolean) {
    const route = r.routes.get(link);
    if (!route) return;
    r.routes.delete(link);
    route.peer.routes.delete(route.link);
    if (closeOwn && r.running) r.engine.closeLink(link);
    if (route.peer.running) route.peer.engine.closeLink(route.link);
  }

  pump() {
    let moved = true;
    while (moved) {
      moved = false;
      for (const r of this.list) {
        if (!r.running) continue;
        const e = r.engine;
        for (let link = e.nextClosed(); link !== undefined; link = e.nextClosed()) {
          this.cut(r, link, false);
          moved = true;
        }
        for (let frame = e.nextOutbound(); frame; frame = e.nextOutbound()) {
          const { link, data } = frame;
          frame.free();
          const route = r.routes.get(link);
          if (!route || !route.peer.running) continue;
          moved = true;
          // A refusal: the receiving engine has already closed its side.
          if (route.peer.engine.linkReceived(route.link, data) !== undefined)
            this.cut(route.peer, route.link, false);
        }
        for (let ev = e.pollEvent(); ev !== undefined; ev = e.pollEvent())
          r.emit(JSON.parse(ev) as EngineEvent);
      }
    }
  }

  private tick() {
    try {
      for (const r of this.list) if (r.running) r.engine.process();
      this.pump();
    } catch (e) {
      if (trapped(e)) this.die(e);
      // Otherwise the engine carried on, as the worker does after a failed tick.
    }
  }

  die(error: unknown) {
    this.dead ??= error;
    clearInterval(this.timer);
    for (const r of this.list) {
      if (r.running) r.emit({ type: 'fatal' });
      r.running = false;
    }
  }

  offline(replica: number | Workspace) {
    const r = this.pick(replica);
    r.online = false;
    for (const link of [...r.routes.keys()]) this.cut(r, link, true);
    if (r.running) this.pump();
  }

  online(replica: number | Workspace) {
    const r = this.pick(replica);
    r.online = true;
    for (const other of this.list) if (other !== r) this.connect(r, other);
  }

  isOnline(replica: number | Workspace) {
    return this.pick(replica).online;
  }

  async waitFor(check: () => boolean | Promise<boolean>, label = 'condition', timeoutMs?: number) {
    const deadline = Date.now() + (timeoutMs ?? this.options.timeoutMs);
    for (;;) {
      if (this.dead) throw Error('The SDK module trapped: ' + String(this.dead));
      if (await check()) return;
      if (Date.now() > deadline) throw Error(`Timed out waiting for ${label}`);
      await sleep(this.options.tickMs);
    }
  }

  async settle(ms = 200) {
    await sleep(ms);
  }

  private async state(r: Replica, space: string, prefix: string) {
    const data = r.workspace.data;
    const names = (await data.listDocs(space)).filter((n) => n.startsWith(prefix)).sort();
    const docs: Record<string, string> = {};
    for (const n of names) docs[n] = canonicalJson(await data.docJson(space, n));
    return docs;
  }

  async converge({
    prefix = '',
    space = this.space ?? undefined,
    timeoutMs,
    among,
  }: {
    prefix?: string;
    space?: string;
    timeoutMs?: number;
    among?: (number | Workspace)[];
  } = {}) {
    if (!space) throw Error('No space to compare. Pass one or create replicas with link: true');
    const chosen = among ? among.map((r) => this.pick(r)) : this.list;
    const live = chosen.filter((r) => r.running && r.online);
    let diff = '';
    try {
      await this.waitFor(
        async () => {
          const states = await Promise.all(live.map((r) => this.state(r, space, prefix)));
          const names = new Set(states.flatMap((s) => Object.keys(s)));
          diff = [...names]
            .filter((n) => states.some((s) => s[n] !== states[0][n]))
            .map(
              (n) =>
                `${n}: ${live.map((r, i) => `${r.name}=${states[i][n] ?? 'missing'}`).join(' ')}`,
            )
            .join('\n');
          return !diff;
        },
        'replicas to converge',
        timeoutMs,
      );
    } catch (e) {
      throw Error(`${(e as Error).message}. Did every writer flush?\n${diff}`);
    }
  }

  async restart(replica: number | Workspace) {
    const r = this.pick(replica);
    if (!r.dir) throw Error('restart needs replicas created with durable: true');
    if (r.running) await r.workspace.close();
    await this.boot(r);
    await r.workspace.refresh();
    return r.workspace;
  }

  async close() {
    clearInterval(this.timer);
    for (const r of this.list) {
      if (!r.running) continue;
      try {
        await r.workspace.close();
      } catch {
        r.stop();
      }
    }
    if (this.root && this.temporary) rmSync(this.root, { recursive: true, force: true });
  }
}

/**
 * Starts real SDK replicas, linked into one personal space by default.
 *
 * ```ts
 * const net = await createReplicas();
 * const [mac, phone] = net.workspaces, space = net.space!;
 * net.offline(phone);
 * // …edit both, flush both…
 * net.online(phone);
 * await net.converge();
 * await net.close();
 * ```
 */
export async function createReplicas(options: ReplicaOptions = {}): Promise<Replicas> {
  const count = options.count ?? 2;
  if (!Number.isInteger(count) || count < 1 || count > 8) throw Error('Use 1 to 8 replicas');
  const net = new Network(await load(), { tickMs: 10, timeoutMs: 10000, ...options });
  try {
    await net.start(count);
    return net;
  } catch (e) {
    await net.close();
    throw e;
  }
}
