// In-memory fixture tests (createTestWorkspace: one device, no networking,
// merging or persistence) and pure tests of reminders and the derived views.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createTestWorkspace } from '@suite/workspace/testing';
import type { Integration } from '@suite/contracts';
import {
  addAttendee,
  createEvent,
  editNotes,
  listEvents,
  moveEvent,
  readEvent,
  removeAttendee,
  setResponse,
  updateEvent,
} from '../shared/store';
import { eventDocId, parseMessage, type CalendarEvent } from '../shared/schema';
import { planReminders, reminderFor, ReminderScheduler, type Reminder } from '../shared/reminders';
import {
  contactChoices,
  contactFromEvent,
  dueClock,
  dueDate,
  EXAMPLE_CONTACTS,
  loadContacts,
  refreshContact,
  shortAddress,
  loadTasks,
  parseDue,
  applyTask,
  refreshTask,
  taskFromEvent,
  tasksOn,
  upsert,
  withExamples,
  exampleTasks,
  type TaskEntry,
} from '../shared/sources';
import { toInstant } from '../shared/time';
import { fakeClock, makeContact } from './helpers';
import { setTrashed } from '../../contacts/shared/contacts';
import { createTask, deleteTask, setDone, setDue } from '../../tasks/shared/tasks';
import { readTaskDue } from '../../tasks/shared/calendar';

const NY = 'America/New_York';

test('events are stored as separate keys and read back; reading never creates documents', async () => {
  const w = await createTestWorkspace();
  try {
    const space = w.snapshot().space!;
    assert.equal(await readEvent(w.data, space, 'missing'), null);
    assert.deepEqual(await w.data.listDocs(space), [], 'no empty copy of a missing event');
    const id = await createEvent(w.data, space, {
      title: 'Design review',
      when: { allDay: false, start: '2026-12-18T15:00', end: '2026-12-18T16:00', zone: NY },
      location: 'Studio',
      notes: 'Bring the storyboard.',
      organizer: 'mac',
    });
    const json = (await w.data.docJson(space, eventDocId(id))) as Record<
      string,
      Record<string, unknown>
    >;
    assert.deepEqual(Object.keys(json.event).sort(), [
      'cancelled',
      'created',
      'location',
      'organizer',
      'reminder',
      'title',
      'v',
      'when',
    ]);
    const ev = (await readEvent(w.data, space, id))!;
    assert.equal(ev.title, 'Design review');
    assert.equal(ev.reminder, 10);
    assert.equal(ev.notes, 'Bring the storyboard.');
    assert.deepEqual(ev.when, {
      allDay: false,
      start: '2026-12-18T15:00',
      end: '2026-12-18T16:00',
      zone: NY,
    });

    const moved = await moveEvent(w.data, space, id, {
      allDay: false,
      start: '2026-12-19T10:00',
      end: '2026-12-19T11:00',
      zone: NY,
    });
    assert.equal(moved.when.allDay ? '' : moved.when.start, '2026-12-19T10:00');
    await updateEvent(w.data, space, id, { title: 'Review', reminder: 30 });
    assert.ok(
      await editNotes(w.data, space, id, 'Bring the storyboard.', 'Bring the new storyboard.'),
    );
    assert.ok(
      !(await editNotes(w.data, space, id, 'stale', 'x')),
      'a stale notes draft is refused',
    );
    const after = (await readEvent(w.data, space, id))!;
    assert.equal(after.title, 'Review');
    assert.equal(after.reminder, 30);
    assert.equal(after.notes, 'Bring the new storyboard.');
    await assert.rejects(
      moveEvent(w.data, space, id, {
        allDay: false,
        start: '2026-12-19T10:00',
        end: '2026-12-19T09:00',
        zone: NY,
      }),
    );
    await assert.rejects(updateEvent(w.data, space, 'gone', { title: 'x' }));
    assert.equal((await listEvents(w.data, space)).length, 1);

    // A malformed event document is skipped, not shown.
    await w.data.mapSet(space, 'calendar.event.bad', 'event', 'v', { kind: 'int', value: 2 });
    await w.data.flush(space, 'calendar.event.bad');
    assert.equal((await listEvents(w.data, space)).length, 1);
  } finally {
    await w.close();
  }
});

