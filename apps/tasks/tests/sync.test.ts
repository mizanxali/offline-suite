// Real SDK replica tests (createReplicas from @suite/workspace/replicas). Each
// replica runs the Offline Protocol engine's WebAssembly build in Node behind
// a real Workspace, linked into one personal space over in-memory links. This
// covers the SDK's merge, replication and durable restart, but not Bonjour,
// WebRTC, the Python or React Native bindings, or physical devices.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createReplicas } from '@suite/workspace/replicas';
import type { Workspace } from '@suite/workspace';
import {
  createList,
  createTask,
  deleteTask,
  editText,
  listLists,
  listTasks,
  moveTask,
  readTask,
  renameList,
  setDone,
  setDue,
  setTitle,
} from '../shared/tasks';
import { DEFAULT_LIST, buildView, visibleLists } from '../shared/schema';
import {
  TASK_PREFIX,
  applyDueEvent,
  listTaskDue,
  readTaskDue,
  taskIdOf,
  type TaskDueEvent,
} from '../shared/calendar';
import { ReminderClock } from '../shared/reminders';

const opts = { prefix: 'tasks.' };
const view = async (w: Workspace, space: string, list = DEFAULT_LIST) => {
  const [tasks, lists] = await Promise.all([listTasks(w.data, space), listLists(w.data, space)]);
  const v = buildView(tasks, list, lists);
  return [
    ...v.open.flatMap((n) => [
      '[ ] ' + n.task.title,
      ...n.children.map((c) => '  [ ] ' + c.title),
    ]),
    ...v.completed.map((t) => '[x] ' + t.title),
  ];
};

test('first demo: a task created on the Mac is completed on iPhone and stays complete after both restart', async () => {
  const net = await createReplicas({ names: ['mac', 'phone'], durable: true });
  try {
    const [mac, phone] = net.workspaces;
    const space = net.space!;
    const id = await createTask(mac.data, space, {
      title: 'Book flights',
      due: { date: '2026-12-21', time: null, zone: 'Europe/London' },
    });
    await createTask(mac.data, space, { title: 'Pack' });
    await net.converge(opts);
    assert.deepEqual(await view(phone, space), ['[ ] Pack', '[ ] Book flights']);

    await setDone(phone.data, space, id, true);
    await net.converge(opts);
    assert.deepEqual(await view(mac, space), ['[ ] Pack', '[x] Book flights']);

    const mac2 = await net.restart(0);
    const phone2 = await net.restart(1);
    assert.equal(mac2.snapshot().space, space);
    assert.equal(phone2.snapshot().space, space);
    for (const w of [mac2, phone2]) {
      assert.deepEqual(await view(w, space), ['[ ] Pack', '[x] Book flights']);
      assert.equal((await readTask(w.data, space, id))!.done, true);
    }
    // Still linked after the restart: a later change still crosses.
    await setDone(mac2.data, space, id, false);
    await net.converge(opts);
    assert.equal((await readTask(phone2.data, space, id))!.done, false);
  } finally {
    await net.close();
  }
});

test('completing offline on iPhone while the Mac edits the same task keeps every change', async () => {
  const net = await createReplicas({ names: ['mac', 'phone'] });
  try {
    const [mac, phone] = net.workspaces;
    const space = net.space!;
    const id = await createTask(mac.data, space, { title: 'Call the plumber' });
    await createTask(mac.data, space, { title: 'Water plants' });
    await net.converge(opts);

    net.offline(phone);
    await setDone(phone.data, space, id, true);
    await setTitle(mac.data, space, id, 'Call the plumber', 'Call the plumber today');
    await editText(mac.data, space, id, 'notes', '', 'Kitchen tap 🔧');
    await mac.data.flush(space, `tasks.task.${id}`);
    await setDue(mac.data, space, id, { date: '2026-12-22', time: '10:00', zone: 'Europe/London' });
    await moveTask(mac.data, space, id, 0);
    await setTitle(phone.data, space, id, 'Call the plumber', 'Please call the plumber');
    await net.settle();
    assert.equal((await readTask(mac.data, space, id))!.done, false);

    net.online(phone);
    await net.converge(opts);
    for (const w of [mac, phone]) {
      const t = (await readTask(w.data, space, id))!;
      assert.equal(t.done, true);
      assert.equal(t.title, 'Please call the plumber today');
      assert.equal(t.notes, 'Kitchen tap 🔧');
      assert.deepEqual(t.due, { date: '2026-12-22', time: '10:00', zone: 'Europe/London' });
    }
  } finally {
    await net.close();
  }
});

