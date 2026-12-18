// Real SDK replica tests (createReplicas from @suite/workspace/replicas). Each
// replica runs the Offline Protocol engine's WebAssembly build in Node behind
// a real Workspace, linked into one personal space over in-memory links. This
// covers the SDK's merge, replication and durable restart, but not Bonjour,
// WebRTC, the Python or React Native bindings, or physical devices.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createReplicas } from '@suite/workspace/replicas';
import type { Workspace } from '@suite/workspace';
import {
  listFormResponses,
  listFormSubmissions,
  readFormSchema,
  responseDoc,
} from '../shared/export';
import {
  createForm,
  describeSubmission,
  draftOf,
  newQuestion,
  newSubmissionId,
  publishForm,
  readForm,
  sampleSurvey,
  submitResponse,
  summarize,
} from '../shared/forms';

const opts = { prefix: 'forms.' };
const FORM = 'offsite';

async function chart(w: Workspace, space: string) {
  const form = (await readForm(w.data, space, 'forms.form.' + FORM))!;
  const s = summarize(form, await listFormSubmissions(w.data, space, FORM));
  return {
    total: s.total,
    day: Object.fromEntries(s.questions[0].options.map((o) => [o.label, o.count])),
  };
}

test('first demo: the phone submits offline and the Mac adds exactly one response after reconnecting twice', async () => {
  const net = await createReplicas({ names: ['mac', 'phone'] });
  try {
    const [mac, phone] = net.workspaces;
    const space = net.space!;
    await createForm(mac.data, space, sampleSurvey(), FORM);
    await net.converge(opts);
    let arrived = 0;
    const off = mac.onEvent((e) => {
      if (e.type === 'data_changed' && typeof e.doc_id === 'string' && e.doc_id.startsWith('forms.response.'))
        arrived++;
    });

    // The phone goes offline and submits.
    net.offline(phone);
    const form = (await readForm(phone.data, space, 'forms.form.' + FORM))!;
    const id = newSubmissionId();
    const values = { [form.questions[0].id]: 'Saturday', [form.questions[1].id]: ['Hiking', 'Karaoke'] };
    const first = await submitResponse(phone.data, space, form, values, id);
    assert.equal(first.replayed, false);
    await net.settle();
    assert.deepEqual(await listFormResponses(mac.data, space, FORM), []);
    assert.equal((await chart(mac, space)).total, 0);

    // First reconnect: exactly one response, and the chart moves.
    net.online(phone);
    await net.converge(opts);
    assert.equal((await listFormResponses(mac.data, space, FORM)).length, 1);
    assert.deepEqual(await chart(mac, space), { total: 1, day: { Friday: 0, Saturday: 1, Sunday: 0 } });
    assert(arrived >= 1, 'the Mac saw data_changed for the response');

    // Disconnect again, replay the same submission (a retry after an
    // uncertain send), and reconnect a second time: still one response.
    net.offline(phone);
    const replay = await submitResponse(phone.data, space, form, { ...values, [form.questions[0].id]: 'Friday' }, id);
    assert.equal(replay.replayed, true);
    assert.equal(replay.submission.submittedAt, first.submission.submittedAt);
    net.online(phone);
    await net.converge(opts);
    for (const w of [mac, phone]) {
      const all = await listFormResponses(w.data, space, FORM);
      assert.equal(all.length, 1);
      assert.deepEqual(all[0].answers[form.questions[1].id], ['Hiking', 'Karaoke']);
      assert.deepEqual(await chart(w, space), { total: 1, day: { Friday: 0, Saturday: 1, Sunday: 0 } });
    }
    off();
  } finally {
    await net.close();
  }
});

test('the same submission written on both devices while apart still converges to one response', async () => {
  const net = await createReplicas({ names: ['mac', 'phone'] });
  try {
    const [mac, phone] = net.workspaces;
    const space = net.space!;
    await createForm(mac.data, space, sampleSurvey(), FORM);
    await net.converge(opts);
    const form = (await readForm(mac.data, space, 'forms.form.' + FORM))!;
    const values = { [form.questions[0].id]: 'Friday' };
    const at = '2026-12-18T09:00:00.000Z';
    // A delivered event replayed into the Mac while the phone holds the original.
    net.offline(phone);
    await submitResponse(phone.data, space, form, values, 'replayed-1', at);
    await submitResponse(mac.data, space, form, values, 'replayed-1', at);
    net.online(phone);
    await net.converge(opts);
    assert.deepEqual(
      (await listFormResponses(mac.data, space, FORM)).map((r) => r.submissionId),
      ['replayed-1'],
    );
  } finally {
    await net.close();
  }
});

