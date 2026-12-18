// In-memory fixture tests (createTestWorkspace). The fixture has no
// networking, conflict resolution or real persistence; see sync.test.ts for
// real SDK replicas.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createTestWorkspace } from '@suite/workspace/testing';
import { textEdit } from '@suite/workspace';
import {
  clearCompleted,
  createList,
  createTask,
  deleteList,
  deleteTask,
  editText,
  indent,
  listLists,
  listTasks,
  moveTask,
  moveToList,
  outdent,
  readTask,
  rebase,
  renameList,
  restoreTasks,
  setDone,
  setDue,
  setTitle,
  stepTarget,
} from '../shared/tasks';
import {
  DEFAULT_LIST,
  addDays,
  buildView,
  dueLabel,
  isOverdue,
  openCounts,
  parseTask,
  visibleLists,
  type Task,
} from '../shared/schema';
import { ReminderClock, planReminders } from '../shared/reminders';

async function fixture() {
  const w = await createTestWorkspace();
  const space = w.snapshot().space!;
  return { w, space, data: w.data };
}
const titles = (tasks: Task[], list = DEFAULT_LIST) => {
  const v = buildView(tasks, list);
  return {
    open: v.open.map((n) => [n.task.title, ...n.children.map((c) => '  ' + c.title)]).flat(),
    done: v.completed.map((t) => t.title),
  };
};

test('a task is its own versioned document with separate fields', async () => {
  const { w, space, data } = await fixture();
  const due = { date: '2026-12-21', time: '09:30', zone: 'Europe/London' };
  const id = await createTask(data, space, { title: 'File taxes 🧾', notes: 'Receipts', due }, 't1');
  assert.equal(id, 't1');
  assert.deepEqual(await data.listDocs(space), ['tasks.task.t1']);
  assert.deepEqual(await data.mapGet(space, 'tasks.task.t1', 'meta', 'v'), { kind: 'int', value: 1 });
  const t = (await readTask(data, space, 't1'))!;
  assert.equal(t.title, 'File taxes 🧾');
  assert.equal(t.notes, 'Receipts');
  assert.equal(t.list, DEFAULT_LIST);
  assert.equal(t.parent, '');
  assert.equal(t.done, false);
  assert.deepEqual(t.due, due);
  assert(t.order);
  // Completion is its own map; the position and due date are untouched by it.
  await setDone(data, space, 't1', true);
  const done = (await readTask(data, space, 't1'))!;
  assert.equal(done.done, true);
  assert(done.completed > 0);
  assert.equal(done.order, t.order);
  assert.deepEqual(done.due, due);
  assert.deepEqual(await data.mapGet(space, 'tasks.task.t1', 'status', 'done'), { kind: 'bool', value: true });
  await setDone(data, space, 't1', false);
  assert.equal((await readTask(data, space, 't1'))!.done, false);
  await w.close();
});

test('reading an unknown task creates no document', async () => {
  const { w, space, data } = await fixture();
  assert.equal(await readTask(data, space, 'missing'), null);
  assert.deepEqual(await data.listDocs(space), []);
  await w.close();
});

test('new tasks go to the top; moves change only position', async () => {
  const { w, space, data } = await fixture();
  for (const t of ['c', 'b', 'a']) await createTask(data, space, { title: t }, t);
  assert.deepEqual(titles(await listTasks(data, space)).open, ['a', 'b', 'c']);
  await createTask(data, space, { title: 'a2', after: 'a' }, 'a2');
  assert.deepEqual(titles(await listTasks(data, space)).open, ['a', 'a2', 'b', 'c']);
  await moveTask(data, space, 'c', 0);
  assert.deepEqual(titles(await listTasks(data, space)).open, ['c', 'a', 'a2', 'b']);
  // Step moves skip completed siblings.
  await setDone(data, space, 'a', true);
  const all = await listTasks(data, space);
  assert.equal(stepTarget(all, 'c', -1), null);
  const to = stepTarget(all, 'a2', -1)!;
  await moveTask(data, space, 'a2', to);
  assert.deepEqual(titles(await listTasks(data, space)), { open: ['a2', 'c', 'b'], done: ['a'] });
  // Many moves never run out of keys.
  for (let i = 0; i < 60; i++) await moveTask(data, space, i % 2 ? 'b' : 'c', 0);
  assert.deepEqual(titles(await listTasks(data, space)).open, ['b', 'c', 'a2']);
  const keys = (await listTasks(data, space)).map((t) => t.order);
  assert(keys.every((k) => k.length < 12), 'keys stay short');
  await w.close();
});

