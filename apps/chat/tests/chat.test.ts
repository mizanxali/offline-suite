// Pure logic and in-memory fixture tests. The fixture (createTestWorkspace
// plus the Bus model in helpers.ts) has no real networking, encryption or
// SDK retry machinery. Real engine behavior is in sync.test.ts.
import test from 'node:test';
import assert from 'node:assert/strict';
import { listDocsByPrefix } from '@suite/workspace';
import { EXAMPLE_CONTACTS, UNKNOWN, fromContact, labelPeople } from '../shared/contacts';
import { encodePacket, parsePacket, MAX_TEXT } from '../shared/protocol';
import {
  LOCAL_SPACE,
  LOG_PREFIX,
  advances,
  compareMessages,
  decodeAttempt,
  decodeMessage,
  directId,
  encodeMessage,
  newId,
  summary,
  type Message,
} from '../shared/schema';
import { ChatStore } from '../shared/store';
import { createContact, emptyDraft, newEntry, saveContact, type Draft } from '../../contacts/shared/contacts';
import { deliveryLabel } from '../shared/useChat';
import { Bus, addr, settle } from './helpers';

const texts = (s: ChatStore, conv: string) => s.conversation(conv)!.messages.map((m) => m.text);
const state = (s: ChatStore, id: string) => summary(s.message(id)!);

async function pair(opts = {}) {
  const bus = new Bus();
  const alice = await bus.peer('alice');
  const bob = await bus.peer('bob');
  const a = await alice.store(opts);
  const b = await bob.store(opts);
  const ab = (await a.openDirect({ address: bob.address, name: 'Bob' }))!;
  return { bus, alice, bob, a, b, ab, ba: directId(alice.address) };
}

test('packets: valid ones parse, malformed and foreign ones are ignored', () => {
  const msg = encodePacket({ type: 'chat.message', id: 'abcdefgh12', text: 'hi', at: 1, lc: 1 });
  assert.equal(parsePacket(msg)?.type, 'chat.message');
  assert.equal(parsePacket(encodePacket({ type: 'chat.receipt', ids: ['abcdefgh12'], state: 'read' }))?.type, 'chat.receipt');
  assert.equal(parsePacket(encodePacket({ type: 'chat.typing', on: true }))?.type, 'chat.typing');
  assert.equal(parsePacket(encodePacket({ type: 'chat.hello' }))?.type, 'chat.hello');
  const group = parsePacket(
    encodePacket({ type: 'chat.message', id: 'abcdefgh12', text: 'hi', at: 1, lc: 1, conv: 'g-abcdefgh', title: 'T', members: [addr('a'), addr('b')] }),
  );
  assert.deepEqual(group?.type === 'chat.message' && group.members, [addr('a'), addr('b')]);
  const bad = [
    '',
    'hello',
    '{',
    '[]',
    JSON.stringify({ v: 1, app: 'canvas', type: 'stroke.preview', board: 'b', stroke: 's' }),
    JSON.stringify({ v: 2, app: 'chat', type: 'chat.hello' }),
    JSON.stringify({ v: 1, app: 'chat', type: 'chat.nope' }),
    JSON.stringify({ v: 1, app: 'chat', type: 'chat.message', id: 'short', text: 'hi', at: 1, lc: 1 }),
    JSON.stringify({ v: 1, app: 'chat', type: 'chat.message', id: 'abcdefgh12', text: '   ', at: 1, lc: 1 }),
    JSON.stringify({ v: 1, app: 'chat', type: 'chat.message', id: 'abcdefgh12', text: 'x'.repeat(MAX_TEXT + 1), at: 1, lc: 1 }),
    JSON.stringify({ v: 1, app: 'chat', type: 'chat.message', id: 'abcdefgh12', text: 'hi', at: -1, lc: 1 }),
    JSON.stringify({ v: 1, app: 'chat', type: 'chat.message', id: 'abcdefgh12', text: 'hi', at: 1, lc: 0 }),
    JSON.stringify({ v: 1, app: 'chat', type: 'chat.message', id: 'abcdefgh12', text: 'hi', at: 1, lc: 1, re: 'no!' }),
    JSON.stringify({ v: 1, app: 'chat', type: 'chat.message', id: 'abcdefgh12', text: 'hi', at: 1, lc: 1, conv: 'g-abcdefgh', members: [addr('a')] }),
    JSON.stringify({ v: 1, app: 'chat', type: 'chat.message', id: 'abcdefgh12', text: 'hi', at: 1, lc: 1, conv: 'x', members: [addr('a'), addr('b')] }),
    JSON.stringify({ v: 1, app: 'chat', type: 'chat.message', id: 'abcdefgh12', text: 'hi', at: 1, lc: 1, conv: 'g-abcdefgh', members: [addr('a'), addr('a')] }),
    JSON.stringify({ v: 1, app: 'chat', type: 'chat.message', id: 'abcdefgh12', text: 'hi', at: 1, lc: 1, conv: 'g-abcdefgh', members: [addr('a'), 'bob'] }),
    JSON.stringify({ v: 1, app: 'chat', type: 'chat.receipt', ids: [], state: 'read' }),
    JSON.stringify({ v: 1, app: 'chat', type: 'chat.receipt', ids: ['abcdefgh12'], state: 'seen' }),
    JSON.stringify({ v: 1, app: 'chat', type: 'chat.typing', on: 'yes' }),
    JSON.stringify({ v: 1, app: 'chat', type: 'chat.hello', pad: 'x'.repeat(20000) }),
  ];
  for (const b of bad) assert.equal(parsePacket(b), null, b.slice(0, 120));
  assert.equal(parsePacket(42), null);
});

