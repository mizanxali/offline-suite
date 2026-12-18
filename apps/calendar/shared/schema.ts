// Calendar document and message schema, version 1. Pure: no workspace calls.
//
//   calendar.event.<eventId>        one per event the user organizes
//     map  event      v: int 1, created: int ms, organizer: text address,
//                     title: text, when: text JSON (see When), location: text,
//                     reminder: int minutes before (-1 for none), cancelled: bool
//     text notes      collaborative notes, merged per character
//     map  attendees  address → text JSON { name, contactId, token, example? }
//     map  responses  address → text JSON { status, at, rev }
//     map  delivery   address → text JSON { rev, state, at }
//
//   calendar.invite.<eventId>       one per invitation this person received
//     map  invite     v: int 1, eventId, organizer (address), replyTo (address),
//                     attendee (the address it was sent to), token, rev: int,
//                     title, when (JSON), location, cancelled: bool, receivedAt: int
//     map  reply      status: text, at: int ms, sentRev: int
//
// `when` is one map value on purpose: start, end, zone and the all-day flag
// change together, so two devices moving an event at the same time produce
// one of the two times (last writer wins), never one device's start with the
// other's end.
import { inboxPolicies } from '@suite/contracts';

import {
  dateStr,
  isDate,
  isWall,
  isZone,
  parseDate,
  wallDiffMinutes,
  type DateStr,
  type WallStr,
} from './time';

export const APP = 'calendar';
export const EVENT_PREFIX = 'calendar.event.';
export const INVITE_PREFIX = 'calendar.invite.';
export const ID = /^[A-Za-z0-9_-]{1,64}$/;
export const eventDocId = (id: string) => EVENT_PREFIX + id;
export const inviteDocId = (id: string) => INVITE_PREFIX + id;

export const LIMITS = {
  title: 200,
  location: 200,
  notes: 4000,
  attendees: 50,
  name: 120,
  /** A message larger than this is ignored. */
  message: 16_000,
  /** Longest event, in days. */
  days: 366,
};
export const REMINDER_CHOICES = [-1, 0, 5, 10, 15, 30, 60, 120, 1440];
export const reminderLabel = (m: number) =>
  m < 0
    ? 'No reminder'
    : m === 0
      ? 'At start'
      : m % 1440 === 0
        ? `${m / 1440} day${m === 1440 ? '' : 's'} before`
        : m % 60 === 0
          ? `${m / 60} hour${m === 60 ? '' : 's'} before`
          : `${m} minutes before`;

/** An all-day span of dates (end exclusive), or a timed span in one zone. */
export type When =
  | { allDay: true; start: DateStr; end: DateStr }
  | { allDay: false; start: WallStr; end: WallStr; zone: string };

export type RsvpStatus = 'accepted' | 'tentative' | 'declined';
export const RSVP: RsvpStatus[] = ['accepted', 'tentative', 'declined'];
export const rsvpLabel = (s: RsvpStatus | 'pending') =>
  s === 'accepted'
    ? 'Going'
    : s === 'tentative'
      ? 'Maybe'
      : s === 'declined'
        ? 'Not going'
        : 'No reply yet';

export type Attendee = {
  address: string;
  name: string;
  contactId: string | null;
  /** Shared only with this attendee, so any of their devices can reply for them. */
  token: string;
  /** An example contact: the invitation is recorded but never sent. */
  example: boolean;
};
export type Response = { status: RsvpStatus; at: number; rev: number };
export type Delivery = {
  rev: number;
  state: 'sending' | 'queued' | 'delivered' | 'failed' | 'skipped';
  at: number;
};

export type CalendarEvent = {
  id: string;
  title: string;
  when: When;
  location: string;
  notes: string;
  reminder: number;
  cancelled: boolean;
  created: number;
  organizer: string;
  attendees: Attendee[];
  responses: Record<string, Response>;
  delivery: Record<string, Delivery>;
};

export type Invite = {
  eventId: string;
  organizer: string;
  replyTo: string;
  attendee: string;
  token: string;
  rev: number;
  title: string;
  when: When;
  location: string;
  cancelled: boolean;
  receivedAt: number;
  reply: { status: RsvpStatus; at: number; sentRev: number } | null;
};

const isRecord = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v);
const str = (v: unknown, max: number) => (typeof v === 'string' ? v.slice(0, max) : '');
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const json = (v: unknown) => {
  if (typeof v !== 'string') return v;
  try {
    return JSON.parse(v) as unknown;
  } catch {
    return null;
  }
};

