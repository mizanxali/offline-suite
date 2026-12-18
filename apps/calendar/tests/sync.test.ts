// Real SDK replica tests (createReplicas from @suite/workspace/replicas). Each
// replica runs the Offline Protocol engine's WebAssembly build in Node behind
// a real Workspace. Linked replicas share one personal space over in-memory
// links; the guest in the RSVP tests is a separate, unlinked profile reached
// by encrypted SDK messages. This covers the SDK's merge, replication,
// messaging and durable restart, but not Bonjour, WebRTC, the Python or React
// Native bindings, or physical devices.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createReplicas, type Replicas } from '@suite/workspace/replicas';
import type { Workspace } from '@suite/workspace';
import { CALENDAR_INBOX } from '../shared/schema';
import {
  createEvent,
  moveEvent,
  readEvent,
  readInvite,
  updateEvent,
  addAttendee,
  listEvents,
  shiftWhen,
} from '../shared/store';
import {
  handleMessage,
  invitedGuests,
  respond,
  sendInvites,
  trackDelivery,
  type Handled,
  type Outgoing,
} from '../shared/invites';
import { planReminders, ReminderScheduler } from '../shared/reminders';
import { dayLayout, whenLabel } from '../shared/views';
import { loadTasks, refreshTask, tasksOn } from '../shared/sources';
import { createTask, setDue } from '../../tasks/shared/tasks';
import { toInstant } from '../shared/time';
import { fakeClock } from './helpers';

const calendar = { prefix: 'calendar.' };
const NY = 'America/New_York';

test('first demo: moving an event on the phone updates the Mac and reschedules the Mac reminder', async () => {
  const net = await createReplicas({ names: ['mac', 'phone'] });
  try {
    const [mac, phone] = net.workspaces;
    const space = net.space!;
    const id = await createEvent(mac.data, space, {
      title: 'Design review',
      when: { allDay: false, start: '2026-12-21T15:00', end: '2026-12-21T16:00', zone: NY },
      reminder: 10,
      organizer: net.addresses[0],
    });
    await net.converge(calendar);

    // Each device plans its own reminder, the Mac in New York, the phone viewing in London.
    const start = toInstant('2026-12-21T15:00', NY);
    const clock = fakeClock(start - 24 * 3_600_000);
    const fired: string[] = [];
    const macReminders = new ReminderScheduler({ ...clock, fire: (r) => fired.push(r.key) });
    const replan = async () =>
      macReminders.update(planReminders(await listEvents(mac.data, space), NY, clock.now()));
    await replan();
    assert.equal(macReminders.pendingFor(id)!.fireAt, start - 10 * 60_000);
    const phoneView = dayLayout(await listEvents(phone.data, space), '2026-12-21', 'Europe/London');
    assert.equal(phoneView.timed[0].top, 20 * 60, '15:00 New York is 20:00 in London');

    // The phone drags it to the next day at 11:30 New York time.
    const ev = (await readEvent(phone.data, space, id))!;
    await moveEvent(phone.data, space, id, {
      allDay: false,
      start: '2026-12-22T11:30',
      end: '2026-12-22T12:30',
      zone: NY,
    });
    await net.converge(calendar);
    const onMac = (await readEvent(mac.data, space, id))!;
    assert.deepEqual(onMac.when, {
      allDay: false,
      start: '2026-12-22T11:30',
      end: '2026-12-22T12:30',
      zone: NY,
    });
    assert.equal(onMac.title, ev.title);
    assert.equal(whenLabel(onMac.when, NY).primary, 'Tue 22 Dec 2026, 11:30 – 12:30');

    await replan();
    const newStart = toInstant('2026-12-22T11:30', NY);
    assert.equal(macReminders.pendingFor(id)!.fireAt, newStart - 10 * 60_000);
    assert.equal(clock.count(), 1, 'the old reminder timer was cancelled');
    clock.advance(newStart - clock.now());
    assert.deepEqual(
      fired,
      [`${id}@${newStart - 10 * 60_000}`],
      'one reminder, at the new time only',
    );
    macReminders.dispose();
  } finally {
    await net.close();
  }
});

