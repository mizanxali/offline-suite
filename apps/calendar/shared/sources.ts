// Read-only, rebuildable views of other apps' records. Calendar never writes
// tasks.* or contacts.* documents.
//
// Each view is a map keyed by the producer's stable ID, so a task whose due
// date moves stays one entry, and two contacts with the same name stay two.
//
// Tasks: read through Offline Tasks' published, read-only interface
// (apps/tasks/shared/calendar.ts). `listTaskDue` rebuilds the view when the
// screen opens, `readTaskDue` refreshes one task on `data_changed`, and
// `tasks.due` integration events (same shape) arrive while Tasks is open on
// this device. `due` is 'YYYY-MM-DD' (a whole day), 'YYYY-MM-DDTHH:MM'
// (wall-clock time in `zone`) or null (no date, or deleted: drop the entry).
//
// Contacts: read through Offline Contacts' published, read-only interface
// (apps/contacts/shared/export.ts): `listContactChoices` when the screen
// opens, `readContactChoice` on `data_changed` for `contacts.card.*`, and
// `contacts.selected` hand-offs. A card's document replaces an event entry.
// Guests are stored by contact ID and peer address, never looked up by name.
//
// Labelled example records are shown only while a source has nothing. They
// are never written anywhere.

import type { Integration } from '@suite/contracts';
import type { Documents } from '@suite/workspace';
import {
  listTaskDue,
  readTaskDue,
  TASK_PREFIX,
  taskIdOf,
  type TaskDueEvent,
} from '../../tasks/shared/calendar';
import {
  isContactSelected,
  listContactChoices,
  readContactChoice,
  type ContactChoice,
} from '../../contacts/shared/export';
import { PREFIX as CONTACT_PREFIX, validId as validContactId } from '../../contacts/shared/schema';
import { addDays, isDate, isZone, toInstant, wallDate, wallIn, type DateStr } from './time';

export { TASK_PREFIX, taskIdOf };
export { CONTACT_PREFIX, validContactId };
const ID = /^[A-Za-z0-9_-]{1,100}$/;
type Source = 'document' | 'event' | 'example';

// ---- Tasks -------------------------------------------------------------------

export type TaskEntry = {
  id: string;
  title: string;
  /** "2026-12-20" (a day) or "2026-12-20T17:00" (wall time in `zone`). ISO instants are also read. */
  due: string | null;
  zone: string;
  complete: boolean;
  source: Source;
};
export type TaskDue = { kind: 'date'; date: DateStr } | { kind: 'instant'; ms: number };

const LOCAL = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})(?::\d{2}(?:\.\d+)?)?$/;
const OFFSET = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/;
/** A due value as a date or an instant. A local time without a valid zone is read in UTC. */
export function parseDue(due: string | null, zone: string): TaskDue | null {
  if (!due) return null;
  if (isDate(due)) return { kind: 'date', date: due };
  const local = LOCAL.exec(due);
  if (local && isDate(local[1])) {
    try {
      return {
        kind: 'instant',
        ms: toInstant(`${local[1]}T${local[2]}:${local[3]}`, isZone(zone) ? zone : 'UTC'),
      };
    } catch {
      return null;
    }
  }
  if (OFFSET.test(due)) {
    const ms = Date.parse(due);
    return Number.isFinite(ms) ? { kind: 'instant', ms } : null;
  }
  return null;
}
/** The day a task is due on, as seen in `viewZone`. An all-day date never moves. */
export function dueDate(t: TaskEntry, viewZone: string): DateStr | null {
  const d = parseDue(t.due, t.zone);
  if (!d) return null;
  return d.kind === 'date' ? d.date : wallDate(wallIn(d.ms, viewZone));
}
/** "17:00" in `viewZone` for a timed task, or null for a day. */
export function dueClock(t: TaskEntry, viewZone: string) {
  const d = parseDue(t.due, t.zone);
  return d?.kind === 'instant' ? wallIn(d.ms, viewZone).slice(11, 16) : null;
}