/** Validates a When. Ends before starts, unknown zones and over-long spans are refused. */
export function parseWhen(raw: unknown): When | null {
  const v = json(raw);
  if (!isRecord(v)) return null;
  if (v.allDay === true) {
    if (!isDate(v.start) || !isDate(v.end)) return null;
    if (v.end <= v.start) return null;
    const p = parseDate(v.start)!,
      q = parseDate(v.end)!;
    if ((Date.UTC(q.y, q.m - 1, q.d) - Date.UTC(p.y, p.m - 1, p.d)) / 86_400_000 > LIMITS.days)
      return null;
    return { allDay: true, start: v.start, end: v.end };
  }
  if (v.allDay === false) {
    if (!isWall(v.start) || !isWall(v.end) || !isZone(v.zone)) return null;
    const length = wallDiffMinutes(v.start, v.end);
    if (length < 0 || length > LIMITS.days * 1440) return null;
    return { allDay: false, start: v.start, end: v.end, zone: v.zone };
  }
  return null;
}
export const whenText = (w: When) =>
  JSON.stringify(w.allDay ? { allDay: true, start: w.start, end: w.end } : w);
export const sameWhen = (a: When, b: When) => whenText(a) === whenText(b);

function parseAttendee(address: string, raw: unknown): Attendee | null {
  const v = json(raw);
  if (!isRecord(v) || !address || address.length > 200) return null;
  const token = str(v.token, 64);
  if (!token) return null;
  return {
    address,
    name: str(v.name, LIMITS.name).trim() || address,
    contactId: typeof v.contactId === 'string' && v.contactId ? v.contactId.slice(0, 100) : null,
    token,
    example: v.example === true,
  };
}
export const attendeeText = (a: Attendee) =>
  JSON.stringify({
    name: a.name,
    contactId: a.contactId,
    token: a.token,
    ...(a.example ? { example: true } : {}),
  });

export const isRsvp = (v: unknown): v is RsvpStatus => RSVP.includes(v as RsvpStatus);
function parseResponse(raw: unknown): Response | null {
  const v = json(raw);
  if (!isRecord(v) || !isRsvp(v.status)) return null;
  const at = num(v.at),
    rev = num(v.rev);
  return at === null ? null : { status: v.status, at, rev: rev ?? 0 };
}
const DELIVERY = ['sending', 'queued', 'delivered', 'failed', 'skipped'];
function parseDelivery(raw: unknown): Delivery | null {
  const v = json(raw);
  if (!isRecord(v) || !DELIVERY.includes(v.state as string)) return null;
  return { rev: num(v.rev) ?? 0, state: v.state as Delivery['state'], at: num(v.at) ?? 0 };
}

/** An event from its document's `docJson`, or null when it is not a valid version 1 event. */
export function parseEvent(id: string, doc: unknown): CalendarEvent | null {
  if (!ID.test(id) || !isRecord(doc) || !isRecord(doc.event)) return null;
  const e = doc.event;
  if (e.v !== 1) return null;
  const when = parseWhen(e.when);
  if (!when) return null;
  const attendees: Attendee[] = [];
  if (isRecord(doc.attendees))
    for (const [address, raw] of Object.entries(doc.attendees)) {
      const a = parseAttendee(address, raw);
      if (a) attendees.push(a);
    }
  attendees.sort((a, b) => a.name.localeCompare(b.name) || (a.address < b.address ? -1 : 1));
  const responses: Record<string, Response> = {};
  if (isRecord(doc.responses))
    for (const [address, raw] of Object.entries(doc.responses)) {
      const r = parseResponse(raw);
      if (r) responses[address] = r;
    }
  const delivery: Record<string, Delivery> = {};
  if (isRecord(doc.delivery))
    for (const [address, raw] of Object.entries(doc.delivery)) {
      const d = parseDelivery(raw);
      if (d) delivery[address] = d;
    }
  const reminder = num(e.reminder);
  return {
    id,
    title: str(e.title, LIMITS.title).trim() || 'Untitled event',
    when,
    location: str(e.location, LIMITS.location),
    notes: str(doc.notes, LIMITS.notes * 2),
    reminder: reminder !== null && reminder >= -1 && reminder <= 40_320 ? Math.round(reminder) : -1,
    cancelled: e.cancelled === true,
    created: num(e.created) ?? 0,
    organizer: str(e.organizer, 200),
    attendees,
    responses,
    delivery,
  };
}