test('guests are keyed by peer address: two contacts with the same name are two guests', async () => {
  const w = await createTestWorkspace();
  try {
    const space = w.snapshot().space!;
    const id = await createEvent(w.data, space, {
      title: 'Lunch',
      when: { allDay: false, start: '2026-12-18T12:00', end: '2026-12-18T13:00', zone: 'UTC' },
      organizer: 'mac',
    });
    const a = await addAttendee(w.data, space, id, {
      address: 'off1aaaa',
      name: 'Sam Rivera',
      contactId: 'c1',
    });
    await addAttendee(w.data, space, id, {
      address: 'off1bbbb',
      name: 'Sam Rivera',
      contactId: 'c2',
    });
    const again = await addAttendee(w.data, space, id, {
      address: 'off1aaaa',
      name: 'Sam R.',
      contactId: 'c1',
    });
    assert.equal(again.token, a.token, 're-adding keeps the token an invitation already carries');
    await assert.rejects(
      addAttendee(w.data, space, id, { address: 'mac', name: 'Me' }),
      /organizer/,
    );
    let ev = (await readEvent(w.data, space, id))!;
    assert.deepEqual(
      ev.attendees.map((x) => [x.name, x.address, x.contactId]),
      [
        ['Sam R.', 'off1aaaa', 'c1'],
        ['Sam Rivera', 'off1bbbb', 'c2'],
      ],
    );

    assert.ok(
      await setResponse(w.data, space, id, 'off1aaaa', { status: 'accepted', at: 10, rev: 1 }),
    );
    assert.ok(
      !(await setResponse(w.data, space, id, 'off1aaaa', { status: 'declined', at: 5, rev: 1 })),
      'an older reply loses',
    );
    assert.ok(
      !(await setResponse(w.data, space, id, 'nobody', { status: 'accepted', at: 20, rev: 1 })),
      'only guests',
    );
    ev = (await readEvent(w.data, space, id))!;
    assert.deepEqual(ev.responses, { off1aaaa: { status: 'accepted', at: 10, rev: 1 } });
    assert.equal(ev.responses.off1bbbb, undefined, 'the other Sam has not replied');

    await removeAttendee(w.data, space, id, 'off1aaaa');
    ev = (await readEvent(w.data, space, id))!;
    assert.deepEqual(
      ev.attendees.map((x) => x.address),
      ['off1bbbb'],
    );
    assert.deepEqual(ev.responses, {});
  } finally {
    await w.close();
  }
});

test('peer messages are validated', () => {
  const ok = {
    app: 'calendar',
    v: 1,
    type: 'rsvp',
    eventId: 'abc-1',
    attendee: 'off1x',
    token: 't',
    status: 'accepted',
    at: 1,
    rev: 2,
  };
  assert.ok(parseMessage(JSON.stringify(ok)));
  for (const bad of [
    { ...ok, app: 'chat' },
    { ...ok, v: 2 },
    { ...ok, status: 'maybe-later' },
    { ...ok, eventId: 'a.b' },
    { ...ok, token: '' },
    { ...ok, type: 'invite', when: { allDay: true, start: '2026-12-02', end: '2026-12-01' } },
  ])
    assert.equal(parseMessage(JSON.stringify(bad)), null, JSON.stringify(bad));
  assert.equal(parseMessage('x'.repeat(20_000)), null);
  assert.equal(parseMessage('hello'), null);
});

const event = (over: Partial<CalendarEvent>): CalendarEvent => ({
  id: 'e1',
  title: 'Standup',
  when: { allDay: false, start: '2026-12-18T09:00', end: '2026-12-18T09:15', zone: NY },
  location: '',
  notes: '',
  reminder: 10,
  cancelled: false,
  created: 0,
  organizer: 'me',
  attendees: [],
  responses: {},
  delivery: {},
  ...over,
});

