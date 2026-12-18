// Region generation rollover on real SDK replicas (createReplicas: the web
// binding's WebAssembly engine behind real Workspaces, linked into one personal
// space over in-memory links). Sizes are measured with the engine's own
// full-history export (`dataExportRaw`, what group catch-up sends as a
// snapshot), read through the replica harness's internals because the suite's
// `Documents` type does not include `exportRaw`. The Mac replica also gets
// `exportRaw` on its data store, as the web and iPhone hosts have it, so its
// rollovers use exact sizes; the others use the estimate, as the Mac host must.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createReplicas, type Replicas } from '@suite/workspace/replicas';
import type { Workspace } from '@suite/workspace';
import { evaluateSheet, formatValue } from '../shared/formula';
import { chartData, layoutChart } from '../shared/chart';
import { colName, parseRange, regionDocId, type Region } from '../shared/grid';
import { createSheet, readCells, readRegion, readSheet, SAMPLE, setCell } from '../shared/store';
import { currentGen, maintainSheet, SYNC_LIMIT_BYTES, type DeviceContext } from '../shared/region';

const sheets = { prefix: 'sheets.' };
const R: Region = { br: 0, bc: 0 };

type Engine = { dataExportRaw(s: string, d: string): Uint8Array; dataListDocs(s: string): string };
const engines = (net: Replicas) =>
  (net as unknown as { list: { run<T>(fn: (e: Engine) => T): T }[] }).list;

/** The engine's full-history export size of every `sheets.` document on replica `i`. */
function exportSizes(net: Replicas, i: number, space: string) {
  const r = engines(net)[i];
  const names = (JSON.parse(r.run((e) => e.dataListDocs(space))) as string[]).filter((n) => n.startsWith('sheets.'));
  return new Map(names.map((n) => [n, r.run((e) => e.dataExportRaw(space, n)).byteLength]));
}
function largest(net: Replicas, space: string, among = net.workspaces.map((_, i) => i)) {
  let max = 0,
    at = '';
  for (const i of among)
    for (const [doc, n] of exportSizes(net, i, space))
      if (n > max) [max, at] = [n, `${net.workspaces[i] ? i : '?'}:${doc}`];
  return { max, at };
}
/** Gives replica `i` the SDK's exportRaw, so its maintenance measures exactly. */
function exact(net: Replicas, i: number, space: string) {
  const r = engines(net)[i];
  Object.assign(net.workspaces[i].data, {
    exportRaw: async (s: string, d: string) => r.run((e) => e.dataExportRaw(s, d)),
  });
  void space;
}
const ctx = (net: Replicas, i: number): DeviceContext => ({ address: net.addresses[i], devices: net.addresses });
function watchUnsyncable(net: Replicas) {
  const seen: string[] = [];
  net.workspaces.forEach((w, i) =>
    w.onEvent((e) => {
      if (e.type === 'data_doc_unsyncable' && String(e.doc_id).startsWith('sheets.'))
        seen.push(`${i}:${e.doc_id}:${e.bytes}`);
    }),
  );
  return seen;
}
/**
 * What the screens do while Sheets is open: maintain the sheet on every
 * online device after changes arrive. Repeats until a pass changes nothing.
 */
async function heal(net: Replicas, space: string, id: string, among = net.workspaces.map((_, i) => i)) {
  for (let round = 0; round < 12; round++) {
    let changed = false;
    for (const i of among) {
      if (!net.isOnline(i) && among.length > 1) continue;
      for (const r of await maintainSheet(net.workspaces[i].data, space, id, ctx(net, i)))
        changed ||= !!(r.forwarded || r.pruned || r.acknowledged || r.removed.length || r.rolledOver);
      await net.settle(60);
    }
    if (!changed) return round;
  }
  throw Error('maintenance did not settle');
}
const gen = async (w: Workspace, space: string, id: string) =>
  currentGen((await readSheet(w.data, space, id))!.control, R);
const sorted = (m: Map<string, string>) => new Map([...m].sort(([a], [b]) => (a < b ? -1 : 1)));
const value = async (w: Workspace, space: string, id: string, key: string) =>
  formatValue(evaluateSheet(await readCells(w.data, space, id)).get(key) ?? { kind: 'empty' });

function noiseFrom(seed: number) {
  return (n: number) => {
    let s = '';
    while (s.length < n) {
      seed = (seed * 1103515245 + 12345) % 2 ** 31;
      s += seed.toString(36);
    }
    return s.slice(0, n);
  };
}

