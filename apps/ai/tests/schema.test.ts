// Pure logic and in-memory fixture tests (createTestWorkspace: one device, no
// networking or merging). Replica tests are in worker.test.ts.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createTestWorkspace } from '@suite/workspace/testing';
import {
  MAX_OUTPUT_BYTES,
  MAX_TEXT_BYTES,
  SLOTS,
  byteLength,
  chooseSlot,
  clip,
  deviceKey,
  nextJob,
  parseJob,
  parseSlot,
  prompt,
  slotDoc,
  tidyOutput,
  type Job,
} from '../shared/schema';
import { forget, listJobs, problem, request, RequestError } from '../shared/jobs';
import { halve, toModelError } from '../shared/worker';
import { where } from '../shared/useAI';
import { holdSelection, noteText, takeSelection } from '../shared/sources';

const job = (device: string, slot: number, state: Job['state'], created = slot): Job => ({
  doc: slotDoc(device, slot),
  device,
  slot,
  state,
  request:
    state === 'free'
      ? null
      : {
          job: 'j' + slot,
          kind: 'summarize',
          question: '',
          source: 'text',
          sourceId: '',
          title: '',
          revision: '',
          text: 'x',
          from: 'a',
          created,
          cancelled: false,
        },
  result: null,
});

test('slot names are per device, valid and parse back', () => {
  const d = deviceKey('peer-address-1');
  assert.match(d, /^[0-9a-f]{8}$/);
  assert.notEqual(d, deviceKey('peer-address-2'));
  assert.equal(slotDoc(d, 3), `ai.job.${d}.03`);
  assert.deepEqual(parseSlot(slotDoc(d, 19)), { device: d, slot: 19 });
  assert.equal(parseSlot(`ai.job.${d}.20`), null);
  assert.equal(parseSlot('ai.job.nothex00.01'), null);
});

test('chooseSlot fills unused slots, then reuses the oldest finished one, never a waiting one', () => {
  const d = 'aaaaaaaa';
  assert.equal(chooseSlot(d, []), 0);
  assert.equal(chooseSlot(d, [job(d, 0, 'done'), job('bbbbbbbb', 1, 'queued')]), 1);
  const full = Array.from({ length: SLOTS }, (_, i) => job(d, i, 'queued'));
  assert.equal(chooseSlot(d, full), null);
  full[7] = job(d, 7, 'done', 50);
  full[4] = job(d, 4, 'failed', 40);
  full[9] = job(d, 9, 'running', 1);
  assert.equal(chooseSlot(d, full), 4, 'oldest reusable');
  full[12] = job(d, 12, 'free');
  assert.equal(chooseSlot(d, full), 12, 'a cleared slot has no age and goes first');
});

test('parseJob only attaches a result written for the current request', () => {
  const d = 'aaaaaaaa';
  const base = {
    request: { job: 'new', kind: 'ask', question: 'When?', text: 'Friday', created: 5, from: 'x' },
  };
  const stale = parseJob(slotDoc(d, 0), {
    ...base,
    result: { job: 'old', status: 'done', output: 'Previous answer' },
  })!;
  assert.equal(stale.state, 'queued');
  assert.equal(stale.result, null);
  const fresh = parseJob(slotDoc(d, 0), { ...base, result: { job: 'new', status: 'running' } })!;
  assert.equal(fresh.state, 'running');
  const cancelled = parseJob(slotDoc(d, 0), { request: { ...base.request, cancelled: true } })!;
  assert.equal(cancelled.state, 'cancelled');
  assert.equal(parseJob(slotDoc(d, 0), { request: { job: '', kind: 'ask' } })!.state, 'free');
  assert.equal(parseJob(slotDoc(d, 0), { request: { job: 'x', kind: 'poem' } })!.state, 'free');
  assert.equal(parseJob(slotDoc(d, 0), 'garbage')!.state, 'free');
});

test('nextJob takes the oldest queued job and resumes this worker’s interrupted run', () => {
  const d = 'aaaaaaaa';
  const a = job(d, 0, 'queued', 30);
  const b = job(d, 1, 'queued', 10);
  assert.equal(nextJob([a, b], 'me', 100)!.slot, 1);
  const mine = { ...job(d, 2, 'running', 1), result: { job: 'j2', status: 'running', worker: 'me', started: 90 } };
  const theirs = { ...job(d, 3, 'running', 0), result: { job: 'j3', status: 'running', worker: 'other', started: 90 } };
  assert.equal(nextJob([a, mine as Job, theirs as Job], 'me', 100)!.slot, 2);
  assert.equal(nextJob([theirs as Job], 'me', 100), null, 'another worker is still on it');
  assert.equal(nextJob([theirs as Job], 'me', 90 + 11 * 60_000)!.slot, 3, 'stale run taken over');
  assert.equal(nextJob([a], 'me', 100, new Set(['j0'])), null, 'skips jobs that already failed here');
});

