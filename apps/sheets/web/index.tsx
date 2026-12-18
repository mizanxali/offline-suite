import { AppTitle } from '@suite/ui/web';
import { memo, useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { BarChart3, ClipboardList, LineChart, Plus, Sheet, Table2 } from 'lucide-react';
import type { AppProps, Workspace } from '@suite/workspace';
import { useWorkspace } from '@suite/ui';
import {
  addrKey,
  colName,
  COLS,
  inRange,
  normalize,
  parseAddr,
  parseRange,
  rangeText,
  ROWS,
  type Addr,
  type Range,
} from '../shared/grid';
import { formatNumber, formatValue, rangeStats, type CellValue } from '../shared/formula';
import { chartData, layoutChart, pointsAttr, SERIES_COLORS, type ChartKind } from '../shared/chart';
import { inputProblem, renameSheet, SAMPLE } from '../shared/store';
import { syncLabel, useFormTable, useSheet, useSheetList, type SheetState } from '../shared/useSheets';
import './sheets.css';

export default function SheetsApp({ workspace, onClose }: AppProps) {
  const state = useWorkspace(workspace);
  if (!state.space)
    return (
      <div className="sheets">
        <AppTitle id="sheets" />
        <div className="sheets-empty">
          <p>Sheets live in your personal workspace so your linked devices can share them.</p>
          <p>
            To use the workspace of another device, open Devices and join it first. Two separately
            created workspaces cannot be merged later.
          </p>
          <div className="sheets-row">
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
  return <Home key={state.space} w={workspace} space={state.space} />;
}

function Home({ w, space }: { w: Workspace; space: string }) {
  const state = useWorkspace(w);
  const list = useSheetList(w, space);
  const [chosen, setChosen] = useState<string | null>(null);
  const current = list.sheets.find((s) => s.id === chosen) ?? list.sheets[0] ?? null;

  const create = async (sample: boolean) => {
    const id = await list.create(sample ? SAMPLE : { title: 'Untitled sheet' });
    if (id) setChosen(id);
  };

  return (
    <div className="sheets">
      <div className="sheets-head">
        <AppTitle id="sheets" />
        {list.sheets.length > 0 && (
          <select
            aria-label="Sheet"
            value={current?.id ?? ''}
            onChange={(e) => setChosen(e.target.value)}
          >
            {list.sheets.map((s) => (
              <option key={s.id} value={s.id}>
                {s.title}
              </option>
            ))}
          </select>
        )}
        <button className="primary" onClick={() => void create(false)}>
          <Plus size={16} /> New sheet
        </button>
        <button onClick={() => void create(true)}>
          <Sheet size={16} /> Sample budget
        </button>
        <small role="status">{syncLabel(state)}</small>
      </div>
      {!list.ready ? (
        <p className="sheets-muted">Opening sheets…</p>
      ) : !current ? (
        <div className="sheets-none app-empty">
          <Table2 size={42} strokeWidth={1.4} />
          <p>Create a sheet, or start from the sample budget with a total and a chart.</p>
        </div>
      ) : (
        <SheetView key={current.id} w={w} space={space} id={current.id} />
      )}
    </div>
  );
}

function SheetView({ w, space, id }: { w: Workspace; space: string; id: string }) {
  const sheet = useSheet(w, space, id);
  const [tab, setTab] = useState<'grid' | 'forms'>('grid');
  const [title, setTitle] = useState<string | null>(null);
  if (!sheet.ready || !sheet.meta) return <p className="sheets-muted">Opening the sheet…</p>;
  const meta = sheet.meta;
  const saveTitle = () => {
    if (title !== null && title.trim() !== meta.title)
      void renameSheet(w.data, space, id, title).catch(() => w.report('Could not rename the sheet.'));
    setTitle(null);
  };
  return (
    <>
      <div className="sheets-bar">
        <input
          className="sheets-title"
          aria-label="Sheet title"
          value={title ?? meta.title}
          onChange={(e) => setTitle(e.target.value)}
          onBlur={saveTitle}
          onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
        />
        <nav className="sheets-tabs" aria-label="Sheet views">
          <button className={tab === 'grid' ? 'active' : ''} aria-pressed={tab === 'grid'} onClick={() => setTab('grid')}>
            <Table2 size={15} /> Grid
          </button>
          <button className={tab === 'forms' ? 'active' : ''} aria-pressed={tab === 'forms'} onClick={() => setTab('forms')}>
            <ClipboardList size={15} /> Form responses
          </button>
        </nav>
      </div>
      {sheet.unsyncable.length > 0 && (
        <div className="sheets-banner" role="alert">
          Cells {sheet.unsyncable.join(', ')} have too much edit history to reach a device that was
          away. Devices that stayed connected have them. Opening Sheets on every linked device lets
          this one start the cells afresh.
        </div>
      )}
      {tab === 'grid' ? <GridTab sheet={sheet} /> : <FormsTab w={w} space={space} sheet={sheet} />}
    </>
  );
}

// Grid

type Editing = { key: string; draft: string; where: 'cell' | 'bar' };

function GridTab({ sheet }: { sheet: SheetState }) {
  const [anchor, setAnchor] = useState<Addr>({ r: 0, c: 0 });
  const [focus, setFocus] = useState<Addr>({ r: 0, c: 0 });
  const [editing, setEditing] = useState<Editing | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const grid = useRef<HTMLDivElement>(null);
  const selection = normalize(anchor, focus);
  const focusKey = addrKey(focus);
  const raw = sheet.cells.get(focusKey) ?? '';
  const value = sheet.values.get(focusKey);

  // Read through a ref so a blur and a click that both commit write only once:
  // every write adds history to the region document.
  const editRef = useRef<Editing | null>(null);
  editRef.current = editing;
  const commit = useCallback(async () => {
    const ed = editRef.current;
    if (!ed) return true;
    const problem = inputProblem(ed.draft);
    if (problem) {
      setProblem(problem);
      return false;
    }
    editRef.current = null;
    setEditing(null);
    setProblem(null);
    if (ed.draft !== (sheet.cells.get(ed.key) ?? '')) await sheet.write(ed.key, ed.draft);
    return true;
  }, [sheet]);

  const select = useCallback(
    async (a: Addr, extend = false) => {
      if (!(await commit())) return;
      const clamped = { r: Math.max(0, Math.min(ROWS - 1, a.r)), c: Math.max(0, Math.min(COLS - 1, a.c)) };
      setFocus(clamped);
      if (!extend) setAnchor(clamped);
      grid.current?.querySelector(`[data-cell="${addrKey(clamped)}"]`)?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    },
    [commit],
  );

  const startEdit = (draft: string, where: Editing['where'] = 'cell') => {
    setProblem(null);
    setEditing({ key: focusKey, draft, where });
  };

  const clearSelection = async () => {
    for (let r = selection.r0; r <= selection.r1; r++)
      for (let c = selection.c0; c <= selection.c1; c++) {
        const key = addrKey({ r, c });
        if (sheet.cells.has(key)) await sheet.write(key, '');
      }
  };

  const onGridKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (editing) return;
    const move = (dr: number, dc: number) => {
      e.preventDefault();
      void select({ r: focus.r + dr, c: focus.c + dc }, e.shiftKey);
    };
    if (e.key === 'ArrowUp') move(-1, 0);
    else if (e.key === 'ArrowDown') move(1, 0);
    else if (e.key === 'ArrowLeft') move(0, -1);
    else if (e.key === 'ArrowRight') move(0, 1);
    else if (e.key === 'Tab') move(0, e.shiftKey ? -1 : 1);
    else if (e.key === 'Enter' || e.key === 'F2') {
      e.preventDefault();
      startEdit(raw);
    } else if (e.key === 'Delete' || e.key === 'Backspace') {
      e.preventDefault();
      void clearSelection();
    } else if (e.key.length === 1 && !e.metaKey && !e.ctrlKey && !e.altKey) {
      e.preventDefault();
      startEdit(e.key);
    }
  };

  const onEditorKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      setEditing(null);
      setProblem(null);
      grid.current?.focus();
    } else if (e.key === 'Enter' || e.key === 'Tab') {
      e.preventDefault();
      const next = e.key === 'Enter' ? { r: focus.r + (e.shiftKey ? -1 : 1), c: focus.c } : { r: focus.r, c: focus.c + (e.shiftKey ? -1 : 1) };
      void commit().then((ok) => {
        if (!ok) return;
        void select(next);
        grid.current?.focus();
      });
    }
  };

  // Stable handlers for the memoized rows; they call the latest closures.
  const latest = useRef({ select, commit, onEditorKey, cells: sheet.cells });
  latest.current = { select, commit, onEditorKey, cells: sheet.cells };
  const on = useMemo<RowHandlers>(
    () => ({
      pick: (a, extend) => void latest.current.select(a, extend),
      edit: (a) =>
        void latest.current
          .select(a)
          .then(() => setEditing({ key: addrKey(a), draft: latest.current.cells.get(addrKey(a)) ?? '', where: 'cell' })),
      draft: (draft) => setEditing((ed) => (ed ? { ...ed, draft } : ed)),
      key: (e) => latest.current.onEditorKey(e),
      blur: () => void latest.current.commit(),
    }),
    [],
  );

  const stats = rangeStats(selection, sheet.values);
  return (
    <div className="sheets-work">
      <div className="sheets-main">
        <div className="sheets-formula">
          <span className="sheets-name">{rangeText(selection)}</span>
          <input
            aria-label={`Contents of ${focusKey}`}
            placeholder="Type a value or =SUM(A1:A5)"
            value={editing ? editing.draft : raw}
            onFocus={() => !editing && startEdit(raw, 'bar')}
            onChange={(e) => setEditing({ key: focusKey, draft: e.target.value, where: 'bar' })}
            onKeyDown={onEditorKey}
            onBlur={() => void commit()}
          />
        </div>
        {(problem || value?.kind === 'error') && (
          <p className="sheets-error" role="alert">
            {problem ?? (value?.kind === 'error' ? `${value.code} ${value.message}` : '')}
          </p>
        )}
        <div className="sheets-grid" ref={grid} tabIndex={0} onKeyDown={onGridKey} aria-label="Cells">
          <table>
            <thead>
              <tr>
                <th className="corner" />
                {Array.from({ length: COLS }, (_, c) => (
                  <th key={c} className={c >= selection.c0 && c <= selection.c1 ? 'on' : ''}>
                    {colName(c)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {Array.from({ length: ROWS }, (_, r) => (
                <Row
                  key={r}
                  r={r}
                  values={sheet.values}
                  selection={r >= selection.r0 && r <= selection.r1 ? selection : null}
                  focusCol={focus.r === r ? focus.c : -1}
                  editing={editing?.where === 'cell' && parseAddr(editing.key)!.r === r ? editing : null}
                  on={on}
                />
              ))}
            </tbody>
          </table>
        </div>
        <p className="sheets-status">
          {stats.count > 0
            ? `Sum ${formatNumber(stats.sum)} · Average ${formatNumber(stats.average!)} · Count ${stats.count}`
            : stats.filled > 0
              ? `${stats.filled} filled`
              : 'Select cells to see their sum'}
        </p>
      </div>
      <ChartPanel sheet={sheet} selection={selection} />
    </div>
  );
}

type RowHandlers = {
  pick: (a: Addr, extend: boolean) => void;
  edit: (a: Addr) => void;
  draft: (draft: string) => void;
  key: (e: KeyboardEvent<HTMLInputElement>) => void;
  blur: () => void;
};

const Row = memo(function Row({
  r,
  values,
  selection,
  focusCol,
  editing,
  on,
}: {
  r: number;
  values: ReadonlyMap<string, CellValue>;
  selection: Range | null;
  focusCol: number;
  editing: Editing | null;
  on: RowHandlers;
}) {
  return (
    <tr>
      <th className={selection ? 'on' : ''}>{r + 1}</th>
      {Array.from({ length: COLS }, (_, c) => {
        const key = addrKey({ r, c });
        const v = values.get(key);
        const cls = [
          v?.kind ?? 'empty',
          selection && inRange(selection, { r, c }) ? 'sel' : '',
          focusCol === c ? 'focus' : '',
        ].join(' ');
        if (editing && editing.key === key)
          return (
            <td key={c} className={cls + ' editing'} data-cell={key}>
              <input
                autoFocus
                aria-label={`Edit ${key}`}
                value={editing.draft}
                onChange={(e) => on.draft(e.target.value)}
                onKeyDown={on.key}
                onBlur={on.blur}
              />
            </td>
          );
        return (
          <td
            key={c}
            className={cls}
            data-cell={key}
            title={v?.kind === 'error' ? `${v.code} ${v.message}` : undefined}
            onMouseDown={(e) => {
              e.preventDefault();
              (e.currentTarget.closest('.sheets-grid') as HTMLElement | null)?.focus();
              on.pick({ r, c }, e.shiftKey);
            }}
            onDoubleClick={() => on.edit({ r, c })}
          >
            {v ? formatValue(v) : ''}
          </td>
        );
      })}
    </tr>
  );
});

// Chart

function ChartPanel({ sheet, selection }: { sheet: SheetState; selection: Range }) {
  const setting = sheet.meta?.chart ?? null;
  const [draft, setDraft] = useState<string | null>(null);
  const range = setting ? parseRange(setting.range) : null;
  const kind: ChartKind = setting?.kind ?? 'bar';
  const data = useMemo(() => (range ? chartData(range, sheet.values) : null), [range?.r0, range?.c0, range?.r1, range?.c1, sheet.values]);
  const layout = useMemo(() => (data ? layoutChart(data, kind, 420, 240) : null), [data, kind]);
  // An invalid range stays in the field with an explanation; blank restores the saved one.
  const saveRange = (text: string) => {
    if (!text.trim() || text.trim().toUpperCase() === setting?.range) return setDraft(null);
    if (!parseRange(text)) return;
    setDraft(null);
    void sheet.chart({ range: text, kind });
  };
  return (
    <aside className="sheets-chart">
      <div className="sheets-row">
        <h2>Chart</h2>
        <button className={kind === 'bar' ? 'active' : ''} aria-pressed={kind === 'bar'} onClick={() => void sheet.chart({ kind: 'bar', range: setting?.range ?? rangeText(selection) })}>
          <BarChart3 size={15} /> Bar
        </button>
        <button className={kind === 'line' ? 'active' : ''} aria-pressed={kind === 'line'} onClick={() => void sheet.chart({ kind: 'line', range: setting?.range ?? rangeText(selection) })}>
          <LineChart size={15} /> Line
        </button>
      </div>
      <div className="sheets-row">
        <input
          aria-label="Chart range"
          placeholder="A1:B5"
          value={draft ?? setting?.range ?? ''}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={(e) => saveRange(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
        />
        <button onClick={() => void sheet.chart({ range: rangeText(selection), kind })}>Use selection</button>
      </div>
      {draft !== null && draft.trim() && !parseRange(draft) && <p className="sheets-error">Use a range inside A1:Z100, like A1:B5.</p>}
      {!layout || !data ? (
        <p className="sheets-muted">Select some cells and choose Use selection to chart them.</p>
      ) : (
        <>
          <ChartSvg layout={layout} kind={kind} />
          {data.note && <p className="sheets-muted">{data.note}</p>}
        </>
      )}
    </aside>
  );
}

function ChartSvg({ layout, kind }: { layout: ReturnType<typeof layoutChart>; kind: ChartKind }) {
  const { plot } = layout;
  return (
    <figure>
      <svg viewBox={`0 0 ${layout.width} ${layout.height}`} role="img" aria-label={`${kind} chart`}>
        {layout.ticks.map((t) => (
          <g key={t.label}>
            <line x1={plot.x} x2={plot.x + plot.w} y1={t.y} y2={t.y} stroke="#dbdee3" />
            <text x={plot.x - 6} y={t.y + 4} textAnchor="end" fontSize="11" fill="#525967">
              {t.label}
            </text>
          </g>
        ))}
        <line x1={plot.x} x2={plot.x + plot.w} y1={layout.zeroY} y2={layout.zeroY} stroke="#525967" />
        {layout.bars.map((b, i) => (
          <rect key={i} x={b.x} y={b.y} width={b.w} height={b.h} rx={2} fill={SERIES_COLORS[b.series % SERIES_COLORS.length]}>
            <title>{`${b.label}: ${formatNumber(b.value)}`}</title>
          </rect>
        ))}
        {layout.lines.map((l) => (
          <g key={l.series} stroke={SERIES_COLORS[l.series % SERIES_COLORS.length]} fill={SERIES_COLORS[l.series % SERIES_COLORS.length]}>
            {l.segments.map((s, i) => (
              <polyline key={i} points={pointsAttr(s)} fill="none" strokeWidth={2} />
            ))}
            {l.dots.map((d, i) => (
              <circle key={i} cx={d.x} cy={d.y} r={3} />
            ))}
          </g>
        ))}
        {layout.xLabels.map((l, i) => (
          <text key={i} x={l.x} y={plot.y + plot.h + 16} textAnchor="middle" fontSize="11" fill="#525967">
            {l.text}
          </text>
        ))}
      </svg>
      {layout.legend.length > 1 && (
        <figcaption>
          {layout.legend.map((l) => (
            <span key={l.name}>
              <i style={{ background: l.color }} /> {l.name}
            </span>
          ))}
        </figcaption>
      )}
    </figure>
  );
}

// Forms

function FormsTab({ w, space, sheet }: { w: Workspace; space: string; sheet: SheetState }) {
  const linked = sheet.meta?.form ?? null;
  const { choices, table, ready } = useFormTable(w, space, linked);
  useEffect(() => {
    // Link the only form automatically, so the first submission shows up without setup.
    if (ready && !linked && choices.length === 1) void sheet.link(choices[0].formId);
  }, [ready, linked, choices, sheet]);
  return (
    <section className="sheets-forms">
      <div className="sheets-row">
        <label>
          Linked form{' '}
          <select value={linked ?? ''} onChange={(e) => void sheet.link(e.target.value || null)}>
            <option value="">None</option>
            {linked && !choices.some((c) => c.formId === linked) && <option value={linked}>{linked} (not on this device yet)</option>}
            {choices.map((c) => (
              <option key={c.formId} value={c.formId}>
                {c.title} · {c.responses} {c.responses === 1 ? 'response' : 'responses'}
              </option>
            ))}
          </select>
        </label>
        <small className="sheets-muted">Read-only. Rows come from Offline Forms submissions, one per submission ID.</small>
      </div>
      {!ready ? (
        <p className="sheets-muted">Reading responses…</p>
      ) : !choices.length ? (
        <p className="sheets-muted">No forms on this device yet. Submissions from Offline Forms appear here.</p>
      ) : !table ? (
        <p className="sheets-muted">Choose a form to show its responses.</p>
      ) : (
        <div className="sheets-table">
          <table>
            <thead>
              <tr>
                <th>Submission</th>
                <th>Submitted</th>
                {table.columns.map((c) => (
                  <th key={c.id} title={c.id}>
                    {c.title}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {table.rows.map((row) => (
                <tr key={row.submissionId}>
                  <td className="id">{row.submissionId}</td>
                  <td>{row.submittedAt ? new Date(row.submittedAt).toLocaleString() : 'Arriving…'}</td>
                  {row.cells.map((cell, i) => (
                    <td key={table.columns[i].id}>{cell}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
          {!table.rows.length && <p className="sheets-muted">No responses to {table.title} yet.</p>}
          <p className="sheets-muted">
            {table.rows.length} {table.rows.length === 1 ? 'response' : 'responses'} to {table.title}
          </p>
        </div>
      )}
    </section>
  );
}
