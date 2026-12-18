// In-memory fixture tests (createTestWorkspace): one device, no networking,
// merging or persistence. Sync, reconnects and restarts are in sync.test.ts.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createTestWorkspace } from '@suite/workspace/testing';
import type { Integration } from '@suite/contracts';
import {
  decodeAnswer,
  encodeAnswer,
  listFormResponses,
  listFormSubmissions,
  readFormSchema,
  responseDoc,
} from '../shared/export';
import {
  AnswerError,
  checkAnswers,
  createForm,
  describeSubmission,
  draftOf,
  draftProblems,
  listForms,
  newQuestion,
  publishForm,
  readForm,
  sampleSurvey,
  submitAndPublish,
  submitResponse,
  summarize,
} from '../shared/forms';
import { parseForm } from '../shared/schema';

async function setup() {
  const w = await createTestWorkspace();
  const space = w.snapshot().space!;
  const doc = await createForm(w.data, space, sampleSurvey(), 'offsite');
  const form = (await readForm(w.data, space, doc))!;
  return { w, space, doc, form };
}
const [DAY, DO, NOTE] = [0, 1, 2];

test('a new form is version 1 with stable question IDs and the pinned meta fields', async () => {
  const { w, space, doc, form } = await setup();
  try {
    assert.equal(doc, 'forms.form.offsite');
    const json = (await w.data.docJson(space, doc)) as Record<string, Record<string, unknown>>;
    assert.equal(json.meta.v, 1);
    assert.equal(json.meta.title, 'Team offsite survey');
    assert.equal(json.meta.version, 1);
    assert.equal((await w.data.mapGet(space, doc, 'meta', 'version'))?.kind, 'int');
    assert.equal((await w.data.mapGet(space, doc, 'meta', 'v'))?.kind, 'int');
    assert.deepEqual(
      form.questions.map((q) => [q.title, q.kind]),
      [
        ['Which day works best?', 'choice'],
        ['What should we do?', 'checkbox'],
        ['Anything else we should know?', 'short'],
      ],
    );
    assert.deepEqual(Object.keys(json.questionTitles).sort(), form.questions.map((q) => q.id).sort());
    assert.deepEqual(form.versions[1].map((q) => q.id), form.questions.map((q) => q.id));
    const schema = await readFormSchema(w.data, space, 'offsite');
    assert.equal(schema.version, 1);
    assert.equal(schema.questionTitles[form.questions[DAY].id], 'Which day works best?');
  } finally {
    await w.close();
  }
});

test('editing questions bumps the version once and keeps removed titles; title-only edits do not', async () => {
  const { w, space, doc, form } = await setup();
  try {
    const removed = form.questions[NOTE];
    // Title only: no version change.
    let r = await publishForm(w.data, space, form, { ...draftOf(form), title: 'Offsite 2027' });
    assert.equal(r.questionsChanged, false);
    let f = (await readForm(w.data, space, doc))!;
    assert.equal(f.version, 1);
    assert.equal(f.title, 'Offsite 2027');

    // Remove one question, add one, rename an option, all in one publish: version 2.
    const draft = draftOf(f);
    draft.questions = draft.questions.filter((q) => q.id !== removed.id);
    draft.questions[DAY].options = ['Friday', 'Saturday'];
    const added = { ...newQuestion('short'), title: 'Dietary needs?' };
    draft.questions.splice(1, 0, added);
    r = await publishForm(w.data, space, f, draft);
    assert.equal(r.version, 2);
    f = (await readForm(w.data, space, doc))!;
    assert.equal(f.version, 2);
    assert.deepEqual(
      f.questions.map((q) => q.title),
      ['Which day works best?', 'Dietary needs?', 'What should we do?'],
    );
    assert.deepEqual(f.removed, [removed.id]);
    assert.equal(f.titles[removed.id], 'Anything else we should know?');
    assert.deepEqual(f.versions[1].length, 3);
    assert.deepEqual(f.versions[2].map((q) => q.title), f.questions.map((q) => q.title));
    const schema = await readFormSchema(w.data, space, 'offsite');
    assert.equal(schema.version, 2);
    assert.equal(schema.questionTitles[removed.id], 'Anything else we should know?');

    // Reorder only is a question change too.
    const d3 = draftOf(f);
    d3.questions.reverse();
    r = await publishForm(w.data, space, f, d3);
    assert.equal(r.version, 3);
    f = (await readForm(w.data, space, doc))!;
    assert.deepEqual(f.questions.map((q) => q.title), [
      'What should we do?',
      'Dietary needs?',
      'Which day works best?',
    ]);

    // Nothing changed: nothing written.
    r = await publishForm(w.data, space, f, draftOf(f));
    assert.equal(r.changed, false);
    assert.equal((await readForm(w.data, space, doc))!.version, 3);

    // A published question cannot change type.
    const bad = draftOf(f);
    bad.questions[0].kind = 'short';
    await assert.rejects(publishForm(w.data, space, f, bad), /cannot change type/);
  } finally {
    await w.close();
  }
});

