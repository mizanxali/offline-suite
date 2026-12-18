import { EmptyState } from '@suite/ui/mobile';
import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Alert,
  AppState,
  KeyboardAvoidingView,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import {
  BellRing,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Circle,
  CircleCheck,
  CornerDownRight,
  IndentDecrease,
  IndentIncrease,
  Pencil,
  Plus,
  Trash2,
  X,
} from 'lucide-react-native';
import type { AppProps, Workspace } from '@suite/workspace';
import { palette as p, useWorkspace } from '@suite/ui';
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
import { syncLabel, useSharedText, useTasks, type Tasks } from '../shared/useTasks';
import WallPicker from './WallPicker';
import { deviceNoun } from '@suite/ui/native';

const ACCENT = '#1966c6';
const doc = (id: string) => 'tasks.task.' + id;

export default function TasksPhone({ workspace, onClose }: AppProps) {
  const state = useWorkspace(workspace);
  if (!state.space)
    return (
      <View style={s.page}>
        <View style={[s.panel, { margin: 18 }]}>
          <Text style={s.head}>Link this {deviceNoun} first</Text>
          <Text style={s.muted}>
            Tasks are stored in the workspace you share with your Mac. Open Devices and scan the
            Mac’s link code, then come back.
          </Text>
          <Btn text="Back" press={onClose} />
        </View>
      </View>
    );
  return <Board key={state.space} w={workspace} space={state.space} />;
}

function Btn({
  text,
  press,
  disabled,
  quiet,
  children,
}: {
  text?: string;
  press: () => void;
  disabled?: boolean;
  quiet?: boolean;
  children?: React.ReactNode;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={text}
      disabled={disabled}
      onPress={press}
      hitSlop={6}
      style={({ pressed }) => [
        quiet ? s.quiet : s.button,
        { opacity: disabled ? 0.45 : pressed ? 0.7 : 1 },
      ]}
    >
      {children}
      {text !== undefined && !children && (
        <Text style={quiet ? s.quietText : s.buttonText}>{text}</Text>
      )}
    </Pressable>
  );
}

function Chip({ text, on, press }: { text: string; on?: boolean; press: () => void }) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected: !!on }}
      onPress={press}
      style={[s.tab, on && s.tabOn]}
    >
      <Text style={[s.tabText, on && { color: 'white' }]}>{text}</Text>
    </Pressable>
  );
}

type Undo = { text: string; run: () => Promise<unknown> };

