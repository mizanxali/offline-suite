// The workspace's durable per-app inbox, on real SDK replicas (the web
// binding's WebAssembly engine behind real Workspaces, over in-memory links)
// and on the in-memory fixture. Not covered: Bonjour, WebRTC, the Python and
// React Native bindings, platform storage or devices.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  INBOX_SPACE,
  documentBudget,
  routeMessage,
  SPACE_DOC_LIMIT,
  type AppMessage,
  type EngineEvent,
  type Workspace,
} from '@suite/workspace';
import { Inbox } from '@suite/workspace/inbox';
import { inboxPolicies } from '@suite/contracts';
import { createTestWorkspace } from '@suite/workspace/testing';
import { createReplicas, type Replicas } from '@suite/workspace/replicas';

const packet = (app: string, type: string, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ v: 1, app, type, ...extra });
const CHAT = { keep: ['chat.message', 'chat.receipt'] };

/** Two unlinked people. Bob's inbox is what the tests watch. */
async function people(fn: (net: Replicas, alice: Workspace, bob: () => Workspace) => Promise<void>) {
  const net = await createReplicas({ count: 2, names: ['alice', 'bob'], link: false, durable: true });
  try {
    await fn(net, net.workspaces[0], () => net.workspaces[1]);
  } finally {
    await net.close();
  }
}
/** Counts every `message_received` a workspace sees, so a test can wait for arrival. */
function arrivals(w: Workspace) {
  const seen: EngineEvent[] = [];
  const off = w.onEvent((e) => {
    if (e.type === 'message_received') seen.push(e);
  });
  return { seen, off };
}
async function send(net: Replicas, from: Workspace, to: Workspace, contents: string[], watch: EngineEvent[], ephemeral = false) {
  const start = watch.length;
  for (const c of contents) await from.send(to.snapshot().address, c, ephemeral);
  await net.waitFor(() => watch.length >= start + contents.length, `${contents.length} messages to arrive`);
}
const heldDocs = async (w: Workspace, app: string) =>
  (await w.data.listDocs(INBOX_SPACE)).filter((n) => n.startsWith(`workspace.inbox.${app}.`));
function collect(w: Workspace, app: Parameters<Workspace['onMessage']>[0], policy?: Parameters<Workspace['onMessage']>[2]) {
  const got: AppMessage[] = [];
  const off = w.onMessage(app, (m) => void got.push(m), policy);
  return { got, off };
}

test('a message for a closed app is held, then delivered once when the app subscribes', () =>
  people(async (net, alice, bob) => {
    const b = bob();
    await b.inbox.register('chat', CHAT);
    const watch = arrivals(b);
    await send(net, alice, b, [1, 2, 3].map((n) => packet('chat', 'chat.message', { n })), watch.seen);
    await b.inbox.idle();
    assert.equal((await b.inbox.status('chat')).held, 3);
    assert.equal((await heldDocs(b, 'chat')).length, 3);

    const first = collect(b, 'chat');
    await b.inbox.idle();
    assert.deepEqual(first.got.map((m) => m.packet.n), [1, 2, 3], 'in arrival order');
    assert.ok(first.got.every((m) => m.replayed && m.from === alice.snapshot().address && m.app === 'chat'));
    assert.ok(first.got.every((m) => m.event.encrypted === true), 'the original SDK event is kept');

    // Exactly once: a second subscriber, and a resubscribe, get nothing held.
    const second = collect(b, 'chat');
    first.off();
    const third = collect(b, 'chat');
    await b.inbox.idle();
    assert.equal(second.got.length + third.got.length, 0);
    assert.equal((await b.inbox.status('chat')).held, 0);
    assert.deepEqual(await heldDocs(b, 'chat'), []);

    // While subscribed, messages are delivered live to every handler and never stored.
    await send(net, alice, b, [packet('chat', 'chat.message', { n: 4 })], watch.seen);
    await b.inbox.idle();
    assert.deepEqual(second.got.map((m) => [m.packet.n, m.replayed]), [[4, false]]);
    assert.deepEqual(third.got.map((m) => m.packet.n), [4]);
    assert.equal(first.got.length, 3, 'an unsubscribed handler hears nothing');
    assert.deepEqual(await heldDocs(b, 'chat'), []);
    second.off();
    third.off();
  }));

