#!/usr/bin/env node
// Builds a Maps region pack from OpenStreetMap data. Run this once with
// internet access; the app itself never downloads anything. The output is a
// TypeScript module of compact strings that the web, Mac and iPhone bundles
// include, so the map renders with no tile or network requests.
//
//   node apps/maps/tools/build-pack.mjs                 # default region below
//   node apps/maps/tools/build-pack.mjs --id sf-northeast --name "San Francisco · Northeast" \
//     --bbox 37.776,-122.426,37.8115,-122.386          # south,west,north,east
//
// Options: --endpoint <overpass interpreter URL>, --cache <dir> (raw responses
// are kept so a rebuild needs no network), --no-buildings.
//
// Data © OpenStreetMap contributors, available under the Open Database
// License (ODbL 1.0). The app shows this attribution on the map.
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, a, i, all) => {
    if (a.startsWith('--')) acc.push([a.slice(2), all[i + 1]?.startsWith('--') ? true : (all[i + 1] ?? true)]);
    return acc;
  }, []),
);
const id = String(args.id ?? 'sf-northeast');
const name = String(args.name ?? 'San Francisco · Northeast');
const [south, west, north, east] = String(args.bbox ?? '37.776,-122.426,37.8115,-122.386')
  .split(',')
  .map(Number);
const endpoint = String(args.endpoint ?? 'https://maps.mail.ru/osm/tools/overpass/api/interpreter');
const cache = String(args.cache ?? join(tmpdir(), 'suite-maps-cache'));
const withBuildings = !args['no-buildings'];
if (![south, west, north, east].every(Number.isFinite) || south >= north || west >= east)
  throw Error('--bbox must be south,west,north,east');
if (!/^[a-z0-9-]{1,40}$/.test(id)) throw Error('--id must be lowercase letters, digits and hyphens');

// ---- Fetch ----------------------------------------------------------------------

async function overpass(label, body) {
  mkdirSync(cache, { recursive: true });
  const query = `[out:json][timeout:180][bbox:${south},${west},${north},${east}];\n${body}`;
  const file = join(cache, `${id}-${label}-${createHash('sha1').update(query).digest('hex').slice(0, 10)}.json`);
  if (existsSync(file)) return JSON.parse(readFileSync(file, 'utf8'));
  process.stderr.write(`fetching ${label}… `);
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', 'user-agent': 'offline-suite-maps-pack-builder' },
    body: 'data=' + encodeURIComponent(query),
  });
  const text = await res.text();
  if (!res.ok || !text.startsWith('{')) throw Error(`Overpass ${res.status}: ${text.slice(0, 300)}`);
  writeFileSync(file, text);
  process.stderr.write(`${(text.length / 1e6).toFixed(1)} MB\n`);
  return JSON.parse(text);
}

const base = await overpass(
  'base',
  `(
  way[highway];
  way[natural=coastline];
  way[natural~"^(water|wood|scrub|grassland|beach|sand)$"];
  relation[natural=water];
  way[waterway=riverbank];
  way[leisure~"^(park|garden|pitch|playground|golf_course|recreation_ground|nature_reserve)$"];
  relation[leisure=park];
  way[landuse~"^(grass|recreation_ground|cemetery|forest|meadow|village_green)$"];
  way[man_made~"^(pier|breakwater)$"];
  way[railway~"^(rail|light_rail|tram|subway)$"];
);
out geom tags;`,
);
const buildings = withBuildings ? await overpass('buildings', 'way[building];\nout geom;') : { elements: [] };
const poiData = await overpass(
  'pois',
  `(
  node[name][~"^(amenity|tourism|leisure|historic|railway|public_transport|shop)$"~"."];
  way[name][~"^(amenity|tourism|leisure|historic)$"~"."];
);
out center tags;`,
);

// ---- Projection -----------------------------------------------------------------
// Local equirectangular projection in half-metre units, y pointing south. Over
// a few kilometres the error against Web Mercator is negligible.

