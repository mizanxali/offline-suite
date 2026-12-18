// Real SDK replica tests (createReplicas from @suite/workspace/replicas). Each
// replica runs the Offline Protocol engine's WebAssembly build in Node behind
// a real Workspace, linked into one personal space over in-memory links. This
// covers the SDK's merge, replication and durable restart, but not Bonjour,
// WebRTC, the Python or React Native bindings, or physical devices.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createReplicas } from '@suite/workspace/replicas';
import type { Workspace } from '@suite/workspace';
import type { Integration } from '@suite/contracts';
import { evaluateSheet, formatValue } from '../shared/formula';
import { chartData, layoutChart } from '../shared/chart';
import { parseRange, regionDocId, regionOf, parseAddr, colName } from '../shared/grid';
import { createSheet, readCells, readSheet, SAMPLE, setCell, setCells, setChart } from '../shared/store';
import {
  buildTable,
  loadForms,
  readResponse,
  RESPONSE_PREFIX,
  responseFromEvent,
  upsertResponse,
  type FormResponse,
} from '../shared/forms';
import { seedForm, seedResponse } from './helpers';

const sheets = { prefix: 'sheets.' };
const total = async (w: Workspace, space: string, id: string, key = 'B7') =>
  formatValue(evaluateSheet(await readCells(w.data, space, id)).get(key) ?? { kind: 'empty' });

test('first demo: disconnected edits to two cells survive and both devices calculate the same total and chart', async () => {
  const net = await createReplicas({ names: ['mac', 'phone'] });
  try {
    const [mac, phone] = net.workspaces;
    const space = net.space!;
    const id = await createSheet(mac.data, space, SAMPLE);
    await net.converge(sheets);
    assert.equal(await total(phone, space, id), '585');

    net.offline(phone);
    await setCell(mac.data, space, id, 'B2', '150'); // Train, region 0-0
    await setCell(phone.data, space, id, 'B3', '300'); // Hotel, same region
    await setCell(phone.data, space, id, 'G20', '=B7*2'); // another region
    await net.settle();
    assert.equal(await total(mac, space, id), '615');
    assert.equal(await total(phone, space, id), '545');

    net.online(phone);
    await net.converge(sheets);
    for (const w of [mac, phone]) {
      const cells = await readCells(w.data, space, id);
      assert.equal(cells.get('B2'), '150');
      assert.equal(cells.get('B3'), '300');
      assert.equal(await total(w, space, id), '575');
      assert.equal(await total(w, space, id, 'G20'), '1150');
    }
    const draw = async (w: Workspace) => {
      const meta = (await readSheet(w.data, space, id))!;
      const values = evaluateSheet(await readCells(w.data, space, id));
      return layoutChart(chartData(parseRange(meta.chart!.range)!, values), meta.chart!.kind, 400, 220);
    };
    const [a, b] = [await draw(mac), await draw(phone)];
    assert.deepEqual(a, b, 'both devices draw the identical chart');
    assert.deepEqual(a.bars.map((bar) => bar.value), [150, 300, 95, 30]);
  } finally {
    await net.close();
  }
});

test('two simultaneous writes to one cell resolve to one value on both devices', async () => {
  const net = await createReplicas({ names: ['mac', 'phone'] });
  try {
    const [mac, phone] = net.workspaces;
    const space = net.space!;
    const id = await createSheet(mac.data, space, { cells: { A1: 'start' } });
    await net.converge(sheets);

    // Offline: both devices write A1 and A2, then reconnect.
    net.offline(phone);
    await setCells(mac.data, space, id, { A1: 'mac', A2: '=1+1' });
    await setCells(phone.data, space, id, { A1: 'phone', A2: '' });
    net.online(phone);
    await net.converge(sheets);
    const m = await readCells(mac.data, space, id),
      p = await readCells(phone.data, space, id);
    assert.deepEqual([...m], [...p]);
    assert(['mac', 'phone'].includes(m.get('A1')!), `one of the two writes wins, got ${m.get('A1')}`);

    // Online: both write before either hears from the other.
    await Promise.all([
      setCell(mac.data, space, id, 'C5', '10'),
      setCell(phone.data, space, id, 'C5', '20'),
    ]);
    await net.converge(sheets);
    const c5 = (await readCells(mac.data, space, id)).get('C5');
    assert(c5 === '10' || c5 === '20');
    assert.equal((await readCells(phone.data, space, id)).get('C5'), c5);
    assert.equal(await total(mac, space, id, 'C5'), await total(phone, space, id, 'C5'));
  } finally {
    await net.close();
  }
});

