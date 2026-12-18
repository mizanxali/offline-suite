import { ROAD_NO_FOOT, closestOnSegment, type Pack, type Point } from './pack';

// A small local routing engine: walking routes over the pack's street and
// path network with A*. Ways meet where they share a node, which the pack
// builder keeps exact. Motorways and ways tagged as closed to pedestrians are
// left out. Turn restrictions and one-way streets do not apply on foot.
//
// The pack leaves out sidewalks and crossings, which are what join many
// plazas and park paths to the streets. Those islands are joined to the main
// network with short straight links (up to LINK_M) where they come close.

type Seg = { a: number; b: number };
export type Graph = {
  xs: Float64Array;
  ys: Float64Array;
  adj: number[][]; // neighbour node indices
  segs: Seg[];
  cell: number;
  grid: Map<number, number[]>; // cell → segment indices
  comp: Int32Array; // connected component of each node; 0 is the largest
};

const CELL = 80;
const LINK_M = 35;

function components(adj: number[][]) {
  const comp = new Int32Array(adj.length).fill(-1);
  const sizes: number[] = [];
  for (let i = 0; i < adj.length; i++) {
    if (comp[i] >= 0) continue;
    const c = sizes.length;
    let n = 0;
    const stack = [i];
    comp[i] = c;
    while (stack.length) {
      const v = stack.pop()!;
      n++;
      for (const u of adj[v])
        if (comp[u] < 0) {
          comp[u] = c;
          stack.push(u);
        }
    }
    sizes.push(n);
  }
  // Renumber so the largest component is 0.
  const big = sizes.indexOf(Math.max(...sizes));
  for (let i = 0; i < comp.length; i++) comp[i] = comp[i] === big ? 0 : comp[i] === 0 ? big : comp[i];
  return comp;
}
const cellKey = (cx: number, cy: number) => cx * 65536 + cy;

const graphs = new WeakMap<Pack, Graph>();
export function walkGraph(pack: Pack): Graph {
  const cached = graphs.get(pack);
  if (cached) return cached;
  const index = new Map<number, number>();
  const xs: number[] = [],
    ys: number[] = [];
  const adj: number[][] = [];
  const segs: Seg[] = [];
  const node = (x: number, y: number) => {
    const k = Math.round(x * 4) * 1e6 + Math.round(y * 4);
    let n = index.get(k);
    if (n === undefined) {
      n = xs.length;
      index.set(k, n);
      xs.push(x);
      ys.push(y);
      adj.push([]);
    }
    return n;
  };
  const seen = new Set<string>();
  for (const road of pack.roads) {
    if (road.flags & ROAD_NO_FOOT) continue;
    const p = road.pts;
    let prev = node(p[0], p[1]);
    for (let i = 2; i < p.length; i += 2) {
      const cur = node(p[i], p[i + 1]);
      if (cur === prev) continue;
      const id = prev < cur ? prev + ':' + cur : cur + ':' + prev;
      if (!seen.has(id)) {
        seen.add(id);
        adj[prev].push(cur);
        adj[cur].push(prev);
        segs.push({ a: prev, b: cur });
      }
      prev = cur;
    }
  }
  const index_ = (g: Graph, i: number) => {
    const s = g.segs[i];
    const cx0 = Math.floor(Math.min(g.xs[s.a], g.xs[s.b]) / CELL),
      cx1 = Math.floor(Math.max(g.xs[s.a], g.xs[s.b]) / CELL),
      cy0 = Math.floor(Math.min(g.ys[s.a], g.ys[s.b]) / CELL),
      cy1 = Math.floor(Math.max(g.ys[s.a], g.ys[s.b]) / CELL);
    for (let cx = cx0; cx <= cx1; cx++)
      for (let cy = cy0; cy <= cy1; cy++) {
        const k = cellKey(cx, cy);
        const list = g.grid.get(k);
        if (list) list.push(i);
        else g.grid.set(k, [i]);
      }
  };
  const build = () => {
    const g: Graph = {
      xs: Float64Array.from(xs),
      ys: Float64Array.from(ys),
      adj,
      segs,
      cell: CELL,
      grid: new Map(),
      comp: components(adj),
    };
    segs.forEach((_, i) => index_(g, i));
    return g;
  };
  let g = build();
  // Join islands to the main network: each island node within LINK_M of a
  // main segment gets a link to the closest point on it.
  const links: [number, Snap][] = [];
  for (let i = 0; i < g.xs.length; i++) {
    if (g.comp[i] === 0) continue;
    const near = snap(g, { x: g.xs[i], y: g.ys[i] }, LINK_M, true);
    if (near) links.push([i, near]);
  }
  // One link per island node is plenty; keep the shortest per island and
  // any others more than 60 m apart along it.
  const byIsland = new Map<number, [number, Snap][]>();
  for (const l of links) byIsland.set(g.comp[l[0]], [...(byIsland.get(g.comp[l[0]]) ?? []), l]);
  for (const list of byIsland.values()) {
    list.sort((a, b) => a[1].d - b[1].d);
    const kept: number[] = [];
    for (const [i, near] of list) {
      if (kept.some((k) => Math.hypot(g.xs[k] - g.xs[i], g.ys[k] - g.ys[i]) < 60)) continue;
      kept.push(i);
      const seg = segs[near.seg];
      const m = node(near.x, near.y);
      for (const [p, q] of [[m, seg.a], [m, seg.b], [m, i]])
        if (p !== q && !adj[p].includes(q)) {
          adj[p].push(q);
          adj[q].push(p);
          segs.push({ a: p, b: q });
        }
    }
  }
  g = build();
  graphs.set(pack, g);
  return g;
}

