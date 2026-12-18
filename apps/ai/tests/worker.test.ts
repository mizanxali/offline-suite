// Real SDK replica tests (createReplicas from @suite/workspace/replicas): the
// Offline Protocol engine's WebAssembly build in Node behind real Workspaces,
// linked into one personal space over in-memory links. The model is scripted,
// so these cover the request, queue and answer protocol, not Apple's model,
// the Swift bridge, Bonjour or physical devices.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createReplicas } from '@suite/workspace/replicas';
import type { Workspace } from '@suite/workspace';
import { createNote, editText, readNote } from '../../keep/shared/notes';
import { listJobs, request, cancel } from '../shared/jobs';
import { MAX_OUTPUT_BYTES, MAX_TEXT_BYTES, SLOTS, deviceKey, type Job } from '../shared/schema';
import { listSources, readSource } from '../shared/sources';
import { startWorker, ModelError, type Model } from '../shared/worker';
import { sourceChanged, where } from '../shared/useAI';
import { listWorkers } from '../shared/jobs';

type Call = { instructions: string; prompt: string };
class ScriptedModel implements Model {
  label = 'Test model';
  calls: Call[] = [];
  available = true;
  reason = '';
  gate: Promise<void> | null = null;
  reply: (c: Call) => string | Promise<string> = (c) => '- summary of ' + c.prompt.length + ' chars';
  async status() {
    return { available: this.available, reason: this.reason };
  }
  async generate(instructions: string, prompt: string) {
    const call = { instructions, prompt };
    this.calls.push(call);
    if (this.gate) await this.gate;
    return this.reply(call);
  }
}
const gate = () => {
  let open!: () => void;
  const p = new Promise<void>((r) => (open = r));
  return { p, open };
};
const jobOf = async (w: Workspace, space: string, id: string) =>
  (await listJobs(w.data, space)).find((j) => j.request?.job === id) as Job;
const quiet = { log: () => {} };

test('done when: the phone queues a summary offline, the Mac answers on reconnect, the phone receives it', async () => {
  const net = await createReplicas({ names: ['mac', 'phone'] });
  const model = new ScriptedModel();
  const [mac, phone] = net.workspaces;
  const worker = startWorker(mac, model, quiet);
  try {
    const space = net.space!;
    const doc = await createNote(mac.data, space, {
      title: 'Lake trip',
      body: 'Leave Friday 7am. Ask Sam for the kayak.',
      items: ['Tent', 'Cooler'],
    });
    await net.converge({ prefix: 'keep.' });

    // The phone picks the note from its own copy, then loses the Mac.
    const source = (await listSources(phone.data, space)).find((s) => s.id === doc)!;
    assert.equal(source.title, 'Lake trip');
    net.offline(phone);
    const { job } = await request(phone.data, space, net.addresses[1], {
      kind: 'summarize',
      text: source.text,
      source: 'keep',
      sourceId: source.id,
      title: source.title,
      revision: source.revision,
    });
    await net.settle(300);
    assert.equal((await jobOf(phone, space, job)).state, 'queued');
    assert.equal(model.calls.length, 0, 'the Mac has not seen the request');

    net.online(phone);
    await net.waitFor(async () => (await jobOf(phone, space, job))?.state === 'done', 'answer reaches phone');
    const done = await jobOf(phone, space, job);
    assert.equal(done.result!.worker, net.addresses[0], 'labelled with the Mac that ran it');
    assert.equal(done.result!.model, 'Test model');
    assert.equal(done.result!.revision, source.revision);
    assert.match(done.result!.output, /^- summary of/);
    assert.match(model.calls[0].prompt, /Title: Lake trip/);
    assert.match(model.calls[0].prompt, /\[ \] Tent/);
    // The note is untouched and readable without any model.
    assert.equal((await readNote(phone.data, space, doc))!.body, 'Leave Friday 7am. Ask Sam for the kayak.');
    await worker.idle();
    await net.converge({ prefix: 'ai.' });
    const workers = await listWorkers(phone.data, space);
    assert.equal(where(workers, net.addresses[1], [net.addresses[0]]).state, 'reachable');
  } finally {
    worker.stop();
    await net.close();
  }
});

