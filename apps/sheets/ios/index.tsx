import { EmptyState } from '@suite/ui/mobile';
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AppState,
  FlatList,
  KeyboardAvoidingView,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import Svg, { Circle, G, Line, Polyline, Rect, Text as SvgText } from 'react-native-svg';
import { ChevronLeft, Plus } from 'lucide-react-native';
import type { AppProps, Workspace } from '@suite/workspace';
import { palette as p, useWorkspace } from '@suite/ui';
import {
  addrKey,
  colName,
  COLS,
  inRange,
  normalize,
  parseRange,
  rangeText,
  ROWS,
  type Addr,
  type Range,
} from '../shared/grid';
import { formatNumber, formatValue, rangeStats, type CellValue } from '../shared/formula';
import { chartData, layoutChart, pointsAttr, SERIES_COLORS, type ChartKind } from '../shared/chart';
import { inputProblem, SAMPLE } from '../shared/store';
import { syncLabel, useFormTable, useSheet, useSheetList, type SheetState } from '../shared/useSheets';
import { deviceNoun } from '@suite/ui/native';

const CELL_W = 84,
  CELL_H = 34,
  HEAD_W = 40;

export default function SheetsPhone({ workspace, onClose }: AppProps) {
  const state = useWorkspace(workspace);
  if (!state.space)
    return (
      <View style={s.page}>
        <View style={[s.panel, { margin: 18 }]}>
          <Text style={s.head}>Link this {deviceNoun} first</Text>
          <Text style={s.muted}>
            Sheets are stored in the workspace you share with your Mac. Open Devices and scan the
            Mac’s link code, then come back.
          </Text>
          <Btn text="Back" press={onClose} />
        </View>
      </View>
    );
  return <Home key={state.space} w={workspace} space={state.space} />;
}

function Btn({ text, press, on, children }: { text?: string; press: () => void; on?: boolean; children?: React.ReactNode }) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={text}
      accessibilityState={on === undefined ? undefined : { selected: on }}
      onPress={press}
      hitSlop={6}
      style={({ pressed }) => [s.button, on && s.buttonOn, { opacity: pressed ? 0.7 : 1 }]}
    >
      {children}
      {text !== undefined && <Text style={[s.buttonText, on && { color: 'white' }]}>{text}</Text>}
    </Pressable>
  );
}

function Home({ w, space }: { w: Workspace; space: string }) {
  const state = useWorkspace(w);
  const list = useSheetList(w, space);
  const [open, setOpen] = useState<string | null>(null);
  const current = open ? list.sheets.find((x) => x.id === open) : null;
  if (current) return <SheetScreen key={current.id} w={w} space={space} id={current.id} back={() => setOpen(null)} />;
  const create = async (sample: boolean) => {
    const id = await list.create(sample ? SAMPLE : { title: 'Untitled sheet' });
    if (id) setOpen(id);
  };
  return (
    <ScrollView style={s.page} contentContainerStyle={s.content}>
      <Text accessibilityRole="header" style={s.title}>Sheets</Text>
      <Text style={s.muted}>{syncLabel(state)}</Text>
      <View style={s.row}>
        <Btn text="New sheet" press={() => void create(false)}>
          <Plus size={16} color={p.ink} />
        </Btn>
        <Btn text="Sample budget" press={() => void create(true)} />
      </View>
      {!list.ready ? (
        <Text style={s.muted}>Opening sheets…</Text>
      ) : !list.sheets.length ? (
        <EmptyState id="sheets">Start a blank sheet or explore formulas and charts in the sample budget.</EmptyState>
      ) : (
        list.sheets.map((sheet) => (
          <Pressable
            key={sheet.id}
            accessibilityRole="button"
            onPress={() => setOpen(sheet.id)}
            style={({ pressed }) => [s.panel, { opacity: pressed ? 0.7 : 1 }]}
          >
            <Text style={s.head}>{sheet.title}</Text>
            {sheet.form && <Text style={s.muted}>Linked form: {sheet.form}</Text>}
          </Pressable>
        ))
      )}
    </ScrollView>
  );
}

type Tab = 'grid' | 'chart' | 'forms';

