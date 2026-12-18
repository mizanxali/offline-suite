import { AppTitle } from '@suite/ui/web';
import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import {
  Circle,
  Eraser,
  Hand,
  Maximize,
  Minus,
  MoveUpRight,
  Pencil,
  Plus,
  Square,
  StickyNote,
  Trash2,
  Undo2,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import type { AppProps, Workspace } from '@suite/workspace';
import { useWorkspace } from '@suite/ui';
import {
  HOME,
  fitView,
  intersects,
  panBy,
  shapePath,
  toWorld,
  visibleBounds,
  zoomAt,
  type Tool,
  type View,
} from '../shared/geometry';
import { qForZoom, type Point } from '../shared/points';
import type { BoardSession } from '../shared/session';
import type { LivePreview } from '../shared/preview';
import {
  INKS,
  NOTE_COLORS,
  NOTE_SIZE,
  NOTE_TEXT_MAX,
  WIDTHS,
  type Note,
  type NoteColor,
  type Stroke,
} from '../shared/schema';
import { boardTitle, syncLabel, useBoardSession, useBoards, useSharedText } from '../shared/useCanvas';
import './canvas.css';

type Mode = Tool | 'hand' | 'note' | 'eraser';
const MODES: { mode: Mode; label: string; key: string; icon: typeof Pencil }[] = [
  { mode: 'hand', label: 'Move and select', key: 'h', icon: Hand },
  { mode: 'pen', label: 'Pen', key: 'p', icon: Pencil },
  { mode: 'rect', label: 'Rectangle', key: 'r', icon: Square },
  { mode: 'ellipse', label: 'Ellipse', key: 'o', icon: Circle },
  { mode: 'line', label: 'Line', key: 'l', icon: Minus },
  { mode: 'arrow', label: 'Arrow', key: 'a', icon: MoveUpRight },
  { mode: 'note', label: 'Sticky note', key: 'n', icon: StickyNote },
  { mode: 'eraser', label: 'Eraser', key: 'e', icon: Eraser },
];
const drawing = (m: Mode): m is Tool => m === 'pen' || m === 'rect' || m === 'ellipse' || m === 'line' || m === 'arrow';

export default function CanvasApp({ workspace, onClose }: AppProps) {
  const state = useWorkspace(workspace);
  if (!state.space)
    return (
      <div className="canvas-app">
        <AppTitle id="canvas" />
        <div className="cv-empty">
          <p>Boards live in your personal workspace so your linked devices can draw on them together.</p>
          <p>
            To use the workspace of another device, open Devices and join it first. Two separately created
            workspaces cannot be merged later.
          </p>
          <div className="cv-row">
            <button
              className="primary"
              onClick={() => workspace.create().catch(() => workspace.report('Could not create a workspace.'))}
            >
              Create workspace on this device
            </button>
            <button onClick={onClose}>Back</button>
          </div>
        </div>
      </div>
    );
  return <Boards key={state.space} w={workspace} space={state.space} />;
}

function Boards({ w, space }: { w: Workspace; space: string }) {
  const state = useWorkspace(w);
  const { boards, ready, create, rename, remove } = useBoards(w, space);
  const [picked, setPicked] = useState<string | null>(null);
  // Open the most recently edited board, so a sketch from the phone shows up.
  const current = boards.find((b) => b.id === picked) ?? boards[0] ?? null;

  const add = async () => {
    const id = await create();
    if (id) setPicked(id);
  };

  return (
    <div className="canvas-app">
      <div className="cv-head">
        <AppTitle id="canvas" />
        {boards.length > 0 && (
          <select
            aria-label="Board"
            value={current?.id ?? ''}
            onChange={(e) => setPicked(e.target.value)}
          >
            {boards.map((b) => (
              <option key={b.id} value={b.id}>
                {boardTitle(b)}
              </option>
            ))}
          </select>
        )}
        {current && (
          <TitleField
            key={current.id}
            value={current.title}
            save={(before, after) => rename(current.id, before, after)}
          />
        )}
        <button onClick={() => void add()}>
          <Plus size={16} /> New board
        </button>
        {current && (
          <button
            className="plain"
            title="Delete board"
            aria-label="Delete board"
            onClick={() => {
              if (confirm(`Delete “${boardTitle(current)}” on every device?`)) {
                void remove(current.id);
                setPicked(null);
              }
            }}
          >
            <Trash2 size={17} />
          </button>
        )}
        <small>{syncLabel(state)}</small>
      </div>
      {!ready ? (
        <p className="cv-muted">Opening boards…</p>
      ) : current ? (
        <BoardView key={current.id} w={w} space={space} board={current.id} />
      ) : (
        <div className="cv-empty app-empty">
          <Pencil size={36} />
          <p>Start a board to sketch together on your linked devices.</p>
          <button className="primary" onClick={() => void add()}>
            <Plus size={16} /> New board
          </button>
        </div>
      )}
    </div>
  );
}

function TitleField({ value, save }: { value: string; save: (before: string, after: string) => Promise<unknown> }) {
  const [draft, setDraft] = useState(value);
  const base = useRef(value);
  const editing = useRef(false);
  useEffect(() => {
    if (!editing.current) {
      base.current = value;
      setDraft(value);
    }
  }, [value]);
  const commit = () => {
    editing.current = false;
    if (draft !== base.current) void save(base.current, draft);
  };
  return (
    <input
      className="cv-title"
      aria-label="Board title"
      placeholder="Untitled board"
      maxLength={80}
      value={draft}
      onFocus={() => {
        editing.current = true;
        base.current = value;
      }}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
        if (e.key === 'Escape') {
          setDraft(base.current);
          editing.current = false;
        }
      }}
    />
  );
}

