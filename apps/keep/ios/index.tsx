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
  Archive,
  ArchiveRestore,
  ChevronDown,
  ChevronUp,
  ListChecks,
  Pin,
  Plus,
  RotateCcw,
  Sparkles,
  Square,
  SquareCheck,
  Trash2,
  X,
} from 'lucide-react-native';
import type { AppProps, Workspace } from '@suite/workspace';
import { palette as p, useWorkspace } from '@suite/ui';
import {
  addItem,
  addLabel,
  aiSelection,
  createNote,
  deleteForever,
  editText,
  moveItem,
  removeItem,
  removeLabel,
  setArchived,
  setColor,
  setDone,
  setItemText,
  setPinned,
  setTrashed,
  stepTarget,
} from '../shared/notes';
import {
  allLabels,
  colors,
  filterNotes,
  isEmpty,
  type Color,
  type Item,
  type Note,
  type View as NoteView,
} from '../shared/schema';
import { syncLabel, useNotes, useSharedText, type Keep } from '../shared/useKeep';
import { deviceNoun } from '@suite/ui/native';

export default function KeepPhone({ workspace, onClose }: AppProps) {
  const state = useWorkspace(workspace);
  if (!state.space)
    return (
      <View style={s.page}>
        <View style={[s.panel, { margin: 18 }]}>
          <Text style={s.head}>Link this {deviceNoun} first</Text>
          <Text style={s.muted}>
            Keep stores notes in the workspace you share with your Mac. Open Devices and scan the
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

function Board({ w, space }: { w: Workspace; space: string }) {
  const keep = useNotes(w, space);
  const state = useWorkspace(w);
  const [view, setView] = useState<NoteView>({ kind: 'notes' });
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState<string | null>(null);
  const labels = useMemo(() => allLabels(keep.notes), [keep.notes]);
  const shown = useMemo(() => filterNotes(keep.notes, view, query), [keep.notes, view, query]);
  const { flushPending } = keep;

  useEffect(() => {
    const sub = AppState.addEventListener('change', (v) => {
      if (v !== 'active') void flushPending();
    });
    return () => sub.remove();
  }, [flushPending]);
  useEffect(() => {
    if (view.kind === 'label' && !labels.includes(view.label)) setView({ kind: 'notes' });
  }, [labels, view]);

  const openNote = open ? keep.get(open) : null;
  useEffect(() => {
    if (open && keep.ready && !openNote) setOpen(null);
  }, [open, openNote, keep.ready]);

  if (openNote)
    return (
      <Editor
        key={openNote.doc}
        w={w}
        note={openNote}
        keep={keep}
        close={() => {
          void keep.flushPending();
          setOpen(null);
        }}
      />
    );

  const views: [NoteView, string][] = [
    [{ kind: 'notes' }, 'Notes'],
    ...labels.map((l): [NoteView, string] => [{ kind: 'label', label: l }, '# ' + l]),
    [{ kind: 'archive' }, 'Archive'],
    [{ kind: 'trash' }, 'Trash'],
  ];
  const same = (v: NoteView) =>
    v.kind === view.kind && (v.kind !== 'label' || (view.kind === 'label' && v.label === view.label));
  return (
    <KeyboardAvoidingView style={s.page} behavior="padding">
      <ScrollView contentContainerStyle={s.content} keyboardShouldPersistTaps="handled">
        <View style={s.row}>
          <Text accessibilityRole="header" style={s.title}>Keep</Text>
          <Text style={s.muted}>{syncLabel(state)}</Text>
        </View>
        <TextInput
          style={s.input}
          placeholder="Search notes"
          accessibilityLabel="Search notes"
          clearButtonMode="while-editing"
          value={query}
          onChangeText={setQuery}
        />
        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 8 }}>
          {views.map(([v, label]) => (
            <Pressable
              key={label}
              accessibilityRole="button"
              accessibilityState={{ selected: same(v) }}
              onPress={() => setView(v)}
              style={[s.tab, same(v) && s.tabOn]}
            >
              <Text style={[s.tabText, same(v) && { color: 'white' }]}>{label}</Text>
            </Pressable>
          ))}
        </ScrollView>
        {keep.gone && (
          <Pressable onPress={keep.clearGone} style={s.banner}>
            <Text style={s.bannerText}>A note was deleted on another device. ×</Text>
          </Pressable>
        )}
        {(view.kind === 'notes' || view.kind === 'label') && (
          <Composer
            key={view.kind === 'label' ? view.label : ''}
            label={view.kind === 'label' ? view.label : undefined}
            create={async (draft) => {
              const doc = await keep.act(null, (d, sp) => createNote(d, sp, draft));
              if (doc) await keep.refresh(doc);
            }}
          />
        )}
        {!keep.ready ? (
          <Text style={s.muted}>Opening notes…</Text>
        ) : !shown.length ? (
          <EmptyState id="keep">
            {query
              ? 'No matching notes.'
              : view.kind === 'trash'
                ? 'Trash is empty.'
                : view.kind === 'archive'
                  ? 'Archived notes appear here.'
                  : 'Notes you add appear here.'}
          </EmptyState>
        ) : (
          shown.map((n) => <Card key={n.doc} note={n} keep={keep} open={() => setOpen(n.doc)} />)
        )}
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

function Composer({
  label,
  create,
}: {
  label?: string;
  create: (draft: Parameters<typeof createNote>[2]) => Promise<void>;
}) {
  const [active, setActive] = useState(false);
  const [list, setList] = useState(false);
  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  const [busy, setBusy] = useState(false);
  const reset = () => {
    setActive(false);
    setList(false);
    setTitle('');
    setBody('');
  };
  if (!active)
    return (
      <View style={[s.panel, s.row]}>
        <Pressable accessibilityRole="button" style={{ flex: 1 }} onPress={() => setActive(true)}>
          <Text style={s.muted}>Take a note…</Text>
        </Pressable>
        <Btn
          quiet
          text="New list"
          press={() => {
            setList(true);
            setActive(true);
          }}
        >
          <ListChecks color={p.ink} size={21} />
        </Btn>
      </View>
    );
  const save = async () => {
    const lines = body.split('\n').filter((l) => l.trim());
    if (busy || (!title.trim() && !lines.length)) return reset();
    setBusy(true);
    await create({
      title: title.trim(),
      body: list ? '' : body,
      items: list ? lines : [],
      labels: label ? [label] : [],
    });
    setBusy(false);
    reset();
  };
  return (
    <View style={s.panel}>
      <TextInput
        style={s.noteTitle}
        placeholder="Title"
        accessibilityLabel="Title"
        maxLength={200}
        value={title}
        onChangeText={setTitle}
      />
      <TextInput
        autoFocus
        multiline
        style={[s.body, { minHeight: 80 }]}
        placeholder={list ? 'One item per line' : 'Take a note…'}
        accessibilityLabel={list ? 'List items, one per line' : 'Note'}
        maxLength={8000}
        value={body}
        onChangeText={setBody}
      />
      <View style={s.row}>
        <Btn quiet text={list ? 'List' : 'Text'} press={() => setList(!list)} />
        <View style={{ flexDirection: 'row', gap: 8 }}>
          <Btn quiet text="Cancel" press={reset} />
          <Btn text="Add note" disabled={busy} press={() => void save()} />
        </View>
      </View>
    </View>
  );
}

function CheckBox({ note, item, keep }: { note: Note; item: Item; keep: Keep }) {
  const Icon = item.done ? SquareCheck : Square;
  return (
    <Pressable
      accessibilityRole="checkbox"
      accessibilityState={{ checked: item.done, disabled: note.trashed }}
      accessibilityLabel={item.text || 'Item'}
      disabled={note.trashed}
      hitSlop={10}
      onPress={() => void keep.act(note.doc, (d, sp) => setDone(d, sp, note.doc, item.id, !item.done))}
      style={{ padding: 4 }}
    >
      <Icon color={colors[note.color].ink} size={22} />
    </Pressable>
  );
}

function Card({ note, keep, open }: { note: Note; keep: Keep; open: () => void }) {
  const todo = note.items.filter((i) => !i.done);
  const done = note.items.length - todo.length;
  const ink = colors[note.color].ink;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={'Open ' + (note.title || 'note')}
      onPress={open}
      style={({ pressed }) => [
        s.card,
        { backgroundColor: colors[note.color].web, opacity: pressed ? 0.85 : 1 },
      ]}
    >
      {keep.revived.has(note.doc) && (
        <Pressable onPress={() => keep.dismissRevived(note.doc)} style={s.banner}>
          <Text style={s.bannerText}>
            Restored: edited on another device while it was being deleted. ×
          </Text>
        </Pressable>
      )}
      <View style={s.row}>
        <Text style={[s.cardTitle, { color: ink }]}>{note.title}</Text>
        {note.pinned && <Pin color={ink} size={16} fill={ink} />}
      </View>
      {!!note.body && (
        <Text numberOfLines={8} style={[s.body, { color: ink }]}>
          {note.body}
        </Text>
      )}
      {todo.slice(0, 8).map((i) => (
        <View key={i.id} style={s.itemRow}>
          <CheckBox note={note} item={i} keep={keep} />
          <Text style={[s.body, { color: ink, flex: 1 }]}>{i.text}</Text>
        </View>
      ))}
      {todo.length > 8 && <Text style={s.muted}>+ {todo.length - 8} more</Text>}
      {done > 0 && (
        <Text style={s.muted}>
          {done} checked item{done > 1 ? 's' : ''}
        </Text>
      )}
      {isEmpty(note) && <Text style={s.muted}>Empty note</Text>}
      {note.labels.length > 0 && (
        <View style={s.chips}>
          {note.labels.map((l) => (
            <Text key={l} style={s.chip}>
              {l}
            </Text>
          ))}
        </View>
      )}
    </Pressable>
  );
}

function SharedInput({
  value,
  write,
  multiline,
  label,
  style,
  editable,
  onSelectText,
}: {
  value: string;
  write: (before: string, after: string) => Promise<string | undefined>;
  multiline?: boolean;
  label: string;
  style: object;
  editable: boolean;
  onSelectText?: (text: string) => void;
}) {
  const [draft, change] = useSharedText(value, write);
  return (
    <TextInput
      multiline={multiline}
      accessibilityLabel={label}
      placeholder={label}
      editable={editable}
      style={style}
      value={draft}
      onChangeText={change}
      onSelectionChange={(e) => {
        const { start, end } = e.nativeEvent.selection;
        onSelectText?.(draft.slice(start, end));
      }}
    />
  );
}

function Editor({
  w,
  note,
  keep,
  close,
}: {
  w: Workspace;
  note: Note;
  keep: Keep;
  close: () => void;
}) {
  const doc = note.doc;
  const locked = note.trashed;
  const ink = colors[note.color].ink;
  const [selected, setSelected] = useState('');
  const [sent, setSent] = useState('');
  const [label, setLabel] = useState('');
  const [item, setItem] = useState('');
  const [showDone, setShowDone] = useState(true);
  const writeText = useCallback(
    (field: 'title' | 'body') => async (before: string, after: string) => {
      const merged = await keep.act(doc, (d, sp) => editText(d, sp, doc, field, before, after));
      keep.flushSoon(doc);
      return merged;
    },
    [keep.act, keep.flushSoon, doc],
  );
  const writeTitle = useMemo(() => writeText('title'), [writeText]);
  const writeBody = useMemo(() => writeText('body'), [writeText]);
  const todo = note.items.filter((i) => !i.done);
  const done = note.items.filter((i) => i.done);
  const move = (id: string, delta: -1 | 1) => {
    const to = stepTarget(note.items, id, delta);
    if (to !== null) void keep.act(doc, (d, sp) => moveItem(d, sp, doc, id, to));
  };
  const row = (i: Item) => (
    <ItemRow key={i.id} note={note} item={i} keep={keep} move={(delta) => move(i.id, delta)} />
  );
  const tool = (text: string, Icon: typeof Pin, press: () => void) => (
    <Btn quiet text={text} press={press}>
      <Icon color={ink} size={21} />
    </Btn>
  );
  return (
    <KeyboardAvoidingView
      style={[s.page, { backgroundColor: colors[note.color].web }]}
      behavior="padding"
    >
      <View style={[s.row, s.editorBar]}>
        <Btn quiet text="Done" press={close} />
        <View style={{ flexDirection: 'row', gap: 4 }}>
          {locked ? (
            <>
              {tool('Restore', RotateCcw, () =>
                void keep.act(doc, (d, sp) => setTrashed(d, sp, doc, false)),
              )}
              {tool('Delete forever', Trash2, () =>
                Alert.alert('Delete forever?', 'The note is removed on every linked device.', [
                  { text: 'Cancel' },
                  {
                    text: 'Delete',
                    style: 'destructive',
                    onPress: () => {
                      keep.forget(doc);
                      void keep.act(null, (d, sp) => deleteForever(d, sp, doc));
                      close();
                    },
                  },
                ]),
              )}
            </>
          ) : (
            <>
              {tool(note.pinned ? 'Unpin' : 'Pin', Pin, () =>
                void keep.act(doc, (d, sp) => setPinned(d, sp, doc, !note.pinned)),
              )}
              {tool(note.archived ? 'Unarchive' : 'Archive', note.archived ? ArchiveRestore : Archive, () => {
                void keep.act(doc, (d, sp) => setArchived(d, sp, doc, !note.archived));
                close();
              })}
              {tool('Move to trash', Trash2, () => {
                void keep.act(doc, (d, sp) => setTrashed(d, sp, doc, true));
                close();
              })}
              {tool(selected.trim() ? 'Send selection to AI' : 'Send to AI', Sparkles, () => {
                w.publish(aiSelection(note, selected));
                setSent(selected.trim() ? 'Selection sent to AI' : 'Note sent to AI');
              })}
            </>
          )}
        </View>
      </View>
      <ScrollView contentContainerStyle={s.content} keyboardShouldPersistTaps="handled">
        {locked && <Text style={s.muted}>This note is in the trash. Restore it to edit.</Text>}
        {!!sent && <Text style={s.muted}>{sent}</Text>}
        <SharedInput
          label="Title"
          value={note.title}
          write={writeTitle}
          editable={!locked}
          style={[s.noteTitle, { color: ink }]}
        />
        <SharedInput
          multiline
          label="Note"
          value={note.body}
          write={writeBody}
          editable={!locked}
          style={[s.body, { color: ink, minHeight: 60 }]}
          onSelectText={setSelected}
        />
        {todo.map(row)}
        {!locked && (
          <View style={s.itemRow}>
            <Plus color={ink} size={20} style={{ margin: 5 }} />
            <TextInput
              style={[s.body, { flex: 1, color: ink }]}
              placeholder="List item"
              accessibilityLabel="New list item"
              maxLength={500}
              value={item}
              onChangeText={setItem}
              submitBehavior="submit"
              returnKeyType="next"
              onSubmitEditing={() => {
                const t = item.trim();
                if (!t) return;
                setItem('');
                void keep.act(doc, (d, sp) => addItem(d, sp, doc, t));
              }}
            />
          </View>
        )}
        {done.length > 0 && (
          <Pressable accessibilityRole="button" onPress={() => setShowDone(!showDone)} style={s.itemRow}>
            {showDone ? <ChevronUp color={ink} size={18} /> : <ChevronDown color={ink} size={18} />}
            <Text style={s.muted}>
              {done.length} checked item{done.length > 1 ? 's' : ''}
            </Text>
          </Pressable>
        )}
        {showDone && done.map(row)}
        <View style={s.chips}>
          {note.labels.map((l) => (
            <Pressable
              key={l}
              accessibilityRole="button"
              accessibilityLabel={'Remove label ' + l}
              disabled={locked}
              onPress={() => void keep.act(doc, (d, sp) => removeLabel(d, sp, doc, l))}
            >
              <Text style={s.chip}>{l}{locked ? '' : '  ×'}</Text>
            </Pressable>
          ))}
          {!locked && (
            <TextInput
              style={[s.chip, { minWidth: 110 }]}
              placeholder="Add label"
              accessibilityLabel="Add label"
              autoCapitalize="none"
              maxLength={40}
              value={label}
              onChangeText={setLabel}
              onSubmitEditing={() => {
                const l = label;
                setLabel('');
                if (l.trim()) void keep.act(doc, (d, sp) => addLabel(d, sp, doc, l));
              }}
            />
          )}
        </View>
        {!locked && (
          <View style={s.chips} accessibilityRole="radiogroup" accessibilityLabel="Color">
            {(Object.keys(colors) as Color[]).map((c) => (
              <Pressable
                key={c}
                accessibilityRole="radio"
                accessibilityLabel={colors[c].name}
                accessibilityState={{ checked: note.color === c }}
                onPress={() => void keep.act(doc, (d, sp) => setColor(d, sp, doc, c))}
                style={[
                  s.swatch,
                  { backgroundColor: colors[c].web },
                  note.color === c && { borderColor: p.accent, borderWidth: 3 },
                ]}
              />
            ))}
          </View>
        )}
        <Text style={s.muted}>
          Edited {note.edited ? new Date(note.edited).toLocaleString() : '—'}
        </Text>
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

function ItemRow({
  note,
  item,
  keep,
  move,
}: {
  note: Note;
  item: Item;
  keep: Keep;
  move: (delta: -1 | 1) => void;
}) {
  const [text, setText] = useState(item.text);
  const [editing, setEditing] = useState(false);
  const ink = colors[note.color].ink;
  useEffect(() => {
    if (!editing) setText(item.text);
  }, [item.text, editing]);
  const commit = () => {
    setEditing(false);
    const t = text.trim();
    if (t && t !== item.text)
      void keep.act(note.doc, (d, sp) => setItemText(d, sp, note.doc, item.id, t));
    else setText(item.text);
  };
  return (
    <View style={s.itemRow}>
      <CheckBox note={note} item={item} keep={keep} />
      <TextInput
        style={[
          s.body,
          { flex: 1, color: ink },
          item.done && { textDecorationLine: 'line-through', opacity: 0.6 },
        ]}
        accessibilityLabel="Item"
        editable={!note.trashed}
        maxLength={500}
        value={text}
        onFocus={() => setEditing(true)}
        onChangeText={setText}
        onBlur={commit}
        onSubmitEditing={commit}
      />
      {!note.trashed && (
        <>
          <Btn quiet text="Move up" press={() => move(-1)}>
            <ChevronUp color={ink} size={18} />
          </Btn>
          <Btn quiet text="Move down" press={() => move(1)}>
            <ChevronDown color={ink} size={18} />
          </Btn>
          <Btn
            quiet
            text="Remove item"
            press={() => void keep.act(note.doc, (d, sp) => removeItem(d, sp, note.doc, item.id))}
          >
            <X color={ink} size={18} />
          </Btn>
        </>
      )}
    </View>
  );
}

const s = StyleSheet.create({
  page: { flex: 1, backgroundColor: p.paper },
  content: { padding: 18, gap: 12, paddingBottom: 60 },
  title: { fontWeight: '700', color: p.ink, fontSize: 32, letterSpacing: -1 },
  head: { fontWeight: '600', fontSize: 19, color: p.ink },
  row: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 10 },
  muted: { color: p.muted, fontSize: 14 },
  panel: {
    backgroundColor: 'white',
    padding: 14,
    borderRadius: 16,
    gap: 8,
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
  tabOn: { backgroundColor: p.accent, borderColor: p.accent },
  tabText: { color: p.ink, fontWeight: '500' },
  banner: { backgroundColor: '#fff4d6', padding: 10, borderRadius: 10 },
  bannerText: { color: '#5c4300', fontSize: 13 },
  card: {
    borderRadius: 16,
    padding: 14,
    gap: 6,
    borderWidth: 1,
    borderColor: '#0000001c',
  },
  cardTitle: { fontWeight: '600', fontSize: 17, flex: 1 },
  noteTitle: { fontWeight: '600', fontSize: 20, color: p.ink, paddingVertical: 4 },
  body: { fontSize: 16, lineHeight: 22, color: p.ink },
  itemRow: { flexDirection: 'row', alignItems: 'center', gap: 4, minHeight: 40 },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, alignItems: 'center' },
  chip: {
    fontSize: 13,
    color: p.ink,
    backgroundColor: '#0000000f',
    borderRadius: 99,
    paddingVertical: 5,
    paddingHorizontal: 11,
    overflow: 'hidden',
  },
  swatch: { width: 34, height: 34, borderRadius: 17, borderWidth: 1, borderColor: '#00000029' },
  button: {
    backgroundColor: p.accent,
    paddingVertical: 11,
    paddingHorizontal: 16,
    borderRadius: 12,
    alignItems: 'center',
    minHeight: 44,
    justifyContent: 'center',
  },
  buttonText: { fontWeight: '600', color: 'white', fontSize: 15 },
  quiet: { padding: 8, minHeight: 44, minWidth: 44, alignItems: 'center', justifyContent: 'center' },
  quietText: { color: p.accent, fontWeight: '600', fontSize: 15 },
  editorBar: { paddingHorizontal: 10, paddingVertical: 4, borderBottomWidth: 1, borderColor: '#0000001a' },
});