function SheetScreen({ w, space, id, back }: { w: Workspace; space: string; id: string; back: () => void }) {
  const sheet = useSheet(w, space, id);
  const state = useWorkspace(w);
  const [tab, setTab] = useState<Tab>('grid');
  const [anchor, setAnchor] = useState<Addr>({ r: 0, c: 0 });
  const [focus, setFocus] = useState<Addr>({ r: 0, c: 0 });
  const selection = normalize(anchor, focus);
  return (
    <KeyboardAvoidingView style={s.page} behavior="padding">
      <View style={[s.content, { paddingBottom: 8 }]}>
        <View style={s.row}>
          <Pressable accessibilityRole="button" accessibilityLabel="All sheets" onPress={back} hitSlop={10}>
            <ChevronLeft size={26} color={p.accent} />
          </Pressable>
          <Text style={[s.head, { flex: 1 }]} numberOfLines={1}>
            {sheet.meta?.title ?? 'Sheet'}
          </Text>
        </View>
        <Text style={s.muted}>{syncLabel(state)}</Text>
        <View style={s.row}>
          <Btn text="Grid" on={tab === 'grid'} press={() => setTab('grid')} />
          <Btn text="Chart" on={tab === 'chart'} press={() => setTab('chart')} />
          <Btn text="Forms" on={tab === 'forms'} press={() => setTab('forms')} />
        </View>
        {sheet.unsyncable.length > 0 && (
          <View style={s.banner}>
            <Text style={s.bannerText}>
              Cells {sheet.unsyncable.join(', ')} have too much edit history to reach a device that
              was away. Devices that stayed connected have them. Opening Sheets on every linked
              device lets this one start the cells afresh.
            </Text>
          </View>
        )}
      </View>
      {!sheet.ready || !sheet.meta ? (
        <Text style={[s.muted, { padding: 18 }]}>Opening the sheet…</Text>
      ) : tab === 'grid' ? (
        <GridTab
          sheet={sheet}
          selection={selection}
          focus={focus}
          pick={(a, extend) => {
            setFocus(a);
            if (!extend) setAnchor(a);
          }}
        />
      ) : tab === 'chart' ? (
        <ChartTab sheet={sheet} selection={selection} />
      ) : (
        <FormsTab w={w} space={space} sheet={sheet} />
      )}
    </KeyboardAvoidingView>
  );
}