test('the host opts every app in at startup, so a device that never opened Contacts keeps a shared card', () =>
  people(async (net, alice, bob) => {
    const b = bob();
    await b.inbox.idle();
    for (const [app, policy] of Object.entries(inboxPolicies))
      assert.deepEqual((await b.inbox.status(app as keyof typeof inboxPolicies)).policy?.keep, [...policy.keep].sort());
    const watch = arrivals(b);
    await send(net, alice, b, [packet('contacts', 'contacts.card', { id: 'c1' })], watch.seen);
    await b.inbox.idle();
    assert.equal((await b.inbox.status('contacts')).held, 1);
    const cards = collect(b, 'contacts');
    await b.inbox.idle();
    assert.deepEqual(cards.got.map((m) => [m.type, m.packet.id, m.replayed]), [['contacts.card', 'c1', true]]);
    cards.off();
  }));

test('held messages and the opt-in survive a durable restart, and are gone once delivered', () =>
  people(async (net, alice, bob) => {
    let b = bob();
    // The opt-in made by subscribing once, as an app does when it opens.
    collect(b, 'chat', CHAT).off();
    await b.inbox.idle();
    const watch = arrivals(b);
    await send(net, alice, b, ['a', 'b'].map((n) => packet('chat', 'chat.message', { n })), watch.seen);
    await b.inbox.idle();

    b = await net.restart(1);
    assert.deepEqual((await b.inbox.status('chat')).policy?.keep, ['chat.message', 'chat.receipt']);
    assert.equal((await b.inbox.status('chat')).held, 2);

    // Still held while closed after the restart: a third message joins the end.
    const again = arrivals(b);
    await send(net, alice, b, [packet('chat', 'chat.message', { n: 'c' })], again.seen);
    const c = collect(b, 'chat');
    await b.inbox.idle();
    assert.deepEqual(c.got.map((m) => m.packet.n), ['a', 'b', 'c']);
    c.off();

    b = await net.restart(1);
    const after = collect(b, 'chat');
    await b.inbox.idle();
    assert.equal(after.got.length, 0, 'nothing is delivered twice across restarts');
    assert.deepEqual(await heldDocs(b, 'chat'), []);
  }));

test('the bound is enforced per app: count and bytes, oldest dropped first', () =>
  people(async (net, alice, bob) => {
    const b = bob();
    await b.inbox.register('chat', { ...CHAT, maxCount: 3 });
    await b.inbox.register('mail', { keep: ['letter'], maxBytes: 1024 });
    const watch = arrivals(b);
    await send(net, alice, b, [1, 2, 3, 4, 5].map((n) => packet('chat', 'chat.message', { n })), watch.seen);
    const body = 'x'.repeat(400);
    await send(net, alice, b, [1, 2, 3].map((n) => packet('mail', 'letter', { n, body })), watch.seen);
    // Larger than the whole bound: delivered live only, never held.
    await send(net, alice, b, [packet('mail', 'letter', { n: 'big', body: 'y'.repeat(2000) })], watch.seen);
    await b.inbox.idle();

    const chat = await b.inbox.status('chat');
    assert.deepEqual([chat.held, chat.dropped], [3, 2]);
    const mail = await b.inbox.status('mail');
    assert.equal(mail.held, 2);
    assert.ok(mail.bytes <= 1024);
    assert.equal(mail.dropped, 2, 'one oldest letter and the oversized one');
    assert.equal((await heldDocs(b, 'chat')).length, 3, 'dropped messages leave no document');

    const c = collect(b, 'chat');
    const m = collect(b, 'mail');
    await b.inbox.idle();
    assert.deepEqual(c.got.map((x) => x.packet.n), [3, 4, 5]);
    assert.deepEqual(m.got.map((x) => x.packet.n), [2, 3]);

    // Lowering the bound trims at once; removing the opt-in drops what was held.
    c.off();
    m.off();
    await send(net, alice, b, [6, 7].map((n) => packet('chat', 'chat.message', { n })), watch.seen);
    await b.inbox.register('chat', { ...CHAT, maxCount: 1 });
    assert.equal((await b.inbox.status('chat')).held, 1);
    await b.inbox.register('chat', null);
    assert.equal((await b.inbox.status('chat')).held, 0);
    assert.deepEqual(await heldDocs(b, 'chat'), []);
    assert.throws(() => b.inbox.register('chat', { keep: [] }), /1 to 32/);
    assert.throws(() => b.inbox.register('chat', { ...CHAT, maxCount: 5000 }), /maxCount/);
  }));

