// Tasks -> Calendar interface. Pure functions plus the in-memory fixture
// (createTestWorkspace: no networking, merging or persistence). The
// two-device version of the "move the due date" test is in sync.test.ts.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createTestWorkspace } from '@suite/workspace/testing';
import {
  applyDueEvent,
  deviceZone,
  dueChanges,
  dueEnd,
  encodeDue,
  fromDueString,
  isDate,
  isZone,
  listTaskDue,
  parseDue,
  readTaskDue,
  toDueEvent,
  zonedTimeToUtc,
  type TaskDueEvent,
} from '../shared/calendar';
import { createTask, deleteTask, setDone, setDue, setTitle } from '../shared/tasks';

const iso = (ms: number) => new Date(ms).toISOString();

test('due dates round-trip through storage and the contract string', () => {
  const timed = { date: '2026-12-21', time: '09:30', zone: 'Europe/London' };
  const allDay = { date: '2026-12-21', time: null, zone: 'Asia/Kolkata' };
  assert.deepEqual(parseDue(encodeDue(timed)), timed);
  assert.deepEqual(parseDue(encodeDue(allDay)), allDay);
  assert.equal(parseDue('nonsense'), null);
  assert.equal(parseDue(JSON.stringify({ date: '2026-13-01', zone: 'UTC' })), null);
  assert.equal(parseDue(JSON.stringify({ date: '2026-12-01', time: '24:00', zone: 'UTC' })), null);
  assert.equal(isDate('2028-02-29'), true);
  assert.equal(isDate('2026-02-29'), false);
  assert.deepEqual(fromDueString('2026-12-21T09:30', 'Europe/London'), timed);
  assert.deepEqual(fromDueString('2026-12-21', 'Asia/Kolkata'), allDay);
  assert.equal(fromDueString('21/12/2026', 'UTC'), null);
  assert.equal(isZone('America/New_York'), true);
  assert.equal(isZone('Mars/Olympus'), false);
  assert(isZone(deviceZone()));
});

test('wall-clock times convert to instants in their own zone, across DST', () => {
  assert.equal(iso(zonedTimeToUtc('2026-12-21', '09:30', 'Europe/London')), '2026-12-21T09:30:00.000Z');
  assert.equal(iso(zonedTimeToUtc('2026-07-01', '09:30', 'Europe/London')), '2026-07-01T08:30:00.000Z');
  assert.equal(iso(zonedTimeToUtc('2026-12-21', '09:30', 'America/New_York')), '2026-12-21T14:30:00.000Z');
  assert.equal(iso(zonedTimeToUtc('2026-12-21', '09:30', 'Asia/Kolkata')), '2026-12-21T04:00:00.000Z');
  assert.equal(iso(zonedTimeToUtc('2026-12-21', null, 'Pacific/Auckland')), '2026-12-20T11:00:00.000Z');
  // 02:30 does not exist on 8 March 2026 in New York: it lands after the gap.
  assert.equal(iso(zonedTimeToUtc('2026-03-08', '02:30', 'America/New_York')), '2026-03-08T07:30:00.000Z');
  // 01:30 happens twice on 1 November 2026 in New York and 25 October in London: the first one.
  assert.equal(iso(zonedTimeToUtc('2026-11-01', '01:30', 'America/New_York')), '2026-11-01T05:30:00.000Z');
  assert.equal(iso(zonedTimeToUtc('2026-10-25', '01:30', 'Europe/London')), '2026-10-25T00:30:00.000Z');
  // An all-day date ends at the next midnight in its zone.
  assert.equal(iso(dueEnd({ date: '2026-12-31', time: null, zone: 'UTC' })), '2027-01-01T00:00:00.000Z');
});

test('the contract event carries task ID, title, due date, zone and completion', () => {
  const e = toDueEvent({
    id: 't1',
    title: 'Dentist',
    due: { date: '2026-12-21', time: '15:00', zone: 'Europe/Paris' },
    complete: false,
    deleted: false,
  });
  assert.deepEqual(e, {
    v: 1,
    type: 'tasks.due',
    id: 't1',
    title: 'Dentist',
    due: '2026-12-21T15:00',
    zone: 'Europe/Paris',
    complete: false,
  } satisfies TaskDueEvent);
  const gone = toDueEvent({ id: 't1', title: 'Dentist', due: e.due ? fromDueString(e.due, e.zone) : null, complete: false, deleted: true });
  assert.equal(gone.due, null);
});

