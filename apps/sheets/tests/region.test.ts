// Region generations: pure logic and the in-memory fixture (createTestWorkspace:
// one device, no networking, merging or persistence). Two devices sharing one
// fixture store are simulated by writing with two device addresses, which is
// what the generation logic distinguishes; the real merge is covered in
// rollover.test.ts.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createTestWorkspace } from '@suite/workspace/testing';
import { listDocsByPrefix } from '@suite/workspace';
import {
  ackOf,
  beats,
  currentGen,
  decodeEntry,
  deviceTag,
  encodeEntry,
  estimateBytes,
  maintainRegion,
  maintainSheet,
  nextStamp,
  ownerMap,
  parseControl,
  parseDoc,
  slotReleased,
  winners,
  ZERO_STAMP,
  type Control,
} from '../shared/region';
import { regionDocId, sheetDocId } from '../shared/grid';
import { createSheet, readCells, readRegion, readSheet, setCell, setCells, SAMPLE } from '../shared/store';
import { evaluateSheet, formatValue } from '../shared/formula';

const R = { br: 0, bc: 0 };

test('stamps are fixed width, ordered by time and always after the stamp they replace', () => {
  const a = nextStamp(null, 1_700_000_000_000, () => 0.5);
  assert.equal(a.length, 13);
  const b = nextStamp(a, 1_700_000_000_001, () => 0);
  assert(b > a);
  // A device whose clock is behind still writes after what it saw.
  const c = nextStamp(b, 1_600_000_000_000, () => 0);
  assert(c > b);
  assert.equal(parseInt(c.slice(0, 9), 36), 1_700_000_000_002);
  assert(nextStamp(null, Date.now()) > ZERO_STAMP);
});

test('entries round-trip, including colons and an empty (cleared) value', () => {
  const s = nextStamp(null, 1_700_000_000_000);
  for (const raw of ['', '12', '=SUM(A1:B5)', 'a:b:c', 'é'.repeat(128)]) {
    const e = decodeEntry(encodeEntry(s, 1234, raw))!;
    assert.deepEqual(e, { stamp: s, total: 1234, raw });
  }
  assert.equal(decodeEntry('nope'), null);
  assert.equal(decodeEntry(5), null);
  assert.equal(decodeEntry(encodeEntry(s, 1, 'x'.repeat(257))), null, 'over the cell limit');
  assert.equal(deviceTag('mac-address'), deviceTag('mac-address'));
  assert.notEqual(deviceTag('mac-address'), deviceTag('phone-address'));
  assert.match(ownerMap('x'), /^w_[0-9a-z]{7}$/);
});

test('the greatest stamp wins across owners and documents; legacy cells lose to any stamp', () => {
  const s1 = nextStamp(null, 1_000),
    s2 = nextStamp(s1, 2_000),
    s3 = nextStamp(s2, 3_000);
  const a = parseDoc('a', 'a', R, {
    cells: { A1: 'legacy', B1: 'legacy only', Z9: 'outside', b1: 'not canonical' },
    w_mac: { A1: encodeEntry(s1, 1, 'mac'), C1: encodeEntry(s3, 2, '') },
  });
  const b = parseDoc('b', 'b', R, {
    w_phone: { A1: encodeEntry(s2, 1, 'phone'), C1: encodeEntry(s2, 2, 'cleared later'), F1: encodeEntry(s1, 3, 'x') },
  });
  const win = winners([a, b]);
  assert.equal(win.get('A1')!.raw, 'phone');
  assert.equal(win.get('B1')!.stamp, ZERO_STAMP);
  assert.equal(win.get('C1')!.raw, '', 'a newer clear hides an older value in another document');
  assert(!win.has('Z9') && !win.has('b1') && !win.has('F1'), 'keys outside the region are ignored');
  // Ties resolve the same way on every device.
  assert(beats({ stamp: s1, raw: 'b' }, { stamp: s1, raw: 'a' }));
  assert(!beats({ stamp: s1, raw: 'a' }, { stamp: s1, raw: 'b' }));
  const sorted = (m: Map<string, unknown>) => [...m].sort(([x], [y]) => (x < y ? -1 : 1));
  assert.deepEqual(sorted(winners([b, a])), sorted(win), 'order of documents does not matter');
});