test('records, ordering and delivery rules', () => {
  const ids = Array.from({ length: 50 }, () => newId(1000));
  assert.equal(new Set(ids).size, 50);
  assert.ok(ids.every((id) => /^[a-z0-9]{8,40}$/.test(id)));
  assert.deepEqual([...ids].sort(), ids, 'IDs from one process sort in creation order');

  const r = { from: addr('a'), at: 5, lc: 2, text: 'Hello 👋', re: 'abcdefgh12' };
  assert.deepEqual(decodeMessage(encodeMessage(r)), r);
  assert.equal(decodeMessage('{"v":2}'), null);
  assert.equal(decodeMessage('not json'), null);
  assert.equal(decodeAttempt('{"s":"toString","t":1,"n":1}'), null);
  assert.deepEqual(decodeAttempt('{"s":"sent","t":1,"n":2,"sdk":"x"}'), { s: 'sent', t: 1, n: 2, sdk: 'x' });

  const m = (id: string, from: string, lc: number, at: number) => ({ id, from, lc, at }) as Message;
  // Lamport first: a reply sorts after what it saw, even from a device with a slow clock.
  const list = [m('c', 'b', 2, 1), m('a', 'a', 1, 50), m('b', 'b', 1, 40)];
  assert.deepEqual(list.sort(compareMessages).map((x) => x.id), ['b', 'a', 'c']);

  assert.ok(advances('queued', 'sent') && advances('sent', 'delivered') && advances('delivered', 'read'));
  assert.ok(!advances('read', 'delivered') && !advances('delivered', 'sent'));
  assert.ok(advances('queued', 'failed') && !advances('sent', 'failed') && !advances('delivered', 'failed'));
  assert.ok(advances('failed', 'queued') && advances('failed', 'delivered'));
});

