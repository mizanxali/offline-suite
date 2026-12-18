import type { AppMessage, EngineEvent, Workspace } from '@suite/workspace';
import { contactsForAddress } from '../../contacts/shared/export';
import { MediaError, type MediaFactory, type MediaSession, type MediaState } from './media';
import {
  CONNECT_MS,
  MEET_INBOX,
  RECONNECT_MS,
  RING_MS,
  RING_REPEAT_MS,
  RING_SILENCE_MS,
  encodePacket,
  glareWinner,
  isAddress,
  newCallId,
  parsePacket,
  ringDeadline,
  type EndReason,
  type IceCandidate,
  type Packet,
} from './protocol';
import { CallLog, type CallRecord, type Outcome } from './schema';

// One call at a time, framework free, shared by the web, Mac and iPhone
// screens and the Node tests.
//
//   caller                         callee
//   ring (ephemeral, repeated) ──▶ rings until accept, decline, cancel or silence
//                             ◀── accept (after its microphone started)
//   offer ────────────────────▶
//                             ◀── answer
//   ice ◀────────────────────▶ ice
//   media flows over a separate WebRTC connection
//   hangup ◀──────────────────▶ hangup
//
// Rings go out as ephemeral sends. The SDK never queues those, so a ring
// cannot arrive minutes later from a retry queue; it fails at once when the
// callee is out of reach and is repeated until the caller gives up. Every
// other packet is an ordinary SDK message and is ignored unless it names the
// current call and comes from the device in it.

export type Phase = 'outgoing' | 'incoming' | 'connecting' | 'connected' | 'reconnecting' | 'ended';
export type Call = {
  id: string;
  peer: string;
  dir: 'out' | 'in';
  /** Asked for video when the call started. */
  video: boolean;
  phase: Phase;
  /** This device's clock when the call started or first rang here. */
  at: number;
  /** When the current phase began. */
  since: number;
  connectedAt?: number;
  /** Incoming: the last moment it may be answered. */
  deadline?: number;
  /** Outgoing: whether the last ring reached a live link. */
  reachable: boolean;
  mic: boolean;
  cam: boolean;
  remoteMic: boolean;
  remoteCam: boolean;
  /** Local media is running. */
  live: boolean;
  outcome?: Outcome;
  /** A problem or the reason it ended, for display. */
  note?: string;
};
export type MeetSnapshot = {
  ready: boolean;
  me: string;
  call: Call | null;
  log: CallRecord[];
  /** Display names by address, from Contacts and the linked-device roster. */
  names: Record<string, string>;
  /** Changes whenever the media streams do. */
  media: number;
};
export type Options = {
  now?: () => number;
  tickMs?: number;
  ringMs?: number;
  repeatMs?: number;
  silenceMs?: number;
  connectMs?: number;
  reconnectMs?: number;
  /** How long a finished call stays on screen. */
  endedMs?: number;
};

const ENDED_NOTE: Record<Outcome, (dir: 'out' | 'in') => string> = {
  completed: () => 'Call ended',
  missed: (d) => (d === 'in' ? 'Missed call' : 'No answer'),
  declined: (d) => (d === 'out' ? 'Declined' : 'Declined'),
  busy: (d) => (d === 'out' ? 'Busy on another call' : 'Busy'),
  'no-answer': () => 'No answer',
  cancelled: (d) => (d === 'out' ? 'Cancelled' : 'Caller hung up'),
  failed: () => 'Could not connect',
};

export class CallManager {
  private state: MeetSnapshot;
  private listeners = new Set<() => void>();
  private log: CallLog;
  private session: MediaSession | null = null;
  /** Resolves once local media started for the current call. */
  private opened: Promise<boolean> | null = null;
  private devices = '';
  private lastRing = 0;
  private lastRingSent = 0;
  private outbox: IceCandidate[] = [];
  private iceTimer?: ReturnType<typeof setTimeout>;
  private timer?: ReturnType<typeof setInterval>;
  /** Call IDs this device saw but did not log (the losing side of two crossed calls). */
  private ignored = new Set<string>();
  private offs: (() => void)[] = [];
  private namesTimer?: ReturnType<typeof setTimeout>;
  private closed = false;
  private o: Required<Options>;

  constructor(
    private w: Workspace,
    private media: MediaFactory,
    options: Options = {},
  ) {
    this.o = {
      now: Date.now,
      tickMs: 250,
      ringMs: RING_MS,
      repeatMs: RING_REPEAT_MS,
      silenceMs: RING_SILENCE_MS,
      connectMs: CONNECT_MS,
      reconnectMs: RECONNECT_MS,
      endedMs: 2500,
      ...options,
    };
    this.log = new CallLog(w.data);
    this.state = {
      ready: false,
      me: w.snapshot().address,
      call: null,
      log: [],
      names: {},
      media: 0,
    };
  }

