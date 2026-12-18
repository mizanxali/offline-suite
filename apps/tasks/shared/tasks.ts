import { hasDoc, listDocsByPrefix, orderBetween, textEdit, type Documents } from '@suite/workspace';
import { encodeDue, type Due } from './calendar';
import {
  C,
  DEFAULT_LIST,
  LIST_PREFIX,
  MAX_LIST_TITLE,
  MAX_TITLE,
  SCHEMA,
  TASK_PREFIX,
  byOrder,
  listDoc,
  newId,
  parseList,
  parseTask,
  siblings,
  taskDoc,
  type List,
  type Task,
} from './schema';

// Portable task operations over the shared document API. Discrete actions
// (create, complete, reschedule, move, delete) flush before returning. Typing
// goes through `editText`, which leaves flushing to a throttle in the caller.

const now = () => Date.now();
const int = (value: number) => ({ kind: 'int', value: Math.round(value) }) as const;
const bool = (value: boolean) => ({ kind: 'bool', value }) as const;
const text = (value: string) => ({ kind: 'text', value }) as const;

const stamp = (data: Documents, space: string, doc: string) =>
  data.mapSet(space, doc, C.meta, 'edited', int(now()));

// ---- Reading -------------------------------------------------------------

// Reading a name this device does not hold would create an empty local copy,
// so check first. A name another device removed refuses reads.
export async function readTask(data: Documents, space: string, taskId: string) {
  const doc = taskDoc(taskId);
  try {
    if (!(await hasDoc(data, space, doc))) return null;
    return parseTask(doc, await data.docJson(space, doc));
  } catch {
    return null;
  }
}
export async function readTaskDoc(data: Documents, space: string, doc: string) {
  try {
    if (!(await hasDoc(data, space, doc))) return null;
    return parseTask(doc, await data.docJson(space, doc));
  } catch {
    return null;
  }
}
export async function readListDoc(data: Documents, space: string, doc: string) {
  try {
    if (!(await hasDoc(data, space, doc))) return null;
    return parseList(doc, await data.docJson(space, doc));
  } catch {
    return null;
  }
}
/** Every task this device holds, deleted ones included. */
export async function listTasks(data: Documents, space: string) {
  const docs = await listDocsByPrefix(data, space, TASK_PREFIX);
  const all = await Promise.all(docs.map((doc) => readTaskDoc(data, space, doc)));
  return all.filter((t): t is Task => t !== null);
}
/** Every list document this device holds, deleted ones included. */
export async function listLists(data: Documents, space: string) {
  const docs = await listDocsByPrefix(data, space, LIST_PREFIX);
  const all = await Promise.all(docs.map((doc) => readListDoc(data, space, doc)));
  return all.filter((l): l is List => l !== null);
}

// ---- Lists ---------------------------------------------------------------

export const cleanListTitle = (t: string) => t.trim().replace(/\s+/g, ' ').slice(0, MAX_LIST_TITLE);

export async function createList(data: Documents, space: string, title: string, id = newId()) {
  const doc = listDoc(id);
  await data.createDoc(space, doc);
  await data.mapSet(space, doc, C.meta, 'v', int(SCHEMA));
  await data.mapSet(space, doc, C.meta, 'created', int(now()));
  await data.mapSet(space, doc, C.meta, 'title', text(cleanListTitle(title) || 'Untitled list'));
  await data.flush(space, doc);
  return id;
}

/** Renames a list. The built-in list gets a document the first time it is renamed. */
export async function renameList(data: Documents, space: string, listId: string, title: string) {
  const t = cleanListTitle(title);
  if (!t) return;
  const doc = listDoc(listId);
  if (!(await hasDoc(data, space, doc))) {
    await data.createDoc(space, doc);
    await data.mapSet(space, doc, C.meta, 'v', int(SCHEMA));
    await data.mapSet(space, doc, C.meta, 'created', int(listId === DEFAULT_LIST ? 0 : now()));
  }
  await data.mapSet(space, doc, C.meta, 'title', text(t));
  await data.flush(space, doc);
}

/**
 * Deletes a list and its tasks on every device. Both are fields rather than
 * removals, so a task another device adds to the list meanwhile shows up in
 * the built-in list instead of vanishing. Returns the task IDs it deleted.
 */
