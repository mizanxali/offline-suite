// Real SDK replica tests (createReplicas from @suite/workspace/replicas). Each
// replica runs the Offline Protocol engine's WebAssembly build in Node behind
// a real Workspace, linked into one personal space over in-memory links.
// Previews travel as real ephemeral messages between the engines. This covers
// the SDK's merge, replication, ephemeral delivery and durable restart, but
// not Bonjour, WebRTC, the Python or React Native bindings, or devices.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createReplicas, type Replicas } from '@suite/workspace/replicas';
import { listDocsByPrefix, type Workspace } from '@suite/workspace';
import { createBoard, listBoards } from '../shared/board';
import { BoardSession, type SessionOptions } from '../shared/session';
import { BATCH_BUDGET, strokePrefix, type Stroke } from '../shared/schema';
import type { Point } from '../shared/points';

const opts = { prefix: 'canvas.' };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function wave(n: number, x0 = 0, y0 = 0): Point[] {
  return Array.from({ length: n }, (_, i) => ({ x: x0 + i * 4, y: y0 + Math.round(Math.sin(i / 5) * 30) }));
}

async function open(w: Workspace, space: string, board: string, extra: SessionOptions = {}) {
  const s = new BoardSession(w, space, board, { expireMs: 0, previewMs: 10, flushMs: 20, ...extra });
  await s.open();
  return s;
}

/** Draws a pen stroke point by point, letting the engines run between points. */
async function draw(s: BoardSession, points: Point[], gapMs = 3) {
  s.begin('pen', '1d2b2a', 4, 0, points[0]);
  for (const p of points.slice(1)) {
    s.extend(p);
    await sleep(gapMs);
  }
}

const ids = (strokes: Stroke[]) => strokes.map((s) => s.id);
const pts = (s: Stroke | undefined) => s?.points.map((p) => `${p.x},${p.y}`).join(' ');

async function withNet(fn: (net: Replicas) => Promise<void>, durable = false) {
  const net = await createReplicas({ names: ['mac', 'phone'], durable });
  try {
    await fn(net);
  } finally {
    await net.close();
  }
}

test('first demo: a stroke drawn on the phone shows live on the Mac, then loads durably', () =>
  withNet(async (net) => {
    const [mac, phone] = net.workspaces;
    const space = net.space!;
    const board = await createBoard(phone.data, space, 'Sketch');
    await net.converge(opts);
    const m = await open(mac, space, board);
    const p = await open(phone, space, board);

    const line = wave(60);
    await draw(p, line);
    // Still drawing: the Mac shows the preview from ephemeral messages only.
    await net.waitFor(() => (m.previews[0]?.points.length ?? 0) >= 50, 'the live preview on the Mac');
    assert.equal(m.strokes.length, 0, 'nothing durable yet');
    assert.equal(m.previews[0].sender, net.addresses[1]);
    assert.equal(m.previews[0].ended, false);

    const stroke = (await p.finish())!;
    await net.waitFor(() => m.strokes.some((s) => s.id === stroke.id), 'the durable stroke on the Mac');
    assert.equal(m.previews.length, 0, 'the durable stroke replaced the preview');
    assert.equal(pts(m.strokes[0]), pts(p.strokes[0]));
    await net.converge(opts);

    // The Mac reopens the board from durable data alone.
    await m.close();
    const again = await open(mac, space, board);
    assert.deepEqual(ids(again.strokes), [stroke.id]);
    assert.equal(pts(again.strokes[0]), pts(stroke));
    assert.equal((await listBoards(mac.data, space))[0].title, 'Sketch');
    await Promise.all([again.close(), p.close()]);
  }));

