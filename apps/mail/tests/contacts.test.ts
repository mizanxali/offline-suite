// Mail as a consumer of Offline Contacts, against the real SDK
// (createReplicas) and Contacts' own code. Cards are created here with
// Contacts' `createContact`/`saveContact` to stand in for a person using the
// Contacts app; Mail's own code only reads them through Contacts' published
// reader (`apps/contacts/shared/export.ts`) and never writes a card.
import test from 'node:test';
import assert from 'node:assert/strict';
import { listDocsByPrefix } from '@suite/workspace';
import { createContact, emptyDraft, newEntry, readContact, saveContact, toDraft, type Draft as Card } from '../../contacts/shared/contacts';
import { listContactChoices, resolveSelection, selectionFor, type ContactChoice } from '../../contacts/shared/export';
import { cardsByAddress, detail, fromContact, resolveRecipient, senderName } from '../shared/people';
import { INBOX_PREFIX, inboxDoc, sentDoc } from '../shared/schema';
import { addRecipient, createDraft, readDraft, readLetter, sendDraft } from '../shared/store';
import { converge, countLetters, people, postmen } from './helpers';

const card = (d: Partial<Card>): Card => ({ ...emptyDraft(), ...d });

test('two contacts named the same: the picker’s choice is told apart, addressed by ID and device, and delivered to the right one', async () => {
  const { net, alice, bobSpace, addresses } = await people();
  const [mac, phone, bob] = net.workspaces;
  const [, phoneAddr, bobAddr] = addresses;
  const otherSam = 'off1qsamrivera0other0device00000000000000';
  const mail = postmen([
    [phone, alice],
    [bob, bobSpace],
  ]);
  try {
    // Alice keeps two cards with one name, on her Mac. Bob keeps a card for Alice's phone.
    const studio = await createContact(mac.data, alice, card({ given: 'Sam', family: 'Rivera', company: 'Studio', peer: [newEntry('Mac', bobAddr)] }));
    await createContact(mac.data, alice, card({ given: 'Sam', family: 'Rivera', company: 'Workshop', peer: [newEntry('iPhone', otherSam)] }));
    await createContact(bob.data, bobSpace, card({ given: 'Alice', family: 'Lee', peer: [newEntry('iPhone', phoneAddr)] }));
    await converge(net, [mac, phone], alice, 'contacts.');

    // The phone reads the cards through Contacts' reader, as the embedded picker does.
    const choices = await listContactChoices(phone.data, alice, { requireAddress: true });
    const sams = choices.filter((c) => c.displayName === 'Sam Rivera');
    assert.equal(sams.length, 2);
    assert.notEqual(sams[0].detail, sams[1].detail, 'the picker tells them apart');
    const pickedStudio = sams.find((c) => c.detail.includes('Studio'))!;

    // Picking yields `contacts.selected`; Mail stores the contact ID and address.
    const event = selectionFor(pickedStudio)!;
    const r = fromContact(event)!;
    assert.deepEqual(r, { address: bobAddr, name: 'Sam Rivera', contact: pickedStudio.id });
    const { doc } = await createDraft(phone.data, alice, phoneAddr, { body: 'Hello Sam' });
    await addRecipient(phone.data, alice, doc, r);
    const otherSamChoice = sams.find((c) => c !== pickedStudio)!;
    await addRecipient(phone.data, alice, doc, fromContact(selectionFor(otherSamChoice)!)!);
    let d = (await readDraft(phone.data, alice, doc))!;
    assert.equal(d.to.length, 2, 'two people, one name, two recipients');
    const resolved = d.to.map((x) => resolveRecipient(x, choices));
    assert.notEqual(resolved[0].cardDetail + detail(d.to[0], d.to), resolved[1].cardDetail + detail(d.to[1], d.to));
    // Send only to the Studio Sam.
    await phone.data.mapDelete(alice, doc, 'to', otherSam);
    await phone.data.mapDelete(alice, doc, 'to_contact', otherSam);
    await phone.data.flush(alice, doc);
    d = (await readDraft(phone.data, alice, doc))!;
    const id = await sendDraft(phone.data, alice, phoneAddr, 'Alice', d, () => true);
    await mail.list[0].retry(id);
    await net.waitFor(async () => (await readLetter(phone.data, alice, sentDoc(id)))?.delivery[0].state === 'delivered', 'delivery');
    assert.deepEqual(await listDocsByPrefix(bob.data, bobSpace, INBOX_PREFIX), [inboxDoc(id)]);

    // Bob's Mail names the sender from his card for her device, not from her claim.
    const got = (await readLetter(bob.data, bobSpace, inboxDoc(id)))!;
    const bobCards = await listContactChoices(bob.data, bobSpace);
    assert.deepEqual(senderName(got.from, got.fromName, cardsByAddress(bobCards)), { name: 'Alice Lee', known: true, detail: '' });
    assert.equal(senderName(got.from, 'Mallory', new Map()).name, 'Mallory', 'without a card the claim is shown, labelled by the screens');

    // Alice renames the card on the Mac. The sent letter shows the new name by contact ID.
    const before = toDraft((await readContact(mac.data, alice, studio))!);
    await saveContact(mac.data, alice, studio, before, { ...before, given: 'Samantha' });
    await converge(net, [mac, phone], alice, 'contacts.');
    const sent = (await readLetter(phone.data, alice, sentDoc(id)))!;
    let now = resolveRecipient(sent.to[0], await listContactChoices(phone.data, alice));
    assert.equal(now.name, 'Samantha Rivera');
    assert.equal(now.renamed, true);
    assert.equal(now.stale, false);
    const sel = await resolveSelection(phone.data, alice, sent.to[0].contact, bobAddr);
    assert.equal(sel?.addressOnCard, true, 'agrees with Contacts’ own resolveSelection');

    // The card drops that device: Mail flags the stored address as no longer on the card.
    const renamed = toDraft((await readContact(mac.data, alice, studio))!);
    await saveContact(mac.data, alice, studio, renamed, { ...renamed, peer: [] });
    await converge(net, [mac, phone], alice, 'contacts.');
    now = resolveRecipient(sent.to[0], await listContactChoices(phone.data, alice));
    assert.equal(now.stale, true);
    assert.equal((await resolveSelection(phone.data, alice, sent.to[0].contact, bobAddr))?.addressOnCard, false);
    assert.equal(sent.to[0].address, bobAddr, 'the letter keeps the address it was sent to');
  } finally {
    mail.stop();
    await net.close();
  }
});