test('many edits roll a region over and every document stays under 32 KiB', async () => {
  const net = await createReplicas({ names: ['mac', 'phone'] });
  try {
    const [mac, phone] = net.workspaces;
    const space = net.space!;
    exact(net, 0, space);
    const unsyncable = watchUnsyncable(net);
    const id = await createSheet(mac.data, space, SAMPLE, ctx(net, 0));
    await net.converge(sheets);
    const noise = noiseFrom(3);
    let peak = 0;
    // 600 short and 150 maximum-size rewrites to one region from both
    // devices: about 7 KB + 40 KB of history in a single document.
    for (let i = 0; i < 750; i++) {
      const [w, n] = i % 3 === 2 ? [phone, 1] : [mac, 0];
      const raw = i % 5 === 4 ? noise(256) : String(i);
      await setCell(w.data, space, id, `${colName(i % 5)}${(i % 10) + 1}`, raw, ctx(net, n));
      // Measured after every write, on both devices.
      peak = Math.max(peak, largest(net, space).max);
      // The other device's screen maintains after changes arrive.
      if (i % 25 === 24) await heal(net, space, id);
    }
    await heal(net, space, id);
    await net.converge(sheets);
    const g = await gen(mac, space, id);
    console.log(`region 0-0 reached generation ${g.gen}; largest export seen ${peak} bytes`);
    assert(g.gen >= 3, `rolled over ${g.gen} times`);
    assert(peak < SYNC_LIMIT_BYTES, `largest export ${peak}`);
    assert.deepEqual(unsyncable, []);
    // Both devices hold only the current slot, which holds every cell.
    for (const w of [mac, phone]) {
      const docs = (await w.data.listDocs(space)).filter((d) => d.startsWith(`sheets.region.${id}.0-0`));
      assert.deepEqual(docs, [regionDocId(id, R, g.slot)]);
    }
    assert.deepEqual(sorted(await readCells(mac.data, space, id)), sorted(await readCells(phone.data, space, id)));
    assert.equal(await value(phone, space, id, 'B7'), await value(mac, space, id, 'B7'));
  } finally {
    await net.close();
  }
});

test('a peer offline during a rollover keeps its edits after reconnecting, and both converge', async () => {
  const net = await createReplicas({ names: ['mac', 'phone'] });
  try {
    const [mac, phone] = net.workspaces;
    const space = net.space!;
    exact(net, 0, space);
    const id = await createSheet(mac.data, space, SAMPLE, ctx(net, 0));
    await net.converge(sheets);
    await heal(net, space, id);
    const a = regionDocId(id, R, 'a'),
      b = regionDocId(id, R, 'b');

    net.offline(phone);
    // The Mac rewrites C1 until region 0-0 rolls over to slot b, then edits there.
    const noise = noiseFrom(4);
    for (let i = 0; i < 200 && (await gen(mac, space, id)).gen === 0; i++)
      await setCell(mac.data, space, id, 'C1', noise(200), ctx(net, 0));
    assert.deepEqual(await gen(mac, space, id), { slot: 'b', gen: 1 });
    await setCell(mac.data, space, id, 'B2', '150', ctx(net, 0));
    await setCell(mac.data, space, id, 'A8', '', ctx(net, 0));
    await setCell(mac.data, space, id, 'D4', 'mac', ctx(net, 0));
    // The phone, unaware, keeps writing slot a, then writes D4 after the Mac did.
    await setCell(phone.data, space, id, 'B3', '300', ctx(net, 1));
    await setCell(phone.data, space, id, 'E10', 'phone only', ctx(net, 1));
    await setCell(phone.data, space, id, 'G20', '=B7*2', ctx(net, 1));
    await net.settle(5);
    await setCell(phone.data, space, id, 'D4', 'phone later', ctx(net, 1));
    assert.deepEqual(await gen(phone, space, id), { slot: 'a', gen: 0 });
    assert((await mac.data.listDocs(space)).includes(a), 'slot a waits for the phone');

    net.online(phone);
    await heal(net, space, id);
    await net.converge(sheets);
    for (const w of [mac, phone]) {
      const cells = await readCells(w.data, space, id);
      assert.equal(cells.get('B2'), '150');
      assert.equal(cells.get('B3'), '300', 'the late edit to the old slot survived');
      assert.equal(cells.get('E10'), 'phone only');
      assert.equal(cells.get('D4'), 'phone later', 'the later write wins by stamp');
      assert(!cells.has('A8'));
      assert.equal(await value(w, space, id, 'B7'), '575');
      assert.equal(await value(w, space, id, 'G20'), '1150');
      // The current slot alone holds the region; slot a is gone everywhere.
      const docs = await w.data.listDocs(space);
      assert(!docs.includes(a) && docs.includes(b));
      assert.deepEqual(sorted(await readRegion(w.data, space, b)), sorted(new Map([...cells].filter(([k]) => /^[A-E]([1-9]|10)$/.test(k)))));
    }
    assert(largest(net, space).max < SYNC_LIMIT_BYTES);
  } finally {
    await net.close();
  }
});