test('two tasks that tied offline are separated by the next insert', async () => {
  const { w, space, data } = await fixture();
  await createTask(data, space, { title: 'x' }, 'x');
  await createTask(data, space, { title: 'y' }, 'y');
  // Simulate two devices that picked the same key offline.
  const key = (await readTask(data, space, 'x'))!.order;
  await data.mapSet(space, 'tasks.task.y', 'meta', 'order', { kind: 'text', value: key });
  assert.deepEqual(titles(await listTasks(data, space)).open, ['x', 'y']);
  await createTask(data, space, { title: 'between', after: 'x' }, 'm');
  assert.deepEqual(titles(await listTasks(data, space)).open, ['x', 'between', 'y']);
  const orders = (await listTasks(data, space)).map((t) => t.order);
  assert.equal(new Set(orders).size, 3);
  await w.close();
});

test('subtasks: add, indent, outdent and complete with the parent', async () => {
  const { w, space, data } = await fixture();
  await createTask(data, space, { title: 'Trip' }, 'trip');
  await createTask(data, space, { title: 'Passport', parent: 'trip' }, 'pass');
  await createTask(data, space, { title: 'Charger', parent: 'trip' }, 'charge');
  assert.deepEqual(titles(await listTasks(data, space)).open, ['Trip', '  Passport', '  Charger']);
  // A subtask of a subtask attaches to the top-level parent.
  await createTask(data, space, { title: 'Photo', parent: 'pass' }, 'photo');
  assert.equal((await readTask(data, space, 'photo'))!.parent, 'trip');
  await outdent(data, space, 'charge');
  assert.deepEqual(titles(await listTasks(data, space)).open, ['Trip', '  Passport', '  Photo', 'Charger']);
  assert.equal(await indent(data, space, 'trip'), false);
  assert.equal(await indent(data, space, 'charge'), true);
  assert.deepEqual(titles(await listTasks(data, space)).open, ['Trip', '  Passport', '  Photo', '  Charger']);
  // Completing the parent completes its open subtasks, each in its own document.
  await setDone(data, space, 'pass', true);
  await setDone(data, space, 'trip', true);
  const all = await listTasks(data, space);
  assert(all.every((t) => t.done));
  assert.deepEqual(titles(all).open, []);
  // Reopening one subtask while the parent stays done shows it at the top level.
  await setDone(data, space, 'photo', false);
  assert.deepEqual(titles(await listTasks(data, space)).open, ['Photo']);
  await w.close();
});

test('delete is a field that can be undone; clear completed deletes only done tasks', async () => {
  const { w, space, data } = await fixture();
  await createTask(data, space, { title: 'Parent' }, 'p');
  await createTask(data, space, { title: 'Child', parent: 'p' }, 'c');
  await createTask(data, space, { title: 'Other' }, 'o');
  const ids = await deleteTask(data, space, 'p');
  assert.deepEqual(ids.sort(), ['c', 'p']);
  assert.deepEqual(titles(await listTasks(data, space)).open, ['Other']);
  assert.equal((await data.listDocs(space)).length, 3, 'nothing is removed');
  await restoreTasks(data, space, ids);
  assert.deepEqual(titles(await listTasks(data, space)).open, ['Other', 'Parent', '  Child']);
  await setDone(data, space, 'o', true);
  assert.deepEqual(await clearCompleted(data, space, DEFAULT_LIST), ['o']);
  assert.deepEqual(titles(await listTasks(data, space)), { open: ['Parent', '  Child'], done: [] });
  await w.close();
});