function Board({ w, space }: { w: Workspace; space: string }) {
  const t = useTasks(w, space);
  const state = useWorkspace(w);
  const [listId, setListId] = useState(DEFAULT_LIST);
  const [open, setOpen] = useState<string | null>(null);
  const [undo, setUndo] = useState<Undo | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [showDone, setShowDone] = useState(false);
  const zone = useMemo(deviceZone, []);
  const { flushPending } = t;

  useEffect(() => {
    const sub = AppState.addEventListener('change', (v) => {
      if (v !== 'active') void flushPending();
      else setNow(Date.now());
    });
    return () => sub.remove();
  }, [flushPending]);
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

  if (openTask)
    return (
      <Details
        key={openTask.id}
        t={t}
        task={openTask}
        lists={lists}
        zone={zone}
        now={now}
        open={setOpen}
        remove={async () => {
          const ids = await t.act([], (d, sp) => deleteTask(d, sp, openTask.id));
          if (!ids) return;
          await Promise.all(ids.map((id) => t.refresh(doc(id))));
          setOpen(null);
          setUndo({
            text: `Deleted "${openTask.title || 'task'}"`,
            run: () => t.act(ids.map(doc), (d, sp) => restoreTasks(d, sp, ids)),
          });
        }}
        close={() => {
          void t.flushPending();
          setOpen(null);
        }}
      />
    );

  return (
    <KeyboardAvoidingView style={s.page} behavior="padding">
      <ScrollView contentContainerStyle={s.content} keyboardShouldPersistTaps="handled">
        <View style={s.row}>
          <Text accessibilityRole="header" style={s.title}>Tasks</Text>
          <Text style={[s.muted, { flexShrink: 1, textAlign: 'right' }]}>{syncLabel(state)}</Text>
        </View>
        <Lists
          t={t}
          lists={lists}
          counts={counts}
          current={list.id}
          select={(id) => {
            setListId(id);
            setShowDone(false);
          }}
        />
        {t.alerts.map((r) => (
          <View key={r.taskId} style={[s.banner, s.dueBanner, s.row]}>
            <BellRing color="#0f3d78" size={16} />
            <Pressable style={{ flex: 1 }} onPress={() => setOpen(r.taskId)}>
              <Text style={{ color: '#0f3d78' }}>
                Due now: <Text style={{ fontWeight: '700' }}>{r.title}</Text>
              </Text>
            </Pressable>
            <Btn quiet text="Dismiss" press={() => t.dismissAlert(r.taskId)}>
              <X color="#0f3d78" size={16} />
            </Btn>
          </View>
        ))}
        {undo && (
          <View style={[s.banner, s.row]}>
            <Text style={[s.bannerText, { flex: 1 }]}>{undo.text}</Text>
            <Btn
              quiet
              text="Undo"
              press={() => {
                void undo.run();
                setUndo(null);
              }}
            />
            <Btn quiet text="Dismiss" press={() => setUndo(null)}>
              <X color={p.muted} size={16} />
            </Btn>
          </View>
        )}
        <ListHeader
          t={t}
          list={list}
          completed={view.completed.length}
          deleted={async () => {
            const ids = await t.act([], (d, sp) => deleteList(d, sp, list.id));
            if (!ids) return;
            await Promise.all([t.refresh('tasks.list.' + list.id), ...ids.map((id) => t.refresh(doc(id)))]);
            setListId(DEFAULT_LIST);
            setUndo({
              text: `Deleted list "${list.title}"`,
              run: () =>
                t.act(['tasks.list.' + list.id, ...ids.map(doc)], (d, sp) => restoreList(d, sp, list.id, ids)),
            });
          }}
          cleared={async () => {
            const ids = await t.act([], (d, sp) => clearCompleted(d, sp, list.id));
            if (!ids?.length) return;
            await Promise.all(ids.map((id) => t.refresh(doc(id))));
            setUndo({
              text: `Deleted ${ids.length} completed task${ids.length > 1 ? 's' : ''}`,
              run: () => t.act(ids.map(doc), (d, sp) => restoreTasks(d, sp, ids)),
            });
          }}
        />
        <AddTask
          add={async (title) => {
            const id = await t.act([], (d, sp) => createTask(d, sp, { title, list: list.id }));
            if (id) await t.refresh(doc(id));
          }}
        />
        {!t.ready ? (
          <Text style={s.muted}>Opening tasks…</Text>
        ) : !view.open.length && !view.completed.length ? (
          <EmptyState id="tasks">Add your first task above. You can set a due date now or later.</EmptyState>
        ) : (
          <View style={s.panel}>
            {!view.open.length && <Text style={s.muted}>All tasks complete.</Text>}
            {view.open.map((n) => (
              <View key={n.task.id}>
                <Row t={t} task={n.task} now={now} zone={zone} open={setOpen} />
                {n.children.map((c) => (
                  <View key={c.id} style={{ paddingLeft: 30 }}>
                    <Row t={t} task={c} now={now} zone={zone} open={setOpen} />
                  </View>
                ))}
              </View>
            ))}
            {view.completed.length > 0 && (
              <Pressable
                accessibilityRole="button"
                accessibilityState={{ expanded: showDone }}
                onPress={() => setShowDone(!showDone)}
                style={[s.row, { justifyContent: 'flex-start', paddingVertical: 10 }]}
              >
                {showDone ? <ChevronDown color={p.ink} size={18} /> : <ChevronRight color={p.ink} size={18} />}
                <Text style={s.head}>Completed ({view.completed.length})</Text>
              </Pressable>
            )}
            {showDone &&
              view.completed.map((task) => (
                <Row key={task.id} t={t} task={task} now={now} zone={zone} open={setOpen} />
              ))}
          </View>
        )}
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

function Lists({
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
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState('');
  const add = async () => {
    const title = name.trim();
    setAdding(false);
    setName('');
    if (!title) return;
    const id = await t.act([], (d, sp) => createList(d, sp, title));
    if (id) {
      await t.refresh('tasks.list.' + id);
      select(id);
    }
  };
  return (
    <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 8, alignItems: 'center' }}>
      {lists.map((l) => (
        <Chip
          key={l.id}
          text={l.title + (counts.get(l.id) ? ` ${counts.get(l.id)}` : '')}
          on={l.id === current}
          press={() => select(l.id)}
        />
      ))}
      {adding ? (
        <TextInput
          autoFocus
          style={[s.input, { minWidth: 140, paddingVertical: 7 }]}
          placeholder="List name"
          accessibilityLabel="New list name"
          maxLength={80}
          value={name}
          onChangeText={setName}
          onSubmitEditing={() => void add()}
          onBlur={() => void add()}
          returnKeyType="done"
        />
      ) : (
        <Btn quiet text="New list" press={() => setAdding(true)}>
          <Plus color={ACCENT} size={20} />
        </Btn>
      )}
    </ScrollView>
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
      void t.act(['tasks.list.' + list.id], (d, sp) => renameList(d, sp, list.id, name));
  };
  return (
    <View style={s.row}>
      {editing ? (
        <TextInput
          autoFocus
          style={[s.input, { flex: 1 }]}
          accessibilityLabel="List name"
          maxLength={80}
          value={name}
          onChangeText={setName}
          onSubmitEditing={commit}
          onBlur={commit}
          returnKeyType="done"
        />
      ) : (
        <Pressable style={[s.row, { flex: 1, justifyContent: 'flex-start' }]} onPress={() => setEditing(true)}>
          <Text style={s.listTitle}>{list.title}</Text>
          <Pencil color={p.muted} size={15} />
        </Pressable>
      )}
      {completed > 0 && !editing && <Btn quiet text="Clear done" press={() => void cleared()} />}
      {list.id !== DEFAULT_LIST && !editing && (
        <Btn
          quiet
          text="Delete list"
          press={() =>
            Alert.alert('Delete list?', `"${list.title}" and its tasks will be deleted on every linked device.`, [
              { text: 'Cancel', style: 'cancel' },
              { text: 'Delete', style: 'destructive', onPress: () => void deleted() },
            ])
          }
        >
          <Trash2 color={p.muted} size={18} />
        </Btn>
      )}
    </View>
  );
}

function AddTask({ add }: { add: (title: string) => Promise<void> }) {
  const [title, setTitle] = useState('');
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    if (busy || !title.trim()) return;
    setBusy(true);
    await add(title.trim());
    setTitle('');
    setBusy(false);
  };
  return (
    <View style={[s.row, { gap: 8 }]}>
      <TextInput
        style={[s.input, { flex: 1 }]}
        placeholder="Add a task"
        accessibilityLabel="Add a task"
        maxLength={500}
        value={title}
        onChangeText={setTitle}
        onSubmitEditing={() => void submit()}
        returnKeyType="done"
        blurOnSubmit={false}
      />
      <Btn text="Add" disabled={busy || !title.trim()} press={() => void submit()} />
    </View>
  );
}

