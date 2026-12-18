// In-memory fixture tests: pure logic plus createTestWorkspace, which has no
// networking, merging or persistence. Sync behaviour is in sync.test.ts.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createTestWorkspace } from '@suite/workspace/testing';
import {
  fitView,
  panBy,
  pinch,
  shapePath,
  toScreen,
  toWorld,
  zoomAt,
  distanceTo,
  outline,
  type View,
} from '../shared/geometry';
import {
  decodePoints,
  encodePoints,
  packPoints,
  qForZoom,
  quantize,
  shouldSample,
  simplify,
  type Point,
} from '../shared/points';
import {
  PreviewSender,
  PreviewStore,
  parsePreview,
  type PreviewPacket,
} from '../shared/preview';
import {
  BATCH_BUDGET,
  MAX_STROKE_CHARS,
  NOTE_TEXT_MAX,
  NOTES_PER_DOC,
  composeStrokes,
  decodeStroke,
  deviceTag,
  encodeStroke,
  newId,
  notePrefix,
  parseStrokeBatch,
  strokePrefix,
} from '../shared/schema';
import {
  addNote,
  commitStroke,
  createBoard,
  deleteBoard,
  deleteNote,
  docBytes,
  editNoteText,
  eraseStrokes,
  listBoards,
  readNoteBatches,
  readStrokeBatches,
  renameBoard,
} from '../shared/board';
import { listDocsByPrefix } from '@suite/workspace';

const close = (a: number, b: number, eps = 1e-9) => assert.ok(Math.abs(a - b) <= eps, `${a} != ${b}`);

/** A wobbly freehand line of n raw pointer samples. */
function scribble(n: number, x0 = 0, y0 = 0, seed = 1): Point[] {
  let s = seed;
  const rand = () => ((s = (s * 16807) % 2147483647) / 2147483647) - 0.5;
  return Array.from({ length: n }, (_, i) => ({
    x: x0 + i * 1.7 + Math.sin(i / 9) * 30 + rand() * 0.6,
    y: y0 + Math.cos(i / 13) * 40 + i * 0.4 + rand() * 0.6,
  }));
}

test('screen and world coordinates round-trip at any zoom and pan', () => {
  const v: View = { x: -120.5, y: 40, zoom: 2.5 };
  const w = toWorld(v, 300, 200);
  const s = toScreen(v, w.x, w.y);
  close(s.x, 300);
  close(s.y, 200);
  // Zooming keeps the world point under the cursor in place.
  const z = zoomAt(v, 300, 200, 1.7);
  const after = toWorld(z, 300, 200);
  close(after.x, w.x, 1e-9);
  close(after.y, w.y, 1e-9);
  assert.equal(zoomAt(v, 0, 0, 1000).zoom, 8);
  assert.equal(zoomAt(v, 0, 0, 1e-6).zoom, 0.1);
  // A drag moves content with the pointer.
  const p = panBy(v, 50, -20);
  const moved = toScreen(p, w.x, w.y);
  close(moved.x, 350);
  close(moved.y, 180);
  // Pinch: the world point under the first midpoint follows the fingers.
  const before = { mid: { x: 100, y: 100 }, spread: 100 };
  const pinched = pinch(v, before, { mid: { x: 140, y: 90 }, spread: 200 });
  assert.equal(pinched.zoom, 5);
  const anchor = toWorld(v, 100, 100);
  const now = toScreen(pinched, anchor.x, anchor.y);
  close(now.x, 140);
  close(now.y, 90);
});

test('the same board fits a phone and a Mac window', () => {
  const content = { minX: 0, minY: 0, maxX: 1000, maxY: 500 };
  for (const [w, h] of [
    [390, 700],
    [1400, 900],
  ]) {
    const v = fitView(content, w, h, 20);
    const a = toScreen(v, 0, 0),
      b = toScreen(v, 1000, 500);
    assert.ok(a.x >= 19.99 && b.x <= w - 19.99 && a.y >= 0 && b.y <= h, `fits ${w}x${h}`);
  }
  assert.deepEqual(fitView(null, 400, 400), { x: 0, y: 0, zoom: 1 });
});

