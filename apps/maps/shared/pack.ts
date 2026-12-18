// A region pack: the base map, bundled with the app and never downloaded at
// run time. Built by tools/build-pack.mjs from OpenStreetMap data. Geometry is
// stored as Google polyline strings over integer deltas in `unit` metres in a
// local projection with y pointing south. Decoded coordinates are metres from
// the pack's north-west corner.
//
// The pack is read-only and separate from annotations: pins and routes are
// stored in latitude and longitude, so they stay valid with any other pack.

export const ROAD_CLASSES = ['path', 'service', 'minor', 'tertiary', 'secondary', 'major'] as const;
export type RoadClass = (typeof ROAD_CLASSES)[number];

export type PackSource = {
  v: 1;
  id: string;
  name: string;
  built: string;
  attribution: string;
  license: string;
  bounds: { south: number; west: number; north: number; east: number };
  unit: number;
  k: { x: number; y: number };
  size: { w: number; h: number };
  names: string[];
  kinds: string[];
  water: string[];
  land: string[];
  green: string[];
  buildings: string[];
  rail: string[];
  // [name index or -1, flags (1 tunnel, 2 bridge, 4 not walkable), geometry]
  roads: Record<RoadClass, [number, number, string][]>;
  // [name index, kind index, x, y] in pack units
  pois: [number, number, number, number][];
};

export type Box = { x0: number; y0: number; x1: number; y1: number };
export type Shape = { pts: Float64Array; box: Box };
export type Road = Shape & { cls: RoadClass; name: string | null; flags: number };
export type Poi = { id: string; name: string; kind: string; x: number; y: number };
export type Point = { x: number; y: number };
export type LatLon = { lat: number; lon: number };

export const ROAD_TUNNEL = 1;
export const ROAD_BRIDGE = 2;
export const ROAD_NO_FOOT = 4;

export type Pack = {
  id: string;
  name: string;
  built: string;
  attribution: string;
  license: string;
  bounds: PackSource['bounds'];
  width: number;
  height: number;
  water: Shape[];
  land: Shape[];
  green: Shape[];
  buildings: Shape[];
  rail: Shape[];
  roads: Road[];
  pois: Poi[];
  project(p: LatLon): Point;
  unproject(p: Point): LatLon;
  contains(p: LatLon): boolean;
};

// Decodes one geometry string into metres.
export function decodeShape(s: string, unit: number): Shape {
  const nums: number[] = [];
  let i = 0;
  while (i < s.length) {
    let shift = 0,
      result = 0,
      b: number;
    do {
      b = s.charCodeAt(i++) - 63;
      result |= (b & 0x1f) << shift;
      shift += 5;
    } while (b >= 0x20 && i < s.length);
    nums.push(result & 1 ? ~(result >> 1) : result >> 1);
  }
  const pts = new Float64Array(nums.length - (nums.length % 2));
  let x = 0,
    y = 0,
    x0 = Infinity,
    y0 = Infinity,
    x1 = -Infinity,
    y1 = -Infinity;
  for (let j = 0; j + 1 < nums.length; j += 2) {
    x += nums[j];
    y += nums[j + 1];
    const mx = x * unit,
      my = y * unit;
    pts[j] = mx;
    pts[j + 1] = my;
    if (mx < x0) x0 = mx;
    if (mx > x1) x1 = mx;
    if (my < y0) y0 = my;
    if (my > y1) y1 = my;
  }
  return { pts, box: { x0, y0, x1, y1 } };
}

export function loadPack(src: PackSource): Pack {
  if (src.v !== 1) throw Error('Unsupported region pack version');
  const { unit, k, bounds } = src;
  const shapes = (list: string[]) => list.map((s) => decodeShape(s, unit));
  const roads: Road[] = [];
  for (const cls of ROAD_CLASSES)
    for (const [n, flags, geom] of src.roads[cls] ?? [])
      roads.push({ ...decodeShape(geom, unit), cls, flags, name: n >= 0 ? (src.names[n] ?? null) : null });
  const pois = src.pois.map(([n, kind, x, y], i) => ({
    id: `${src.id}:${i}`,
    name: src.names[n] ?? '',
    kind: src.kinds[kind] ?? 'place',
    x: x * unit,
    y: y * unit,
  }));
  // Metres per degree; the pack stores units per degree.
  const mx = k.x * unit,
    my = k.y * unit;
  return {
    id: src.id,
    name: src.name,
    built: src.built,
    attribution: src.attribution,
    license: src.license,
    bounds,
    width: src.size.w * unit,
    height: src.size.h * unit,
    water: shapes(src.water),
    land: shapes(src.land),
    green: shapes(src.green),
    buildings: shapes(src.buildings),
    rail: shapes(src.rail),
    roads,
    pois,
    project: ({ lat, lon }) => ({ x: (lon - bounds.west) * mx, y: (bounds.north - lat) * my }),
    unproject: ({ x, y }) => ({ lat: bounds.north - y / my, lon: bounds.west + x / mx }),
    contains: ({ lat, lon }) =>
      lat >= bounds.south && lat <= bounds.north && lon >= bounds.west && lon <= bounds.east,
  };
}

export const intersects = (a: Box, b: Box) => a.x0 <= b.x1 && a.x1 >= b.x0 && a.y0 <= b.y1 && a.y1 >= b.y0;

// SVG path data for shapes in a world box, transformed to screen pixels by
// `tx`/`ty`/`s` (screen = world * s + t). Rounded to 0.1 px to keep strings small.
export function pathData(
  shapes: readonly Shape[],
  view: Box,
  s: number,
  tx: number,
  ty: number,
  closed: boolean,
  minSize = 0,
) {
  let d = '';
  const r = (v: number) => Math.round(v * 10) / 10;
  for (const sh of shapes) {
    const { box, pts } = sh;
    if (!intersects(box, view)) continue;
    if (minSize && (box.x1 - box.x0) * s < minSize && (box.y1 - box.y0) * s < minSize) continue;
    d += 'M' + r(pts[0] * s + tx) + ' ' + r(pts[1] * s + ty);
    for (let i = 2; i < pts.length; i += 2) d += 'L' + r(pts[i] * s + tx) + ' ' + r(pts[i + 1] * s + ty);
    if (closed) d += 'Z';
  }
  return d;
}

// Squared distance from p to segment ab, and the closest point.
export function closestOnSegment(px: number, py: number, ax: number, ay: number, bx: number, by: number) {
  const dx = bx - ax,
    dy = by - ay;
  const len = dx * dx + dy * dy;
  const t = len ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len)) : 0;
  const x = ax + t * dx,
    y = ay + t * dy;
  return { x, y, t, d2: (px - x) ** 2 + (py - y) ** 2 };
}

// The nearest named street within `max` metres, for describing a dropped pin.
export function nearestStreet(pack: Pack, p: Point, max = 60) {
  let best: { name: string; d: number } | null = null;
  const box = { x0: p.x - max, y0: p.y - max, x1: p.x + max, y1: p.y + max };
  for (const road of pack.roads) {
    if (!road.name || road.cls === 'path' || !intersects(road.box, box)) continue;
    const a = road.pts;
    for (let i = 2; i < a.length; i += 2) {
      const c = closestOnSegment(p.x, p.y, a[i - 2], a[i - 1], a[i], a[i + 1]);
      const d = Math.sqrt(c.d2);
      if (d <= max && (!best || d < best.d)) best = { name: road.name, d };
    }
  }
  return best?.name ?? null;
}