test('reminders fire at the event time minus the setting, in the event zone; all-day at 09:00 local', () => {
  const r = reminderFor(event({}), 'Europe/London')!;
  assert.equal(new Date(r.fireAt).toISOString(), '2026-12-18T13:50:00.000Z');
  const day = reminderFor(
    event({ when: { allDay: true, start: '2026-12-24', end: '2026-12-25' }, reminder: 1440 }),
    'Asia/Tokyo',
  )!;
  assert.equal(
    new Date(day.fireAt).toISOString(),
    new Date(toInstant('2026-12-23T09:00', 'Asia/Tokyo')).toISOString(),
  );
  assert.equal(reminderFor(event({ reminder: -1 }), 'UTC'), null);
  assert.equal(reminderFor(event({ cancelled: true }), 'UTC'), null);
  const start = toInstant('2026-12-18T09:00', NY);
  assert.equal(
    planReminders([event({})], 'UTC', start + 1).length,
    0,
    'not after the event started',
  );
  assert.equal(
    planReminders([event({})], 'UTC', start - 60_000).length,
    1,
    'missed, but still before the start',
  );
});

test('moving an event cancels its old reminder timer and arms one at the new time', () => {
  const start = toInstant('2026-12-18T09:00', NY);
  const clock = fakeClock(start - 3 * 3_600_000);
  const fired: [Reminder, boolean][] = [];
  const s = new ReminderScheduler({ ...clock, fire: (r, late) => fired.push([r, late]) });
  const before = event({});
  s.update(planReminders([before], 'UTC', clock.now()));
  assert.equal(s.pending().length, 1);
  assert.equal(s.pendingFor('e1')!.fireAt, start - 10 * 60_000);

  // Moved one hour later, for example on the phone.
  clock.advance(60 * 60_000);
  const after = event({
    when: { allDay: false, start: '2026-12-18T10:00', end: '2026-12-18T10:15', zone: NY },
  });
  s.update(planReminders([after], 'UTC', clock.now()));
  assert.equal(clock.count(), 1, 'the old timer is gone');
  assert.equal(s.pendingFor('e1')!.fireAt, start + 50 * 60_000);
  clock.advance(2 * 60 * 60_000);
  assert.equal(fired.length, 0, 'nothing at the old time');
  clock.advance(60 * 60_000);
  assert.equal(fired.length, 1);
  assert.equal(fired[0][0].fireAt, start + 50 * 60_000);
  assert.equal(fired[0][1], false);
  // The same plan again does not fire twice.
  s.update(planReminders([after], 'UTC', clock.now()));
  assert.equal(fired.length, 1);

  // A long wait is split into bounded timers and still fires on time.
  const far = event({
    id: 'e2',
    when: { allDay: false, start: '2027-01-10T09:00', end: '2027-01-10T10:00', zone: NY },
  });
  s.update(planReminders([after, far], 'UTC', clock.now()));
  clock.advance(toInstant('2027-01-10T08:50', NY) - clock.now());
  assert.equal(fired.length, 2);
  assert.equal(fired[1][0].eventId, 'e2');

  // A reminder whose time passed while the app was closed fires once, marked late.
  const late = new ReminderScheduler({
    ...fakeClock(start - 5 * 60_000),
    fire: (r, l) => fired.push([r, l]),
  });
  late.update(planReminders([before], 'UTC', start - 5 * 60_000));
  assert.equal(fired.at(-1)![1], true);
  // Cancelling clears the timer.
  const c = fakeClock(start - 3_600_000);
  const s2 = new ReminderScheduler({
    ...c,
    fire: () => assert.fail('cancelled events never remind'),
  });
  s2.update(planReminders([before], 'UTC', c.now()));
  s2.update(planReminders([event({ cancelled: true })], 'UTC', c.now()));
  assert.equal(c.count(), 0);
  c.advance(3_600_000);
  s.dispose();
});

test('task due values: a date, a wall time in the task zone, or an instant', () => {
  assert.deepEqual(parseDue('2026-12-20', NY), { kind: 'date', date: '2026-12-20' });
  assert.deepEqual(parseDue('2026-12-20T17:00', NY), {
    kind: 'instant',
    ms: Date.parse('2026-12-20T22:00:00Z'),
  });
  assert.deepEqual(parseDue('2026-12-20T17:00:00Z', NY), {
    kind: 'instant',
    ms: Date.parse('2026-12-20T17:00:00Z'),
  });
  assert.equal(parseDue('tomorrow', NY), null);
  assert.equal(parseDue(null, NY), null);
  const t: TaskEntry = {
    id: 't',
    title: 'File report',
    due: '2026-12-20T20:00',
    zone: NY,
    complete: false,
    source: 'document',
  };
  assert.equal(dueDate(t, NY), '2026-12-20');
  assert.equal(dueDate(t, 'Asia/Tokyo'), '2026-12-21', 'a timed task is on the viewer’s date');
  assert.equal(dueClock(t, 'Asia/Tokyo'), '10:00');
  const d: TaskEntry = { ...t, due: '2026-12-20' };
  assert.equal(dueDate(d, 'Asia/Tokyo'), '2026-12-20', 'a date-only task never moves');
});