test('live traffic and apps that did not opt in are never persisted', () =>
  people(async (net, alice, bob) => {
    const b = bob();
    await b.inbox.register('chat', CHAT);
    const watch = arrivals(b);
    // Slides, Canvas and Docs never opted in. (These also set up the
    // session an ephemeral send needs.)
    await send(
      net,
      alice,
      b,
      [packet('slides', 'state', { slide: 2 }), packet('canvas', 'stroke', { points: [1, 2] }), packet('docs', 'letter')],
      watch.seen,
    );
    // Typing and hello are ephemeral on the wire and not kept types.
    await send(net, alice, b, [packet('chat', 'chat.typing', { on: true }), packet('chat', 'chat.hello')], watch.seen, true);
    await b.inbox.idle();
    assert.deepEqual(await b.data.listDocs(INBOX_SPACE), ['workspace.inbox.policy']);
    for (const app of ['chat', 'slides', 'canvas', 'docs'] as const) assert.equal((await b.inbox.status(app)).held, 0);

    // An open app still receives its live traffic.
    const c = collect(b, 'chat');
    await b.inbox.idle();
    await send(net, alice, b, [packet('chat', 'chat.typing', { on: false })], watch.seen, true);
    await b.inbox.idle();
    assert.deepEqual(c.got.map((m) => m.type), ['chat.typing']);
    c.off();
  }));

test("an app gets only its own validated messages, never another app's", () =>
  people(async (net, alice, bob) => {
    const b = bob();
    const chat = collect(b, 'chat');
    const mail = collect(b, 'mail');
    const all: EngineEvent[] = [];
    b.onEvent((e) => e.type === 'message_received' && all.push(e));
    await b.inbox.idle();
    const junk = [
      'plain text',
      '[1,2]',
      '{"app":"chat"}', // no type
      '{"app":"nope","type":"x"}', // not a suite app
      '{"app":"chat","type":""}',
      '{not json',
      'null',
    ];
    await send(net, alice, b, [...junk, packet('chat', 'chat.message', { n: 1 }), packet('mail', 'letter', { n: 2 })], all);
    await b.inbox.idle();
    assert.deepEqual(chat.got.map((m) => [m.app, m.type, m.packet.n]), [['chat', 'chat.message', 1]]);
    assert.deepEqual(mail.got.map((m) => [m.app, m.type, m.packet.n]), [['mail', 'letter', 2]]);
    assert.equal(all.length, junk.length + 2, 'onEvent still sees everything, unchanged');
    assert.equal(routeMessage({ type: 'message_received', sender: 'x', content: packet('chat', 'a') })?.app, 'chat');
    assert.equal(routeMessage({ type: 'message_sent', sender: 'x', content: packet('chat', 'a') }), null);
    assert.throws(() => b.onMessage('nope' as 'chat', () => {}), /Unknown app/);
    assert.throws(() => b.onMessage('chat', () => {}, { keep: [] }), /1 to 32/);
  }));

test('the inbox stays on the device: linked devices never receive held messages', async () => {
  const net = await createReplicas({ count: 3, names: ['mac', 'phone', 'stranger'], link: false });
  try {
    const [mac, phone, stranger] = net.workspaces;
    await mac.create();
    await phone.join(await mac.issue());
    await net.waitFor(() => phone.snapshot().space === mac.snapshot().space, 'the phone to join');
    await mac.inbox.register('chat', CHAT);
    const watch = arrivals(mac);
    await send(net, stranger, mac, [packet('chat', 'chat.message', { n: 1 })], watch.seen);
    await mac.inbox.idle();
    assert.equal((await heldDocs(mac, 'chat')).length, 1);
    // A personal-space edit, so replication between the linked devices is known to run.
    const space = mac.snapshot().space!;
    await mac.data.mapSet(space, 'keep.note.x', 'm', 'k', { kind: 'int', value: 1 });
    await mac.data.flush(space, 'keep.note.x');
    await net.waitFor(async () => (await phone.data.listDocs(space)).includes('keep.note.x'), 'the note on the phone');
    await net.settle(300);
    // The phone has only its own startup opt-ins, never the Mac's held message.
    assert.deepEqual(await phone.data.listDocs(INBOX_SPACE), ['workspace.inbox.policy']);
    assert.deepEqual(await heldDocs(phone, 'chat'), []);
    assert.deepEqual(
      (await mac.data.listDocs(space)).filter((n) => n.startsWith('workspace.inbox')),
      [],
      'nothing in the personal space',
    );
  } finally {
    await net.close();
  }
});

