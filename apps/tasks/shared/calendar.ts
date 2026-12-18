import { documentId, type Integration } from '@suite/contracts';
import { hasDoc, listDocsByPrefix, type Documents } from '@suite/workspace';

// The Tasks -> Calendar interface. Tasks owns the source records; Calendar
// reads them through this file or keeps a derived view it can rebuild. This
// file imports only `@suite/workspace` and `@suite/contracts`, so Calendar can
// import it directly. It never writes, and never reads a document it has not
// listed, because reading a missing name creates an empty local copy on the
// real SDK.
//
// Pinned schema (version 1) of the fields Calendar needs:
//
//   tasks.task.<taskId>
//     map  meta    v (int 1), deleted (bool), due (text, see below), …
//     text title   the task title
//     map  status  done (bool), completed (int ms)
//
// `meta.due` is one text value, so a date, time and zone are always replaced
// together: JSON `{"date":"2026-12-20","time":"09:00","zone":"Europe/London"}`
// with `time` null for an all-day date. Absent means no due date.
//
// The `tasks.due` contract event carries `due` as
//   'YYYY-MM-DD'        an all-day date, which is the same calendar day in any zone
//   'YYYY-MM-DDTHH:MM'  a wall-clock time in `zone` (IANA name), like iCalendar TZID
// and `due: null` when the task has no due date or was deleted, which tells a
// consumer to drop its entry. Entries are keyed by task ID, so moving a due
// date replaces the one entry rather than adding a second.

export type TaskDueEvent = Extract<Integration, { type: 'tasks.due' }>;
export type Due = { date: string; time: string | null; zone: string };

export const TASK_PREFIX = 'tasks.task.';
export const taskDoc = (taskId: string) => documentId('tasks', 'task', taskId);
export const taskIdOf = (doc: string) =>
  doc.startsWith(TASK_PREFIX) && doc.length > TASK_PREFIX.length
    ? doc.slice(TASK_PREFIX.length)
    : null;

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const TIME = /^([01]\d|2[0-3]):([0-5]\d)$/;

/** True for a real calendar date written as YYYY-MM-DD. */
export function isDate(v: unknown): v is string {
  if (typeof v !== 'string') return false;
  const m = DATE.exec(v);
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const t = new Date(Date.UTC(y, mo - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === mo - 1 && t.getUTCDate() === d;
}
export const isTime = (v: unknown): v is string => typeof v === 'string' && TIME.test(v);

const zones = new Map<string, boolean>();
/** True for a time zone name this runtime's Intl accepts, such as Europe/London or UTC. */
export function isZone(v: unknown): v is string {
  if (typeof v !== 'string' || !v || v.length > 64) return false;
  let ok = zones.get(v);
  if (ok === undefined) {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: v });
      ok = true;
    } catch {
      ok = false;
    }
    zones.set(v, ok);
  }
  return ok;
}

/** This device's IANA time zone, or UTC when the runtime does not report one. */
export function deviceZone() {
  try {
    const z = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (isZone(z)) return z;
  } catch {
    // Fall through.
  }
  return 'UTC';
}

/** The stored form of a due date. */
export function encodeDue(due: Due) {
  return JSON.stringify({ date: due.date, time: due.time, zone: due.zone });
}

/**
 * Reads a stored due date. Null when absent or malformed. An unknown zone
 * (a newer runtime's name) is kept as text so it is not lost on rewrite.
 */
export function parseDue(raw: unknown): Due | null {
  if (typeof raw !== 'string' || raw.length > 256) return null;
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!v || typeof v !== 'object') return null;
  const { date, time, zone } = v as Record<string, unknown>;
  if (!isDate(date)) return null;
  if (time != null && !isTime(time)) return null;
  return {
    date,
    time: time ?? null,
    zone: typeof zone === 'string' && zone && zone.length <= 64 ? zone : 'UTC',
  };
}

/** The contract's `due` string for a due date. */
export const dueString = (due: Due | null) =>
  due ? (due.time ? `${due.date}T${due.time}` : due.date) : null;

/** Parses a contract `due` string and its zone back into a due date. */
export function fromDueString(due: string | null, zone: string): Due | null {
  if (!due) return null;
  const [date, time] = due.split('T');
  if (!isDate(date) || (time !== undefined && !isTime(time))) return null;
  return { date, time: time ?? null, zone };
}

