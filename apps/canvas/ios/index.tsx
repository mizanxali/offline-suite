import { EmptyState } from '@suite/ui/mobile';
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Alert,
  AppState,
  KeyboardAvoidingView,
  PanResponder,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
  type GestureResponderEvent,
  type LayoutChangeEvent,
} from 'react-native';
import Svg, { G, Path } from 'react-native-svg';
import {
  Circle,
  Eraser,
  Hand,
  Minus,
  MoveUpRight,
  Pencil,
  Plus,
  Scan,
  Square,
  StickyNote,
  Trash2,
  Undo2,
  X,
} from 'lucide-react-native';
import type { AppProps, Workspace } from '@suite/workspace';
import { palette as p, useWorkspace } from '@suite/ui';
import { promptText, deviceNoun } from '@suite/ui/native';
import {
  HOME,
  fitView,
  intersects,
  panBy,
  pinch,
  shapePath,
  toScreen,
  toWorld,
  visibleBounds,
  type Tool,
  type View as Viewport,
} from '../shared/geometry';
import { qForZoom, type Point } from '../shared/points';
import type { BoardSession, Draft } from '../shared/session';
import type { LivePreview } from '../shared/preview';
import {
  INKS,
  NOTE_COLORS,
  NOTE_SIZE,
  NOTE_TEXT_MAX,
  WIDTHS,
  type Board,
  type Note,
  type NoteColor,
  type Stroke,
} from '../shared/schema';
import { boardTitle, syncLabel, useBoardSession, useBoards, useSharedText } from '../shared/useCanvas';

type Mode = Tool | 'hand' | 'note' | 'eraser';
const MODES: { mode: Mode; label: string; icon: typeof Pencil }[] = [
  { mode: 'pen', label: 'Pen', icon: Pencil },
  { mode: 'hand', label: 'Move', icon: Hand },
  { mode: 'rect', label: 'Rectangle', icon: Square },
  { mode: 'ellipse', label: 'Ellipse', icon: Circle },
  { mode: 'line', label: 'Line', icon: Minus },
  { mode: 'arrow', label: 'Arrow', icon: MoveUpRight },
  { mode: 'note', label: 'Sticky note', icon: StickyNote },
  { mode: 'eraser', label: 'Eraser', icon: Eraser },
];
const drawing = (m: Mode): m is Tool => m === 'pen' || m === 'rect' || m === 'ellipse' || m === 'line' || m === 'arrow';

export default function CanvasPhone({ workspace, onClose }: AppProps) {
  const state = useWorkspace(workspace);
  if (!state.space)
    return (
      <View style={s.page}>
        <View style={[s.panel, { margin: 18 }]}>
          <Text style={s.head}>Link this {deviceNoun} first</Text>
          <Text style={s.muted}>
            Canvas keeps boards in the workspace you share with your Mac. Open Devices and scan the Mac’s link
            code, then come back.
          </Text>
          <Btn text="Back" press={onClose} />
        </View>
      </View>
    );
  return <Boards key={state.space} w={workspace} space={state.space} />;
}

function Btn({
  text,
  press,
  disabled,
  active,
  children,
  label,
}: {
  text?: string;
  press: () => void;
  disabled?: boolean;
  active?: boolean;
  children?: React.ReactNode;
  label?: string;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label ?? text}
      accessibilityState={{ selected: !!active, disabled: !!disabled }}
      disabled={disabled}
      onPress={press}
      hitSlop={4}
      style={({ pressed }) => [
        children ? s.icon : s.button,
        active && s.active,
        { opacity: disabled ? 0.35 : pressed ? 0.7 : 1 },
      ]}
    >
      {children ?? <Text style={s.buttonText}>{text}</Text>}
    </Pressable>
  );
}

