import type { Documents, Workspace } from '@suite/workspace';
import { hasDoc } from '@suite/workspace';
import { listJobs, readJob } from './jobs';
import {
  JOB_PREFIX,
  VERSION,
  instructions,
  nextJob,
  parseWorker,
  prompt,
  tidyOutput,
  workerDoc,
  type Job,
  type Kind,
} from './schema';

// The worker answers queued requests with a local model. The Mac host starts
// one when the app launches (clients/macos/runtime.ts), so requests are
// answered while the window is closed or another app is open. It is portable:
// tests run it on real SDK replicas with a scripted model.

export type ModelStatus = { available: boolean; reason: string };
export interface Model {
  /** Shown on every answer, for example "Apple on-device model". */
  label: string;
  status(): Promise<ModelStatus>;
  generate(instructions: string, prompt: string): Promise<string>;
}
export type ModelErrorCode = 'context' | 'guardrail' | 'unavailable' | 'other';
export class ModelError extends Error {
  constructor(
    readonly code: ModelErrorCode,
    message: string,
  ) {
    super(message);
  }
}
/** Bridge errors arrive as "<code>: <message>" strings. */
export function toModelError(e: unknown): ModelError {
  if (e instanceof ModelError) return e;
  const text = e instanceof Error ? e.message : String(e);
  const m = /^(context|guardrail|unavailable|other): ([\s\S]*)$/.exec(text);
  return m ? new ModelError(m[1] as ModelErrorCode, m[2]) : new ModelError('other', text);
}

const friendly: Record<ModelErrorCode, string> = {
  context: 'The text is too long for the model even in parts. Select a shorter passage.',
  guardrail: 'The model declined to answer for this text.',
  unavailable: 'The model is not available on the Mac right now.',
  other: 'The model could not answer.',
};

/** Splits at the paragraph break nearest the middle, else the space, else the middle. */
export function halve(text: string): [string, string] {
  const mid = Math.floor(text.length / 2);
  for (const sep of ['\n\n', '\n', '. ', ' ']) {
    let best = -1;
    for (let i = text.indexOf(sep); i >= 0; i = text.indexOf(sep, i + 1))
      if (best < 0 || Math.abs(i - mid) < Math.abs(best - mid)) best = i;
    if (best > 0 && best + sep.length < text.length)
      return [text.slice(0, best + sep.length), text.slice(best + sep.length)];
  }
  return [text.slice(0, mid), text.slice(mid)];
}

type Ask = { kind: Kind; title: string; text: string; question: string };
/**
 * One request, or when the model reports that its context is full, the same
 * request on each half followed by a combining step. Two levels at most.
 */
export async function answer(model: Model, req: Ask, depth = 0): Promise<string> {
  try {
    return await model.generate(instructions[req.kind], prompt(req));
  } catch (e) {
    const err = toModelError(e);
    if (err.code !== 'context' || depth >= 2 || req.text.length < 200) throw err;
  }
  const parts = [];
  for (const half of halve(req.text)) parts.push(await answer(model, { ...req, text: half }, depth + 1));
  if (req.kind === 'actions') {
    const lines = parts.flatMap((p) => p.split('\n')).filter((l) => l.startsWith('- [ ] '));
    return [...new Set(lines)].join('\n') || 'No action items.';
  }
  // Combine the partial answers as a short note of their own.
  return model.generate(
    instructions[req.kind],
    prompt({ ...req, text: parts.map((p, i) => `Part ${i + 1}:\n${p}`).join('\n\n') }),
  );
}

const text = (value: string) => ({ kind: 'text' as const, value });
const int = (value: number) => ({ kind: 'int' as const, value });
const bool = (value: boolean) => ({ kind: 'bool' as const, value });

export type WorkerOptions = {
  now?: () => number;
  /** How often to check again while the model is unavailable and requests wait. */
  retryMs?: number;
  log?: (message: string, error?: unknown) => void;
};
export type RunningWorker = {
  /** Resolves once no scan is running or scheduled. */
  idle(): Promise<void>;
  stop(): void;
};

