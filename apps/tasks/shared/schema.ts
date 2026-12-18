import { documentId } from '@suite/contracts';
import { TASK_PREFIX, dueEnd, parseDue, taskDoc, taskIdOf, type Due } from './calendar';

// Document layout for Offline Tasks, schema version 1.
//
// One document per task and one per list, so concurrent creates never touch
// the same document and each task's due date is one calendar entry. Every
// independently editable field has its own key or collection.
//
//   tasks.task.<taskId>
//     map  meta    v (int 1), list (text, list ID), parent (text, parent task
//                  ID or ''), order (text, orderBetween key among siblings),
//                  due (text, JSON due date, see calendar.ts; absent = none),
//                  deleted (bool), created / edited (int ms)
//     text title   collaborative title
//     text notes   collaborative details
//     map  status  done (bool), completed (int ms, when it was last completed)
//
//   tasks.list.<listId>
//     map  meta    v (int 1), title (text, last writer wins), deleted (bool),
//                  created (int ms)
//
// The built-in list `default` ("My Tasks") needs no document. One is created
// only to rename it, and its title is a map value rather than text, so two
// devices naming it offline settle on one title instead of concatenating.
//
// Completion lives apart from position and due date, so completing a task on
// one device while another moves or reschedules it keeps both changes.
// A collection name belongs to exactly one type for the life of a document.
export const SCHEMA = 1;
export const LIST_PREFIX = 'tasks.list.';
export { TASK_PREFIX, taskDoc, taskIdOf };
export const DEFAULT_LIST = 'default';
export const DEFAULT_TITLE = 'My Tasks';
export const C = {
  meta: 'meta',
  title: 'title',
  notes: 'notes',
  status: 'status',
} as const;

export const listDoc = (id: string) => documentId('tasks', 'list', id);
export const listIdOf = (doc: string) =>
  doc.startsWith(LIST_PREFIX) && doc.length > LIST_PREFIX.length
    ? doc.slice(LIST_PREFIX.length)
    : null;

// IDs only need to be unique and stable. Hermes lacks crypto.randomUUID, so
// use time plus randomness.
export function newId() {
  const rand = Array.from({ length: 8 }, () => Math.floor(Math.random() * 36).toString(36));
  return Date.now().toString(36) + '-' + rand.join('');
}
export const isId = (v: unknown): v is string =>
  typeof v === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(v);

export const MAX_TITLE = 500;
export const MAX_LIST_TITLE = 80;

export type Task = {
  id: string;
  doc: string;
  version: number;
  list: string;
  /** Parent task ID, or '' for a top-level task. */
  parent: string;
  /** '' when the task has no valid sort key yet; it sorts last. */
  order: string;
  title: string;
  notes: string;
  done: boolean;
  completed: number;
  due: Due | null;
  deleted: boolean;
  created: number;
  edited: number;
};
export type List = {
  id: string;
  title: string;
  deleted: boolean;
  created: number;
  /** False when tasks name the list but its document has not arrived. */
  present: boolean;
};

type Json = Record<string, unknown>;
const obj = (v: unknown): Json =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {};
const num = (v: unknown, d = 0) => (typeof v === 'number' && Number.isFinite(v) ? v : d);
const str = (v: unknown, d = '') => (typeof v === 'string' ? v : d);

// The keys orderBetween accepts.
export const validKey = (v: unknown): v is string =>
  typeof v === 'string' && /^[0-9A-Za-z]+$/.test(v) && !v.endsWith('0');
const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
/** Position order: by key, keyless last, ties by ID so every replica agrees. */
export const byOrder = (a: Pick<Task, 'order' | 'id'>, b: Pick<Task, 'order' | 'id'>) =>
  (a.order ? (b.order ? cmp(a.order, b.order) : -1) : b.order ? 1 : 0) || cmp(a.id, b.id);

// Reads `docJson` output. Unknown or missing fields fall back to defaults so
// a partially replicated or newer task still renders.
export function parseTask(doc: string, json: unknown): Task | null {
  const id = taskIdOf(doc);
  if (!id) return null;
  const root = obj(json);
  const meta = obj(root[C.meta]);
  const status = obj(root[C.status]);
  const parent = str(meta.parent);
  return {
    id,
    doc,
    version: num(meta.v, SCHEMA),
    list: isId(meta.list) ? meta.list : DEFAULT_LIST,
    parent: isId(parent) && parent !== id ? parent : '',
    order: validKey(meta.order) ? meta.order : '',
    title: str(root[C.title]),
    notes: str(root[C.notes]),
    done: status.done === true,
    completed: num(status.completed),
    due: parseDue(meta.due),
    deleted: meta.deleted === true,
    created: num(meta.created),
    edited: num(meta.edited),
  };
}

export function parseList(doc: string, json: unknown): List | null {
  const id = listIdOf(doc);
  if (!id) return null;
  const meta = obj(obj(json)[C.meta]);
  return {
    id,
    title: str(meta.title).trim() || (id === DEFAULT_LIST ? DEFAULT_TITLE : 'Untitled list'),
    deleted: id !== DEFAULT_LIST && meta.deleted === true,
    created: num(meta.created),
    present: true,
  };
}

export const defaultList = (): List => ({
  id: DEFAULT_LIST,
  title: DEFAULT_TITLE,
  deleted: false,
  created: 0,
  present: true,
});

