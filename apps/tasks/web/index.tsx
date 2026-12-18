import { AppTitle } from '@suite/ui/web';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Bell,
  BellRing,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Circle,
  CircleCheck,
  CornerDownRight,
  IndentDecrease,
  IndentIncrease,
  ListTodo,
  Pencil,
  Plus,
  Trash2,
  X,
} from 'lucide-react';
import type { AppProps, Workspace } from '@suite/workspace';
import { useWorkspace } from '@suite/ui';
import { deviceZone, isDate, isTime, type Due } from '../shared/calendar';
import {
  DEFAULT_LIST,
  addDays,
  buildView,
  dueLabel,
  isOverdue,
  localDate,
  openCounts,
  shortZone,
  visibleLists,
  type List,
  type Task,
} from '../shared/schema';
import {
  canIndent,
  clearCompleted,
  createList,
  createTask,
  deleteList,
  deleteTask,
  editText,
  indent,
  moveTask,
  moveToList,
  outdent,
  renameList,
  restoreList,
  restoreTasks,
  setDone,
  setDue,
  stepTarget,
} from '../shared/tasks';
import type { Reminder } from '../shared/reminders';
import { syncLabel, useSharedText, useTasks, type Tasks } from '../shared/useTasks';
import './tasks.css';

const doc = (id: string) => 'tasks.task.' + id;
const notifications = () => (typeof Notification === 'undefined' ? null : Notification);

export default function TasksApp({ workspace, onClose }: AppProps) {
  const state = useWorkspace(workspace);
  if (!state.space)
    return (
      <div className="tasks">
        <AppTitle id="tasks" />
        <div className="tasks-empty">
          <p>Tasks live in your personal workspace so your linked devices can share them.</p>
          <p>
            To use the workspace of another device, open Devices and join it first. Two separately
            created workspaces cannot be merged later.
          </p>
          <div className="tasks-row">
            <button
              className="primary"
              onClick={() =>
                workspace.create().catch(() => workspace.report('Could not create a workspace.'))
              }
            >
              Create workspace on this device
            </button>
            <button onClick={onClose}>Back</button>
          </div>
        </div>
      </div>
    );
  return <Board key={state.space} w={workspace} space={state.space} />;
}

type Undo = { text: string; run: () => Promise<unknown> };