test('rollovers on both sides of a partition merge without losing either side', async () => {
  const net = await createReplicas({ names: ['mac', 'phone'] });
  try {
    const [mac, phone] = net.workspaces;
    const space = net.space!;
    exact(net, 0, space);
    const id = await createSheet(mac.data, space, { cells: { A1: 'start', B1: 'both' } }, ctx(net, 0));
    await net.converge(sheets);
    await heal(net, space, id);
    net.offline(phone);
    const noise = noiseFrom(5);
    for (const [w, n, key] of [[mac, 0, 'C1'], [phone, 1, 'C2']] as const)
      for (let i = 0; i < 200 && (await gen(w, space, id)).gen === 0; i++)
        await setCell(w.data, space, id, key, noise(200), ctx(net, n));
    assert.deepEqual(await gen(mac, space, id), { slot: 'b', gen: 1 });
    assert.deepEqual(await gen(phone, space, id), { slot: 'b', gen: 1 });
    await setCell(mac.data, space, id, 'D1', 'mac after', ctx(net, 0));
    await setCell(phone.data, space, id, 'D2', 'phone after', ctx(net, 1));
    await setCell(phone.data, space, id, 'B1', '', ctx(net, 1));
    const macC1 = (await readCells(mac.data, space, id)).get('C1');
    const phoneC2 = (await readCells(phone.data, space, id)).get('C2');

    net.online(phone);
    await heal(net, space, id);
    await net.converge(sheets);
    const want = new Map([
      ['A1', 'start'],
      ['C1', macC1!],
      ['C2', phoneC2!],
      ['D1', 'mac after'],
      ['D2', 'phone after'],
    ]);
    for (const w of [mac, phone]) assert.deepEqual(sorted(await readCells(w.data, space, id)), sorted(want));
    assert(largest(net, space).max < SYNC_LIMIT_BYTES);
    // At most two documents for the region, then one once both acknowledged.
    const docs = (await mac.data.listDocs(space)).filter((d) => d.startsWith(`sheets.region.${id}.`));
    assert.deepEqual(docs, [regionDocId(id, R, (await gen(mac, space, id)).slot)]);
  } finally {
    await net.close();
  }
});

test('formulas and charts read the current generation on both devices', async () => {
  const net = await createReplicas({ names: ['mac', 'phone'] });
  try {
    const [mac, phone] = net.workspaces;
    const space = net.space!;
    exact(net, 0, space);
    const id = await createSheet(mac.data, space, SAMPLE, ctx(net, 0));
    await net.converge(sheets);
    const draw = async (w: Workspace) => {
      const meta = (await readSheet(w.data, space, id))!;
      const values = evaluateSheet(await readCells(w.data, space, id));
      return layoutChart(chartData(parseRange(meta.chart!.range)!, values), meta.chart!.kind, 400, 220);
    };
    const noise = noiseFrom(6);
    let last = 0;
    for (let round = 1; round <= 3; round++) {
      // Fill a note cell until the region rolls over again, then edit the charted costs.
      for (let i = 0; i < 300 && (await gen(mac, space, id)).gen < round; i++)
        await setCell(mac.data, space, id, 'D1', noise(240), ctx(net, 0));
      await setCell(mac.data, space, id, 'B2', String(100 * round), ctx(net, 0));
      await setCell(phone.data, space, id, 'B5', String(10 * round), ctx(net, 1));
      await heal(net, space, id);
      await net.converge(sheets);
      const g = await gen(mac, space, id);
      assert.equal(g.gen, round);
      last = g.gen;
      const total = 100 * round + 340 + 95 + 10 * round;
      for (const w of [mac, phone]) {
        assert.equal(await value(w, space, id, 'B7'), String(total));
        // Only the current slot exists, and it alone gives the same total.
        const doc = regionDocId(id, R, g.slot);
        assert.deepEqual(
          (await w.data.listDocs(space)).filter((d) => d.startsWith(`sheets.region.${id}.`)),
          [doc],
        );
        assert.equal(formatValue(evaluateSheet(await readRegion(w.data, space, doc)).get('B7')!), String(total));
      }
      const [x, y] = [await draw(mac), await draw(phone)];
      assert.deepEqual(x, y);
      assert.deepEqual(x.bars.map((bar) => bar.value), [100 * round, 340, 95, 10 * round]);
    }
    assert.equal(last, 3);
  } finally {
    await net.close();
  }
});