test('moving the due date on iPhone gives the Mac one updated calendar entry', async () => {
  const net = await createReplicas({ names: ['mac', 'phone'] });
  try {
    const [mac, phone] = net.workspaces;
    const space = net.space!;
    const zone = 'America/New_York';
    const id = await createTask(mac.data, space, {
      title: 'Dentist',
      due: { date: '2026-12-21', time: '15:00', zone },
    });
    await net.converge(opts);

    // A Calendar-style consumer on the Mac: rebuilt from documents on open,
    // then kept current from data_changed, keyed by task ID.
    let entries: ReadonlyMap<string, TaskDueEvent> = new Map(
      (await listTaskDue(mac.data, space)).map((e) => [e.id, e]),
    );
    const updates: Promise<void>[] = [];
    const off = mac.onEvent((e) => {
      if (e.type !== 'data_changed' || e.space_id !== space || typeof e.doc_id !== 'string') return;
      if (!e.doc_id.startsWith(TASK_PREFIX)) return;
      const taskId = taskIdOf(e.doc_id)!;
      updates.push(
        readTaskDue(mac.data, space, taskId).then((ev) => {
          if (ev) entries = applyDueEvent(entries, ev);
        }),
      );
    });
    assert.deepEqual([...entries.values()].map((e) => e.due), ['2026-12-21T15:00']);

    net.offline(phone);
    await setDue(phone.data, space, id, { date: '2026-12-23', time: '11:30', zone });
    net.online(phone);
    await net.converge(opts);
    await net.waitFor(async () => {
      await Promise.all(updates);
      return entries.get(id)?.due === '2026-12-23T11:30';
    }, 'calendar entry moved');
    off();

    assert.equal(entries.size, 1);
    assert.deepEqual(entries.get(id), {
      v: 1,
      type: 'tasks.due',
      id,
      title: 'Dentist',
      due: '2026-12-23T11:30',
      zone,
      complete: false,
    });
    const rebuilt = await listTaskDue(mac.data, space);
    assert.deepEqual(rebuilt, [...entries.values()]);
  } finally {
    await net.close();
  }
});

test('two devices moving the same due date offline settle on one entry everywhere', async () => {
  const net = await createReplicas({ names: ['mac', 'phone'] });
  try {
    const [mac, phone] = net.workspaces;
    const space = net.space!;
    const id = await createTask(mac.data, space, {
      title: 'Report',
      due: { date: '2026-12-21', time: null, zone: 'UTC' },
    });
    await net.converge(opts);
    net.offline(phone);
    await setDue(mac.data, space, id, { date: '2026-12-22', time: '09:00', zone: 'Europe/Berlin' });
    await setDue(phone.data, space, id, { date: '2026-12-24', time: null, zone: 'Asia/Tokyo' });
    net.online(phone);
    await net.converge(opts);
    const m = await listTaskDue(mac.data, space);
    const p = await listTaskDue(phone.data, space);
    assert.equal(m.length, 1);
    assert.deepEqual(m, p);
    // Date, time and zone are one value, so the winner is never a mix of both.
    assert(
      (m[0].due === '2026-12-22T09:00' && m[0].zone === 'Europe/Berlin') ||
        (m[0].due === '2026-12-24' && m[0].zone === 'Asia/Tokyo'),
      JSON.stringify(m[0]),
    );
  } finally {
    await net.close();
  }
});

test('tasks added offline on both devices are all kept, in one order', async () => {
  const net = await createReplicas({ names: ['mac', 'phone'] });
  try {
    const [mac, phone] = net.workspaces;
    const space = net.space!;
    await createTask(mac.data, space, { title: 'first' });
    await net.converge(opts);
    net.offline(phone);
    await createTask(mac.data, space, { title: 'from mac' });
    await createTask(phone.data, space, { title: 'from phone' });
    net.online(phone);
    await net.converge(opts);
    const m = await view(mac, space);
    assert.equal(m.length, 3);
    assert.deepEqual(new Set(m), new Set(['[ ] first', '[ ] from mac', '[ ] from phone']));
    assert.deepEqual(await view(phone, space), m);
    assert.equal(m[2], '[ ] first');
  } finally {
    await net.close();
  }
});