test('generations: current slot, acknowledgements and release', () => {
  const c: Control = { gens: {}, acks: {} };
  assert.deepEqual(currentGen(c, R), { slot: 'a', gen: 0 });
  assert(slotReleased(c, R, ['x', 'y']), 'slot b was never used');
  c.gens['0-0.b'] = 1;
  assert.deepEqual(currentGen(c, R), { slot: 'b', gen: 1 });
  c.acks[`0-0@x`] = 'b1';
  assert.deepEqual(ackOf(c, R, 'y'), { slot: 'a', gen: 0 }, 'no acknowledgement means a0');
  assert(!slotReleased(c, R, ['x', 'y']), 'y may still write slot a');
  c.acks[`0-0@y`] = 'b1';
  assert(slotReleased(c, R, ['x', 'y']));
  c.gens['0-0.a'] = 2;
  assert.deepEqual(currentGen(c, R), { slot: 'a', gen: 2 });
  assert(!slotReleased(c, R, ['x', 'y']));
  assert.deepEqual(parseControl({ gens: { '0-0.a': 2, bad: 'x' }, acks: { '0-0@x': 'c9', '0-0@y': 'a2' } }), {
    gens: { '0-0.a': 2 },
    acks: { '0-0@y': 'a2' },
  });
});

test('one device: many rewrites roll a region over between its two slots and keep every cell', async () => {
  const w = await createTestWorkspace();
  try {
    const space = w.snapshot().space!;
    const address = w.snapshot().address;
    const ctx = { address, devices: [address], rolloverBytes: 4096 };
    const id = await createSheet(w.data, space, SAMPLE, ctx);
    const want = await readCells(w.data, space, id);
    const sizes: number[] = [];
    const gen = async () => currentGen((await readSheet(w.data, space, id))!.control, R).gen;
    for (let i = 0; i < 300; i++) {
      // Each write with a device roster maintains its region, as the screens do.
      await setCell(w.data, space, id, 'C1', `${i}`, ctx);
      const [r] = await maintainSheet(w.data, space, id, ctx);
      if (r.bytes !== null) sizes.push(r.bytes);
    }
    const rollovers = await gen();
    want.set('C1', '299');
    assert(rollovers >= 3, `rolled over ${rollovers} times`);
    assert(Math.max(...sizes) < 4096 + 1024, `estimated history stayed bounded (max ${Math.max(...sizes)})`);
    assert.deepEqual(new Map([...(await readCells(w.data, space, id))].sort()), new Map([...want].sort()));
    assert.equal(formatValue(evaluateSheet(await readCells(w.data, space, id)).get('B7')!), '585');
    // A single device releases the slot it left at once: one document per region.
    const docs = await listDocsByPrefix(w.data, space, `sheets.region.${id}.`);
    assert.equal(docs.length, 1);
    const meta = (await readSheet(w.data, space, id))!;
    const cur = currentGen(meta.control, R);
    assert.equal(docs[0], regionDocId(id, R, cur.slot));
    assert.equal(cur.gen, rollovers);
    // The current document alone holds every live cell of the region.
    assert.deepEqual(new Map([...(await readRegion(w.data, space, docs[0]))].sort()), new Map([...want].sort()));
  } finally {
    await w.close();
  }
});

test('a late edit to the old slot is re-applied to the current one by stamp, and the old slot waits for every device', async () => {
  const w = await createTestWorkspace();
  try {
    const space = w.snapshot().space!;
    const mac = { address: 'mac', devices: ['mac', 'phone'], rolloverBytes: 2048 };
    const phone = { address: 'phone', devices: ['mac', 'phone'] };
    const id = await createSheet(w.data, space, { cells: { A1: 'start', A2: 'keep', A3: 'old' } }, mac);
    const a = regionDocId(id, R, 'a'),
      b = regionDocId(id, R, 'b');
    // The phone saw A3 before going away.
    const before = parseDoc(a, 'a', R, await w.data.docJson(space, a));
    const seenA3 = winners([before]).get('A3')!.stamp;
    let rolled = false;
    for (let i = 0; i < 400 && !rolled; i++) {
      await setCell(w.data, space, id, 'B1', `${i}`, { address: 'mac' });
      rolled = !!(await maintainRegion(w.data, space, id, R, mac)).rolledOver;
    }
    assert(rolled, 'the region rolled over to slot b');
    assert.deepEqual(currentGen((await readSheet(w.data, space, id))!.control, R), { slot: 'b', gen: 1 });
    assert((await w.data.listDocs(space)).includes(a), 'slot a stays: the phone has not acknowledged');

    // Then the Mac clears A2 and rewrites A3 in slot b.
    await setCell(w.data, space, id, 'A2', '', { address: 'mac' });
    await setCell(w.data, space, id, 'A3', 'mac newer', { address: 'mac' });
    // The phone, unaware of the rollover, writes slot a in its own map: a new
    // cell, a new value for A1, and an A3 edit stamped before the Mac's.
    const t = (value: string) => ({ kind: 'text' as const, value });
    const own = ownerMap('phone');
    await w.data.mapSet(space, a, own, 'C3', t(encodeEntry(nextStamp(null), 10, 'phone cell')));
    await w.data.mapSet(space, a, own, 'A1', t(encodeEntry(nextStamp(null, Date.now() + 60_000), 20, 'phone later')));
    await w.data.mapSet(space, a, own, 'A3', t(encodeEntry(nextStamp(seenA3, 0), 30, 'phone older')));
    await w.data.flush(space, a);

    // The phone hears of the rollover: it forwards its slot a entries and acknowledges.
    const r = await maintainRegion(w.data, space, id, R, phone);
    assert(r.forwarded >= 2);
    assert.equal(r.acknowledged, 'b1');
    // With that, every device has acknowledged b1, so slot a goes.
    assert.deepEqual(r.removed, [a]);
    assert(!(await w.data.listDocs(space)).includes(a));
    const cur = await readRegion(w.data, space, b);
    assert.equal(cur.get('C3'), 'phone cell');
    assert.equal(cur.get('A1'), 'phone later');
    assert.equal(cur.get('A3'), 'mac newer', 'the older late edit loses');
    assert(!cur.has('A2'), 'the clear survives');
    assert.deepEqual(new Map([...(await readCells(w.data, space, id))].sort()), new Map([...cur].sort()));

    assert.equal((await readCells(w.data, space, id)).get('C3'), 'phone cell');
    assert.deepEqual(ackOf((await readSheet(w.data, space, id))!.control, R, deviceTag('phone')), {
      slot: 'b',
      gen: 1,
    });
  } finally {
    await w.close();
  }
});

