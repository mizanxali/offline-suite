// Real SDK replica tests (createReplicas from @suite/workspace/replicas). Each
// replica runs the Offline Protocol engine's WebAssembly build in Node behind
// a real Workspace, joined by in-memory links that a test can cut. Messages,
// encryption, acknowledgements, the SDK's retry queue, ephemeral sends and
// durable restarts are the engine's own. Not covered: Bonjour, WebRTC, the
// Python and React Native bindings, platform storage or devices.
//
// Three replicas: Alice's Mac and Alice's phone (linked into one personal
// space) and Bob, a separate person with his own space.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createReplicas, type Replicas } from '@suite/workspace/replicas';
import { listDocsByPrefix, type EngineEvent, type Workspace } from '@suite/workspace';
import { encodePacket } from '../shared/protocol';
import { LOCAL_SPACE, directId, summary } from '../shared/schema';
import { ChatStore, type StoreOptions } from '../shared/store';

const MAC = 0,
  PHONE = 1,
  BOB = 2;

async function withPeople(fn: (net: Replicas) => Promise<void>, durable = false) {
  const net = await createReplicas({ count: 3, names: ['alice-mac', 'alice-phone', 'bob'], link: false, durable });
  try {
    const [mac, phone, bob] = net.workspaces;
    await mac.create();
    await phone.join(await mac.issue());
    await net.waitFor(() => phone.snapshot().space === mac.snapshot().space, 'the phone to join');
    await bob.create();
    assert.notEqual(bob.snapshot().space, mac.snapshot().space, 'Bob is a different person');
    await fn(net);
  } finally {
    await net.close();
  }
}

async function store(w: Workspace, opts: StoreOptions = {}) {
  const s = new ChatStore(w, { tickMs: 50, resendMs: 2000, ...opts });
  await s.open();
  return s;
}
const texts = (s: ChatStore, conv: string) => s.conversation(conv)?.messages.map((m) => m.text) ?? [];
const state = (s: ChatStore, id: string) => (s.message(id) ? summary(s.message(id)!) : null);

test('first demo (real SDK): an encrypted message arrives once, the sender sees delivery, typing clears on a lost link', () =>
  withPeople(async (net) => {
    const [mac, phone, bob] = net.workspaces;
    const [alice, bobAddr] = [net.addresses[MAC], net.addresses[BOB]];
    const received: EngineEvent[] = [];
    bob.onEvent((e) => {
      if (e.type === 'message_received' && String(e.content).includes('chat.message')) received.push(e);
    });
    const a = await store(mac, { typingTtlMs: 60000 });
    const b = await store(bob, { typingTtlMs: 60000 });
    const ab = (await a.openDirect({ address: bobAddr, name: 'Bob' }))!;
    const ba = directId(alice);

    const id = (await a.send(ab, 'Hello from the Mac 👋'))!;
    await net.waitFor(() => texts(b, ba).length === 1, 'the message on Bob');
    await net.waitFor(() => state(a, id) === 'delivered', 'delivery on the Mac');
    assert.equal(received[0].encrypted, true, 'the SDK message was encrypted');
    assert.equal(received[0].sender, alice);

    await b.markRead(ba);
    await net.waitFor(() => state(a, id) === 'read', 'the read receipt');

    // Typing travels ephemerally and a lost link clears it, well before it would expire.
    b.typing(ba, 'typing a reply');
    await net.waitFor(() => a.typingIn(ab).length === 1, 'the typing indicator');
    net.offline(BOB);
    await net.waitFor(() => a.typingIn(ab).length === 0, 'the indicator to clear on link loss', 2000);
    net.online(BOB);

    await net.settle(500);
    assert.deepEqual(texts(b, ba), ['Hello from the Mac 👋'], 'exactly once');
    assert.equal(received.length, 1);

    // Device linking does not copy chat history: the transcript stays on the Mac.
    assert.deepEqual(await phone.data.listDocs(LOCAL_SPACE), []);
    assert.deepEqual(await listDocsByPrefix(mac.data, mac.snapshot().space!, 'chat.'), []);
    assert.ok((await mac.data.listDocs(LOCAL_SPACE)).length >= 2);
    await Promise.all([a.close(), b.close()]);
  }));

test('offline (real SDK): sends queue on both sides, arrive once on reconnect, in the same order', () =>
  withPeople(async (net) => {
    const [mac, , bob] = net.workspaces;
    const a = await store(mac);
    const b = await store(bob);
    const ab = (await a.openDirect({ address: net.addresses[BOB], name: 'Bob' }))!;
    const ba = directId(net.addresses[MAC]);
    const first = (await a.send(ab, 'before the break'))!;
    await net.waitFor(() => state(a, first) === 'delivered', 'the first message');

    net.offline(BOB);
    const ids = [(await a.send(ab, 'mac while apart 1'))!, (await a.send(ab, 'mac while apart 2'))!];
    const reply = (await b.send(ba, 'bob while apart'))!;
    await net.settle(300);
    assert.equal(state(a, ids[0]), 'queued', 'waiting for Bob');
    assert.equal(state(b, reply), 'queued');
    assert.deepEqual(texts(b, ba), ['before the break', 'bob while apart']);

    net.online(BOB);
    await net.waitFor(
      () => [...ids].every((id) => state(a, id) === 'delivered') && state(b, reply) === 'delivered',
      'everything delivered after reconnecting',
    );
    await net.settle(500);
    assert.equal(texts(a, ab).length, 4);
    assert.deepEqual(texts(a, ab), texts(b, ba), 'both sides show one order');
    await Promise.all([a.close(), b.close()]);
  }));