test('lost preview packets do not matter: the durable stroke still loads in full', () =>
  withNet(async (net) => {
    const [mac, phone] = net.workspaces;
    const space = net.space!;
    const board = await createBoard(phone.data, space);
    await net.converge(opts);
    const m = await open(mac, space, board);
    // Drop two of every three preview packets, and the end packet.
    let n = 0;
    const p = await open(phone, space, board, {
      transmit: (peer, content) => {
        n++;
        if (n % 3 !== 1 || content.includes('"phase":"end"')) return Promise.resolve('dropped');
        return phone.send(peer, content, true);
      },
    });
    const line = wave(120, 10, 300);
    await draw(p, line);
    await net.waitFor(() => m.previews.length > 0, 'a partial preview');
    const partial = m.previews[0].points.length;
    const stroke = (await p.finish())!;
    assert.ok(n > 3);
    await net.waitFor(() => m.strokes.some((s) => s.id === stroke.id), 'the durable stroke');
    assert.ok(partial > 0 && partial < line.length / 2, `${partial} preview points of ${line.length}`);
    assert.equal(pts(m.strokes[0]), pts(stroke));
    assert.equal(m.previews.length, 0);
    await Promise.all([m.close(), p.close()]);
  }));

test('previews to an offline device are dropped harmlessly; strokes and notes merge on reconnect', () =>
  withNet(async (net) => {
    const [mac, phone] = net.workspaces;
    const space = net.space!;
    const board = await createBoard(mac.data, space, 'Plan');
    await net.converge(opts);
    const m = await open(mac, space, board);
    const p = await open(phone, space, board);
    const note = (await m.addNote({ x: 0, y: 0 }, 'yellow', 'Launch'))!;
    await net.waitFor(() => p.notes.length === 1, 'the note on the phone');

    net.offline(phone);
    await draw(p, wave(30, 0, 100));
    const fromPhone = (await p.finish())!;
    await draw(m, wave(30, 0, 200));
    const fromMac = (await m.finish())!;
    m.begin('rect', 'd33f2f', 2, 0, { x: 5, y: 5 });
    m.extend({ x: 80, y: 60 });
    const rect = (await m.finish())!;
    // Both edit the same note's text offline, and the phone moves it.
    await m.editNote(note, 'Launch', 'Launch plan');
    await p.editNote(note, 'Launch', 'Big Launch');
    await p.moveNote(note, { x: 300, y: 40, w: 220, h: 180 });
    await Promise.all([m.flushNotes(), p.flushNotes()]);
    await net.settle(150);
    assert.equal(m.previews.length, 0, 'no preview crossed while offline');
    assert.deepEqual(ids(p.strokes), [fromPhone.id]);

    net.online(phone);
    await net.converge(opts);
    const want = [fromPhone.id, fromMac.id, rect.id].sort();
    await net.waitFor(() => m.strokes.length === 3 && p.strokes.length === 3, 'every stroke on both');
    for (const s of [m, p]) {
      assert.deepEqual(ids(s.strokes), want);
      assert.equal(s.notes[0].text, 'Big Launch plan');
      assert.deepEqual([s.notes[0].x, s.notes[0].y, s.notes[0].w], [300, 40, 220]);
    }
    assert.equal(m.strokes.find((s) => s.id === rect.id)!.tool, 'rect');
    assert.equal(m.previews.length + p.previews.length, 0);
    await Promise.all([m.close(), p.close()]);
  }));