const UNIT = 0.5;
const mid = ((south + north) / 2) * (Math.PI / 180);
const kx = (111320 * Math.cos(mid)) / UNIT;
const ky = 110574 / UNIT;
const px = (lon) => Math.round((lon - west) * kx);
const py = (lat) => Math.round((north - lat) * ky);
const W = px(east), H = py(south);

// Google's polyline scheme over integer deltas, two numbers per point.
function encode(points) {
  let out = '', lx = 0, ly = 0;
  const num = (v) => {
    let n = v < 0 ? ~(v << 1) : v << 1;
    while (n >= 0x20) {
      out += String.fromCharCode((0x20 | (n & 0x1f)) + 63);
      n >>= 5;
    }
    out += String.fromCharCode(n + 63);
  };
  for (const [x, y] of points) {
    num(x - lx);
    num(y - ly);
    lx = x;
    ly = y;
  }
  return out;
}

const pts = (geom) => geom.map((g) => [px(g.lon), py(g.lat)]);
// Drops consecutive duplicates that rounding produced.
function dedupe(points) {
  const out = [];
  for (const p of points) {
    const last = out[out.length - 1];
    if (!last || last[0] !== p[0] || last[1] !== p[1]) out.push(p);
  }
  return out;
}

// Douglas–Peucker that never drops `keep` points (road junctions).
function simplify(points, tolerance, keep) {
  if (points.length < 3) return points;
  const mark = new Uint8Array(points.length);
  mark[0] = mark[points.length - 1] = 1;
  if (keep) points.forEach((p, i) => keep(p) && (mark[i] = 1));
  // A closed ring's ends coincide, so also anchor its farthest point.
  if (key(points[0]) === key(points[points.length - 1])) {
    let far = 0, best = -1;
    points.forEach(([x, y], i) => {
      const d = Math.hypot(x - points[0][0], y - points[0][1]);
      if (d > best) (best = d), (far = i);
    });
    mark[far] = 1;
  }
  const anchors = [];
  mark.forEach((m, i) => m && anchors.push(i));
  const stack = [];
  for (let i = 1; i < anchors.length; i++) stack.push([anchors[i - 1], anchors[i]]);
  while (stack.length) {
    const [a, b] = stack.pop();
    let worst = -1, dist = tolerance;
    const [ax, ay] = points[a], [bx, by] = points[b];
    const dx = bx - ax, dy = by - ay, len = Math.hypot(dx, dy) || 1;
    for (let i = a + 1; i < b; i++) {
      const [x, y] = points[i];
      const d = Math.abs(dy * (x - ax) - dx * (y - ay)) / len;
      if (d > dist) (dist = d), (worst = i);
    }
    if (worst > 0) {
      mark[worst] = 1;
      stack.push([a, worst], [worst, b]);
    }
  }
  return points.filter((_, i) => mark[i]);
}

// ---- Rings and coastline ----------------------------------------------------------

const key = (p) => p[0] + ',' + p[1];
// Joins open ways that share end points into longer chains (and rings).
function chains(ways) {
  const open = ways.map((w) => [...w]);
  const out = [];
  while (open.length) {
    let cur = open.pop();
    let grown = true;
    while (grown && key(cur[0]) !== key(cur[cur.length - 1])) {
      grown = false;
      for (let i = 0; i < open.length; i++) {
        const w = open[i];
        const head = key(cur[0]), tail = key(cur[cur.length - 1]);
        if (key(w[0]) === tail) cur = cur.concat(w.slice(1));
        else if (key(w[w.length - 1]) === head) cur = w.concat(cur.slice(1));
        else if (key(w[w.length - 1]) === tail) cur = cur.concat([...w].reverse().slice(1));
        else if (key(w[0]) === head) cur = [...w].reverse().concat(cur.slice(1));
        else continue;
        open.splice(i, 1);
        grown = true;
        break;
      }
    }
    out.push(cur);
  }
  return out;
}

