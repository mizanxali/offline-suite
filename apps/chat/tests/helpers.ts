// In-memory fixture for Chat tests: separate fixture workspaces (one per
// person) joined by a tiny message bus that models what Chat relies on from
// the SDK: an ID per send, queueing while a peer is away, `message_delivered`
// once the peer's device has it, refused ephemeral sends without a link and
// `neighbor_lost`/`neighbor_discovered`. It is a model, not the SDK. The real
// engine is exercised in sync.test.ts.
import { createTestWorkspace } from '@suite/workspace/testing';
import type { EngineEvent, Workspace } from '@suite/workspace';
import { Inbox } from '@suite/workspace/inbox';
import type { Integration } from '@suite/contracts';
import { ChatStore, type Host, type StoreOptions } from '../shared/store';

export const addr = (tag: string) => `off1q${tag.padEnd(38, '0')}`;
const tick = () => new Promise((r) => setTimeout(r, 0));

type Pending = { from: Peer; to: Peer; content: string; id: string };

export class Bus {
  peers: Peer[] = [];
  queue: Pending[] = [];
  /** Return true to lose a packet in transit (the SDK then never acknowledges it). */
  drop: (p: { from: string; to: string; content: string; ephemeral: boolean }) => boolean = () => false;
  /** Deliver every non-ephemeral packet this many times. */
  copies = 1;
  private n = 0;

  async peer(tag: string) {
    const p = new Peer(this, addr(tag), await createTestWorkspace());
    this.peers.push(p);
    return p;
  }
  nextId() {
    return `sdk-${++this.n}`;
  }
  linked(a: Peer, b: Peer) {
    return a.online && b.online;
  }
  deliver(item: Pending) {
    const { from, to, content, id } = item;
    if (this.drop({ from: from.address, to: to.address, content, ephemeral: false })) return;
    for (let i = 0; i < this.copies; i++)
      to.emit({ type: 'message_received', sender: from.address, content, message_id: id });
    from.emit({ type: 'message_delivered', message_id: id });
  }
  flush() {
    const ready = this.queue.filter((q) => this.linked(q.from, q.to));
    this.queue = this.queue.filter((q) => !ready.includes(q));
    ready.forEach((q) => this.deliver(q));
  }
  async close() {
    for (const p of this.peers) {
      await p.inbox.close();
      await p.w.close();
    }
  }
}

export class Peer {
  online = true;
  problems: string[] = [];
  listeners = new Set<(e: EngineEvent) => void>();
  integrations = new Set<(e: Integration) => void>();
  host: Host;
  /** The workspace inbox, fed by this bus: holds Chat's packets while no store is open. */
  inbox: Inbox;
  constructor(
    readonly bus: Bus,
    readonly address: string,
    readonly w: Workspace,
  ) {
    const self = this;
    this.inbox = new Inbox(w.data, (p) => this.problems.push(p));
    // The fixture's own data events (for example a Contacts card saved on this device).
    w.onEvent((e) => this.emit(e));
    this.host = {
      data: w.data,
      snapshot: () => ({
        ...w.snapshot(),
        address,
        nearby: self.online ? bus.peers.filter((p) => p !== self && p.online).map((p) => p.address) : [],
      }),
      onEvent: (fn) => {
        self.listeners.add(fn);
        return () => self.listeners.delete(fn);
      },
      onMessage: (app, fn, policy) => self.inbox.subscribe(app, fn, policy),
      onIntegration: (fn) => {
        self.integrations.add(fn);
        return () => self.integrations.delete(fn);
      },
      report: (problem: string) => {
        self.problems.push(problem);
      },
      send: async (peer: string, content: string, ephemeral = false) => {
        const to = bus.peers.find((p) => p.address === peer);
        if (ephemeral) {
          if (!to || !bus.linked(self, to)) throw Error('an ephemeral send needs a live direct link');
          if (!bus.drop({ from: address, to: peer, content, ephemeral }))
            to.emit({ type: 'message_received', sender: address, content, message_id: bus.nextId() });
          return bus.nextId();
        }
        if (!to) throw Error('Invalid recipient');
        const id = bus.nextId();
        const item = { from: self, to, content, id };
        if (bus.linked(self, to)) bus.deliver(item);
        else bus.queue.push(item);
        return id;
      },
    } as Host;
  }
  emit(e: EngineEvent) {
    queueMicrotask(() => {
      this.inbox.receive(e);
      this.listeners.forEach((fn) => fn(e));
    });
  }
  publish(e: Integration) {
    this.integrations.forEach((fn) => fn(e));
  }
  goOffline() {
    this.online = false;
    for (const p of this.bus.peers)
      if (p !== this) {
        p.emit({ type: 'neighbor_lost', peer_id: this.address });
        this.emit({ type: 'neighbor_lost', peer_id: p.address });
      }
  }
  goOnline() {
    this.online = true;
    for (const p of this.bus.peers)
      if (p !== this && p.online) {
        p.emit({ type: 'neighbor_discovered', peer_id: this.address });
        this.emit({ type: 'neighbor_discovered', peer_id: p.address });
      }
    this.bus.flush();
  }
  async store(opts: StoreOptions = {}) {
    const s = new ChatStore(this.host, { tickMs: 0, ...opts });
    await s.open();
    return s;
  }
}

/** Lets microtasks, the stores' write queues and the bus run. */
export async function settle(rounds = 20) {
  for (let i = 0; i < rounds; i++) await tick();
}