function Check({ t, task }: { t: Tasks; task: Task }) {
  return (
    <Pressable
      accessibilityRole="checkbox"
      accessibilityState={{ checked: task.done }}
      accessibilityLabel={task.title || 'Task'}
      hitSlop={8}
      style={s.check}
      onPress={() => {
        const kids = t.tasks.filter((c) => c.parent === task.id).map((c) => c.doc);
        void t.act([task.doc, ...kids], (d, sp) => setDone(d, sp, task.id, !task.done));
      }}
    >
      {task.done ? <CircleCheck color={ACCENT} size={24} /> : <Circle color={ACCENT} size={24} />}
    </Pressable>
  );
}

function Row({
  t,
  task,
  now,
  zone,
  open,
}: {
  t: Tasks;
  task: Task;
  now: number;
  zone: string;
  open: (id: string) => void;
}) {
  const late = isOverdue(task, now);
  return (
    <View style={s.taskRow}>
      <Check t={t} task={task} />
      <Pressable
        accessibilityRole="button"
        accessibilityHint="Opens task details"
        style={{ flex: 1, paddingVertical: 8, gap: 2 }}
        onPress={() => open(task.id)}
      >
        <Text style={[s.taskTitle, task.done && s.taskDone]}>{task.title || 'Untitled task'}</Text>
        {!!task.notes && (
          <Text style={s.muted} numberOfLines={1}>
            {task.notes}
          </Text>
        )}
        {task.due && (
          <Text style={[s.due, late && s.late]}>{dueLabel(task.due, new Date(now), zone)}</Text>
        )}
      </Pressable>
    </View>
  );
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
  remove: () => Promise<void>;
  close: () => void;
}) {
  const id = task.id;
  const [subtask, setSubtask] = useState('');
  const write = useCallback(
    (field: 'title' | 'notes') => async (before: string, after: string) => {
      const merged = await t.act([task.doc], (d, sp) => editText(d, sp, id, field, before, after));
      t.flushSoon(task.doc);
      return merged;
    },
    [t.act, t.flushSoon, task.doc, id],
  );
  const [title, changeTitle] = useSharedText(task.title, useMemo(() => write('title'), [write]));
  const [notes, changeNotes] = useSharedText(task.notes, useMemo(() => write('notes'), [write]));
  const parent = task.parent ? t.get(task.parent) : null;
  const kids = t.tasks.filter((c) => c.parent === id && !c.deleted);
  const docs = () => t.tasks.filter((c) => c.list === task.list).map((c) => c.doc);
  const move = (delta: -1 | 1) => {
    const to = stepTarget(t.tasks, id, delta);
    if (to !== null) void t.act(docs(), (d, sp) => moveTask(d, sp, id, to));
  };
  const addSub = async () => {
    const value = subtask.trim();
    setSubtask('');
    if (!value) return;
    const sub = await t.act([], (d, sp) => createTask(d, sp, { title: value, parent: id }));
    if (sub) await t.refresh(doc(sub));
  };
  return (
    <KeyboardAvoidingView style={s.page} behavior="padding">
      <View style={[s.row, s.editorBar]}>
        <Btn quiet text="Back" press={close}>
          <ChevronLeft color={p.ink} size={24} />
        </Btn>
        <View style={s.row}>
          <Btn quiet text="Move up" press={() => move(-1)}>
            <ChevronUp color={p.ink} size={21} />
          </Btn>
          <Btn quiet text="Move down" press={() => move(1)}>
            <ChevronDown color={p.ink} size={21} />
          </Btn>
          {task.parent ? (
            <Btn quiet text="Outdent" press={() => void t.act(docs(), (d, sp) => outdent(d, sp, id))}>
              <IndentDecrease color={p.ink} size={21} />
            </Btn>
          ) : (
            canIndent(t.tasks, task) && (
              <Btn quiet text="Indent" press={() => void t.act(docs(), (d, sp) => indent(d, sp, id))}>
                <IndentIncrease color={p.ink} size={21} />
              </Btn>
            )
          )}
          <Btn quiet text="Delete task" press={() => void remove()}>
            <Trash2 color={p.ink} size={21} />
          </Btn>
        </View>
      </View>
      <ScrollView contentContainerStyle={s.content} keyboardShouldPersistTaps="handled">
        {parent && (
          <Pressable style={[s.row, { justifyContent: 'flex-start' }]} onPress={() => open(parent.id)}>
            <CornerDownRight color={p.muted} size={15} />
            <Text style={s.muted}>Subtask of {parent.title || 'Untitled task'}</Text>
          </Pressable>
        )}
        <View style={[s.row, { justifyContent: 'flex-start' }]}>
          <Check t={t} task={task} />
          <TextInput
            style={[s.editTitle, task.done && s.taskDone]}
            placeholder="Title"
            accessibilityLabel="Title"
            maxLength={500}
            multiline
            value={title}
            onChangeText={changeTitle}
          />
        </View>
        <TextInput
          style={[s.input, { minHeight: 90, textAlignVertical: 'top' }]}
          placeholder="Add details"
          accessibilityLabel="Details"
          multiline
          value={notes}
          onChangeText={changeNotes}
        />
        <DueEditor
          due={task.due}
          zone={zone}
          now={now}
          set={(due) => void t.act([task.doc], (d, sp) => setDue(d, sp, id, due))}
        />
        {!task.parent && (
          <View style={{ gap: 8 }}>
            <Text style={s.label}>List</Text>
            <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 8 }}>
              {lists.map((l) => (
                <Chip
                  key={l.id}
                  text={l.title}
                  on={l.id === task.list}
                  press={() =>
                    void t.act(
                      [task.doc, ...kids.map((k) => k.doc), ...t.tasks.filter((c) => c.list === l.id).map((c) => c.doc)],
                      (d, sp) => moveToList(d, sp, id, l.id),
                    )
                  }
                />
              ))}
            </ScrollView>
          </View>
        )}
        {!task.parent && (
          <View style={s.panel}>
            <Text style={s.head}>Subtasks</Text>
            {kids.map((k) => (
              <Row key={k.id} t={t} task={k} now={now} zone={zone} open={open} />
            ))}
            <View style={[s.row, { gap: 8 }]}>
              <TextInput
                style={[s.input, { flex: 1 }]}
                placeholder="Add subtask"
                accessibilityLabel="Add subtask"
                maxLength={500}
                value={subtask}
                onChangeText={setSubtask}
                onSubmitEditing={() => void addSub()}
                returnKeyType="done"
                blurOnSubmit={false}
              />
              <Btn quiet text="Add subtask" press={() => void addSub()}>
                <Plus color={ACCENT} size={22} />
              </Btn>
            </View>
          </View>
        )}
        <Text style={s.muted}>
          Edited {task.edited ? new Date(task.edited).toLocaleString() : '—'}
        </Text>
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