export type Snap = { seg: number; x: number; y: number; t: number; d: number };
// The closest point on the network within `max` metres.
export function snap(g: Graph, p: Point, max = 250, mainOnly = false): Snap | null {
  let best: Snap | null = null;
  const r = Math.ceil(max / g.cell);
  const cx = Math.floor(p.x / g.cell),
    cy = Math.floor(p.y / g.cell);
  for (let ring = 0; ring <= r; ring++) {
    for (let dx = -ring; dx <= ring; dx++)
      for (let dy = -ring; dy <= ring; dy++) {
        if (Math.max(Math.abs(dx), Math.abs(dy)) !== ring) continue;
        for (const i of g.grid.get(cellKey(cx + dx, cy + dy)) ?? []) {
          const s = g.segs[i];
          if (mainOnly && g.comp[s.a] !== 0) continue;
          const c = closestOnSegment(p.x, p.y, g.xs[s.a], g.ys[s.a], g.xs[s.b], g.ys[s.b]);
          const d = Math.sqrt(c.d2);
          if (d <= max && (!best || d < best.d)) best = { seg: i, x: c.x, y: c.y, t: c.t, d };
        }
      }
    // Anything in a farther ring is at least `ring * cell` away.
    const found = best as Snap | null;
    if (found && found.d <= ring * g.cell) break;
  }
  return best;
}

// Binary min-heap of node indices keyed by f-score.
class Heap {
  private items: number[] = [];
  private keys: number[] = [];
  get size() {
    return this.items.length;
  }
  push(item: number, key: number) {
    const a = this.items,
      k = this.keys;
    a.push(item);
    k.push(key);
    let i = a.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (k[p] <= k[i]) break;
      [a[p], a[i]] = [a[i], a[p]];
      [k[p], k[i]] = [k[i], k[p]];
      i = p;
    }
  }
  pop() {
    const a = this.items,
      k = this.keys;
    const top = a[0];
    const last = a.pop()!,
      lk = k.pop()!;
    if (a.length) {
      a[0] = last;
      k[0] = lk;
      let i = 0;
      for (;;) {
        const l = i * 2 + 1,
          r = l + 1;
        let m = i;
        if (l < a.length && k[l] < k[m]) m = l;
        if (r < a.length && k[r] < k[m]) m = r;
        if (m === i) break;
        [a[m], a[i]] = [a[i], a[m]];
        [k[m], k[i]] = [k[i], k[m]];
        i = m;
      }
    }
    return top;
  }
}

export type Route = { points: Point[]; meters: number; offNetwork: number };
export type RouteFailure = 'start_off_map' | 'end_off_map' | 'no_path';

// Shortest walking route between two world points. The ends are joined to the
// network by straight lines (`offNetwork` metres in total).
export function walkRoute(pack: Pack, from: Point, to: Point): Route | RouteFailure {
  const g = walkGraph(pack);
  const s = snap(g, from, 250, true);
  if (!s) return 'start_off_map';
  const t = snap(g, to, 250, true);
  if (!t) return 'end_off_map';
  const n = g.xs.length;
  const S = n,
    T = n + 1;
  const X = (i: number) => (i === S ? s.x : i === T ? t.x : g.xs[i]);
  const Y = (i: number) => (i === S ? s.y : i === T ? t.y : g.ys[i]);
  const dist = (i: number, j: number) => Math.hypot(X(i) - X(j), Y(i) - Y(j));
  // Virtual start and end nodes split their segments.
  const extra = new Map<number, number[]>();
  const link = (i: number, j: number) => {
    extra.set(i, [...(extra.get(i) ?? []), j]);
    extra.set(j, [...(extra.get(j) ?? []), i]);
  };
  const ss = g.segs[s.seg],
    ts = g.segs[t.seg];
  link(S, ss.a);
  link(S, ss.b);
  link(T, ts.a);
  link(T, ts.b);
  if (s.seg === t.seg) link(S, T);
  const neighbours = (i: number) => (i < n ? g.adj[i].concat(extra.get(i) ?? []) : extra.get(i) ?? []);

  const gScore = new Map<number, number>([[S, 0]]);
  const prev = new Map<number, number>();
  const done = new Set<number>();
  const heap = new Heap();
  heap.push(S, dist(S, T));
  while (heap.size) {
    const cur = heap.pop();
    if (cur === T) break;
    if (done.has(cur)) continue;
    done.add(cur);
    const base = gScore.get(cur)!;
    for (const nb of neighbours(cur)) {
      if (done.has(nb)) continue;
      const cand = base + dist(cur, nb);
      if (cand < (gScore.get(nb) ?? Infinity)) {
        gScore.set(nb, cand);
        prev.set(nb, cur);
        heap.push(nb, cand + dist(nb, T));
      }
    }
  }
  if (!gScore.has(T)) return 'no_path';
  const path: Point[] = [];
  for (let i: number | undefined = T; i !== undefined; i = prev.get(i)) path.push({ x: X(i), y: Y(i) });
  path.reverse();
  const points = [from, ...path, to].filter(
    (p, i, all) => i === 0 || Math.hypot(p.x - all[i - 1].x, p.y - all[i - 1].y) > 0.25,
  );
  let meters = 0;
  for (let i = 1; i < points.length; i++)
    meters += Math.hypot(points[i].x - points[i - 1].x, points[i].y - points[i - 1].y);
  return { points, meters, offNetwork: s.d + t.d };
}

export const routeFailureText: Record<RouteFailure, string> = {
  start_off_map: 'The start is too far from any street on this map.',
  end_off_map: 'The destination is too far from any street on this map.',
  no_path: 'No walking path connects these places on this map.',
};
