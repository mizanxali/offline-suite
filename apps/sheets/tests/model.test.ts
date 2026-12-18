// In-memory fixture tests (createTestWorkspace: one device, no networking,
// merging or persistence) plus pure region and chart tests.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createTestWorkspace } from '@suite/workspace/testing';
import { listDocsByPrefix } from '@suite/workspace';
import {
  addrKey,
  colIndex,
  colName,
  COLS,
  parseAddr,
  parseRange,
  parseRegionDoc,
  rangeText,
  regionCount,
  regionDocId,
  regionOf,
  REGION_COLS,
  REGION_ROWS,
  ROWS,
  sheetIdOf,
} from '../shared/grid';
import {
  createSheet,
  linkForm,
  listSheets,
  readCells,
  readRegion,
  readSheet,
  renameSheet,
  SAMPLE,
  setCell,
  setCells,
  setChart,
} from '../shared/store';
import { evaluateSheet, formatValue } from '../shared/formula';
import { chartData, layoutChart, niceTicks } from '../shared/chart';

test('addresses and columns round-trip', () => {
  assert.equal(colName(0), 'A');
  assert.equal(colName(25), 'Z');
  assert.equal(colName(26), 'AA');
  assert.equal(colIndex('aa'), 26);
  for (let r = 0; r < ROWS; r += 7)
    for (let c = 0; c < COLS; c++) assert.deepEqual(parseAddr(addrKey({ r, c })), { r, c });
  assert.deepEqual(parseRange('b5:a1'), { r0: 0, c0: 0, r1: 4, c1: 1 });
  assert.equal(rangeText(parseRange('C3')!), 'C3');
  assert.equal(parseRange('A1:A101'), null);
  assert.equal(parseRange('A1:B2:C3'), null);
});

test('every cell maps to exactly one region and region names round-trip', () => {
  const seen = new Map<string, number>();
  for (let r = 0; r < ROWS; r++)
    for (let c = 0; c < COLS; c++) {
      const doc = regionDocId('abcd1234', regionOf({ r, c }));
      seen.set(doc, (seen.get(doc) ?? 0) + 1);
      const parsed = parseRegionDoc(doc)!;
      assert.deepEqual(parsed, { sheetId: 'abcd1234', ...regionOf({ r, c }), slot: 'a' });
      assert.deepEqual(parseRegionDoc(regionDocId('abcd1234', regionOf({ r, c }), 'b')), {
        ...parsed,
        slot: 'b',
      });
    }
  assert.equal(seen.size, regionCount());
  assert.equal(seen.size, 60);
  assert(Math.max(...seen.values()) <= REGION_ROWS * REGION_COLS);
  assert.equal(regionDocId('abcd1234', regionOf(parseAddr('G23')!)), 'sheets.region.abcd1234.2-1');
  assert.equal(parseRegionDoc('sheets.region.abcd1234.10-0'), null, 'row block past the sheet');
  assert.equal(parseRegionDoc('sheets.region.ab.cd.0-0'), null);
  assert.equal(regionDocId('abcd1234', { br: 2, bc: 1 }, 'b'), 'sheets.region.abcd1234.2-1.b');
  assert.equal(parseRegionDoc('sheets.region.abcd1234.0-0.c'), null);
  assert.equal(sheetIdOf('sheets.region.abcd1234.0-0.b'), 'abcd1234');
  assert.equal(sheetIdOf('sheets.sheet.abcd1234'), 'abcd1234');
  assert.equal(sheetIdOf('sheets.region.abcd1234.0-0'), 'abcd1234');
  assert.throws(() => regionDocId('Bad.Id', { br: 0, bc: 0 }));
});

test('cells are written to their own region documents with one key each', async () => {
  const w = await createTestWorkspace();
  try {
    const space = w.snapshot().space!;
    const id = await createSheet(w.data, space, { title: 'Grid' });
    await setCells(w.data, space, id, { A1: '1', E10: '2', F1: '3', A11: '4', Z100: '=A1+F1' });
    const docs = await listDocsByPrefix(w.data, space, `sheets.region.${id}.`);
    assert.deepEqual(docs, [
      `sheets.region.${id}.0-0`,
      `sheets.region.${id}.0-1`,
      `sheets.region.${id}.1-0`,
      `sheets.region.${id}.9-5`,
    ]);
    const first = (await w.data.docJson(space, docs[0])) as Record<string, Record<string, unknown>>;
    // One stamped entry per cell in this device's own map.
    const owners = Object.keys(first).filter((k) => k.startsWith('w_'));
    assert.equal(owners.length, 1);
    assert.deepEqual(Object.keys(first[owners[0]]).sort(), ['A1', 'E10']);
    assert.match(String(first[owners[0]].A1), /^[0-9a-z]{13}[0-9a-z]+:1$/);
    assert.deepEqual(first.meta, { v: 2, sheet: id });
    const cells = await readCells(w.data, space, id);
    assert.equal(cells.size, 5);
    assert.equal(formatValue(evaluateSheet(cells).get('Z100')!), '4');

    // Clearing hides the cell; clearing in a region never held creates nothing.
    await setCell(w.data, space, id, 'E10', '');
    assert.deepEqual(await readRegion(w.data, space, docs[0]), new Map([['A1', '1']]));
    assert.equal(await setCell(w.data, space, id, 'M50', ''), null);
    assert.equal((await listDocsByPrefix(w.data, space, `sheets.region.${id}.`)).length, 4);

    await assert.rejects(setCell(w.data, space, id, 'AA1', 'x'), /Invalid cell/);
    await assert.rejects(setCell(w.data, space, id, 'a1', 'x'), /Invalid cell/);
    await assert.rejects(setCell(w.data, space, id, 'B2', 'é'.repeat(129)), /256 bytes/);
    assert.equal(await setCell(w.data, space, id, 'B2', 'x'.repeat(256)), docs[0]);
  } finally {
    await w.close();
  }
});

