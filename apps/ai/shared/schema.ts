import { documentId } from '@suite/contracts';
import { encodeText, sha256Text } from '@suite/workspace/bytes';

// Document layout for Offline AI, schema version 1.
//
//   ai.job.<device>.<slot>     one AI request and its answer
//     map request   written only by the requesting device
//       v (int 1), job (text ID, '' when the slot is free), kind (text),
//       question (text), source (text: keep | docs | text), sourceId (text),
//       title (text), revision (text), text (text, the selection),
//       from (text device address), created (int ms), cancelled (bool)
//     map result    written by the device that runs the model
//       job (text, the request it answers), status (text), output (text),
//       error (text), worker (text device address), model (text label),
//       revision (text, copied from the request), started / finished (int ms)
//
//   ai.worker.<device>         one per device that can run a model
//     map meta      v, address, model (label), available (bool), reason, updated
//
// `<device>` is the first 8 hex digits of SHA-256 of the device address and
// `<slot>` runs from 00 to SLOTS - 1. A device writes only its own slots, so
// two devices queueing offline never pick the same document. Slots are reused
// oldest first, which bounds this app's share of the space's 1024-document
// ceiling: removed names count against it for good, so finished jobs are
// overwritten rather than removed. Overwriting a map value does not grow the
// snapshot (measured on real SDK replicas).
//
// The requester writes `request` and the worker writes `result`, so a request
// and its answer never contend for a key. The one exception is Remove: any of
// the person's devices may clear a finished job's text and answer. A result
// applies only while `result.job` equals `request.job`, so a reused slot never
// shows the previous answer.

export const VERSION = 1;
export const JOB_PREFIX = 'ai.job.';
export const WORKER_PREFIX = 'ai.worker.';
export const SLOTS = 20;
/** Largest selection, in UTF-8 bytes. Keeps a job document far below the 32 KiB group snapshot limit. */
export const MAX_TEXT_BYTES = 8 * 1024;
/** Largest stored answer, in UTF-8 bytes. */
export const MAX_OUTPUT_BYTES = 4 * 1024;
export const MAX_QUESTION = 300;
/** A run claimed by another worker this long ago with no answer is taken over. */
export const STALE_MS = 10 * 60 * 1000;

export const kinds = {
  summarize: { label: 'Summarize', verb: 'Summary' },
  actions: { label: 'Action items', verb: 'Action items' },
  ask: { label: 'Ask', verb: 'Answer' },
} as const;
export type Kind = keyof typeof kinds;
export const isKind = (v: unknown): v is Kind => typeof v === 'string' && v in kinds;
export type SourceKind = 'keep' | 'docs' | 'text';
export type Status = 'running' | 'done' | 'failed' | 'cancelled';

export type Request = {
  job: string;
  kind: Kind;
  question: string;
  source: SourceKind;
  sourceId: string;
  title: string;
  revision: string;
  text: string;
  from: string;
  created: number;
  cancelled: boolean;
};
export type Result = {
  job: string;
  status: Status;
  output: string;
  error: string;
  worker: string;
  model: string;
  revision: string;
  started: number;
  finished: number;
};
/** What a requester shows: queued until a worker claims the job. */
export type State = 'free' | 'queued' | Status;
export type Job = {
  doc: string;
  device: string;
  slot: number;
  request: Request | null;
  /** The result for this request only, or null. */
  result: Result | null;
  state: State;
};
export type Worker = {
  doc: string;
  address: string;
  model: string;
  available: boolean;
  reason: string;
  updated: number;
};

export const deviceKey = (address: string) => sha256Text(address).slice(0, 8);
export const slotDoc = (device: string, slot: number) =>
  documentId('ai', 'job', device + '.' + String(slot).padStart(2, '0'));
export const workerDoc = (address: string) => documentId('ai', 'worker', deviceKey(address));
export function parseSlot(doc: string) {
  const m = /^ai\.job\.([0-9a-f]{8})\.(\d{2})$/.exec(doc);
  if (!m) return null;
  const slot = Number(m[2]);
  return slot < SLOTS ? { device: m[1], slot } : null;
}

export function newJobId() {
  const alphabet = '0123456789abcdefghijklmnopqrstuvwxyz';
  const bytes = new Uint8Array(12);
  const c = (globalThis as { crypto?: { getRandomValues?(b: Uint8Array): Uint8Array } }).crypto;
  if (c?.getRandomValues) c.getRandomValues(bytes);
  else for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  return Date.now().toString(36) + '-' + Array.from(bytes, (b) => alphabet[b % 36]).join('');
}

export const byteLength = (s: string) => encodeText(s).length;
/** The longest prefix of `s` within `max` UTF-8 bytes, never splitting a code point. */
export function clip(s: string, max: number) {
  if (byteLength(s) <= max) return s;
  let bytes = 0,
    out = '';
  for (const ch of s) {
    const n = byteLength(ch);
    if (bytes + n > max) break;
    bytes += n;
    out += ch;
  }
  return out;
}

type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {});
const str = (v: unknown) => (typeof v === 'string' ? v : '');
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
const statuses: Status[] = ['running', 'done', 'failed', 'cancelled'];

