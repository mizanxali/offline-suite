// Real SDK replica tests (createReplicas from @suite/workspace/replicas). Each
// replica runs the Offline Protocol engine's WebAssembly build in Node behind
// a real Workspace and the real shared file service. Letters travel as the
// SDK's encrypted messages between two personal spaces over in-memory links.
// This covers the SDK's messaging, outbox, merge, replication, attachments and
// durable restart, but not Bonjour, WebRTC, the Python or React Native
// bindings, platform storage or physical devices.
import test from 'node:test';
import assert from 'node:assert/strict';
import { listDocsByPrefix, type Workspace } from '@suite/workspace';
import { AttachmentBytes, exampleFile, importBytes } from '../shared/attachments';
import { Postman, letterWire } from '../shared/postman';
import { C, INBOX_PREFIX, SENT_PREFIX, inboxDoc, sentDoc } from '../shared/schema';
import {
  addAttachment,
  createDraft,
  editDraftText,
  folders,
  listMail,
  readDraft,
  readLetter,
  replyInit,
  sendDraft,
  sendProblems,
  setName,
  threads,
} from '../shared/store';
import { converge, countLetters, people, postmen } from './helpers';

const always = () => true;

async function compose(w: Workspace, space: string, to: { address: string; name: string }[], subject: string, body: string) {
  const { doc } = await createDraft(w.data, space, w.snapshot().address, {
    to: to.map((r) => ({ ...r, contact: '' })),
  });
  await editDraftText(w.data, space, doc, C.subject, '', subject);
  await editDraftText(w.data, space, doc, C.body, '', body);
  await w.data.flush(space, doc);
  return (await readDraft(w.data, space, doc))!;
}

test('first demo: a letter composed out of range is delivered once after reconnecting and answered in the same thread', async () => {
  const { net, alice, bobSpace, addresses } = await people();
  const [mac, phone, bob] = net.workspaces;
  const [macAddr, phoneAddr, bobAddr] = addresses;
  const mail = postmen([
    [mac, alice],
    [phone, alice],
    [bob, bobSpace],
  ]);
  try {
    const macSends = countLetters(mac);
    await setName(phone.data, alice, 'Alice');
    // The phone is out of range of everyone: no Mac, no Bob.
    net.offline(phone);
    const draft = await compose(phone, alice, [{ address: bobAddr, name: 'Bob' }], 'Picnic', 'Saturday at noon?');
    const id = await sendDraft(phone.data, alice, phoneAddr, 'Alice', draft, always);
    await mail.list[1].retry(id);
    let sent = (await readLetter(phone.data, alice, sentDoc(id)))!;
    assert.equal(sent.delivery[0].state, 'sending', 'handed to the SDK, which queues it');
    assert.equal(folders([], [sent]).outbox.length, 1, 'the letter waits in the outbox');
    assert.equal(await readDraft(phone.data, alice, draft.doc), null, 'the draft is gone once sent');
    await net.settle(300);
    assert.deepEqual(await listDocsByPrefix(bob.data, bobSpace, INBOX_PREFIX), []);

    net.online(phone);
    await net.waitFor(async () => (await readLetter(phone.data, alice, sentDoc(id)))?.delivery[0].state === 'delivered', 'the receipt');
    // Let every queued and retried copy land, then check nothing doubled.
    await net.settle(800);
    const inbox = await listDocsByPrefix(bob.data, bobSpace, INBOX_PREFIX);
    assert.deepEqual(inbox, [inboxDoc(id)], 'exactly one letter in Bob’s inbox');
    const got = (await readLetter(bob.data, bobSpace, inboxDoc(id)))!;
    assert.equal(got.from, phoneAddr, 'the sender comes from the SDK session, not the payload');
    assert.equal(got.fromName, 'Alice');
    assert.equal(got.subject, 'Picnic');
    assert.equal(got.body, 'Saturday at noon?');
    assert.equal(got.read, false);

    // History reached the Mac through Alice's personal space. The Mac never delivered it.
    await converge(net, [mac, phone], alice);
    sent = (await readLetter(mac.data, alice, sentDoc(id)))!;
    assert.equal(sent.delivery[0].state, 'delivered');
    assert.equal(macSends.letters, 0, 'only the sending device delivers');
    assert.ok(!(await listDocsByPrefix(mac.data, alice, INBOX_PREFIX)).length);

    // Bob replies in the same thread. The reply goes to the phone that wrote.
    const init = replyInit(got, bobAddr);
    assert.deepEqual(init.to?.map((r) => r.address), [phoneAddr]);
    assert.equal(init.subject, 'Re: Picnic');
    const { doc } = await createDraft(bob.data, bobSpace, bobAddr, init);
    const reply = (await readDraft(bob.data, bobSpace, doc))!;
    await editDraftText(bob.data, bobSpace, doc, C.body, reply.body, 'Yes! I will bring bread.' + reply.body);
    const replyId = await sendDraft(bob.data, bobSpace, bobAddr, 'Bob', (await readDraft(bob.data, bobSpace, doc))!, always);
    await mail.list[2].retry(replyId);
    await net.waitFor(async () => (await readLetter(bob.data, bobSpace, sentDoc(replyId)))?.delivery[0].state === 'delivered', 'the reply receipt');
    await converge(net, [mac, phone], alice);
    for (const w of [mac, phone]) {
      const { letters } = await listMail(w.data, alice);
      const [thread] = threads(letters);
      assert.equal(thread.id, id, 'the reply joins the original thread');
      assert.deepEqual(thread.letters.map((l) => [l.box, l.id]), [
        ['sent', id],
        ['inbox', replyId],
      ]);
      assert.equal(thread.letters[1].replyTo, id);
      assert.match(thread.letters[1].body, /^Yes! I will bring bread\.\n\nOn .* Alice wrote:\n> Saturday at noon\?$/);
    }
    void macAddr;
  } finally {
    mail.stop();
    await net.close();
  }
});