export async function deleteList(data: Documents, space: string, listId: string) {
  if (listId === DEFAULT_LIST) throw Error('The built-in list cannot be deleted');
  const doc = listDoc(listId);
  if (!(await hasDoc(data, space, doc))) await data.createDoc(space, doc);
  await data.mapSet(space, doc, C.meta, 'deleted', bool(true));
  await data.flush(space, doc);
  const ids = (await listTasks(data, space))
    .filter((t) => t.list === listId && !t.deleted)
    .map((t) => t.id);
  for (const id of ids) await writeDeleted(data, space, id, true);
  return ids;
}

/** Undoes `deleteList`: brings back the list and the task IDs it returned. */
export async function restoreList(data: Documents, space: string, listId: string, ids: string[]) {
  const doc = listDoc(listId);
  if (await hasDoc(data, space, doc)) {
    await data.mapSet(space, doc, C.meta, 'deleted', bool(false));
    await data.flush(space, doc);
  }
  await restoreTasks(data, space, ids);
}

// ---- Tasks ---------------------------------------------------------------

export type Draft = {
  title: string;
  notes?: string;
  list?: string;
  parent?: string;
  due?: Due | null;
  /** Put the task after this sibling. Default: first in the list, or last among subtasks. */
  after?: string;
};

export async function createTask(data: Documents, space: string, draft: Draft, id = newId()) {
  const all = await listTasks(data, space);
  const parentTask = draft.parent ? all.find((t) => t.id === draft.parent && !t.deleted) : undefined;
  // Subtasks belong to the parent's list and are one level deep.
  const list = parentTask?.list ?? draft.list ?? DEFAULT_LIST;
  const parent = parentTask ? parentTask.parent || parentTask.id : '';
  const sibs = siblings(all, list, parent);
  let index: number;
  if (draft.after) {
    const at = sibs.findIndex((t) => t.id === draft.after);
    index = at < 0 ? sibs.length : at + 1;
  } else index = parent ? sibs.length : 0;

  const doc = taskDoc(id);
  const t = now();
  await data.createDoc(space, doc);
  await data.mapSet(space, doc, C.meta, 'v', int(SCHEMA));
  await data.mapSet(space, doc, C.meta, 'list', text(list));
  await data.mapSet(space, doc, C.meta, 'parent', text(parent));
  await data.mapSet(space, doc, C.meta, 'created', int(t));
  await data.mapSet(space, doc, C.meta, 'edited', int(t));
  if (draft.due) await data.mapSet(space, doc, C.meta, 'due', text(encodeDue(draft.due)));
  const title = draft.title.trim().slice(0, MAX_TITLE);
  if (title) await data.textInsert(space, doc, C.title, 0, title);
  if (draft.notes?.trim()) await data.textInsert(space, doc, C.notes, 0, draft.notes);
  await place(data, space, sibs, id, index);
  await data.flush(space, doc);
  return id;
}

// Gives `id` a sort key at `index` of `sibs`, the sorted siblings without it.
// Only `id`'s key is written, except to repair siblings with no key or to
// separate a tie two devices made offline. Every document it writes is flushed.
async function place(data: Documents, space: string, sibs: Task[], id: string, index: number) {
  const touched = new Set<string>([id]);
  const set = async (taskId: string, key: string) => {
    touched.add(taskId);
    await data.mapSet(space, taskDoc(taskId), C.meta, 'order', text(key));
  };
  const list = sibs.filter((t) => t.id !== id).map((t) => ({ ...t }));
  let last: string | null = null;
  for (const t of list) {
    if (!t.order) {
      t.order = orderBetween(last, null);
      await set(t.id, t.order);
    }
    last = t.order;
  }
  const at = Math.max(0, Math.min(index, list.length));
  const a = list[at - 1]?.order ?? null;
  const b = list[at]?.order ?? null;
  if (a === null || b === null || a < b) await set(id, orderBetween(a, b));
  else {
    // A tie: re-key the tied siblings after the insertion point past this one.
    let j = at;
    while (j < list.length && list[j].order <= a) j++;
    const next = list[j]?.order ?? null;
    const mine = orderBetween(a, next);
    let key = mine;
    for (let k = at; k < j; k++) {
      key = orderBetween(key, next);
      await set(list[k].id, key);
    }
    await set(id, mine);
  }
  for (const taskId of touched) if (taskId !== id) await data.flush(space, taskDoc(taskId));
}