function Boards({ w, space }: { w: Workspace; space: string }) {
  const state = useWorkspace(w);
  const { boards, ready, create, rename, remove } = useBoards(w, space);
  const [picked, setPicked] = useState<string | null>(null);
  const current = boards.find((b) => b.id === picked) ?? boards[0] ?? null;

  const add = async () => {
    const id = await create();
    if (id) setPicked(id);
  };
  const manage = (b: Board) =>
    Alert.alert(boardTitle(b), undefined, [
      {
        text: 'Rename',
        onPress: () =>
          void promptText('Rename board', undefined, b.title).then(
            (title) => {
              if (title !== null) void rename(b.id, b.title, title);
            },
          ),
      },
      {
        text: 'Delete on every device',
        style: 'destructive',
        onPress: () => {
          void remove(b.id);
          setPicked(null);
        },
      },
      { text: 'Cancel', style: 'cancel' },
    ]);

  return (
    <View style={s.page}>
      <View style={s.top}>
        <View style={s.row}>
          <Text accessibilityRole="header" style={s.title}>Canvas</Text>
          <Text style={s.muted}>{syncLabel(state)}</Text>
        </View>
        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 8 }}>
          {boards.map((b) => (
            <Pressable
              key={b.id}
              accessibilityRole="button"
              accessibilityState={{ selected: b.id === current?.id }}
              accessibilityHint="Long press to rename or delete"
              onPress={() => setPicked(b.id)}
              onLongPress={() => manage(b)}
              style={[s.chip, b.id === current?.id && s.chipOn]}
            >
              <Text style={[s.chipText, b.id === current?.id && { color: 'white' }]} numberOfLines={1}>
                {boardTitle(b)}
              </Text>
            </Pressable>
          ))}
          <Pressable accessibilityRole="button" accessibilityLabel="New board" onPress={() => void add()} style={s.chip}>
            <Plus size={16} color={p.ink} />
          </Pressable>
        </ScrollView>
      </View>
      {!ready ? (
        <Text style={[s.muted, { padding: 18 }]}>Opening boards…</Text>
      ) : current ? (
        <BoardView key={current.id} w={w} space={space} board={current.id} />
      ) : (
        <View style={[s.panel, { margin: 18 }]}>
          <EmptyState id="canvas" compact>Start a board to sketch together on your linked devices.</EmptyState>
          <Btn text="New board" press={() => void add()} />
        </View>
      )}
    </View>
  );
}

// ---- Board ----------------------------------------------------------------------

type Touch = { x: number; y: number };
type Gesture =
  | { kind: 'draw' }
  | { kind: 'pan'; last: Touch }
  | { kind: 'erase'; ids: Set<string> }
  | { kind: 'pinch'; mid: Touch; spread: number }
  | { kind: 'note' };