/** A received invitation from its document's `docJson`, or null. */
export function parseInvite(id: string, doc: unknown): Invite | null {
  if (!ID.test(id) || !isRecord(doc) || !isRecord(doc.invite)) return null;
  const v = doc.invite;
  if (v.v !== 1 || v.eventId !== id) return null;
  const when = parseWhen(v.when);
  const organizer = str(v.organizer, 200),
    replyTo = str(v.replyTo, 200),
    attendee = str(v.attendee, 200),
    token = str(v.token, 64);
  if (!when || !organizer || !replyTo || !attendee || !token) return null;
  let reply: Invite['reply'] = null;
  if (isRecord(doc.reply) && isRsvp(doc.reply.status))
    reply = {
      status: doc.reply.status,
      at: num(doc.reply.at) ?? 0,
      sentRev: num(doc.reply.sentRev) ?? 0,
    };
  return {
    eventId: id,
    organizer,
    replyTo,
    attendee,
    token,
    rev: num(v.rev) ?? 0,
    title: str(v.title, LIMITS.title).trim() || 'Untitled event',
    when,
    location: str(v.location, LIMITS.location),
    cancelled: v.cancelled === true,
    receivedAt: num(v.receivedAt) ?? 0,
    reply,
  };
}

// ---- Peer messages -----------------------------------------------------------
//
// Sent with workspace.send (encrypted, retried until delivered) to another
// person's device. Every message names the app and version and carries a
// stable event ID, so a duplicate is harmless:
//   { app: 'calendar', v: 1, type: 'invite', eventId, rev, title, when, location,
//     cancelled, attendee, token }
//   { app: 'calendar', v: 1, type: 'rsvp', eventId, attendee, token, status, at, rev }

/**
 * Calendar's opt-in to the workspace inbox: invitations and replies that reach
 * this device while Calendar is closed are held on the device and handled
 * when Calendar opens.
 */
export const CALENDAR_INBOX = inboxPolicies.calendar;

export type InviteMessage = {
  app: 'calendar';
  v: 1;
  type: 'invite';
  eventId: string;
  rev: number;
  title: string;
  when: When;
  location: string;
  cancelled: boolean;
  /** The address the organizer invited; the receiving device may be a linked device of it. */
  attendee: string;
  token: string;
};
export type RsvpMessage = {
  app: 'calendar';
  v: 1;
  type: 'rsvp';
  eventId: string;
  attendee: string;
  token: string;
  status: RsvpStatus;
  at: number;
  rev: number;
};
export type CalendarMessage = InviteMessage | RsvpMessage;

export function parseMessage(content: unknown): CalendarMessage | null {
  if (typeof content !== 'string' || content.length > LIMITS.message) return null;
  const v = json(content);
  if (!isRecord(v) || v.app !== APP || v.v !== 1) return null;
  if (typeof v.eventId !== 'string' || !ID.test(v.eventId)) return null;
  const attendee = str(v.attendee, 200),
    token = str(v.token, 64);
  if (!attendee || !token) return null;
  const rev = num(v.rev);
  if (rev === null) return null;
  if (v.type === 'invite') {
    const when = parseWhen(v.when);
    if (!when) return null;
    return {
      app: APP,
      v: 1,
      type: 'invite',
      eventId: v.eventId,
      rev,
      title: str(v.title, LIMITS.title),
      when,
      location: str(v.location, LIMITS.location),
      cancelled: v.cancelled === true,
      attendee,
      token,
    };
  }
  if (v.type === 'rsvp') {
    const at = num(v.at);
    if (!isRsvp(v.status) || at === null) return null;
    return {
      app: APP,
      v: 1,
      type: 'rsvp',
      eventId: v.eventId,
      attendee,
      token,
      status: v.status,
      at,
      rev,
    };
  }
  return null;
}

/** Time plus random, base36, no dots (Hermes has no crypto.randomUUID). */
export function newId(now = Date.now()) {
  return now.toString(36) + '-' + randomChars(8);
}
export function randomChars(n: number) {
  const alphabet = '0123456789abcdefghijklmnopqrstuvwxyz';
  const bytes = new Uint8Array(n);
  const c = (globalThis as { crypto?: { getRandomValues?: (b: Uint8Array) => Uint8Array } }).crypto;
  if (c?.getRandomValues) c.getRandomValues(bytes);
  else for (let i = 0; i < n; i++) bytes[i] = Math.floor(Math.random() * 256);
  return Array.from(bytes, (b) => alphabet[b % 36]).join('');
}

/** A one-hour event at the next whole hour in `zone`, or an all-day event on `date`. */
export function defaultWhen(date: DateStr, zone: string, allDay: boolean, hour = 9): When {
  if (allDay) {
    const p = parseDate(date)!;
    const next = new Date(Date.UTC(p.y, p.m - 1, p.d + 1));
    return {
      allDay: true,
      start: date,
      end: dateStr(next.getUTCFullYear(), next.getUTCMonth() + 1, next.getUTCDate()),
    };
  }
  const h = Math.min(Math.max(hour, 0), 22);
  const hh = String(h).padStart(2, '0'),
    h1 = String(h + 1).padStart(2, '0');
  return { allDay: false, start: `${date}T${hh}:00`, end: `${date}T${h1}:00`, zone };
}