// ---- Board ------------------------------------------------------------------------

type Gesture =
  | { kind: 'draw' }
  | { kind: 'pan'; last: Point }
  | { kind: 'erase'; ids: Set<string> }
  | { kind: 'pinch'; mid: Point; spread: number };

function BoardView({ w, space, board }: { w: Workspace; space: string; board: string }) {
  const { session } = useBoardSession(w, space, board);
  const stage = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ width: 800, height: 520 });
  const [view, setView] = useState<View>(HOME);
  const [mode, setMode] = useState<Mode>('pen');
  const [ink, setInk] = useState<string>(INKS[0].key);
  const [width, setWidth] = useState<number>(WIDTHS[1]);
  const [noteColor, setNoteColor] = useState<NoteColor>('yellow');
  const [selected, setSelected] = useState<string | null>(null);
  const [erasing, setErasing] = useState<ReadonlySet<string>>(new Set());
  const gesture = useRef<Gesture | null>(null);
  const pointers = useRef(new Map<number, Point>());
  const spaceHeld = useRef(false);
  const fitted = useRef(false);
  const viewRef = useRef(view);
  viewRef.current = view;

  useEffect(() => {
    const el = stage.current;
    if (!el) return;
    const ro = new ResizeObserver(([entry]) =>
      setSize({ width: entry.contentRect.width, height: entry.contentRect.height }),
    );
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Fit the drawing once when the board opens.
  useEffect(() => {
    if (!session || fitted.current) return;
    fitted.current = true;
    const b = session.contentBounds();
    if (b) setView(fitView(b, size.width, size.height, 48));
  }, [session, size]);

  // Flush note typing when the page is hidden or closed.
  useEffect(() => {
    if (!session) return;
    const hide = () => {
      if (document.visibilityState === 'hidden') void session.flushNotes();
    };
    const leave = () => void session.flushNotes();
    document.addEventListener('visibilitychange', hide);
    window.addEventListener('pagehide', leave);
    return () => {
      document.removeEventListener('visibilitychange', hide);
      window.removeEventListener('pagehide', leave);
    };
  }, [session]);

  const local = useCallback((e: { clientX: number; clientY: number }): Point => {
    const r = stage.current!.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  }, []);

  // Wheel: pan, or zoom with ctrl (trackpad pinch) or cmd.
  useEffect(() => {
    const el = stage.current;
    if (!el) return;
    const wheel = (e: WheelEvent) => {
      e.preventDefault();
      const p = local(e);
      if (e.ctrlKey || e.metaKey) setView((v) => zoomAt(v, p.x, p.y, Math.exp(-e.deltaY * 0.01)));
      else setView((v) => panBy(v, -e.deltaX, -e.deltaY));
    };
    el.addEventListener('wheel', wheel, { passive: false });
    return () => el.removeEventListener('wheel', wheel);
  }, [local]);

  // Keyboard shortcuts, except while typing.
  useEffect(() => {
    const typing = (t: EventTarget | null) =>
      t instanceof HTMLElement && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName));
    const down = (e: KeyboardEvent) => {
      if (typing(e.target)) return;
      if (e.key === ' ') {
        spaceHeld.current = true;
        e.preventDefault();
        return;
      }
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        void session?.undo();
        return;
      }
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === 'Escape') {
        session?.cancel();
        setSelected(null);
        return;
      }
      if ((e.key === 'Delete' || e.key === 'Backspace') && selected) {
        void session?.deleteNote(selected);
        setSelected(null);
        return;
      }
      const m = MODES.find((x) => x.key === e.key.toLowerCase());
      if (m) setMode(m.mode);
    };
    const up = (e: KeyboardEvent) => {
      if (e.key === ' ') spaceHeld.current = false;
    };
    window.addEventListener('keydown', down);
    window.addEventListener('keyup', up);
    return () => {
      window.removeEventListener('keydown', down);
      window.removeEventListener('keyup', up);
    };
  }, [session, selected]);

  const twoFingers = () => {
    const [a, b] = [...pointers.current.values()];
    return { mid: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }, spread: Math.hypot(a.x - b.x, a.y - b.y) };
  };

  const eraseAt = (g: Extract<Gesture, { kind: 'erase' }>, p: Point) => {
    if (!session) return;
    const v = viewRef.current;
    const hits = session.hit(toWorld(v, p.x, p.y), 8 / v.zoom).filter((s) => !g.ids.has(s.id));
    if (!hits.length) return;
    for (const s of hits) g.ids.add(s.id);
    setErasing(new Set(g.ids));
  };

  const down = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!session || (e.button !== 0 && e.button !== 1)) return;
    (e.target as Element).setPointerCapture?.(e.pointerId);
    const p = local(e);
    pointers.current.set(e.pointerId, p);
    if (pointers.current.size === 2) {
      // A second finger turns any gesture into pan and zoom.
      session.cancel();
      gesture.current = { kind: 'pinch', ...twoFingers() };
      return;
    }
    if (pointers.current.size > 2) return;
    setSelected(null);
    const v = viewRef.current;
    const world = toWorld(v, p.x, p.y);
    if (e.button === 1 || mode === 'hand' || spaceHeld.current) {
      gesture.current = { kind: 'pan', last: p };
    } else if (mode === 'note') {
      void session
        .addNote({ x: world.x - NOTE_SIZE.w / 2, y: world.y - 24 }, noteColor)
        .then((id) => id && setSelected(id));
      setMode('hand');
    } else if (mode === 'eraser') {
      const g: Gesture = { kind: 'erase', ids: new Set() };
      gesture.current = g;
      eraseAt(g, p);
    } else if (drawing(mode)) {
      gesture.current = { kind: 'draw' };
      session.begin(mode, ink, width / v.zoom, qForZoom(v.zoom), world);
    }
  };

  const move = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!pointers.current.has(e.pointerId) || !session) return;
    const p = local(e);
    pointers.current.set(e.pointerId, p);
    const g = gesture.current;
    if (!g) return;
    const v = viewRef.current;
    if (g.kind === 'pinch') {
      if (pointers.current.size < 2) return;
      const next = twoFingers();
      setView((cur) => {
        const factor = g.spread > 0 && next.spread > 0 ? next.spread / g.spread : 1;
        return panBy(zoomAt(cur, g.mid.x, g.mid.y, factor), next.mid.x - g.mid.x, next.mid.y - g.mid.y);
      });
      gesture.current = { kind: 'pinch', ...next };
    } else if (g.kind === 'pan') {
      setView((cur) => panBy(cur, p.x - g.last.x, p.y - g.last.y));
      gesture.current = { kind: 'pan', last: p };
    } else if (g.kind === 'erase') {
      eraseAt(g, p);
    } else if (g.kind === 'draw') {
      const events = e.nativeEvent.getCoalescedEvents?.() ?? [];
      for (const ev of events.length ? events : [e.nativeEvent]) {
        const q = local(ev);
        session.extend(toWorld(v, q.x, q.y), 1.5 / v.zoom);
      }
    }
  };

  const up = (e: ReactPointerEvent<HTMLDivElement>, cancelled = false) => {
    if (!pointers.current.delete(e.pointerId)) return;
    const g = gesture.current;
    if (g?.kind === 'pinch') {
      // Lifting one finger of two ends the gesture without drawing.
      if (pointers.current.size === 0) gesture.current = null;
      return;
    }
    gesture.current = null;
    if (!session || !g) return;
    if (g.kind === 'draw') {
      if (cancelled) session.cancel();
      else void session.finish();
    } else if (g.kind === 'erase') {
      setErasing(new Set());
      if (g.ids.size) void session.erase([...g.ids]);
    }
  };

  const zoomBy = (factor: number) => setView((v) => zoomAt(v, size.width / 2, size.height / 2, factor));
  const fit = () => setView(fitView(session?.contentBounds() ?? null, size.width, size.height, 48));

  const live = session?.previews.filter((p) => !p.ended) ?? [];
  const grid = 24 * view.zoom;
  const stageStyle: CSSProperties = {
    backgroundSize: `${grid}px ${grid}px`,
    backgroundPosition: `${-view.x * view.zoom}px ${-view.y * view.zoom}px`,
    cursor: mode === 'hand' ? 'grab' : mode === 'eraser' ? 'cell' : mode === 'note' ? 'copy' : 'crosshair',
  };

  return (
    <>
      <div className="cv-toolbar" role="toolbar" aria-label="Drawing tools">
        <div className="cv-group">
          {MODES.map(({ mode: m, label, key, icon: Icon }) => (
            <button
              key={m}
              className={mode === m ? 'tool active' : 'tool'}
              aria-pressed={mode === m}
              aria-label={label}
              title={`${label} (${key.toUpperCase()})`}
              onClick={() => setMode(m)}
            >
              <Icon size={18} />
            </button>
          ))}
        </div>
        {mode === 'note' ? (
          <div className="cv-group" aria-label="Note color">
            {(Object.keys(NOTE_COLORS) as NoteColor[]).map((c) => (
              <button
                key={c}
                className={noteColor === c ? 'swatch active' : 'swatch'}
                style={{ background: NOTE_COLORS[c].fill }}
                aria-label={NOTE_COLORS[c].name}
                aria-pressed={noteColor === c}
                onClick={() => setNoteColor(c)}
              />
            ))}
          </div>
        ) : (
          <>
            <div className="cv-group" aria-label="Color">
              {INKS.map((c) => (
                <button
                  key={c.key}
                  className={ink === c.key ? 'swatch active' : 'swatch'}
                  style={{ background: '#' + c.key }}
                  aria-label={c.name}
                  aria-pressed={ink === c.key}
                  onClick={() => {
                    setInk(c.key);
                    if (!drawing(mode)) setMode('pen');
                  }}
                />
              ))}
            </div>
            <div className="cv-group" aria-label="Width">
              {WIDTHS.map((px) => (
                <button
                  key={px}
                  className={width === px ? 'tool active' : 'tool'}
                  aria-label={`Width ${px}`}
                  aria-pressed={width === px}
                  onClick={() => setWidth(px)}
                >
                  <span className="cv-dot" style={{ width: px + 2, height: px + 2 }} />
                </button>
              ))}
            </div>
          </>
        )}
        <div className="cv-group">
          <button
            className="tool"
            aria-label="Undo my last stroke"
            title="Undo my last stroke (⌘Z)"
            disabled={!session?.canUndo}
            onClick={() => void session?.undo()}
          >
            <Undo2 size={18} />
          </button>
          <button
            className="tool"
            aria-label="Clear strokes"
            title="Clear all strokes on every device"
            disabled={!session?.strokes.length}
            onClick={() => {
              if (session && confirm('Erase every stroke on this board, on every device? Sticky notes stay.'))
                void session.clear();
            }}
          >
            <Trash2 size={18} />
          </button>
        </div>
        <div className="cv-group cv-zoom">
          <button className="tool" aria-label="Zoom out" onClick={() => zoomBy(1 / 1.25)}>
            <ZoomOut size={18} />
          </button>
          <button className="tool cv-pct" title="Reset zoom" onClick={() => zoomBy(1 / view.zoom)}>
            {Math.round(view.zoom * 100)}%
          </button>
          <button className="tool" aria-label="Zoom in" onClick={() => zoomBy(1.25)}>
            <ZoomIn size={18} />
          </button>
          <button className="tool" aria-label="Fit drawing" title="Fit drawing" onClick={fit}>
            <Maximize size={18} />
          </button>
        </div>
      </div>
      <div
        ref={stage}
        className="cv-stage"
        style={stageStyle}
        onPointerDown={down}
        onPointerMove={move}
        onPointerUp={(e) => up(e)}
        onPointerCancel={(e) => up(e, true)}
      >
        {!session ? (
          <p className="cv-muted cv-center">Opening board…</p>
        ) : (
          <Scene session={session} view={view} size={size} erasing={erasing} />
        )}
        {session && (
          <div
            className={'cv-notes' + (mode === 'hand' || mode === 'note' ? '' : ' passive')}
            style={{
              transform: `translate(${-view.x * view.zoom}px, ${-view.y * view.zoom}px) scale(${view.zoom})`,
            }}
          >
            {session.notes.map((n) => (
              <NoteCard
                key={n.id}
                note={n}
                session={session}
                zoom={view.zoom}
                selected={selected === n.id}
                select={() => setSelected(n.id)}
              />
            ))}
          </div>
        )}
        {live.length > 0 && (
          <div className="cv-live" aria-live="polite">
            <span /> {live.length === 1 ? 'Another device is drawing' : `${live.length} strokes in progress`}
          </div>
        )}
        {session?.ready && !session.strokes.length && !session.notes.length && !session.draft && !live.length && (
          <p className="cv-muted cv-center">Draw here. Strokes appear on your other devices as you draw.</p>
        )}
      </div>
    </>
  );
}

