import { intersects, type Pack, type RoadClass } from './pack';
import { viewBox, type Camera, type Size } from './camera';

// Map colours and level of detail, shared by the canvas (web, Mac) and SVG
// (iPhone) renderers so both devices draw the same map.

export const mapColors = {
  land: '#f1efe9',
  water: '#a9cfe0',
  waterEdge: '#93bfd3',
  green: '#cfe5c4',
  pier: '#e7e3da',
  building: '#e1ddd4',
  buildingEdge: '#d2cdc2',
  rail: '#a7a29a',
  casing: '#cfc8bc',
  label: '#3b4744',
  halo: 'rgba(250,250,247,0.92)',
  poi: '#6d5f4d',
};

export const roadStyle: Record<RoadClass, { color: string; width: number; minPx: number; from: number }> = {
  // width in metres, minPx is the narrowest it draws, `from` the scale (px per m) it appears at
  major: { color: '#f6cf7b', width: 16, minPx: 2.2, from: 0 },
  secondary: { color: '#fbe3a4', width: 13, minPx: 1.8, from: 0 },
  tertiary: { color: '#ffffff', width: 11, minPx: 1.4, from: 0 },
  minor: { color: '#ffffff', width: 9, minPx: 1, from: 0.12 },
  service: { color: '#ffffff', width: 5, minPx: 0.8, from: 0.6 },
  path: { color: '#d68f7c', width: 1.4, minPx: 0.8, from: 0.9 },
};
export const roadWidth = (cls: RoadClass, scale: number) =>
  Math.max(roadStyle[cls].minPx, roadStyle[cls].width * scale);
export const showRoad = (cls: RoadClass, scale: number) => scale >= roadStyle[cls].from;
export const BUILDINGS_FROM = 0.55;
export const POIS_FROM = 1.6;

export const poiColors: Record<string, string> = {
  transit: '#2a64c6',
  food: '#d0453b',
  cafe: '#a5622a',
  bar: '#a33e8a',
  museum: '#7a4bc0',
  sight: '#217c81',
  hotel: '#c24d7e',
  park: '#3d8b37',
  health: '#c53b3b',
  civic: '#5a6b78',
  shop: '#2f7d9a',
};

export type Label = {
  text: string;
  x: number;
  y: number;
  angle: number;
  kind: 'street' | 'poi';
  color: string;
  // The pack place for `poi` labels.
  id?: string;
};

const CHAR_W = 6.4;
type Rect = { x0: number; y0: number; x1: number; y1: number };
const hits = (a: Rect, b: Rect) => a.x0 < b.x1 && a.x1 > b.x0 && a.y0 < b.y1 && a.y1 > b.y0;

// The longest nearly straight stretch of a line inside the view: its middle
// (world), length (screen px) and direction in degrees.
function straightRun(p: Float64Array, s: number, view: { x0: number; y0: number; x1: number; y1: number }) {
  let best: { x: number; y: number; len: number; angle: number } | null = null;
  let start = 0,
    len = 0,
    dir = NaN;
  const inside = (i: number) => p[i] >= view.x0 && p[i] <= view.x1 && p[i + 1] >= view.y0 && p[i + 1] <= view.y1;
  const close = (end: number) => {
    if (len > (best?.len ?? 0)) {
      // Middle of the run by length.
      let half = len / 2 / s;
      let x = p[start],
        y = p[start + 1];
      for (let i = start + 2; i <= end; i += 2) {
        const seg = Math.hypot(p[i] - p[i - 2], p[i + 1] - p[i - 1]);
        if (seg >= half) {
          const t = seg ? half / seg : 0;
          x = p[i - 2] + (p[i] - p[i - 2]) * t;
          y = p[i - 1] + (p[i + 1] - p[i - 1]) * t;
          break;
        }
        half -= seg;
      }
      best = { x, y, len, angle: (Math.atan2(p[end + 1] - p[start + 1], p[end] - p[start]) * 180) / Math.PI };
    }
  };
  for (let i = 2; i < p.length; i += 2) {
    const ok = inside(i - 2) && inside(i);
    const a = Math.atan2(p[i + 1] - p[i - 1], p[i] - p[i - 2]);
    const seg = Math.hypot(p[i] - p[i - 2], p[i + 1] - p[i - 1]) * s;
    let turn = Math.abs(a - dir);
    if (turn > Math.PI) turn = 2 * Math.PI - turn;
    if (!ok || !(turn < 0.14)) {
      if (len) close(i - 2);
      len = 0;
      start = i - 2;
      dir = a;
      if (!ok) continue;
    }
    len += seg;
  }
  if (len) close(p.length - 2);
  return best as { x: number; y: number; len: number; angle: number } | null;
}

