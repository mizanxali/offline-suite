// Forms → Sheets table derivation and dedupe. Pure functions plus the
// in-memory fixture (createTestWorkspace) with Forms documents seeded by the
// test, since Sheets never writes them.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createTestWorkspace } from '@suite/workspace/testing';
import type { Integration } from '@suite/contracts';
import {
  buildTable,
  formChoices,
  loadForms,
  parseAnswer,
  parseForm,
  parseResponse,
  readForm,
  readResponse,
  removeResponse,
  responseFromEvent,
  upsertResponse,
  type FormResponse,
} from '../shared/forms';
import { seedForm, seedResponse } from './helpers';

const event = (submissionId: string, answers: Record<string, string | string[]>): Integration => ({
  v: 1,
  type: 'forms.response',
  formId: 'rsvp',
  version: 1,
  submissionId,
  answers,
});

test('table from durable documents: headers, fallback IDs, checkbox answers, order', async () => {
  const w = await createTestWorkspace();
  try {
    const space = w.snapshot().space!;
    await seedForm(w.data, space, 'rsvp', 'Party RSVP', { q1: 'Name', q2: 'Coming?', q10: 'Dishes' });
    await seedResponse(w.data, space, 's-b', 'rsvp', { q1: 'Bo', q2: 'Yes', q10: ['Salad', 'Pie'] }, '2026-12-18T10:05:00Z');
    await seedResponse(w.data, space, 's-a', 'rsvp', { q1: 'Al', q2: 'No', q3: 'late' }, '2026-12-18T10:01:00Z');
    await seedResponse(w.data, space, 'other', 'survey', { x: '1' });
    const { forms, responses } = await loadForms(w.data, space);
    const t = buildTable('rsvp', forms.get('rsvp'), responses.values());
    assert.equal(t.title, 'Party RSVP');
    assert.deepEqual(
      t.columns.map((c) => c.title),
      ['Name', 'Coming?', 'Dishes', 'q3'],
      'natural ID order, then unknown questions by ID',
    );
    assert.deepEqual(
      t.rows.map((r) => [r.submissionId, ...r.cells]),
      [
        ['s-a', 'Al', 'No', '', 'late'],
        ['s-b', 'Bo', 'Yes', 'Salad, Pie', ''],
      ],
    );
    const choices = formChoices(forms, responses);
    assert.deepEqual(
      choices.map((c) => [c.formId, c.title, c.responses, c.present]),
      [
        ['rsvp', 'Party RSVP', 2, true],
        ['survey', 'survey', 1, false],
      ],
    );
    // A form known only from its responses uses question IDs as headers.
    const survey = buildTable('survey', forms.get('survey'), responses.values());
    assert.deepEqual(survey.columns, [{ id: 'x', title: 'x' }]);
  } finally {
    await w.close();
  }
});

test('columns follow the optional questionOrder hint, then question IDs', () => {
  const form = parseForm('f', {
    meta: { v: 1, title: 'F', version: 1 },
    questionTitles: { zq: 'First', aq: 'Second', mq: 'Unordered', bq: 'Tie' },
    questionOrder: { zq: 'V', aq: 'k', bq: 'k' },
  });
  const t = buildTable('f', form, []);
  assert.deepEqual(t.columns.map((c) => c.id), ['zq', 'aq', 'bq', 'mq']);
});