// ---- Rendering ----------------------------------------------------------------------

const StrokePath = memo(function StrokePath({ stroke, faded }: { stroke: Stroke; faded: boolean }) {
  const d = useMemo(() => shapePath(stroke.tool, stroke.points, stroke.width), [stroke]);
  return (
    <path
      d={d}
      stroke={'#' + stroke.color}
      strokeWidth={stroke.width}
      opacity={faded ? 0.25 : 1}
      fill="none"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  );
});

function PreviewPath({ p }: { p: LivePreview | BoardSession['draft'] }) {
  if (!p || !p.points.length) return null;
  return (
    <path
      d={shapePath(p.tool, p.points, p.width)}
      stroke={'#' + p.color}
      strokeWidth={p.width}
      opacity={'sender' in p ? 0.6 : 1}
      fill="none"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  );
}

function Scene({
  session,
  view,
  size,
  erasing,
}: {
  session: BoardSession;
  view: View;
  size: { width: number; height: number };
  erasing: ReadonlySet<string>;
}) {
  const area = visibleBounds(view, size.width, size.height);
  const shown = [...session.strokes, ...session.pending].filter((s) => intersects(s.bounds, area));
  return (
    <svg className="cv-svg" width={size.width} height={size.height} aria-label="Board drawing">
      <g transform={`matrix(${view.zoom} 0 0 ${view.zoom} ${-view.x * view.zoom} ${-view.y * view.zoom})`}>
        {shown.map((s) => (
          <StrokePath key={s.id} stroke={s} faded={erasing.has(s.id)} />
        ))}
        {session.previews.map((p) => (
          <PreviewPath key={p.stroke} p={p} />
        ))}
        <PreviewPath p={session.draft} />
      </g>
    </svg>
  );
}