function BoardView({ w, space, board }: { w: Workspace; space: string; board: string }) {
  const { session } = useBoardSession(w, space, board);
  const stage = useRef<View>(null);
  const offset = useRef({ x: 0, y: 0 });
  const [size, setSize] = useState({ width: 360, height: 500 });
  const [view, setView] = useState<Viewport>(HOME);
  const [mode, setMode] = useState<Mode>('pen');
  const [ink, setInk] = useState<string>(INKS[0].key);
  const [width, setWidth] = useState<number>(WIDTHS[1]);
  const [noteColor, setNoteColor] = useState<NoteColor>('yellow');
  const [editing, setEditing] = useState<string | null>(null);
  const [erasing, setErasing] = useState<ReadonlySet<string>>(new Set());
  const gesture = useRef<Gesture | null>(null);
  const fitted = useRef(false);
  // The responder is created once; it reads the latest values from here.
  const latest = useRef({ session, view, mode, ink, width, noteColor });
  latest.current = { session, view, mode, ink, width, noteColor };

  useEffect(() => {
    if (!session || fitted.current) return;
    fitted.current = true;
    const b = session.contentBounds();
    if (b) setView(fitView(b, size.width, size.height, 24));
  }, [session, size]);

  useEffect(() => {
    if (!session) return;
    const sub = AppState.addEventListener('change', (v) => {
      if (v !== 'active') {
        session.cancel();
        void session.flushNotes();
      }
    });
    return () => sub.remove();
  }, [session]);

  const layout = (e: LayoutChangeEvent) => {
    const { width: wd, height: ht } = e.nativeEvent.layout;
    setSize({ width: wd, height: ht });
    stage.current?.measureInWindow((x, y) => (offset.current = { x, y }));
  };

  const responder = useMemo(() => {
    const points = (e: GestureResponderEvent): Touch[] => {
      const list = e.nativeEvent.touches.length ? e.nativeEvent.touches : [e.nativeEvent];
      return list.map((t) => ({ x: t.pageX - offset.current.x, y: t.pageY - offset.current.y }));
    };
    const two = (t: Touch[]) => ({
      mid: { x: (t[0].x + t[1].x) / 2, y: (t[0].y + t[1].y) / 2 },
      spread: Math.hypot(t[0].x - t[1].x, t[0].y - t[1].y),
    });
    const eraseAt = (g: Extract<Gesture, { kind: 'erase' }>, t: Touch) => {
      const { session: ss, view: v } = latest.current;
      if (!ss) return;
      const hits = ss.hit(toWorld(v, t.x, t.y), 14 / v.zoom).filter((x) => !g.ids.has(x.id));
      if (!hits.length) return;
      for (const h of hits) g.ids.add(h.id);
      setErasing(new Set(g.ids));
    };
    const start = (e: GestureResponderEvent) => {
      const { session: ss, view: v, mode: m, ink: c, width: wd } = latest.current;
      if (!ss) return;
      const t = points(e);
      if (t.length >= 2) {
        gesture.current = { kind: 'pinch', ...two(t) };
        return;
      }
      const world = toWorld(v, t[0].x, t[0].y);
      if (m === 'hand') gesture.current = { kind: 'pan', last: t[0] };
      else if (m === 'note') gesture.current = { kind: 'note' };
      else if (m === 'eraser') {
        const g: Gesture = { kind: 'erase', ids: new Set() };
        gesture.current = g;
        eraseAt(g, t[0]);
      } else if (drawing(m)) {
        gesture.current = { kind: 'draw' };
        ss.begin(m, c, wd / v.zoom, qForZoom(v.zoom), world);
      }
    };
    const move = (e: GestureResponderEvent) => {
      const { session: ss, view: v } = latest.current;
      const g = gesture.current;
      if (!ss || !g) return;
      const t = points(e);
      if (t.length >= 2) {
        // A second finger turns any gesture into pan and zoom.
        if (g.kind !== 'pinch') {
          ss.cancel();
          setErasing(new Set());
          gesture.current = { kind: 'pinch', ...two(t) };
          return;
        }
        const next = two(t);
        setView((cur) => pinch(cur, g, next));
        gesture.current = { kind: 'pinch', ...next };
        return;
      }
      if (g.kind === 'pan') {
        setView((cur) => panBy(cur, t[0].x - g.last.x, t[0].y - g.last.y));
        gesture.current = { kind: 'pan', last: t[0] };
      } else if (g.kind === 'erase') eraseAt(g, t[0]);
      else if (g.kind === 'draw') ss.extend(toWorld(v, t[0].x, t[0].y), 1.5 / v.zoom);
    };
    const end = (e: GestureResponderEvent | null, cancelled: boolean) => {
      const { session: ss, view: v, noteColor: nc } = latest.current;
      const g = gesture.current;
      gesture.current = null;
      if (!ss || !g) return;
      if (g.kind === 'draw') {
        if (cancelled) ss.cancel();
        else void ss.finish();
      } else if (g.kind === 'erase') {
        setErasing(new Set());
        if (g.ids.size && !cancelled) void ss.erase([...g.ids]);
      } else if (g.kind === 'note' && e && !cancelled) {
        const t = { x: e.nativeEvent.pageX - offset.current.x, y: e.nativeEvent.pageY - offset.current.y };
        const world = toWorld(v, t.x, t.y);
        void ss
          .addNote({ x: world.x - NOTE_SIZE.w / 2, y: world.y - 24 }, nc)
          .then((id) => id && setEditing(id));
        setMode('hand');
      }
    };
    return PanResponder.create({
      onStartShouldSetPanResponder: () => true,
      onMoveShouldSetPanResponder: () => true,
      onPanResponderTerminationRequest: () => false,
      onPanResponderGrant: start,
      onPanResponderMove: move,
      onPanResponderRelease: (e) => end(e, false),
      onPanResponderTerminate: (e) => end(e, true),
    });
  }, []);

  const editingNote = session?.notes.find((n) => n.id === editing) ?? null;
  useEffect(() => {
    if (editing && session?.ready && !editingNote) setEditing(null);
  }, [editing, editingNote, session]);

  const live = session?.previews.filter((x) => !x.ended) ?? [];
  const area = visibleBounds(view, size.width, size.height);
  const shown = session ? [...session.strokes, ...session.pending].filter((x) => intersects(x.bounds, area)) : [];

  return (
    <KeyboardAvoidingView style={{ flex: 1 }} behavior="padding">
      <View ref={stage} style={s.stage} onLayout={layout} {...responder.panHandlers}>
        <Svg width={size.width} height={size.height} pointerEvents="none">
          <G transform={`translate(${-view.x * view.zoom} ${-view.y * view.zoom}) scale(${view.zoom})`}>
            {shown.map((x) => (
              <StrokePath key={x.id} stroke={x} faded={erasing.has(x.id)} />
            ))}
            {session?.previews.map((x) => <LivePath key={x.stroke} p={x} faded />)}
            {session?.draft && <LivePath p={session.draft} />}
          </G>
        </Svg>
        {session?.notes.map((n) => (
          <NoteTile
            key={n.id}
            note={n}
            view={view}
            interactive={mode === 'hand'}
            open={() => setEditing(n.id)}
            move={(to) => void session.moveNote(n.id, to)}
          />
        ))}
        {live.length > 0 && (
          <View style={s.live} pointerEvents="none">
            <View style={s.liveDot} />
            <Text style={s.liveText}>Another device is drawing</Text>
          </View>
        )}
        {session?.ready && !session.strokes.length && !session.notes.length && !session.draft && !live.length && (
          <View style={s.hint} pointerEvents="none">
            <Text style={s.muted}>Sketch with one finger. Pinch with two to zoom.</Text>
          </View>
        )}
      </View>
      {editingNote && session ? (
        <NoteEditor key={editingNote.id} note={editingNote} session={session} close={() => setEditing(null)} />
      ) : (
        <View style={s.tools}>
          <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={s.toolRow}>
            {MODES.map(({ mode: m, label, icon: Icon }) => (
              <Btn key={m} label={label} active={mode === m} press={() => setMode(m)}>
                <Icon size={20} color={mode === m ? 'white' : p.ink} />
              </Btn>
            ))}
            <View style={s.divider} />
            <Btn label="Undo my last stroke" disabled={!session?.canUndo} press={() => void session?.undo()}>
              <Undo2 size={20} color={p.ink} />
            </Btn>
            <Btn
              label="Fit drawing"
              press={() => setView(fitView(session?.contentBounds() ?? null, size.width, size.height, 24))}
            >
              <Scan size={20} color={p.ink} />
            </Btn>
            <Btn
              label="Clear strokes"
              disabled={!session?.strokes.length}
              press={() =>
                Alert.alert('Clear strokes?', 'Every stroke on this board is erased on every device. Notes stay.', [
                  { text: 'Cancel', style: 'cancel' },
                  { text: 'Clear', style: 'destructive', onPress: () => void session?.clear() },
                ])
              }
            >
              <Trash2 size={20} color={p.ink} />
            </Btn>
          </ScrollView>
          <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={s.toolRow}>
            {mode === 'note'
              ? (Object.keys(NOTE_COLORS) as NoteColor[]).map((c) => (
                  <Swatch
                    key={c}
                    fill={NOTE_COLORS[c].fill}
                    label={NOTE_COLORS[c].name}
                    on={noteColor === c}
                    press={() => setNoteColor(c)}
                  />
                ))
              : [
                  ...INKS.map((c) => (
                    <Swatch
                      key={c.key}
                      fill={'#' + c.key}
                      label={c.name}
                      on={ink === c.key}
                      press={() => {
                        setInk(c.key);
                        if (!drawing(mode)) setMode('pen');
                      }}
                    />
                  )),
                  <View key="div" style={s.divider} />,
                  ...WIDTHS.map((px) => (
                    <Btn key={px} label={`Width ${px}`} active={width === px} press={() => setWidth(px)}>
                      <View
                        style={{
                          width: px + 2,
                          height: px + 2,
                          borderRadius: px,
                          backgroundColor: width === px ? 'white' : p.ink,
                        }}
                      />
                    </Btn>
                  )),
                  <Text key="zoom" style={[s.muted, { marginLeft: 6 }]}>
                    {Math.round(view.zoom * 100)}%
                  </Text>,
                ]}
          </ScrollView>
        </View>
      )}
    </KeyboardAvoidingView>
  );
}