// Liang–Barsky clip of a polyline to the rectangle; returns the inside pieces.
function clipLine(line, x0, y0, x1, y1) {
  const pieces = [];
  let cur = null;
  for (let i = 1; i < line.length; i++) {
    let [ax, ay] = line[i - 1], [bx, by] = line[i];
    let t0 = 0, t1 = 1;
    const dx = bx - ax, dy = by - ay;
    let ok = true;
    for (const [p, q] of [[-dx, ax - x0], [dx, x1 - ax], [-dy, ay - y0], [dy, y1 - ay]]) {
      if (p === 0) {
        if (q < 0) ok = false;
      } else {
        const r = q / p;
        if (p < 0) { if (r > t1) ok = false; else if (r > t0) t0 = r; }
        else { if (r < t0) ok = false; else if (r < t1) t1 = r; }
      }
    }
    if (!ok) { cur = null; continue; }
    const s = [ax + t0 * dx, ay + t0 * dy], e = [ax + t1 * dx, ay + t1 * dy];
    if (!cur || t0 > 0) {
      cur = [s];
      pieces.push(cur);
    }
    cur.push(e);
    if (t1 < 1) cur = null;
  }
  return pieces.filter((p) => p.length > 1);
}

// Water polygons from coastline: land is on the left of the way's direction,
// so water is on the right. Each clipped piece runs boundary to boundary;
// walking the frame clockwise (y down: x0,y0 → x1,y0 → x1,y1 → x0,y1) from a
// piece's exit to the next entry closes rings with water inside.
function coastWater(coast) {
  const M = 40; // frame slightly outside the visible region
  const x0 = -M, y0 = -M, x1 = W + M, y1 = H + M;
  const perim = 2 * (x1 - x0 + y1 - y0);
  const along = ([x, y]) => {
    const e = 0.01;
    if (Math.abs(y - y0) < e) return x - x0;
    if (Math.abs(x - x1) < e) return x1 - x0 + (y - y0);
    if (Math.abs(y - y1) < e) return x1 - x0 + (y1 - y0) + (x1 - x);
    return 2 * (x1 - x0) + (y1 - y0) + (y1 - y);
  };
  const a = x1 - x0, b = y1 - y0;
  const corners = [[0, [x0, y0]], [a, [x1, y0]], [a + b, [x1, y1]], [2 * a + b, [x0, y1]]];
  const pieces = [], islands = [];
  for (const c of chains(coast)) {
    const closed = key(c[0]) === key(c[c.length - 1]);
    const inside = c.every(([x, y]) => x > x0 && x < x1 && y > y0 && y < y1);
    if (closed && inside) islands.push(c);
    else pieces.push(...clipLine(c, x0, y0, x1, y1));
  }
  if (!pieces.length) return { water: [], islands };
  const items = pieces.map((p) => ({ p, in: along(p[0]), out: along(p[p.length - 1]), used: false }));
  const rings = [];
  for (const start of items) {
    if (start.used) continue;
    const ring = [];
    let cur = start;
    for (let guard = 0; guard < items.length + 1; guard++) {
      cur.used = true;
      ring.push(...cur.p);
      // Next entry clockwise from this exit.
      const dist = (s) => (s - cur.out + perim) % perim;
      const next = items.filter((i) => !i.used || i === start).sort((a, b) => dist(a.in) - dist(b.in))[0];
      const target = dist(next.in);
      corners
        .map(([c, pt]) => [(c - cur.out + perim) % perim, pt])
        .filter(([d]) => d > 0 && d < target)
        .sort((x, y) => x[0] - y[0])
        .forEach(([, pt]) => ring.push(pt));
      if (next === start) break;
      cur = next;
    }
    rings.push(ring);
  }
  return { water: rings, islands };
}

// ---- Classify -----------------------------------------------------------------

const ROADS = {
  major: /^(motorway|trunk|primary)(_link)?$/,
  secondary: /^secondary(_link)?$/,
  tertiary: /^tertiary(_link)?$/,
  minor: /^(residential|unclassified|living_street|road)$/,
  service: /^service$/,
  path: /^(footway|pedestrian|path|steps|cycleway|track|corridor|bridleway)$/,
};
const names = [];
const nameIndex = new Map();
const nameOf = (tags) => {
  const n = tags?.name?.trim();
  if (!n) return -1;
  if (!nameIndex.has(n)) {
    nameIndex.set(n, names.length);
    names.push(n);
  }
  return nameIndex.get(n);
};

