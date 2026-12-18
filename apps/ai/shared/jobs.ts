import { hasDoc, listDocsByPrefix, type Documents } from '@suite/workspace';
import {
  JOB_PREFIX,
  MAX_QUESTION,
  MAX_TEXT_BYTES,
  VERSION,
  WORKER_PREFIX,
  byteLength,
  chooseSlot,
  deviceKey,
  newJobId,
  parseJob,
  parseWorker,
  reusable,
  slotDoc,
  type Job,
  type Kind,
  type SourceKind,
  type Worker,
} from './schema';

// Requester operations. Every device can queue requests. Nothing here needs a
// model or a reachable Mac: requests are documents that replicate whenever
// the devices next meet.

const text = (value: string) => ({ kind: 'text' as const, value });
const int = (value: number) => ({ kind: 'int' as const, value });
const bool = (value: boolean) => ({ kind: 'bool' as const, value });

/** A name another device removed refuses reads, so a failed read is skipped. */
export async function readJob(data: Documents, space: string, doc: string) {
  if (!(await hasDoc(data, space, doc))) return null;
  return parseJob(doc, await data.docJson(space, doc));
}
export async function listJobs(data: Documents, space: string) {
  const docs = await listDocsByPrefix(data, space, JOB_PREFIX);
  const jobs = await Promise.all(docs.map((d) => readJob(data, space, d).catch(() => null)));
  return jobs.filter((j): j is Job => j !== null);
}
export async function listWorkers(data: Documents, space: string) {
  const docs = await listDocsByPrefix(data, space, WORKER_PREFIX);
  const out: Worker[] = [];
  for (const doc of docs) {
    const w = await data
      .docJson(space, doc)
      .then((json) => parseWorker(doc, json))
      .catch(() => null);
    if (w) out.push(w);
  }
  return out.sort((a, b) => b.updated - a.updated);
}

export type NewRequest = {
  kind: Kind;
  text: string;
  question?: string;
  source: SourceKind;
  sourceId?: string;
  title?: string;
  revision?: string;
};
export class RequestError extends Error {}

/** Checks a request before it is written. Returns the problem to show, or null. */
export function problem(r: NewRequest) {
  if (!r.text.trim()) return 'Select some text first.';
  if (byteLength(r.text) > MAX_TEXT_BYTES)
    return `The selection is too long. Select up to ${MAX_TEXT_BYTES / 1024} KB of text (about 1,300 words).`;
  if (r.kind === 'ask' && !r.question?.trim()) return 'Type a question first.';
  if ((r.question ?? '').length > MAX_QUESTION) return `Keep the question under ${MAX_QUESTION} characters.`;
  return null;
}

/**
 * Queues a request in this device's next slot and flushes it. Returns the job
 * document. Throws RequestError when the request is invalid or when every
 * slot is still waiting for an answer.
 */
export async function request(
  data: Documents,
  space: string,
  address: string,
  r: NewRequest,
  now = Date.now(),
) {
  const bad = problem(r);
  if (bad) throw new RequestError(bad);
  const device = deviceKey(address);
  const slot = chooseSlot(device, await listJobs(data, space));
  if (slot === null)
    throw new RequestError(
      'Twenty requests are already waiting for your Mac. Cancel one or wait for answers.',
    );
  const doc = slotDoc(device, slot);
  const job = newJobId();
  if (!(await hasDoc(data, space, doc))) await data.createDoc(space, doc);
  const set = (key: string, value: Parameters<Documents['mapSet']>[4]) =>
    data.mapSet(space, doc, 'request', key, value);
  await set('v', int(VERSION));
  await set('kind', text(r.kind));
  await set('question', text(r.kind === 'ask' ? (r.question ?? '').trim() : ''));
  await set('source', text(r.source));
  await set('sourceId', text(r.sourceId ?? ''));
  await set('title', text(r.title ?? ''));
  await set('revision', text(r.revision ?? ''));
  await set('text', text(r.text));
  await set('from', text(address));
  await set('created', int(now));
  await set('cancelled', bool(false));
  // Written last: a reader that sees the new ID sees the rest of the request.
  await set('job', text(job));
  await data.flush(space, doc);
  return { doc, job };
}

/** Stops a queued or running request. A worker that already answered keeps its answer. */
export async function cancel(data: Documents, space: string, job: Job) {
  if (!job.request || reusable(job)) return;
  await data.mapSet(space, job.doc, 'request', 'cancelled', bool(true));
  await data.flush(space, job.doc);
}

/**
 * Removes a request from history by clearing its text and answer. The
 * document stays so the slot can be reused without spending another name.
 */
export async function forget(data: Documents, space: string, job: Job) {
  if (!job.request) return;
  if (!reusable(job)) await cancel(data, space, job);
  for (const key of ['text', 'title', 'question', 'sourceId', 'revision'])
    await data.mapSet(space, job.doc, 'request', key, text(''));
  await data.mapSet(space, job.doc, 'request', 'job', text(''));
  if (job.result) {
    await data.mapSet(space, job.doc, 'result', 'output', text(''));
    await data.mapSet(space, job.doc, 'result', 'error', text(''));
  }
  await data.flush(space, job.doc);
}