test('a source changed during inference keeps the original revision on the result', async () => {
  const net = await createReplicas({ names: ['mac', 'phone'] });
  const model = new ScriptedModel();
  const g = gate();
  model.gate = g.p;
  const [mac, phone] = net.workspaces;
  const worker = startWorker(mac, model, quiet);
  try {
    const space = net.space!;
    const doc = await createNote(phone.data, space, { title: 'Plan', body: 'Draft one' });
    await net.converge({ prefix: 'keep.' });
    const before = (await readSource(phone.data, space, doc))!;
    const { job } = await request(phone.data, space, net.addresses[1], {
      kind: 'summarize',
      text: before.text,
      source: 'keep',
      sourceId: doc,
      title: before.title,
      revision: before.revision,
    });
    await net.waitFor(async () => (await jobOf(phone, space, job))?.state === 'running', 'claimed');
    await editText(phone.data, space, doc, 'body', 'Draft one', 'Draft two');
    await phone.data.flush(space, doc);
    g.open();
    await net.waitFor(async () => (await jobOf(phone, space, job))?.state === 'done', 'answered');
    const after = (await readSource(phone.data, space, doc))!;
    assert.notEqual(after.revision, before.revision);
    const done = await jobOf(phone, space, job);
    assert.equal(done.result!.revision, before.revision, 'original revision retained');
    assert.match(model.calls[0].prompt, /Draft one/, 'the model saw the text as requested');
    assert.equal(sourceChanged(done, new Map([[doc, after.revision]])), true);
  } finally {
    worker.stop();
    await net.close();
  }
});

test('cancelling a running request discards its answer', async () => {
  const net = await createReplicas({ names: ['mac', 'phone'] });
  const model = new ScriptedModel();
  const g = gate();
  model.gate = g.p;
  const [mac, phone] = net.workspaces;
  const worker = startWorker(mac, model, quiet);
  try {
    const space = net.space!;
    const { job } = await request(phone.data, space, net.addresses[1], {
      kind: 'ask',
      question: 'Who brings the kayak?',
      text: 'Sam brings the kayak.',
      source: 'text',
    });
    await net.waitFor(async () => (await jobOf(phone, space, job))?.state === 'running', 'claimed');
    await cancel(phone.data, space, await jobOf(phone, space, job));
    await net.converge({ prefix: 'ai.job.' });
    g.open();
    await worker.idle();
    await net.waitFor(async () => (await jobOf(phone, space, job))?.result?.status === 'cancelled', 'cancelled');
    assert.equal((await jobOf(phone, space, job)).result!.output, '');
  } finally {
    worker.stop();
    await net.close();
  }
});

test('a worker that stops mid-run resumes the request after restart', async () => {
  const net = await createReplicas({ names: ['mac', 'phone'] });
  const stuck = new ScriptedModel();
  stuck.gate = new Promise(() => {}); // never answers, like a crash mid-generation
  const [mac, phone] = net.workspaces;
  const first = startWorker(mac, stuck, quiet);
  const space = net.space!;
  const { job } = await request(phone.data, space, net.addresses[1], {
    kind: 'actions',
    text: 'Buy ice. Call Sam.',
    source: 'text',
  });
  await net.waitFor(async () => (await jobOf(phone, space, job))?.state === 'running', 'claimed');
  first.stop();
  const model = new ScriptedModel();
  model.reply = () => '- [ ] Buy ice\n- [ ] Call Sam';
  const second = startWorker(mac, model, quiet);
  try {
    await net.waitFor(async () => (await jobOf(phone, space, job))?.state === 'done', 'resumed');
    assert.equal((await jobOf(phone, space, job)).result!.output, '- [ ] Buy ice\n- [ ] Call Sam');
  } finally {
    second.stop();
    await net.close();
  }
});

test('text too long for the model context is answered in halves and combined', async () => {
  const net = await createReplicas({ names: ['mac', 'phone'] });
  const model = new ScriptedModel();
  model.reply = (c) => {
    if (c.prompt.length > 3000) throw new Error('context: Exceeded the context window');
    return c.prompt.includes('Part 1:') ? '- combined' : '- part';
  };
  const [mac, phone] = net.workspaces;
  const worker = startWorker(mac, model, quiet);
  try {
    const space = net.space!;
    const para = 'Paragraph about the lake trip and who brings what. '.repeat(20);
    const text = [para, para, para].join('\n\n');
    const { job } = await request(phone.data, space, net.addresses[1], { kind: 'summarize', text, source: 'text' });
    await net.waitFor(async () => (await jobOf(phone, space, job))?.state === 'done', 'answered');
    assert.equal((await jobOf(phone, space, job)).result!.output, '- combined');
    assert.ok(model.calls.length >= 4, 'tried whole, then halves, then combined');
  } finally {
    worker.stop();
    await net.close();
  }
});

