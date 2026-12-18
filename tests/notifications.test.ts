// OS notification hand-off for Tasks and Calendar reminders, with a fake
// background-capable notifier standing in for iOS. In-memory only: no
// Notifee, simulator or device. The real iPhone module is `native.ts`.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  notifications as web,
  ReminderHandoff,
  type Notifications,
  type Scheduled,
} from '@suite/notifications';
import { ReminderClock } from '../apps/tasks/shared/reminders';
import type { Task } from '../apps/tasks/shared/schema';
import { ReminderScheduler, type Reminder } from '../apps/calendar/shared/reminders';

const MIN = 60_000;
const T0 = Date.UTC(2026, 11, 18, 8);

function fakeOs() {
  const os = {
    calls: [] as { owner: string; items: Scheduled[] }[],
    delivered: new Set<string>(),
    foreground: true,
    notifier: null as unknown as Notifications,
  };
  os.notifier = {
    background: true,
    foreground: () => os.foreground,
    permission: async () => 'granted',
    requestPermission: async () => 'granted',
    schedule: async () => {},
    cancel: async () => {},
    dismiss: async () => {},
    replace: async (owner, items) => void os.calls.push({ owner, items: [...items] }),
    delivered: async (id) => os.delivered.has(id),
  };
  return os;
}
const last = (os: ReturnType<typeof fakeOs>) => os.calls.at(-1)!.items;
const flush = () => new Promise((r) => setTimeout(r, 0));

function timers(start: number) {
  let clock = start,
    next = 1;
  const pending = new Map<number, { at: number; fn: () => void }>();
  return {
    set: (fn: () => void, ms: number) => (pending.set(next, { at: clock + ms, fn }), next++),
    clear: (h: unknown) => void pending.delete(h as number),
    now: () => clock,
    advance(to: number) {
      clock = to;
      for (const [h, t] of [...pending].sort((a, b) => a[1].at - b[1].at))
        if (t.at <= to && pending.delete(h)) t.fn();
    },
  };
}

const task = (id: string, time: string | null, extra: Partial<Task> = {}): Task => ({
  id,
  doc: 'tasks.task.' + id,
  version: 1,
  list: '',
  parent: '',
  order: 'a',
  title: id,
  notes: '',
  done: false,
  completed: 0,
  due: { date: '2026-12-18', time, zone: 'UTC' },
  deleted: false,
  created: T0,
  edited: T0,
  ...extra,
});

test('web and Mac: the hand-off is a no-op and the browser notifier never claims delivery', async () => {
  assert.equal(web.background, false);
  const h = new ReminderHandoff('tasks', web);
  assert.equal(h.active, false);
  h.plan([{ id: 'tasks.a@1', at: Date.now() + MIN, title: 'A' }]);
  h.release();
  assert.equal(await h.shownByOs('tasks.a@1', 0), false);
  // Node has no Notification API.
  assert.equal(await web.permission(), 'unsupported');
  await web.replace('tasks', [{ id: 'tasks.a@1', at: Date.now() + MIN, title: 'A' }]);
  assert.equal(await web.delivered('tasks.a@1'), false);
});