/**
 * The lists to show: the built-in list first, then every list that is not
 * deleted, oldest first. A list that tasks name but whose document has not
 * arrived yet shows as "Untitled list" rather than hiding its tasks.
 */
export function visibleLists(lists: Iterable<List>, tasks: Iterable<Task>) {
  const byId = new Map<string, List>();
  byId.set(DEFAULT_LIST, defaultList());
  for (const l of lists) byId.set(l.id, l.id === DEFAULT_LIST ? { ...l, deleted: false } : l);
  for (const t of tasks)
    if (!t.deleted && !byId.has(t.list))
      byId.set(t.list, { id: t.list, title: 'Untitled list', deleted: false, created: Infinity, present: false });
  const rest = [...byId.values()]
    .filter((l) => l.id !== DEFAULT_LIST && !l.deleted)
    .sort((a, b) => a.created - b.created || cmp(a.id, b.id));
  return [byId.get(DEFAULT_LIST)!, ...rest];
}

/**
 * The list a task shows in. A task added on another device to a list that
 * was deleted meanwhile moves to the built-in list instead of disappearing.
 */
export function effectiveList(task: Pick<Task, 'list'>, lists: ReadonlyMap<string, List>) {
  return lists.get(task.list)?.deleted ? DEFAULT_LIST : task.list;
}

export type Node = { task: Task; children: Task[] };
export type ListView = {
  /** Open top-level tasks in position order, each with its open subtasks. */
  open: Node[];
  /** Completed tasks, most recently completed first. */
  completed: Task[];
};

/**
 * Builds one list's view. A subtask stays under its parent only while the
 * parent is open, top-level, not deleted and in the same list. Otherwise it
 * shows as a top-level task, so a subtask added offline to a parent another
 * device deleted or completed is never hidden.
 */
export function buildView(tasks: Iterable<Task>, listId: string, lists: Iterable<List> = []): ListView {
  const listMap = new Map([...lists].map((l) => [l.id, l]));
  const live = [...tasks].filter((t) => !t.deleted && effectiveList(t, listMap) === listId);
  const byId = new Map(live.map((t) => [t.id, t]));
  const nests = (t: Task) => {
    if (!t.parent) return false;
    const p = byId.get(t.parent);
    return !!p && !p.parent && !p.done;
  };
  const open = live.filter((t) => !t.done);
  const top = open.filter((t) => !nests(t)).sort(byOrder);
  const children = new Map<string, Task[]>();
  for (const t of open)
    if (nests(t)) children.set(t.parent, [...(children.get(t.parent) ?? []), t]);
  return {
    open: top.map((task) => ({ task, children: (children.get(task.id) ?? []).sort(byOrder) })),
    completed: live
      .filter((t) => t.done)
      .sort((a, b) => b.completed - a.completed || cmp(a.id, b.id)),
  };
}

/** Siblings of a position: tasks with the same list and parent, sorted, excluding deleted. */
export function siblings(tasks: Iterable<Task>, list: string, parent: string) {
  return [...tasks]
    .filter((t) => !t.deleted && t.list === list && t.parent === parent)
    .sort(byOrder);
}

/** Open tasks per list, for the sidebar. */
export function openCounts(tasks: Iterable<Task>, lists: Iterable<List>) {
  const listMap = new Map([...lists].map((l) => [l.id, l]));
  const out = new Map<string, number>();
  for (const t of tasks)
    if (!t.deleted && !t.done) {
      const l = effectiveList(t, listMap);
      out.set(l, (out.get(l) ?? 0) + 1);
    }
  return out;
}

// ---- Due date display ----------------------------------------------------

const pad = (n: number) => String(n).padStart(2, '0');
/** A Date's calendar day in this device's local time as YYYY-MM-DD. */
export const localDate = (d: Date) =>
  `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
/** YYYY-MM-DD `days` after `date`. */
export function addDays(date: string, days: number) {
  const [y, m, d] = date.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

/**
 * A short label for a due date relative to `now` on this device, such as
 * "Today", "Tomorrow 09:00" or "Mon 21 Dec". A due date in another zone keeps
 * its wall time and names the zone.
 */
export function dueLabel(due: Due, now: Date, zone: string) {
  const today = localDate(now);
  const day =
    due.date === today
      ? 'Today'
      : due.date === addDays(today, 1)
        ? 'Tomorrow'
        : due.date === addDays(today, -1)
          ? 'Yesterday'
          : formatDate(due.date, due.date.slice(0, 4) !== today.slice(0, 4));
  const time = due.time ? ' ' + due.time : '';
  const where = due.time && due.zone !== zone ? ' ' + shortZone(due.zone) : '';
  return day + time + where;
}
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
// Formatted by hand so web and Hermes show the same text.
export function formatDate(date: string, year = false) {
  const [y, m, d] = date.split('-').map(Number);
  const w = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  return `${DAYS[w]} ${d} ${MONTHS[m - 1]}${year ? ' ' + y : ''}`;
}
export const shortZone = (zone: string) => zone.split('/').pop()!.replace(/_/g, ' ');

/** True when an open task's due date has passed. */
export const isOverdue = (t: Pick<Task, 'done' | 'due'>, now: number) =>
  !t.done && !!t.due && dueEnd(t.due) <= now;