  snapshot = () => this.state;
  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => void this.listeners.delete(fn);
  };
  private patch(changes: Partial<MeetSnapshot>) {
    this.state = { ...this.state, ...changes };
    this.listeners.forEach((fn) => fn());
  }
  private setCall(changes: Partial<Call>) {
    const c = this.state.call;
    if (c) this.patch({ call: { ...c, ...changes } });
  }
  /** The current call, unless it already ended. */
  private get live() {
    const c = this.state.call;
    return c && c.phase !== 'ended' ? c : null;
  }
  get localStream() {
    return this.session?.local ?? null;
  }
  get remoteStream() {
    return this.session?.remote ?? null;
  }
  /** The local preview is mirrored unless the back camera is in use. */
  get mirrored() {
    return this.session?.facing !== 'environment';
  }

  async open() {
    await this.log.load();
    if (this.closed) return;
    this.patch({ ready: true, log: this.log.list() });
    this.offs.push(
      this.w.onMessage('meet', (m) => this.receive(m), MEET_INBOX),
      this.w.onEvent((e) => this.event(e)),
      this.w.subscribe(() => this.refreshNames()),
    );
    this.timer = setInterval(() => this.tick(), this.o.tickMs);
    void this.refreshNames();
  }

  /** Ends any call in progress (a call still ringing here is left to ring again when Meet reopens). */
  async close() {
    if (this.closed) return;
    const c = this.live;
    if (c && c.phase !== 'incoming') await this.hangup();
    this.closed = true;
    this.offs.forEach((off) => off());
    clearInterval(this.timer);
    clearTimeout(this.iceTimer);
    clearTimeout(this.namesTimer);
    this.release();
    await this.log.idle();
  }

  // ── Actions ────────────────────────────────────────────────────────────

  /** Calls one device address. Returns the call ID, or null when another call is in progress. */
  async call(peer: string, { video }: { video: boolean }) {
    if (this.closed || !this.state.ready) return null;
    if (!isAddress(peer)) throw new Error('That is not a device address.');
    if (peer === this.state.me) throw new Error('This is your own address.');
    if (this.live) return null;
    const now = this.o.now();
    const id = newCallId(now);
    this.patch({
      call: {
        id,
        peer,
        dir: 'out',
        video,
        phase: 'outgoing',
        at: now,
        since: now,
        reachable: true,
        mic: true,
        cam: video,
        remoteMic: true,
        remoteCam: false,
        live: false,
      },
    });
    void this.nameFor(peer);
    this.startMedia(video);
    await this.ring();
    return id;
  }

  /** Answers the ringing call. */
  async accept({ video }: { video: boolean }) {
    const c = this.live;
    if (!c || c.phase !== 'incoming') return;
    this.setCall({ phase: 'connecting', since: this.o.now(), video, note: undefined });
    if (!(await this.startMedia(video))) return;
    const now = this.live;
    if (!now || now.id !== c.id) return;
    await this.send(c, { type: 'meet.accept', call: c.id, mic: now.mic, cam: now.cam });
  }

  decline() {
    const c = this.live;
    if (!c || c.phase !== 'incoming') return Promise.resolve();
    return this.finish('declined', { reason: 'declined' });
  }

  /** Ends the call: cancels a call still ringing out, declines one ringing in. */
  hangup() {
    const c = this.live;
    if (!c) return Promise.resolve();
    if (c.phase === 'outgoing') return this.finish('cancelled');
    if (c.phase === 'incoming') return this.finish('declined', { reason: 'declined' });
    return this.finish(c.connectedAt ? 'completed' : 'cancelled');
  }

  setMic(on: boolean) {
    const c = this.live;
    if (!c || !this.session) return;
    this.session.setMic(on);
    this.setCall({ mic: on });
    this.sendState();
  }

  async setCamera(on: boolean) {
    const c = this.live;
    if (!c || !this.session || !c.live) return;
    try {
      const cam = await this.session.setCamera(on);
      if (this.live?.id !== c.id) return;
      this.setCall({ cam, note: undefined });
      this.bump();
      this.sendState();
    } catch (e) {
      this.setCall({ note: e instanceof Error ? e.message : 'Could not start the camera.' });
    }
  }

  async switchCamera() {
    const c = this.live;
    if (!c || !this.session || !c.cam) return;
    try {
      await this.session.switchCamera();
      this.bump();
    } catch (e) {
      this.setCall({
        cam: !!this.session && c.cam,
        note: e instanceof Error ? e.message : 'Could not switch cameras.',
      });
    }
  }

  async cameras() {
    return this.session ? this.session.cameras() : 0;
  }

  /** Clears a finished call from the screen. */
  dismiss() {
    if (this.state.call?.phase === 'ended') this.patch({ call: null });
  }

  // ── Media ──────────────────────────────────────────────────────────────

  private startMedia(video: boolean) {
    if (this.opened) return this.opened;
    const s = this.media();
    this.session = s;
    const id = this.state.call?.id;
    s.onCandidate = (cand) => this.queueCandidate(cand);
    s.onState = (st) => this.mediaState(id, st);
    s.onStreams = () => this.bump();
    this.opened = s.open({ video }).then(
      (r) => {
        if (this.session !== s) return false;
        this.setCall({
          live: true,
          mic: r.mic,
          cam: r.cam,
          ...(r.camError ? { note: r.camError.message } : {}),
        });
        this.bump();
        return true;
      },
      (e) => {
        if (this.session === s && this.live?.id === id)
          void this.finish(
            'failed',
            this.live?.dir === 'in' ? { reason: 'failed' } : undefined,
            e instanceof MediaError ? e.message : 'Could not start the microphone.',
          );
        return false;
      },
    );
    return this.opened;
  }

  private release() {
    this.session?.close();
    this.session = null;
    this.opened = null;
    this.outbox = [];
    clearTimeout(this.iceTimer);
    this.bump();
  }

  private bump() {
    this.patch({ media: this.state.media + 1 });
  }

  private mediaState(id: string | undefined, st: MediaState) {
    const c = this.live;
    if (!c || c.id !== id) return;
    const now = this.o.now();
    if (st === 'connected') {
      if (c.phase === 'connecting' || c.phase === 'reconnecting')
        this.setCall({ phase: 'connected', since: now, connectedAt: c.connectedAt ?? now });
      if (c.phase === 'connecting') this.sendState();
    } else if (st === 'disconnected') {
      if (c.phase === 'connected') this.setCall({ phase: 'reconnecting', since: now });
    } else if (st === 'failed') {
      void this.finish(
        c.connectedAt ? 'completed' : 'failed',
        { failed: true },
        c.connectedAt ? 'Connection lost' : undefined,
      );
    }
  }

  private queueCandidate(cand: IceCandidate | null) {
    const c = this.live;
    if (!c) return;
    if (cand) this.outbox.push(cand);
    clearTimeout(this.iceTimer);
    const flush = () => {
      const batch = this.outbox.splice(0, 20);
      if (batch.length || !cand)
        void this.send(c, {
          type: 'meet.ice',
          call: c.id,
          c: batch,
          ...(cand ? {} : { done: true }),
        });
      if (this.outbox.length) flush();
    };
    if (!cand) flush();
    else this.iceTimer = setTimeout(flush, 40);
  }

  // ── Sending ────────────────────────────────────────────────────────────

  private async send(
    c: Pick<Call, 'peer'>,
    body: Parameters<typeof encodePacket>[0],
    ephemeral = false,
  ) {
    try {
      await this.w.send(c.peer, encodePacket(body), ephemeral);
      return true;
    } catch {
      return false;
    }
  }

  private async ring() {
    const c = this.live;
    if (!c || c.phase !== 'outgoing') return;
    this.lastRingSent = this.o.now();
    const ok = await this.send(
      c,
      { type: 'meet.ring', call: c.id, at: c.at, ttl: this.o.ringMs, video: c.video },
      true,
    );
    if (this.live?.id === c.id && this.live.reachable !== ok) this.setCall({ reachable: ok });
  }

  private sendState() {
    const c = this.live;
    if (c && (c.phase === 'connecting' || c.phase === 'connected' || c.phase === 'reconnecting'))
      void this.send(c, { type: 'meet.state', call: c.id, mic: c.mic, cam: c.cam });
  }

  /**
   * Ends the current call once: tells the other side, releases the
   * microphone and camera, records it in the log and leaves it on screen
   * briefly.
   */
  private async finish(
    outcome: Outcome,
    tell?: { reason?: EndReason; failed?: boolean } | null,
    note?: string,
  ) {
    const c = this.live;
    if (!c) return;
    const now = this.o.now();
    this.release();
    this.patch({
      call: {
        ...c,
        phase: 'ended',
        since: now,
        outcome,
        live: false,
        note: note ?? ENDED_NOTE[outcome](c.dir),
      },
    });
    // Record first, so a reload or quit right after cannot lose the call.
    const saved = this.record(c, outcome, now);
    if (tell !== null) {
      if (c.phase === 'outgoing') await this.send(c, { type: 'meet.cancel', call: c.id });
      else if (c.phase === 'incoming')
        await this.send(c, {
          type: 'meet.decline',
          call: c.id,
          reason: tell?.reason ?? 'declined',
        });
      else if (c.dir === 'in' && c.phase === 'connecting' && !c.live && tell?.reason)
        await this.send(c, { type: 'meet.decline', call: c.id, reason: tell.reason });
      else
        await this.send(
          c,
          tell?.failed
            ? { type: 'meet.hangup', call: c.id, reason: 'failed' }
            : { type: 'meet.hangup', call: c.id },
        );
    }
    await saved;
  }

  private async record(
    c: Pick<Call, 'id' | 'peer' | 'dir' | 'video' | 'at' | 'connectedAt'>,
    outcome: Outcome,
    ended: number,
  ) {
    const r: CallRecord = {
      v: 1,
      id: c.id,
      peer: c.peer,
      dir: c.dir,
      video: c.video,
      at: c.at,
      ended,
      outcome,
    };
    if (c.connectedAt !== undefined) r.connected = c.connectedAt;
    const write = this.log.add(r);
    this.patch({ log: this.log.list() });
    void this.nameFor(c.peer);
    try {
      await write;
    } catch {
      this.w.report('Could not save the call log.');
    }
  }

  // ── Receiving ──────────────────────────────────────────────────────────

  private receive(m: AppMessage) {
    if (this.closed || m.from === this.state.me) return;
    const p = parsePacket(m.packet);
    if (!p) return;
    return this.handle(p, m.from, m.at);
  }

  private async handle(p: Packet, from: string, received: number) {
    const now = this.o.now();
    const c = this.live;
    const mine = c && c.id === p.call && c.peer === from ? c : null;
    switch (p.type) {
      case 'meet.ring': {
        if (mine) {
          if (mine.phase === 'incoming') this.lastRing = now;
          return;
        }
        if (this.log.has(p.call) || this.ignored.has(p.call) || this.state.call?.id === p.call)
          return;
        const deadline = ringDeadline(p, Math.min(received, now), now);
        if (deadline === null)
          return this.record(
            { id: p.call, peer: from, dir: 'in', video: p.video, at: Math.min(received, now) },
            'missed',
            now,
          );
        if (c) {
          if (c.dir === 'out' && c.phase === 'outgoing' && c.peer === from) {
            // Both called each other. Both keep the smaller ID.
            if (glareWinner(c.id, p.call) === c.id) {
              this.ignored.add(p.call);
              return;
            }
            this.ignored.add(c.id);
            await this.send(c, { type: 'meet.cancel', call: c.id });
            this.patch({
              call: {
                ...c,
                id: p.call,
                dir: 'in',
                phase: 'incoming',
                since: now,
                deadline,
                video: c.video,
              },
            });
            this.lastRing = now;
            this.session!.onState = (st) => this.mediaState(p.call, st);
            return this.accept({ video: c.video });
          }
          await this.send({ peer: from }, { type: 'meet.decline', call: p.call, reason: 'busy' });
          return this.record(
            { id: p.call, peer: from, dir: 'in', video: p.video, at: now },
            'busy',
            now,
          );
        }
        this.lastRing = now;
        this.patch({
          call: {
            id: p.call,
            peer: from,
            dir: 'in',
            video: p.video,
            phase: 'incoming',
            at: now,
            since: now,
            deadline,
            reachable: true,
            mic: true,
            cam: false,
            remoteMic: true,
            remoteCam: p.video,
            live: false,
          },
        });
        void this.nameFor(from);
        return;
      }
      case 'meet.cancel': {
        if (mine && mine.phase === 'incoming') return this.finish('missed', null);
        if (mine && mine.dir === 'in' && !mine.connectedAt) return this.finish('cancelled', null);
        // A cancel for a ring this device never showed still means someone called.
        if (
          !mine &&
          !this.log.has(p.call) &&
          !this.ignored.has(p.call) &&
          this.state.call?.id !== p.call
        )
          return this.record(
            { id: p.call, peer: from, dir: 'in', video: false, at: Math.min(received, now) },
            'missed',
            now,
          );
        return;
      }
      case 'meet.decline': {
        if (!mine || mine.dir !== 'out' || mine.connectedAt) return;
        const outcome: Outcome =
          p.reason === 'busy'
            ? 'busy'
            : p.reason === 'missed'
              ? 'no-answer'
              : p.reason === 'failed'
                ? 'failed'
                : 'declined';
        return this.finish(
          outcome,
          null,
          p.reason === 'failed' ? 'They could not start their microphone' : undefined,
        );
      }
      case 'meet.accept': {
        if (!mine || mine.phase !== 'outgoing') return;
        this.setCall({ phase: 'connecting', since: now, remoteMic: p.mic, remoteCam: p.cam });
        if (!(await this.startMedia(mine.video)) || !this.session || this.live?.id !== mine.id)
          return;
        try {
          const sdp = await this.session.createOffer();
          if (this.live?.id === mine.id)
            await this.send(mine, { type: 'meet.offer', call: mine.id, sdp });
        } catch {
          await this.finish('failed', { failed: true });
        }
        return;
      }
      case 'meet.offer': {
        if (!mine || mine.dir !== 'in' || mine.phase !== 'connecting') return;
        if (!(await this.opened) || !this.session || this.live?.id !== mine.id) return;
        try {
          const sdp = await this.session.answer(p.sdp);
          if (this.live?.id === mine.id)
            await this.send(mine, { type: 'meet.answer', call: mine.id, sdp });
        } catch {
          await this.finish('failed', { failed: true });
        }
        return;
      }
      case 'meet.answer': {
        if (!mine || mine.dir !== 'out' || !this.session) return;
        try {
          await this.session.acceptAnswer(p.sdp);
        } catch {
          await this.finish('failed', { failed: true });
        }
        return;
      }
      case 'meet.ice': {
        if (!mine || !this.session || mine.phase === 'incoming' || mine.phase === 'outgoing')
          return;
        if (p.c.length) await this.session.addCandidates(p.c);
        return;
      }
      case 'meet.state': {
        if (mine) this.setCall({ remoteMic: p.mic, remoteCam: p.cam });
        return;
      }
      case 'meet.hangup': {
        if (!mine) return;
        if (mine.phase === 'incoming') return this.finish('missed', null);
        return this.finish(
          mine.connectedAt ? 'completed' : p.reason === 'failed' ? 'failed' : 'cancelled',
          null,
        );
      }
    }
  }

  private event(e: EngineEvent) {
    // Rename calls when Contacts changes or a device is linked.
    if (
      typeof e.doc_id === 'string' &&
      e.doc_id.startsWith('contacts.card.') &&
      e.type === 'data_changed'
    ) {
      clearTimeout(this.namesTimer);
      this.namesTimer = setTimeout(() => void this.refreshNames(true), 300);
    }
  }

  private tick() {
    const c = this.state.call;
    if (!c) return;
    const now = this.o.now();
    switch (c.phase) {
      case 'outgoing':
        if (now - c.at >= this.o.ringMs) void this.finish('no-answer');
        else if (now - this.lastRingSent >= this.o.repeatMs) void this.ring();
        break;
      case 'incoming':
        if (
          (c.deadline !== undefined && now >= c.deadline) ||
          now - this.lastRing >= this.o.silenceMs
        )
          void this.finish('missed', { reason: 'missed' });
        break;
      case 'connecting':
        if (now - c.since >= this.o.connectMs) void this.finish('failed', { failed: true });
        break;
      case 'reconnecting':
        if (now - c.since >= this.o.reconnectMs)
          void this.finish('completed', { failed: true }, 'Connection lost');
        break;
      case 'ended':
        if (now - c.since >= this.o.endedMs) this.patch({ call: null });
        break;
    }
  }

  // ── Names ──────────────────────────────────────────────────────────────

  private known = new Set<string>();
  private refreshNames(force = false) {
    const devices = this.w.snapshot().devices.join();
    if (devices !== this.devices) {
      this.devices = devices;
      force = true;
    }
    const addresses = new Set<string>([...this.known, ...this.state.log.map((r) => r.peer)]);
    if (this.state.call) addresses.add(this.state.call.peer);
    for (const d of this.w.snapshot().devices) if (d !== this.state.me) addresses.add(d);
    const missing = [...addresses].filter((a) => force || !(a in this.state.names));
    return Promise.all(missing.map((a) => this.nameFor(a, true)));
  }

  private async nameFor(address: string, force = false) {
    this.known.add(address);
    if (!force && address in this.state.names) return;
    const snap = this.w.snapshot();
    let name: string | null = null;
    try {
      if (snap.space) {
        const cards = await contactsForAddress(this.w.data, snap.space, address);
        if (cards.length) name = cards[0].displayName;
      }
    } catch {
      // Names are display only.
    }
    if (!name && snap.devices.includes(address)) name = 'My device';
    if (this.closed) return;
    const label = name ?? '';
    if (this.state.names[address] !== label)
      this.patch({ names: { ...this.state.names, [address]: label } });
  }
}