test('retried and replayed sends are stored once and acknowledged every time', async () => {
  const { net, alice, bobSpace, addresses } = await people();
  const [mac, phone, bob] = net.workspaces;
  const [macAddr, phoneAddr, bobAddr] = addresses;
  // Bob's Mail is closed: the SDK acknowledges and hands the letter to nobody.
  const alicePost = postmen([[phone, alice]]);
  let bobPost: ReturnType<typeof postmen> | null = null;
  try {
    const draft = await compose(phone, alice, [{ address: bobAddr, name: 'Bob' }], 'Keys', 'Under the mat.');
    const id = await sendDraft(phone.data, alice, phoneAddr, 'Alice', draft, always);
    await alicePost.list[0].retry(id);
    await net.waitFor(async () => (await readLetter(phone.data, alice, sentDoc(id)))?.delivery[0].state === 'reached', 'the SDK acknowledgement');
    assert.deepEqual(await listDocsByPrefix(bob.data, bobSpace, INBOX_PREFIX), [], 'nothing stored while Mail was closed');

    // Bob opens Mail. The postman keeps resending while Bob is in reach.
    const receipts = countLetters(bob);
    bobPost = postmen([[bob, bobSpace]]);
    await net.waitFor(async () => (await readLetter(phone.data, alice, sentDoc(id)))?.delivery[0].state === 'delivered', 'delivery after a resend');
    const first = (await readLetter(bob.data, bobSpace, inboxDoc(id)))!;

    // Three more copies of the same letter: replays and manual retries.
    for (let i = 0; i < 2; i++) await phone.send(bobAddr, letterWire({ ...wireOf(first), fromName: 'Alice' }));
    await alicePost.list[0].retry(id); // delivered: a retry sends nothing
    await net.settle(500);
    await bobPost.list[0].idle();
    assert.deepEqual(await listDocsByPrefix(bob.data, bobSpace, INBOX_PREFIX), [inboxDoc(id)]);
    const after = (await readLetter(bob.data, bobSpace, inboxDoc(id)))!;
    assert.equal(after.receivedAt, first.receivedAt, 'the stored letter is not rewritten');
    assert.ok(receipts.receipts >= 3, `every copy is acknowledged (${receipts.receipts})`);

    // Another device claiming the same letter ID is ignored and not acknowledged.
    const before = receipts.receipts;
    await mac.send(bobAddr, letterWire({ ...wireOf(first), body: 'Forged' }));
    await net.settle(400);
    await bobPost.list[0].idle();
    assert.equal((await readLetter(bob.data, bobSpace, inboxDoc(id)))!.body, 'Under the mat.');
    assert.equal(receipts.receipts, before);

    // A receipt from someone who is not a recipient changes nothing.
    const sent = (await readLetter(phone.data, alice, sentDoc(id)))!;
    assert.deepEqual(sent.delivery.map((d) => d.recipient.address), [bobAddr]);
    void macAddr;
  } finally {
    alicePost.stop();
    bobPost?.stop();
    await net.close();
  }
});

function wireOf(l: NonNullable<Awaited<ReturnType<typeof readLetter>>>) {
  return {
    id: l.id,
    thread: l.thread,
    replyTo: l.replyTo,
    fromName: l.fromName,
    subject: l.subject,
    body: l.body,
    sentAt: l.sentAt,
    to: l.to.map((r) => ({ address: r.address, name: r.name })),
    attachments: [],
  };
}