test('a region rolls over only once while another device has not acknowledged', async () => {
  const w = await createTestWorkspace();
  try {
    const space = w.snapshot().space!;
    const mac = { address: 'mac', devices: ['mac', 'away'], rolloverBytes: 2048 };
    const id = await createSheet(w.data, space, { cells: { A1: '1' } }, mac);
    for (let i = 0; i < 400; i++) await setCell(w.data, space, id, 'A1', `${i}`, mac);
    assert.deepEqual(currentGen((await readSheet(w.data, space, id))!.control, R), { slot: 'b', gen: 1 });
    const docs = await listDocsByPrefix(w.data, space, `sheets.region.${id}.`);
    assert.deepEqual(docs, [regionDocId(id, R, 'a'), regionDocId(id, R, 'b')]);
    // The away device returns and acknowledges, which releases slot a; the Mac can roll over again.
    const back = await maintainRegion(w.data, space, id, R, { address: 'away', devices: ['mac', 'away'] });
    assert.deepEqual(back.removed, [regionDocId(id, R, 'a')]);
    const r = await maintainRegion(w.data, space, id, R, mac);
    assert.equal(r.rolledOver, regionDocId(id, R, 'a'), 'slot a is reused for generation 2');
    assert.deepEqual(currentGen((await readSheet(w.data, space, id))!.control, R), { slot: 'a', gen: 2 });
    assert.equal((await readCells(w.data, space, id)).get('A1'), '399');
  } finally {
    await w.close();
  }
});

test('without a device roster nothing is rolled over or removed, and the estimate grows with writes', async () => {
  const w = await createTestWorkspace();
  try {
    const space = w.snapshot().space!;
    const id = await createSheet(w.data, space);
    await setCells(w.data, space, id, { A1: '1', B2: '2' });
    const doc = regionDocId(id, R);
    const size = async () => estimateBytes(parseDoc(doc, 'a', R, await w.data.docJson(space, doc)));
    const first = await size();
    for (let i = 0; i < 50; i++) await setCell(w.data, space, id, 'A1', `${i}`);
    assert(await size() > first + 50 * 20);
    assert.deepEqual(await maintainSheet(w.data, space, id, {}), [
      { forwarded: 0, pruned: 0, acknowledged: null, removed: [], rolledOver: null, bytes: null, exact: false },
    ]);
    assert.equal((await w.data.docJson(space, sheetDocId(id)) as Record<string, unknown>).acks, undefined);
  } finally {
    await w.close();
  }
});

test('a roster that does not list this device is treated as not loaded: no removal or rollover', async () => {
  const w = await createTestWorkspace();
  try {
    const space = w.snapshot().space!;
    const ctx = { address: 'mac', devices: [] as string[], rolloverBytes: 1024 };
    const id = await createSheet(w.data, space, { cells: { A1: '1' } }, ctx);
    for (let i = 0; i < 200; i++) await setCell(w.data, space, id, 'A1', `${i}`, ctx);
    const r = await maintainRegion(w.data, space, id, R, ctx);
    assert.equal(r.rolledOver, null);
    assert.equal(r.acknowledged, null, 'already acknowledged a0 on the first write');
    assert.deepEqual(currentGen((await readSheet(w.data, space, id))!.control, R), { slot: 'a', gen: 0 });
  } finally {
    await w.close();
  }
});