function GridTab({
  sheet,
  selection,
  focus,
  pick,
}: {
  sheet: SheetState;
  selection: Range;
  focus: Addr;
  pick: (a: Addr, extend: boolean) => void;
}) {
  const key = addrKey(focus);
  const raw = sheet.cells.get(key) ?? '';
  const [draft, setDraft] = useState<string | null>(null);
  const [extend, setExtend] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const draftRef = useRef<{ key: string; text: string } | null>(null);
  draftRef.current = draft === null ? null : { key, text: draft };
  const value = sheet.values.get(key);

  const commit = useCallback(async () => {
    const d = draftRef.current;
    if (!d) return true;
    const issue = inputProblem(d.text);
    if (issue) {
      setProblem(issue);
      return false;
    }
    draftRef.current = null;
    setDraft(null);
    setProblem(null);
    if (d.text !== (sheet.cells.get(d.key) ?? '')) await sheet.write(d.key, d.text);
    return true;
  }, [sheet]);

  // Save an open edit when the app leaves the foreground.
  useEffect(() => {
    const sub = AppState.addEventListener('change', (v) => {
      if (v !== 'active') void commit();
    });
    return () => sub.remove();
  }, [commit]);

  const onPick = useCallback(
    (a: Addr) => {
      void commit().then((ok) => ok && pick(a, extend));
    },
    [commit, pick, extend],
  );

  const stats = rangeStats(selection, sheet.values);
  const rows = useMemo(() => Array.from({ length: ROWS }, (_, r) => r), []);
  return (
    <View style={{ flex: 1 }}>
      <View style={[s.formula, { marginHorizontal: 18 }]}>
        <Text style={s.cellName}>{rangeText(selection)}</Text>
        <TextInput
          style={s.formulaInput}
          accessibilityLabel={`Contents of ${key}`}
          placeholder="Value or =SUM(A1:A5)"
          autoCapitalize="none"
          autoCorrect={false}
          value={draft ?? raw}
          onChangeText={setDraft}
          onSubmitEditing={() => void commit().then((ok) => ok && pick({ r: Math.min(ROWS - 1, focus.r + 1), c: focus.c }, false))}
          onEndEditing={() => void commit()}
          returnKeyType="next"
        />
      </View>
      {(problem || value?.kind === 'error') && (
        <Text style={[s.error, { marginHorizontal: 18 }]}>
          {problem ?? (value?.kind === 'error' ? `${value.code} ${value.message}` : '')}
        </Text>
      )}
      <View style={[s.row, { marginHorizontal: 18, marginVertical: 6 }]}>
        <Btn text={extend ? 'Selecting range' : 'Select range'} on={extend} press={() => setExtend((x) => !x)} />
        <Btn
          text="Clear"
          press={() =>
            void (async () => {
              for (let r = selection.r0; r <= selection.r1; r++)
                for (let c = selection.c0; c <= selection.c1; c++) {
                  const k = addrKey({ r, c });
                  if (sheet.cells.has(k)) await sheet.write(k, '');
                }
            })()
          }
        />
      </View>
      <ScrollView horizontal style={{ flex: 1 }} contentContainerStyle={{ paddingHorizontal: 8 }}>
        <View>
          <View style={s.gridRow}>
            <View style={[s.headCell, { width: HEAD_W }]} />
            {Array.from({ length: COLS }, (_, c) => (
              <View key={c} style={[s.headCell, c >= selection.c0 && c <= selection.c1 && s.headOn]}>
                <Text style={s.headText}>{colName(c)}</Text>
              </View>
            ))}
          </View>
          <FlatList
            data={rows}
            keyExtractor={(r) => String(r)}
            initialNumToRender={20}
            windowSize={7}
            getItemLayout={(_, i) => ({ length: CELL_H, offset: CELL_H * i, index: i })}
            renderItem={({ item: r }) => (
              <GridRow
                r={r}
                values={sheet.values}
                selection={r >= selection.r0 && r <= selection.r1 ? selection : null}
                focusCol={focus.r === r ? focus.c : -1}
                pick={onPick}
              />
            )}
            extraData={[sheet.values, selection.r0, selection.r1, selection.c0, selection.c1, focus, onPick]}
          />
        </View>
      </ScrollView>
      <Text style={[s.muted, { padding: 12, paddingHorizontal: 18 }]}>
        {stats.count > 0
          ? `Sum ${formatNumber(stats.sum)} · Average ${formatNumber(stats.average!)} · Count ${stats.count}`
          : 'Tap a cell to edit it above.'}
      </Text>
    </View>
  );
}