test('a chart range set on one device and a chart kind on the other both survive', async () => {
  const net = await createReplicas({ names: ['mac', 'phone'] });
  try {
    const [mac, phone] = net.workspaces;
    const space = net.space!;
    const id = await createSheet(mac.data, space, SAMPLE);
    await net.converge(sheets);
    net.offline(phone);
    await setChart(mac.data, space, id, { range: 'A1:B3' });
    await setChart(phone.data, space, id, { kind: 'line' });
    net.online(phone);
    await net.converge(sheets);
    for (const w of [mac, phone])
      assert.deepEqual((await readSheet(w.data, space, id))!.chart, { range: 'A1:B3', kind: 'line' });
  } finally {
    await net.close();
  }
});

test('a form submission delivered twice gives one row on both devices', async () => {
  const net = await createReplicas({ names: ['mac', 'phone'] });
  try {
    const [mac, phone] = net.workspaces;
    const space = net.space!;
    await seedForm(phone.data, space, 'rsvp', 'Party RSVP', { q1: 'Name', q2: 'Dishes' });
    await net.converge({ prefix: 'forms.' });

    // The Mac keeps a table the way the screen does: rebuilt on open, then
    // per-document `data_changed` and `forms.response` events.
    let rows: ReadonlyMap<string, FormResponse> = (await loadForms(mac.data, space)).responses;
    let changes = 0;
    const off = mac.onEvent((e) => {
      if (e.type !== 'data_changed' || typeof e.doc_id !== 'string') return;
      if (!e.doc_id.startsWith(RESPONSE_PREFIX)) return;
      changes++;
      void readResponse(mac.data, space, e.doc_id.slice(RESPONSE_PREFIX.length)).then((r) => {
        if (r) rows = upsertResponse(rows, r);
      });
    });
    const offIntegration = mac.onIntegration((e) => {
      const r = responseFromEvent(e);
      if (r) rows = upsertResponse(rows, r);
    });

    // The phone submits offline, then submits the same ID again (a retry).
    net.offline(phone);
    const answers = { q1: 'Ada', q2: ['Salad', 'Pie'] };
    await seedResponse(phone.data, space, 'sub-1', 'rsvp', answers);
    await seedResponse(phone.data, space, 'sub-1', 'rsvp', answers);
    net.online(phone);
    await net.converge({ prefix: 'forms.' });
    await net.waitFor(() => rows.size === 1 && changes > 0, 'mac sees the response');

    // Replays: the in-process event twice, the document rewritten on the Mac,
    // and a second delivery from the phone.
    const event: Integration = { v: 1, type: 'forms.response', formId: 'rsvp', version: 1, submissionId: 'sub-1', answers };
    mac.publish(event);
    mac.publish(event);
    await seedResponse(mac.data, space, 'sub-1', 'rsvp', answers);
    await seedResponse(phone.data, space, 'sub-1', 'rsvp', answers);
    await net.converge({ prefix: 'forms.' });
    await net.settle();
    off();
    offIntegration();

    assert.equal(rows.size, 1);
    assert.equal(rows.get('sub-1')!.source, 'document');
    for (const w of [mac, phone]) {
      const { forms, responses } = await loadForms(w.data, space);
      const t = buildTable('rsvp', forms.get('rsvp'), responses.values());
      assert.deepEqual(t.columns.map((c) => c.title), ['Name', 'Dishes']);
      assert.deepEqual(t.rows.map((r) => [r.submissionId, ...r.cells]), [['sub-1', 'Ada', 'Salad, Pie']]);
    }
    assert.deepEqual(
      buildTable('rsvp', null, rows.values()).rows.map((r) => r.cells),
      [['Ada', 'Salad, Pie']],
    );
    // Sheets wrote no forms documents of its own beyond what the test seeded.
    assert.deepEqual(
      (await mac.data.listDocs(space)).filter((d) => d.startsWith('forms.')).sort(),
      ['forms.form.rsvp', 'forms.response.sub-1'],
    );
  } finally {
    await net.close();
  }
});

test('the sheet and its total persist across a durable restart', async () => {
  const net = await createReplicas({ names: ['mac', 'phone'], durable: true });
  try {
    const [mac] = net.workspaces;
    const space = net.space!;
    const id = await createSheet(mac.data, space, SAMPLE);
    await setCell(mac.data, space, id, 'B5', '45');
    await net.converge(sheets);
    net.offline(1);
    const phone = await net.restart(1);
    assert.equal(phone.snapshot().space, space);
    assert.equal(await total(phone, space, id), '600');
    await setCell(phone.data, space, id, 'B4', '100');
    const mac2 = await net.restart(0);
    assert.equal((await readSheet(mac2.data, space, id))!.title, 'Trip budget');
    assert.equal(await total(mac2, space, id), '600');
    net.online(1);
    await net.converge(sheets);
    assert.equal(await total(mac2, space, id), '605');
    assert.equal(await total(phone, space, id), '605');
  } finally {
    await net.close();
  }
});

