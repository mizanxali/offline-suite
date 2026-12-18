// In-memory fixture tests (createTestWorkspace). The fixture has no
// networking, conflict resolution or real persistence; see sync.test.ts for
// real SDK replicas.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createTestWorkspace } from '@suite/workspace/testing';
import {
  createPlace,
  createRoute,
  editText,
  listPlaces,
  listRoutes,
  movePlace,
  readPlace,
  readRoute,
  rebase,
  removeAnnotation,
  setPlaceColor,
  setStarred,
} from '../shared/places';
import { byRecent, parsePlace, parseRoute, placeDoc, placeTitle } from '../shared/schema';
import { textEdit } from '@suite/workspace';

const pos = { lat: 37.7955, lon: -122.3937 };

test('a dropped pin stores its position, title and note in separate fields', async () => {
  const w = await createTestWorkspace();
  try {
    const space = w.snapshot().space!;
    const doc = await createPlace(w.data, space, { pos, title: '  Ferry Building  ', note: 'Meet here', by: 'mac' });
    const place = (await readPlace(w.data, space, doc))!;
    assert.deepEqual(place.pos, pos);
    assert.equal(place.title, 'Ferry Building');
    assert.equal(place.note, 'Meet here');
    assert.equal(place.color, 'teal');
    assert.equal(place.by, 'mac');
    assert.equal(place.version, 1);
    assert.equal(placeTitle({ ...place, title: ' ' }), 'Dropped pin');

    await movePlace(w.data, space, doc, { lat: 37.8, lon: -122.4 });
    await setPlaceColor(w.data, space, doc, 'red');
    await setStarred(w.data, space, doc, true);
    const moved = (await readPlace(w.data, space, doc))!;
    assert.deepEqual(moved.pos, { lat: 37.8, lon: -122.4 });
    assert.equal(moved.color, 'red');
    assert.equal(moved.starred, true);
    assert.ok(moved.edited >= moved.created);
  } finally {
    await w.close();
  }
});

test('title edits rebase over a concurrent change and respect the length limit', async () => {
  const w = await createTestWorkspace();
  try {
    const space = w.snapshot().space!;
    const doc = await createPlace(w.data, space, { pos, title: 'Pier' });
    // Another device appended while this screen still showed "Pier".
    await w.data.textInsert(space, doc, 'title', 4, ' 39');
    assert.equal(await editText(w.data, space, doc, 'title', 'Pier', 'Old Pier'), 'Old Pier 39');
    const long = 'x'.repeat(500);
    assert.equal((await editText(w.data, space, doc, 'title', 'Old Pier 39', long)).length, 120);
  } finally {
    await w.close();
  }
  assert.deepEqual(rebase(textEdit('abc', 'abXc'), textEdit('abc', 'Zabc')), { start: 3, remove: 0 });
});

test('places list newest first with starred ones ahead, and removal is replicated', async () => {
  const w = await createTestWorkspace();
  try {
    const space = w.snapshot().space!;
    const a = await createPlace(w.data, space, { pos, title: 'A' });
    await new Promise((r) => setTimeout(r, 5));
    const b = await createPlace(w.data, space, { pos, title: 'B' });
    await new Promise((r) => setTimeout(r, 5));
    const c = await createPlace(w.data, space, { pos, title: 'C', starred: true });
    const order = (await listPlaces(w.data, space)).sort(byRecent).map((p) => p.doc);
    assert.deepEqual(order, [c, b, a]);
    await removeAnnotation(w.data, space, b);
    assert.deepEqual((await listPlaces(w.data, space)).map((p) => p.doc).sort(), [a, c].sort());
    // Removing again, or something never created, is harmless.
    await removeAnnotation(w.data, space, b);
    await removeAnnotation(w.data, space, placeDoc('never'));
  } finally {
    await w.close();
  }
});

test('a route stores its whole line as one value', async () => {
  const w = await createTestWorkspace();
  try {
    const space = w.snapshot().space!;
    const line = [pos, { lat: 37.79, lon: -122.4 }, { lat: 37.788, lon: -122.4075 }];
    const doc = await createRoute(w.data, space, { line, meters: 1234.4, mode: 'walk', title: 'To Union Square' });
    const route = (await readRoute(w.data, space, doc))!;
    assert.deepEqual(route.line, line);
    assert.equal(route.meters, 1234);
    assert.equal(route.mode, 'walk');
    assert.equal(route.title, 'To Union Square');
    assert.equal((await listRoutes(w.data, space)).length, 1);
    await assert.rejects(createRoute(w.data, space, { line: [pos], meters: 0, mode: 'line' }));
  } finally {
    await w.close();
  }
});

test('parsers skip records without a usable position or line and default unknown fields', () => {
  assert.equal(parsePlace('maps.place.x', { meta: { pos: 'nowhere' } }), null);
  assert.equal(parsePlace('keep.note.x', { meta: { pos: '1,2' } }), null);
  const p = parsePlace('maps.place.x', { meta: { pos: '1.5,2.5', color: 'plaid', starred: 'yes' }, title: 7 })!;
  assert.deepEqual([p.color, p.starred, p.title, p.poi], ['teal', false, '', null]);
  assert.equal(parseRoute('maps.route.x', { meta: { line: '??' } }), null);
  assert.equal(parseRoute('maps.route.x', { meta: {} }), null);
});
