// Real SDK replica tests (createReplicas from @suite/workspace/replicas). Each
// replica runs the Offline Protocol engine's WebAssembly build in Node behind
// a real Workspace, over in-memory links a test can cut. This covers the SDK's
// merge, replication, attachments, encrypted messages and durable restart,
// but not Bonjour, WebRTC, the Python or React Native bindings, or devices.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createReplicas } from '@suite/workspace/replicas';
import type { Workspace } from '@suite/workspace';
import {
  createContact,
  deleteForever,
  emptyDraft,
  listContacts,
  newEntry,
  readContact,
  rebaseDraft,
  saveContact,
  setAvatar,
  setStarred,
  toDraft,
  type Draft,
} from '../shared/contacts';
import { listContactChoices, publishSelection, resolveSelection } from '../shared/export';
import { PREFIX } from '../shared/schema';
import {
  CONTACTS_INBOX,
  RECEIVED_SPACE,
  cardFor,
  dropReceived,
  keepReceived,
  listReceived,
  receivedFrom,
  saveReceived,
  sendCard,
  type Received,
} from '../shared/share';

const opts = { prefix: PREFIX };
const draft = (d: Partial<Draft>): Draft => ({ ...emptyDraft(), ...d });
const read = async (w: Workspace, space: string, doc: string) => (await readContact(w.data, space, doc))!;
const summary = async (w: Workspace, space: string, doc: string) => {
  const c = await read(w, space, doc);
  return { name: c.displayName, phones: c.phone.map((e) => e.value), emails: c.email.map((e) => e.value) };
};

test('first demo: the Mac changes the name while the phone changes the number offline', async () => {
  const net = await createReplicas({ names: ['mac', 'phone'] });
  try {
    const [mac, phone] = net.workspaces;
    const space = net.space!;
    const doc = await createContact(mac.data, space, draft({
      given: 'Jo',
      family: 'March',
      phone: [newEntry('mobile', '+1 555 0100')],
    }));
    await net.converge(opts);

    net.offline(phone);
    // Each device edits from the card as it saw it, like the editor does.
    const onMac = toDraft(await read(mac, space, doc));
    await saveContact(mac.data, space, doc, onMac, { ...onMac, given: 'Josephine' });
    const onPhone = toDraft(await read(phone, space, doc));
    const number = { ...onPhone.phone[0], value: '+1 555 0199' };
    await saveContact(phone.data, space, doc, onPhone, { ...onPhone, phone: [number] });
    await net.settle();
    assert.deepEqual(await summary(mac, space, doc), { name: 'Josephine March', phones: ['+1 555 0100'], emails: [] });
    assert.deepEqual(await summary(phone, space, doc), { name: 'Jo March', phones: ['+1 555 0199'], emails: [] });

    net.online(phone);
    await net.converge(opts);
    for (const w of [mac, phone])
      assert.deepEqual(await summary(w, space, doc), {
        name: 'Josephine March',
        phones: ['+1 555 0199'],
        emails: [],
      });
  } finally {
    await net.close();
  }
});

test('an editor left open on the phone keeps its number when the Mac’s name arrives', async () => {
  const net = await createReplicas({ names: ['mac', 'phone'] });
  try {
    const [mac, phone] = net.workspaces;
    const space = net.space!;
    const doc = await createContact(mac.data, space, draft({ given: 'Ravi', phone: [newEntry('', '555 1000')] }));
    await net.converge(opts);
    // The phone opens the editor and changes the number…
    const base = toDraft(await read(phone, space, doc));
    const mine = { ...base, phone: [{ ...base.phone[0], value: '555 2000' }] };
    // …while the Mac renames the card and the change arrives.
    const macBase = toDraft(await read(mac, space, doc));
    await saveContact(mac.data, space, doc, macBase, { ...macBase, family: 'Patel' });
    await net.converge(opts);
    const current = toDraft(await read(phone, space, doc));
    const { draft: rebased, conflicts } = rebaseDraft(base, mine, current);
    assert.equal(rebased.family, 'Patel');
    assert.deepEqual(conflicts, []);
    await saveContact(phone.data, space, doc, current, rebased);
    await net.converge(opts);
    for (const w of [mac, phone])
      assert.deepEqual(await summary(w, space, doc), { name: 'Ravi Patel', phones: ['555 2000'], emails: [] });
  } finally {
    await net.close();
  }
});