test('offline edits: a move on one device and a rename on the other both survive; concurrent moves pick one whole time', async () => {
  const net = await createReplicas({ names: ['mac', 'phone'] });
  try {
    const [mac, phone] = net.workspaces;
    const space = net.space!;
    const id = await createEvent(mac.data, space, {
      title: 'Planning',
      when: { allDay: false, start: '2026-12-21T09:00', end: '2026-12-21T10:00', zone: NY },
      organizer: net.addresses[0],
    });
    await net.converge(calendar);

    net.offline(phone);
    await moveEvent(phone.data, space, id, {
      allDay: false,
      start: '2026-12-21T13:00',
      end: '2026-12-21T14:30',
      zone: NY,
    });
    await updateEvent(mac.data, space, id, { title: 'Quarterly planning', location: 'Room 4' });
    net.online(phone);
    await net.converge(calendar);
    for (const w of [mac, phone]) {
      const e = (await readEvent(w.data, space, id))!;
      assert.equal(e.title, 'Quarterly planning');
      assert.equal(e.location, 'Room 4');
      assert.deepEqual(e.when, {
        allDay: false,
        start: '2026-12-21T13:00',
        end: '2026-12-21T14:30',
        zone: NY,
      });
    }

    // Both move it while apart: one to a London afternoon, one to an all-day date.
    net.offline(phone);
    const a = {
      allDay: false as const,
      start: '2026-12-22T16:00',
      end: '2026-12-22T17:00',
      zone: 'Europe/London',
    };
    const b = { allDay: true as const, start: '2026-12-23', end: '2026-12-24' };
    await moveEvent(mac.data, space, id, a);
    await moveEvent(phone.data, space, id, b);
    net.online(phone);
    await net.converge(calendar);
    const m = (await readEvent(mac.data, space, id))!.when;
    const p = (await readEvent(phone.data, space, id))!.when;
    assert.deepEqual(m, p, 'both devices agree');
    assert.ok(
      JSON.stringify(m) === JSON.stringify(a) || JSON.stringify(m) === JSON.stringify(b),
      'one whole time, never a mix',
    );
  } finally {
    await net.close();
  }
});

test('a durable restart keeps events and replans the same reminder; an edit made while restarted merges', async () => {
  const net = await createReplicas({ names: ['mac', 'phone'], durable: true });
  try {
    const space = net.space!;
    const id = await createEvent(net.workspaces[0].data, space, {
      title: 'Dentist',
      when: {
        allDay: false,
        start: '2026-12-28T08:30',
        end: '2026-12-28T09:00',
        zone: 'Europe/Berlin',
      },
      reminder: 60,
      organizer: net.addresses[0],
    });
    const day = await createEvent(net.workspaces[0].data, space, {
      title: 'Holiday',
      when: { allDay: true, start: '2026-12-31', end: '2027-01-02' },
      organizer: net.addresses[0],
    });
    await net.converge(calendar);
    const now = toInstant('2026-12-27T00:00', 'UTC');
    const before = planReminders(await listEvents(net.workspaces[1].data, space), 'UTC', now);

    net.offline(1);
    const phone = await net.restart(1);
    await updateEvent(net.workspaces[0].data, space, id, { title: 'Dentist (moved room)' });
    const after = planReminders(await listEvents(phone.data, space), 'UTC', now);
    assert.deepEqual(after, before, 'the same reminders after a restart while offline');

    net.online(1);
    const mac = await net.restart(0);
    await net.converge(calendar);
    for (const w of [mac, phone]) {
      assert.equal((await readEvent(w.data, space, id))!.title, 'Dentist (moved room)');
      assert.deepEqual((await readEvent(w.data, space, day))!.when, {
        allDay: true,
        start: '2026-12-31',
        end: '2027-01-02',
      });
    }
  } finally {
    await net.close();
  }
});

/**
 * Wires one device the way the screen does: Calendar's own messages through
 * the workspace inbox (held while detached, replayed on attach), and delivery
 * states from the SDK's events.
 */