/** A `tasks.due` event (from Tasks' reader or `onIntegration`) as an entry, or null when malformed. */
export function taskFromEvent(e: Integration, source: Source = 'event'): TaskEntry | null {
  if (e.type !== 'tasks.due' || e.v !== 1 || typeof e.id !== 'string' || !ID.test(e.id))
    return null;
  return {
    id: e.id,
    title: (typeof e.title === 'string' && e.title.trim().slice(0, 200)) || 'Untitled task',
    due: typeof e.due === 'string' ? e.due.slice(0, 40) : null,
    zone: typeof e.zone === 'string' ? e.zone.slice(0, 64) : 'UTC',
    complete: e.complete === true,
    source,
  };
}
const sameTask = (a: TaskEntry, b: TaskEntry) =>
  a.title === b.title && a.due === b.due && a.zone === b.zone && a.complete === b.complete;
/**
 * Applies one `tasks.due` event to the view, keyed by task ID: a moved date
 * replaces the entry, `due: null` (no date, or deleted) drops it, and a
 * replay changes nothing (the same map comes back).
 */
export function applyTask(
  view: ReadonlyMap<string, TaskEntry>,
  e: Integration,
  source: Source = 'event',
): ReadonlyMap<string, TaskEntry> {
  const t = taskFromEvent(e, source);
  if (!t) return view;
  if (t.due === null) return drop(view, t.id);
  const old = view.get(t.id);
  if (old && sameTask(old, t)) return view;
  return new Map(view).set(t.id, t);
}
/** Re-reads one task from its document. Unchanged when this device does not hold it. */
export async function refreshTask(
  view: ReadonlyMap<string, TaskEntry>,
  data: Documents,
  space: string,
  taskId: string,
) {
  const e = await readTaskDue(data, space, taskId);
  return e ? applyTask(view, e, 'document') : view;
}
/** The whole view, rebuilt from the Tasks documents this device holds. */
export async function loadTasks(data: Documents, space: string) {
  let view: ReadonlyMap<string, TaskEntry> = new Map();
  for (const e of await listTaskDue(data, space)) view = applyTask(view, e, 'document');
  return view;
}
export type { TaskDueEvent };

type Keyed = { id: string; source: Source };
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
/** Adds or replaces one record by ID. Same map back when nothing changed; an event never replaces a document. */
export function upsert<T extends Keyed>(
  view: ReadonlyMap<string, T>,
  entry: T,
): ReadonlyMap<string, T> {
  const old = view.get(entry.id);
  if (old && (same(old, entry) || (old.source === 'document' && entry.source === 'event')))
    return view;
  return new Map(view).set(entry.id, entry);
}
export function drop<T>(view: ReadonlyMap<string, T>, id: string): ReadonlyMap<string, T> {
  if (!view.has(id)) return view;
  const next = new Map(view);
  next.delete(id);
  return next;
}

/** Labelled examples shown while no Tasks records exist. Never stored. */
export function exampleTasks(today: DateStr, zone: string): TaskEntry[] {
  return [
    {
      id: 'example-task-1',
      title: 'Example: send the slides',
      due: addDays(today, 1),
      zone,
      complete: false,
      source: 'example',
    },
    {
      id: 'example-task-2',
      title: 'Example: book the venue',
      due: `${addDays(today, 2)}T17:00`,
      zone,
      complete: false,
      source: 'example',
    },
    {
      id: 'example-task-3',
      title: 'Example: reply to Sam',
      due: today,
      zone,
      complete: true,
      source: 'example',
    },
  ];
}

/** Tasks with a due date on `date` in `viewZone`, timed ones in time order. */
export function tasksOn(tasks: Iterable<TaskEntry>, date: DateStr, viewZone: string) {
  return [...tasks]
    .filter((t) => dueDate(t, viewZone) === date)
    .sort(
      (a, b) =>
        (dueClock(a, viewZone) ?? '').localeCompare(dueClock(b, viewZone) ?? '') ||
        a.title.localeCompare(b.title),
    );
}

// ---- Contacts ------------------------------------------------------------------

export type ContactAddressEntry = { id: string; label: string; address: string };
export type ContactEntry = {
  id: string;
  displayName: string;
  /** Contacts' own line that tells same-named cards apart (company, email, device). */
  detail: string;
  /** Peer addresses in the card's order; the first is the default. */
  addresses: ContactAddressEntry[];
  source: Source;
};