test('model errors fail the request with a readable reason and do not retry forever', async () => {
  const net = await createReplicas({ names: ['mac', 'phone'] });
  const model = new ScriptedModel();
  model.reply = () => {
    throw new ModelError('guardrail', 'unsafe');
  };
  const [mac, phone] = net.workspaces;
  const worker = startWorker(mac, model, quiet);
  try {
    const space = net.space!;
    const { job } = await request(phone.data, space, net.addresses[1], { kind: 'summarize', text: 'x', source: 'text' });
    await net.waitFor(async () => (await jobOf(phone, space, job))?.state === 'failed', 'failed');
    assert.match((await jobOf(phone, space, job)).result!.error, /declined/);
    await net.settle(300);
    assert.equal(model.calls.length, 1);
  } finally {
    worker.stop();
    await net.close();
  }
});

test('while the model is unavailable requests wait, and run once it is back', async () => {
  const net = await createReplicas({ names: ['mac', 'phone'] });
  const model = new ScriptedModel();
  model.available = false;
  model.reason = 'Apple Intelligence is turned off.';
  const [mac, phone] = net.workspaces;
  const worker = startWorker(mac, model, { ...quiet, retryMs: 100 });
  try {
    const space = net.space!;
    const { job } = await request(phone.data, space, net.addresses[1], { kind: 'summarize', text: 'x', source: 'text' });
    await net.waitFor(async () => {
      const w = await listWorkers(phone.data, space);
      return where(w, net.addresses[1], []).state === 'unavailable';
    }, 'phone sees the model is unavailable');
    assert.equal((await jobOf(phone, space, job)).state, 'queued');
    model.available = true;
    model.reason = '';
    await net.waitFor(async () => (await jobOf(phone, space, job))?.state === 'done', 'answered after recovery');
  } finally {
    worker.stop();
    await net.close();
  }
});

test('two devices queue offline at once without conflict, and slots stay bounded and small', async () => {
  const net = await createReplicas({ count: 3, names: ['mac', 'phone', 'browser'] });
  const model = new ScriptedModel();
  // The largest answer a job can hold, to measure the worst-case document.
  model.reply = () => '🙂'.repeat(MAX_OUTPUT_BYTES);
  const [mac, phone, browser] = net.workspaces;
  const worker = startWorker(mac, model, quiet);
  try {
    const space = net.space!;
    net.offline(phone);
    net.offline(browser);
    const big = '🌲'.repeat(MAX_TEXT_BYTES / 4);
    const a = await request(phone.data, space, net.addresses[1], { kind: 'summarize', text: big, source: 'text' });
    const b = await request(browser.data, space, net.addresses[2], { kind: 'summarize', text: 'hi', source: 'text' });
    assert.notEqual(a.doc, b.doc);
    net.online(phone);
    net.online(browser);
    await net.waitFor(async () => {
      const jobs = await listJobs(phone.data, space);
      return jobs.filter((j) => j.state === 'done').length === 2;
    }, 'both answered');
    const size = await phone.data.docSize(space, a.doc);
    assert.ok(size < 32 * 1024, `worst-case job document is ${size} bytes`);

    // Many more requests reuse this device's slots instead of new names.
    for (let i = 0; i < SLOTS + 5; i++) {
      const { job } = await request(phone.data, space, net.addresses[1], { kind: 'summarize', text: 'n' + i, source: 'text' });
      await net.waitFor(async () => (await jobOf(phone, space, job))?.state === 'done', 'answered ' + i);
    }
    const mine = (await phone.data.listDocs(space)).filter((d) => d.startsWith('ai.job.' + deviceKey(net.addresses[1])));
    assert.equal(mine.length, SLOTS);
  } finally {
    worker.stop();
    await net.close();
  }
});