// The fixture has no networking, so events are fed to the inbox directly.
const event = (n: number, type = 'chat.message', app = 'chat'): EngineEvent => ({
  type: 'message_received',
  sender: 'off1qsender',
  message_id: `sdk-${n}`,
  content: packet(app, type, { n }),
});

test('fixture: order holds when messages arrive while a handler attaches, and across a StrictMode remount', async () => {
  const w = await createTestWorkspace();
  try {
    await w.inbox.register('chat', CHAT);
    w.inbox.receive(event(1));
    w.inbox.receive(event(1)); // an SDK duplicate is held once
    await w.inbox.idle();
    const got: number[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    // A slow handler: the replay waits for it before removing the held copy.
    const off = w.onMessage('chat', async (m) => {
      got.push(m.packet.n as number);
      if (m.packet.n === 1) await gate;
    });
    w.inbox.receive(event(2));
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(got, [1], 'the newer message waits for the replay');
    release();
    await w.inbox.idle();
    assert.deepEqual(got, [1, 2]);
    off();

    // Mount, unmount before ready, mount again: a message caught in between is held, not lost.
    const seen: number[] = [];
    const a = w.onMessage('chat', (m) => void seen.push(m.packet.n as number));
    w.inbox.receive(event(3));
    a();
    await w.inbox.idle();
    assert.equal((await w.inbox.status('chat')).held, 1);
    const b = w.onMessage('chat', (m) => void seen.push(m.packet.n as number));
    await w.inbox.idle();
    assert.deepEqual(seen, [3]);
    b();

    // A throwing handler neither stops the queue nor keeps a poisoned message.
    w.inbox.receive(event(4));
    await w.inbox.idle();
    const c = w.onMessage('chat', () => {
      throw Error('bad handler');
    });
    await w.inbox.idle();
    assert.equal((await w.inbox.status('chat')).held, 0);
    c();
  } finally {
    await w.close();
  }
});

test('fixture: a standalone Inbox works over any Documents, and a bad stored record is skipped', async () => {
  const w = await createTestWorkspace();
  try {
    const inbox = new Inbox(w.data);
    await inbox.register('mail', { keep: ['letter'] });
    inbox.receive(event(1, 'letter', 'mail'));
    await inbox.idle();
    // A half-written record (no `bytes`) from a crash is dropped when the inbox loads.
    await w.data.mapSet(INBOX_SPACE, 'workspace.inbox.mail.000000000099', 'm', 'content', { kind: 'text', value: '{}' });
    const reopened = new Inbox(w.data);
    const got: AppMessage[] = [];
    reopened.subscribe('mail', (m) => void got.push(m));
    await reopened.idle();
    assert.deepEqual(got.map((m) => m.packet.n), [1]);
    assert.deepEqual((await w.data.listDocs(INBOX_SPACE)).filter((n) => n.includes('mail.')), []);
    await inbox.close();
    await reopened.close();
  } finally {
    await w.close();
  }
});

test('document budget counts per app prefix against the SDK ceiling', async () => {
  const w = await createTestWorkspace();
  try {
    const space = w.snapshot().space!;
    for (const id of ['keep.note.a', 'keep.note.b', 'docs.doc.a']) await w.data.createDoc(space, id);
    const budget = await documentBudget(w.data, space);
    assert.equal(SPACE_DOC_LIMIT, 1024);
    assert.deepEqual(budget.byApp, { keep: 2, docs: 1 });
    assert.deepEqual([budget.total, budget.remaining, budget.state], [3, 1021, 'ok']);
    assert.equal((await documentBudget(w.data, space, { warnAt: 0.001 })).state, 'warning');
  } finally {
    await w.close();
  }
});

test('the workspace warns once through problem when the personal space nears the document ceiling', async () => {
  const w = await createTestWorkspace();
  try {
    const space = w.snapshot().space!;
    // Written before the first check runs: the fixture's writes never yield to timers.
    for (let i = 0; i < 830; i++) await w.data.createDoc(space, `keep.note.n${i}`);
    for (let i = 0; i < 50 && !w.snapshot().problem; i++) await new Promise((r) => setTimeout(r, 20));
    assert.match(w.snapshot().problem ?? '', /holds 830 of 1024 documents, most from Keep/);
  } finally {
    await w.close();
  }
});
