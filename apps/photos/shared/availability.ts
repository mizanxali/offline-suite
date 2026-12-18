// Where the bytes behind one hash are, as a pure state machine. No I/O, so
// the same rules drive the web and iPhone screens and run in plain tests.
//
//   idle --request--> requesting --saved--> done
//                       |   ^  \--unavailable (another holder left)--> requesting
//                       |   |
//                       |   retry
//                       v   |
//                     failed (declined, timeout, peer_gone, no holder ...)
//
// `saved` is accepted in every phase: bytes can arrive late, after a timeout,
// or because another app (Drive) fetched the same hash.

export type Transfer =
  | { phase: 'idle' }
  | { phase: 'requesting'; from: string; at: number; tried: string[] }
  | { phase: 'failed'; reason: string; at: number; tried: string[]; epoch: number }
  | { phase: 'done' };

export type TransferEvent =
  | { type: 'request'; from: string; at: number }
  | { type: 'saved' }
  | { type: 'unavailable'; from: string; reason: string; at: number; next?: string | null; epoch?: number }
  | { type: 'timeout'; at: number; epoch?: number }
  | { type: 'reset' };

export const IDLE: Transfer = { phase: 'idle' };

export function step(s: Transfer, e: TransferEvent): Transfer {
  switch (e.type) {
    case 'saved':
      return { phase: 'done' };
    case 'reset':
      return s.phase === 'done' ? s : IDLE;
    case 'request':
      if (s.phase === 'done') return s;
      return {
        phase: 'requesting',
        from: e.from,
        at: e.at,
        tried: s.phase === 'requesting' || s.phase === 'failed' ? merge(s.tried, e.from) : [e.from],
      };
    case 'unavailable':
      // Only the holder we are waiting on can end this attempt.
      if (s.phase !== 'requesting' || s.from !== e.from) return s;
      if (e.next)
        return { phase: 'requesting', from: e.next, at: e.at, tried: merge(s.tried, e.next) };
      return { phase: 'failed', reason: e.reason, at: e.at, tried: s.tried, epoch: e.epoch ?? 0 };
    case 'timeout':
      if (s.phase !== 'requesting') return s;
      return { phase: 'failed', reason: 'timeout', at: e.at, tried: s.tried, epoch: e.epoch ?? 0 };
  }
}
const merge = (list: string[], v: string) => (list.includes(v) ? list : [...list, v]);

export type Peers = { self: string; devices: string[]; nearby: string[] };

/**
 * Linked devices other than this one that recorded holding the bytes, nearby
 * ones first. Unlinked addresses are dropped: the shared file service only
 * asks linked devices.
 */
export function candidates(holders: string[], peers: Peers, exclude: string[] = []) {
  const linked = holders.filter(
    (h) => h !== peers.self && peers.devices.includes(h) && !exclude.includes(h),
  );
  const near = linked.filter((h) => peers.nearby.includes(h));
  return [...near, ...linked.filter((h) => !near.includes(h))];
}
/** The device to ask, or null. `nearbyOnly` skips holders that are away. */
export function pickHolder(holders: string[], peers: Peers, exclude: string[] = [], nearbyOnly = false) {
  const list = candidates(holders, peers, exclude);
  const first = list[0] ?? null;
  if (first && nearbyOnly && !peers.nearby.includes(first)) return null;
  return first;
}

/** What a screen shows for one image. */
export type Availability =
  | { status: 'none' }
  | { status: 'local' }
  | { status: 'peer'; holder: string }
  | { status: 'transferring'; from: string; waiting: boolean }
  | { status: 'unavailable'; reason: string; holders: string[] };

export function availability(input: {
  hash: string | null;
  local: boolean;
  transfer: Transfer;
  holders: string[];
  peers: Peers;
}): Availability {
  const { hash, local, transfer, holders, peers } = input;
  if (!hash) return { status: 'none' };
  if (local || transfer.phase === 'done') return { status: 'local' };
  if (transfer.phase === 'requesting')
    return {
      status: 'transferring',
      from: transfer.from,
      waiting: !peers.nearby.includes(transfer.from),
    };
  const linked = candidates(holders, peers);
  if (transfer.phase === 'failed') return { status: 'unavailable', reason: transfer.reason, holders: linked };
  if (!linked.length) return { status: 'unavailable', reason: 'no_holder', holders: [] };
  if (!peers.nearby.includes(linked[0]))
    return { status: 'unavailable', reason: 'holder_away', holders: linked };
  return { status: 'peer', holder: linked[0] };
}

/** Plain-language reason for an unavailable image. `name` labels a device address. */
export function describe(a: Availability, name: (address: string) => string = (x) => x) {
  switch (a.status) {
    case 'none':
      return 'No preview';
    case 'local':
      return 'On this device';
    case 'peer':
      return `Available from ${name(a.holder)}`;
    case 'transferring':
      return a.waiting ? `Waiting for ${name(a.from)}` : `Transferring from ${name(a.from)}`;
    case 'unavailable':
      switch (a.reason) {
        case 'no_holder':
          return 'Unavailable: no linked device has it';
        case 'holder_away':
          return `Unavailable: ${name(a.holders[0])} is away`;
        case 'declined':
        case 'evicted':
          return 'Unavailable: the other device no longer has it';
        case 'timeout':
          return 'Unavailable: the transfer timed out';
        case 'peer_gone':
          return 'Unavailable: the other device disconnected';
        case 'hash_mismatch':
        case 'invalid':
          return 'Unavailable: the bytes did not match';
        case 'rejected':
          return 'Unavailable: the request could not be sent';
        default:
          return 'Unavailable';
      }
  }
}