export function startWorker(workspace: Workspace, model: Model, options: WorkerOptions = {}): RunningWorker {
  const now = options.now ?? Date.now;
  const retryMs = options.retryMs ?? 60_000;
  const log = options.log ?? (() => {});
  const data: Documents = workspace.data;
  const me = workspace.snapshot().address;
  let space: string | null = null;
  let stopped = false;
  let loop: Promise<void> = Promise.resolve();
  let pending = false;
  let retry: ReturnType<typeof setTimeout> | undefined;
  /** Jobs that failed on this device in this run, so a bad one does not spin. */
  const tried = new Set<string>();

  async function announce(s: string, status: { available: boolean; reason: string }) {
    const doc = workerDoc(me);
    const exists = await hasDoc(data, s, doc);
    const current = exists ? parseWorker(doc, await data.docJson(s, doc)) : null;
    if (
      current &&
      current.model === model.label &&
      current.available === status.available &&
      current.reason === status.reason
    )
      return;
    if (!exists) await data.createDoc(s, doc);
    await data.mapSet(s, doc, 'meta', 'v', int(VERSION));
    await data.mapSet(s, doc, 'meta', 'address', text(me));
    await data.mapSet(s, doc, 'meta', 'model', text(model.label));
    await data.mapSet(s, doc, 'meta', 'available', bool(status.available));
    await data.mapSet(s, doc, 'meta', 'reason', text(status.reason));
    await data.mapSet(s, doc, 'meta', 'updated', int(now()));
    await data.flush(s, doc);
  }

  async function write(s: string, doc: string, fields: Record<string, string | number>) {
    for (const [key, value] of Object.entries(fields))
      await data.mapSet(s, doc, 'result', key, typeof value === 'number' ? int(value) : text(value));
    await data.flush(s, doc);
  }

  async function run(s: string, job: Job) {
    const req = job.request!;
    const started = now();
    await write(s, job.doc, {
      job: req.job,
      status: 'running',
      output: '',
      error: '',
      worker: me,
      model: model.label,
      revision: req.revision,
      started,
      finished: 0,
    });
    let output = '',
      error = '';
    if (!req.text.trim()) error = 'The request was removed before it ran.';
    else
      try {
        output = tidyOutput(
          await answer(model, { kind: req.kind, title: req.title, text: req.text, question: req.question }),
        );
        if (!output) error = 'The model returned an empty answer.';
      } catch (e) {
        const err = toModelError(e);
        log('ai: generation failed', err);
        error = friendly[err.code];
      }
    // The person may have cancelled or reused the slot meanwhile.
    const latest = await readJob(data, s, job.doc);
    if (!latest?.request || latest.request.job !== req.job) return;
    if (latest.request.cancelled) {
      await write(s, job.doc, { status: 'cancelled', output: '', error: '', finished: now() });
      return;
    }
    if (error) tried.add(req.job);
    await write(s, job.doc, {
      status: error ? 'failed' : 'done',
      output: error ? '' : output,
      error,
      finished: now(),
    });
  }

  async function scan() {
    while (pending && !stopped) {
      pending = false;
      const s = space;
      if (!s) return;
      const status = await model.status().catch((e) => ({ available: false, reason: String(e) }));
      await announce(s, status);
      const jobs = await listJobs(data, s);
      for (const job of jobs)
        if (job.state === 'cancelled' && job.result?.status === 'running' && job.result.worker === me)
          await write(s, job.doc, { status: 'cancelled', finished: now() });
      let job = nextJob(jobs, me, now(), tried);
      if (job && !status.available) {
        clearTimeout(retry);
        retry = setTimeout(() => kick(), retryMs);
        return;
      }
      while (job && !stopped && space === s) {
        await run(s, job);
        job = nextJob(await listJobs(data, s), me, now(), tried);
      }
    }
  }

  function kick() {
    if (stopped) return;
    pending = true;
    loop = loop.then(scan).catch((e) => log('ai: worker scan failed', e));
  }

  const offSnapshot = workspace.subscribe(() => {
    const s = workspace.snapshot().space;
    if (s !== space) {
      space = s;
      kick();
    }
  });
  const offEvents = workspace.onEvent((e) => {
    if (e.type === 'data_changed' && e.space_id === space && typeof e.doc_id === 'string')
      if (e.doc_id.startsWith(JOB_PREFIX)) kick();
  });
  space = workspace.snapshot().space;
  kick();

  return {
    async idle() {
      let last: Promise<void>;
      do {
        last = loop;
        await last;
      } while (last !== loop);
    },
    stop() {
      stopped = true;
      clearTimeout(retry);
      offSnapshot();
      offEvents();
    },
  };
}