function Board({ w, space }: { w: Workspace; space: string }) {
  const [permission, setPermission] = useState(() => notifications()?.permission ?? 'unsupported');
  const notify = useCallback((r: Reminder) => {
    const N = notifications();
    if (N?.permission !== 'granted') return;
    try {
      new N('Task due', { body: r.title, tag: 'tasks-' + r.taskId });
    } catch {
      // Some hosts expose the API but refuse to construct notifications.
    }
  }, []);
  const t = useTasks(w, space, notify);
  const state = useWorkspace(w);
  const [listId, setListId] = useState(DEFAULT_LIST);
  const [open, setOpen] = useState<string | null>(null);
  const [undo, setUndo] = useState<Undo | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const zone = useMemo(deviceZone, []);
  const { flushPending } = t;

  // Flush typing when the page is hidden or closed.
  useEffect(() => {
    const hide = () => {
      if (document.visibilityState === 'hidden') void flushPending();
    };
    const leave = () => void flushPending();
    document.addEventListener('visibilitychange', hide);
    window.addEventListener('pagehide', leave);
    return () => {
      document.removeEventListener('visibilitychange', hide);
      window.removeEventListener('pagehide', leave);
    };
  }, [flushPending]);
  // Keeps "Today" and overdue state current.
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 60000);
    return () => clearInterval(id);
  }, []);

  const lists = useMemo(() => visibleLists(t.lists, t.tasks), [t.lists, t.tasks]);
  const counts = useMemo(() => openCounts(t.tasks, t.lists), [t.tasks, t.lists]);
  const list = lists.find((l) => l.id === listId) ?? lists[0];
  useEffect(() => {
    if (t.ready && list.id !== listId) setListId(list.id);
  }, [t.ready, list.id, listId]);
  const view = useMemo(() => buildView(t.tasks, list.id, t.lists), [t.tasks, t.lists, list.id]);
  const openTask = t.get(open);
  useEffect(() => {
    if (open && t.ready && (!openTask || openTask.deleted)) setOpen(null);
  }, [open, openTask, t.ready]);

  const remove = async (task: Task) => {
    const ids = await t.act([], (d, s) => deleteTask(d, s, task.id));
    if (!ids) return;
    await Promise.all(ids.map((id) => t.refresh(doc(id))));
    if (open && ids.includes(open)) setOpen(null);
    setUndo({
      text: ids.length > 1 ? `Deleted "${task.title}" and its subtasks` : `Deleted "${task.title || 'task'}"`,
      run: () => t.act(ids.map(doc), (d, s) => restoreTasks(d, s, ids)),
    });
  };

  return (
    <div className="tasks">
      <div className="tasks-head">
        <AppTitle id="tasks" />
        <small role="status">{syncLabel(state)}</small>
        <span className="tasks-grow" />
        {permission === 'default' && (
          <button
            className="plain"
            title="Show a system notification when a task is due on this device"
            onClick={() =>
              void notifications()
                ?.requestPermission()
                .then(setPermission)
                .catch(() => setPermission('denied'))
            }
          >
            <Bell size={16} />
            Enable reminders
          </button>
        )}
      </div>
      {t.alerts.map((r) => (
        <div key={r.taskId} className="tasks-banner due" role="alert">
          <BellRing size={16} />
          <span>
            Due now: <strong>{r.title}</strong>
          </span>
          <button className="plain" onClick={() => setOpen(r.taskId)}>
            Open
          </button>
          <button className="plain" aria-label="Dismiss" onClick={() => t.dismissAlert(r.taskId)}>
            <X size={15} />
          </button>
        </div>
      ))}
      {undo && (
        <div className="tasks-banner" role="status">
          <span>{undo.text}</span>
          <button
            className="plain"
            onClick={() => {
              void undo.run();
              setUndo(null);
            }}
          >
            Undo
          </button>
          <button className="plain" aria-label="Dismiss" onClick={() => setUndo(null)}>
            <X size={15} />
          </button>
        </div>
      )}
      <div className={'tasks-layout' + (openTask ? ' with-details' : '')}>
        <Sidebar
          t={t}
          lists={lists}
          counts={counts}
          current={list.id}
          select={(id) => {
            setListId(id);
            setOpen(null);
          }}
        />
        <section className="tasks-main" aria-label={list.title}>
          <ListHeader
            t={t}
            list={list}
            completed={view.completed.length}
            deleted={async () => {
              const ids = await t.act([], (d, s) => deleteList(d, s, list.id));
              if (!ids) return;
              await Promise.all([t.refresh('tasks.list.' + list.id), ...ids.map((id) => t.refresh(doc(id)))]);
              setListId(DEFAULT_LIST);
              setUndo({
                text: `Deleted list "${list.title}"`,
                run: () =>
                  t.act(['tasks.list.' + list.id, ...ids.map(doc)], (d, s) => restoreList(d, s, list.id, ids)),
              });
            }}
            cleared={async () => {
              const ids = await t.act([], (d, s) => clearCompleted(d, s, list.id));
              if (!ids?.length) return;
              await Promise.all(ids.map((id) => t.refresh(doc(id))));
              setUndo({
                text: `Deleted ${ids.length} completed task${ids.length > 1 ? 's' : ''}`,
                run: () => t.act(ids.map(doc), (d, s) => restoreTasks(d, s, ids)),
              });
            }}
          />
          <AddTask
            add={async (title, due) => {
              const id = await t.act([], (d, s) => createTask(d, s, { title, due, list: list.id }));
              if (id) await t.refresh(doc(id));
            }}
          />
          {!t.ready ? (
            <p className="tasks-muted">Opening tasks…</p>
          ) : !view.open.length && !view.completed.length ? (
            <div className="tasks-none app-empty">
              <ListTodo size={42} strokeWidth={1.4} />
              <p>No tasks yet. Add one above.</p>
            </div>
          ) : (
            <>
              {!view.open.length && <p className="tasks-muted">All tasks complete.</p>}
              <ul className="tasks-items" aria-label="Open tasks">
                {view.open.map((n) => (
                  <li key={n.task.id}>
                    <Row t={t} task={n.task} now={now} zone={zone} selected={open === n.task.id} open={setOpen} />
                    {n.children.length > 0 && (
                      <ul className="tasks-sub" aria-label={'Subtasks of ' + n.task.title}>
                        {n.children.map((c) => (
                          <li key={c.id}>
                            <Row t={t} task={c} now={now} zone={zone} selected={open === c.id} open={setOpen} />
                          </li>
                        ))}
                      </ul>
                    )}
                  </li>
                ))}
              </ul>
              {view.completed.length > 0 && <Completed t={t} tasks={view.completed} now={now} zone={zone} open={setOpen} />}
            </>
          )}
        </section>
        {openTask && (
          <Details
            key={openTask.id}
            t={t}
            task={openTask}
            lists={lists}
            zone={zone}
            now={now}
            open={setOpen}
            remove={() => void remove(openTask)}
            close={() => {
              void t.flushPending();
              setOpen(null);
            }}
          />
        )}
      </div>
    </div>
  );
}

