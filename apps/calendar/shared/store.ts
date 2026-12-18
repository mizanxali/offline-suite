// Calendar document reads and writes over the shared `Documents` API. Every
// write flushes before returning. Every read lists the document first,
// because reading a missing document creates an empty local copy on the SDK.

import { applyTextEdit, hasDoc, listDocsByPrefix, type Documents } from '@suite/workspace';
import {
  attendeeText,
  eventDocId,
  EVENT_PREFIX,
  ID,
  inviteDocId,
  INVITE_PREFIX,
  LIMITS,
  newId,
  parseEvent,
  parseInvite,
  parseWhen,
  randomChars,
  whenText,
  type Attendee,
  type CalendarEvent,
  type Delivery,
  type Invite,
  type InviteMessage,
  type Response,
  type RsvpStatus,
  type When,
} from './schema';
import {
  addDays,
  addMinutesWall,
  daysBetween,
  wallDate,
  wallDiffMinutes,
  type DateStr,
} from './time';

const text = (value: string) => ({ kind: 'text' as const, value });
const int = (value: number) => ({ kind: 'int' as const, value: Math.round(value) });
const bool = (value: boolean) => ({ kind: 'bool' as const, value });
const clip = (s: string, n: number) => Array.from(s).slice(0, n).join('');

// ---- Events -------------------------------------------------------------------

export async function listEventIds(data: Documents, space: string) {
  return (await listDocsByPrefix(data, space, EVENT_PREFIX))
    .map((n) => n.slice(EVENT_PREFIX.length))
    .filter((id) => ID.test(id));
}
export async function readEvent(data: Documents, space: string, id: string) {
  if (!ID.test(id) || !(await hasDoc(data, space, eventDocId(id)))) return null;
  return parseEvent(id, await data.docJson(space, eventDocId(id)));
}
/** Every valid event this device holds. Malformed documents are skipped. */
export async function listEvents(data: Documents, space: string) {
  const out: CalendarEvent[] = [];
  for (const id of await listEventIds(data, space)) {
    const e = parseEvent(id, await data.docJson(space, eventDocId(id)));
    if (e) out.push(e);
  }
  return out;
}

export type NewEvent = {
  title: string;
  when: When;
  location?: string;
  notes?: string;
  reminder?: number;
  organizer: string;
};
export async function createEvent(
  data: Documents,
  space: string,
  init: NewEvent,
  now = Date.now(),
) {
  const when = parseWhen(init.when);
  if (!when) throw Error('The event needs a valid start and end.');
  const id = newId(now);
  const doc = eventDocId(id);
  await data.mapSet(space, doc, 'event', 'v', int(1));
  await data.mapSet(space, doc, 'event', 'created', int(now));
  await data.mapSet(space, doc, 'event', 'organizer', text(init.organizer));
  await data.mapSet(
    space,
    doc,
    'event',
    'title',
    text(clip(init.title.trim() || 'Untitled event', LIMITS.title)),
  );
  await data.mapSet(space, doc, 'event', 'when', text(whenText(when)));
  await data.mapSet(
    space,
    doc,
    'event',
    'location',
    text(clip(init.location ?? '', LIMITS.location)),
  );
  await data.mapSet(space, doc, 'event', 'reminder', int(init.reminder ?? 10));
  await data.mapSet(space, doc, 'event', 'cancelled', bool(false));
  if (init.notes) await data.textInsert(space, doc, 'notes', 0, clip(init.notes, LIMITS.notes));
  await data.flush(space, doc);
  return id;
}

export type EventPatch = Partial<{
  title: string;
  when: When;
  location: string;
  reminder: number;
  cancelled: boolean;
}>;
/**
 * Writes only the fields in `patch` that differ from the stored event, each
 * as its own key, so a title edit on one device and a move on another both
 * survive. Returns the updated event.
 */
