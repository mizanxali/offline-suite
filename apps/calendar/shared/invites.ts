// Invitations and RSVPs between people, over encrypted SDK messages
// (`workspace.send`, which retries until delivered). The organizer's event
// document holds the guest list and each guest's response; a guest's own
// devices hold the invitation they received and their reply.
//
// Authentication: each guest gets a random token that only the organizer's
// devices and that guest's devices learn. A reply carries it, so any of the
// guest's linked devices can answer and no other guest can answer for them.
// Revisions are the organizer's send time in ms, so a late or replayed
// invitation never replaces a newer one, and a replayed reply changes nothing.

import type { Documents, EngineEvent } from '@suite/workspace';
import {
  APP,
  parseMessage,
  type Delivery,
  type InviteMessage,
  type RsvpMessage,
  type RsvpStatus,
} from './schema';
import { readEvent, readInvite, setDelivery, setReply, setResponse, storeInvite } from './store';

export type Send = (peer: string, content: string) => Promise<string>;
export type Outgoing = { eventId: string; address: string; rev: number };

/**
 * Sends the event to its guests (all, or the addresses in `only`). Example
 * guests are marked skipped. Returns message ID → what it carried, for
 * `trackDelivery`.
 */
export async function sendInvites(
  data: Documents,
  space: string,
  eventId: string,
  send: Send,
  opts: { only?: string[]; now?: number } = {},
) {
  const ev = await readEvent(data, space, eventId);
  const sent = new Map<string, Outgoing>();
  if (!ev) return sent;
  const rev = opts.now ?? Date.now();
  for (const a of ev.attendees) {
    if (opts.only && !opts.only.includes(a.address)) continue;
    if (a.example) {
      await setDelivery(data, space, eventId, a.address, { rev, state: 'skipped', at: rev });
      continue;
    }
    const m: InviteMessage = {
      app: APP,
      v: 1,
      type: 'invite',
      eventId,
      rev,
      title: ev.title,
      when: ev.when,
      location: ev.location,
      cancelled: ev.cancelled,
      attendee: a.address,
      token: a.token,
    };
    try {
      const id = await send(a.address, JSON.stringify(m));
      sent.set(id, { eventId, address: a.address, rev });
      await setDelivery(data, space, eventId, a.address, { rev, state: 'sending', at: rev });
    } catch {
      await setDelivery(data, space, eventId, a.address, { rev, state: 'failed', at: rev });
    }
  }
  return sent;
}

/** Guests that were sent an earlier version and should hear about a change. */
export const invitedGuests = (ev: {
  attendees: { address: string; example: boolean }[];
  delivery: Record<string, Delivery>;
}) => ev.attendees.filter((a) => !a.example && ev.delivery[a.address]).map((a) => a.address);

/**
 * Applies a delivery event (`message_delivered`, `message_deferred`,
 * `message_failed`) for a message `sendInvites` sent. The map lives in
 * memory: after a restart, states stay at their last stored value.
 */
export async function trackDelivery(
  data: Documents,
  space: string,
  pending: Map<string, Outgoing>,
  e: EngineEvent,
  now = Date.now(),
) {
  const id = e.message_id;
  if (typeof id !== 'string') return false;
  const o = pending.get(id);
  if (!o) return false;
  const state: Delivery['state'] | null =
    e.type === 'message_delivered'
      ? 'delivered'
      : e.type === 'message_failed'
        ? 'failed'
        : e.type === 'message_deferred'
          ? 'queued'
          : null;
  if (!state) return false;
  if (state !== 'queued') pending.delete(id);
  return setDelivery(data, space, o.eventId, o.address, { rev: o.rev, state, at: now });
}

/** Records the guest's answer on their own devices, then sends it to the organizer. */
export async function respond(
  data: Documents,
  space: string,
  eventId: string,
  status: RsvpStatus,
  send: Send,
  now = Date.now(),
) {
  const inv = await readInvite(data, space, eventId);
  if (!inv) throw Error('This invitation is no longer on this device.');
  await setReply(data, space, eventId, { status, at: now, sentRev: inv.rev });
  const m: RsvpMessage = {
    app: APP,
    v: 1,
    type: 'rsvp',
    eventId,
    attendee: inv.attendee,
    token: inv.token,
    status,
    at: now,
    rev: inv.rev,
  };
  return send(inv.replyTo, JSON.stringify(m));
}

export type Handled =
  | { kind: 'invite'; eventId: string; updated: boolean }
  | { kind: 'rsvp'; eventId: string; attendee: string; status: RsvpStatus }
  | { kind: 'ignored'; reason: string };

/**
 * Handles one `message_received` event addressed to Calendar.
 * `self.devices` is this person's own device roster: Calendar never takes an
 * invitation from its own devices, which already share the event document.
 */
export async function handleMessage(
  data: Documents,
  space: string,
  self: { address: string; devices: string[] },
  e: EngineEvent,
  send: Send,
  now = Date.now(),
): Promise<Handled> {
  if (e.type !== 'message_received') return { kind: 'ignored', reason: 'not a message' };
  const sender = e.sender;
  if (typeof sender !== 'string' || !sender) return { kind: 'ignored', reason: 'no sender' };
  const m = parseMessage(e.content);
  if (!m) return { kind: 'ignored', reason: 'not a calendar message' };
  if (sender === self.address || self.devices.includes(sender))
    return { kind: 'ignored', reason: 'from one of my own devices' };

  if (m.type === 'invite') {
    const had = await readInvite(data, space, m.eventId);
    const inv = await storeInvite(data, space, m, sender, now);
    if (!inv) return { kind: 'ignored', reason: 'stale or not from the organizer' };
    // Already answered: tell the organizer the answer still stands for the new version.
    if (inv.reply && inv.reply.sentRev < inv.rev) {
      await setReply(data, space, inv.eventId, { ...inv.reply, sentRev: inv.rev });
      const r: RsvpMessage = {
        app: APP,
        v: 1,
        type: 'rsvp',
        eventId: inv.eventId,
        attendee: inv.attendee,
        token: inv.token,
        status: inv.reply.status,
        at: inv.reply.at,
        rev: inv.rev,
      };
      await send(inv.replyTo, JSON.stringify(r)).catch(() => undefined);
    }
    return { kind: 'invite', eventId: m.eventId, updated: !!had };
  }

  const ev = await readEvent(data, space, m.eventId);
  if (!ev) return { kind: 'ignored', reason: 'unknown event' };
  const guest = ev.attendees.find((a) => a.address === m.attendee && a.token === m.token);
  if (!guest) return { kind: 'ignored', reason: 'not a guest of this event' };
  const changed = await setResponse(data, space, ev.id, guest.address, {
    status: m.status,
    at: m.at,
    rev: m.rev,
  });
  if (!changed) return { kind: 'ignored', reason: 'older or identical reply' };
  return { kind: 'rsvp', eventId: ev.id, attendee: guest.address, status: m.status };
}