function attach(w: Workspace, space: string, log: Handled[]) {
  const pending = new Map<string, Outgoing>();
  const send = (peer: string, content: string) => w.send(peer, content);
  let chain = Promise.resolve();
  const offMessages = w.onMessage(
    'calendar',
    (msg) => {
      const run = chain.then(async () => {
        const s = w.snapshot();
        log.push(
          await handleMessage(w.data, space, { address: s.address, devices: s.devices }, msg.event, send),
        );
      });
      chain = run;
      return run;
    },
    CALENDAR_INBOX,
  );
  const offEvents = w.onEvent((e) => {
    if (e.type === 'message_delivered' || e.type === 'message_failed' || e.type === 'message_deferred')
      chain = chain.then(() => trackDelivery(w.data, space, pending, e).then(() => undefined));
  });
  return {
    send,
    pending,
    invite: async (id: string, only?: string[]) => {
      for (const [k, v] of await sendInvites(w.data, space, id, send, { only })) pending.set(k, v);
    },
    idle: async () => {
      await w.inbox.idle();
      await chain;
    },
    off: () => {
      offMessages();
      offEvents();
    },
  };
}

/** Mac and phone linked as one person; the guest is a separate profile with its own space. */
async function people(): Promise<{ net: Replicas; space: string; guestSpace: string }> {
  const net = await createReplicas({ count: 3, link: false, names: ['mac', 'phone', 'guest'] });
  const [mac, phone, guest] = net.workspaces;
  await mac.create();
  await phone.join(await mac.issue());
  await net.waitFor(() => phone.snapshot().space === mac.snapshot().space, 'the phone to join');
  await net.waitFor(async () => {
    await mac.refresh();
    await phone.refresh();
    return mac.snapshot().devices.length === 2 && phone.snapshot().devices.length === 2;
  }, 'both rosters');
  await guest.create();
  assert.notEqual(guest.snapshot().space, mac.snapshot().space);
  return { net, space: mac.snapshot().space!, guestSpace: guest.snapshot().space! };
}