export async function updateEvent(data: Documents, space: string, id: string, patch: EventPatch) {
  const old = await readEvent(data, space, id);
  if (!old) throw Error('This event is no longer on this device.');
  const doc = eventDocId(id);
  let wrote = false;
  if (patch.title !== undefined) {
    const t = clip(patch.title.trim() || 'Untitled event', LIMITS.title);
    if (t !== old.title) {
      await data.mapSet(space, doc, 'event', 'title', text(t));
      wrote = true;
    }
  }
  if (patch.when !== undefined) {
    const w = parseWhen(patch.when);
    if (!w) throw Error('The end must be after the start, in a known time zone.');
    if (whenText(w) !== whenText(old.when)) {
      await data.mapSet(space, doc, 'event', 'when', text(whenText(w)));
      wrote = true;
    }
  }
  if (patch.location !== undefined && clip(patch.location, LIMITS.location) !== old.location) {
    await data.mapSet(space, doc, 'event', 'location', text(clip(patch.location, LIMITS.location)));
    wrote = true;
  }
  if (patch.reminder !== undefined && patch.reminder !== old.reminder) {
    if (!Number.isInteger(patch.reminder) || patch.reminder < -1 || patch.reminder > 40_320)
      throw Error('Invalid reminder');
    await data.mapSet(space, doc, 'event', 'reminder', int(patch.reminder));
    wrote = true;
  }
  if (patch.cancelled !== undefined && patch.cancelled !== old.cancelled) {
    await data.mapSet(space, doc, 'event', 'cancelled', bool(patch.cancelled));
    wrote = true;
  }
  if (wrote) await data.flush(space, doc);
  return (await readEvent(data, space, id))!;
}
/** Reschedules: the single `when` key changes, so the move is atomic. */
export const moveEvent = (data: Documents, space: string, id: string, when: When) =>
  updateEvent(data, space, id, { when });

/** Edits the collaborative notes. False when they changed underneath: reload and retry. */
export async function editNotes(
  data: Documents,
  space: string,
  id: string,
  before: string,
  after: string,
) {
  if (!(await hasDoc(data, space, eventDocId(id)))) return false;
  const ok = await applyTextEdit(
    data,
    space,
    eventDocId(id),
    'notes',
    before,
    clip(after, LIMITS.notes),
  );
  if (ok) await data.flush(space, eventDocId(id));
  return ok;
}

// ---- Moving times (pure) --------------------------------------------------------

/** Shifts a When by whole minutes of wall time (timed) or whole days (all-day). */
export function shiftWhen(w: When, minutes: number): When {
  if (w.allDay) {
    const days = Math.round(minutes / 1440);
    return { allDay: true, start: addDays(w.start, days), end: addDays(w.end, days) };
  }
  return { ...w, start: addMinutesWall(w.start, minutes), end: addMinutesWall(w.end, minutes) };
}
/** Moves to `date`, keeping the time of day, length and zone. */
export function moveToDate(w: When, date: DateStr): When {
  const from = w.allDay ? w.start : wallDate(w.start);
  return shiftWhen(w, daysBetween(from, date) * 1440);
}
/** Length in minutes (timed) or days × 1440 (all-day). */
export const whenLength = (w: When) =>
  w.allDay ? daysBetween(w.start, w.end) * 1440 : wallDiffMinutes(w.start, w.end);

// ---- Attendees and responses --------------------------------------------------------

export type AttendeeInput = {
  address: string;
  name: string;
  contactId?: string | null;
  example?: boolean;
};
/**
 * Adds a person by their peer address. Two contacts with the same name are
 * different attendees because their addresses differ. Re-adding keeps the
 * attendee's token so an invitation already sent stays answerable.
 */
export async function addAttendee(
  data: Documents,
  space: string,
  id: string,
  input: AttendeeInput,
) {
  const ev = await readEvent(data, space, id);
  if (!ev) throw Error('This event is no longer on this device.');
  const address = input.address.trim();
  if (!address || address.length > 200) throw Error('This contact has no peer address.');
  if (address === ev.organizer) throw Error('You are the organizer of this event.');
  const old = ev.attendees.find((a) => a.address === address);
  if (!old && ev.attendees.length >= LIMITS.attendees)
    throw Error(`At most ${LIMITS.attendees} guests.`);
  const a: Attendee = {
    address,
    name: clip(input.name.trim() || address, LIMITS.name),
    contactId: input.contactId ?? null,
    token: old?.token ?? randomChars(24),
    example: input.example === true,
  };
  await data.mapSet(space, eventDocId(id), 'attendees', address, text(attendeeText(a)));
  await data.flush(space, eventDocId(id));
  return a;
}
export async function removeAttendee(data: Documents, space: string, id: string, address: string) {
  if (!(await readEvent(data, space, id))) return;
  const doc = eventDocId(id);
  await data.mapDelete(space, doc, 'attendees', address);
  await data.mapDelete(space, doc, 'responses', address);
  await data.mapDelete(space, doc, 'delivery', address);
  await data.flush(space, doc);
}
/** Stores one attendee's response unless a newer one is already stored. */
export async function setResponse(
  data: Documents,
  space: string,
  id: string,
  address: string,
  r: Response,
) {
  const ev = await readEvent(data, space, id);
  if (!ev || !ev.attendees.some((a) => a.address === address)) return false;
  const old = ev.responses[address];
  if (old && (old.at > r.at || (old.at === r.at && old.status === r.status && old.rev >= r.rev)))
    return false;
  await data.mapSet(space, eventDocId(id), 'responses', address, text(JSON.stringify(r)));
  await data.flush(space, eventDocId(id));
  return true;
}
export async function setDelivery(
  data: Documents,
  space: string,
  id: string,
  address: string,
  d: Delivery,
) {
  const ev = await readEvent(data, space, id);
  if (!ev || !ev.attendees.some((a) => a.address === address)) return false;
  const old = ev.delivery[address];
  // Never step back from delivered for the same revision.
  if (old && (old.rev > d.rev || (old.rev === d.rev && old.state === 'delivered'))) return false;
  await data.mapSet(space, eventDocId(id), 'delivery', address, text(JSON.stringify(d)));
  await data.flush(space, eventDocId(id));
  return true;
}

