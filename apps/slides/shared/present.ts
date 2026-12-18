import type { EngineEvent, Workspace } from '@suite/workspace';
import {
  HEARTBEAT_MS,
  Presenter,
  Remote,
  parsePacket,
  type Op,
  type Outcome,
  type Packet,
  type RemoteStatus,
} from './remote';

// Connects the presentation state machines to the workspace: ephemeral sends
// to linked devices, received messages, heartbeats and neighbour events.
// Framework free, used by both screens and the Node tests.

export type LinkHost = Pick<Workspace, 'send' | 'onEvent' | 'snapshot'>;
export type LinkOptions = {
  now?: () => number;
  heartbeatMs?: number;
  /** Timer interval for a remote's liveness checks and hellos. */
  tickMs?: number;
  /** Replaces the ephemeral send, for tests that drop packets. */
  transmit?: (peer: string, content: string) => Promise<unknown>;
};

abstract class Link {
  version = 0;
  protected off: (() => void) | null = null;
  protected timer: ReturnType<typeof setInterval> | undefined;
  protected closed = false;
  private listeners = new Set<() => void>();
  protected now: () => number;

  constructor(
    protected host: LinkHost,
    protected opts: LinkOptions,
  ) {
    this.now = opts.now ?? Date.now;
  }
  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  };
  getVersion = () => this.version;
  protected emit() {
    if (this.closed) return;
    this.version++;
    this.listeners.forEach((fn) => fn());
  }
  protected peers() {
    const s = this.host.snapshot();
    return s.devices.filter((d) => d !== s.address);
  }
  protected send(peer: string, p: Packet) {
    const content = JSON.stringify(p);
    const send = this.opts.transmit ?? ((to: string, c: string) => this.host.send(to, c, true));
    return send(peer, content);
  }
  /** A packet from a linked device other than this one, or null. */
  protected packet(e: EngineEvent): { sender: string; p: Packet } | null {
    if (e.type !== 'message_received' || typeof e.sender !== 'string') return null;
    const s = this.host.snapshot();
    if (e.sender === s.address || !s.devices.includes(e.sender)) return null;
    const p = parsePacket(e.content);
    return p ? { sender: e.sender, p } : null;
  }
  protected detach() {
    this.closed = true;
    this.off?.();
    this.off = null;
    clearInterval(this.timer);
  }
  protected attach(tick: () => void, ms: number) {
    this.closed = false;
    this.off?.();
    clearInterval(this.timer);
    this.off = this.host.onEvent(this.onEvent);
    this.timer = setInterval(tick, ms);
  }
  protected abstract onEvent: (e: EngineEvent) => void;
}

/**
 * The presenting device. Owns the position, answers hellos and commands and
 * repeats its state as a heartbeat so a lost packet is corrected by the next.
 */
export class PresenterLink extends Link {
  /** Device addresses of remotes heard from recently, with the time last heard. */
  remotes = new Map<string, number>();
  lastOutcome: Outcome | null = null;

  constructor(
    host: LinkHost,
    readonly presenter: Presenter,
    opts: LinkOptions = {},
  ) {
    super(host, opts);
  }

  start() {
    this.attach(() => this.broadcast(), this.opts.heartbeatMs ?? HEARTBEAT_MS);
    this.broadcast();
  }

  /** Sends the current state to every linked device. A device without a live link refuses at once. */
  broadcast() {
    if (this.closed) return;
    const state = this.presenter.state();
    for (const peer of this.peers()) void this.send(peer, state).catch(() => undefined);
  }

  protected onEvent = (e: EngineEvent) => {
    if (this.closed) return;
    if (e.type === 'neighbor_discovered' && typeof e.peer_id === 'string') {
      if (this.host.snapshot().devices.includes(e.peer_id))
        void this.send(e.peer_id, this.presenter.state()).catch(() => undefined);
      return;
    }
    const got = this.packet(e);
    if (!got) return;
    const { sender, p } = got;
    if (p.type === 'remote.hello') {
      this.presenter.hello(sender, p.remote);
      this.remotes.set(sender, this.now());
      void this.send(sender, this.presenter.state()).catch(() => undefined);
      this.emit();
    } else if (p.type === 'remote.command') {
      this.remotes.set(sender, this.now());
      this.lastOutcome = this.presenter.command(sender, p);
      // Always answer: the state acknowledges the command even when it was
      // stale, so the remote stops showing its own guess.
      if (this.lastOutcome === 'applied') this.broadcast();
      else void this.send(sender, this.presenter.state()).catch(() => undefined);
      this.emit();
    }
  };