test('lists: create, rename the built-in list, move tasks and delete a list', async () => {
  const { w, space, data } = await fixture();
  assert.deepEqual(visibleLists([], []).map((l) => l.title), ['My Tasks']);
  const work = await createList(data, space, '  Work  ');
  await renameList(data, space, DEFAULT_LIST, 'Home');
  let lists = await listLists(data, space);
  assert.deepEqual(visibleLists(lists, []).map((l) => l.title), ['Home', 'Work']);
  await createTask(data, space, { title: 'Report' }, 'r');
  await createTask(data, space, { title: 'Slides', parent: 'r' }, 's');
  await moveToList(data, space, 'r', work);
  let all = await listTasks(data, space);
  assert.deepEqual(titles(all, work).open, ['Report', '  Slides']);
  assert.deepEqual(titles(all).open, []);
  assert.equal(openCounts(all, lists).get(work), 2);
  const deleted = await deleteList(data, space, work);
  assert.deepEqual(deleted.sort(), ['r', 's']);
  lists = await listLists(data, space);
  all = await listTasks(data, space);
  assert.deepEqual(visibleLists(lists, all).map((l) => l.title), ['Home']);
  await assert.rejects(deleteList(data, space, DEFAULT_LIST));
  // A task another device added to the deleted list shows in the built-in list.
  await createTask(data, space, { title: 'Late', list: work }, 'late');
  all = await listTasks(data, space);
  assert.deepEqual(buildView(all, DEFAULT_LIST, lists).open.map((n) => n.task.title), ['Late']);
  // A list named by a task before its document arrives still shows.
  await createTask(data, space, { title: 'Early', list: 'unseen' }, 'early');
  all = await listTasks(data, space);
  assert.deepEqual(
    visibleLists(lists, all).map((l) => [l.id, l.title, l.present]),
    [
      [DEFAULT_LIST, 'Home', true],
      ['unseen', 'Untitled list', false],
    ],
  );
  await w.close();
});

test('title and notes edits are character offsets and rebase over a concurrent change', async () => {
  const { w, space, data } = await fixture();
  await createTask(data, space, { title: 'Buy milk' }, 't');
  assert.equal(await setTitle(data, space, 't', 'Buy milk', 'Buy oat milk 🥛'), 'Buy oat milk 🥛');
  // Another device appends while this field still shows the old title.
  await data.textInsert(space, 'tasks.task.t', 'title', 14, ' x2');
  assert.equal(
    await editText(data, space, 't', 'title', 'Buy oat milk 🥛', 'Please buy oat milk 🥛'),
    'Please buy oat milk 🥛 x2',
  );
  assert.equal(await editText(data, space, 't', 'notes', '', 'From the corner shop'), 'From the corner shop');
  assert.deepEqual(rebase(textEdit('ab', 'aXb'), textEdit('ab', 'aYb')), { start: 1, remove: 0 });
  await w.close();
});

test('defensive parsing keeps a partial or malformed task readable', () => {
  const t = parseTask('tasks.task.z', {
    meta: { list: 'bad id!', parent: 'z', order: 'A0', due: '{"date":"2026-02-30"}' },
    title: 7,
    status: { done: 'yes' },
  })!;
  assert.equal(t.list, DEFAULT_LIST);
  assert.equal(t.parent, '');
  assert.equal(t.order, '');
  assert.equal(t.due, null);
  assert.equal(t.title, '');
  assert.equal(t.done, false);
  assert.equal(parseTask('keep.note.x', {}), null);
});