test('no inbox opt-in on the recipient’s device (an older host, or opted out): the letter goes at once when their Mail opens and says hello, not on the next backoff', async () => {
  const { net, alice, bobSpace, addresses } = await people();
  const [, phone, bob] = net.workspaces;
  const [, phoneAddr, bobAddr] = addresses;
  // Long backoff and grace: only the hello can trigger the resend in time.
  const alicePost = postmen([[phone, alice]], { retryMs: 60_000, graceMs: 60_000, minGapMs: 50 });
  let bobPost: ReturnType<typeof postmen> | null = null;
  try {
    // The host opts Mail in at startup; remove it to exercise the resend fallback.
    await bob.inbox.register('mail', null);
    await createContact(bob.data, bobSpace, card({ given: 'Alice', peer: [newEntry('iPhone', phoneAddr)] }));
    const { doc } = await createDraft(phone.data, alice, phoneAddr, { body: 'Are you there?', to: [{ address: bobAddr, name: 'Bob', contact: '' }] });
    const id = await sendDraft(phone.data, alice, phoneAddr, 'Alice', (await readDraft(phone.data, alice, doc))!, () => true);
    await alicePost.list[0].retry(id);
    await net.waitFor(async () => (await readLetter(phone.data, alice, sentDoc(id)))?.delivery[0].state === 'reached', 'the SDK acknowledgement');
    await net.settle(300);
    assert.deepEqual(await listDocsByPrefix(bob.data, bobSpace, INBOX_PREFIX), [], 'dropped: Mail is closed and not opted in on Bob’s device');
    assert.equal((await bob.inbox.status('mail')).held, 0, 'nothing held without an opt-in');
    assert.equal(alicePost.list[0].backoff(1), 60_000);
    assert.equal(alicePost.list[0].backoff(30), 600_000, 'backoff doubles up to a 10 minute cap');

    bobPost = postmen([[bob, bobSpace]]);
    await net.waitFor(async () => (await readLetter(phone.data, alice, sentDoc(id)))?.delivery[0].state === 'delivered', 'delivery after hello', 3000);
    assert.deepEqual(await listDocsByPrefix(bob.data, bobSpace, INBOX_PREFIX), [inboxDoc(id)]);
  } finally {
    alicePost.stop();
    bobPost?.stop();
    await net.close();
  }
});