test('the same field changed on both devices settles on one value everywhere', async () => {
  const net = await createReplicas({ names: ['mac', 'phone'] });
  try {
    const [mac, phone] = net.workspaces;
    const space = net.space!;
    const doc = await createContact(mac.data, space, draft({ given: 'Kit' }));
    await net.converge(opts);
    net.offline(phone);
    for (const [w, name] of [[mac, 'Kit M'], [phone, 'Kit P']] as const) {
      const base = toDraft(await read(w, space, doc));
      await saveContact(w.data, space, doc, base, { ...base, given: name });
    }
    net.online(phone);
    await net.converge(opts);
    const a = await summary(mac, space, doc);
    assert.deepEqual(a, await summary(phone, space, doc));
    assert(['Kit M', 'Kit P'].includes(a.name));
  } finally {
    await net.close();
  }
});

test('numbers and emails added on both devices offline are all kept, star and notes merge', async () => {
  const net = await createReplicas({ names: ['mac', 'phone'] });
  try {
    const [mac, phone] = net.workspaces;
    const space = net.space!;
    const doc = await createContact(mac.data, space, draft({ given: 'Uma', notes: 'Neighbour' }));
    await net.converge(opts);
    net.offline(phone);
    let base = toDraft(await read(mac, space, doc));
    await saveContact(mac.data, space, doc, base, {
      ...base,
      phone: [newEntry('home', '555 3000')],
      notes: 'Neighbour, flat 4',
    });
    await setStarred(mac.data, space, doc, true);
    base = toDraft(await read(phone, space, doc));
    await saveContact(phone.data, space, doc, base, {
      ...base,
      phone: [newEntry('mobile', '555 4000')],
      email: [newEntry('home', 'uma@home.test')],
      notes: 'Kind neighbour',
    });
    net.online(phone);
    await net.converge(opts);
    for (const w of [mac, phone]) {
      const c = await read(w, space, doc);
      assert.deepEqual(new Set(c.phone.map((e) => e.value)), new Set(['555 3000', '555 4000']));
      assert.deepEqual(c.email.map((e) => e.value), ['uma@home.test']);
      assert.equal(c.starred, true);
      assert.equal(c.notes, 'Kind neighbour, flat 4');
    }
    assert.deepEqual((await read(mac, space, doc)).phone, (await read(phone, space, doc)).phone);
  } finally {
    await net.close();
  }
});

test('contacts and edits persist across durable restarts, offline and after reconnect', async () => {
  const net = await createReplicas({ names: ['mac', 'phone'], durable: true });
  try {
    const space = net.space!;
    const doc = await createContact(net.workspaces[0].data, space, draft({ given: 'Lee', phone: [newEntry('', '555 5000')] }));
    await net.converge(opts);
    net.offline(1);
    let phone = net.workspaces[1];
    const base = toDraft(await read(phone, space, doc));
    await saveContact(phone.data, space, doc, base, { ...base, phone: [{ ...base.phone[0], value: '555 6000' }] });
    phone = await net.restart(1);
    assert.equal(phone.snapshot().space, space);
    assert.deepEqual((await summary(phone, space, doc)).phones, ['555 6000']);
    const macBase = toDraft(await read(net.workspaces[0], space, doc));
    await saveContact(net.workspaces[0].data, space, doc, macBase, { ...macBase, family: 'Chen' });
    net.online(1);
    await net.converge(opts);
    const mac = await net.restart(0);
    await net.converge(opts);
    for (const w of [mac, net.workspaces[1]])
      assert.deepEqual(await summary(w, space, doc), { name: 'Lee Chen', phones: ['555 6000'], emails: [] });
  } finally {
    await net.close();
  }
});

test('an avatar set on the Mac reaches the phone as verified bytes', async () => {
  const net = await createReplicas({ names: ['mac', 'phone'] });
  try {
    const [mac, phone] = net.workspaces;
    const space = net.space!;
    const doc = await createContact(mac.data, space, draft({ given: 'Pia' }));
    const bytes = Uint8Array.from({ length: 4000 }, (_, i) => (i * 7) % 251);
    const put = await mac.files.put(bytes);
    await setAvatar(mac.data, space, doc, { ...put, mime: 'image/jpeg' });
    await net.converge(opts);
    const avatar = (await read(phone, space, doc)).avatar!;
    assert.equal(avatar.holder, net.addresses[0]);
    assert.equal(await phone.files.read(avatar.hash), null);
    let saved = false;
    const off = phone.onEvent((e) => {
      if (e.type === 'asset_saved' && e.hash === avatar.hash) saved = true;
    });
    await phone.files.request(avatar.holder, avatar.hash, avatar.size);
    await net.waitFor(() => saved, 'avatar bytes');
    off();
    assert.deepEqual(await phone.files.read(avatar.hash), bytes);
  } finally {
    await net.close();
  }
});