test('Tasks → Calendar: a real Tasks document; moving its due date updates one entry, never a duplicate', async () => {
  const w = await createTestWorkspace();
  try {
    const space = w.snapshot().space!;
    assert.equal(await readTaskDue(w.data, space, 'missing'), null);
    assert.deepEqual(await w.data.listDocs(space), [], 'reading an unknown task creates nothing');
    // Written by Offline Tasks' own code, in its own layout.
    const id = await createTask(w.data, space, {
      title: 'Pay rent',
      due: { date: '2026-12-20', time: null, zone: NY },
    });
    await createTask(w.data, space, { title: 'No date' });
    let view = await loadTasks(w.data, space);
    assert.equal(view.size, 1, 'a task without a due date is not on the calendar');
    assert.deepEqual(
      tasksOn(view.values(), '2026-12-20', NY).map((t) => [t.id, t.title, t.source]),
      [[id, 'Pay rent', 'document']],
    );

    // Tasks moves the due date to a timed one: same ID, one entry, on the new day only.
    await setDue(w.data, space, id, { date: '2026-12-22', time: '20:00', zone: NY });
    view = await refreshTask(view, w.data, space, id);
    assert.equal(view.size, 1);
    assert.deepEqual(tasksOn(view.values(), '2026-12-20', NY), []);
    assert.deepEqual(
      tasksOn(view.values(), '2026-12-22', NY).map((t) => t.id),
      [id],
    );
    assert.deepEqual(
      tasksOn(view.values(), '2026-12-23', 'Asia/Tokyo').map((t) => t.id),
      [id],
      'Tokyo sees it the next morning',
    );
    assert.equal(dueClock(view.get(id)!, 'Asia/Tokyo'), '10:00');
    assert.deepEqual(
      [...(await loadTasks(w.data, space)).values()],
      [...view.values()],
      'a rebuild gives the same view',
    );

    // Completion shows on the same entry; a replay changes nothing.
    await setDone(w.data, space, id, true);
    view = await refreshTask(view, w.data, space, id);
    assert.equal(view.get(id)!.complete, true);
    assert.equal(await refreshTask(view, w.data, space, id), view);

    // Clearing the date, or deleting the task, removes the entry.
    await setDue(w.data, space, id, null);
    assert.equal((await refreshTask(view, w.data, space, id)).size, 0);
    await setDue(w.data, space, id, { date: '2026-12-24', time: null, zone: NY });
    view = await refreshTask(view, w.data, space, id);
    assert.equal(view.size, 1);
    await deleteTask(w.data, space, id);
    view = await refreshTask(view, w.data, space, id);
    assert.equal(view.size, 0);
    assert.equal((await loadTasks(w.data, space)).size, 0);

    // Integration events (tasks.due) key the same way.
    const e: Integration = {
      v: 1,
      type: 'tasks.due',
      id: 't2',
      title: 'Call bank',
      due: '2026-12-21T10:00',
      zone: NY,
      complete: false,
    };
    let live = applyTask(new Map(), e);
    live = applyTask(live, { ...e, due: '2026-12-23T10:00' });
    assert.equal(live.size, 1);
    assert.equal(live.get('t2')!.due, '2026-12-23T10:00');
    assert.equal(
      applyTask(live, { ...e, due: '2026-12-23T10:00' }),
      live,
      'a replay changes nothing',
    );
    assert.equal(applyTask(live, { ...e, due: null }).size, 0, 'due: null drops the entry');
    assert.equal(
      taskFromEvent({
        v: 1,
        type: 'tasks.due',
        id: 'bad id',
        title: '',
        due: null,
        zone: '',
        complete: false,
      }),
      null,
    );
  } finally {
    await w.close();
  }
});