// Dates and times use the native compact pickers once a task has a due date.
// Typing YYYY-MM-DD and HH:MM, and the quick chips, still work.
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
  const z = due?.zone ?? zone;
  const [date, setDate] = useState(due?.date ?? '');
  const [time, setTime] = useState(due?.time ?? '');
  const [problem, setProblem] = useState('');
  useEffect(() => {
    setDate(due?.date ?? '');
    setTime(due?.time ?? '');
  }, [due?.date, due?.time]);
  const today = localDate(new Date(now));
  const commit = () => {
    const d = date.trim();
    const tm = time.trim();
    if (!d) {
      setProblem('');
      if (due) set(null);
      return;
    }
    if (!isDate(d)) return setProblem('Use a date like ' + today);
    if (tm && !isTime(tm)) return setProblem('Use a 24-hour time like 09:30');
    setProblem('');
    if (d !== due?.date || (tm || null) !== (due?.time ?? null)) set({ date: d, time: tm || null, zone: z });
  };
  return (
    <View style={{ gap: 8 }}>
      <Text style={s.label}>Due{due ? ' · ' + dueLabel(due, new Date(now), zone) : ''}</Text>
      <View style={[s.row, { gap: 8 }]}>
        <TextInput
          style={[s.input, { flex: 1 }]}
          placeholder="YYYY-MM-DD"
          accessibilityLabel="Due date"
          autoCorrect={false}
          keyboardType="numbers-and-punctuation"
          maxLength={10}
          value={date}
          onChangeText={setDate}
          onEndEditing={commit}
          returnKeyType="done"
        />
        <TextInput
          style={[s.input, { width: 96 }]}
          placeholder="HH:MM"
          accessibilityLabel="Due time"
          autoCorrect={false}
          keyboardType="numbers-and-punctuation"
          maxLength={5}
          value={time}
          onChangeText={setTime}
          onEndEditing={commit}
          returnKeyType="done"
        />
      </View>
      {!!problem && <Text style={s.problem}>{problem}</Text>}
      {due && (
        <View style={[s.row, { justifyContent: 'flex-start', gap: 8 }]}>
          <WallPicker mode="date" label="Pick due date" value={due.date} set={(d) => set({ ...due, date: d })} />
          {due.time ? (
            <WallPicker mode="time" label="Pick due time" value={due.time} set={(t) => set({ ...due, time: t })} />
          ) : (
            <Chip text="Add time" press={() => set({ ...due, time: '09:00' })} />
          )}
        </View>
      )}
      <View style={[s.row, { justifyContent: 'flex-start', gap: 8, flexWrap: 'wrap' }]}>
        <Chip text="Today" press={() => set({ date: today, time: due?.time ?? null, zone: z })} />
        <Chip text="Tomorrow" press={() => set({ date: addDays(today, 1), time: due?.time ?? null, zone: z })} />
        <Chip text="Next week" press={() => set({ date: addDays(today, 7), time: due?.time ?? null, zone: z })} />
        {due && <Chip text="Clear" press={() => set(null)} />}
      </View>
      {due?.time && due.zone !== zone && (
        <Pressable onPress={() => set({ ...due, zone })}>
          <Text style={s.muted}>
            {due.time} in {shortZone(due.zone)} time.{' '}
            <Text style={{ color: ACCENT }}>Use this device’s zone ({shortZone(zone)})</Text>
          </Text>
        </Pressable>
      )}
    </View>
  );
}