test('sampling, simplification and quantization shrink a stroke but keep its shape', () => {
  assert.equal(shouldSample(undefined, { x: 0, y: 0 }, 2), true);
  assert.equal(shouldSample({ x: 0, y: 0 }, { x: 1, y: 1 }, 2), false);
  assert.equal(shouldSample({ x: 0, y: 0 }, { x: 2, y: 0 }, 2), true);
  assert.equal(shouldSample({ x: 0, y: 0 }, { x: NaN, y: 0 }, 2), false);

  const raw = scribble(800);
  const simple = simplify(raw, 0.5);
  assert.ok(simple.length < raw.length / 2, `${simple.length} of ${raw.length}`);
  assert.deepEqual(simple[0], raw[0]);
  assert.deepEqual(simple[simple.length - 1], raw[raw.length - 1]);
  for (const p of raw) assert.ok(distanceTo(simple, p) <= 0.5 + 1e-9);

  // A straight line collapses to its ends; a 100k-point stroke does not overflow the stack.
  const straight = Array.from({ length: 100_000 }, (_, i) => ({ x: i, y: i * 2 }));
  assert.equal(simplify(straight, 0.1).length, 2);

  assert.deepEqual(quantize([{ x: 0.2, y: 0.4 }, { x: 0.4, y: 0.1 }, { x: 3.6, y: -2.5 }], 0), [
    [0, 0],
    [4, -2],
  ]);
  assert.deepEqual(quantize([{ x: 3, y: 5 }], 1), [[2, 3]]);
  assert.equal(qForZoom(1), 0);
  assert.equal(qForZoom(4), -2);
  assert.equal(qForZoom(0.25), 2);
  assert.equal(qForZoom(100), -3);
  assert.equal(qForZoom(0.01), 3);
});

test('point encoding round-trips, is compact and refuses malformed text', () => {
  const ints: [number, number][] = [
    [0, 0],
    [3, -2],
    [15, 15],
    [-1000, 99999],
    [1 << 29, -(1 << 29)],
  ];
  assert.deepEqual(decodePoints(encodePoints(ints)), ints);
  // Small steps cost one character per coordinate.
  const small = Array.from({ length: 50 }, (_, i) => [i * 3, i * 2] as [number, number]);
  assert.ok(encodePoints(small).length <= 2 + 49 * 2 + 4);
  assert.equal(decodePoints('A!B'), null);
  assert.equal(decodePoints('g'), null); // unfinished number
  assert.equal(decodePoints('A'), null); // odd count
  assert.deepEqual(decodePoints(''), []);
  assert.throws(() => encodePoints([[0.5, 0]]));
});

test('packPoints keeps any stroke under the record cap', () => {
  const huge = scribble(20_000, 0, 0, 7).map((p, i) => ({ x: p.x * 3, y: p.y * 3 + (i % 2) * 9 }));
  const packed = packPoints(huge, -3, MAX_STROKE_CHARS);
  assert.ok(packed.pts.length <= MAX_STROKE_CHARS, String(packed.pts.length));
  assert.ok(packed.count >= 2);
  const normal = packPoints(scribble(200), 0, MAX_STROKE_CHARS);
  assert.equal(normal.q, 0);
  assert.ok(normal.pts.length < 600, String(normal.pts.length));
});

test('stroke records round-trip and bad records are skipped', () => {
  const id = newId();
  const pts = encodePoints([
    [0, 0],
    [10, 5],
  ]);
  const text = encodeStroke({ tool: 'arrow', color: 'd33f2f', width: 2.5, q: 1, pts });
  assert.equal(text, `1|a|d33f2f|25|1|${pts}`);
  const s = decodeStroke(id, 'doc', text)!;
  assert.deepEqual(s.points, [
    { x: 0, y: 0 },
    { x: 20, y: 10 },
  ]);
  assert.equal(s.width, 2.5);
  for (const bad of [
    `2|a|d33f2f|25|1|${pts}`,
    `1|z|d33f2f|25|1|${pts}`,
    `1|a|red|25|1|${pts}`,
    `1|a|d33f2f|0|1|${pts}`,
    `1|a|d33f2f|25|9|${pts}`,
    `1|r|d33f2f|25|1|AAAAAA`, // a shape needs exactly two points
    `1|p|d33f2f|25|1|`,
    42,
  ])
    assert.equal(decodeStroke(id, 'doc', bad), null, String(bad));
  assert.equal(decodeStroke('not an id', 'doc', text), null);
  assert.throws(() => encodeStroke({ tool: 'pen', color: '#fff', width: 1, q: 0, pts }));
  assert.ok(shapePath('ellipse', s.points, 1).includes('a'));
  assert.equal(outline('rect', s.points).length, 5);
});