test('a device away for the whole session catches up after the region outgrew 32 KiB and rolled over', async () => {
  const net = await createReplicas({ count: 3, names: ['mac', 'phone', 'tablet'] });
  try {
    const [mac, phone, tablet] = net.workspaces;
    const space = net.space!;
    exact(net, 0, space);
    net.offline(tablet);
    const id = await createSheet(mac.data, space, { cells: { B2: '1' } }, ctx(net, 0));
    const noise = noiseFrom(2);
    // The known-gap scenario, twice over: 300 maximum-size rewrites of A1.
    for (let i = 0; i < 300; i++) {
      await setCell(mac.data, space, id, 'A1', noise(256), ctx(net, 0));
      if (i % 50 === 49) await heal(net, space, id, [0, 1]);
    }
    await heal(net, space, id, [0, 1]);
    await net.converge(sheets);
    // One rollover only: the tablet has not acknowledged generation 1, so
    // slot a stays and the current slot keeps growing.
    assert.deepEqual(await gen(mac, space, id), { slot: 'b', gen: 1 });
    const grown = exportSizes(net, 0, space).get(regionDocId(id, R, 'b'))!;
    console.log(`slot b while the tablet was away: ${grown} bytes`);
    assert(grown > SYNC_LIMIT_BYTES);
    const want = await readCells(mac.data, space, id);

    net.online(tablet);
    await net.settle(300);
    await heal(net, space, id);
    await net.converge(sheets);
    assert.deepEqual(sorted(await readCells(tablet.data, space, id)), sorted(want));
    assert.deepEqual(sorted(await readCells(phone.data, space, id)), sorted(want));
    const g = await gen(tablet, space, id);
    assert(g.gen >= 2, 'the tablet acknowledged and the region rolled over again');
    for (const w of [mac, phone, tablet])
      assert.deepEqual(
        (await w.data.listDocs(space)).filter((d) => d.startsWith(`sheets.region.${id}.`)),
        [regionDocId(id, R, g.slot)],
      );
    const { max, at } = largest(net, space);
    assert(max < SYNC_LIMIT_BYTES, `largest export ${max} at ${at}`);
  } finally {
    await net.close();
  }
});

test('the estimate used without exportRaw never runs far below the real export size', async () => {
  const net = await createReplicas({ count: 1, names: ['mac'] });
  try {
    const [mac] = net.workspaces;
    const space = net.space!;
    // No exportRaw: maintenance estimates, as on the Mac host. A large
    // threshold keeps the region in one document while it grows.
    const c = { ...ctx(net, 0), rolloverBytes: 1 << 30 };
    const id = await createSheet(mac.data, space, { cells: { A1: 'x' } }, c);
    const doc = regionDocId(id, R);
    const noise = noiseFrom(7);
    const rows: string[] = [];
    for (let i = 1; i <= 400; i++) {
      const raw = i % 4 === 0 ? noise(256) : i % 4 === 1 ? String(i) : `=SUM(A1:B${(i % 9) + 1})`;
      await setCell(mac.data, space, id, `${colName(i % 5)}${(i % 10) + 1}`, raw, c);
      if (i % 50 === 0) {
        const [r] = await maintainSheet(mac.data, space, id, c);
        const real = exportSizes(net, 0, space).get(doc)!;
        assert.equal(r.exact, false);
        rows.push(`${i}: estimate ${r.bytes} / export ${real} = ${(r.bytes! / real).toFixed(2)}`);
        assert(r.bytes! >= 0.9 * real, rows.at(-1));
      }
    }
    console.log(rows.join('\n'));
  } finally {
    await net.close();
  }
});