test('picker on the phone tells apart two same-name contacts made on the Mac', async () => {
  const net = await createReplicas({ names: ['mac', 'phone'] });
  try {
    const [mac, phone] = net.workspaces;
    const space = net.space!;
    const [, phoneAddr] = net.addresses;
    await createContact(mac.data, space, draft({ given: 'Alex', family: 'Kim', company: 'Acme', peer: [newEntry('Mac', mac.snapshot().address)] }), 'alex-acme');
    await createContact(mac.data, space, draft({ given: 'Alex', family: 'Kim', company: 'Studio', peer: [newEntry('iPhone', phoneAddr)] }), 'alex-studio');
    await net.converge(opts);
    const choices = await listContactChoices(phone.data, space, { requireAddress: true });
    assert.deepEqual(choices.map((c) => [c.displayName, c.detail]), [['Alex Kim', 'Acme'], ['Alex Kim', 'Studio']]);
    const picked = publishSelection(phone, choices.find((c) => c.detail === 'Studio')!)!;
    assert.deepEqual(picked, { v: 1, type: 'contacts.selected', id: 'alex-studio', displayName: 'Alex Kim', address: phoneAddr });
    assert.equal((await resolveSelection(mac.data, space, picked.id, picked.address))!.addressOnCard, true);
  } finally {
    await net.close();
  }
});

test('a card deleted on one device and edited offline on the other comes back', async () => {
  const net = await createReplicas({ names: ['mac', 'phone'] });
  try {
    const [mac, phone] = net.workspaces;
    const space = net.space!;
    const doc = await createContact(mac.data, space, draft({ given: 'Ola' }));
    await net.converge(opts);
    net.offline(phone);
    await deleteForever(mac.data, space, doc);
    const base = toDraft(await read(phone, space, doc));
    await saveContact(phone.data, space, doc, base, { ...base, phone: [newEntry('', '555 7000')] });
    assert.deepEqual(await listContacts(mac.data, space), []);
    let revived = false;
    const off = mac.onEvent((e) => {
      if (e.type === 'data_changed' && e.doc_id === doc) revived = true;
    });
    net.online(phone);
    // The revived document lists its collections in a different order on each
    // replica. `converge` compares canonically, so that still counts as equal.
    await net.converge(opts);
    await net.waitFor(() => revived, 'revived card');
    off();
    assert.deepEqual(await summary(mac, space, doc), await summary(phone, space, doc));
    assert.deepEqual((await summary(mac, space, doc)).phones, ['555 7000']);
  } finally {
    await net.close();
  }
});

test('sharing a card with another person: explicit, encrypted, saved once', async () => {
  // Two people, each with their own personal space. Nothing is shared until
  // one of them sends a card.
  const net = await createReplicas({ names: ['alice', 'bob'], link: false });
  try {
    const [alice, bob] = net.workspaces;
    await alice.create();
    await bob.create();
    const aSpace = alice.snapshot().space!;
    const bSpace = bob.snapshot().space!;
    assert.notEqual(aSpace, bSpace);
    const doc = await createContact(alice.data, aSpace, draft({
      given: 'Alice',
      notes: 'my private notes',
      phone: [newEntry('mobile', '555 8000')],
      peer: [newEntry('Mac', net.addresses[0])],
    }));
    assert.deepEqual(await listContacts(bob.data, bSpace), []);
    const inbox: Received[] = [];
    const seen: string[] = [];
    const off = bob.onEvent((e) => {
      if (e.type === 'message_received') seen.push(String(e.content));
      const r = receivedFrom(e);
      if (r) inbox.push(r);
    });
    let delivered = false;
    const offA = alice.onEvent((e) => {
      if (e.type === 'message_delivered') delivered = true;
    });
    const card = cardFor(await read(alice, aSpace, doc), { phone: false, email: true, peer: true });
    await sendCard(alice, net.addresses[1], card);
    await net.waitFor(() => inbox.length === 1 && delivered, 'card delivered');
    off();
    offA();
    assert(!seen.join().includes('private'));
    assert(!seen.join().includes('555 8000'));
    assert.equal(inbox[0].from, net.addresses[0]);
    const saved = await saveReceived(bob.data, bSpace, inbox[0]);
    await saveReceived(bob.data, bSpace, inbox[0]);
    const list = await listContacts(bob.data, bSpace);
    assert.equal(list.length, 1);
    assert.equal(list[0].doc, saved);
    assert.equal(list[0].displayName, 'Alice');
    assert.deepEqual(list[0].peer.map((e) => e.value), [net.addresses[0]]);
    assert.deepEqual(list[0].phone, []);
    assert.equal(list[0].notes, '');
    // Bob's copy never reaches Alice's space.
    assert.deepEqual((await listContacts(alice.data, aSpace)).map((c) => c.doc), [doc]);
  } finally {
    await net.close();
  }
});