function entryFromChoice(c: ContactChoice): ContactEntry {
  return {
    id: c.id,
    displayName: c.displayName,
    detail: c.detail,
    addresses: c.addresses,
    source: 'document',
  };
}
/** A `contacts.selected` event (a hand-off from the Contacts picker) as an entry, or null. */
export function contactFromEvent(e: Integration): ContactEntry | null {
  if (!isContactSelected(e)) return null;
  return {
    id: e.id,
    displayName: e.displayName.trim().slice(0, 200) || 'Unnamed contact',
    detail: '',
    addresses: [{ id: 'selected', label: '', address: e.address.trim().slice(0, 200) }],
    source: 'event',
  };
}
/** Every card this device holds (trashed cards excluded), through Contacts' reader. */
export async function loadContacts(data: Documents, space: string) {
  let view: ReadonlyMap<string, ContactEntry> = new Map();
  for (const c of await listContactChoices(data, space)) view = upsert(view, entryFromChoice(c));
  return view;
}
/** Re-reads one card after `data_changed`. A trashed or removed card leaves the view. */
export async function refreshContact(
  view: ReadonlyMap<string, ContactEntry>,
  data: Documents,
  space: string,
  id: string,
) {
  const c = await readContactChoice(data, space, id);
  return c ? upsert(view, entryFromChoice(c)) : drop(view, id);
}

/** Two people with the same name and different addresses. Examples are never invited for real. */
export const EXAMPLE_CONTACTS: ContactEntry[] = [
  {
    id: 'example-contact-1',
    displayName: 'Sam Rivera',
    detail: 'Example · Studio',
    addresses: [{ id: 'p1', label: '', address: 'example-sam-rivera-studio' }],
    source: 'example',
  },
  {
    id: 'example-contact-2',
    displayName: 'Sam Rivera',
    detail: 'Example · Home',
    addresses: [{ id: 'p1', label: '', address: 'example-sam-rivera-home' }],
    source: 'example',
  },
  {
    id: 'example-contact-3',
    displayName: 'Priya Natarajan',
    detail: 'Example',
    addresses: [{ id: 'p1', label: '', address: 'example-priya-natarajan' }],
    source: 'example',
  },
];

export const shortAddress = (a: string) => (a.length > 16 ? a.slice(0, 9) + '…' + a.slice(-5) : a);
/**
 * Picker rows, one per card and peer address in the card's order (a card without one gets a row
 * that cannot be invited). Same-named rows get the card's detail and the
 * short address in their label, so two "Sam Rivera" cards never look alike.
 */
export function contactChoices(contacts: Iterable<ContactEntry>) {
  const rows = [...contacts].flatMap((c) =>
    (c.addresses.length ? c.addresses : [null]).map((a, index) => ({
      key: `${c.id}/${a?.id ?? ''}`,
      index,
      id: c.id,
      displayName: c.displayName,
      address: a?.address ?? '',
      addressLabel: c.addresses.length > 1 ? (a?.label ?? '') : '',
      source: c.source,
      cardDetail: c.detail,
    })),
  );
  const count = new Map<string, number>();
  for (const r of rows) {
    const k = r.displayName.trim().toLowerCase();
    count.set(k, (count.get(k) ?? 0) + 1);
  }
  return rows
    .map((r) => {
      const twin = (count.get(r.displayName.trim().toLowerCase()) ?? 0) > 1;
      const where = [r.addressLabel, r.address && shortAddress(r.address)]
        .filter(Boolean)
        .join(' ');
      return {
        ...r,
        twin,
        label: twin && where ? `${r.displayName} (${where})` : r.displayName,
        // Contacts' own detail already tells same-named cards apart; the address
        // is added when the card has several, or nothing else to show.
        detail: !r.address
          ? [r.cardDetail, 'No peer address'].filter(Boolean).join(' · ')
          : [r.cardDetail, r.addressLabel || !r.cardDetail ? where : '']
              .filter(Boolean)
              .join(' · '),
        invitable: !!r.address,
      };
    })
    .sort(
      (a, b) =>
        a.displayName.localeCompare(b.displayName) ||
        (a.id < b.id ? -1 : a.id > b.id ? 1 : a.index - b.index),
    );
}
export type ContactRow = ReturnType<typeof contactChoices>[number];

/** The view to show: real records when there are any, otherwise labelled examples. */
export function withExamples<T>(view: ReadonlyMap<string, T>, examples: T[]) {
  return view.size
    ? { list: [...view.values()], examples: false }
    : { list: examples, examples: true };
}