// ---- Rendering -------------------------------------------------------------------

const StrokePath = memo(function StrokePath({ stroke, faded }: { stroke: Stroke; faded: boolean }) {
  const d = useMemo(() => shapePath(stroke.tool, stroke.points, stroke.width), [stroke]);
  return (
    <Path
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

function LivePath({ p: x, faded }: { p: LivePreview | Draft; faded?: boolean }) {
  if (!x.points.length) return null;
  return (
    <Path
      d={shapePath(x.tool, x.points, x.width)}
      stroke={'#' + x.color}
      strokeWidth={x.width}
      opacity={faded ? 0.6 : 1}
      fill="none"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  );
}

function Swatch({ fill, label, on, press }: { fill: string; label: string; on: boolean; press: () => void }) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ selected: on }}
      onPress={press}
      hitSlop={4}
      style={[s.swatch, { backgroundColor: fill }, on && s.swatchOn]}
    />
  );
}

// ---- Sticky notes ------------------------------------------------------------------

function NoteTile({
  note,
  view,
  interactive,
  open,
  move,
}: {
  note: Note;
  view: Viewport;
  interactive: boolean;
  open: () => void;
  move: (to: { x: number; y: number; w: number; h: number }) => void;
}) {
  const [drag, setDrag] = useState<{ dx: number; dy: number } | null>(null);
  const latest = useRef({ note, view, open, move });
  latest.current = { note, view, open, move };
  const responder = useMemo(
    () =>
      PanResponder.create({
        onStartShouldSetPanResponder: () => true,
        onPanResponderTerminationRequest: () => false,
        onPanResponderMove: (_, g) => setDrag({ dx: g.dx, dy: g.dy }),
        onPanResponderRelease: (_, g) => {
          const { note: n, view: v, open: o, move: m } = latest.current;
          setDrag(null);
          if (Math.hypot(g.dx, g.dy) < 6) return o();
          m({ x: n.x + g.dx / v.zoom, y: n.y + g.dy / v.zoom, w: n.w, h: n.h });
        },
        onPanResponderTerminate: () => setDrag(null),
      }),
    [],
  );
  const at = toScreen(view, note.x, note.y);
  const colors = NOTE_COLORS[note.color];
  return (
    <View
      {...(interactive ? responder.panHandlers : {})}
      pointerEvents={interactive ? 'auto' : 'none'}
      accessibilityRole={interactive ? 'button' : undefined}
      accessibilityLabel={`Sticky note: ${note.text || 'empty'}`}
      style={[
        s.note,
        {
          left: at.x + (drag?.dx ?? 0),
          top: at.y + (drag?.dy ?? 0),
          width: note.w * view.zoom,
          height: note.h * view.zoom,
          backgroundColor: colors.fill,
          padding: 10 * view.zoom,
        },
      ]}
    >
      <Text style={{ color: colors.ink, fontSize: 16 * view.zoom }} numberOfLines={Math.max(1, Math.floor(note.h / 22))}>
        {note.text}
      </Text>
    </View>
  );
}