test('draft problems block publishing', () => {
  const d = sampleSurvey();
  assert.deepEqual(draftProblems(d), []);
  d.questions[0].title = '  ';
  d.questions[1].options = ['', '  '];
  assert.deepEqual(draftProblems(d), ['Question 1 needs a title.', 'Question 2 needs an option.']);
  assert.deepEqual(draftProblems({ title: '', description: '', questions: [] }), [
    'Add at least one question.',
  ]);
});

test('answers encode and decode: checkboxes as JSON string arrays, others as plain text', async () => {
  assert.equal(encodeAnswer('checkbox', ['A', 'C']), '["A","C"]');
  assert.equal(encodeAnswer('choice', 'Yes'), 'Yes');
  assert.deepEqual(decodeAnswer('["A","C"]', 'checkbox'), ['A', 'C']);
  assert.equal(decodeAnswer('["A","C"]', 'short'), '["A","C"]');
  assert.deepEqual(decodeAnswer('["A"]'), ['A']);
  assert.equal(decodeAnswer('plain'), 'plain');
  assert.equal(decodeAnswer('[not json', 'checkbox'), '[not json');
  assert.deepEqual(decodeAnswer('[]', 'checkbox'), []);

  const { w, space, form } = await setup();
  try {
    const [day, todo, note] = form.questions;
    await submitResponse(
      w.data,
      space,
      form,
      { [day.id]: 'Saturday', [todo.id]: ['Karaoke', 'Hiking'], [note.id]: '  Vegetarian  ' },
      's-1',
      '2026-12-18T10:00:00.000Z',
    );
    const doc = responseDoc('s-1');
    const json = (await w.data.docJson(space, doc)) as Record<string, Record<string, unknown>>;
    assert.deepEqual(json.response, {
      v: 1,
      formId: 'offsite',
      version: 1,
      submittedAt: '2026-12-18T10:00:00.000Z',
    });
    // Checkbox answers keep the form's option order.
    assert.deepEqual(json.answers, {
      [day.id]: 'Saturday',
      [todo.id]: '["Hiking","Karaoke"]',
      [note.id]: 'Vegetarian',
    });
    assert.equal((await w.data.mapGet(space, doc, 'response', 'version'))?.kind, 'int');
    const [event] = await listFormResponses(w.data, space, 'offsite');
    assert.deepEqual(event, {
      v: 1,
      type: 'forms.response',
      formId: 'offsite',
      version: 1,
      submissionId: 's-1',
      answers: { [day.id]: 'Saturday', [todo.id]: ['Hiking', 'Karaoke'], [note.id]: 'Vegetarian' },
    } satisfies Integration);
  } finally {
    await w.close();
  }
});

test('invalid answers are refused with per-question errors and nothing is stored', async () => {
  const { w, space, form } = await setup();
  try {
    const [day, todo] = form.questions;
    assert.deepEqual(checkAnswers(form, {}).errors, { [day.id]: 'Choose an option.' });
    assert.deepEqual(checkAnswers(form, { [day.id]: 'Monday' }).errors, {
      [day.id]: 'Choose one of the options.',
    });
    assert.deepEqual(checkAnswers(form, { [day.id]: 'Friday', [todo.id]: ['Skydiving'] }).errors, {
      [todo.id]: 'Choose from the listed options.',
    });
    await assert.rejects(submitResponse(w.data, space, form, {}, 's-bad'), AnswerError);
    assert.equal((await w.data.listDocs(space)).includes(responseDoc('s-bad')), false);
  } finally {
    await w.close();
  }
});

test('a retried submit keeps one response with its first answers and time, and publishes the event', async () => {
  const { w, space, form } = await setup();
  try {
    const events: Integration[] = [];
    const off = w.onIntegration((e) => events.push(e));
    const day = form.questions[DAY].id;
    const first = await submitAndPublish(w, space, form, { [day]: 'Friday' }, 's-retry');
    const again = await submitAndPublish(w, space, form, { [day]: 'Sunday' }, 's-retry');
    off();
    assert.equal(first.replayed, false);
    assert.equal(again.replayed, true);
    assert.equal(again.submission.submittedAt, first.submission.submittedAt);
    const all = await listFormResponses(w.data, space, 'offsite');
    assert.equal(all.length, 1);
    assert.equal(all[0].answers[day], 'Friday');
    // Each publish carries the same submission ID, so a consumer dedupes by ID.
    assert.deepEqual(
      events.map((e) => e.type === 'forms.response' && [e.submissionId, e.answers[day]]),
      [
        ['s-retry', 'Friday'],
        ['s-retry', 'Friday'],
      ],
    );
  } finally {
    await w.close();
  }
});