test('an erase and a note deletion made offline survive reconnect and restart', () =>
  withNet(async (net) => {
    const [mac, phone] = net.workspaces;
    const space = net.space!;
    const board = await createBoard(mac.data, space);
    await net.converge(opts);
    let m = await open(mac, space, board);
    let p = await open(phone, space, board);
    await draw(m, wave(20));
    const a = (await m.finish())!;
    await draw(m, wave(20, 0, 80));
    const b = (await m.finish())!;
    const note = (await p.addNote({ x: 50, y: 50 }, 'blue', 'Delete me'))!;
    await net.converge(opts);
    await net.waitFor(() => p.strokes.length === 2 && m.notes.length === 1, 'shared state');

    net.offline(phone);
    // The phone erases the Mac's stroke while the Mac keeps working.
    const hit = p.hit(a.points[5], 3).map((s) => s.id);
    assert.deepEqual(hit, [a.id]);
    await p.erase(hit);
    assert.deepEqual(ids(p.strokes), [b.id]);
    await m.deleteNote(note);
    // A concurrent edit of the deleted note on the phone cannot revive it.
    await p.editNote(note, 'Delete me', 'Delete me now');
    await p.flushNotes();
    await draw(m, wave(20, 0, 160));
    const c = (await m.finish())!;

    net.online(phone);
    await net.converge(opts);
    await net.waitFor(() => m.strokes.length === 2 && p.strokes.length === 2 && p.notes.length === 0, 'merge');
    for (const s of [m, p]) {
      assert.deepEqual(ids(s.strokes), [b.id, c.id]);
      assert.equal(s.notes.length, 0);
    }

    await Promise.all([m.close(), p.close()]);
    await net.restart(0);
    await net.restart(1);
    await net.converge(opts);
    m = await open(net.workspaces[0], space, board);
    p = await open(net.workspaces[1], space, board);
    for (const s of [m, p]) {
      assert.deepEqual(ids(s.strokes), [b.id, c.id]);
      assert.equal(s.notes.length, 0);
    }
    // Undo on the Mac erases its own latest stroke from this session only.
    assert.equal(m.canUndo, false);
    await Promise.all([m.close(), p.close()]);
  }, true));

test('strokes, shapes and notes persist across a durable restart', () =>
  withNet(async (net) => {
    const [mac] = net.workspaces;
    const space = net.space!;
    const board = await createBoard(mac.data, space, 'Kept');
    const m = await open(mac, space, board);
    await draw(m, wave(40));
    const s1 = (await m.finish())!;
    m.begin('arrow', '2364d2', 3, -1, { x: 0, y: 0 });
    m.extend({ x: 120.4, y: 33.3 });
    const s2 = (await m.finish())!;
    await m.addNote({ x: 10, y: 10 }, 'green', 'Remember 🎨');
    await m.undo();
    assert.deepEqual(ids(m.strokes), [s1.id]);
    await m.close();

    const restarted = await net.restart(mac);
    await net.converge(opts);
    const again = await open(restarted, space, board);
    assert.deepEqual(ids(again.strokes), [s1.id]);
    assert.equal(pts(again.strokes[0]), pts(s1));
    assert.equal(again.notes[0].text, 'Remember 🎨');
    assert.equal(again.notes[0].color, 'green');
    assert.ok(s2.points[1].x === 120.5 && s2.points[1].y === 33.5, 'quantized at half units when zoomed in');
    await again.close();
  }, true));

test('a board with many strokes stays under the per-document budget and reaches a late device', () =>
  withNet(async (net) => {
    const [mac, phone] = net.workspaces;
    const space = net.space!;
    const board = await createBoard(mac.data, space, 'Busy');
    await net.converge(opts);
    net.offline(phone);
    const m = await open(mac, space, board, { transmit: async () => 'off' });
    const made: string[] = [];
    for (let i = 0; i < 150; i++) {
      const line = wave(90, (i % 10) * 400, Math.floor(i / 10) * 120).map((q, k) => ({
        x: q.x + ((k * 7) % 3),
        y: q.y + ((k * 11) % 5),
      }));
      m.begin('pen', '1d2b2a', 4, 0, line[0]);
      for (const q of line.slice(1)) m.extend(q);
      made.push((await m.finish())!.id);
    }
    const docs = await listDocsByPrefix(mac.data, space, strokePrefix(board));
    assert.ok(docs.length >= 3, `${docs.length} batches`);
    let largest = 0;
    for (const doc of docs) {
      const size = await mac.data.docSize(space, doc);
      const json = JSON.stringify(await mac.data.docJson(space, doc)).length;
      largest = Math.max(largest, size, json);
    }
    assert.ok(largest <= BATCH_BUDGET + 512, `largest batch ${largest} bytes`);
    assert.ok(largest < 32 * 1024);

    // The phone was away for all of it and catches up.
    net.online(phone);
    await net.converge({ ...opts, timeoutMs: 30_000 });
    const p = await open(phone, space, board);
    assert.deepEqual(ids(p.strokes), made);
    await Promise.all([m.close(), p.close()]);
  }));