const s = StyleSheet.create({
  page: { flex: 1, backgroundColor: p.paper },
  content: { padding: 18, gap: 12, paddingBottom: 60 },
  title: { fontWeight: '700', color: p.ink, fontSize: 32, letterSpacing: -1 },
  head: { fontWeight: '600', fontSize: 17, color: p.ink },
  listTitle: { fontWeight: '600', fontSize: 22, color: p.ink },
  label: { color: p.muted, fontSize: 13, fontWeight: '600' },
  row: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 10 },
  muted: { color: p.muted, fontSize: 14 },
  problem: { color: '#a1281c', fontSize: 13 },
  panel: {
    backgroundColor: 'white',
    padding: 12,
    borderRadius: 16,
    gap: 2,
    borderColor: p.rule,
    borderWidth: 1,
  },
  input: {
    color: p.ink,
    fontSize: 16,
    padding: 11,
    borderWidth: 1,
    borderRadius: 12,
    borderColor: p.rule,
    backgroundColor: 'white',
  },
  tab: {
    paddingVertical: 7,
    paddingHorizontal: 14,
    borderRadius: 99,
    borderWidth: 1,
    borderColor: p.rule,
    backgroundColor: 'white',
  },
  tabOn: { backgroundColor: ACCENT, borderColor: ACCENT },
  tabText: { color: p.ink, fontWeight: '500' },
  banner: { backgroundColor: '#fff4d6', padding: 10, borderRadius: 10 },
  dueBanner: { backgroundColor: '#e3eefc' },
  bannerText: { color: '#5c4300', fontSize: 13 },
  taskRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 6,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderColor: '#0000001f',
  },
  check: { paddingVertical: 8, paddingRight: 4, minWidth: 36, alignItems: 'center' },
  taskTitle: { fontSize: 16, color: p.ink },
  taskDone: { textDecorationLine: 'line-through', color: p.muted },
  due: {
    alignSelf: 'flex-start',
    fontSize: 12,
    color: p.ink,
    borderWidth: 1,
    borderColor: p.rule,
    borderRadius: 99,
    paddingHorizontal: 8,
    paddingVertical: 1,
    overflow: 'hidden',
  },
  late: { color: '#a1281c', borderColor: '#e2b3ae' },
  editTitle: { flex: 1, fontWeight: '600', fontSize: 20, color: p.ink, paddingVertical: 4 },
  button: {
    backgroundColor: ACCENT,
    paddingVertical: 11,
    paddingHorizontal: 16,
    borderRadius: 12,
    alignItems: 'center',
    minHeight: 44,
    justifyContent: 'center',
  },
  buttonText: { fontWeight: '600', color: 'white', fontSize: 15 },
  quiet: { padding: 8, minHeight: 44, minWidth: 44, alignItems: 'center', justifyContent: 'center' },
  quietText: { color: ACCENT, fontWeight: '600', fontSize: 15 },
  editorBar: { paddingHorizontal: 10, paddingVertical: 4, borderBottomWidth: 1, borderColor: '#0000001a' },
});
