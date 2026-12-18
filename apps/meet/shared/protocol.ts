// Meet's signaling packets, sent as SDK messages tagged `{ v: 1, app: 'meet' }`.
//
// Every packet names a call ID. Media never travels here: these packets only
// ring, answer, exchange the WebRTC offer, answer and ICE candidates, and end
// the call. The microphone and camera tracks use a separate WebRTC peer
// connection between the two devices.
//
// The sender is always the SDK's authenticated `from`, never a packet field.

import { inboxPolicies } from '@suite/contracts';

export const PROTOCOL_VERSION = 1;
/** How long a caller rings before giving up. */
export const RING_MS = 45_000;
/** The caller repeats its ring this often, so a lost ring or a peer coming into reach still rings. */
export const RING_REPEAT_MS = 3_000;
/** The callee stops ringing when no repeat arrived for this long (the caller vanished). */
export const RING_SILENCE_MS = 10_000;
/** Largest ring lifetime a packet may claim. */
export const MAX_TTL = 60_000;
/** Allowed disagreement between two devices' clocks when judging a ring's age. */
export const MAX_SKEW = 120_000;
/** From accepting to media flowing. */
export const CONNECT_MS = 30_000;
/** How long a dropped media connection may try to recover before the call ends. */
export const RECONNECT_MS = 15_000;
export const MAX_SDP = 24 * 1024;
export const MAX_CANDIDATES = 40;
export const MAX_CANDIDATE = 1024;
export const MAX_PACKET = 48 * 1024;

const ADDRESS = /^off1[a-z0-9]{20,100}$/;
const CALL = /^[a-z0-9]{12,40}$/;
export const isAddress = (v: unknown): v is string => typeof v === 'string' && ADDRESS.test(v);
export const isCallId = (v: unknown): v is string => typeof v === 'string' && CALL.test(v);

export type IceCandidate = {
  candidate: string;
  sdpMid: string | null;
  sdpMLineIndex: number | null;
};
export type EndReason = 'declined' | 'busy' | 'failed' | 'missed';

export type RingPacket = {
  v: 1;
  app: 'meet';
  type: 'meet.ring';
  call: string;
  /** Caller's clock when the call started, ms. */
  at: number;
  /** How long after `at` the call may still be answered. */
  ttl: number;
  /** The caller starts with the camera on. */
  video: boolean;
};
export type AcceptPacket = {
  v: 1;
  app: 'meet';
  type: 'meet.accept';
  call: string;
  mic: boolean;
  cam: boolean;
};
/** The callee will not answer. `missed` is sent when its ring ran out. */
export type DeclinePacket = {
  v: 1;
  app: 'meet';
  type: 'meet.decline';
  call: string;
  reason: EndReason;
};
/** The caller gave up before an answer. */
export type CancelPacket = { v: 1; app: 'meet'; type: 'meet.cancel'; call: string };
export type OfferPacket = { v: 1; app: 'meet'; type: 'meet.offer'; call: string; sdp: string };
export type AnswerPacket = { v: 1; app: 'meet'; type: 'meet.answer'; call: string; sdp: string };
/** Trickled ICE candidates, batched. `done` marks the end of gathering. */
export type IcePacket = {
  v: 1;
  app: 'meet';
  type: 'meet.ice';
  call: string;
  c: IceCandidate[];
  done?: boolean;
};
/** Mute and camera state, so the other side can show it. */
export type StatePacket = {
  v: 1;
  app: 'meet';
  type: 'meet.state';
  call: string;
  mic: boolean;
  cam: boolean;
};
export type HangupPacket = {
  v: 1;
  app: 'meet';
  type: 'meet.hangup';
  call: string;
  reason?: 'failed';
};
export type Packet =
  | RingPacket
  | AcceptPacket
  | DeclinePacket
  | CancelPacket
  | OfferPacket
  | AnswerPacket
  | IcePacket
  | StatePacket
  | HangupPacket;

/**
 * Meet's opt-in to the workspace inbox: rings and cancels that arrive while
 * Meet is closed are held and replayed when it opens, so a call still ringing
 * can be answered and an expired one becomes a missed call. The rest of the
 * signaling only matters during a live call and is never held. The policy
 * lives in `inboxPolicies` in `@suite/contracts`, so the host saves it when
 * the workspace opens and a device holds rings before Meet is first opened.
 */
export const MEET_INBOX = inboxPolicies.meet;

type Body<T> = T extends Packet ? Omit<T, 'v' | 'app'> : never;
export function encodePacket(body: Body<Packet>) {
  return JSON.stringify({ v: PROTOCOL_VERSION, app: 'meet', ...body });
}

const isInt = (v: unknown, min = 0, max = Number.MAX_SAFE_INTEGER): v is number =>
  typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;
const isSdp = (v: unknown): v is string =>
  typeof v === 'string' && v.length > 0 && v.length <= MAX_SDP && v.startsWith('v=0');