test('a subtask added offline to a parent deleted on the other device is not lost', async () => {
  const net = await createReplicas({ names: ['mac', 'phone'] });
  try {
    const [mac, phone] = net.workspaces;
    const space = net.space!;
    const parent = await createTask(mac.data, space, { title: 'Party' });
    await createTask(mac.data, space, { title: 'Cake', parent });
    await net.converge(opts);
    net.offline(phone);
    await deleteTask(mac.data, space, parent);
    await createTask(phone.data, space, { title: 'Balloons', parent });
    net.online(phone);
    await net.converge(opts);
    for (const w of [mac, phone]) assert.deepEqual(await view(w, space), ['[ ] Balloons']);
  } finally {
    await net.close();
  }
});

test('lists and a renamed built-in list sync, and concurrent renames settle on one title', async () => {
  const net = await createReplicas({ names: ['mac', 'phone'] });
  try {
    const [mac, phone] = net.workspaces;
    const space = net.space!;
    const work = await createList(mac.data, space, 'Work');
    await createTask(mac.data, space, { title: 'Expenses', list: work });
    await net.converge(opts);
    assert.deepEqual(await view(phone, space, work), ['[ ] Expenses']);
    net.offline(phone);
    await renameList(mac.data, space, DEFAULT_LIST, 'Home');
    await renameList(phone.data, space, DEFAULT_LIST, 'Personal');
    net.online(phone);
    await net.converge(opts);
    const titles = async (w: Workspace) =>
      visibleLists(await listLists(w.data, space), await listTasks(w.data, space)).map((l) => l.title);
    const m = await titles(mac);
    assert.deepEqual(m, await titles(phone));
    assert(m[0] === 'Home' || m[0] === 'Personal', m[0]);
    assert.equal(m[1], 'Work');
  } finally {
    await net.close();
  }
});

test('each device reschedules its own reminder when a moved due date arrives', async () => {
  const net = await createReplicas({ names: ['mac', 'phone'] });
  try {
    const [mac, phone] = net.workspaces;
    const space = net.space!;
    const soon = Date.now() + 3 * 24 * 3600 * 1000;
    const day = new Date(soon).toISOString().slice(0, 10);
    const id = await createTask(mac.data, space, { title: 'Renew passport', due: { date: day, time: '10:00', zone: 'UTC' } });
    await net.converge(opts);
    const fired: string[] = [];
    const clock = new ReminderClock((r) => fired.push(r.taskId), () => 'UTC');
    try {
      clock.sync(await listTasks(phone.data, space));
      assert.deepEqual(clock.scheduled().map((r) => new Date(r.at).toISOString()), [`${day}T10:00:00.000Z`]);
      await setDue(mac.data, space, id, { date: day, time: '16:45', zone: 'UTC' });
      await net.converge(opts);
      clock.sync(await listTasks(phone.data, space));
      assert.deepEqual(clock.scheduled().map((r) => new Date(r.at).toISOString()), [`${day}T16:45:00.000Z`]);
      await setDone(mac.data, space, id, true);
      await net.converge(opts);
      clock.sync(await listTasks(phone.data, space));
      assert.deepEqual(clock.scheduled(), []);
      // Nothing about reminders is written to the workspace.
      assert.deepEqual((await phone.data.listDocs(space)).sort(), [`tasks.task.${id}`]);
    } finally {
      clock.stop();
    }
    assert.deepEqual(fired, []);
  } finally {
    await net.close();
  }
});

test('reading a task this device does not hold creates no empty copy', async () => {
  const net = await createReplicas({ count: 1 });
  try {
    const [w] = net.workspaces;
    const space = net.space!;
    assert.equal(await readTask(w.data, space, 'missing'), null);
    assert.equal(await readTaskDue(w.data, space, 'missing'), null);
    assert.deepEqual(await listTaskDue(w.data, space), []);
    assert.deepEqual(await w.data.listDocs(space), []);
  } finally {
    await net.close();
  }
});