// ---- Received invitations --------------------------------------------------------

export async function listInvites(data: Documents, space: string) {
  const out: Invite[] = [];
  for (const name of await listDocsByPrefix(data, space, INVITE_PREFIX)) {
    const id = name.slice(INVITE_PREFIX.length);
    const inv = ID.test(id) ? parseInvite(id, await data.docJson(space, name)) : null;
    if (inv) out.push(inv);
  }
  return out;
}
export async function readInvite(data: Documents, space: string, eventId: string) {
  if (!ID.test(eventId) || !(await hasDoc(data, space, inviteDocId(eventId)))) return null;
  return parseInvite(eventId, await data.docJson(space, inviteDocId(eventId)));
}
/**
 * Saves an invitation from `sender`, or an update with a higher revision.
 * An update must carry the same token: only the organizer's devices hold it,
 * so the organizer can update from any of their linked devices and nobody
 * else can. Returns the stored invite, or null when it was ignored (stale,
 * duplicate or not from the organizer).
 */
export async function storeInvite(
  data: Documents,
  space: string,
  m: InviteMessage,
  sender: string,
  now = Date.now(),
) {
  const old = await readInvite(data, space, m.eventId);
  if (old && old.token !== m.token) return null;
  if (old && old.rev >= m.rev) return null;
  const doc = inviteDocId(m.eventId);
  const set = (k: string, v: Parameters<Documents['mapSet']>[4]) =>
    data.mapSet(space, doc, 'invite', k, v);
  await set('v', int(1));
  await set('eventId', text(m.eventId));
  if (!old) await set('organizer', text(sender));
  await set('replyTo', text(sender));
  await set('attendee', text(m.attendee));
  await set('token', text(m.token));
  await set('rev', int(m.rev));
  await set('title', text(clip(m.title, LIMITS.title)));
  await set('when', text(whenText(m.when)));
  await set('location', text(clip(m.location, LIMITS.location)));
  await set('cancelled', bool(m.cancelled));
  await set('receivedAt', int(now));
  await data.flush(space, doc);
  return readInvite(data, space, m.eventId);
}
/** Records this person's own reply on their invitation. */
export async function setReply(
  data: Documents,
  space: string,
  eventId: string,
  reply: { status: RsvpStatus; at: number; sentRev: number },
) {
  const inv = await readInvite(data, space, eventId);
  if (!inv) throw Error('This invitation is no longer on this device.');
  if (inv.reply && inv.reply.at > reply.at) return inv;
  const doc = inviteDocId(eventId);
  await data.mapSet(space, doc, 'reply', 'status', text(reply.status));
  await data.mapSet(space, doc, 'reply', 'at', int(reply.at));
  await data.mapSet(space, doc, 'reply', 'sentRev', int(reply.sentRev));
  await data.flush(space, doc);
  return (await readInvite(data, space, eventId))!;
}

// ---- Sample -----------------------------------------------------------------------

/** Two events for a first run: one in this device's zone and one in New York. */
export async function createSample(
  data: Documents,
  space: string,
  organizer: string,
  date: DateStr,
  zone: string,
) {
  const review = await createEvent(data, space, {
    title: 'Design review',
    when: { allDay: false, start: `${date}T15:00`, end: `${date}T16:00`, zone },
    location: 'Studio',
    notes: 'Bring the launch storyboard.',
    reminder: 10,
    organizer,
  });
  const call = await createEvent(data, space, {
    title: 'Call with the New York team',
    when: {
      allDay: false,
      start: `${addDays(date, 1)}T09:00`,
      end: `${addDays(date, 1)}T09:30`,
      zone: 'America/New_York',
    },
    reminder: 15,
    organizer,
  });
  const offsite = await createEvent(data, space, {
    title: 'Team offsite',
    when: { allDay: true, start: addDays(date, 3), end: addDays(date, 5) },
    reminder: -1,
    organizer,
  });
  return [review, call, offsite];
}