function parseCandidate(v: unknown): IceCandidate | null {
  if (!v || typeof v !== 'object') return null;
  const o = v as Record<string, unknown>;
  // An empty string is the standard end-of-candidates marker.
  if (typeof o.candidate !== 'string' || o.candidate.length > MAX_CANDIDATE) return null;
  if (o.candidate && !o.candidate.startsWith('candidate:')) return null;
  if (
    o.sdpMid !== null &&
    o.sdpMid !== undefined &&
    (typeof o.sdpMid !== 'string' || o.sdpMid.length > 64)
  )
    return null;
  if (o.sdpMLineIndex !== null && o.sdpMLineIndex !== undefined && !isInt(o.sdpMLineIndex, 0, 64))
    return null;
  if ((o.sdpMid ?? null) === null && (o.sdpMLineIndex ?? null) === null) return null;
  return {
    candidate: o.candidate,
    sdpMid: (o.sdpMid as string | undefined) ?? null,
    sdpMLineIndex: (o.sdpMLineIndex as number | undefined) ?? null,
  };
}

/** Validates a received packet object (from `workspace.onMessage`) or JSON text. */
export function parsePacket(input: unknown): Packet | null {
  let raw: unknown = input;
  if (typeof input === 'string') {
    if (input.length > MAX_PACKET || input[0] !== '{') return null;
    try {
      raw = JSON.parse(input);
    } catch {
      return null;
    }
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const p = raw as Record<string, unknown>;
  if (p.v !== PROTOCOL_VERSION || p.app !== 'meet' || !isCallId(p.call)) return null;
  const call = p.call;
  switch (p.type) {
    case 'meet.ring':
      if (!isInt(p.at) || !isInt(p.ttl, 1000, MAX_TTL) || typeof p.video !== 'boolean') return null;
      return { v: 1, app: 'meet', type: 'meet.ring', call, at: p.at, ttl: p.ttl, video: p.video };
    case 'meet.accept':
      if (typeof p.mic !== 'boolean' || typeof p.cam !== 'boolean') return null;
      return { v: 1, app: 'meet', type: 'meet.accept', call, mic: p.mic, cam: p.cam };
    case 'meet.state':
      if (typeof p.mic !== 'boolean' || typeof p.cam !== 'boolean') return null;
      return { v: 1, app: 'meet', type: 'meet.state', call, mic: p.mic, cam: p.cam };
    case 'meet.decline':
      if (
        p.reason !== 'declined' &&
        p.reason !== 'busy' &&
        p.reason !== 'failed' &&
        p.reason !== 'missed'
      )
        return null;
      return { v: 1, app: 'meet', type: 'meet.decline', call, reason: p.reason };
    case 'meet.cancel':
      return { v: 1, app: 'meet', type: 'meet.cancel', call };
    case 'meet.hangup':
      if (p.reason !== undefined && p.reason !== 'failed') return null;
      return p.reason
        ? { v: 1, app: 'meet', type: 'meet.hangup', call, reason: 'failed' }
        : { v: 1, app: 'meet', type: 'meet.hangup', call };
    case 'meet.offer':
    case 'meet.answer':
      if (!isSdp(p.sdp)) return null;
      return { v: 1, app: 'meet', type: p.type, call, sdp: p.sdp } as OfferPacket | AnswerPacket;
    case 'meet.ice': {
      if (!Array.isArray(p.c) || p.c.length > MAX_CANDIDATES) return null;
      if (p.done !== undefined && typeof p.done !== 'boolean') return null;
      const c = p.c.map(parseCandidate);
      if (c.some((x) => x === null)) return null;
      if (!c.length && !p.done) return null;
      const out: IcePacket = { v: 1, app: 'meet', type: 'meet.ice', call, c: c as IceCandidate[] };
      if (p.done) out.done = true;
      return out;
    }
    default:
      return null;
  }
}

/**
 * Whether a ring may still ring here, judged on this device's clock. `received`
 * is when this device got it. A ring is stale once its own lifetime has passed
 * since it arrived, or since it was sent allowing for clock skew. Rings travel
 * as ephemeral sends, which the SDK never queues, so a stale one is normally a
 * copy the workspace inbox held while Meet was closed.
 */
export function ringDeadline(ring: Pick<RingPacket, 'at' | 'ttl'>, received: number, now: number) {
  // Already too old when it arrived, even allowing for a slow sender clock.
  if (received - ring.at > ring.ttl + MAX_SKEW) return null;
  // A sender clock far ahead of ours cannot extend a ring past its lifetime after arrival.
  const deadline = received + ring.ttl;
  return deadline > now ? deadline : null;
}

/** Lowercase base-36 call IDs that sort roughly by creation time. */
export function newCallId(now = Date.now()) {
  let rand = '';
  const bytes = new Uint8Array(10);
  const c = (globalThis as { crypto?: { getRandomValues?: (a: Uint8Array) => Uint8Array } }).crypto;
  if (c?.getRandomValues) c.getRandomValues(bytes);
  else for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  for (const b of bytes) rand += (b % 36).toString(36);
  return now.toString(36).padStart(9, '0') + rand;
}

/**
 * Two people called each other at the same moment. Both sides keep the call
 * with the smaller ID, so they settle on the same one without another round
 * trip.
 */
export const glareWinner = (a: string, b: string) => (a < b ? a : b);