test('erase tombstones hide a stroke whichever batch they are in', () => {
  const a = parseStrokeBatch('canvas.strokes.b.x-1', {
    s: { 'kkk1-aaaa': `1|l|1d2b2a|20|0|AAUA`, 'kkk2-aaaa': `1|l|1d2b2a|20|0|AAUA` },
  });
  const b = parseStrokeBatch('canvas.strokes.b.y-1', { del: { 'kkk1-aaaa': 5 } });
  const { strokes, erased } = composeStrokes([a, b]);
  assert.deepEqual(strokes.map((s) => s.id), ['kkk2-aaaa']);
  assert.ok(erased.has('kkk1-aaaa'));
  assert.deepEqual(deviceTag('off1abc'), deviceTag('off1abc'));
  assert.notEqual(deviceTag('off1abc'), deviceTag('off1abd'));
});

test('preview packets reassemble after drops, duplicates and reordering', () => {
  const sent: PreviewPacket[] = [];
  let clock = 0;
  const timers: { at: number; fn: () => void }[] = [];
  const sender = new PreviewSender((p) => sent.push(JSON.parse(JSON.stringify(p))), 50, {
    now: () => clock,
    setTimer: (fn, ms) => {
      const t = { at: clock + ms, fn };
      timers.push(t);
      return t;
    },
    clearTimer: (t) => timers.splice(timers.indexOf(t as (typeof timers)[0]), 1),
  });
  const run = (ms: number) => {
    clock += ms;
    for (const t of timers.filter((x) => x.at <= clock)) {
      timers.splice(timers.indexOf(t), 1);
      t.fn();
    }
  };
  const board = newId(),
    stroke = newId();
  const raw = scribble(300).map((p) => ({ x: Math.round(p.x), y: Math.round(p.y) }));
  sender.begin({ board, stroke, tool: 'pen', color: '1d2b2a', width: 4, q: 0 }, raw[0]);
  assert.equal(sent.length, 1, 'the first point goes out at once');
  for (const p of raw.slice(1)) {
    sender.move(p);
    run(4); // a pointer event every 4 ms
  }
  sender.end();
  // Throttled to one packet per 50 ms of drawing, plus the first and the end.
  assert.ok(sent.length <= Math.ceil((299 * 4) / 50) + 3, String(sent.length));
  assert.equal(sent[sent.length - 1].phase, 'end');
  for (const p of sent) assert.ok(JSON.stringify(p).length < 1024);
  for (const p of sent) assert.ok(parsePreview(JSON.stringify(p)));

  // All packets, shuffled and duplicated: the full stroke.
  const all = new PreviewStore();
  const shuffled = [...sent, ...sent.slice(0, 3)].sort((a, b) => ((a.seq * 7919) % 13) - ((b.seq * 7919) % 13));
  for (const p of shuffled) all.receive('peer', p, 0);
  const full = all.list(board)[0];
  assert.equal(full.points.length, quantize(raw, 0).length);
  assert.equal(full.ended, true);
  assert.equal(full.total, full.received);

  // Every third packet lost, and the end packet too: a partial preview that
  // still draws in order, then expires because the stroke never completed.
  const lossy = new PreviewStore({ liveMs: 1000 });
  const kept = sent.filter((p, i) => i % 3 !== 1 && p.phase !== 'end').reverse();
  for (const p of kept) lossy.receive('peer', p, 0);
  const partial = lossy.list(board)[0];
  assert.ok(partial.points.length > 0 && partial.points.length < full.points.length);
  // The partial points are a subsequence of the full stroke: drawing order kept.
  let j = 0;
  for (const p of full.points) if (j < partial.points.length && p.x === partial.points[j].x && p.y === partial.points[j].y) j++;
  assert.equal(j, partial.points.length, 'points stay in drawing order');
  assert.equal(partial.ended, false);
  assert.equal(lossy.expire(500), false);
  assert.equal(lossy.expire(1001), true);
  assert.equal(lossy.list().length, 0);
  // A late packet after expiry does not bring it back.
  assert.equal(lossy.receive('peer', sent[1], 1002), false);
  assert.equal(lossy.list().length, 0);
});