  private changed(moved: boolean) {
    if (moved) {
      this.broadcast();
      this.emit();
    }
    return moved;
  }
  go = (slide: string) => this.changed(this.presenter.go(slide));
  next = () => this.changed(this.presenter.next());
  prev = () => this.changed(this.presenter.prev());
  setOrder = (order: string[]) => this.changed(this.presenter.setOrder(order));

  /** Remotes heard from within the last few heartbeats. */
  connectedRemotes() {
    const cutoff = this.now() - 4 * (this.opts.heartbeatMs ?? HEARTBEAT_MS);
    return [...this.remotes].filter(([, at]) => at >= cutoff).map(([a]) => a);
  }

  /** Ends the presentation for every remote and stops listening. */
  stop() {
    if (this.closed) return;
    this.presenter.end();
    this.broadcast();
    this.detach();
  }
}

/** A remote control: follows a presentation and sends taps to its presenter. */
export class RemoteLink extends Link {
  problem: string | null = null;
  private lastStatus: RemoteStatus = 'searching';
  private lastShown: string | null = null;

  constructor(
    host: LinkHost,
    readonly remote: Remote,
    opts: LinkOptions = {},
  ) {
    super(host, opts);
  }

  /** Starts following. Safe to call again after stop (React StrictMode remounts). */
  start() {
    this.attach(() => this.tick(), this.opts.tickMs ?? 500);
    this.tick();
  }

  status() {
    return this.remote.status(this.now());
  }
  shown() {
    return this.remote.shown(this.now());
  }

  /** Checks liveness, says hello when needed and tells the screen about changes. */
  tick() {
    if (this.closed) return;
    const now = this.now();
    if (this.remote.needsHello(now)) this.sayHello();
    const status = this.remote.status(now);
    const shown = this.remote.shown(now);
    if (status !== this.lastStatus || shown !== this.lastShown) {
      this.lastStatus = status;
      this.lastShown = shown;
      this.emit();
    }
  }

  private sayHello() {
    const hello = this.remote.hello(this.now());
    const targets = this.remote.presenter && this.peers().includes(this.remote.presenter) ? [this.remote.presenter] : [];
    // Ask every linked device: the presenter may have changed.
    for (const peer of this.peers()) if (!targets.includes(peer)) targets.push(peer);
    if (!targets.length) {
      this.remote.helloFailed();
      return;
    }
    let failed = 0;
    for (const peer of targets)
      void this.send(peer, hello).catch(() => {
        if (++failed === targets.length) this.remote.helloFailed();
      });
  }

  protected onEvent = (e: EngineEvent) => {
    if (this.closed) return;
    if (e.type === 'neighbor_lost' && e.peer_id === this.remote.presenter) {
      this.remote.lost();
      this.tick();
      this.emit();
      return;
    }
    if (e.type === 'neighbor_discovered') {
      if (this.remote.needsHello(this.now())) this.sayHello();
      return;
    }
    const got = this.packet(e);
    if (!got || got.p.type !== 'present.state') return;
    if (this.remote.receive(got.sender, got.p, this.now())) {
      this.problem = null;
      this.tick();
      this.emit();
    }
  };

  /**
   * Sends one tap. Returns false (with `problem` set) when it could not be
   * sent. A failed send is never retried: the tap is dropped and the remote
   * resynchronises from the presenter's state.
   */
  async tap(op: Op, order: string[] = [], to: string | null = null) {
    if (this.closed) return false;
    const now = this.now();
    const c = this.remote.tap(op, now, order, to);
    if ('refused' in c) {
      this.problem = c.refused;
      this.emit();
      return false;
    }
    this.problem = null;
    this.emit();
    try {
      await this.send(this.remote.presenter!, c);
      return true;
    } catch {
      this.remote.lost();
      this.problem = 'Not delivered. Reconnecting to the presentation.';
      this.tick();
      this.emit();
      return false;
    }
  }

  stop() {
    this.detach();
  }
}