test('a card shared while Contacts is closed is held, kept until a decision, and survives restarts', async () => {
  const net = await createReplicas({ names: ['alice', 'bob', 'bob-phone'], count: 3, link: false, durable: true });
  try {
    const [alice, , bobPhone] = net.workspaces;
    let bob = net.workspaces[1];
    await alice.create();
    await bob.create();
    await bobPhone.join(await bob.issue());
    await net.waitFor(() => bobPhone.snapshot().space === bob.snapshot().space, "Bob's phone to join");
    const aSpace = alice.snapshot().space!;
    const bSpace = bob.snapshot().space!;
    // What useContacts does while the Contacts screen is open.
    const open = (w: Workspace) => {
      const shown: Received[] = [];
      const off = w.onMessage(
        'contacts',
        async (m) => {
          const r = receivedFrom(m.event);
          if (r) {
            await keepReceived(w.data, r);
            shown.push(r);
          }
        },
        CONTACTS_INBOX,
      );
      return { shown, off };
    };
    // Bob opened Contacts once on his Mac, then closed it.
    open(bob).off();
    await bob.inbox.idle();

    const doc = await createContact(alice.data, aSpace, draft({ given: 'Alice', peer: [newEntry('Mac', net.addresses[0])] }));
    await sendCard(alice, net.addresses[1], cardFor(await read(alice, aSpace, doc)));
    await net.waitFor(async () => (await bob.inbox.status('contacts')).held === 1, "the card held on Bob's Mac");

    // Bob's Mac restarts, then Contacts opens and shows the card, but Bob closes it without deciding.
    bob = await net.restart(1);
    const first = open(bob);
    await bob.inbox.idle();
    assert.deepEqual(first.shown.map((r) => r.card.given), ['Alice']);
    first.off();
    assert.equal((await bob.inbox.status('contacts')).held, 0, 'handed over to Contacts');

    // It stays on the device across another restart, and never reaches Bob's phone.
    bob = await net.restart(1);
    const waiting = await listReceived(bob.data);
    assert.deepEqual(waiting.map((r) => [r.card.given, r.from]), [['Alice', net.addresses[0]]]);
    assert.deepEqual(await bobPhone.data.listDocs(RECEIVED_SPACE), []);
    assert.deepEqual(await listContacts(bobPhone.data, bSpace), []);

    // Saving creates one card in Bob's space; the pending copy is then forgotten.
    await saveReceived(bob.data, bSpace, waiting[0]);
    await dropReceived(bob.data, waiting[0].id);
    assert.deepEqual(await listReceived(bob.data), []);
    assert.equal((await listContacts(bob.data, bSpace)).length, 1);
  } finally {
    await net.close();
  }
});

test('reading contacts this device does not hold creates no empty copy', async () => {
  const net = await createReplicas({ count: 1 });
  try {
    const [w] = net.workspaces;
    const space = net.space!;
    assert.equal(await readContact(w.data, space, 'contacts.card.missing'), null);
    assert.deepEqual(await listContactChoices(w.data, space), []);
    assert.deepEqual(await resolveSelection(w.data, space, 'missing', 'off1x'), null);
    assert.deepEqual(await w.data.listDocs(space), []);
  } finally {
    await net.close();
  }
});