function Sidebar({
  t,
  lists,
  counts,
  current,
  select,
}: {
  t: Tasks;
  lists: List[];
  counts: Map<string, number>;
  current: string;
  select: (id: string) => void;
}) {
  const [name, setName] = useState('');
  const add = async () => {
    const title = name.trim();
    if (!title) return;
    setName('');
    const id = await t.act([], (d, s) => createList(d, s, title));
    if (id) {
      await t.refresh('tasks.list.' + id);
      select(id);
    }
  };
  return (
    <nav className="tasks-lists" aria-label="Lists">
      {lists.map((l) => (
        <button
          key={l.id}
          className={l.id === current ? 'active' : ''}
          aria-current={l.id === current ? 'page' : undefined}
          onClick={() => select(l.id)}
        >
          <span className="tasks-grow">{l.title}</span>
          {counts.get(l.id) ? <small>{counts.get(l.id)}</small> : null}
        </button>
      ))}
      <label className="tasks-newlist">
        <Plus size={16} />
        <input
          aria-label="New list"
          placeholder="New list"
          maxLength={80}
          value={name}
          onChange={(e) => setName(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') void add();
          }}
        />
      </label>
    </nav>
  );
}

function ListHeader({
  t,
  list,
  completed,
  deleted,
  cleared,
}: {
  t: Tasks;
  list: List;
  completed: number;
  deleted: () => Promise<void>;
  cleared: () => Promise<void>;
}) {
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState(list.title);
  useEffect(() => {
    if (!editing) setName(list.title);
  }, [list.title, editing]);
  const commit = () => {
    setEditing(false);
    if (name.trim() && name.trim() !== list.title)
      void t.act(['tasks.list.' + list.id], (d, s) => renameList(d, s, list.id, name));
  };
  return (
    <div className="tasks-listhead">
      {editing ? (
        <input
          autoFocus
          className="tasks-listname"
          aria-label="List name"
          maxLength={80}
          value={name}
          onChange={(e) => setName(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => {
            if (e.key === 'Enter') commit();
            if (e.key === 'Escape') {
              setName(list.title);
              setEditing(false);
            }
          }}
        />
      ) : (
        <h2>{list.title}</h2>
      )}
      {!editing && (
        <button className="plain" aria-label="Rename list" title="Rename list" onClick={() => setEditing(true)}>
          <Pencil size={15} />
        </button>
      )}
      <span className="tasks-grow" />
      {completed > 0 && (
        <button className="plain" onClick={() => void cleared()}>
          Delete completed
        </button>
      )}
      {list.id !== DEFAULT_LIST && (
        <button
          className="plain"
          onClick={() => {
            if (confirm(`Delete "${list.title}" and its tasks on every linked device?`)) void deleted();
          }}
        >
          <Trash2 size={15} />
          Delete list
        </button>
      )}
    </div>
  );
}

function AddTask({ add }: { add: (title: string, due: Due | null) => Promise<void> }) {
  const [title, setTitle] = useState('');
  const [date, setDate] = useState('');
  const [time, setTime] = useState('');
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    if (busy || !title.trim()) return;
    setBusy(true);
    const due = isDate(date) ? { date, time: isTime(time) ? time : null, zone: deviceZone() } : null;
    await add(title.trim(), due);
    setTitle('');
    setDate('');
    setTime('');
    setBusy(false);
  };
  return (
    <div className="tasks-add">
      <Plus size={18} />
      <input
        className="tasks-grow"
        aria-label="Add a task"
        placeholder="Add a task"
        maxLength={500}
        value={title}
        onChange={(e) => setTitle(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') void submit();
        }}
      />
      <input type="date" aria-label="Due date" value={date} onChange={(e) => setDate(e.target.value)} />
      {date && <input type="time" aria-label="Due time" value={time} onChange={(e) => setTime(e.target.value)} />}
      <button className="primary" disabled={busy || !title.trim()} onClick={() => void submit()}>
        Add
      </button>
    </div>
  );
}