// Catch-up after a separation sends the region's whole history (overwritten
// values included), capped at 32 KiB in a group. `docSize` reports the
// compacted size, so it does not show how close a region is. These two tests
// write without a device roster, so no generation maintenance runs: they pin
// the SDK limit that rollover.test.ts shows the rollover working around.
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

test('a full region of maximum-size cells plus rewrites reaches a device that was away', async () => {
  const net = await createReplicas({ count: 3, names: ['mac', 'phone', 'tablet'] });
  try {
    const [mac, phone, tablet] = net.workspaces;
    const space = net.space!;
    net.offline(tablet);
    const id = await createSheet(mac.data, space);
    // Region 0-0 is A1:E10. All 50 cells at the 256-byte limit, with content
    // that does not compress, then 30 more 256-byte rewrites of A1.
    const noise = noiseFrom(1);
    const cells: Record<string, string> = {};
    for (let r = 1; r <= 10; r++) for (let c = 0; c < 5; c++) cells[colName(c) + r] = noise(256);
    await setCells(mac.data, space, id, cells);
    for (let i = 0; i < 30; i++) await setCell(mac.data, space, id, 'A1', noise(256));
    const doc = regionDocId(id, regionOf(parseAddr('A1')!));
    console.log(`region 0-0 compacted docSize: ${await mac.data.docSize(space, doc)} bytes`);
    await net.converge(sheets);
    const got = await readCells(phone.data, space, id);
    assert.equal(got.size, 50);
    net.online(tablet);
    await net.converge(sheets);
    assert.deepEqual([...(await readCells(tablet.data, space, id))].sort(), [...got].sort());
  } finally {
    await net.close();
  }
});

test('control, without maintenance: a region with more than 32 KiB of history is reported unsyncable to a device that was away', async () => {
  const net = await createReplicas({ count: 3, names: ['mac', 'phone', 'tablet'], timeoutMs: 3000 });
  try {
    const [mac, phone, tablet] = net.workspaces;
    const space = net.space!;
    net.offline(tablet);
    const id = await createSheet(mac.data, space, { cells: { B2: '1' } });
    const doc = regionDocId(id, { br: 0, bc: 0 });
    const reported: number[] = [];
    for (const w of [mac, phone])
      w.onEvent((e) => {
        if (e.type === 'data_doc_unsyncable' && e.doc_id === doc) reported.push(Number(e.bytes));
      });
    const noise = noiseFrom(2);
    for (let i = 0; i < 140; i++) await setCell(mac.data, space, id, 'A1', noise(256));
    // Peers that were connected throughout received every change as it happened.
    await net.converge(sheets);
    assert.equal((await readCells(phone.data, space, id)).get('B2'), '1');
    net.online(tablet);
    await net.waitFor(() => reported.length > 0, 'data_doc_unsyncable for the region');
    console.log(`unsyncable region history: ${reported[0]} bytes (compacted ${await mac.data.docSize(space, doc)})`);
    assert(reported[0] > 32 * 1024);
    assert.equal((await readCells(tablet.data, space, id)).size, 0, 'the away device never gets the region');
    // Other regions of the same sheet still reach it.
    await setCell(mac.data, space, id, 'Z100', 'elsewhere');
    await net.waitFor(async () => (await readCells(tablet.data, space, id)).get('Z100') === 'elsewhere', 'other region');
  } finally {
    await net.close();
  }
});

test('a device away for the whole session catches up on every region', async () => {
  const net = await createReplicas({ count: 3, names: ['mac', 'phone', 'tablet'] });
  try {
    const [mac, phone, tablet] = net.workspaces;
    const space = net.space!;
    net.offline(tablet);
    const id = await createSheet(mac.data, space, { title: 'Big' });
    const a: Record<string, string> = {},
      b: Record<string, string> = {};
    for (let r = 1; r <= 100; r += 3)
      for (let c = 0; c < 26; c += 2) (c % 4 ? a : b)[colName(c) + r] = String(r * c);
    await setCells(mac.data, space, id, a);
    await setCells(phone.data, space, id, b);
    await setCell(phone.data, space, id, 'Z100', '=SUM(A1:Y99)');
    await net.converge(sheets);
    net.online(tablet);
    await net.converge(sheets);
    const want = await total(mac, space, id, 'Z100');
    assert.equal(await total(tablet, space, id, 'Z100'), want);
    assert.equal(await total(phone, space, id, 'Z100'), want);
    assert.equal((await readCells(tablet.data, space, id)).size, Object.keys(a).length + Object.keys(b).length + 1);
  } finally {
    await net.close();
  }
});
