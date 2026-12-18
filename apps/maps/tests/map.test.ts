// Pure tests of the region pack, projection, routing, labels, search and live
// location logic. No SDK involved.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { decodeShape, loadPack, nearestStreet, pathData, type PackSource } from '../shared/pack';
import { defaultPack } from '../shared/region';
import { decodeLine, distance, encodeLine, formatPos, parsePos } from '../shared/geo';
import { clamp, fit, toScreen, toWorld, zoomAt } from '../shared/camera';
import { walkRoute, walkGraph, snap } from '../shared/route';
import { placeLabels, poiAt } from '../shared/style';
import { search } from '../shared/search';
import { FADE_MS, LiveBoard, STALE_MS, locationPacket, parseLive, stopPacket } from '../shared/live';

const pack = defaultPack();
const size = { width: 1200, height: 800 };
// Landmarks inside the pack (approximate).
const ferryBuilding = { lat: 37.7955, lon: -122.3937 };
const unionSquare = { lat: 37.788, lon: -122.4075 };
const coitTower = { lat: 37.8024, lon: -122.4058 };

test('the bundled pack decodes with every layer and an attribution', () => {
  assert.equal(pack.id, 'sf-northeast');
  assert.match(pack.attribution, /OpenStreetMap/);
  assert.match(pack.license, /ODbL/);
  assert.ok(pack.width > 3000 && pack.width < 4000, `width ${pack.width}`);
  assert.ok(pack.height > 3500 && pack.height < 4500, `height ${pack.height}`);
  for (const layer of ['water', 'green', 'buildings'] as const) assert.ok(pack[layer].length > 0, layer);
  assert.ok(pack.roads.length > 2000);
  assert.ok(pack.roads.some((r) => r.name === 'Market Street'));
  assert.ok(pack.pois.length > 1000);
  for (const shape of [...pack.water, ...pack.roads.slice(0, 200)]) {
    assert.ok(shape.pts.length >= 4 && shape.pts.length % 2 === 0);
    assert.ok(Number.isFinite(shape.box.x0) && shape.box.x1 >= shape.box.x0);
  }
});