test('due labels and overdue state', () => {
  const now = new Date(2026, 11, 18, 12, 0);
  const today = '2026-12-18';
  const z = 'Europe/London';
  assert.equal(dueLabel({ date: today, time: null, zone: z }, now, z), 'Today');
  assert.equal(dueLabel({ date: addDays(today, 1), time: '09:00', zone: z }, now, z), 'Tomorrow 09:00');
  assert.equal(dueLabel({ date: '2026-12-21', time: null, zone: z }, now, z), 'Mon 21 Dec');
  assert.equal(dueLabel({ date: '2027-01-04', time: null, zone: z }, now, z), 'Mon 4 Jan 2027');
  assert.equal(
    dueLabel({ date: '2026-12-21', time: '08:00', zone: 'America/New_York' }, now, z),
    'Mon 21 Dec 08:00 New York',
  );
  const t = Date.UTC(2026, 11, 18, 12);
  assert.equal(isOverdue({ done: false, due: { date: '2026-12-17', time: null, zone: 'UTC' } }, t), true);
  assert.equal(isOverdue({ done: false, due: { date: '2026-12-18', time: null, zone: 'UTC' } }, t), false);
  assert.equal(isOverdue({ done: false, due: { date: '2026-12-18', time: '11:00', zone: 'UTC' } }, t), true);
  assert.equal(isOverdue({ done: true, due: { date: '2026-12-17', time: null, zone: 'UTC' } }, t), false);
});

test('reminders are planned per device and rescheduled when the due date moves', async () => {
  const { w, space, data } = await fixture();
  const now = Date.UTC(2026, 11, 18, 8);
  await createTask(data, space, { title: 'Call', due: { date: '2026-12-18', time: '10:00', zone: 'UTC' } }, 'call');
  await createTask(data, space, { title: 'Bins', due: { date: '2026-12-19', time: null, zone: 'UTC' } }, 'bins');
  await createTask(data, space, { title: 'Past', due: { date: '2026-12-17', time: null, zone: 'UTC' } }, 'past');
  let all = await listTasks(data, space);
  assert.deepEqual(
    planReminders(all, now, 'UTC').map((r) => [r.taskId, new Date(r.at).toISOString()]),
    [
      ['call', '2026-12-18T10:00:00.000Z'],
      ['bins', '2026-12-19T09:00:00.000Z'],
    ],
  );
  // All-day reminders use this device's zone.
  assert.equal(
    new Date(planReminders(all, now, 'Asia/Tokyo').find((r) => r.taskId === 'bins')!.at).toISOString(),
    '2026-12-19T00:00:00.000Z',
  );

  // A fake clock: timers fire when time is advanced past them.
  let clock = now;
  const timers = new Map<number, { at: number; fn: () => void }>();
  let next = 1;
  const fake = {
    set: (fn: () => void, ms: number) => (timers.set(next, { at: clock + ms, fn }), next++),
    clear: (h: unknown) => void timers.delete(h as number),
    now: () => clock,
  };
  const advance = (to: number) => {
    clock = to;
    for (const [h, t] of [...timers].sort((a, b) => a[1].at - b[1].at))
      if (t.at <= to && timers.delete(h)) t.fn();
  };
  const fired: string[] = [];
  const rc = new ReminderClock((r) => fired.push(r.taskId), () => 'UTC', fake);
  rc.sync(all);
  assert.deepEqual(rc.scheduled().map((r) => r.taskId), ['call', 'bins']);
  // Moving the due date replaces the one reminder.
  await setDue(data, space, 'call', { date: '2026-12-18', time: '11:00', zone: 'UTC' });
  all = await listTasks(data, space);
  rc.sync(all);
  assert.deepEqual(
    rc.scheduled().map((r) => [r.taskId, new Date(r.at).toISOString()]),
    [
      ['call', '2026-12-18T11:00:00.000Z'],
      ['bins', '2026-12-19T09:00:00.000Z'],
    ],
  );
  advance(Date.UTC(2026, 11, 18, 10, 30));
  assert.deepEqual(fired, []);
  advance(Date.UTC(2026, 11, 18, 11));
  assert.deepEqual(fired, ['call']);
  // Completing a task cancels its reminder.
  await setDone(data, space, 'bins', true);
  rc.sync(await listTasks(data, space));
  assert.deepEqual(rc.scheduled(), []);
  advance(Date.UTC(2026, 11, 20));
  assert.deepEqual(fired, ['call']);
  rc.stop();
  await w.close();
});