test('contacts: two people with the same name stay distinguishable', () => {
  const labels = labelPeople([...EXAMPLE_CONTACTS, { address: addr('zed'), name: UNKNOWN }]);
  const [north, south, priya] = EXAMPLE_CONTACTS;
  assert.equal(north.name, south.name);
  assert.notEqual(labels.get(north.address), labels.get(south.address));
  assert.match(labels.get(north.address)!, /^Sam Rivera · off1qe…/);
  assert.equal(labels.get(priya.address), 'Priya Nair');
  assert.match(labels.get(addr('zed'))!, /^Unknown sender · off1q/);

  const me = addr('me');
  const ok = fromContact({ v: 1, type: 'contacts.selected', id: 'c1', displayName: '  Ada   Lovelace ', address: addr('ada') }, me);
  assert.deepEqual(ok, { address: addr('ada'), name: 'Ada Lovelace', contactId: 'c1' });
  assert.equal(fromContact({ v: 1, type: 'contacts.selected', id: 'c2', displayName: 'X', address: 'not-an-address' }, me), null);
  assert.equal(fromContact({ v: 1, type: 'contacts.selected', id: 'c3', displayName: 'Me', address: me }, me), null);
  assert.equal(fromContact({ v: 1, type: 'asset.selected', asset: { hash: 'h', size: 1, mime: 'x', name: 'n', holder: 'h' } }, me), null);
});

test('first demo (fixture): a message arrives once, the sender sees delivery, then read', async () => {
  const { bus, alice, a, b, ab, ba } = await pair();
  const id = (await a.send(ab, 'Lunch at noon?'))!;
  await settle();
  assert.deepEqual(texts(b, ba), ['Lunch at noon?']);
  assert.equal(b.conversation(ba)!.members[0].name, UNKNOWN, 'Bob has no contact for Alice yet');
  assert.match(b.label(alice.address), /^Unknown sender · /);
  assert.equal(state(a, id), 'delivered');
  assert.equal(deliveryLabel(a.message(id)!)!.text, 'Delivered');
  assert.equal(b.unread(b.conversation(ba)!), 1);
  await b.markRead(ba);
  await settle();
  assert.equal(state(a, id), 'read');
  assert.equal(b.unread(b.conversation(ba)!), 0);
  await Promise.all([a.close(), b.close()]);
  await bus.close();
});

test('dedupe: duplicated packets and retried sends are stored once and receipted again', async () => {
  const { bus, bob, a, b, ab, ba } = await pair();
  bus.copies = 3;
  const id = (await a.send(ab, 'Once only'))!;
  await settle();
  assert.deepEqual(texts(b, ba), ['Once only']);
  // Lose the receipts, then retry: Bob stores nothing new but receipts again.
  bus.copies = 1;
  let receipts = 0;
  bus.drop = ({ content }) => content.includes('chat.receipt') && ++receipts > 0;
  const id2 = (await a.send(ab, 'Receipt lost'))!;
  await settle();
  assert.equal(state(a, id2), 'sent', 'the device acknowledged it, Chat has not receipted it');
  bus.drop = () => false;
  await a.retry(id2);
  await settle();
  assert.equal(state(a, id2), 'delivered');
  assert.deepEqual(texts(b, ba), ['Once only', 'Receipt lost']);
  assert.equal(state(a, id), 'delivered');
  const docs = await listDocsByPrefix(bob.w.data, LOCAL_SPACE, LOG_PREFIX);
  const stored = await Promise.all(docs.map((d) => bob.w.data.docJson(LOCAL_SPACE, d)));
  assert.equal(stored.reduce((n, j) => n + Object.keys((j as { m: object }).m).length, 0), 2);
  await Promise.all([a.close(), b.close()]);
  await bus.close();
});

test('offline: queued both ways, delivered on reconnect, same order on both sides', async () => {
  const { bus, alice, bob, a, b, ab, ba } = await pair();
  await a.send(ab, 'one');
  await settle();
  bob.goOffline();
  await settle();
  const q1 = (await a.send(ab, 'two (offline)'))!;
  await a.send(ab, 'three (offline)');
  await b.send(ba, 'bob offline reply');
  await settle();
  assert.equal(state(a, q1), 'queued');
  assert.deepEqual(texts(b, ba), ['one', 'bob offline reply']);
  bob.goOnline();
  await settle(40);
  assert.equal(state(a, q1), 'delivered');
  assert.deepEqual(texts(a, ab), texts(b, ba), 'both sides agree on the order');
  assert.equal(texts(a, ab).length, 4);
  // Bob's reply was written with the same Lamport time as Alice's second message.
  const reply = a.conversation(ab)!.messages.find((m) => m.text === 'bob offline reply')!;
  assert.equal(reply.lc, 2);
  assert.equal(alice.problems.length + bob.problems.length, 0);
  await Promise.all([a.close(), b.close()]);
  await bus.close();
});