const GridRow = memo(function GridRow({
  r,
  values,
  selection,
  focusCol,
  pick,
}: {
  r: number;
  values: ReadonlyMap<string, CellValue>;
  selection: Range | null;
  focusCol: number;
  pick: (a: Addr) => void;
}) {
  return (
    <View style={s.gridRow}>
      <View style={[s.headCell, { width: HEAD_W }, selection && s.headOn]}>
        <Text style={s.headText}>{r + 1}</Text>
      </View>
      {Array.from({ length: COLS }, (_, c) => {
        const k = addrKey({ r, c });
        const v = values.get(k);
        const sel = selection && inRange(selection, { r, c });
        return (
          <Pressable
            key={c}
            accessibilityLabel={`${k} ${v ? formatValue(v) : 'empty'}`}
            onPress={() => pick({ r, c })}
            style={[s.cell, sel && s.cellSel, focusCol === c && s.cellFocus]}
          >
            <Text
              numberOfLines={1}
              style={[
                s.cellText,
                v?.kind === 'number' && { textAlign: 'right' },
                v?.kind === 'error' && s.cellError,
              ]}
            >
              {v ? formatValue(v) : ''}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
});

function ChartTab({ sheet, selection }: { sheet: SheetState; selection: Range }) {
  const setting = sheet.meta?.chart ?? null;
  const kind: ChartKind = setting?.kind ?? 'bar';
  const [draft, setDraft] = useState<string | null>(null);
  const range = setting ? parseRange(setting.range) : null;
  const data = range ? chartData(range, sheet.values) : null;
  const layout = data ? layoutChart(data, kind, 340, 220) : null;
  const save = () => {
    if (draft !== null && parseRange(draft)) {
      void sheet.chart({ range: draft, kind });
      setDraft(null);
    } else if (draft !== null && !draft.trim()) setDraft(null);
  };
  return (
    <ScrollView contentContainerStyle={s.content}>
      <View style={s.row}>
        <Btn text="Bar" on={kind === 'bar'} press={() => void sheet.chart({ kind: 'bar', range: setting?.range ?? rangeText(selection) })} />
        <Btn text="Line" on={kind === 'line'} press={() => void sheet.chart({ kind: 'line', range: setting?.range ?? rangeText(selection) })} />
      </View>
      <View style={s.row}>
        <TextInput
          style={[s.input, { flex: 1 }]}
          accessibilityLabel="Chart range"
          placeholder="A1:B5"
          autoCapitalize="characters"
          autoCorrect={false}
          value={draft ?? setting?.range ?? ''}
          onChangeText={setDraft}
          onEndEditing={save}
        />
        <Btn text={`Use ${rangeText(selection)}`} press={() => void sheet.chart({ range: rangeText(selection), kind })} />
      </View>
      {draft !== null && draft.trim() !== '' && !parseRange(draft) && (
        <Text style={s.error}>Use a range inside A1:Z100, like A1:B5.</Text>
      )}
      {!layout || !data ? (
        <Text style={s.muted}>Select cells in the grid, then use them here to draw a chart.</Text>
      ) : (
        <View style={s.panel}>
          <Svg width="100%" height={layout.height} viewBox={`0 0 ${layout.width} ${layout.height}`}>
            {layout.ticks.map((t) => (
              <G key={t.label}>
                <Line x1={layout.plot.x} x2={layout.plot.x + layout.plot.w} y1={t.y} y2={t.y} stroke={p.rule} />
                <SvgText x={layout.plot.x - 6} y={t.y + 4} textAnchor="end" fontSize={11} fill={p.muted}>
                  {t.label}
                </SvgText>
              </G>
            ))}
            <Line x1={layout.plot.x} x2={layout.plot.x + layout.plot.w} y1={layout.zeroY} y2={layout.zeroY} stroke={p.muted} />
            {layout.bars.map((b, i) => (
              <Rect key={i} x={b.x} y={b.y} width={b.w} height={b.h} rx={2} fill={SERIES_COLORS[b.series % SERIES_COLORS.length]} />
            ))}
            {layout.lines.map((l) => {
              const color = SERIES_COLORS[l.series % SERIES_COLORS.length];
              return (
                <G key={l.series}>
                  {l.segments.map((seg, i) => (
                    <Polyline key={i} points={pointsAttr(seg)} fill="none" stroke={color} strokeWidth={2} />
                  ))}
                  {l.dots.map((d, i) => (
                    <Circle key={i} cx={d.x} cy={d.y} r={3} fill={color} />
                  ))}
                </G>
              );
            })}
            {layout.xLabels.map((l, i) => (
              <SvgText key={i} x={l.x} y={layout.plot.y + layout.plot.h + 16} textAnchor="middle" fontSize={11} fill={p.muted}>
                {l.text}
              </SvgText>
            ))}
          </Svg>
          {layout.legend.length > 1 && (
            <View style={s.row}>
              {layout.legend.map((l) => (
                <Text key={l.name} style={[s.muted, { color: l.color }]}>
                  ■ {l.name}
                </Text>
              ))}
            </View>
          )}
          {data.note && <Text style={s.muted}>{data.note}</Text>}
        </View>
      )}
    </ScrollView>
  );
}

function FormsTab({ w, space, sheet }: { w: Workspace; space: string; sheet: SheetState }) {
  const linked = sheet.meta?.form ?? null;
  const { choices, table, ready } = useFormTable(w, space, linked);
  useEffect(() => {
    if (ready && !linked && choices.length === 1) void sheet.link(choices[0].formId);
  }, [ready, linked, choices, sheet]);
  return (
    <ScrollView contentContainerStyle={s.content}>
      <Text style={s.muted}>Read-only. Rows come from Offline Forms submissions, one per submission ID.</Text>
      {!ready ? (
        <Text style={s.muted}>Reading responses…</Text>
      ) : !choices.length ? (
        <Text style={s.muted}>No forms on this device yet. Submissions from Offline Forms appear here.</Text>
      ) : (
        <View style={[s.row, { flexWrap: 'wrap', justifyContent: 'flex-start' }]}>
          {choices.map((c) => (
            <Btn
              key={c.formId}
              text={`${c.title} (${c.responses})`}
              on={c.formId === linked}
              press={() => void sheet.link(c.formId === linked ? null : c.formId)}
            />
          ))}
        </View>
      )}
      {table && (
        <ScrollView horizontal style={s.panel}>
          <View>
            <View style={s.gridRow}>
              {['Submission', ...table.columns.map((c) => c.title)].map((h, i) => (
                <Text key={i} style={[s.tableCell, s.tableHead]} numberOfLines={1}>
                  {h}
                </Text>
              ))}
            </View>
            {table.rows.map((row) => (
              <View key={row.submissionId} style={s.gridRow}>
                <Text style={[s.tableCell, s.muted]} numberOfLines={1}>
                  {row.submissionId}
                </Text>
                {row.cells.map((cell, i) => (
                  <Text key={table.columns[i].id} style={s.tableCell} numberOfLines={2}>
                    {cell}
                  </Text>
                ))}
              </View>
            ))}
            <Text style={[s.muted, { paddingTop: 8 }]}>
              {table.rows.length} {table.rows.length === 1 ? 'response' : 'responses'} to {table.title}
            </Text>
          </View>
        </ScrollView>
      )}
    </ScrollView>
  );
}

const s = StyleSheet.create({
  page: { flex: 1, backgroundColor: p.paper },
  content: { padding: 18, gap: 12, paddingBottom: 40 },
  title: { fontWeight: '700', color: p.ink, fontSize: 32, letterSpacing: -1 },
  head: { fontWeight: '600', fontSize: 19, color: p.ink },
  row: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  muted: { color: p.muted, fontSize: 14 },
  error: { color: '#b3261e', fontSize: 13 },
  panel: { backgroundColor: 'white', padding: 14, borderRadius: 16, gap: 8, borderColor: p.rule, borderWidth: 1 },
  banner: { backgroundColor: '#fff4d6', padding: 10, borderRadius: 10 },
  bannerText: { color: '#5c4300', fontSize: 13 },
  button: {
    justifyContent: 'center',
    minHeight: 44,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingVertical: 8,
    paddingHorizontal: 14,
    borderRadius: 99,
    borderWidth: 1,
    borderColor: p.rule,
    backgroundColor: 'white',
  },
  buttonOn: { backgroundColor: p.accent, borderColor: p.accent },
  buttonText: { color: p.ink, fontWeight: '500' },
  input: { color: p.ink, fontSize: 16, padding: 10, borderWidth: 1, borderRadius: 12, borderColor: p.rule, backgroundColor: 'white' },
  formula: { flexDirection: 'row', borderWidth: 1, borderColor: p.rule, borderRadius: 12, backgroundColor: 'white', overflow: 'hidden' },
  cellName: { paddingHorizontal: 10, paddingVertical: 10, color: p.muted, minWidth: 64, borderRightWidth: 1, borderColor: p.rule, fontVariant: ['tabular-nums'] },
  formulaInput: { flex: 1, paddingHorizontal: 10, fontSize: 16, color: p.ink, fontFamily: 'Menlo' },
  gridRow: { flexDirection: 'row' },
  headCell: { width: CELL_W, height: CELL_H, alignItems: 'center', justifyContent: 'center', backgroundColor: '#f1f5f2', borderWidth: StyleSheet.hairlineWidth, borderColor: p.rule },
  headOn: { backgroundColor: '#d9eee2' },
  headText: { color: p.muted, fontSize: 12 },
  cell: { width: CELL_W, height: CELL_H, justifyContent: 'center', paddingHorizontal: 6, backgroundColor: 'white', borderWidth: StyleSheet.hairlineWidth, borderColor: '#e7ece8' },
  cellSel: { backgroundColor: '#e3f2ea' },
  cellFocus: { borderColor: p.accent, borderWidth: 2 },
  cellText: { color: p.ink, fontSize: 14, fontVariant: ['tabular-nums'] },
  cellError: { color: '#b3261e', fontWeight: '600' },
  tableCell: { width: 130, paddingVertical: 6, paddingRight: 10, color: p.ink, fontSize: 14 },
  tableHead: { fontWeight: '600' },
});