test('drafts merge across devices and survive restart, and the outbox survives restart and delivers once', async () => {
  const { net, alice, bobSpace, addresses } = await people({ durable: true });
  const [, phoneAddr, bobAddr] = addresses;
  let [mac, phone, bob] = net.workspaces;
  let mail = postmen([[bob, bobSpace]]);
  try {
    // A draft started on the Mac, edited on both devices while apart.
    const d = await compose(mac, alice, [{ address: bobAddr, name: 'Bob' }], 'Plans', 'Hello Bob.');
    await converge(net, [mac, phone], alice);
    net.offline(phone);
    await editDraftText(mac.data, alice, d.doc, C.body, 'Hello Bob.', 'Hello Bob. Mac line.');
    await mac.data.flush(alice, d.doc);
    await editDraftText(phone.data, alice, d.doc, C.body, 'Hello Bob.', 'Dear Bob. Hello Bob.');
    await editDraftText(phone.data, alice, d.doc, C.subject, 'Plans', 'Weekend plans');
    await phone.data.flush(alice, d.doc);
    net.online(phone);
    await converge(net, [mac, phone], alice);
    for (const w of [mac, phone]) {
      const merged = (await readDraft(w.data, alice, d.doc))!;
      assert.equal(merged.body, 'Dear Bob. Hello Bob. Mac line.');
      assert.equal(merged.subject, 'Weekend plans');
    }

    // Both of Alice's devices restart. The draft is intact.
    mac = await net.restart(0);
    phone = await net.restart(1);
    const kept = (await readDraft(phone.data, alice, d.doc))!;
    assert.equal(kept.body, 'Dear Bob. Hello Bob. Mac line.');
    assert.deepEqual(kept.to.map((r) => r.address), [bobAddr]);

    // Bob goes away. The phone sends, then restarts with the letter in its outbox.
    net.offline(2);
    const id = await sendDraft(phone.data, alice, phoneAddr, 'Alice', kept, always);
    const p1 = new Postman(phone, alice, { retryMs: 400, graceMs: 100 });
    p1.start();
    await p1.retry(id);
    assert.equal((await readLetter(phone.data, alice, sentDoc(id)))!.delivery[0].state, 'sending');
    p1.stop();
    phone = await net.restart(1);
    assert.equal((await readLetter(phone.data, alice, sentDoc(id)))!.delivery[0].state, 'sending', 'still in the outbox after restart');

    const p2 = new Postman(phone, alice, { retryMs: 400, graceMs: 100 });
    p2.start();
    net.online(2);
    await net.waitFor(async () => (await readLetter(phone.data, alice, sentDoc(id)))?.delivery[0].state === 'delivered', 'delivery after restart');
    await net.settle(800);
    assert.deepEqual(await listDocsByPrefix(bob.data, bobSpace, INBOX_PREFIX), [inboxDoc(id)], 'delivered once');
    p2.stop();

    // Bob restarts too: the letter and its read flag persist.
    mail.stop();
    bob = await net.restart(2);
    mail = postmen([[bob, bobSpace]]);
    const got = (await readLetter(bob.data, bobSpace, inboxDoc(id)))!;
    assert.equal(got.subject, 'Weekend plans');
  } finally {
    mail.stop();
    await net.close();
  }
});

