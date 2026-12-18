import { AppTitle } from '@suite/ui/web';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
} from 'react';
import {
  Archive,
  ArchiveRestore,
  ChevronDown,
  ChevronUp,
  Lightbulb,
  ListChecks,
  Pin,
  PinOff,
  Plus,
  RotateCcw,
  Search,
  Sparkles,
  Square,
  SquareCheck,
  Tag,
  Trash2,
  X,
} from 'lucide-react';
import type { AppProps, Workspace } from '@suite/workspace';
import { useWorkspace } from '@suite/ui';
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
  type View,
} from '../shared/schema';
import { syncLabel, useNotes, useSharedText, type Keep } from '../shared/useKeep';
import './keep.css';

export default function KeepApp({ workspace, onClose }: AppProps) {
  const state = useWorkspace(workspace);
  if (!state.space)
    return (
      <div className="keep">
        <AppTitle id="keep" />
        <div className="keep-empty">
          <p>Notes live in your personal workspace so your linked devices can share them.</p>
          <p>
            To use the workspace of another device, open Devices and join it first. Two separately
            created workspaces cannot be merged later.
          </p>
          <div className="keep-row">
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

function Board({ w, space }: { w: Workspace; space: string }) {
  const keep = useNotes(w, space);
  const state = useWorkspace(w);
  const [view, setView] = useState<View>({ kind: 'notes' });
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState<string | null>(null);
  const labels = useMemo(() => allLabels(keep.notes), [keep.notes]);
  const shown = useMemo(() => filterNotes(keep.notes, view, query), [keep.notes, view, query]);
  const { flushPending } = keep;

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

  useEffect(() => {
    if (view.kind === 'label' && !labels.includes(view.label)) setView({ kind: 'notes' });
  }, [labels, view]);

  const openNote = open ? keep.get(open) : null;
  useEffect(() => {
    if (open && keep.ready && !openNote) setOpen(null);
  }, [open, openNote, keep.ready]);

  const pinned = view.kind === 'trash' ? [] : shown.filter((n) => n.pinned);
  const others = view.kind === 'trash' ? shown : shown.filter((n) => !n.pinned);
  const tab = (v: View, text: string, key = text) => {
    const active = view.kind === v.kind && (v.kind !== 'label' || (view.kind === 'label' && view.label === v.label));
    return (
      <button key={key} className={active ? 'active' : ''} aria-pressed={active} onClick={() => setView(v)}>
        {text}
      </button>
    );
  };

  return (
    <div className="keep">
      <div className="keep-head">
        <AppTitle id="keep" />
        <label className="keep-search app-search">
          <Search size={17} />
          <input
            type="search"
            aria-label="Search notes"
            placeholder="Search notes"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </label>
        <small role="status">{syncLabel(state)}</small>
      </div>
      <nav className="keep-views" aria-label="Note views">
        {tab({ kind: 'notes' }, 'Notes')}
        {labels.map((l) => tab({ kind: 'label', label: l }, '# ' + l, 'label:' + l))}
        {tab({ kind: 'archive' }, 'Archive')}
        {tab({ kind: 'trash' }, 'Trash')}
      </nav>
      {keep.gone && (
        <div className="keep-banner" role="status">
          A note was deleted on another device.
          <button className="plain" aria-label="Dismiss" onClick={keep.clearGone}>
            <X size={16} />
          </button>
        </div>
      )}
      {(view.kind === 'notes' || view.kind === 'label') && (
        <Composer
          key={view.kind === 'label' ? view.label : ''}
          label={view.kind === 'label' ? view.label : undefined}
          create={async (draft) => {
            const doc = await keep.act(null, (data, s) => createNote(data, s, draft));
            if (doc) await keep.refresh(doc);
          }}
        />
      )}
      {!keep.ready ? (
        <p className="keep-muted">Opening notes…</p>
      ) : !shown.length ? (
        <div className="keep-none app-empty">
          <Lightbulb size={42} strokeWidth={1.4} />
          <p>
            {query
              ? 'No matching notes.'
              : view.kind === 'trash'
                ? 'Trash is empty.'
                : view.kind === 'archive'
                  ? 'Archived notes appear here.'
                  : 'Notes you add appear here.'}
          </p>
        </div>
      ) : (
        <>
          {pinned.length > 0 && <h2 className="keep-section">Pinned</h2>}
          {pinned.length > 0 && <Grid notes={pinned} keep={keep} open={setOpen} />}
          {pinned.length > 0 && others.length > 0 && <h2 className="keep-section">Others</h2>}
          <Grid notes={others} keep={keep} open={setOpen} />
        </>
      )}
      {openNote && (
        <Editor
          key={openNote.doc}
          w={w}
          note={openNote}
          keep={keep}
          labels={labels}
          close={() => {
            void keep.flushPending();
            setOpen(null);
          }}
        />
      )}
    </div>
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
  if (!active)
    return (
      <div className="keep-composer collapsed">
        <button className="keep-take" onClick={() => setActive(true)}>
          Take a note…
        </button>
        <button
          className="plain"
          aria-label="New list"
          title="New list"
          onClick={() => {
            setList(true);
            setActive(true);
          }}
        >
          <ListChecks size={19} />
        </button>
      </div>
    );
  return (
    <div className="keep-composer">
      <input
        aria-label="Title"
        placeholder="Title"
        className="keep-title"
        value={title}
        maxLength={200}
        onChange={(e) => setTitle(e.target.value)}
      />
      <textarea
        autoFocus
        aria-label={list ? 'List items, one per line' : 'Note'}
        placeholder={list ? 'One item per line' : 'Take a note…'}
        value={body}
        maxLength={8000}
        onChange={(e) => setBody(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) void save();
          if (e.key === 'Escape') reset();
        }}
      />
      <div className="keep-row">
        <button className="plain" aria-pressed={list} onClick={() => setList(!list)}>
          <ListChecks size={17} />
          {list ? 'List' : 'Text'}
        </button>
        {label && <span className="keep-chip">{label}</span>}
        <span className="keep-grow" />
        <button onClick={reset}>Cancel</button>
        <button className="primary" disabled={busy} onClick={() => void save()}>
          Add note
        </button>
      </div>
    </div>
  );
}

function Grid({ notes, keep, open }: { notes: Note[]; keep: Keep; open: (doc: string) => void }) {
  return (
    <div className="keep-grid">
      {notes.map((n) => (
        <Card key={n.doc} note={n} keep={keep} open={() => open(n.doc)} />
      ))}
    </div>
  );
}

const tint = (c: Color) =>
  ({ '--note': colors[c].web, '--note-ink': colors[c].ink }) as CSSProperties;

function Card({ note, keep, open }: { note: Note; keep: Keep; open: () => void }) {
  const todo = note.items.filter((i) => !i.done);
  const done = note.items.length - todo.length;
  return (
    <article
      className="keep-card"
      style={tint(note.color)}
      tabIndex={0}
      aria-label={note.title || 'Untitled note'}
      onClick={open}
      onKeyDown={(e) => {
        if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) {
          e.preventDefault();
          open();
        }
      }}
    >
      {keep.revived.has(note.doc) && (
        <p className="keep-revived">
          Restored: edited on another device while it was being deleted.
          <button
            className="plain"
            aria-label="Dismiss"
            onClick={(e) => {
              e.stopPropagation();
              keep.dismissRevived(note.doc);
            }}
          >
            <X size={14} />
          </button>
        </p>
      )}
      <div className="keep-card-head">
        {note.title ? <h3>{note.title}</h3> : <span />}
        {!note.trashed && (
          <button
            className="plain keep-pin"
            aria-label={note.pinned ? 'Unpin' : 'Pin'}
            aria-pressed={note.pinned}
            onClick={(e) => {
              e.stopPropagation();
              void keep.act(note.doc, (d, s) => setPinned(d, s, note.doc, !note.pinned));
            }}
          >
            {note.pinned ? <Pin size={16} fill="currentColor" /> : <Pin size={16} />}
          </button>
        )}
      </div>
      {note.body && <p className="keep-body">{note.body}</p>}
      {note.items.length > 0 && (
        <ul className="keep-preview">
          {todo.slice(0, 8).map((i) => (
            <li key={i.id}>
              <Check note={note} item={i} keep={keep} disabled={note.trashed} />
              <span>{i.text}</span>
            </li>
          ))}
          {todo.length > 8 && <li className="keep-muted">+ {todo.length - 8} more</li>}
          {done > 0 && (
            <li className="keep-muted">
              {done} checked item{done > 1 ? 's' : ''}
            </li>
          )}
        </ul>
      )}
      {isEmpty(note) && <p className="keep-muted">Empty note</p>}
      {note.labels.length > 0 && (
        <div className="keep-labels">
          {note.labels.map((l) => (
            <span key={l} className="keep-chip">
              {l}
            </span>
          ))}
        </div>
      )}
    </article>
  );
}

function Check({
  note,
  item,
  keep,
  disabled,
}: {
  note: Note;
  item: Item;
  keep: Keep;
  disabled?: boolean;
}) {
  return (
    <button
      className="plain keep-check"
      role="checkbox"
      aria-checked={item.done}
      aria-label={item.text || 'Item'}
      disabled={disabled}
      onClick={(e) => {
        e.stopPropagation();
        void keep.act(note.doc, (d, s) => setDone(d, s, note.doc, item.id, !item.done));
      }}
    >
      {item.done ? <SquareCheck size={18} /> : <Square size={18} />}
    </button>
  );
}

// Maps a UTF-16 caret position through the change from `before` to `after`.
function caret(p: number, before: string, after: string) {
  let s = 0;
  while (s < before.length && before[s] === after[s]) s++;
  let e = 0;
  while (
    e < Math.min(before.length, after.length) - s &&
    before[before.length - 1 - e] === after[after.length - 1 - e]
  )
    e++;
  if (p <= s) return p;
  if (p >= before.length - e) return p + after.length - before.length;
  return after.length - e;
}

// A title or body field over shared text. Keeps the caret in place when an
// edit from another device arrives while the field has focus.
function SharedField({
  value,
  write,
  multiline,
  label,
  placeholder,
  disabled,
  onSelectText,
  className,
}: {
  value: string;
  write: (before: string, after: string) => Promise<string | undefined>;
  multiline?: boolean;
  label: string;
  placeholder: string;
  disabled?: boolean;
  onSelectText?: (text: string) => void;
  className?: string;
}) {
  const [draft, change] = useSharedText(value, write);
  const ref = useRef<HTMLInputElement & HTMLTextAreaElement>(null);
  const typed = useRef(draft);
  const prev = useRef(draft);
  const sel = useRef<[number, number]>([0, 0]);
  useLayoutEffect(() => {
    const el = ref.current;
    if (el && draft !== typed.current && document.activeElement === el) {
      const [a, b] = sel.current;
      el.setSelectionRange(caret(a, prev.current, draft), caret(b, prev.current, draft));
    }
    prev.current = draft;
    typed.current = draft;
  }, [draft]);
  const props = {
    ref,
    className,
    'aria-label': label,
    placeholder,
    disabled,
    value: draft,
    onChange: (e: { target: { value: string } }) => {
      typed.current = e.target.value;
      change(e.target.value);
    },
    onSelect: () => {
      const el = ref.current;
      if (!el) return;
      sel.current = [el.selectionStart ?? 0, el.selectionEnd ?? 0];
      onSelectText?.(el.value.slice(sel.current[0], sel.current[1]));
    },
  };
  return multiline ? <textarea {...props} /> : <input {...props} />;
}

function Editor({
  w,
  note,
  keep,
  labels,
  close,
}: {
  w: Workspace;
  note: Note;
  keep: Keep;
  labels: string[];
  close: () => void;
}) {
  const doc = note.doc;
  const [selected, setSelected] = useState('');
  const [sent, setSent] = useState('');
  const [label, setLabel] = useState('');
  const [focus, setFocus] = useState<string | null>(null);
  const [showDone, setShowDone] = useState(true);
  const locked = note.trashed;
  const dialog = useRef<HTMLDivElement>(null);
  const writeText = useCallback(
    (field: 'title' | 'body') => async (before: string, after: string) => {
      const merged = await keep.act(doc, (d, s) => editText(d, s, doc, field, before, after));
      keep.flushSoon(doc);
      return merged;
    },
    [keep.act, keep.flushSoon, doc],
  );
  const writeTitle = useMemo(() => writeText('title'), [writeText]);
  const writeBody = useMemo(() => writeText('body'), [writeText]);
  useEffect(() => {
    const prior = document.activeElement as HTMLElement | null;
    dialog.current?.focus();
    return () => prior?.focus?.();
  }, []);
  const todo = note.items.filter((i) => !i.done);
  const done = note.items.filter((i) => i.done);
  const add = async (text: string, after?: string) => {
    const id = await keep.act(doc, (d, s) => addItem(d, s, doc, text, after));
    if (id) setFocus(id);
  };
  const move = (id: string, delta: -1 | 1) => {
    const to = stepTarget(note.items, id, delta);
    if (to !== null) void keep.act(doc, (d, s) => moveItem(d, s, doc, id, to));
  };
  const row = (i: Item) => (
    <ItemRow
      key={i.id}
      note={note}
      item={i}
      keep={keep}
      locked={locked}
      autoFocus={focus === i.id}
      add={(text) => void add(text, i.id)}
      move={(delta) => move(i.id, delta)}
    />
  );
  return (
    <div className="keep-overlay" onMouseDown={(e) => e.target === e.currentTarget && close()}>
      <div
        ref={dialog}
        className="keep-editor"
        role="dialog"
        aria-modal="true"
        aria-label={note.title || 'Note'}
        tabIndex={-1}
        style={tint(note.color)}
        onKeyDown={(e) => {
          if (e.key === 'Escape') close();
        }}
      >
        {locked && <p className="keep-muted">This note is in the trash. Restore it to edit.</p>}
        <SharedField
          className="keep-title"
          label="Title"
          placeholder="Title"
          value={note.title}
          write={writeTitle}
          disabled={locked}
        />
        <SharedField
          multiline
          className="keep-text"
          label="Note"
          placeholder="Note"
          value={note.body}
          write={writeBody}
          disabled={locked}
          onSelectText={setSelected}
        />
        <ul className="keep-items" aria-label="Checklist">
          {todo.map(row)}
        </ul>
        {!locked && <NewItem add={(text) => void add(text)} />}
        {done.length > 0 && (
          <>
            <button className="plain keep-toggle" onClick={() => setShowDone(!showDone)}>
              {showDone ? <ChevronUp size={16} /> : <ChevronDown size={16} />}
              {done.length} checked item{done.length > 1 ? 's' : ''}
            </button>
            {showDone && (
              <ul className="keep-items done" aria-label="Checked items">
                {done.map(row)}
              </ul>
            )}
          </>
        )}
        <div className="keep-labels">
          {note.labels.map((l) => (
            <span key={l} className="keep-chip">
              {l}
              {!locked && (
                <button
                  className="plain"
                  aria-label={'Remove label ' + l}
                  onClick={() => void keep.act(doc, (d, s) => removeLabel(d, s, doc, l))}
                >
                  <X size={12} />
                </button>
              )}
            </span>
          ))}
          {!locked && (
            <label className="keep-addlabel">
              <Tag size={14} />
              <input
                aria-label="Add label"
                placeholder="Add label"
                list="keep-labels"
                maxLength={40}
                value={label}
                onChange={(e) => setLabel(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && label.trim()) {
                    const l = label;
                    setLabel('');
                    void keep.act(doc, (d, s) => addLabel(d, s, doc, l));
                  }
                }}
              />
              <datalist id="keep-labels">
                {labels
                  .filter((l) => !note.labels.includes(l))
                  .map((l) => (
                    <option key={l} value={l} />
                  ))}
              </datalist>
            </label>
          )}
        </div>
        {!locked && (
          <div className="keep-colors" role="radiogroup" aria-label="Color">
            {(Object.keys(colors) as Color[]).map((c) => (
              <button
                key={c}
                role="radio"
                aria-checked={note.color === c}
                aria-label={colors[c].name}
                title={colors[c].name}
                className="keep-swatch"
                style={{ background: colors[c].web }}
                onClick={() => void keep.act(doc, (d, s) => setColor(d, s, doc, c))}
              />
            ))}
          </div>
        )}
        <div className="keep-row keep-tools">
          {locked ? (
            <>
              <button onClick={() => void keep.act(doc, (d, s) => setTrashed(d, s, doc, false))}>
                <RotateCcw size={16} />
                Restore
              </button>
              <button
                onClick={() => {
                  if (!confirm('Delete this note on every linked device?')) return;
                  keep.forget(doc);
                  void keep.act(null, (d, s) => deleteForever(d, s, doc));
                  close();
                }}
              >
                <Trash2 size={16} />
                Delete forever
              </button>
            </>
          ) : (
            <>
              <button
                className="plain"
                aria-label={note.pinned ? 'Unpin' : 'Pin'}
                title={note.pinned ? 'Unpin' : 'Pin'}
                onClick={() => void keep.act(doc, (d, s) => setPinned(d, s, doc, !note.pinned))}
              >
                {note.pinned ? <PinOff size={17} /> : <Pin size={17} />}
              </button>
              <button
                className="plain"
                aria-label={note.archived ? 'Unarchive' : 'Archive'}
                title={note.archived ? 'Unarchive' : 'Archive'}
                onClick={() => {
                  void keep.act(doc, (d, s) => setArchived(d, s, doc, !note.archived));
                  close();
                }}
              >
                {note.archived ? <ArchiveRestore size={17} /> : <Archive size={17} />}
              </button>
              <button
                className="plain"
                aria-label="Move to trash"
                title="Move to trash"
                onClick={() => {
                  void keep.act(doc, (d, s) => setTrashed(d, s, doc, true));
                  close();
                }}
              >
                <Trash2 size={17} />
              </button>
              <button
                className="plain"
                title="Share the selected text, or the whole note, with the AI app"
                onClick={() => {
                  const event = aiSelection(note, selected);
                  w.publish(event);
                  setSent(selected.trim() ? 'Selection sent to AI' : 'Note sent to AI');
                }}
              >
                <Sparkles size={17} />
                {selected.trim() ? 'Send selection to AI' : 'Send to AI'}
              </button>
            </>
          )}
          <span className="keep-grow" />
          {sent && <small role="status">{sent}</small>}
          <small className="keep-muted">
            Edited {note.edited ? new Date(note.edited).toLocaleString() : '—'}
          </small>
          <button onClick={close}>Close</button>
        </div>
      </div>
    </div>
  );
}

