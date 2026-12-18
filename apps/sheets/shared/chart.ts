import { addrKey, colName, rangeText, type Range } from './grid';
import { formatNumber, type CellValue } from './formula';

// Chart data and geometry. Pure: the web view draws it with SVG elements and
// the iPhone view with react-native-svg, from the same layout.

export type ChartKind = 'bar' | 'line';
export const CHART_KINDS: ChartKind[] = ['bar', 'line'];
export type Series = { name: string; values: (number | null)[] };
export type ChartData = { labels: string[]; series: Series[]; note: string | null };

export const MAX_POINTS = 100;
export const MAX_SERIES = 5;
export const SERIES_COLORS = ['#148059', '#1966c6', '#d05246', '#b56d05', '#6356c1'];

/**
 * Reads a range as chart series. The first row is a header when it holds only
 * text; the first column is the category labels when it holds only text and
 * there is another column. Every other column with at least one number is a
 * series. Text, blanks and errors inside a series are gaps.
 */
export function chartData(range: Range, values: ReadonlyMap<string, CellValue>): ChartData {
  const get = (r: number, c: number) => values.get(addrKey({ r, c })) ?? { kind: 'empty' as const };
  const textOrEmpty = (v: CellValue) => v.kind === 'text' || v.kind === 'empty';
  const rowCells = (r: number) =>
    Array.from({ length: range.c1 - range.c0 + 1 }, (_, i) => get(r, range.c0 + i));
  const colCells = (c: number, from: number) =>
    Array.from({ length: range.r1 - from + 1 }, (_, i) => get(from + i, c));

  const firstRow = rowCells(range.r0);
  const header =
    range.r1 > range.r0 && firstRow.every(textOrEmpty) && firstRow.some((v) => v.kind === 'text');
  const top = header ? range.r0 + 1 : range.r0;
  const firstCol = colCells(range.c0, top);
  const labelled =
    range.c1 > range.c0 && firstCol.every(textOrEmpty) && firstCol.some((v) => v.kind === 'text');
  const left = labelled ? range.c0 + 1 : range.c0;

  const notes: string[] = [];
  let bottom = range.r1;
  if (bottom - top + 1 > MAX_POINTS) {
    bottom = top + MAX_POINTS - 1;
    notes.push(`Showing the first ${MAX_POINTS} rows.`);
  }
  const labels: string[] = [];
  for (let r = top; r <= bottom; r++) {
    const v = get(r, range.c0);
    labels.push(labelled && v.kind === 'text' ? v.value : String(r + 1));
  }
  const series: Series[] = [];
  for (let c = left; c <= range.c1; c++) {
    const vals: (number | null)[] = [];
    for (let r = top; r <= bottom; r++) {
      const v = get(r, c);
      vals.push(v.kind === 'number' ? v.value : null);
    }
    if (!vals.some((v) => v !== null)) continue;
    if (series.length === MAX_SERIES) {
      notes.push(`Showing the first ${MAX_SERIES} series.`);
      break;
    }
    const h = get(range.r0, c);
    series.push({ name: header && h.kind === 'text' ? h.value : colName(c), values: vals });
  }
  if (!series.length) notes.unshift(`No numbers in ${rangeText(range)} to chart.`);
  return { labels, series, note: notes.length ? notes.join(' ') : null };
}

export type Point = { x: number; y: number };
export type ChartLayout = {
  width: number;
  height: number;
  plot: { x: number; y: number; w: number; h: number };
  ticks: { y: number; label: string }[];
  zeroY: number;
  bars: { x: number; y: number; w: number; h: number; series: number; label: string; value: number }[];
  /** Each series as polyline segments; a gap (no number) breaks the line. */
  lines: { series: number; segments: Point[][]; dots: Point[] }[];
  xLabels: { x: number; text: string }[];
  legend: { name: string; color: string }[];
};

/** Tick values with a 1, 2 or 5 step covering min…max. */
export function niceTicks(min: number, max: number, target = 5) {
  if (min === max) {
    if (min === 0) max = 1;
    else if (min > 0) min = 0;
    else max = 0;
  }
  const raw = (max - min) / target;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const norm = raw / mag;
  const step = (norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 5 ? 5 : 10) * mag;
  const lo = Math.floor(min / step) * step,
    hi = Math.ceil(max / step) * step;
  const ticks: number[] = [];
  for (let i = 0; lo + i * step <= hi + step / 2 && i <= 50; i++)
    ticks.push(Number((lo + i * step).toPrecision(12)));
  return ticks;
}

const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + '…' : s);

export function layoutChart(
  data: ChartData,
  kind: ChartKind,
  width: number,
  height: number,
): ChartLayout {
  const plot = { x: 48, y: 12, w: Math.max(10, width - 60), h: Math.max(10, height - 44) };
  const legend = data.series.map((s, i) => ({ name: s.name, color: SERIES_COLORS[i % SERIES_COLORS.length] }));
  const nums = data.series.flatMap((s) => s.values.filter((v): v is number => v !== null));
  const empty: ChartLayout = { width, height, plot, ticks: [], zeroY: plot.y + plot.h, bars: [], lines: [], xLabels: [], legend };
  if (!nums.length) return empty;
  let min = Math.min(...nums),
    max = Math.max(...nums);
  if (kind === 'bar') {
    min = Math.min(0, min);
    max = Math.max(0, max);
  }
  const tickValues = niceTicks(min, max);
  const lo = tickValues[0],
    hi = tickValues[tickValues.length - 1];
  const y = (v: number) => plot.y + plot.h - ((v - lo) / (hi - lo)) * plot.h;
  const ticks = tickValues.map((v) => ({ y: y(v), label: formatNumber(v) }));
  const zeroY = y(Math.min(hi, Math.max(lo, 0)));
  const n = data.labels.length;
  const group = plot.w / n;

  const bars: ChartLayout['bars'] = [];
  const lines: ChartLayout['lines'] = [];
  if (kind === 'bar') {
    const barW = (group * 0.7) / data.series.length;
    data.series.forEach((s, si) =>
      s.values.forEach((v, i) => {
        if (v === null) return;
        const top = Math.min(y(v), zeroY);
        bars.push({
          x: plot.x + i * group + group * 0.15 + si * barW,
          y: top,
          w: Math.max(1, barW - 1),
          h: Math.max(0.5, Math.abs(y(v) - zeroY)),
          series: si,
          label: data.labels[i],
          value: v,
        });
      }),
    );
  } else {
    data.series.forEach((s, si) => {
      const segments: Point[][] = [];
      const dots: Point[] = [];
      let current: Point[] = [];
      s.values.forEach((v, i) => {
        if (v === null) {
          if (current.length) segments.push(current);
          current = [];
          return;
        }
        const p = { x: plot.x + group * (i + 0.5), y: y(v) };
        current.push(p);
        dots.push(p);
      });
      if (current.length) segments.push(current);
      lines.push({ series: si, segments, dots });
    });
  }
  // Thin the category labels so they do not overlap.
  const every = Math.max(1, Math.ceil(n / Math.max(1, Math.floor(plot.w / 48))));
  const xLabels = data.labels
    .map((text, i) => ({ x: plot.x + group * (i + 0.5), text: clip(text, 9), i }))
    .filter((l) => l.i % every === 0)
    .map(({ x, text }) => ({ x, text }));
  return { width, height, plot, ticks, zeroY, bars, lines, xLabels, legend };
}

export const pointsAttr = (points: Point[]) =>
  points.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ');