function Check({ t, task }: { t: Tasks; task: Task }) {
  return (
    <button
      className="plain tasks-check"
      role="checkbox"
      aria-checked={task.done}
      aria-label={(task.done ? 'Mark not done: ' : 'Complete: ') + (task.title || 'task')}
      onClick={async (e) => {
        e.stopPropagation();
        // Completing a parent also completes its subtasks, so re-read them all.
        const kids = t.tasks.filter((c) => c.parent === task.id).map((c) => c.doc);
        await t.act([task.doc, ...kids], (d, s) => setDone(d, s, task.id, !task.done));
      }}
    >
      {task.done ? <CircleCheck size={20} /> : <Circle size={20} />}
    </button>
  );
}

function DueChip({ task, now, zone }: { task: Task; now: number; zone: string }) {
  if (!task.due) return null;
  return (
    <span className={'tasks-due' + (isOverdue(task, now) ? ' late' : '')}>
      {dueLabel(task.due, new Date(now), zone)}
    </span>
  );
}

function Row({
  t,
  task,
  now,
  zone,
  selected,
  open,
}: {
  t: Tasks;
  task: Task;
  now: number;
  zone: string;
  selected: boolean;
  open: (id: string) => void;
}) {
  return (
    <div className={'tasks-task' + (task.done ? ' done' : '') + (selected ? ' selected' : '')}>
      <Check t={t} task={task} />
      <button className="plain tasks-open" onClick={() => open(task.id)}>
        <span className="tasks-title">{task.title || 'Untitled task'}</span>
        {task.notes && <span className="tasks-notes">{task.notes}</span>}
        <DueChip task={task} now={now} zone={zone} />
      </button>
    </div>
  );
}

