import { validLatLon } from './geo';
import type { LatLon } from './pack';

// Live location: opt-in, sent only as ephemeral messages to linked devices
// that are in reach, never stored. Receivers keep positions in memory and
// drop them when updates stop. Ages use the receiver's clock, so a peer with
// a wrong clock cannot keep a stale dot alive.

export const LIVE_TYPE = 'location';
export const LIVE_STOP = 'location.stop';
export const SEND_EVERY_MS = 4000;
// Shown as fading after this long without an update…
export const FADE_MS = 15_000;
// …and removed after this.
export const STALE_MS = 45_000;

export type LivePacket = {
  v: 1;
  app: 'maps';
  type: typeof LIVE_TYPE;
  session: string;
  seq: number;
  lat: number;
  lon: number;
  acc: number | null;
  source: 'gps' | 'manual';
};
export type LiveStop = { v: 1; app: 'maps'; type: typeof LIVE_STOP; session: string };

export type Peer = LatLon & {
  from: string;
  session: string;
  seq: number;
  acc: number | null;
  source: 'gps' | 'manual';
  received: number;
};

export const locationPacket = (
  session: string,
  seq: number,
  pos: LatLon,
  acc: number | null,
  source: 'gps' | 'manual',
): LivePacket => ({
  v: 1,
  app: 'maps',
  type: LIVE_TYPE,
  session,
  seq,
  lat: Math.round(pos.lat * 1e6) / 1e6,
  lon: Math.round(pos.lon * 1e6) / 1e6,
  acc: acc === null ? null : Math.round(Math.min(acc, 100_000)),
  source,
});
export const stopPacket = (session: string): LiveStop => ({ v: 1, app: 'maps', type: LIVE_STOP, session });

const sessionOk = (v: unknown): v is string => typeof v === 'string' && /^[a-z0-9-]{1,40}$/.test(v);

// Validates a received packet. Returns null for anything malformed.
export function parseLive(packet: Record<string, unknown>): LivePacket | LiveStop | null {
  if (packet.v !== 1 || packet.app !== 'maps' || !sessionOk(packet.session)) return null;
  if (packet.type === LIVE_STOP) return { v: 1, app: 'maps', type: LIVE_STOP, session: packet.session };
  if (packet.type !== LIVE_TYPE) return null;
  const { lat, lon, seq, acc, source } = packet;
  if (!validLatLon(lat, lon)) return null;
  if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 0) return null;
  if (acc !== null && (typeof acc !== 'number' || !Number.isFinite(acc) || acc < 0)) return null;
  if (source !== 'gps' && source !== 'manual') return null;
  return { v: 1, app: 'maps', type: LIVE_TYPE, session: packet.session, seq, lat: lat as number, lon: lon as number, acc: acc as number | null, source };
}

// In-memory positions of other devices. Only linked devices are accepted.
export class LiveBoard {
  private peers = new Map<string, Peer>();
  constructor(private now: () => number = Date.now) {}

  receive(from: string, packet: LivePacket | LiveStop, trusted: boolean) {
    if (!trusted) return false;
    const cur = this.peers.get(from);
    if (packet.type === LIVE_STOP) {
      if (cur && cur.session === packet.session) {
        this.peers.delete(from);
        return true;
      }
      return false;
    }
    // Out-of-order packets from the same session are ignored.
    if (cur && cur.session === packet.session && packet.seq <= cur.seq) return false;
    this.peers.set(from, {
      from,
      session: packet.session,
      seq: packet.seq,
      lat: packet.lat,
      lon: packet.lon,
      acc: packet.acc,
      source: packet.source,
      received: this.now(),
    });
    return true;
  }
  // Drops positions not updated within STALE_MS. Returns whether any went.
  expire() {
    const t = this.now();
    let changed = false;
    for (const [k, p] of this.peers)
      if (t - p.received > STALE_MS) {
        this.peers.delete(k);
        changed = true;
      }
    return changed;
  }
  forget(from: string) {
    return this.peers.delete(from);
  }
  list() {
    return [...this.peers.values()];
  }
  fading(p: Peer) {
    return this.now() - p.received > FADE_MS;
  }
}