test('a message that arrives while Chat is closed is held by the workspace inbox and stored once on open', async () => {
  let now = 2_000_000;
  const { bus, bob, a, b, ab, ba } = await pair({ now: () => now });
  await b.close();
  const id = (await a.send(ab, 'Are you there?'))!;
  await settle();
  // Bob's device acknowledged it. Chat is closed, so the workspace inbox holds it.
  assert.equal(state(a, id), 'sent');
  assert.equal((await bob.inbox.status('chat')).held, 1);
  now += 5000;
  // Bob opens Chat: the held copy is replayed into the transcript and receipted.
  // Its hello also makes Alice resend at once; the resend is deduped.
  const b2 = await bob.store({ now: () => now });
  await settle(40);
  assert.deepEqual(texts(b2, ba), ['Are you there?']);
  assert.equal(state(a, id), 'delivered');
  assert.equal((await bob.inbox.status('chat')).held, 0);
  await Promise.all([a.close(), b2.close()]);
  await bus.close();
});

test('the inbox delivers without a resend: Alice closed Chat before Bob opened his', async () => {
  let now = 3_000_000;
  const { bus, alice, bob, a, b, ab, ba } = await pair({ now: () => now });
  await b.close();
  const id = (await a.send(ab, 'Never open together'))!;
  await settle();
  await a.close();
  // Neither Chat is open now. Bob's opens and finds the message.
  const b2 = await bob.store({ now: () => now });
  await settle(40);
  assert.deepEqual(texts(b2, ba), ['Never open together']);
  await b2.close();
  // Bob's receipt waits in Alice's inbox until her Chat opens.
  assert.equal((await alice.inbox.status('chat')).held, 1);
  const a2 = await alice.store({ now: () => now });
  await settle(40);
  assert.equal(state(a2, id), 'delivered');
  await a2.close();
  await bus.close();
});

test('unreceipted messages are resent with backoff while the peer stays reachable', async () => {
  let now = 1_000_000;
  const { bus, a, b, ab, ba } = await pair({ now: () => now, resendMs: 1000 });
  let lost = true;
  bus.drop = ({ content }) => lost && content.includes('chat.message');
  const id = (await a.send(ab, 'lost in transit'))!;
  await settle();
  assert.equal(state(a, id), 'queued', 'no acknowledgement');
  lost = false;
  now += 600;
  a.tick(now);
  await settle();
  assert.equal(b.conversation(ba), null, 'not due yet');
  now += 600;
  a.tick(now);
  await settle();
  assert.deepEqual(texts(b, ba), ['lost in transit']);
  assert.equal(state(a, id), 'delivered');
  assert.equal(a.message(id)!.out[Object.keys(a.message(id)!.out)[0]].n, 2);
  await Promise.all([a.close(), b.close()]);
  await bus.close();
});

test('typing shows, expires, and clears on a message or a lost link', async () => {
  let now = 5_000_000;
  const { bob, a, b, ab, ba } = await pair({ now: () => now, typingTtlMs: 3000, typingEveryMs: 1000 });
  await a.send(ab, 'hi');
  await settle();
  b.typing(ba, 'h');
  b.typing(ba, 'he'); // throttled: one signal
  await settle();
  assert.deepEqual(a.typingIn(ab), [bob.address]);
  now += 3001;
  a.tick(now);
  assert.deepEqual(a.typingIn(ab), [], 'expired');
  now += 1000;
  b.typing(ba, 'hel');
  await settle();
  assert.equal(a.typingIn(ab).length, 1);
  await b.send(ba, 'hello');
  await settle();
  assert.deepEqual(a.typingIn(ab), [], 'cleared by the message');
  now += 3000;
  b.typing(ba, 'again');
  await settle();
  assert.equal(a.typingIn(ab).length, 1);
  bob.goOffline();
  await settle();
  assert.deepEqual(a.typingIn(ab), [], 'cleared when the link drops');
  bob.goOnline();
  b.typing(ba, 'again!');
  await settle();
  assert.equal(a.typingIn(ab).length, 1);
  b.typing(ba, '');
  await settle();
  assert.deepEqual(a.typingIn(ab), [], 'cleared when the draft empties');
  await Promise.all([a.close(), b.close()]);
});