test('clip and tidyOutput respect UTF-8 limits without splitting characters', () => {
  assert.equal(clip('héllo', 3), 'hé');
  assert.equal(clip('👍👍', 5), '👍');
  const long = '🙂'.repeat(MAX_OUTPUT_BYTES);
  const out = tidyOutput('  ' + long + '  ');
  assert.ok(byteLength(out) <= MAX_OUTPUT_BYTES + 3);
  assert.ok(out.endsWith('…'));
  assert.equal(tidyOutput('\r\n- a\r\n- b\r\n'), '- a\n- b');
});

test('request validation', () => {
  assert.equal(problem({ kind: 'summarize', text: '  ', source: 'text' }), 'Select some text first.');
  assert.match(problem({ kind: 'summarize', text: 'a'.repeat(MAX_TEXT_BYTES + 1), source: 'text' })!, /too long/);
  assert.equal(problem({ kind: 'summarize', text: 'a'.repeat(MAX_TEXT_BYTES), source: 'text' }), null);
  assert.match(problem({ kind: 'ask', text: 'x', source: 'text' })!, /question/);
  assert.equal(problem({ kind: 'ask', text: 'x', question: 'Why?', source: 'text' }), null);
});

test('prompts carry the title, the selection and the question', () => {
  const p = prompt({ kind: 'ask', title: 'Trip', text: 'Leave at 7', question: ' When? ' });
  assert.match(p, /^Title: Trip/);
  assert.match(p, /"""\nLeave at 7\n"""/);
  assert.match(p, /Question: When\?$/);
  assert.doesNotMatch(prompt({ kind: 'summarize', title: '', text: 'x', question: 'ignored' }), /Question|Title/);
});

test('halve splits near the middle at a paragraph break', () => {
  const [a, b] = halve('one two.\n\nthree four.\n\nfive six.');
  assert.equal(a + b, 'one two.\n\nthree four.\n\nfive six.');
  assert.ok(a.endsWith('\n\n'));
  const [c, d] = halve('abcdef');
  assert.equal(c + d, 'abcdef');
});

test('bridge errors keep their code', () => {
  assert.equal(toModelError(new Error('context: too long')).code, 'context');
  assert.equal(toModelError('guardrail: no').message, 'no');
  assert.equal(toModelError(new Error('boom')).code, 'other');
});

test('the inference label says where the model runs and whether it is reachable', () => {
  const mac = { doc: 'ai.worker.x', address: 'mac', model: 'Apple on-device model', available: true, reason: '', updated: 1 };
  assert.equal(where([], 'phone', []).state, 'none');
  assert.equal(where([mac], 'mac', []).state, 'here');
  assert.equal(where([mac], 'phone', ['mac']).state, 'reachable');
  const away = where([mac], 'phone', []);
  assert.equal(away.state, 'away');
  assert.match(away.text, /Apple on-device model/);
  const off = where([{ ...mac, available: false, reason: 'Apple Intelligence is turned off.' }], 'phone', ['mac']);
  assert.equal(off.state, 'unavailable');
  assert.match(off.text, /Apple Intelligence is turned off/);
});

test('hand-off holder gives a held selection to the next AI mount once', () => {
  holdSelection({ v: 1, type: 'ai.selection', sourceId: 'keep.note.a', revision: 'r1', text: 'Hello' });
  holdSelection({ v: 1, type: 'tasks.due' } as never);
  assert.equal(takeSelection()?.text, 'Hello');
  assert.equal(takeSelection(), null);
});

test('a Keep note reads as body then checklist', () => {
  assert.equal(
    noteText({ body: 'Trip', items: [{ id: '1', text: 'Tent', done: true, order: 'a' }] }),
    'Trip\n[x] Tent',
  );
});

test('fixture: requests take free slots, refuse when all wait, and forget clears text', async () => {
  const w = await createTestWorkspace();
  try {
    const space = w.snapshot().space!;
    const me = w.snapshot().address;
    const docs = new Set<string>();
    for (let i = 0; i < SLOTS; i++)
      docs.add((await request(w.data, space, me, { kind: 'summarize', text: 'n' + i, source: 'text' }, i)).doc);
    assert.equal(docs.size, SLOTS);
    await assert.rejects(
      request(w.data, space, me, { kind: 'summarize', text: 'one more', source: 'text' }),
      RequestError,
    );
    const first = (await listJobs(w.data, space)).find((j) => j.request?.text === 'n0')!;
    await forget(w.data, space, first);
    const cleared = (await listJobs(w.data, space)).find((j) => j.doc === first.doc)!;
    assert.equal(cleared.state, 'free');
    assert.equal(cleared.request, null);
    const again = await request(w.data, space, me, { kind: 'summarize', text: 'reuse', source: 'text' });
    assert.equal(again.doc, first.doc, 'the cleared slot is reused, so no new document name');
  } finally {
    await w.close();
  }
});