test('previews give way to the durable stroke and refuse strangers', () => {
  const board = newId(),
    stroke = newId();
  const base = {
    v: 1,
    app: 'canvas',
    type: 'stroke.preview',
    board,
    stroke,
    tool: 'rect',
    color: '2364d2',
    width: 2,
    q: 0,
    from: 0,
  } as const;
  const pkt = (seq: number, pts: [number, number][], phase: PreviewPacket['phase'] = 'draw') =>
    ({ ...base, seq, phase, pts: encodePoints(pts) }) as PreviewPacket;
  const store = new PreviewStore({ endedMs: 5000 });
  store.receive('mac', pkt(2, [[0, 0], [50, 50]]), 0);
  // An older shape packet arriving late is ignored.
  store.receive('mac', pkt(1, [[0, 0], [10, 10]]), 1);
  assert.deepEqual(store.list(board)[0].points[1], { x: 50, y: 50 });
  // Another device cannot write into someone else's stroke.
  assert.equal(store.receive('intruder', pkt(3, [[0, 0], [99, 99]]), 2), false);
  store.receive('mac', { ...pkt(4, []), phase: 'end' }, 3);
  assert.equal(store.list(board)[0].ended, true);
  // An ended stroke waits longer for its record, then goes.
  assert.equal(store.expire(4000), false);
  // The durable record replaces it.
  assert.equal(store.settle((id) => id === stroke, 4001), true);
  assert.equal(store.list().length, 0);
  assert.equal(store.receive('mac', pkt(5, [[0, 0], [1, 1]]), 4002), false);
  // Cancel drops a preview at once.
  const other = newId();
  store.receive('mac', { ...pkt(0, [[0, 0], [5, 5]]), stroke: other }, 0);
  store.receive('mac', { ...pkt(1, []), stroke: other, phase: 'cancel' }, 1);
  assert.equal(store.list().length, 0);
  // Limits per sender.
  const capped = new PreviewStore({ maxPerSender: 2 });
  for (let i = 0; i < 4; i++) capped.receive('mac', { ...pkt(0, [[0, 0], [5, 5]]), stroke: newId() + i }, 0);
  assert.equal(capped.size, 2);
});

test('only well-formed canvas previews are accepted', () => {
  const ok = {
    v: 1,
    app: 'canvas',
    type: 'stroke.preview',
    board: newId(),
    stroke: newId(),
    seq: 0,
    phase: 'draw',
    tool: 'pen',
    color: '1d2b2a',
    width: 4,
    q: 0,
    from: 0,
    pts: encodePoints([[1, 2]]),
  };
  assert.ok(parsePreview(JSON.stringify(ok)));
  for (const bad of [
    { ...ok, v: 2 },
    { ...ok, app: 'chat' },
    { ...ok, board: '../x' },
    { ...ok, seq: -1 },
    { ...ok, phase: 'boom' },
    { ...ok, tool: 'laser' },
    { ...ok, color: 'red' },
    { ...ok, width: 0 },
    { ...ok, q: 7 },
    { ...ok, from: 1.5 },
    { ...ok, pts: '!!' },
    { ...ok, tool: 'rect' }, // a shape packet carries two corners
  ])
    assert.equal(parsePreview(JSON.stringify(bad)), null, JSON.stringify(bad));
  assert.equal(parsePreview('hello'), null);
  assert.equal(parsePreview('{not json'), null);
  assert.equal(parsePreview('x'.repeat(10_000)), null);
  assert.equal(parsePreview(undefined), null);
});