test('replaying one submission never adds a row', () => {
  let rows: ReadonlyMap<string, FormResponse> = new Map();
  const e = responseFromEvent(event('s1', { q1: 'Al', q2: ['A', 'C'] }))!;
  rows = upsertResponse(rows, e);
  const same = upsertResponse(rows, responseFromEvent(event('s1', { q1: 'Al', q2: ['A', 'C'] }))!);
  assert.equal(same, rows, 'an identical replay returns the same map');
  const doc = parseResponse('s1', {
    response: { v: 1, formId: 'rsvp', version: 1, submittedAt: '2026-12-18T10:00:00Z' },
    answers: { q1: 'Al', q2: '["A","C"]' },
  })!;
  rows = upsertResponse(rows, doc);
  rows = upsertResponse(rows, e);
  rows = upsertResponse(rows, doc);
  assert.equal(rows.size, 1);
  assert.equal(rows.get('s1')!.source, 'document', 'a replayed event never replaces the document');
  assert.equal(rows.get('s1')!.submittedAt, '2026-12-18T10:00:00Z');
  const t = buildTable('rsvp', null, rows.values());
  assert.deepEqual(t.rows.map((r) => r.cells), [['Al', 'A, C']]);
  assert.equal(removeResponse(rows, 'nope'), rows);
  assert.equal(removeResponse(rows, 's1').size, 0);
});

test('an event row shows before its document and is replaced by it', () => {
  let rows: ReadonlyMap<string, FormResponse> = new Map();
  rows = upsertResponse(rows, responseFromEvent(event('s9', { q1: 'Cy' }))!);
  assert.equal(buildTable('rsvp', null, rows.values()).rows.length, 1);
  rows = upsertResponse(
    rows,
    parseResponse('s9', { response: { v: 1, formId: 'rsvp', version: 2, submittedAt: 'T' }, answers: { q1: 'Cy' } })!,
  );
  assert.equal(rows.size, 1);
  assert.equal(rows.get('s9')!.version, 2);
});

test('malformed documents and events are ignored', () => {
  assert.equal(parseResponse('x', {}), null);
  assert.equal(parseResponse('x', { response: { v: 2, formId: 'f' } }), null);
  assert.equal(parseResponse('x', { response: { v: 1, formId: 7 } }), null);
  assert.equal(parseResponse('x', { response: { v: 1, formId: 'bad id!' } }), null);
  const partial = parseResponse('x', { response: { v: 1, formId: 'f' }, answers: { a: 5, b: 'ok' } })!;
  assert.deepEqual(partial.answers, { b: 'ok' });
  assert.equal(partial.submittedAt, null);
  assert.equal(responseFromEvent({ ...event('ok', {}), submissionId: 'bad id' } as Integration), null);
  assert.equal(responseFromEvent({ v: 1, type: 'tasks.due', id: 't', title: '', due: null, zone: 'UTC', complete: false }), null);
  assert.deepEqual(parseAnswer('["A","C"]'), ['A', 'C']);
  assert.equal(parseAnswer('[not json'), '[not json');
  assert.equal(parseAnswer('[1,2]'), '[1,2]', 'only string arrays are checkbox answers');
  assert.equal(parseAnswer(4), null);
});

test('reading forms this device does not hold creates no empty copies', async () => {
  const w = await createTestWorkspace();
  try {
    const space = w.snapshot().space!;
    assert.equal(await readForm(w.data, space, 'missing'), null);
    assert.equal(await readResponse(w.data, space, 'missing'), null);
    assert.equal(await readResponse(w.data, space, '../x'), null);
    const { forms, responses } = await loadForms(w.data, space);
    assert.equal(forms.size + responses.size, 0);
    assert.deepEqual(await w.data.listDocs(space), []);
  } finally {
    await w.close();
  }
});

test('the integration event reaches subscribers in process', async () => {
  const w = await createTestWorkspace();
  try {
    let rows: ReadonlyMap<string, FormResponse> = new Map();
    const off = w.onIntegration((e) => {
      const r = responseFromEvent(e);
      if (r) rows = upsertResponse(rows, r);
    });
    w.publish(event('s1', { q1: 'Al' }));
    w.publish(event('s1', { q1: 'Al' }));
    w.publish(event('s2', { q1: 'Bo' }));
    off();
    w.publish(event('s3', { q1: 'late' }));
    assert.deepEqual([...rows.keys()], ['s1', 's2']);
  } finally {
    await w.close();
  }
});