function Completed({
  t,
  tasks,
  now,
  zone,
  open,
}: {
  t: Tasks;
  tasks: Task[];
  now: number;
  zone: string;
  open: (id: string) => void;
}) {
  const [show, setShow] = useState(false);
  return (
    <section className="tasks-completed">
      <button className="plain tasks-toggle" aria-expanded={show} onClick={() => setShow(!show)}>
        {show ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
        Completed ({tasks.length})
      </button>
      {show && (
        <ul className="tasks-items" aria-label="Completed tasks">
          {tasks.map((task) => (
            <li key={task.id}>
              <Row t={t} task={task} now={now} zone={zone} selected={false} open={open} />
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

// A title or notes field over shared text, merged with edits from other devices.
function SharedField({
  value,
  write,
  multiline,
  label,
  placeholder,
  className,
}: {
  value: string;
  write: (before: string, after: string) => Promise<string | undefined>;
  multiline?: boolean;
  label: string;
  placeholder: string;
  className?: string;
}) {
  const [draft, change] = useSharedText(value, write);
  const props = {
    className,
    'aria-label': label,
    placeholder,
    value: draft,
    onChange: (e: { target: { value: string } }) => change(e.target.value),
  };
  return multiline ? <textarea {...props} /> : <input {...props} maxLength={500} />;
}

function Details({
  t,
  task,
  lists,
  zone,
  now,
  open,
  remove,
  close,
}: {
  t: Tasks;
  task: Task;
  lists: List[];
  zone: string;
  now: number;
  open: (id: string) => void;
  remove: () => void;
  close: () => void;
}) {
  const id = task.id;
  const [subtask, setSubtask] = useState('');
  const panel = useRef<HTMLElement>(null);
  const write = useCallback(
    (field: 'title' | 'notes') => async (before: string, after: string) => {
      const merged = await t.act([task.doc], (d, s) => editText(d, s, id, field, before, after));
      t.flushSoon(task.doc);
      return merged;
    },
    [t.act, t.flushSoon, task.doc, id],
  );
  const writeTitle = useMemo(() => write('title'), [write]);
  const writeNotes = useMemo(() => write('notes'), [write]);
  useEffect(() => panel.current?.focus(), []);
  const parent = task.parent ? t.get(task.parent) : null;
  const kids = t.tasks.filter((c) => c.parent === id && !c.deleted);
  const docs = () => t.tasks.filter((c) => c.list === task.list).map((c) => c.doc);
  const move = (delta: -1 | 1) => {
    const to = stepTarget(t.tasks, id, delta);
    if (to !== null) void t.act(docs(), (d, s) => moveTask(d, s, id, to));
  };
  const addSub = async () => {
    const title = subtask.trim();
    if (!title) return;
    setSubtask('');
    const sub = await t.act([], (d, s) => createTask(d, s, { title, parent: id }));
    if (sub) await t.refresh(doc(sub));
  };
  return (
    <aside
      ref={panel}
      tabIndex={-1}
      className="tasks-details"
      aria-label="Task details"
      onKeyDown={(e) => {
        if (e.key === 'Escape') close();
      }}
    >
      <div className="tasks-row">
        {parent && (
          <button className="plain tasks-muted" onClick={() => open(parent.id)}>
            <CornerDownRight size={14} />
            Subtask of {parent.title || 'Untitled task'}
          </button>
        )}
        <span className="tasks-grow" />
        <button className="plain" aria-label="Close details" onClick={close}>
          <X size={17} />
        </button>
      </div>
      <div className="tasks-row">
        <Check t={t} task={task} />
        <SharedField className="tasks-edittitle tasks-grow" label="Title" placeholder="Title" value={task.title} write={writeTitle} />
      </div>
      <SharedField multiline className="tasks-editnotes" label="Details" placeholder="Add details" value={task.notes} write={writeNotes} />
      <DueEditor
        due={task.due}
        zone={zone}
        now={now}
        set={(due) => void t.act([task.doc], (d, s) => setDue(d, s, id, due))}
      />
      {!task.parent && (
        <label className="tasks-field">
          <span>List</span>
          <select
            value={task.list}
            onChange={(e) => {
              const to = e.target.value;
              void t.act([task.doc, ...kids.map((k) => k.doc), ...t.tasks.filter((c) => c.list === to).map((c) => c.doc)], (d, s) =>
                moveToList(d, s, id, to),
              );
            }}
          >
            {lists.map((l) => (
              <option key={l.id} value={l.id}>
                {l.title}
              </option>
            ))}
          </select>
        </label>
      )}
      {!task.parent && (
        <div className="tasks-subs">
          <h3>Subtasks</h3>
          {kids.map((k) => (
            <div key={k.id} className={'tasks-task' + (k.done ? ' done' : '')}>
              <Check t={t} task={k} />
              <button className="plain tasks-open" onClick={() => open(k.id)}>
                <span className="tasks-title">{k.title || 'Untitled task'}</span>
              </button>
            </div>
          ))}
          <label className="tasks-newlist">
            <Plus size={16} />
            <input
              aria-label="Add subtask"
              placeholder="Add subtask"
              maxLength={500}
              value={subtask}
              onChange={(e) => setSubtask(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void addSub();
              }}
            />
          </label>
        </div>
      )}
      <div className="tasks-row tasks-tools">
        <button className="plain" aria-label="Move up" title="Move up" onClick={() => move(-1)}>
          <ChevronUp size={17} />
        </button>
        <button className="plain" aria-label="Move down" title="Move down" onClick={() => move(1)}>
          <ChevronDown size={17} />
        </button>
        {task.parent ? (
          <button className="plain" title="Make this a top-level task" onClick={() => void t.act(docs(), (d, s) => outdent(d, s, id))}>
            <IndentDecrease size={17} />
            Outdent
          </button>
        ) : (
          canIndent(t.tasks, task) && (
            <button
              className="plain"
              title="Make this a subtask of the task above"
              onClick={() => void t.act(docs(), (d, s) => indent(d, s, id))}
            >
              <IndentIncrease size={17} />
              Indent
            </button>
          )
        )}
        <span className="tasks-grow" />
        <button className="plain" onClick={remove}>
          <Trash2 size={16} />
          Delete
        </button>
      </div>
      <small className="tasks-muted">
        Edited {task.edited ? new Date(task.edited).toLocaleString() : '—'}
        {task.done && task.completed ? ' · Completed ' + new Date(task.completed).toLocaleString() : ''}
      </small>
    </aside>
  );
}

function DueEditor({
  due,
  zone,
  now,
  set,
}: {
  due: Due | null;
  zone: string;
  now: number;
  set: (due: Due | null) => void;
}) {
  // A new date takes this device's zone; changing an existing one keeps its
  // zone so the wall-clock time still means what it said.
  const z = due?.zone ?? zone;
  const today = localDate(new Date(now));
  const quick: [string, string][] = [
    ['Today', today],
    ['Tomorrow', addDays(today, 1)],
    ['Next week', addDays(today, 7)],
  ];
  return (
    <div className="tasks-dueeditor">
      <div className="tasks-row">
        <label className="tasks-field">
          <span>Due</span>
          <input
            type="date"
            aria-label="Due date"
            value={due?.date ?? ''}
            onChange={(e) => {
              const v = e.target.value;
              set(isDate(v) ? { date: v, time: due?.time ?? null, zone: z } : null);
            }}
          />
        </label>
        {due && (
          <label className="tasks-field">
            <span>Time</span>
            <input
              type="time"
              aria-label="Due time"
              value={due.time ?? ''}
              onChange={(e) => set({ ...due, time: isTime(e.target.value) ? e.target.value : null })}
            />
          </label>
        )}
      </div>
      <div className="tasks-row">
        {quick.map(([label, date]) => (
          <button key={label} className="tasks-chip" onClick={() => set({ date, time: due?.time ?? null, zone: z })}>
            {label}
          </button>
        ))}
        {due && (
          <button className="tasks-chip" onClick={() => set(null)}>
            Clear
          </button>
        )}
      </div>
      {due?.time && due.zone !== zone && (
        <p className="tasks-muted">
          {due.time} in {shortZone(due.zone)} time.{' '}
          <button className="plain tasks-link" onClick={() => set({ ...due, zone })}>
            Use this device’s zone ({shortZone(zone)})
          </button>
        </p>
      )}
    </div>
  );
}
