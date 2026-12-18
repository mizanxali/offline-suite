import { listDocsByPrefix, readMap, type Documents } from '@suite/workspace';
import { isAddress, isCallId } from './protocol';

// The call log. It lives in the data space `meet.local`, which is neither a
// peer address nor a group ID, so the SDK keeps it on this device: it survives
// restarts and is never copied to linked devices. Each device keeps its own
// history, like a phone.
//
//   meet.log.<nnnnnn>  map `calls`: <callId> → CallRecord JSON, up to BATCH per document
//
// The log is also the record of every call ID this device has seen, so a
// repeated or held ring for a finished call never rings again.

export const LOCAL_SPACE = 'meet.local';
export const LOG_PREFIX = 'meet.log.';
export const SCHEMA_VERSION = 1;
export const BATCH = 200;
/** Batches read at startup. Older calls stay stored but are not shown. */
export const LOADED_BATCHES = 3;

export type Outcome =
  'completed' | 'missed' | 'declined' | 'busy' | 'no-answer' | 'cancelled' | 'failed';
export const OUTCOMES: readonly Outcome[] = [
  'completed',
  'missed',
  'declined',
  'busy',
  'no-answer',
  'cancelled',
  'failed',
];

export type CallRecord = {
  v: 1;
  id: string;
  peer: string;
  dir: 'out' | 'in';
  /** Started with the camera on. */
  video: boolean;
  /** This device's clock when the call started or first rang here. */
  at: number;
  /** When media first flowed. */
  connected?: number;
  ended: number;
  outcome: Outcome;
};

export const logDoc = (n: number) => LOG_PREFIX + String(n).padStart(6, '0');
const batchOf = (doc: string) => Number(doc.slice(LOG_PREFIX.length));

export function encodeRecord(r: CallRecord) {
  const out: CallRecord = {
    v: 1,
    id: r.id,
    peer: r.peer,
    dir: r.dir,
    video: r.video,
    at: r.at,
    ended: r.ended,
    outcome: r.outcome,
  };
  if (r.connected !== undefined) out.connected = r.connected;
  return JSON.stringify(out);
}

const isTime = (v: unknown): v is number =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
export function parseRecord(id: string, value: unknown): CallRecord | null {
  if (typeof value !== 'string') return null;
  let o: Record<string, unknown>;
  try {
    o = JSON.parse(value);
  } catch {
    return null;
  }
  if (
    !o ||
    typeof o !== 'object' ||
    o.v !== 1 ||
    o.id !== id ||
    !isCallId(id) ||
    !isAddress(o.peer)
  )
    return null;
  if (o.dir !== 'out' && o.dir !== 'in') return null;
  if (typeof o.video !== 'boolean' || !isTime(o.at) || !isTime(o.ended)) return null;
  if (!OUTCOMES.includes(o.outcome as Outcome)) return null;
  if (o.connected !== undefined && !isTime(o.connected)) return null;
  return o as unknown as CallRecord;
}

/** Device-local call history: append-only per call ID, newest first. */
export class CallLog {
  private records = new Map<string, CallRecord>();
  private batch = 0;
  private inBatch = 0;
  private chain: Promise<unknown> = Promise.resolve();
  constructor(private data: Documents) {}

  async load() {
    const docs = (await listDocsByPrefix(this.data, LOCAL_SPACE, LOG_PREFIX)).filter((d) =>
      /^meet\.log\.\d{6}$/.test(d),
    );
    const recent = docs.slice(-LOADED_BATCHES);
    for (const doc of recent) {
      const calls = await readMap(this.data, LOCAL_SPACE, doc, 'calls');
      for (const [id, value] of Object.entries(calls)) {
        const r = parseRecord(id, value);
        if (r) this.records.set(id, r);
      }
      if (doc === recent[recent.length - 1]) {
        this.batch = batchOf(doc);
        this.inBatch = Object.keys(calls).length;
      }
    }
  }

  has(id: string) {
    return this.records.has(id);
  }
  get(id: string) {
    return this.records.get(id) ?? null;
  }
  /** Newest first. */
  list(limit = 100) {
    return [...this.records.values()]
      .sort((a, b) => b.at - a.at || (a.id < b.id ? 1 : -1))
      .slice(0, limit);
  }

  /** Stores a finished call once. A second record for the same ID is ignored. */
  add(r: CallRecord) {
    if (this.records.has(r.id)) return Promise.resolve(false);
    this.records.set(r.id, r);
    const write = this.chain.then(async () => {
      if (this.inBatch >= BATCH) {
        this.batch++;
        this.inBatch = 0;
      }
      const doc = logDoc(this.batch);
      await this.data.mapSet(LOCAL_SPACE, doc, 'calls', r.id, {
        kind: 'text',
        value: encodeRecord(r),
      });
      await this.data.flush(LOCAL_SPACE, doc);
      this.inBatch++;
      return true;
    });
    this.chain = write.catch(() => {});
    return write;
  }

  /** Waits for pending writes. */
  idle() {
    return this.chain;
  }
}

export function outcomeLabel(r: Pick<CallRecord, 'outcome' | 'dir'>) {
  switch (r.outcome) {
    case 'completed':
      return r.dir === 'out' ? 'Outgoing' : 'Incoming';
    case 'missed':
      return 'Missed';
    case 'declined':
      return r.dir === 'out' ? 'Declined' : 'You declined';
    case 'busy':
      return r.dir === 'out' ? 'Busy' : 'Missed while on a call';
    case 'no-answer':
      return 'No answer';
    case 'cancelled':
      return r.dir === 'out' ? 'Cancelled' : 'Missed';
    case 'failed':
      return 'Could not connect';
  }
}

export function duration(ms: number) {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}