test('a consumer keyed by task ID keeps one entry when the due date moves', () => {
  const base: TaskDueEvent = { v: 1, type: 'tasks.due', id: 't1', title: 'Pay rent', due: '2026-12-21', zone: 'UTC', complete: false };
  let entries: ReadonlyMap<string, TaskDueEvent> = new Map();
  entries = applyDueEvent(entries, base);
  const same = applyDueEvent(entries, { ...base });
  assert.equal(same, entries, 'a replayed event changes nothing');
  entries = applyDueEvent(entries, { ...base, due: '2026-12-23' });
  assert.equal(entries.size, 1);
  assert.equal(entries.get('t1')!.due, '2026-12-23');
  entries = applyDueEvent(entries, { ...base, due: '2026-12-23', complete: true });
  assert.equal(entries.get('t1')!.complete, true);
  entries = applyDueEvent(entries, { ...base, due: null });
  assert.equal(entries.size, 0);
});

test('the producer publishes only real changes, and a cleared date as due: null', () => {
  const t = { id: 'a', title: 'A', due: null, complete: false, deleted: false };
  let r = dueChanges(new Map(), [t]);
  assert.deepEqual(r.events, [], 'a dateless task means nothing to Calendar');
  r = dueChanges(r.seen, [{ ...t, title: 'A2' }]);
  assert.deepEqual(r.events, []);
  const due = { date: '2026-12-21', time: null, zone: 'UTC' };
  r = dueChanges(r.seen, [{ ...t, due }]);
  assert.deepEqual(r.events.map((e) => e.due), ['2026-12-21']);
  r = dueChanges(r.seen, [{ ...t, due }]);
  assert.deepEqual(r.events, []);
  r = dueChanges(r.seen, [{ ...t, due: { ...due, date: '2026-12-22' } }]);
  assert.deepEqual(r.events.map((e) => e.due), ['2026-12-22']);
  r = dueChanges(r.seen, [{ ...t, due: { ...due, date: '2026-12-22' }, complete: true }]);
  assert.deepEqual(r.events.map((e) => e.complete), [true]);
  r = dueChanges(r.seen, [{ ...t, due: null }]);
  assert.deepEqual(r.events.map((e) => e.due), [null]);
});

test('listTaskDue rebuilds the calendar view from task documents', async () => {
  const w = await createTestWorkspace();
  const space = w.snapshot().space!;
  const zone = 'America/Chicago';
  await createTask(w.data, space, { title: 'Later', due: { date: '2026-12-24', time: null, zone } }, 'later');
  await createTask(w.data, space, { title: 'Soon', due: { date: '2026-12-20', time: '08:15', zone } }, 'soon');
  await createTask(w.data, space, { title: 'No date' }, 'none');
  await createTask(w.data, space, { title: 'Gone', due: { date: '2026-12-22', time: null, zone } }, 'gone');
  await deleteTask(w.data, space, 'gone');
  await setDone(w.data, space, 'later', true);
  assert.deepEqual(
    (await listTaskDue(w.data, space)).map((e) => [e.id, e.title, e.due, e.zone, e.complete]),
    [
      ['soon', 'Soon', '2026-12-20T08:15', zone, false],
      ['later', 'Later', '2026-12-24', zone, true],
    ],
  );
  assert.equal((await readTaskDue(w.data, space, 'gone'))!.due, null);
  assert.equal((await readTaskDue(w.data, space, 'none'))!.due, null);
  assert.equal(await readTaskDue(w.data, space, 'missing'), null);
  assert(!(await w.data.listDocs(space)).includes('tasks.task.missing'));

  // Moving a due date and retitling keeps one entry per task.
  await setDue(w.data, space, 'soon', { date: '2026-12-21', time: '08:15', zone });
  await setTitle(w.data, space, 'soon', 'Soon', 'Sooner');
  const events = await listTaskDue(w.data, space);
  assert.deepEqual(events.filter((e) => e.id === 'soon').map((e) => [e.title, e.due]), [['Sooner', '2026-12-21T08:15']]);
  await w.close();
});

test('published events reach an in-process consumer through the workspace', async () => {
  const w = await createTestWorkspace();
  const got: TaskDueEvent[] = [];
  const off = w.onIntegration((e) => {
    if (e.type === 'tasks.due') got.push(e);
  });
  const e = toDueEvent({ id: 'x', title: 'X', due: { date: '2026-12-21', time: null, zone: 'UTC' }, complete: false, deleted: false });
  w.publish(e);
  w.publish({ ...e, due: '2026-12-22' });
  off();
  let entries: ReadonlyMap<string, TaskDueEvent> = new Map();
  for (const g of got) entries = applyDueEvent(entries, g);
  assert.equal(got.length, 2);
  assert.deepEqual([...entries.values()].map((v) => v.due), ['2026-12-22']);
  await w.close();
});