const roadWays = Object.fromEntries(Object.keys(ROADS).map((k) => [k, []]));
const water = [], green = [], land = [], rail = [], coast = [];
const isArea = (tags) => tags.area === 'yes' || tags.highway === 'pedestrian' && tags.area === 'yes';

for (const el of base.elements) {
  const t = el.tags ?? {};
  if (el.type === 'relation') {
    const outer = (el.members ?? []).filter((m) => m.type === 'way' && m.role !== 'inner' && m.geometry).map((m) => dedupe(pts(m.geometry)));
    const rings = chains(outer).filter((r) => r.length > 3);
    if (t.natural === 'water') water.push(...rings);
    else green.push(...rings);
    continue;
  }
  if (!el.geometry) continue;
  const line = dedupe(pts(el.geometry));
  if (line.length < 2) continue;
  if (t.natural === 'coastline') coast.push(line);
  else if (t.highway) {
    if (isArea(t) || /^(proposed|construction|platform|bus_stop|elevator)$/.test(t.highway)) continue;
    if (t.highway === 'service' && /^(parking_aisle|driveway|drive-through)$/.test(t.service ?? '')) continue;
    if (t.access === 'private' && t.highway === 'service') continue;
    // Sidewalks and crossings duplicate the street they follow.
    if (/^(sidewalk|crossing|traffic_island|access_aisle)$/.test(t.footway ?? '')) continue;
    const cls = Object.keys(ROADS).find((k) => ROADS[k].test(t.highway));
    if (!cls) continue;
    let flags = 0;
    if (t.tunnel && t.tunnel !== 'no') flags |= 1;
    if (t.bridge && t.bridge !== 'no') flags |= 2;
    // Motorways and their ramps are not walkable.
    if (/^motorway/.test(t.highway) || t.foot === 'no' || t.access === 'no' && !t.foot) flags |= 4;
    roadWays[cls].push({ name: nameOf(t), flags, line, nodes: el.nodes });
  } else if (t.railway) {
    if (!(t.tunnel && t.tunnel !== 'no')) rail.push(line);
  } else if (t.man_made) land.push(line);
  else if (t.natural === 'water' || t.waterway === 'riverbank') water.push(line);
  else green.push(line);
}

// Junctions: points used by more than one road way, or more than once by one.
const useCount = new Map();
for (const ws of Object.values(roadWays))
  for (const w of ws) for (const p of w.line) useCount.set(key(p), (useCount.get(key(p)) ?? 0) + 1);
for (const ws of Object.values(roadWays))
  for (const w of ws) {
    const s = new Set();
    for (const p of w.line) {
      const k = key(p);
      if (s.has(k)) useCount.set(k, (useCount.get(k) ?? 0) + 2);
      s.add(k);
    }
  }
const junction = (p) => (useCount.get(key(p)) ?? 0) > 1;

const { water: sea, islands } = coastWater(coast);

const TOL = 1.2; // half-metre units
const area = (ring) => {
  let a = 0;
  for (let i = 1; i < ring.length; i++) a += ring[i - 1][0] * ring[i][1] - ring[i][0] * ring[i - 1][1];
  return Math.abs(a) / 2;
};
const polys = (rings, minArea = 0) =>
  rings
    .map((r) => simplify(dedupe(r.map(([x, y]) => [Math.round(x), Math.round(y)])), TOL))
    .filter((r) => r.length > 2 && area(r) >= minArea)
    .map(encode);

const bld = [];
for (const el of buildings.elements) {
  if (!el.geometry) continue;
  const ring = simplify(dedupe(pts(el.geometry)), 1.5);
  if (ring.length > 3 && area(ring) >= 40) bld.push(encode(ring.slice(0, -1)));
}

// Ways of one street are split at every junction in OSM. Joining pieces with
// the same class, name and flags gives longer lines for labels and a smaller
// pack; junction points stay, so routing still connects.
const roads = {};
for (const [cls, ws] of Object.entries(roadWays)) {
  const groups = new Map();
  for (const w of ws) {
    const k = w.name + '|' + w.flags;
    groups.set(k, [...(groups.get(k) ?? []), w]);
  }
  roads[cls] = [];
  for (const group of groups.values())
    for (const line of chains(group.map((w) => w.line)))
      roads[cls].push([group[0].name, group[0].flags, encode(simplify(line, TOL, junction))]);
}