test('batches roll over before the size budget, and a commit is written once', async () => {
  const w = await createTestWorkspace();
  try {
    const space = w.snapshot().space!;
    const board = await createBoard(w.data, space, 'Plan');
    const tag = deviceTag('test-device');
    const ids: string[] = [];
    for (let i = 0; i < 160; i++) {
      const packed = packPoints(scribble(400, i * 10, i * 5, i + 1), 0, MAX_STROKE_CHARS);
      const id = newId(1_800_000_000_000 + i);
      ids.push(id);
      await commitStroke(w.data, space, board, tag, id, {
        tool: 'pen',
        color: '1d2b2a',
        width: 4,
        q: packed.q,
        pts: packed.pts,
      });
    }
    // Retrying the same stroke writes nothing.
    assert.equal(
      await commitStroke(w.data, space, board, tag, ids[5], { tool: 'pen', color: '1d2b2a', width: 4, q: 0, pts: 'AA' }),
      null,
    );
    const docs = await listDocsByPrefix(w.data, space, strokePrefix(board));
    assert.ok(docs.length > 1, 'rolled over');
    for (const doc of docs) assert.ok((await docBytes(w.data, space, doc)) <= BATCH_BUDGET, doc);
    const batches = await readStrokeBatches(w.data, space, board);
    const { strokes } = composeStrokes(batches);
    assert.deepEqual(strokes.map((s) => s.id), ids);

    // Erasing many strokes spreads tombstones over batches within budget too.
    await eraseStrokes(w.data, space, board, tag, strokes.slice(0, 150).map((s) => ({ id: s.id, doc: s.doc })));
    const after = composeStrokes(await readStrokeBatches(w.data, space, board));
    assert.deepEqual(after.strokes.map((s) => s.id), ids.slice(150));
    for (const doc of await listDocsByPrefix(w.data, space, strokePrefix(board)))
      assert.ok((await docBytes(w.data, space, doc)) <= BATCH_BUDGET, doc);

    assert.equal((await listBoards(w.data, space))[0].title, 'Plan');
  } finally {
    await w.close();
  }
});

test('notes, board titles and deletions', async () => {
  const w = await createTestWorkspace();
  try {
    const space = w.snapshot().space!;
    const board = await createBoard(w.data, space, 'Retro');
    const tag = deviceTag('test-device');
    for (let i = 0; i < NOTES_PER_DOC + 2; i++) await addNote(w.data, space, board, tag, { x: i * 10, y: 0 }, 'pink', `n${i}`);
    assert.equal((await listDocsByPrefix(w.data, space, notePrefix(board))).length, 2);
    let notes = (await readNoteBatches(w.data, space, board)).flatMap((b) => [...b.notes.values()]);
    assert.equal(notes.length, NOTES_PER_DOC + 2);
    const first = notes.find((n) => n.text === 'n0')!;
    assert.equal(first.color, 'pink');
    assert.equal(first.w, 200);
    // Long text is cut at the limit.
    const merged = await editNoteText(w.data, space, first, 'n0', 'n0' + 'x'.repeat(NOTE_TEXT_MAX + 50));
    assert.equal(Array.from(merged).length, NOTE_TEXT_MAX);
    await deleteNote(w.data, space, first);
    notes = (await readNoteBatches(w.data, space, board)).flatMap((b) => [...b.notes.values()]);
    assert.equal(notes.length, NOTES_PER_DOC + 1);
    assert.ok(!notes.some((n) => n.id === first.id));

    await renameBoard(w.data, space, board, 'Retro', 'Retro Q4');
    assert.equal((await listBoards(w.data, space))[0].title, 'Retro Q4');
    await deleteBoard(w.data, space, board);
    assert.equal((await listBoards(w.data, space)).length, 0);
    assert.equal((await listBoards(w.data, space, true)).length, 1);
  } finally {
    await w.close();
  }
});