test('the pack module contains no network address the app could fetch', () => {
  const src = readFileSync(fileURLToPath(new URL('../shared/packs/sf-northeast.ts', import.meta.url)), 'utf8');
  assert.doesNotMatch(src, /https?:\/\//);
  for (const file of ['pack.ts', 'region.ts', 'route.ts', 'style.ts', 'useMaps.ts', 'search.ts'])
    assert.doesNotMatch(
      readFileSync(fileURLToPath(new URL('../shared/' + file, import.meta.url)), 'utf8'),
      /\bfetch\(|XMLHttpRequest|https?:\/\/[a-z]/,
      file,
    );
});

test('geometry strings decode deltas, including negative ones', () => {
  // Points (0,0) (3,-2) (1,1) in units of 0.5 m: Google polyline of zigzag deltas.
  const enc = (v: number) => {
    let n = v < 0 ? ~(v << 1) : v << 1,
      out = '';
    while (n >= 0x20) {
      out += String.fromCharCode((0x20 | (n & 0x1f)) + 63);
      n >>= 5;
    }
    return out + String.fromCharCode(n + 63);
  };
  const s = [0, 0, 3, -2, -2, 3].map(enc).join('');
  const shape = decodeShape(s, 0.5);
  assert.deepEqual([...shape.pts], [0, 0, 1.5, -1, 0.5, 0.5]);
  assert.deepEqual(shape.box, { x0: 0, y0: -1, x1: 1.5, y1: 0.5 });
});

test('projection round-trips and matches ground distance', () => {
  for (const p of [ferryBuilding, unionSquare, coitTower]) {
    assert.ok(pack.contains(p));
    const back = pack.unproject(pack.project(p));
    assert.ok(Math.abs(back.lat - p.lat) < 1e-9 && Math.abs(back.lon - p.lon) < 1e-9);
  }
  const a = pack.project(ferryBuilding),
    b = pack.project(unionSquare);
  const planar = Math.hypot(a.x - b.x, a.y - b.y);
  const ground = distance(ferryBuilding, unionSquare);
  assert.ok(Math.abs(planar - ground) / ground < 0.005, `${planar} vs ${ground}`);
  assert.ok(!pack.contains({ lat: 37.7, lon: -122.4 }));
});

test('positions and route lines encode losslessly at 1e-6 degrees', () => {
  assert.deepEqual(parsePos(formatPos(ferryBuilding)), ferryBuilding);
  assert.equal(parsePos('91,0'), null);
  assert.equal(parsePos('abc'), null);
  assert.equal(parsePos(42), null);
  const line = [ferryBuilding, unionSquare, { lat: -33.856784, lon: 151.215297 }, { lat: 0, lon: 0 }];
  assert.deepEqual(decodeLine(encodeLine(line)), line);
  assert.equal(decodeLine('\u0001'), null);
});

test('the camera zooms around the cursor and stays inside the region', () => {
  const cam = fit(pack, size);
  const at = { x: 300, y: 200 };
  const world = toWorld(cam, size, at);
  const zoomed = zoomAt(cam, size, at, 3);
  const again = toScreen(zoomed, size, world);
  assert.ok(Math.abs(again.x - at.x) < 1e-6 && Math.abs(again.y - at.y) < 1e-6);
  const far = clamp({ x: -5000, y: 1e6, scale: 1000 }, pack, size);
  assert.deepEqual([far.x, far.y], [0, pack.height]);
  assert.ok(far.scale <= 6);
});

test('a walking route follows the streets and is a little longer than the straight line', () => {
  const from = pack.project(ferryBuilding),
    to = pack.project(unionSquare);
  const t0 = Date.now();
  const route = walkRoute(pack, from, to);
  const ms = Date.now() - t0;
  assert.ok(typeof route === 'object', `route failed: ${route}`);
  const straight = Math.hypot(from.x - to.x, from.y - to.y);
  assert.ok(route.meters >= straight, 'never shorter than the straight line');
  assert.ok(route.meters < straight * 1.6, `${route.meters} m vs straight ${straight} m`);
  assert.ok(route.points.length > 3);
  assert.ok(route.offNetwork < 150);
  assert.ok(ms < 2000, `took ${ms} ms`);
  // Every interior point lies on the network.
  const g = walkGraph(pack);
  for (const p of route.points.slice(1, -1)) assert.ok(snap(g, p, 0.5), `off network at ${p.x},${p.y}`);
});

test('routes report a start far from any street', () => {
  assert.equal(walkRoute(pack, { x: pack.width + 2000, y: 0 }, pack.project(unionSquare)), 'start_off_map');
});

test('a dropped pin is described by its nearest street', () => {
  const name = nearestStreet(pack, pack.project({ lat: 37.79115, lon: -122.40185 }), 80);
  assert.ok(name && /Street|Avenue|Way|Place|Alley|Lane|Plaza/.test(name), String(name));
});

test('path data clips to the view and labels do not overlap', () => {
  const cam = { x: pack.project(unionSquare).x, y: pack.project(unionSquare).y, scale: 2 };
  const all = pathData(pack.buildings, { x0: -1e9, y0: -1e9, x1: 1e9, y1: 1e9 }, 1, 0, 0, true);
  const view = pathData(pack.buildings, { x0: cam.x - 100, y0: cam.y - 100, x1: cam.x + 100, y1: cam.y + 100 }, 1, 0, 0, true);
  assert.ok(view.length > 0 && view.length < all.length / 10);
  const labels = placeLabels(pack, cam, size);
  assert.ok(labels.some((l) => l.kind === 'street'));
  assert.ok(labels.some((l) => l.kind === 'poi'));
  for (const l of labels) assert.ok(l.angle >= -90 && l.angle <= 90);
  const pois = labels.filter((l) => l.kind === 'poi');
  for (const a of pois)
    for (const b of pois)
      if (a !== b) assert.ok(Math.abs(a.y - b.y) >= 14 || Math.abs(a.x - b.x) > 10, `${a.text} overlaps ${b.text}`);
  const poi = labels.find((l) => l.kind === 'poi')!;
  assert.equal(poiAt(labels, { x: poi.x + 1, y: poi.y }), poi.id);
  assert.equal(poiAt(labels, { x: -100, y: -100 }), null);
});

test('search finds streets, pack places and saved places without accents', () => {
  const hits = search(pack, [], 'market');
  assert.ok(hits.some((h) => h.type === 'street' && h.name === 'Market Street'));
  assert.ok(search(pack, [], 'ferry building').some((h) => h.type === 'poi'));
  const place = {
    id: 'x',
    doc: 'maps.place.x',
    version: 1,
    pos: coitTower,
    title: 'Café Rendezvous',
    note: '',
    color: 'teal' as const,
    starred: false,
    created: 1,
    edited: 1,
    by: '',
    poi: null,
  };
  const mine = search(pack, [place], 'cafe rendez');
  assert.equal(mine[0].type, 'place');
  assert.deepEqual(search(pack, [], '   '), []);
});

test('live location accepts linked senders in order and expires stale positions', () => {
  let now = 1000;
  const board = new LiveBoard(() => now);
  const pkt = (seq: number) => parseLive(locationPacket('s1', seq, ferryBuilding, 12.4, 'gps') as never)!;
  assert.ok(pkt(1));
  assert.equal(board.receive('stranger', pkt(1), false), false, 'unlinked senders are ignored');
  assert.equal(board.receive('phone', pkt(2), true), true);
  assert.equal(board.receive('phone', pkt(1), true), false, 'older packet ignored');
  assert.equal(board.list()[0].acc, 12);
  now += FADE_MS + 1;
  assert.ok(board.fading(board.list()[0]));
  assert.equal(board.expire(), false);
  now += STALE_MS;
  assert.equal(board.expire(), true);
  assert.deepEqual(board.list(), []);
  board.receive('phone', pkt(3), true);
  assert.equal(board.receive('phone', parseLive(stopPacket('other') as never)!, true), false, 'another session cannot stop it');
  assert.equal(board.receive('phone', parseLive(stopPacket('s1') as never)!, true), true);
  assert.deepEqual(board.list(), []);
});

test('malformed live packets are rejected', () => {
  const ok = locationPacket('s1', 1, ferryBuilding, null, 'manual') as unknown as Record<string, unknown>;
  assert.ok(parseLive(ok));
  for (const bad of [
    { ...ok, lat: 200 },
    { ...ok, lon: 'x' },
    { ...ok, seq: -1 },
    { ...ok, session: 'BAD SESSION' },
    { ...ok, source: 'satellite' },
    { ...ok, acc: -5 },
    { ...ok, v: 2 },
    { ...ok, type: 'other' },
  ])
    assert.equal(parseLive(bad), null, JSON.stringify(bad));
});

test('loadPack refuses an unknown pack version', () => {
  assert.throws(() => loadPack({ v: 2 } as unknown as PackSource));
});