// ---- Points of interest ----------------------------------------------------------

const KINDS = [
  ['transit', (t) => t.railway === 'station' || t.public_transport === 'station' || t.amenity === 'ferry_terminal' || t.railway === 'tram_stop'],
  ['food', (t) => /^(restaurant|fast_food|food_court|ice_cream)$/.test(t.amenity)],
  ['cafe', (t) => /^(cafe)$/.test(t.amenity) || t.shop === 'bakery'],
  ['bar', (t) => /^(bar|pub|biergarten|nightclub)$/.test(t.amenity)],
  ['museum', (t) => /^(museum|gallery|artwork)$/.test(t.tourism) && t.tourism !== 'artwork' || t.amenity === 'arts_centre'],
  ['sight', (t) => /^(attraction|viewpoint)$/.test(t.tourism) || /^(monument|memorial|building|landmark)$/.test(t.historic)],
  ['hotel', (t) => /^(hotel|hostel|guest_house|motel)$/.test(t.tourism)],
  ['park', (t) => /^(park|garden|playground|nature_reserve)$/.test(t.leisure)],
  ['health', (t) => /^(hospital|clinic|pharmacy|doctors)$/.test(t.amenity)],
  ['civic', (t) => /^(library|townhall|courthouse|police|fire_station|post_office|community_centre|school|university|college|theatre|cinema|place_of_worship)$/.test(t.amenity)],
  ['shop', (t) => /^(supermarket|convenience|books|department_store|mall|marketplace)$/.test(t.shop) || t.amenity === 'marketplace'],
];
const kinds = KINDS.map((k) => k[0]);
const pois = [];
const seen = new Set();
for (const el of poiData.elements) {
  const t = el.tags ?? {};
  const lat = el.lat ?? el.center?.lat, lon = el.lon ?? el.center?.lon;
  if (lat == null || lat < south || lat > north || lon < west || lon > east) continue;
  const kind = KINDS.findIndex(([, f]) => f(t));
  if (kind < 0) continue;
  const n = t.name.trim();
  const x = px(lon), y = py(lat);
  const dup = `${n}|${Math.round(x / 60)}|${Math.round(y / 60)}`;
  if (seen.has(dup)) continue;
  seen.add(dup);
  pois.push([nameOf(t), kind, x, y]);
}

// ---- Write ------------------------------------------------------------------------

const built = new Date().toISOString().slice(0, 10);
const pack = {
  v: 1,
  id,
  name,
  built,
  attribution: '© OpenStreetMap contributors',
  license: 'Open Database License (ODbL 1.0)',
  bounds: { south, west, north, east },
  unit: UNIT,
  k: { x: kx, y: ky },
  size: { w: W, h: H },
  names,
  kinds,
  water: polys([...sea, ...water], 200),
  land: polys([...islands, ...land], 50),
  green: polys(green, 150),
  buildings: bld,
  rail: rail.map((l) => encode(simplify(l, TOL))),
  roads,
  pois,
};
const json = JSON.stringify(pack);
const out = join(here, '..', 'shared', 'packs', `${id}.ts`);
mkdirSync(dirname(out), { recursive: true });
writeFileSync(
  out,
  `// Generated by apps/maps/tools/build-pack.mjs on ${built}. Do not edit by hand.\n` +
    `// Map data © OpenStreetMap contributors, available under the Open Database License (ODbL 1.0).\n` +
    `import type { PackSource } from '../pack';\n` +
    `const pack: PackSource = ${json};\nexport default pack;\n`,
);
const count = (o) => Object.values(o).reduce((n, a) => n + a.length, 0);
console.log(
  `${out}\n  ${(json.length / 1024).toFixed(0)} KiB · ${W * UNIT | 0}×${H * UNIT | 0} m · roads ${count(roads)} · water ${pack.water.length} · green ${pack.green.length} · buildings ${bld.length} · pois ${pois.length} · names ${names.length}`,
);