// Street and place labels in screen pixels, placed greedily without overlaps.
export function placeLabels(pack: Pack, cam: Camera, size: Size, max = 70): Label[] {
  const s = cam.scale;
  const tx = size.width / 2 - cam.x * s,
    ty = size.height / 2 - cam.y * s;
  const view = viewBox(cam, size);
  const taken: Rect[] = [];
  const out: Label[] = [];
  const free = (r: Rect) => r.x0 > 2 && r.y0 > 2 && r.x1 < size.width - 2 && r.y1 < size.height - 2 && !taken.some((t) => hits(t, r));
  const order: RoadClass[] = ['major', 'secondary', 'tertiary', 'minor', 'path'];
  const placed = new Map<string, { x: number; y: number }[]>();
  for (const cls of order) {
    if (!showRoad(cls, s) || (cls === 'minor' && s < 0.35) || (cls === 'path' && s < 2)) continue;
    for (const road of pack.roads) {
      if (out.length >= max) return out;
      if (road.cls !== cls || !road.name || !intersects(road.box, view)) continue;
      const w = road.name.length * CHAR_W + 8;
      const run = straightRun(road.pts, s, view);
      if (!run || run.len < w) continue;
      const { x: wx, y: wy } = run;
      const x = wx * s + tx,
        y = wy * s + ty;
      const others = placed.get(road.name) ?? [];
      if (others.some((o) => Math.hypot(o.x - x, o.y - y) < 260)) continue;
      let angle = run.angle;
      if (angle > 90) angle -= 180;
      if (angle < -90) angle += 180;
      const a = (angle * Math.PI) / 180;
      const hw = (Math.abs(Math.cos(a)) * w + Math.abs(Math.sin(a)) * 12) / 2,
        hh = (Math.abs(Math.sin(a)) * w + Math.abs(Math.cos(a)) * 12) / 2;
      const r = { x0: x - hw, y0: y - hh, x1: x + hw, y1: y + hh };
      if (!free(r)) continue;
      taken.push(r);
      placed.set(road.name, [...others, { x, y }]);
      out.push({ text: road.name, x, y, angle, kind: 'street', color: mapColors.label });
    }
  }
  if (s >= POIS_FROM) {
    for (const poi of pack.pois) {
      if (out.length >= max) break;
      if (poi.x < view.x0 || poi.x > view.x1 || poi.y < view.y0 || poi.y > view.y1) continue;
      const x = poi.x * s + tx,
        y = poi.y * s + ty;
      const w = Math.min(poi.name.length, 28) * 6 + 12;
      const r = { x0: x - 5, y0: y - 7, x1: x + w, y1: y + 7 };
      if (!free(r)) continue;
      taken.push(r);
      const text = poi.name.length > 28 ? poi.name.slice(0, 27) + '…' : poi.name;
      out.push({ text, x, y, angle: 0, kind: 'poi', color: poiColors[poi.kind] ?? mapColors.poi, id: poi.id });
    }
  }
  return out;
}

// The labelled pack place closest to a screen point, within `radius` pixels.
export function poiAt(labels: readonly Label[], at: { x: number; y: number }, radius = 16) {
  let best: { id: string; d: number } | null = null;
  for (const l of labels) {
    if (l.kind !== 'poi' || !l.id) continue;
    // The label text extends to the right of the dot.
    const dx = at.x < l.x ? l.x - at.x : Math.max(0, at.x - l.x - l.text.length * 6);
    const d = Math.hypot(dx, at.y - l.y);
    if (d <= radius && (!best || d < best.d)) best = { id: l.id, d };
  }
  return best?.id ?? null;
}