test('counts are derived from submissions across versions, including removed questions and options', async () => {
  const { w, space, doc, form } = await setup();
  try {
    const [day, todo, note] = form.questions;
    const at = (n: number) => `2026-12-18T10:0${n}:00.000Z`;
    await submitResponse(w.data, space, form, { [day.id]: 'Friday', [todo.id]: ['Hiking'], [note.id]: 'Hi' }, 'a', at(1));
    await submitResponse(w.data, space, form, { [day.id]: 'Sunday', [todo.id]: ['Hiking', 'Karaoke'] }, 'b', at(2));

    // v2 drops Sunday and the free-text question.
    const draft = draftOf(form);
    draft.questions = draft.questions.filter((q) => q.id !== note.id);
    draft.questions[0].options = ['Friday', 'Saturday'];
    await publishForm(w.data, space, form, draft);
    const v2 = (await readForm(w.data, space, doc))!;
    await submitResponse(w.data, space, v2, { [day.id]: 'Saturday', [todo.id]: ['Karaoke'] }, 'c', at(3));
    // Another form's response is not counted.
    const other = await createForm(w.data, space, sampleSurvey(), 'other');
    const o = (await readForm(w.data, space, other))!;
    await submitResponse(w.data, space, o, { [o.questions[0].id]: 'Friday' }, 'z', at(4));

    const subs = await listFormSubmissions(w.data, space, 'offsite');
    assert.deepEqual(subs.map((s) => [s.submissionId, s.version]), [
      ['a', 1],
      ['b', 1],
      ['c', 2],
    ]);
    const s = summarize(v2, subs);
    assert.equal(s.total, 3);
    assert.deepEqual(s.versions, [
      { version: 1, count: 2 },
      { version: 2, count: 1 },
    ]);
    const q = Object.fromEntries(s.questions.map((x) => [x.id, x]));
    assert.deepEqual(
      q[day.id].options.map((x) => [x.label, x.count, x.current]),
      [
        ['Friday', 1, true],
        ['Saturday', 1, true],
        ['Sunday', 1, false],
      ],
    );
    assert.deepEqual(
      q[todo.id].options.map((x) => [x.label, x.count]),
      [
        ['Hiking', 2],
        ['Board games', 0],
        ['Cooking class', 0],
        ['Karaoke', 2],
      ],
    );
    assert.equal(q[todo.id].answered, 3);
    assert.equal(q[note.id].removed, true);
    assert.equal(q[note.id].title, 'Anything else we should know?');
    assert.deepEqual(q[note.id].texts.map((t) => t.text), ['Hi']);
    assert.deepEqual(s.questions.map((x) => x.id), [day.id, todo.id, note.id]);

    // An old response renders with the titles and layout of its version.
    const rows = describeSubmission(v2, subs[0]);
    assert.deepEqual(rows.map((r) => [r.title, r.answer, r.removed]), [
      ['Which day works best?', 'Friday', false],
      ['What should we do?', 'Hiking', false],
      ['Anything else we should know?', 'Hi', true],
    ]);
  } finally {
    await w.close();
  }
});

test('readers create no empty copies and skip incomplete responses', async () => {
  const w = await createTestWorkspace();
  const space = w.snapshot().space!;
  try {
    assert.deepEqual(await readFormSchema(w.data, space, 'missing'), {
      title: '',
      version: 0,
      questionTitles: {},
    });
    assert.deepEqual(await listFormResponses(w.data, space, 'missing'), []);
    assert.equal(await readForm(w.data, space, 'forms.form.missing'), null);
    assert.deepEqual(await w.data.listDocs(space), []);
    // A response document with answers but no response map yet is not listed.
    await w.data.mapSet(space, responseDoc('partial'), 'answers', 'q', { kind: 'text', value: 'x' });
    assert.deepEqual(await listFormResponses(w.data, space, 'missing'), []);
    assert.deepEqual(await listForms(w.data, space), []);
    // Defensive parsing of odd form data.
    const f = parseForm('forms.form.x', { meta: { title: 5 }, questionTitles: { a: 'A' }, questionKinds: { a: 'weird' } });
    assert.equal(f?.title, '');
    assert.deepEqual(f?.questions, []);
  } finally {
    await w.close();
  }
});