test('Tasks: OS reminders follow moves and completion, quiet while open, loud after closing', async () => {
  const os = fakeOs();
  const t = timers(T0);
  const fired: string[] = [];
  const clock = new ReminderClock(
    (r) => fired.push(r.taskId),
    () => 'UTC',
    t,
    new ReminderHandoff('tasks', os.notifier),
  );
  // Stopping before anything was planned must not wipe the OS schedule.
  new ReminderClock(
    () => {},
    () => 'UTC',
    t,
    new ReminderHandoff('tasks', os.notifier),
  ).stop();
  assert.equal(os.calls.length, 0);

  clock.sync([task('call', '10:00'), task('bins', null)]);
  assert.deepEqual(
    last(os).map((n) => [n.id, n.body, n.quietInForeground]),
    [
      ['tasks.bins@' + Date.UTC(2026, 11, 18, 9), 'Due today', true],
      ['tasks.call@' + Date.UTC(2026, 11, 18, 10), 'Due now', true],
    ],
  );
  // A due date moved on another device: one notification with a new ID.
  clock.sync([task('call', '11:00'), task('bins', null)]);
  assert.deepEqual(
    last(os)
      .map((n) => n.id)
      .sort(),
    ['tasks.bins@' + Date.UTC(2026, 11, 18, 9), 'tasks.call@' + Date.UTC(2026, 11, 18, 11)],
  );
  assert.ok(os.calls.every((c) => c.owner === 'tasks'));

  // On time in the foreground: the in-app banner fires; iOS stays quiet.
  t.advance(Date.UTC(2026, 11, 18, 9));
  await flush();
  assert.deepEqual(fired, ['bins']);

  // Completed: cancelled everywhere.
  clock.sync([task('call', '11:00', { done: true })]);
  assert.deepEqual(last(os), []);
  clock.sync([task('call', '09:30')]);

  // The app was suspended and the timer runs late: iOS showed it, so nothing in-app.
  // (Jumps stay before the hourly re-plan at 10:00, which drops past reminders.)
  os.delivered.add('tasks.call@' + Date.UTC(2026, 11, 18, 9, 30));
  t.advance(Date.UTC(2026, 11, 18, 9, 33));
  await flush();
  assert.deepEqual(fired, ['bins']);

  // Closing Tasks keeps the plan with foreground banners.
  clock.sync([task('later', '23:00')]);
  const before = os.calls.length;
  clock.stop();
  assert.equal(os.calls.length, before + 1);
  assert.deepEqual(
    last(os).map((n) => [n.id, n.quietInForeground]),
    [['tasks.later@' + Date.UTC(2026, 11, 18, 23), false]],
  );
});

test('Tasks: a late in-app reminder still shows when iOS did not deliver it', async () => {
  const os = fakeOs();
  const t = timers(T0);
  const fired: string[] = [];
  const clock = new ReminderClock(
    (r) => fired.push(r.taskId),
    () => 'UTC',
    t,
    new ReminderHandoff('tasks', os.notifier),
  );
  clock.sync([task('call', '08:30')]);
  t.advance(Date.UTC(2026, 11, 18, 8, 35));
  await flush();
  assert.deepEqual(fired, ['call']);
  // In the background exactly on time, iOS shows it: the in-app banner is dropped.
  clock.sync([task('pay', '08:40')]);
  os.delivered.add('tasks.pay@' + Date.UTC(2026, 11, 18, 8, 40));
  os.foreground = false;
  t.advance(Date.UTC(2026, 11, 18, 8, 40));
  await flush();
  assert.deepEqual(fired, ['call']);
  clock.stop();
});

const reminder = (eventId: string, fireAt: number, startsAt = fireAt + 10 * MIN): Reminder => ({
  key: `${eventId}@${fireAt}`,
  eventId,
  title: 'Standup',
  fireAt,
  startsAt,
  expiresAt: startsAt,
  allDay: false,
});

test('Calendar: a moved event replaces its OS notification and a missed one is not repeated', async () => {
  const os = fakeOs();
  const t = timers(T0);
  const fired: [string, boolean][] = [];
  const s = new ReminderScheduler({
    fire: (r, late) => fired.push([r.key, late]),
    now: t.now,
    setTimer: t.set,
    clearTimer: t.clear,
    os: new ReminderHandoff('calendar', os.notifier),
  });
  const at = T0 + 60 * MIN;
  s.update([reminder('e1', at)]);
  assert.deepEqual(last(os), [
    {
      id: `calendar.e1@${at}`,
      at,
      title: 'Standup',
      body: 'Starts in 10 min',
      quietInForeground: true,
    },
  ]);
  s.update([reminder('e1', at + 30 * MIN, at + 30 * MIN)]);
  assert.deepEqual(
    last(os).map((n) => [n.id, n.body]),
    [[`calendar.e1@${at + 30 * MIN}`, 'Starting now']],
  );
  s.update([]);
  assert.deepEqual(last(os), []);

  // Opened after iOS showed a reminder while the app was closed: no late banner.
  const missed = reminder('e2', T0 - 5 * MIN);
  os.delivered.add(`calendar.${missed.key}`);
  // One iOS never had (the event arrived from another device meanwhile) still shows late.
  const unseen = reminder('e3', T0 - 3 * MIN);
  s.update([missed, unseen]);
  await flush();
  assert.deepEqual(fired, [[unseen.key, true]]);
  // Closing Calendar hands the plan back with foreground banners. The real
  // notifier skips times already past.
  s.dispose();
  assert.deepEqual(
    last(os).map((n) => n.quietInForeground),
    [false, false],
  );
});
