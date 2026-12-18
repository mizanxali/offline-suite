import { hasDoc, listDocsByPrefix, readMap, type Documents } from '@suite/workspace';
import {
  cellKey,
  inRegion,
  MAX_CELL_BYTES,
  newSheetId,
  parseAddr,
  parseRange,
  parseRegionDoc,
  regionDocId,
  regionOf,
  regionPrefix,
  SHEET_PREFIX,
  sheetDocId,
  utf8Bytes,
  validSheetId,
} from './grid';
import { CHART_KINDS, type ChartKind } from './chart';

// Sheet documents (schema version 1). Portable: only shared `Documents`
// methods, so the same code runs on web, macOS, iPhone, the fixture and real
// SDK replicas.
//
//   sheets.sheet.<sheetId>                 map meta  { v: 1, title, created, form? }
//                                          map chart { range, kind }
//   sheets.region.<sheetId>.<rb>-<cb>      map meta  { v: 1, sheet }
//                                          map cells  A1 → raw input text
//
// Every cell is its own map key, so concurrent writes to one cell resolve
// last-writer-wins to one value and writes to different cells merge.

export const VERSION = 1;
export type ChartSetting = { range: string; kind: ChartKind };
export type SheetMeta = {
  id: string;
  doc: string;
  title: string;
  created: number;
  chart: ChartSetting | null;
  form: string | null;
};

const text = (value: string) => ({ kind: 'text' as const, value });
const int = (value: number) => ({ kind: 'int' as const, value });

/** Null when `raw` can be stored in a cell, otherwise why not. */
export function inputProblem(raw: string) {
  if (utf8Bytes(raw) > MAX_CELL_BYTES) return `A cell holds at most ${MAX_CELL_BYTES} bytes.`;
  return null;
}

function parseMeta(id: string, json: unknown): SheetMeta | null {
  if (!json || typeof json !== 'object') return null;
  const doc = json as Record<string, unknown>;
  const meta = (doc.meta ?? {}) as Record<string, unknown>;
  if (meta.v !== VERSION) return null;
  const chart = (doc.chart ?? {}) as Record<string, unknown>;
  const range = typeof chart.range === 'string' && parseRange(chart.range) ? chart.range : null;
  const kind = CHART_KINDS.includes(chart.kind as ChartKind) ? (chart.kind as ChartKind) : 'bar';
  return {
    id,
    doc: sheetDocId(id),
    title: typeof meta.title === 'string' && meta.title.trim() ? meta.title : 'Untitled sheet',
    created: typeof meta.created === 'number' ? meta.created : 0,
    chart: range ? { range, kind } : null,
    form: typeof meta.form === 'string' && meta.form ? meta.form : null,
  };
}

export async function readSheet(data: Documents, space: string, id: string) {
  if (!validSheetId(id) || !(await hasDoc(data, space, sheetDocId(id)))) return null;
  return parseMeta(id, await data.docJson(space, sheetDocId(id)));
}

/** Newest first. Sheets whose metadata has not arrived yet are not listed. */
export async function listSheets(data: Documents, space: string) {
  const out: SheetMeta[] = [];
  for (const doc of await listDocsByPrefix(data, space, SHEET_PREFIX)) {
    const id = doc.slice(SHEET_PREFIX.length);
    if (!validSheetId(id)) continue;
    const meta = parseMeta(id, await data.docJson(space, doc));
    if (meta) out.push(meta);
  }
  return out.sort((a, b) => b.created - a.created || (a.id < b.id ? -1 : 1));
}

export async function createSheet(
  data: Documents,
  space: string,
  init: { title?: string; cells?: Record<string, string>; chart?: ChartSetting } = {},
) {
  const id = newSheetId();
  const doc = sheetDocId(id);
  await data.mapSet(space, doc, 'meta', 'v', int(VERSION));
  await data.mapSet(space, doc, 'meta', 'title', text(init.title?.trim() || 'Untitled sheet'));
  await data.mapSet(space, doc, 'meta', 'created', int(Date.now()));
  if (init.chart) await writeChart(data, space, doc, init.chart);
  await data.flush(space, doc);
  if (init.cells) await setCells(data, space, id, init.cells);
  return id;
}

export async function renameSheet(data: Documents, space: string, id: string, title: string) {
  const doc = sheetDocId(id);
  await data.mapSet(space, doc, 'meta', 'title', text(title.trim() || 'Untitled sheet'));
  await data.flush(space, doc);
}