/**
 * Applies the user's edit of a task's title or notes from `before` to
 * `after`. When another device changed the text since `before` was read, the
 * local edit is moved past the remote change instead of overwriting it.
 * Returns the merged value. Does not flush.
 */
export async function editText(
  data: Documents,
  space: string,
  taskId: string,
  field: typeof C.title | typeof C.notes,
  before: string,
  after: string,
) {
  const doc = taskDoc(taskId);
  if (before === after) return data.textValue(space, doc, field);
  const current = await data.textValue(space, doc, field);
  const local = textEdit(before, after);
  const { start, remove } = current === before ? local : rebase(local, textEdit(before, current));
  const length = Array.from(current).length;
  const at = Math.min(start, length);
  const n = Math.min(remove, length - at);
  if (n > 0) await data.textDelete(space, doc, field, at, n);
  if (local.insert) await data.textInsert(space, doc, field, at, local.insert);
  await stamp(data, space, doc);
  return data.textValue(space, doc, field);
}

type Edit = { start: number; remove: number; insert: string };
// Maps a local edit's range through a concurrent remote edit. Both ranges are
// in the coordinates of the common base text.
export function rebase(local: Edit, remote: Edit) {
  const added = Array.from(remote.insert).length;
  const rEnd = remote.start + remote.remove;
  const map = (p: number) =>
    p <= remote.start ? p : p >= rEnd ? p + added - remote.remove : remote.start + added;
  const start = map(local.start);
  const end = map(local.start + local.remove);
  return { start, remove: Math.max(0, end - start) };
}

/** Replaces a whole title, merging with a concurrent edit as `editText` does. Flushes. */
export async function setTitle(data: Documents, space: string, taskId: string, before: string, after: string) {
  const merged = await editText(data, space, taskId, C.title, before, after.slice(0, MAX_TITLE));
  await data.flush(space, taskDoc(taskId));
  return merged;
}

async function writeDone(data: Documents, space: string, taskId: string, done: boolean) {
  const doc = taskDoc(taskId);
  await data.mapSet(space, doc, C.status, 'done', bool(done));
  if (done) await data.mapSet(space, doc, C.status, 'completed', int(now()));
  await stamp(data, space, doc);
  await data.flush(space, doc);
}

/**
 * Completes or reopens a task. Completing a parent also completes its open
 * subtasks, each in its own document. Position and due date are untouched.
 */
export async function setDone(data: Documents, space: string, taskId: string, done: boolean) {
  await writeDone(data, space, taskId, done);
  if (!done) return;
  for (const t of await listTasks(data, space))
    if (t.parent === taskId && !t.done && !t.deleted) await writeDone(data, space, t.id, true);
}

/** Sets or clears the due date. Date, time and zone are one value, replaced together. */
export async function setDue(data: Documents, space: string, taskId: string, due: Due | null) {
  const doc = taskDoc(taskId);
  if (due) await data.mapSet(space, doc, C.meta, 'due', text(encodeDue(due)));
  else await data.mapDelete(space, doc, C.meta, 'due');
  await stamp(data, space, doc);
  await data.flush(space, doc);
}

async function writeDeleted(data: Documents, space: string, taskId: string, deleted: boolean) {
  const doc = taskDoc(taskId);
  await data.mapSet(space, doc, C.meta, 'deleted', bool(deleted));
  await stamp(data, space, doc);
  await data.flush(space, doc);
}

/**
 * Deletes a task and its subtasks on every device. Deletion is a field so a
 * concurrent edit cannot silently revive the task and it can be undone.
 * Returns the IDs it deleted, for `restoreTasks`.
 */
export async function deleteTask(data: Documents, space: string, taskId: string) {
  const ids = [taskId];
  for (const t of await listTasks(data, space))
    if (t.parent === taskId && !t.deleted) ids.push(t.id);
  for (const id of ids) await writeDeleted(data, space, id, true);
  return ids;
}
export async function restoreTasks(data: Documents, space: string, ids: string[]) {
  for (const id of ids) await writeDeleted(data, space, id, false);
}