test('restart (fixture): transcript, delivery states, unread and batches reload', async () => {
  const { bus, alice, bob, a, b, ab, ba } = await pair();
  const ids: string[] = [];
  for (let i = 0; i < 150; i++) ids.push((await a.send(ab, `m${i}`))!);
  await settle(60);
  assert.equal(texts(b, ba).length, 150);
  await b.markRead(ba);
  await b.send(ba, 'unread reply');
  await settle(40);
  await Promise.all([a.close(), b.close()]);
  const docs = await listDocsByPrefix(alice.w.data, LOCAL_SPACE, LOG_PREFIX);
  assert.equal(docs.length, 2, '150 messages roll over into two batches');
  const a2 = await alice.store();
  const b2 = await bob.store();
  assert.deepEqual(texts(a2, ab), [...ids.map((_, i) => `m${i}`), 'unread reply']);
  assert.equal(state(a2, ids[0]), 'read');
  assert.equal(a2.unread(a2.conversation(ab)!), 1);
  assert.equal(b2.unread(b2.conversation(ba)!), 0);
  assert.equal(a2.conversation(ab)!.members[0].name, 'Bob');
  // New messages continue the Lamport clock and land in the newest batch.
  const next = (await a2.send(ab, 'after restart'))!;
  await settle();
  assert.equal(a2.message(next)!.lc, 152);
  assert.equal(a2.message(next)!.doc, docs[1]);
  await Promise.all([a2.close(), b2.close()]);
  await bus.close();
});

test('contacts: a picked contact opens a named chat, same names stay apart, examples never send', async () => {
  const bus = new Bus();
  const alice = await bus.peer('alice');
  const a = await alice.store();
  alice.publish({ v: 1, type: 'contacts.selected', id: 'c-1', displayName: 'Sam Rivera', address: addr('samone') });
  await settle();
  assert.equal(a.focus, directId(addr('samone')));
  alice.publish({ v: 1, type: 'contacts.selected', id: 'c-2', displayName: 'Sam Rivera', address: addr('samtwo') });
  await settle();
  assert.equal(a.conversations.length, 2);
  const [l1, l2] = [a.label(addr('samone')), a.label(addr('samtwo'))];
  assert.notEqual(l1, l2);
  assert.ok(l1.startsWith('Sam Rivera · ') && l2.startsWith('Sam Rivera · '));
  assert.equal(a.conversation(directId(addr('samone')))!.members[0].contactId, 'c-1');
  // The name from Contacts replaces a manually typed one.
  alice.publish({ v: 1, type: 'contacts.selected', id: 'c-1', displayName: 'Sam R. (work)', address: addr('samone') });
  await settle();
  assert.equal(a.conversation(directId(addr('samone')))!.members[0].name, 'Sam R. (work)');

  const ex = (await a.openDirect(EXAMPLE_CONTACTS[0]))!;
  assert.equal(a.conversation(ex)!.example, true);
  assert.equal(await a.send(ex, 'hello?'), null);
  assert.equal(alice.problems.length, 1);
  await a.close();
  await bus.close();
});