// Offset of `zone` from UTC at the instant `utc`, in ms.
function offset(utc: number, zone: string) {
  const parts: Record<string, string> = {};
  const f = new Intl.DateTimeFormat('en-US', {
    timeZone: zone,
    hour12: false,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
  for (const p of f.formatToParts(new Date(utc))) parts[p.type] = p.value;
  const wall = Date.UTC(
    Number(parts.year),
    Number(parts.month) - 1,
    Number(parts.day),
    Number(parts.hour) % 24,
    Number(parts.minute),
    Number(parts.second),
  );
  return wall - Math.floor(utc / 1000) * 1000;
}

/**
 * The UTC instant of a wall-clock date and time in `zone`, in ms. A time that
 * a daylight-saving change skips resolves to the instant after the gap; a
 * repeated time resolves to its first occurrence. When the runtime cannot
 * resolve the zone, the device's own zone is used.
 */
export function zonedTimeToUtc(date: string, time: string | null, zone: string) {
  const [y, m, d] = date.split('-').map(Number);
  const [hh, mm] = (time ?? '00:00').split(':').map(Number);
  const wall = Date.UTC(y, m - 1, d, hh, mm);
  if (!isZone(zone)) return new Date(y, m - 1, d, hh, mm).getTime();
  try {
    // The zone's offsets a day either side cover any transition near `wall`.
    const DAY = 86400000;
    const before = wall - offset(wall - DAY, zone);
    const after = wall - offset(wall + DAY, zone);
    const valid = [before, after]
      .filter((c) => wall - offset(c, zone) === c)
      .sort((a, b) => a - b);
    // In a skipped hour no instant shows `wall`; the old offset lands after the gap.
    return valid[0] ?? before;
  } catch {
    return new Date(y, m - 1, d, hh, mm).getTime();
  }
}

/** When a due date starts: the timed instant, or midnight in its zone for an all-day date. */
export const dueInstant = (due: Due) => zonedTimeToUtc(due.date, due.time, due.zone);
/** When a due date has passed: the timed instant, or the end of the day in its zone. */
export function dueEnd(due: Due) {
  if (due.time) return dueInstant(due);
  const [y, m, d] = due.date.split('-').map(Number);
  const next = new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10);
  return zonedTimeToUtc(next, null, due.zone);
}

/** The fields of a task that Calendar sees. */
export type DueFields = {
  id: string;
  title: string;
  due: Due | null;
  complete: boolean;
  deleted: boolean;
};
/** Builds the contract event. A deleted task publishes `due: null`. */
export function toDueEvent(t: DueFields): TaskDueEvent {
  return {
    v: 1,
    type: 'tasks.due',
    id: t.id,
    title: t.title,
    due: t.deleted ? null : dueString(t.due),
    zone: t.due?.zone ?? deviceZone(),
    complete: t.complete,
  };
}

type Json = Record<string, unknown>;
const obj = (v: unknown): Json =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {};

/** Reads the Calendar fields from a task document's `docJson`. */
export function dueFields(doc: string, json: unknown): DueFields | null {
  const id = taskIdOf(doc);
  if (!id) return null;
  const root = obj(json);
  const meta = obj(root.meta);
  return {
    id,
    title: typeof root.title === 'string' ? root.title : '',
    due: parseDue(meta.due),
    complete: obj(root.status).done === true,
    deleted: meta.deleted === true,
  };
}

/**
 * One task as a `tasks.due` event, or null when this device does not hold
 * it. A task without a due date or a deleted task gives `due: null`.
 */
export async function readTaskDue(data: Documents, space: string, taskId: string) {
  const doc = taskDoc(taskId);
  try {
    if (!(await hasDoc(data, space, doc))) return null;
    const fields = dueFields(doc, await data.docJson(space, doc));
    return fields ? toDueEvent(fields) : null;
  } catch {
    // A name another device removed refuses reads.
    return null;
  }
}

/** Orders events by due date (all-day before timed on the same day), then by task ID. */
export function byDue(a: TaskDueEvent, b: TaskDueEvent) {
  const x = a.due ?? '',
    y = b.due ?? '';
  return x < y ? -1 : x > y ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/**
 * Every task this device holds that has a due date and is not deleted, as
 * `tasks.due` events sorted by due date. Completed tasks are included with
 * `complete: true`. Use it to rebuild a calendar view when the screen opens.
 */
export async function listTaskDue(data: Documents, space: string): Promise<TaskDueEvent[]> {
  const docs = await listDocsByPrefix(data, space, TASK_PREFIX);
  const all = await Promise.all(
    docs.map((doc) => {
      const id = taskIdOf(doc);
      return id ? readTaskDue(data, space, id) : null;
    }),
  );
  return all.filter((e): e is TaskDueEvent => !!e && e.due !== null).sort(byDue);
}

/**
 * Consumer reducer: applies one `tasks.due` event to calendar entries keyed
 * by task ID. A moved date replaces the entry, `due: null` drops it, and a
 * replayed event changes nothing. Returns the same map when nothing changed.
 */
export function applyDueEvent(
  entries: ReadonlyMap<string, TaskDueEvent>,
  event: TaskDueEvent,
): ReadonlyMap<string, TaskDueEvent> {
  const prev = entries.get(event.id);
  if (event.due === null) {
    if (!prev) return entries;
    const next = new Map(entries);
    next.delete(event.id);
    return next;
  }
  if (prev && signature(prev) === signature(event)) return entries;
  return new Map(entries).set(event.id, event);
}

/** Equal for two events Calendar would show the same way. Every dateless event is the same. */
export const signature = (e: TaskDueEvent) =>
  e.due === null ? 'none' : JSON.stringify([e.title, e.due, e.zone, e.complete]);

/**
 * Producer side: the events to publish when tasks change. `seen` maps task
 * ID to the last signature this screen knew; tasks missing from `tasks`
 * are left alone (they may simply not be loaded). Returns the events, in
 * task ID order, and the new `seen` map.
 */
export function dueChanges(seen: ReadonlyMap<string, string>, tasks: DueFields[]) {
  const next = new Map(seen);
  const events: TaskDueEvent[] = [];
  for (const t of [...tasks].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))) {
    const event = toDueEvent(t);
    const sig = signature(event);
    const before = seen.get(t.id);
    next.set(t.id, sig);
    // A task that never had a date and still has none means nothing to Calendar.
    if ((before ?? 'none') !== sig) events.push(event);
  }
  return { events, seen: next };
}