function NoteEditor({ note, session, close }: { note: Note; session: BoardSession; close: () => void }) {
  const write = useCallback((before: string, after: string) => session.editNote(note.id, before, after), [session, note.id]);
  const [text, setText] = useSharedText(note.text, write);
  const done = () => {
    void session.flushNotes();
    close();
  };
  return (
    <View style={[s.tools, s.editor]}>
      <TextInput
        style={[s.input, { backgroundColor: NOTE_COLORS[note.color].fill }]}
        accessibilityLabel="Note text"
        placeholder="Write something"
        multiline
        autoFocus
        maxLength={NOTE_TEXT_MAX}
        value={text}
        onChangeText={setText}
      />
      <View style={[s.row, { justifyContent: 'flex-start' }]}>
        {(Object.keys(NOTE_COLORS) as NoteColor[]).map((c) => (
          <Swatch
            key={c}
            fill={NOTE_COLORS[c].fill}
            label={`Note color ${NOTE_COLORS[c].name}`}
            on={note.color === c}
            press={() => void session.setNoteColor(note.id, c)}
          />
        ))}
        <View style={{ flex: 1 }} />
        <Btn
          label="Delete note"
          press={() => {
            void session.deleteNote(note.id);
            close();
          }}
        >
          <Trash2 size={20} color="#b3261e" />
        </Btn>
        <Btn label="Done" press={done}>
          <X size={20} color={p.ink} />
        </Btn>
      </View>
    </View>
  );
}

