import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Workspace } from '@suite/workspace';
import { useWorkspace } from '@suite/ui';
import { cancel, forget, listJobs, listWorkers, request, RequestError, type NewRequest } from './jobs';
import { JOB_PREFIX, WORKER_PREFIX, sortJobs, type Job, type Worker } from './schema';
import { isSourceDoc, listSources, type Source } from './sources';

// React state for both screens (React only: no DOM or React Native imports).

export type Where =
  | { state: 'none'; text: string }
  | { state: 'here' | 'reachable' | 'away' | 'unavailable'; text: string; worker: Worker };

/** Where inference runs, for the label every screen shows. */
export function where(workers: Worker[], me: string, nearby: string[]): Where {
  const worker = workers.find((w) => w.available) ?? workers[0];
  if (!worker)
    return {
      state: 'none',
      text: 'Answers come from the model on your Mac. Open Offline Suite on the Mac once to set it up. Requests wait here until then.',
    };
  const model = worker.model || 'local model';
  if (!worker.available)
    return {
      state: 'unavailable',
      worker,
      text: `The Mac’s ${model} is unavailable${worker.reason ? ': ' + worker.reason : ''}. Requests wait until it is back.`,
    };
  if (worker.address === me) return { state: 'here', worker, text: `Runs on this device · ${model}` };
  if (nearby.includes(worker.address))
    return { state: 'reachable', worker, text: `Runs on your Mac · ${model} · connected` };
  return {
    state: 'away',
    worker,
    text: `Runs on your Mac · ${model}. The Mac is out of reach, so requests wait here and go when it reconnects.`,
  };
}

export function useAI(w: Workspace) {
  const snap = useWorkspace(w);
  const space = snap.space;
  const [jobs, setJobs] = useState<Job[]>([]);
  const [workers, setWorkers] = useState<Worker[]>([]);
  const [sources, setSources] = useState<Source[] | null>(null);
  const [loaded, setLoaded] = useState(false);
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    if (!space) return;
    let jobsTimer: ReturnType<typeof setTimeout> | undefined;
    let sourcesTimer: ReturnType<typeof setTimeout> | undefined;
    const loadJobs = async () => {
      try {
        const [j, k] = await Promise.all([listJobs(w.data, space), listWorkers(w.data, space)]);
        if (!alive.current) return;
        setJobs(sortJobs(j));
        setWorkers(k);
        setLoaded(true);
      } catch {
        if (alive.current) w.report('AI could not read its requests.');
      }
    };
    const loadSources = async () => {
      try {
        const s = await listSources(w.data, space);
        if (alive.current) setSources(s);
      } catch {
        if (alive.current) setSources([]);
      }
    };
    const off = w.onEvent((e) => {
      if (e.space_id !== space || typeof e.doc_id !== 'string') return;
      if (e.type !== 'data_changed' && e.type !== 'data_doc_removed') return;
      if (e.doc_id.startsWith(JOB_PREFIX) || e.doc_id.startsWith(WORKER_PREFIX)) {
        clearTimeout(jobsTimer);
        jobsTimer = setTimeout(loadJobs, 60);
      } else if (isSourceDoc(e.doc_id)) {
        clearTimeout(sourcesTimer);
        sourcesTimer = setTimeout(loadSources, 400);
      }
    });
    void loadJobs();
    void loadSources();
    return () => {
      alive.current = false;
      clearTimeout(jobsTimer);
      clearTimeout(sourcesTimer);
      off();
    };
  }, [w, space]);

  const ask = useCallback(
    async (r: NewRequest): Promise<string | null> => {
      if (!space) return 'Set up the workspace first.';
      try {
        await request(w.data, space, snap.address, r);
        return null;
      } catch (e) {
        if (e instanceof RequestError) return e.message;
        w.report('AI could not save the request.');
        return 'Could not save the request.';
      }
    },
    [w, space, snap.address],
  );
  const stop = useCallback(
    (job: Job) =>
      space ? cancel(w.data, space, job).catch(() => w.report('Could not cancel the request.')) : undefined,
    [w, space],
  );
  const remove = useCallback(
    (job: Job) =>
      space ? forget(w.data, space, job).catch(() => w.report('Could not remove the request.')) : undefined,
    [w, space],
  );
  /** Current source revisions, to flag answers whose source changed since. */
  const revisions = useMemo(() => {
    const map = new Map<string, string>();
    for (const s of sources ?? []) map.set(s.id, s.revision);
    return map;
  }, [sources]);

  return {
    snap,
    space,
    loaded,
    jobs,
    sources,
    revisions,
    where: where(workers, snap.address, snap.nearby),
    ask,
    stop,
    remove,
  };
}

/** A one-line status for a job card. */
export function stateLabel(job: Job, place: Where) {
  switch (job.state) {
    case 'queued':
      return place.state === 'reachable' || place.state === 'here'
        ? 'Waiting for the Mac'
        : 'Queued until your Mac is reachable';
    case 'running':
      return 'Generating on the Mac…';
    case 'done':
      return 'Done';
    case 'failed':
      return 'Failed';
    case 'cancelled':
      return 'Cancelled';
    default:
      return '';
  }
}

/**
 * Whether the source changed after this request captured it. Null when the
 * source is not on this device (pasted text, or a removed note).
 */
export function sourceChanged(job: Job, revisions: Map<string, string>) {
  const r = job.request;
  if (!r || !r.sourceId || !r.revision) return null;
  const now = revisions.get(r.sourceId);
  return now === undefined ? null : now !== r.revision;
}
