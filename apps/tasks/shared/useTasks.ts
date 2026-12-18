import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Documents, Workspace } from '@suite/workspace';
import { deviceZone, dueChanges } from './calendar';
import { LIST_PREFIX, TASK_PREFIX, type List, type Task } from './schema';
import { listLists, listTasks, readListDoc, readTaskDoc } from './tasks';
import { ReminderClock, type Reminder } from './reminders';

// React state shared by the web and iPhone screens. Uses only React, so it
// runs under React DOM and React Native alike.

const FLUSH_MS = 500;

export function useTasks(w: Workspace, space: string, onRemind?: (r: Reminder) => void) {
  const [tasks, setTasks] = useState<ReadonlyMap<string, Task>>(new Map());
  const [lists, setLists] = useState<ReadonlyMap<string, List>>(new Map());
  const [ready, setReady] = useState(false);
  const [alerts, setAlerts] = useState<Reminder[]>([]);
  const pending = useRef(new Set<string>());
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const alive = useRef(true);
  const remind = useRef(onRemind);
  remind.current = onRemind;

  const putTask = useCallback((doc: string, task: Task | null) => {
    if (!alive.current) return;
    setTasks((prev) => {
      const next = new Map(prev);
      if (task) next.set(doc, task);
      else next.delete(doc);
      return next;
    });
  }, []);
  const putList = useCallback((doc: string, list: List | null) => {
    if (!alive.current) return;
    setLists((prev) => {
      const next = new Map(prev);
      if (list) next.set(doc, list);
      else next.delete(doc);
      return next;
    });
  }, []);

  const refresh = useCallback(
    async (doc: string) => {
      if (doc.startsWith(TASK_PREFIX)) putTask(doc, await readTaskDoc(w.data, space, doc));
      else if (doc.startsWith(LIST_PREFIX)) putList(doc, await readListDoc(w.data, space, doc));
    },
    [w, space, putTask, putList],
  );

  const flushPending = useCallback(async () => {
    clearTimeout(timer.current);
    timer.current = undefined;
    const docs = [...pending.current];
    pending.current.clear();
    for (const doc of docs)
      await w.data.flush(space, doc).catch(() => w.report('Could not save a task.'));
  }, [w, space]);

  // Typing flushes on a throttle, about twice a second.
  const flushSoon = useCallback(
    (doc: string) => {
      pending.current.add(doc);
      timer.current ??= setTimeout(() => void flushPending(), FLUSH_MS);
    },
    [flushPending],
  );

  useEffect(() => {
    alive.current = true;
    let version = 0;
    const loadAll = async () => {
      const n = ++version;
      try {
        const [t, l] = await Promise.all([listTasks(w.data, space), listLists(w.data, space)]);
        if (!alive.current || n !== version) return;
        setTasks(new Map(t.map((x) => [x.doc, x])));
        setLists(new Map(l.map((x) => [LIST_PREFIX + x.id, x])));
        setReady(true);
      } catch {
        if (alive.current) w.report('Could not read your tasks.');
      }
    };
    const off = w.onEvent((e) => {
      if (e.space_id !== space || typeof e.doc_id !== 'string') return;
      const doc = e.doc_id;
      if (!doc.startsWith(TASK_PREFIX) && !doc.startsWith(LIST_PREFIX)) return;
      if (e.type === 'data_changed') void refresh(doc);
      else if (e.type === 'data_doc_removed') {
        // Tasks never removes documents itself; honour one from elsewhere.
        pending.current.delete(doc);
        if (doc.startsWith(TASK_PREFIX)) putTask(doc, null);
        else putList(doc, null);
      }
    });
    void loadAll();
    return () => {
      alive.current = false;
      off();
      void flushPending();
    };
  }, [w, space, refresh, putTask, putList, flushPending]);

  // Tasks -> Calendar: publish `tasks.due` when a task's title, due date,
  // completion or deletion changes while this screen is open, from this
  // device or another. The first load only records what is there, because
  // Calendar rebuilds from documents with `listTaskDue` when it opens.
  const seen = useRef<ReadonlyMap<string, string> | null>(null);
  useEffect(() => {
    if (!ready) return;
    const all = [...tasks.values()].map((t) => ({
      id: t.id,
      title: t.title,
      due: t.due,
      complete: t.done,
      deleted: t.deleted,
    }));
    const { events, seen: next } = dueChanges(seen.current ?? new Map(), all);
    if (seen.current) for (const e of events) w.publish(e);
    seen.current = next;
  }, [w, tasks, ready]);

  // Device-local reminders, rescheduled whenever tasks change.
  const clock = useRef<ReminderClock | null>(null);
  useEffect(() => {
    const c = new ReminderClock((r) => {
      if (!alive.current) return;
      setAlerts((a) => [...a.filter((x) => x.taskId !== r.taskId), r]);
      remind.current?.(r);
    }, deviceZone);
    clock.current = c;
    return () => {
      c.stop();
      clock.current = null;
    };
  }, []);
  useEffect(() => {
    if (ready) clock.current?.sync(tasks.values());
  }, [tasks, ready]);

  // Runs an operation, reports failure and re-reads the documents it names.
  const act = useCallback(
    async <T>(docs: string[], fn: (data: Documents, space: string) => Promise<T>) => {
      try {
        const out = await fn(w.data, space);
        await Promise.all(docs.map(refresh));
        return out;
      } catch {
        w.report('Could not update tasks. Try again.');
        return undefined;
      }
    },
    [w, space, refresh],
  );

  const taskList = useMemo(() => [...tasks.values()], [tasks]);
  const listList = useMemo(() => [...lists.values()], [lists]);
  const byId = useMemo(() => new Map(taskList.map((t) => [t.id, t])), [taskList]);
  return {
    tasks: taskList,
    lists: listList,
    get: (id: string | null) => (id ? byId.get(id) ?? null : null),
    ready,
    alerts,
    dismissAlert: (taskId: string) => setAlerts((a) => a.filter((x) => x.taskId !== taskId)),
    refresh,
    act,
    flushSoon,
    flushPending,
  };
}
export type Tasks = ReturnType<typeof useTasks>;

// A controlled text field over a shared text collection. Each keystroke is
// applied as an edit from what the user last saw, in order, and merged with
// changes from other devices. `value` is the latest stored text.
export function useSharedText(
  value: string,
  write: (before: string, after: string) => Promise<string | undefined>,
) {
  const [draft, setDraft] = useState(value);
  const shown = useRef(value);
  const busy = useRef(0);
  const queue = useRef<Promise<unknown>>(Promise.resolve());
  useEffect(() => {
    if (!busy.current && value !== shown.current) {
      shown.current = value;
      setDraft(value);
    }
  }, [value]);
  const change = useCallback(
    (next: string) => {
      const before = shown.current;
      if (before === next) return;
      shown.current = next;
      setDraft(next);
      busy.current++;
      queue.current = queue.current
        .then(() => write(before, next))
        .catch(() => undefined)
        .then((merged) => {
          busy.current--;
          if (!busy.current && merged !== undefined && merged !== shown.current) {
            shown.current = merged;
            setDraft(merged);
          }
        });
    },
    [write],
  );
  return [draft, change] as const;
}

// Plain-language sync state for the header.
export function syncLabel(s: { address: string; devices: string[]; nearby: string[] }) {
  const others = s.devices.filter((d) => d !== s.address);
  const near = others.filter((d) => s.nearby.includes(d)).length;
  if (!others.length) return 'Saved on this device';
  if (near) return near === 1 ? 'Syncing with 1 device' : `Syncing with ${near} devices`;
  return 'Offline · changes sync when your devices reconnect';
}