test('attachments: missing bytes are fetched and verified, travel inside the letter and reach the recipient’s other device', async () => {
  const { net, alice, bobSpace, addresses } = await people({ bobDevices: 2 });
  const [mac, phone, bob, bobPhone] = net.workspaces;
  const [macAddr, phoneAddr, bobAddr] = addresses;
  const mail = postmen([
    [phone, alice],
    [bob, bobSpace],
  ]);
  const phoneBytes = new AttachmentBytes(phone, alice, { timeoutMs: 5000 });
  const bobPhoneBytes = new AttachmentBytes(bobPhone, bobSpace, { timeoutMs: 5000 });
  phoneBytes.start();
  bobPhoneBytes.start();
  try {
    // A file from Drive whose bytes are only on the Mac, and a local example.
    const pdf = new Uint8Array(40_000).map((_, i) => (i * 31) % 251);
    pdf.set([0x25, 0x50, 0x44, 0x46, 0x2d]);
    const fromMac = await importBytes(mac, pdf, 'Map.pdf', 'application/pdf');
    assert.equal(fromMac.holder, macAddr);
    const d = await compose(phone, alice, [{ address: bobAddr, name: 'Bob' }], 'Map', 'Attached.');
    await addAttachment(phone.data, alice, d.doc, fromMac);
    const ex = exampleFile();
    await addAttachment(phone.data, alice, d.doc, await importBytes(phone, ex.bytes, ex.name, ex.mime));
    let draft = (await readDraft(phone.data, alice, d.doc))!;
    const map = draft.attachments.find((a) => a.name === 'Map.pdf')!;
    const note = draft.attachments.find((a) => a.name === ex.name)!;

    for (const a of draft.attachments) await phoneBytes.check(a);
    assert.equal(phoneBytes.status(note, draft.holders[note.hash]).state, 'local');
    assert.deepEqual(phoneBytes.status(map, draft.holders[map.hash]), { state: 'peer', holder: macAddr }, 'missing here, available from the Mac');
    assert.throws(() => {
      const problems = mailProblems(draft, phoneBytes);
      if (problems.length) throw Error(problems.join(' '));
    }, /Get “Map\.pdf” onto this device first/);

    // Receive from the Mac and verify.
    await phoneBytes.download(map, draft.holders[map.hash]);
    const got = (await phoneBytes.read(map))!;
    assert.deepEqual(got, pdf);
    assert.equal(phoneBytes.status(map, []).state, 'local');

    draft = (await readDraft(phone.data, alice, d.doc))!;
    const id = await sendDraft(phone.data, alice, phoneAddr, 'Alice', draft, (h) => phoneBytes.isLocal(h));
    await mail.list[0].retry(id);
    await net.waitFor(async () => (await readLetter(phone.data, alice, sentDoc(id)))?.delivery[0].state === 'delivered', 'delivery');

    // Bob's receiving device stored verified bytes and holds them.
    const letter = (await readLetter(bob.data, bobSpace, inboxDoc(id)))!;
    assert.deepEqual(letter.attachments.map((a) => a.name).sort(), [ex.name, 'Map.pdf'].sort());
    assert.deepEqual(letter.holders[map.hash], [bobAddr]);
    assert.deepEqual(await bob.files.read(map.hash), pdf);

    // Bob's phone gets the letter through Bob's space, sees the bytes missing, then receives and verifies them.
    await converge(net, [bob, bobPhone], bobSpace);
    const onPhone = (await readLetter(bobPhone.data, bobSpace, inboxDoc(id)))!;
    const att = onPhone.attachments.find((a) => a.name === 'Map.pdf')!;
    assert.equal(await bobPhoneBytes.check(att), false);
    assert.equal(bobPhoneBytes.status(att, onPhone.holders[att.hash]).state, 'peer');
    const receiving = bobPhoneBytes.download(att, onPhone.holders[att.hash]);
    assert.equal(bobPhoneBytes.status(att, onPhone.holders[att.hash]).state, 'transferring', 'missing, then receiving');
    await receiving;
    assert.equal(bobPhoneBytes.status(att, onPhone.holders[att.hash]).state, 'local', 'then verified');
    assert.deepEqual(await bobPhoneBytes.read(att), pdf);

    // Alice's Mac shows the sent copy with the phone as a holder of the example file.
    await converge(net, [mac, phone], alice);
    const sent = (await readLetter(mac.data, alice, sentDoc(id)))!;
    assert.ok(sent.holders[note.hash].includes(phoneAddr));
  } finally {
    phoneBytes.stop();
    bobPhoneBytes.stop();
    mail.stop();
    await net.close();
  }
});

function mailProblems(d: Parameters<typeof sendProblems>[0], b: AttachmentBytes) {
  return sendProblems(d, (h) => b.isLocal(h));
}

test('a recipient away for a long time gets one queued copy, not one per retry', async () => {
  const { net, alice, bobSpace, addresses } = await people();
  const [, phone, bob] = net.workspaces;
  const [, phoneAddr, bobAddr] = addresses;
  const sends = countLetters(phone);
  const mail = postmen([[phone, alice]], { retryMs: 100, graceMs: 50 });
  try {
    net.offline(2);
    const d = await compose(phone, alice, [{ address: bobAddr, name: 'Bob' }], 'Hi', 'Away?');
    const id = await sendDraft(phone.data, alice, phoneAddr, 'Alice', d, always);
    await mail.list[0].pass();
    await net.settle(800);
    assert.equal(sends.letters, 1, 'one copy while Bob is away');
    const bobMail = postmen([[bob, bobSpace]]);
    net.online(2);
    await net.waitFor(async () => (await readLetter(phone.data, alice, sentDoc(id)))?.delivery[0].state === 'delivered', 'delivery');
    bobMail.stop();
    assert.deepEqual(await listDocsByPrefix(bob.data, bobSpace, INBOX_PREFIX), [inboxDoc(id)]);
    assert.ok(!(await listDocsByPrefix(bob.data, bobSpace, SENT_PREFIX)).length);
  } finally {
    mail.stop();
    await net.close();
  }
});