/** Reads `docJson` of a job slot. Missing or unknown fields fall back so a partial copy still renders. */
export function parseJob(doc: string, json: unknown): Job | null {
  const where = parseSlot(doc);
  if (!where) return null;
  const root = obj(json);
  const q = obj(root.request);
  const r = obj(root.result);
  const request: Request | null =
    str(q.job) && isKind(q.kind)
      ? {
          job: str(q.job),
          kind: q.kind,
          question: str(q.question),
          source: q.source === 'keep' || q.source === 'docs' ? q.source : 'text',
          sourceId: str(q.sourceId),
          title: str(q.title),
          revision: str(q.revision),
          text: str(q.text),
          from: str(q.from),
          created: num(q.created),
          cancelled: q.cancelled === true,
        }
      : null;
  const result: Result | null =
    request && str(r.job) === request.job && statuses.includes(r.status as Status)
      ? {
          job: request.job,
          status: r.status as Status,
          output: str(r.output),
          error: str(r.error),
          worker: str(r.worker),
          model: str(r.model),
          revision: str(r.revision),
          started: num(r.started),
          finished: num(r.finished),
        }
      : null;
  const state: State = !request
    ? 'free'
    : result
      ? result.status
      : request.cancelled
        ? 'cancelled'
        : 'queued';
  return { doc, ...where, request, result, state };
}

export function parseWorker(doc: string, json: unknown): Worker | null {
  if (!doc.startsWith(WORKER_PREFIX)) return null;
  const meta = obj(obj(json).meta);
  if (!str(meta.address)) return null;
  return {
    doc,
    address: str(meta.address),
    model: str(meta.model),
    available: meta.available === true,
    reason: str(meta.reason),
    updated: num(meta.updated),
  };
}

/** Whether the requester may overwrite this slot: free, or its job reached an end. */
export const reusable = (j: Job) =>
  j.state === 'free' || j.state === 'done' || j.state === 'failed' || j.state === 'cancelled';

/**
 * The slot for a new request from `device`: the lowest unused number, else
 * the reusable slot with the oldest request. Null when every slot still waits.
 */
export function chooseSlot(device: string, jobs: Job[]): number | null {
  const mine = jobs.filter((j) => j.device === device);
  const used = new Set(mine.map((j) => j.slot));
  for (let i = 0; i < SLOTS; i++) if (!used.has(i)) return i;
  const free = mine
    .filter(reusable)
    .sort((a, b) => (a.request?.created ?? 0) - (b.request?.created ?? 0) || a.slot - b.slot);
  return free.length ? free[0].slot : null;
}

/** Newest first; free slots are dropped. */
export function sortJobs(jobs: Job[]) {
  return jobs
    .filter((j) => j.request)
    .sort(
      (a, b) =>
        b.request!.created - a.request!.created || (a.doc < b.doc ? -1 : a.doc > b.doc ? 1 : 0),
    );
}

/** The job a worker should run next, oldest first, or null. */
export function nextJob(jobs: Job[], me: string, now: number, skip: Set<string> = new Set()) {
  const due = jobs.filter((j) => {
    if (!j.request || j.request.cancelled || skip.has(j.request.job)) return false;
    if (j.state === 'queued') return true;
    // A run this device started but never finished: it stopped mid-way.
    if (j.state === 'running' && j.result)
      return j.result.worker === me || now - j.result.started > STALE_MS;
    return false;
  });
  due.sort((a, b) => a.request!.created - b.request!.created || (a.doc < b.doc ? -1 : 1));
  return due[0] ?? null;
}

// Prompts. Each request sends one instruction set and one prompt, so a model
// with a small context window (Apple's on-device model has about 4k tokens)
// still holds the whole selection, which MAX_TEXT_BYTES keeps near 2k tokens.

export const instructions: Record<Kind, string> = {
  summarize:
    'You summarize a note for the person who wrote it. Reply with 2 to 6 short bullet points, each starting with "- ". Use only facts in the note and keep its language. Do not add a title, preamble or closing remark.',
  actions:
    'You extract action items from a note for the person who wrote it. Reply with one line per action, each starting with "- [ ] ". Keep any owner, date or place the note gives. Use only what the note says. If there are no actions, reply exactly "No action items."',
  ask: 'You answer a question about a note for the person who wrote it. Use only the note. Answer in a few sentences. If the note does not contain the answer, say that the note does not say.',
};

export function prompt(req: Pick<Request, 'kind' | 'title' | 'text' | 'question'>) {
  const title = req.title.trim() ? 'Title: ' + req.title.trim() + '\n\n' : '';
  const note = title + 'Note:\n"""\n' + req.text + '\n"""';
  return req.kind === 'ask' ? note + '\n\nQuestion: ' + req.question.trim() : note;
}

/** Plain-text reply cleanup: no surrounding whitespace, capped for the job document. */
export function tidyOutput(text: string) {
  const out = text.replace(/\r\n?/g, '\n').trim();
  const capped = clip(out, MAX_OUTPUT_BYTES);
  return capped.length < out.length ? capped.trimEnd() + '…' : capped;
}

export function relativeTime(at: number, now = Date.now()) {
  const s = Math.max(0, Math.round((now - at) / 1000));
  if (s < 45) return 'just now';
  const m = Math.round(s / 60);
  if (m < 60) return m + ' min ago';
  const h = Math.round(m / 60);
  if (h < 24) return h + ' h ago';
  return new Date(at).toLocaleDateString();
}
export const seconds = (r: Result) =>
  r.finished && r.started ? ((r.finished - r.started) / 1000).toFixed(1) + ' s' : '';