function ItemRow({
  note,
  item,
  keep,
  locked,
  autoFocus,
  add,
  move,
}: {
  note: Note;
  item: Item;
  keep: Keep;
  locked: boolean;
  autoFocus: boolean;
  add: (text: string) => void;
  move: (delta: -1 | 1) => void;
}) {
  const [text, setText] = useState(item.text);
  const [editing, setEditing] = useState(false);
  useEffect(() => {
    if (!editing) setText(item.text);
  }, [item.text, editing]);
  const commit = () => {
    setEditing(false);
    const t = text.trim();
    if (t && t !== item.text)
      void keep.act(note.doc, (d, s) => setItemText(d, s, note.doc, item.id, t));
    // A blank row added with Enter and left empty goes away.
    else if (!t && !item.text)
      void keep.act(note.doc, (d, s) => removeItem(d, s, note.doc, item.id));
    else setText(item.text);
  };
  const key = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      commit();
      add('');
    } else if (e.key === 'ArrowUp' && e.altKey) {
      e.preventDefault();
      move(-1);
    } else if (e.key === 'ArrowDown' && e.altKey) {
      e.preventDefault();
      move(1);
    }
  };
  return (
    <li className={item.done ? 'done' : ''}>
      <Check note={note} item={item} keep={keep} disabled={locked} />
      <input
        aria-label="Item"
        placeholder="List item"
        autoFocus={autoFocus}
        disabled={locked}
        value={text}
        maxLength={500}
        onFocus={() => setEditing(true)}
        onChange={(e) => setText(e.target.value)}
        onBlur={commit}
        onKeyDown={key}
      />
      {!locked && (
        <span className="keep-itemtools">
          <button className="plain" aria-label="Move up" title="Move up (⌥↑)" onClick={() => move(-1)}>
            <ChevronUp size={15} />
          </button>
          <button className="plain" aria-label="Move down" title="Move down (⌥↓)" onClick={() => move(1)}>
            <ChevronDown size={15} />
          </button>
          <button
            className="plain"
            aria-label="Remove item"
            onClick={() => void keep.act(note.doc, (d, s) => removeItem(d, s, note.doc, item.id))}
          >
            <X size={15} />
          </button>
        </span>
      )}
    </li>
  );
}

function NewItem({ add }: { add: (text: string) => void }) {
  const [text, setText] = useState('');
  const submit = () => {
    if (!text.trim()) return;
    add(text.trim());
    setText('');
  };
  return (
    <div className="keep-newitem">
      <Plus size={17} />
      <input
        aria-label="New list item"
        placeholder="List item"
        value={text}
        maxLength={500}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            submit();
          }
        }}
        onBlur={submit}
      />
    </div>
  );
}