test('the Mac edits the form to v2 while the phone submits v1 offline: both stay intelligible', async () => {
  const net = await createReplicas({ names: ['mac', 'phone'] });
  try {
    const [mac, phone] = net.workspaces;
    const space = net.space!;
    const doc = await createForm(mac.data, space, sampleSurvey(), FORM);
    await net.converge(opts);
    net.offline(phone);

    // Phone answers version 1, including the free-text question.
    const v1 = (await readForm(phone.data, space, doc))!;
    const [day, todo, note] = v1.questions;
    await submitResponse(
      phone.data,
      space,
      v1,
      { [day.id]: 'Sunday', [todo.id]: ['Board games'], [note.id]: 'I can drive' },
      'phone-v1',
      '2026-12-18T10:00:00.000Z',
    );

    // Mac publishes version 2: removes the free-text question and Sunday,
    // renames the day question and adds a new one.
    const base = (await readForm(mac.data, space, doc))!;
    const draft = draftOf(base);
    draft.questions = draft.questions.filter((q) => q.id !== note.id);
    draft.questions[0].title = 'Which day can you make it?';
    draft.questions[0].options = ['Friday', 'Saturday'];
    const diet = { ...newQuestion('short'), title: 'Dietary needs?' };
    draft.questions.push(diet);
    assert.equal((await publishForm(mac.data, space, base, draft)).version, 2);
    const v2 = (await readForm(mac.data, space, doc))!;
    await submitResponse(
      mac.data,
      space,
      v2,
      { [day.id]: 'Friday', [todo.id]: ['Hiking', 'Board games'], [diet.id]: 'None' },
      'mac-v2',
      '2026-12-18T10:05:00.000Z',
    );

    net.online(phone);
    await net.converge(opts);
    for (const w of [mac, phone]) {
      const form = (await readForm(w.data, space, doc))!;
      assert.equal(form.version, 2);
      const subs = await listFormSubmissions(w.data, space, FORM);
      assert.deepEqual(subs.map((s) => [s.submissionId, s.version]), [
        ['phone-v1', 1],
        ['mac-v2', 2],
      ]);
      // The v1 response renders with v1's wording, including the removed question.
      assert.deepEqual(
        describeSubmission(form, subs[0]).map((r) => [r.title, r.answer, r.removed]),
        [
          ['Which day works best?', 'Sunday', false],
          ['What should we do?', 'Board games', false],
          ['Anything else we should know?', 'I can drive', true],
        ],
      );
      assert.deepEqual(
        describeSubmission(form, subs[1]).map((r) => [r.title, r.answer]),
        [
          ['Which day can you make it?', 'Friday'],
          ['What should we do?', 'Hiking, Board games'],
          ['Dietary needs?', 'None'],
        ],
      );
      const s = summarize(form, subs);
      assert.equal(s.total, 2);
      assert.deepEqual(
        s.questions.map((q) => [q.title, q.removed, q.answered]),
        [
          ['Which day can you make it?', false, 2],
          ['What should we do?', false, 2],
          ['Dietary needs?', false, 1],
          ['Anything else we should know?', true, 1],
        ],
      );
      assert.deepEqual(
        s.questions[0].options.map((o) => [o.label, o.count, o.current]),
        [
          ['Friday', 1, true],
          ['Saturday', 0, true],
          ['Sunday', 1, false],
        ],
      );
      // The Sheets reader sees the removed question's title too.
      const schema = await readFormSchema(w.data, space, FORM);
      assert.equal(schema.version, 2);
      assert.equal(schema.questionTitles[note.id], 'Anything else we should know?');
    }
  } finally {
    await net.close();
  }
});