test('resolveRecipient and senderName without a device', () => {
  const choice = (id: string, name: string, address: string, d = ''): ContactChoice => ({
    id,
    doc: `contacts.card.${id}`,
    displayName: name,
    detail: d,
    addresses: address ? [{ id: 'e1', label: '', address }] : [],
    emails: [],
    phones: [],
    starred: false,
    avatar: null,
  });
  const A = 'off1qaaaa000000000000000000000000000000000';
  const B = 'off1qbbbb000000000000000000000000000000000';
  const cards = [choice('c1', 'Jo March', A, 'Acme'), choice('c2', 'Jo March', B, 'Beta')];
  // Typed by hand: matched to the one card listing the address.
  assert.deepEqual(resolveRecipient({ address: B, name: 'jo', contact: '' }, cards), {
    address: B,
    name: 'Jo March',
    contact: 'c2',
    renamed: true,
    stale: false,
    cardDetail: 'Beta',
  });
  // A card that was deleted.
  assert.equal(resolveRecipient({ address: A, name: 'Jo', contact: 'gone1' }, cards).stale, true);
  // Examples are never matched to cards.
  assert.equal(resolveRecipient({ address: A, name: 'Ex', contact: 'example:x' }, cards).name, 'Ex');
  // Two cards listing one device are both named.
  const shared = [choice('c1', 'Jo', A), choice('c3', 'Meg', A)];
  assert.equal(senderName(A, 'claim', cardsByAddress(shared)).name, 'Jo or Meg');
});

test('Mail closed on both sides (workspace inbox): a letter and its receipt arrive although both Mails are never open at once, with no resend', async () => {
  const { net, alice, bobSpace, addresses } = await people();
  const [, phone, bob] = net.workspaces;
  const [, phoneAddr, bobAddr] = addresses;
  const sent = countLetters(phone);
  const slow = { retryMs: 60_000, graceMs: 60_000, minGapMs: 50 };
  try {
    // Bob opened Mail once on this device, which opts Mail into the inbox, then closed it.
    postmen([[bob, bobSpace]], slow).stop();
    const alicePost = postmen([[phone, alice]], slow);
    const { doc } = await createDraft(phone.data, alice, phoneAddr, { body: 'While you were out', to: [{ address: bobAddr, name: 'Bob', contact: '' }] });
    const id = await sendDraft(phone.data, alice, phoneAddr, 'Alice', (await readDraft(phone.data, alice, doc))!, () => true);
    await alicePost.list[0].retry(id);
    await net.waitFor(async () => (await readLetter(phone.data, alice, sentDoc(id)))?.delivery[0].state === 'reached', 'the SDK acknowledgement');
    await alicePost.list[0].idle();
    alicePost.stop();
    await net.waitFor(async () => (await bob.inbox.status('mail')).held === 1, 'the letter held on Bob’s device');
    assert.deepEqual(await listDocsByPrefix(bob.data, bobSpace, INBOX_PREFIX), [], 'not filed while Mail is closed');

    // Bob's Mail opens alone: the held letter is filed and receipted.
    const bobPost = postmen([[bob, bobSpace]], slow);
    await net.waitFor(async () => (await listDocsByPrefix(bob.data, bobSpace, INBOX_PREFIX)).length === 1, 'the letter filed');
    assert.deepEqual(await listDocsByPrefix(bob.data, bobSpace, INBOX_PREFIX), [inboxDoc(id)]);
    await bobPost.list[0].idle();
    bobPost.stop();

    // Alice's Mail was closed: the receipt waited in her inbox.
    await net.waitFor(async () => (await phone.inbox.status('mail')).held === 1, 'the receipt held on Alice’s phone');
    const again = postmen([[phone, alice]], slow);
    await net.waitFor(async () => (await readLetter(phone.data, alice, sentDoc(id)))?.delivery[0].state === 'delivered', 'delivered');
    assert.equal(sent.letters, 1, 'one copy, no resend');
    again.stop();
  } finally {
    await net.close();
  }
});