test('RSVP with a separate attendee profile: invitation, reply, update after a reschedule and replay safety', async () => {
  const { net, space, guestSpace } = await people();
  try {
    const [mac, phone, guest] = net.workspaces;
    const [macLog, phoneLog, guestLog]: Handled[][] = [[], [], []];
    const m = attach(mac, space, macLog),
      p = attach(phone, space, phoneLog),
      g = attach(guest, guestSpace, guestLog);
    const id = await createEvent(mac.data, space, {
      title: 'Launch rehearsal',
      when: { allDay: false, start: '2026-12-22T10:00', end: '2026-12-22T11:00', zone: NY },
      organizer: net.addresses[0],
    });
    const guestAddress = net.addresses[2];
    await addAttendee(mac.data, space, id, {
      address: guestAddress,
      name: 'Sam Rivera',
      contactId: 'c1',
    });
    await addAttendee(mac.data, space, id, {
      address: 'example-sam-rivera-home',
      name: 'Sam Rivera',
      contactId: 'example-contact-2',
      example: true,
    });
    await m.invite(id);

    // The guest receives it in their own space; the example guest is never sent anything.
    await net.waitFor(
      async () => !!(await readInvite(guest.data, guestSpace, id)),
      'the invitation',
    );
    const inv = (await readInvite(guest.data, guestSpace, id))!;
    assert.equal(inv.title, 'Launch rehearsal');
    assert.equal(inv.organizer, net.addresses[0]);
    assert.deepEqual(inv.when, {
      allDay: false,
      start: '2026-12-22T10:00',
      end: '2026-12-22T11:00',
      zone: NY,
    });
    await net.waitFor(
      async () =>
        (await readEvent(mac.data, space, id))!.delivery[guestAddress]?.state === 'delivered',
      'delivery',
    );
    assert.equal(
      (await readEvent(mac.data, space, id))!.delivery['example-sam-rivera-home'].state,
      'skipped',
    );
    assert.deepEqual(
      (await guest.data.listDocs(guestSpace)).filter((n) => n.startsWith('calendar.')),
      [`calendar.invite.${id}`],
      'the guest holds only the invitation, not the organizer’s event',
    );

    // The guest accepts. The Mac stores the reply per attendee; it reaches the phone through the space.
    await respond(guest.data, guestSpace, id, 'accepted', g.send);
    await net.waitFor(
      async () =>
        (await readEvent(mac.data, space, id))!.responses[guestAddress]?.status === 'accepted',
      'the reply',
    );
    // converge() would wait for the guest too, which never holds this space.
    await net.waitFor(
      async () =>
        (await readEvent(phone.data, space, id))!.responses[guestAddress]?.status === 'accepted',
      'the phone',
    );
    const onPhone = (await readEvent(phone.data, space, id))!;
    assert.equal(onPhone.responses[guestAddress].status, 'accepted');
    assert.equal(onPhone.responses['example-sam-rivera-home'], undefined);

    // The phone moves the event while the guest is away. The update queues and arrives on reconnect.
    net.offline(2);
    const moved = await moveEvent(phone.data, space, id, shiftWhen(onPhone.when, 24 * 60));
    assert.deepEqual(invitedGuests(moved), [guestAddress]);
    await p.invite(id, invitedGuests(moved));
    await net.settle(300);
    assert.equal(
      (await readInvite(guest.data, guestSpace, id))!.rev,
      inv.rev,
      'not delivered while away',
    );
    net.online(2);
    await net.waitFor(
      async () => (await readInvite(guest.data, guestSpace, id))!.rev > inv.rev,
      'the update',
      20_000,
    );
    const updated = (await readInvite(guest.data, guestSpace, id))!;
    assert.equal(updated.when.allDay ? '' : updated.when.start, '2026-12-23T10:00');
    assert.equal(
      updated.replyTo,
      net.addresses[1],
      'replies now go to the phone that sent the update',
    );
    assert.equal(updated.organizer, net.addresses[0]);
    // The guest had already accepted, so the answer is re-sent for the new time, to the phone.
    await net.waitFor(
      async () =>
        (await readEvent(phone.data, space, id))!.responses[guestAddress]?.rev === updated.rev,
      'the re-sent reply',
    );
    await net.waitFor(
      async () =>
        (await readEvent(mac.data, space, id))!.responses[guestAddress]?.rev === updated.rev,
      'the Mac',
    );
    assert.deepEqual((await readEvent(mac.data, space, id))!.when, moved.when);

    // Changing the answer later works the same way.
    await respond(guest.data, guestSpace, id, 'declined', g.send, Date.now() + 1);
    await net.waitFor(
      async () =>
        (await readEvent(mac.data, space, id))!.responses[guestAddress]?.status === 'declined',
      'the new answer',
      20_000,
    );

    // Replays and spoofs change nothing.
    await Promise.all([m.idle(), p.idle(), g.idle()]);
    const stale = JSON.stringify({
      app: 'calendar',
      v: 1,
      type: 'invite',
      eventId: id,
      rev: inv.rev,
      title: 'Old',
      when: inv.when,
      location: '',
      cancelled: false,
      attendee: guestAddress,
      token: inv.token,
    });
    const before = guestLog.length;
    await mac.send(guestAddress, stale);
    await net.waitFor(() => guestLog.length > before, 'the replay to arrive');
    await g.idle();
    assert.deepEqual(guestLog.at(-1), {
      kind: 'ignored',
      reason: 'stale or not from the organizer',
    });
    assert.equal((await readInvite(guest.data, guestSpace, id))!.title, 'Launch rehearsal');

    const forged = JSON.stringify({
      app: 'calendar',
      v: 1,
      type: 'rsvp',
      eventId: id,
      attendee: guestAddress,
      token: 'wrong',
      status: 'accepted',
      at: Date.now() + 10_000,
      rev: 1,
    });
    const n = macLog.length;
    await guest.send(net.addresses[0], forged);
    await net.waitFor(() => macLog.length > n, 'the forged reply to arrive');
    await m.idle();
    assert.deepEqual(macLog.at(-1), { kind: 'ignored', reason: 'not a guest of this event' });
    assert.equal(
      (await readEvent(mac.data, space, id))!.responses[guestAddress].status,
      'declined',
    );

    m.off();
    p.off();
    g.off();
  } finally {
    await net.close();
  }
});