async function writeChart(data: Documents, space: string, doc: string, chart: ChartSetting) {
  const range = parseRange(chart.range);
  if (!range) throw Error('Invalid chart range');
  if (!CHART_KINDS.includes(chart.kind)) throw Error('Invalid chart kind');
  await data.mapSet(space, doc, 'chart', 'range', text(chart.range.trim().toUpperCase()));
  await data.mapSet(space, doc, 'chart', 'kind', text(chart.kind));
}
/** Range and kind are separate keys, so one device's range and another's kind both survive. */
export async function setChart(data: Documents, space: string, id: string, chart: Partial<ChartSetting>) {
  const doc = sheetDocId(id);
  if (chart.range !== undefined) {
    if (!parseRange(chart.range)) throw Error('Invalid chart range');
    await data.mapSet(space, doc, 'chart', 'range', text(chart.range.trim().toUpperCase()));
  }
  if (chart.kind !== undefined) {
    if (!CHART_KINDS.includes(chart.kind)) throw Error('Invalid chart kind');
    await data.mapSet(space, doc, 'chart', 'kind', text(chart.kind));
  }
  await data.flush(space, doc);
}

/** Links the sheet's Form responses view to a form, or unlinks it with null. */
export async function linkForm(data: Documents, space: string, id: string, formId: string | null) {
  const doc = sheetDocId(id);
  if (formId) await data.mapSet(space, doc, 'meta', 'form', text(formId));
  else await data.mapDelete(space, doc, 'meta', 'form');
  await data.flush(space, doc);
}

async function writeCell(data: Documents, space: string, id: string, key: string, raw: string) {
  const a = cellKey(key) ? parseAddr(key)! : null;
  if (!a) throw Error(`Invalid cell ${key}`);
  const problem = inputProblem(raw);
  if (problem) throw Error(problem);
  const doc = regionDocId(id, regionOf(a));
  const exists = await hasDoc(data, space, doc);
  if (!raw) {
    // Clearing a cell in a region this device never held needs no document.
    if (!exists) return null;
    await data.mapDelete(space, doc, 'cells', key);
    return doc;
  }
  if (!exists) {
    await data.mapSet(space, doc, 'meta', 'v', int(VERSION));
    await data.mapSet(space, doc, 'meta', 'sheet', text(id));
  }
  await data.mapSet(space, doc, 'cells', key, text(raw));
  return doc;
}

/** Writes one cell (an empty string clears it) and flushes its region. Returns the region doc. */
export async function setCell(data: Documents, space: string, id: string, key: string, raw: string) {
  const doc = await writeCell(data, space, id, key, raw);
  if (doc) await data.flush(space, doc);
  return doc;
}

/** Writes several cells, flushing each touched region once. */
export async function setCells(
  data: Documents,
  space: string,
  id: string,
  cells: Record<string, string>,
) {
  const docs = new Set<string>();
  for (const [key, raw] of Object.entries(cells)) {
    const doc = await writeCell(data, space, id, key, raw);
    if (doc) docs.add(doc);
  }
  for (const doc of docs) await data.flush(space, doc);
  return [...docs];
}

/**
 * The cells of one region document. Keys outside the region, non-text values
 * and blanks are ignored, so a malformed peer write cannot move a cell.
 */
export async function readRegion(data: Documents, space: string, doc: string) {
  const out = new Map<string, string>();
  const region = parseRegionDoc(doc);
  if (!region) return out;
  for (const [key, raw] of Object.entries(await readMap(data, space, doc, 'cells'))) {
    if (typeof raw !== 'string' || !raw || !cellKey(key)) continue;
    if (inRegion(region, parseAddr(key)!)) out.set(key, raw);
  }
  return out;
}

/** Every cell of a sheet this device holds. */
export async function readCells(data: Documents, space: string, id: string) {
  const out = new Map<string, string>();
  for (const doc of await listDocsByPrefix(data, space, regionPrefix(id)))
    for (const [k, v] of await readRegion(data, space, doc)) out.set(k, v);
  return out;
}

/** The first demo: a small budget with a total and a chart. */
export const SAMPLE = {
  title: 'Trip budget',
  cells: {
    A1: 'Item',
    B1: 'Cost',
    A2: 'Train',
    B2: '120',
    A3: 'Hotel',
    B3: '340',
    A4: 'Food',
    B4: '95',
    A5: 'Museum',
    B5: '30',
    A7: 'Total',
    B7: '=SUM(B2:B5)',
    A8: 'Average',
    B8: '=AVERAGE(B2:B5)',
  },
  chart: { range: 'A1:B5', kind: 'bar' as ChartKind },
};