/** Deletes every completed task in a list. Returns the IDs it deleted. */
export async function clearCompleted(data: Documents, space: string, listId: string) {
  const ids = (await listTasks(data, space))
    .filter((t) => t.list === listId && t.done && !t.deleted)
    .map((t) => t.id);
  for (const id of ids) await writeDeleted(data, space, id, true);
  return ids;
}

/**
 * Moves a task to `index` among its siblings. Only its position key changes,
 * so a concurrent completion or edit of the same task still applies.
 */
export async function moveTask(data: Documents, space: string, taskId: string, index: number) {
  const all = await listTasks(data, space);
  const task = all.find((t) => t.id === taskId);
  if (!task || task.deleted) return;
  const sibs = siblings(all, task.list, task.parent).filter((t) => t.id !== taskId);
  await place(data, space, sibs, taskId, index);
  await stamp(data, space, task.doc);
  await data.flush(space, task.doc);
}

/**
 * The index for moving a task one step up or down past its nearest visible
 * neighbour (open tasks skip completed ones), or null at either end.
 */
export function stepTarget(all: Task[], taskId: string, delta: -1 | 1) {
  const task = all.find((t) => t.id === taskId);
  if (!task) return null;
  const sibs = siblings(all, task.list, task.parent);
  const group = sibs.filter((t) => t.done === task.done);
  const neighbour = group[group.findIndex((t) => t.id === taskId) + delta];
  if (!neighbour) return null;
  const rest = sibs.filter((t) => t.id !== taskId);
  const at = rest.findIndex((t) => t.id === neighbour.id);
  return delta < 0 ? at : at + 1;
}

/** Moves a task, with its subtasks, to the top of another list. */
export async function moveToList(data: Documents, space: string, taskId: string, listId: string) {
  const all = await listTasks(data, space);
  const task = all.find((t) => t.id === taskId);
  if (!task || task.deleted || task.list === listId) return;
  const doc = task.doc;
  await data.mapSet(space, doc, C.meta, 'list', text(listId));
  await data.mapSet(space, doc, C.meta, 'parent', text(''));
  await place(data, space, siblings(all, listId, ''), taskId, 0);
  await stamp(data, space, doc);
  await data.flush(space, doc);
  for (const t of all)
    if (t.parent === taskId && !t.deleted) {
      await data.mapSet(space, t.doc, C.meta, 'list', text(listId));
      await stamp(data, space, t.doc);
      await data.flush(space, t.doc);
    }
}

/** The open top-level task `task` would be indented under, or null when it cannot be. */
export function indentTarget(all: Task[], task: Task) {
  if (task.deleted || task.parent) return null;
  if (all.some((t) => t.parent === task.id && !t.deleted)) return null;
  const open = siblings(all, task.list, '').filter((t) => !t.done || t.id === task.id);
  return open[open.findIndex((t) => t.id === task.id) - 1] ?? null;
}
export const canIndent = (all: Task[], task: Task) => indentTarget(all, task) !== null;

/**
 * Makes a top-level task a subtask of the open task above it. Only a task
 * without subtasks can be indented, because subtasks are one level deep.
 * Returns false when there is nothing to indent under.
 */
export async function indent(data: Documents, space: string, taskId: string) {
  const all = await listTasks(data, space);
  const task = all.find((t) => t.id === taskId);
  const above = task && indentTarget(all, task);
  if (!task || !above) return false;
  await data.mapSet(space, task.doc, C.meta, 'parent', text(above.id));
  const kids = siblings(all, task.list, above.id);
  await place(data, space, kids, taskId, kids.length);
  await stamp(data, space, task.doc);
  await data.flush(space, task.doc);
  return true;
}

/** Makes a subtask a top-level task just below its former parent. */
export async function outdent(data: Documents, space: string, taskId: string) {
  const all = await listTasks(data, space);
  const task = all.find((t) => t.id === taskId);
  if (!task || task.deleted || !task.parent) return false;
  const top = siblings(all, task.list, '').filter((t) => t.id !== taskId);
  const at = top.findIndex((t) => t.id === task.parent);
  await data.mapSet(space, task.doc, C.meta, 'parent', text(''));
  await place(data, space, top, taskId, at < 0 ? 0 : at + 1);
  await stamp(data, space, task.doc);
  await data.flush(space, task.doc);
  return true;
}

export { byOrder };