test('a region ignores keys that do not belong to it', async () => {
  const w = await createTestWorkspace();
  try {
    const space = w.snapshot().space!;
    const id = await createSheet(w.data, space);
    const doc = regionDocId(id, { br: 0, bc: 0 });
    const t = (value: string) => ({ kind: 'text' as const, value });
    await w.data.mapSet(space, doc, 'cells', 'A1', t('ok'));
    await w.data.mapSet(space, doc, 'cells', 'Z99', t('wrong region'));
    await w.data.mapSet(space, doc, 'cells', 'b2', t('not canonical'));
    await w.data.mapSet(space, doc, 'cells', 'C3', { kind: 'int', value: 5 });
    assert.deepEqual([...(await readRegion(w.data, space, doc))], [['A1', 'ok']]);
  } finally {
    await w.close();
  }
});

test('sheet metadata, chart settings, form link and listing', async () => {
  const w = await createTestWorkspace();
  try {
    const space = w.snapshot().space!;
    const id = await createSheet(w.data, space, SAMPLE);
    let meta = (await readSheet(w.data, space, id))!;
    assert.equal(meta.title, 'Trip budget');
    assert.deepEqual(meta.chart, { range: 'A1:B5', kind: 'bar' });
    assert.equal(meta.form, null);
    await setChart(w.data, space, id, { kind: 'line' });
    await setChart(w.data, space, id, { range: 'a1:b4' });
    await assert.rejects(setChart(w.data, space, id, { range: 'A1:B500' }));
    await linkForm(w.data, space, id, 'attendance');
    await renameSheet(w.data, space, id, '  Holiday ');
    meta = (await readSheet(w.data, space, id))!;
    assert.deepEqual(meta.chart, { range: 'A1:B4', kind: 'line' });
    assert.equal(meta.form, 'attendance');
    assert.equal(meta.title, 'Holiday');
    await linkForm(w.data, space, id, null);
    assert.equal((await readSheet(w.data, space, id))!.form, null);

    const values = evaluateSheet(await readCells(w.data, space, id));
    assert.equal(formatValue(values.get('B7')!), '585');
    assert.equal(formatValue(values.get('B8')!), '146.25');

    assert.deepEqual((await listSheets(w.data, space)).map((s) => s.id), [id]);
    assert.equal(await readSheet(w.data, space, 'zzzz9999'), null);
    assert(!(await w.data.listDocs(space)).includes('sheets.sheet.zzzz9999'), 'no empty copy');
  } finally {
    await w.close();
  }
});

test('chart data: header row, label column, gaps and limits', () => {
  const values = evaluateSheet(SAMPLE.cells);
  const d = chartData(parseRange('A1:B5')!, values);
  assert.deepEqual(d.labels, ['Train', 'Hotel', 'Food', 'Museum']);
  assert.deepEqual(d.series, [{ name: 'Cost', values: [120, 340, 95, 30] }]);
  assert.equal(d.note, null);

  const bare = chartData(parseRange('B2:B5')!, values);
  assert.deepEqual(bare.labels, ['2', '3', '4', '5'], 'row numbers when no label column');
  assert.equal(bare.series[0].name, 'B');

  const gaps = chartData(parseRange('A1:C3')!, evaluateSheet({ A1: 'x', B1: 'P', C1: 'Q', B2: '1', B3: 'n/a', C2: '=1/0', C3: '4' }));
  assert.deepEqual(gaps.series, [
    { name: 'P', values: [1, null] },
    { name: 'Q', values: [null, 4] },
  ]);

  const none = chartData(parseRange('A1:A5')!, values);
  assert.equal(none.series.length, 0);
  assert.match(none.note!, /No numbers in A1:A5/);

  const wide: Record<string, string> = {};
  for (let c = 0; c < 8; c++) wide[colName(c) + '1'] = String(c);
  assert.match(chartData(parseRange('A1:H1')!, evaluateSheet(wide)).note!, /first 5 series/);
});

test('chart layout: bars from zero, line gaps, ticks and redraw on change', () => {
  assert.deepEqual(niceTicks(0, 340), [0, 100, 200, 300, 400]);
  assert.deepEqual(niceTicks(-3, 7), [-4, -2, 0, 2, 4, 6, 8]);
  assert.deepEqual(niceTicks(5, 5), [0, 1, 2, 3, 4, 5]);

  const cells: Record<string, string> = { ...SAMPLE.cells };
  const draw = () => layoutChart(chartData(parseRange('A1:B5')!, evaluateSheet(cells)), 'bar', 400, 220);
  const before = draw();
  assert.equal(before.bars.length, 4);
  for (const b of before.bars) assert(Math.abs(b.y + b.h - before.zeroY) < 1e-6, 'bars stand on zero');
  const hotel = before.bars[1];
  assert(hotel.h > before.bars[0].h);
  cells.B2 = '400';
  const after = draw();
  assert(after.bars[0].h > hotel.h, 'editing a value redraws its bar');

  const line = layoutChart(
    { labels: ['a', 'b', 'c', 'd'], series: [{ name: 's', values: [1, null, 3, 4] }], note: null },
    'line',
    300,
    200,
  );
  assert.equal(line.lines[0].segments.length, 2);
  assert.equal(line.lines[0].dots.length, 3);
  assert.equal(line.bars.length, 0);
  const negative = layoutChart({ labels: ['a'], series: [{ name: 's', values: [-5] }], note: null }, 'bar', 300, 200);
  assert(negative.bars[0].y >= negative.zeroY - 1e-6, 'a negative bar hangs below zero');
});