const s = StyleSheet.create({
  page: { flex: 1, backgroundColor: p.paper },
  top: { paddingHorizontal: 14, paddingTop: 4, paddingBottom: 8, gap: 8 },
  title: { fontWeight: '700', color: p.ink, fontSize: 28, letterSpacing: -1 },
  head: { fontWeight: '600', fontSize: 19, color: p.ink },
  row: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 10 },
  muted: { color: p.muted, fontSize: 14 },
  panel: { backgroundColor: 'white', padding: 14, borderRadius: 16, gap: 10, borderColor: p.rule, borderWidth: 1 },
  button: {
    alignItems: 'center',
    justifyContent: 'center',
    minHeight: 44,
    alignSelf: 'flex-start',
    paddingVertical: 9,
    paddingHorizontal: 16,
    borderRadius: 12,
    backgroundColor: p.accent,
  },
  buttonText: { color: 'white', fontWeight: '600' },
  icon: { width: 44, height: 44, borderRadius: 12, alignItems: 'center', justifyContent: 'center' },
  active: { backgroundColor: '#c45028' },
  chip: {
    maxWidth: 180,
    paddingVertical: 7,
    paddingHorizontal: 14,
    borderRadius: 99,
    borderWidth: 1,
    borderColor: p.rule,
    backgroundColor: 'white',
  },
  chipOn: { backgroundColor: '#c45028', borderColor: '#c45028' },
  chipText: { color: p.ink, fontWeight: '500' },
  stage: {
    flex: 1,
    overflow: 'hidden',
    backgroundColor: '#fbfcfa',
    borderTopWidth: 1,
    borderBottomWidth: 1,
    borderColor: p.rule,
  },
  tools: { backgroundColor: 'white', paddingVertical: 6, gap: 4 },
  toolRow: { alignItems: 'center', gap: 4, paddingHorizontal: 10 },
  divider: { width: 1, height: 26, backgroundColor: p.rule, marginHorizontal: 6 },
  swatch: { width: 28, height: 28, borderRadius: 14, marginHorizontal: 3, borderWidth: 1, borderColor: '#0003' },
  swatchOn: { borderWidth: 3, borderColor: '#c45028' },
  live: {
    position: 'absolute',
    left: 10,
    bottom: 10,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingVertical: 5,
    paddingHorizontal: 10,
    borderRadius: 99,
    backgroundColor: '#ffffffe6',
    borderWidth: 1,
    borderColor: p.rule,
  },
  liveDot: { width: 8, height: 8, borderRadius: 4, backgroundColor: '#188955' },
  liveText: { fontSize: 13, color: p.ink },
  hint: { position: 'absolute', left: 0, right: 0, top: '45%', alignItems: 'center' },
  note: {
    position: 'absolute',
    borderRadius: 4,
    shadowColor: '#000',
    shadowOpacity: 0.15,
    shadowRadius: 6,
    shadowOffset: { width: 0, height: 3 },
    overflow: 'hidden',
  },
  editor: { padding: 12, gap: 10 },
  input: { color: p.ink, fontSize: 16, padding: 11, borderRadius: 12, minHeight: 90, textAlignVertical: 'top' },
});