// ---- Sticky notes ----------------------------------------------------------------------

type Drag = { kind: 'move' | 'size'; start: Point; from: Note };

function NoteCard({
  note,
  session,
  zoom,
  selected,
  select,
}: {
  note: Note;
  session: BoardSession;
  zoom: number;
  selected: boolean;
  select: () => void;
}) {
  const write = useCallback((before: string, after: string) => session.editNote(note.id, before, after), [session, note.id]);
  const [text, setText] = useSharedText(note.text, write);
  const [box, setBox] = useState<Pick<Note, 'x' | 'y' | 'w' | 'h'> | null>(null);
  const drag = useRef<Drag | null>(null);
  const colors = NOTE_COLORS[note.color];
  const shown = box ?? note;

  const start = (kind: Drag['kind']) => (e: ReactPointerEvent) => {
    e.stopPropagation();
    if (e.button !== 0) return;
    select();
    (e.target as Element).setPointerCapture(e.pointerId);
    drag.current = { kind, start: { x: e.clientX, y: e.clientY }, from: note };
  };
  const moveDrag = (e: ReactPointerEvent) => {
    const d = drag.current;
    if (!d) return;
    const dx = (e.clientX - d.start.x) / zoom,
      dy = (e.clientY - d.start.y) / zoom;
    const f = d.from;
    setBox(
      d.kind === 'move'
        ? { x: f.x + dx, y: f.y + dy, w: f.w, h: f.h }
        : { x: f.x, y: f.y, w: Math.max(80, f.w + dx), h: Math.max(60, f.h + dy) },
    );
  };
  const endDrag = () => {
    const d = drag.current;
    drag.current = null;
    if (!d || !box) return setBox(null);
    void session.moveNote(note.id, box).finally(() => setBox(null));
  };

  return (
    <div
      className={'cv-note' + (selected ? ' selected' : '')}
      style={{ left: shown.x, top: shown.y, width: shown.w, height: shown.h, background: colors.fill, color: colors.ink }}
      onPointerDown={(e) => {
        e.stopPropagation();
        select();
      }}
    >
      <div
        className="cv-note-bar"
        onPointerDown={start('move')}
        onPointerMove={moveDrag}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
      >
        {selected && (
          <>
            {(Object.keys(NOTE_COLORS) as NoteColor[]).map((c) => (
              <button
                key={c}
                className="cv-note-color"
                style={{ background: NOTE_COLORS[c].fill }}
                aria-label={`Note color ${NOTE_COLORS[c].name}`}
                onPointerDown={(e) => e.stopPropagation()}
                onClick={() => void session.setNoteColor(note.id, c)}
              />
            ))}
            <button
              className="cv-note-delete"
              aria-label="Delete note"
              onPointerDown={(e) => e.stopPropagation()}
              onClick={() => void session.deleteNote(note.id)}
            >
              <X size={14} />
            </button>
          </>
        )}
      </div>
      <textarea
        aria-label="Note text"
        value={text}
        maxLength={NOTE_TEXT_MAX}
        placeholder="Write something"
        onFocus={select}
        onChange={(e) => setText(e.target.value)}
        onBlur={() => void session.flushNotes()}
      />
      <div
        className="cv-note-size"
        aria-hidden
        onPointerDown={start('size')}
        onPointerMove={moveDrag}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
      />
    </div>
  );
}