test('concurrent edits to different questions on both devices both survive', async () => {
  const net = await createReplicas({ names: ['mac', 'phone'] });
  try {
    const [mac, phone] = net.workspaces;
    const space = net.space!;
    const doc = await createForm(mac.data, space, sampleSurvey(), FORM);
    await net.converge(opts);
    net.offline(phone);
    const m = (await readForm(mac.data, space, doc))!;
    const md = draftOf(m);
    md.questions[0].title = 'Best day?';
    await publishForm(mac.data, space, m, md);
    const p = (await readForm(phone.data, space, doc))!;
    const pd = draftOf(p);
    pd.questions[1].options = [...pd.questions[1].options, 'Kayaking'];
    pd.questions.push({ ...newQuestion('choice'), title: 'Bringing a guest?', options: ['Yes', 'No'] });
    await publishForm(phone.data, space, p, pd);
    net.online(phone);
    await net.converge(opts);
    for (const w of [mac, phone]) {
      const f = (await readForm(w.data, space, doc))!;
      assert.equal(f.version, 2);
      assert.deepEqual(f.questions.map((q) => q.title), [
        'Best day?',
        'What should we do?',
        'Anything else we should know?',
        'Bringing a guest?',
      ]);
      assert.deepEqual(f.questions[1].options.at(-1), 'Kayaking');
    }
  } finally {
    await net.close();
  }
});

test('submissions from both devices while apart are both kept', async () => {
  const net = await createReplicas({ names: ['mac', 'phone'] });
  try {
    const [mac, phone] = net.workspaces;
    const space = net.space!;
    const doc = await createForm(mac.data, space, sampleSurvey(), FORM);
    await net.converge(opts);
    net.offline(phone);
    for (const w of [mac, phone]) {
      const f = (await readForm(w.data, space, doc))!;
      await submitResponse(w.data, space, f, { [f.questions[0].id]: 'Friday' }, newSubmissionId());
    }
    net.online(phone);
    await net.converge(opts);
    assert.deepEqual(await chart(mac, space), { total: 2, day: { Friday: 2, Saturday: 0, Sunday: 0 } });
    assert.deepEqual(await chart(phone, space), await chart(mac, space));
  } finally {
    await net.close();
  }
});

test('an offline submission survives a durable restart, and a replay after restart adds nothing', async () => {
  const net = await createReplicas({ names: ['mac', 'phone'], durable: true });
  try {
    const space = net.space!;
    const doc = await createForm(net.workspaces[0].data, space, sampleSurvey(), FORM);
    await net.converge(opts);
    net.offline(1);
    const form = (await readForm(net.workspaces[1].data, space, doc))!;
    const values = { [form.questions[0].id]: 'Saturday' };
    await submitResponse(net.workspaces[1].data, space, form, values, 'durable-1');

    // The phone restarts while still offline; the response is on disk.
    const phone = await net.restart(1);
    assert.equal(phone.snapshot().space, space);
    assert.equal((await listFormResponses(phone.data, space, FORM)).length, 1);
    const again = await submitResponse(phone.data, space, form, values, 'durable-1');
    assert.equal(again.replayed, true);

    net.online(1);
    await net.converge(opts);
    assert.equal((await listFormResponses(net.workspaces[0].data, space, FORM)).length, 1);

    // The Mac restarts and still holds exactly one response and the form.
    const mac = await net.restart(0);
    await net.converge(opts);
    assert.equal((await listFormResponses(mac.data, space, FORM)).length, 1);
    assert.deepEqual(await chart(mac, space), { total: 1, day: { Friday: 0, Saturday: 1, Sunday: 0 } });
    assert.deepEqual(await mac.data.listDocs(space).then((d) => d.filter((n) => n.startsWith('forms.')).sort()), [
      'forms.form.offsite',
      responseDoc('durable-1'),
    ]);
  } finally {
    await net.close();
  }
});

test('reading a form or responses this device does not hold creates no empty copy', async () => {
  const net = await createReplicas({ count: 1 });
  try {
    const [w] = net.workspaces;
    const space = net.space!;
    assert.equal((await readFormSchema(w.data, space, 'missing')).version, 0);
    assert.deepEqual(await listFormResponses(w.data, space, 'missing'), []);
    assert.equal(await readForm(w.data, space, 'forms.form.missing'), null);
    assert.deepEqual((await w.data.listDocs(space)).filter((n) => n.startsWith('forms.')), []);
  } finally {
    await net.close();
  }
});