test('Tasks records from another device: moving a due date offline shows one updated entry', async () => {
  const net = await createReplicas({ names: ['mac', 'phone'] });
  try {
    const [mac, phone] = net.workspaces;
    const space = net.space!;
    // The phone's Tasks app (its real functions) creates a task, then moves its due date while offline.
    const id = await createTask(phone.data, space, {
      title: 'Pay rent',
      due: { date: '2026-12-28', time: null, zone: NY },
    });
    await net.converge({ prefix: 'tasks.' });
    let view = await loadTasks(mac.data, space);
    assert.deepEqual(
      tasksOn(view.values(), '2026-12-28', NY).map((t) => t.title),
      ['Pay rent'],
    );
    net.offline(phone);
    await setDue(phone.data, space, id, { date: '2026-12-30', time: '09:00', zone: NY });
    net.online(phone);
    await net.converge({ prefix: 'tasks.' });
    view = await refreshTask(view, mac.data, space, id);
    assert.equal(view.size, 1);
    assert.deepEqual(tasksOn(view.values(), '2026-12-28', NY), []);
    assert.deepEqual(
      tasksOn(view.values(), '2026-12-30', NY).map((t) => t.id),
      [id],
    );
    // Rebuilt from scratch, the view is the same.
    assert.deepEqual([...(await loadTasks(mac.data, space)).values()], [...view.values()]);
    assert.deepEqual(
      (await mac.data.listDocs(space)).filter((n) => n.startsWith('calendar.')),
      [],
      'Calendar wrote nothing',
    );
  } finally {
    await net.close();
  }
});

test('closed Calendars (workspace inbox): an invitation and its reply arrive although the two Calendars are never open at once', async () => {
  const { net, space, guestSpace } = await people();
  try {
    const [mac, , guest] = net.workspaces;
    const [macLog, guestLog]: Handled[][] = [[], []];
    // The guest opened Calendar once on this device (opting it into the inbox), then closed it.
    attach(guest, guestSpace, guestLog).off();
    const id = await createEvent(mac.data, space, {
      title: 'Offsite',
      when: { allDay: true, start: '2027-01-05', end: '2027-01-06' },
      organizer: net.addresses[0],
    });
    const guestAddress = net.addresses[2];
    await addAttendee(mac.data, space, id, { address: guestAddress, name: 'Sam Rivera', contactId: 'c1' });
    const m = attach(mac, space, macLog);
    await m.invite(id);
    await net.waitFor(
      async () => (await readEvent(mac.data, space, id))!.delivery[guestAddress]?.state === 'delivered',
      'the SDK delivery',
    );
    await m.idle();
    m.off();

    // Held on the guest's device, not yet stored as an invitation.
    await net.waitFor(async () => (await guest.inbox.status('calendar')).held === 1, 'the held invitation');
    assert.equal(await readInvite(guest.data, guestSpace, id), null);

    // The guest's Calendar opens alone, stores the invitation and replies.
    const g = attach(guest, guestSpace, guestLog);
    await g.idle();
    assert.deepEqual(guestLog.map((h) => h.kind), ['invite']);
    assert.equal((await readInvite(guest.data, guestSpace, id))!.title, 'Offsite');
    await respond(guest.data, guestSpace, id, 'accepted', g.send);
    g.off();

    // The organizer's Calendar was closed: the reply waits in the Mac's inbox.
    await net.waitFor(async () => (await mac.inbox.status('calendar')).held === 1, 'the held reply');
    assert.equal((await readEvent(mac.data, space, id))!.responses[guestAddress], undefined);
    const again = attach(mac, space, macLog);
    await again.idle();
    assert.equal((await readEvent(mac.data, space, id))!.responses[guestAddress].status, 'accepted');
    assert.equal((await mac.inbox.status('calendar')).held, 0);
    again.off();
  } finally {
    await net.close();
  }
});