test('groups fan out to each member with receipts per recipient', async () => {
  const bus = new Bus();
  const [alice, bob, carol] = [await bus.peer('alice'), await bus.peer('bob'), await bus.peer('carol')];
  const [a, b, c] = [await alice.store(), await bob.store(), await carol.store()];
  const g = (await a.createGroup('Trip', [
    { address: bob.address, name: 'Bob' },
    { address: carol.address, name: 'Carol' },
  ]))!;
  assert.ok(g.startsWith('g-'));
  carol.goOffline();
  const id = (await a.send(g, 'Who brings the map?'))!;
  await settle();
  assert.deepEqual(texts(b, g), ['Who brings the map?']);
  assert.equal(b.conversation(g)!.title, 'Trip');
  assert.equal(a.message(id)!.out[bob.address].s, 'delivered');
  assert.equal(state(a, id), 'queued', 'the least advanced recipient');
  carol.goOnline();
  await settle(40);
  assert.equal(state(a, id), 'delivered');
  // Bob replies to everyone, including Carol, whom he learned from the packet.
  await b.send(g, 'I will', id);
  await settle(40);
  assert.deepEqual(texts(c, g), ['Who brings the map?', 'I will']);
  assert.equal(c.conversation(g)!.messages[1].re, id);
  await Promise.all([a.close(), b.close(), c.close()]);
  await bus.close();
});

test('ignores other apps, itself and strangers posing as group members', async () => {
  const { bus, alice, bob, a, b, ba } = await pair();
  const send = (from: string, content: string) =>
    bob.emit({ type: 'message_received', sender: from, content, message_id: 'x' });
  send(alice.address, JSON.stringify({ v: 1, app: 'canvas', type: 'stroke.preview', board: 'b' }));
  send(alice.address, 'plain text from an older client');
  send(bob.address, encodePacket({ type: 'chat.message', id: 'abcdefgh12', text: 'from myself', at: 1, lc: 1 }));
  // A group packet that does not list Bob is refused.
  send(alice.address, encodePacket({ type: 'chat.message', id: 'abcdefgh13', text: 'x', at: 1, lc: 1, conv: 'g-abcdefghij', members: [alice.address, addr('zed')] }));
  await settle();
  assert.equal(b.conversations.length, 0);
  assert.equal(b.conversation(ba), null);
  await Promise.all([a.close(), b.close()]);
  await bus.close();
});

test('Contacts cards name senders, keep same-name cards apart and follow renames', async () => {
  const bus = new Bus();
  const [alice, bob] = [await bus.peer('alice'), await bus.peer('bob')];
  const data = alice.w.data,
    space = alice.w.snapshot().space!;
  // Seeded with Contacts' own write helpers, as the Contacts app would.
  const card = (d: Partial<Draft>): Draft => ({ ...emptyDraft(), ...d });
  const bobCard = card({ given: 'Bob', family: 'Lee', peer: [newEntry('Phone', bob.address)] });
  const bobDoc = await createContact(data, space, bobCard);
  await createContact(data, space, card({ given: 'Bob', family: 'Lee', peer: [newEntry('Mac', addr('otherbob'))] }));

  const a = await alice.store({ contactsMs: 0 });
  const b = await bob.store();
  await b.openDirect({ address: alice.address, name: 'Alice' });
  await b.send(directId(alice.address), 'hi, it is Bob');
  await settle();
  const ab = directId(bob.address);
  const member = a.conversation(ab)!.members[0];
  assert.equal(member.name, 'Bob Lee', 'named from the card that lists his device');
  assert.equal(member.contactId, bobDoc.slice('contacts.card.'.length));

  // The other Bob Lee, chosen in the picker: a separate chat, labelled apart.
  const other = (await a.openDirect({ address: addr('otherbob'), name: 'Bob Lee', contactId: 'x-other' }))!;
  assert.notEqual(other, ab);
  assert.notEqual(a.label(bob.address), a.label(addr('otherbob')));
  assert.match(a.label(bob.address), /^Bob Lee · /);

  // A rename in Contacts reaches the conversation.
  await saveContact(data, space, bobDoc, bobCard, { ...bobCard, given: 'Robert' });
  await settle(40);
  assert.equal(a.conversation(ab)!.members[0].name, 'Robert Lee');
  assert.equal(a.label(bob.address), 'Robert Lee');
  await Promise.all([a.close(), b.close()]);
  await bus.close();
});