test('dedupe (real SDK): a repeated SDK message and a resend after Chat was closed are stored once', () =>
  withPeople(async (net) => {
    const [mac, , bob] = net.workspaces;
    const a = await store(mac);
    let b = await store(bob);
    const ab = (await a.openDirect({ address: net.addresses[BOB], name: 'Bob' }))!;
    const ba = directId(net.addresses[MAC]);
    const id = (await a.send(ab, 'only once'))!;
    await net.waitFor(() => state(a, id) === 'delivered', 'delivery');

    // The same chat message sent again as two new SDK messages (as a retry after a lost receipt would).
    const m = a.message(id)!;
    const again = encodePacket({ type: 'chat.message', id, text: m.text, at: m.at, lc: m.lc });
    await mac.send(net.addresses[BOB], again);
    await mac.send(net.addresses[BOB], again);
    await net.settle(800);
    assert.deepEqual(texts(b, ba), ['only once']);

    // Bob's Chat is closed: his device acknowledges and the workspace inbox holds the message.
    await b.close();
    const later = (await a.send(ab, 'sent while Chat was closed'))!;
    await net.waitFor(() => state(a, later) === 'sent', 'the device acknowledgement');
    await net.settle(300);
    assert.equal(state(a, later), 'sent', 'no receipt without Chat');
    b = await store(bob);
    // The held copy is replayed, and Bob's hello makes the Mac resend too; it is stored once and receipted.
    await net.waitFor(() => state(a, later) === 'delivered', 'delivery after Chat opens');
    await net.settle(800);
    assert.deepEqual(texts(b, ba), ['only once', 'sent while Chat was closed']);
    await Promise.all([a.close(), b.close()]);
  }));

test('restart (real SDK, durable): transcript and delivery state survive, a queued message is delivered once', () =>
  withPeople(async (net) => {
    let a = await store(net.workspaces[MAC]);
    let b = await store(net.workspaces[BOB]);
    const ab = (await a.openDirect({ address: net.addresses[BOB], name: 'Bob' }))!;
    const ba = directId(net.addresses[MAC]);
    const id = (await a.send(ab, 'before restart'))!;
    await net.waitFor(() => state(a, id) === 'delivered', 'delivery');

    net.offline(BOB);
    const queued = (await a.send(ab, 'queued across a restart'))!;
    await net.settle(200);
    assert.equal(state(a, queued), 'queued');

    await a.close();
    const mac = await net.restart(MAC);
    a = await store(mac);
    assert.deepEqual(texts(a, ab), ['before restart', 'queued across a restart']);
    assert.equal(state(a, id), 'delivered');
    assert.equal(state(a, queued), 'queued');
    assert.equal(a.conversation(ab)!.members[0].name, 'Bob');

    net.online(BOB);
    await net.waitFor(() => state(a, queued) === 'delivered', 'delivery after the restart');
    await net.settle(1000);
    assert.deepEqual(texts(b, ba), ['before restart', 'queued across a restart'], 'once, in order');

    await b.close();
    const bob = await net.restart(BOB);
    b = await store(bob);
    assert.deepEqual(texts(b, ba), ['before restart', 'queued across a restart']);
    assert.equal(b.unread(b.conversation(ba)!), 2);
    await b.markRead(ba);
    await net.waitFor(() => state(a, queued) === 'read', 'read receipts after both restarts');
    await Promise.all([a.close(), b.close()]);
  }, true));

test('closed apps (real SDK, durable): a message and its receipt arrive although both Chats are never open at once', () =>
  withPeople(async (net) => {
    const [mac, , bobW] = net.workspaces;
    const alice = net.addresses[MAC];
    // Bob opened Chat once on this device (which opts Chat into the inbox), then closed it.
    await (await store(bobW)).close();
    let bob = bobW;

    const a = await store(mac);
    const ab = (await a.openDirect({ address: net.addresses[BOB], name: 'Bob' }))!;
    const id = (await a.send(ab, 'Read this when you can'))!;
    await net.waitFor(() => state(a, id) === 'sent', "Bob's device to acknowledge");
    await a.close();
    await net.waitFor(async () => (await bob.inbox.status('chat')).held === 1, "the message in Bob's inbox");

    // Bob's device restarts before he opens Chat: the held message survives.
    bob = await net.restart(BOB);
    assert.equal((await bob.inbox.status('chat')).held, 1);
    const b = await store(bob);
    await net.waitFor(() => texts(b, directId(alice)).length === 1, 'the message in Bob\'s Chat');
    assert.deepEqual(texts(b, directId(alice)), ['Read this when you can']);
    await b.markRead(directId(alice));
    await b.close();

    // Alice's Chat was closed throughout: her inbox held both receipts.
    await net.waitFor(async () => (await mac.inbox.status('chat')).held >= 2, "the receipts in Alice's inbox");
    const a2 = await store(mac);
    await net.waitFor(() => state(a2, id) === 'read', 'the replayed read receipt');
    await mac.inbox.idle();
    assert.equal((await mac.inbox.status('chat')).held, 0);
    await a2.close();
  }, true));