test('Contacts → Calendar: real cards; two contacts with the same name are distinguishable', async () => {
  const w = await createTestWorkspace();
  try {
    const space = w.snapshot().space!;
    const A = 'off1qxm0pgulx0gc6ln57zvt6qukmpp9s8phys6a6j88',
      B = 'off1qy2anrnzzyzzwht4j6jy2g6cux8hv46gnve6m5ct',
      B2 = 'off1q9fkxxvxcak360kxa2apg0ua4eh4arpx9v8sj8q8';
    // Written by Offline Contacts' own code, in its own layout.
    const c1 = await makeContact(w.data, space, 'Sam', 'Rivera', [['Mac', A]], 'Studio');
    const c2 = await makeContact(w.data, space, 'Sam', 'Rivera', [
      ['iPhone', B],
      ['Mac', B2],
    ]);
    const c3 = await makeContact(w.data, space, 'Ana', 'Lima', []);
    let view = await loadContacts(w.data, space);
    assert.equal(view.size, 3);
    const rows = contactChoices(view.values());
    assert.deepEqual(
      rows[0] && [rows[0].id, rows[0].address, rows[0].invitable],
      [c3, '', false],
      'a card without a peer address cannot be invited',
    );
    // Same-named cards sort by card ID; each card's addresses stay together, in the card's order.
    const sorted = [c1, c2].sort();
    const expected = sorted.flatMap((c) =>
      c === c1
        ? [[c1, A]]
        : [
            [c2, B],
            [c2, B2],
          ],
    );
    assert.deepEqual(
      rows.slice(1).map((r) => [r.id, r.address]),
      expected,
      'one row per peer address',
    );
    assert.ok(rows.slice(1).every((r) => r.invitable));
    const sams = rows.filter((r) => r.displayName === 'Sam Rivera');
    assert.equal(
      new Set(sams.map((r) => r.label)).size,
      3,
      'every Sam Rivera row has its own label',
    );
    assert.ok(sams.every((r) => r.twin));
    assert.equal(rows[0].label, 'Ana Lima');
    assert.match(sams.find((r) => r.id === c1)!.detail, /Studio/);
    assert.ok(
      sams.filter((r) => r.id === c2).every((r) => r.detail.includes(shortAddress(r.address))),
      'a card with two addresses shows which one',
    );
    assert.equal(rows[0].detail, 'No peer address');

    // A hand-off from the Contacts picker; the card replaces it, and a trashed card leaves.
    view = upsert(
      view,
      contactFromEvent({
        v: 1,
        type: 'contacts.selected',
        id: c1,
        displayName: 'Old name',
        address: A,
      })!,
    );
    assert.notEqual(view.get(c1)!.displayName, 'Old name', 'an event never replaces the card');
    await setTrashed(w.data, space, `contacts.card.${c1}`, true);
    view = await refreshContact(view, w.data, space, c1);
    assert.equal(view.has(c1), false);
    assert.equal(
      contactFromEvent({
        v: 1,
        type: 'contacts.selected',
        id: 'x',
        displayName: 'No address',
        address: '',
      }),
      null,
    );
    assert.ok(
      !(await w.data.listDocs(space)).some((n) => n.startsWith('calendar.')),
      'Calendar wrote nothing',
    );
  } finally {
    await w.close();
  }
});

test('labelled examples show only while no producer records exist', () => {
  const none = withExamples(new Map(), EXAMPLE_CONTACTS);
  assert.ok(none.examples);
  assert.ok(none.list.every((c) => c.source === 'example'));
  const twins = contactChoices(none.list).filter((c) => c.displayName === 'Sam Rivera');
  assert.equal(
    new Set(twins.map((c) => c.label)).size,
    2,
    'the example Sams are distinguishable too',
  );
  const tasks = exampleTasks('2026-12-18', NY);
  assert.ok(tasks.every((t) => t.title.startsWith('Example:') && t.source === 'example'));
  const real = withExamples(new Map([['c1', EXAMPLE_CONTACTS[0]]]), EXAMPLE_CONTACTS);
  assert.ok(!real.examples);
  assert.equal(real.list.length, 1);
});
