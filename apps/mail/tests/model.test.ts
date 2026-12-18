// In-memory fixture (createTestWorkspace: one device, no networking, merging
// or persistence) and pure logic tests. Delivery between people, merges and
// restarts are in sync.test.ts against the real SDK.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createTestWorkspace } from '@suite/workspace/testing';
import { listDocsByPrefix } from '@suite/workspace';
import type { Integration } from '@suite/contracts';
import { availability, attachableFiles, inlineHashes, describe as describeAvailability, fromSelected, importBytes, exampleFile, AttachmentBytes } from '../shared/attachments';
import { formatSize, sha256, sha256Sync, toBase64 } from '../shared/bytes';
import { EXAMPLE_CONTACTS, correspondents, detail, fromContact, fromTyped, pickerList } from '../shared/people';
import { letterWire, receiptWire } from '../shared/postman';
import {
  C,
  MAX_BODY_BYTES,
  MAX_INLINE_BYTES,
  MAX_SHARED_BYTES,
  deliveryState,
  draftDoc,
  parseLetter,
  parseWire,
  validAddress,
  type Letter,
  type WireLetter,
} from '../shared/schema';
import {
  MailError,
  addAttachment,
  addRecipient,
  createDraft,
  discardDraft,
  editDraftText,
  folders,
  listMail,
  markRead,
  readDraft,
  readLetter,
  readName,
  rebase,
  removeRecipient,
  replyInit,
  replySubject,
  sendDraft,
  sendProblems,
  setName,
  threads,
} from '../shared/store';

const A = 'off1qalice0device0000000000000000000000000';
const B = 'off1qbob0device00000000000000000000000000';
const B2 = 'off1qbob0other0device000000000000000000000';
const hash = (s: string) => createHash('sha256').update(s).digest('hex');

const wire = (over: Partial<WireLetter> = {}): WireLetter => ({
  id: 'mx1abc-0000000001',
  thread: 'mx1abc-0000000001',
  replyTo: '',
  fromName: 'Alice',
  subject: 'Hello',
  body: 'Hi Bob',
  sentAt: 1_700_000_000_000,
  to: [{ address: B, name: 'Bob' }],
  attachments: [],
  ...over,
});

test('wire format: accepts Mail version 1 only and validates every field', () => {
  const ok = parseWire(letterWire(wire()));
  assert.equal(ok?.type, 'letter');
  assert.deepEqual(parseWire(receiptWire('mx1abc-0000000001')), { v: 1, app: 'mail', type: 'receipt', id: 'mx1abc-0000000001' });
  // Other apps' messages and versions are ignored.
  assert.equal(parseWire(JSON.stringify({ v: 1, app: 'chat', type: 'letter', letter: wire() })), null);
  assert.equal(parseWire(JSON.stringify({ v: 2, app: 'mail', type: 'letter', letter: wire() })), null);
  assert.equal(parseWire('not json'), null);
  assert.equal(parseWire(42), null);
  assert.equal(parseWire(letterWire(wire({ id: 'bad id' }))), null);
  assert.equal(parseWire(letterWire(wire({ to: [] }))), null);
  assert.equal(parseWire(letterWire(wire({ to: [{ address: 'someone@example.com', name: 'X' }] }))), null);
  assert.equal(parseWire(letterWire(wire({ body: 'x'.repeat(MAX_BODY_BYTES + 1) }))), null);
  assert.equal(parseWire(letterWire(wire({ body: 'é'.repeat(MAX_BODY_BYTES / 2) }))) !== null, true);
  assert.equal(parseWire(letterWire(wire({ body: 'é'.repeat(MAX_BODY_BYTES / 2 + 1) }))), null, 'limit counts UTF-8 bytes');
  // An attachment's base64 must decode to exactly its declared size.
  const bytes = new Uint8Array([1, 2, 3, 4, 5]);
  const good = { hash: hash('x'), size: 5, name: 'a.bin', mime: 'application/octet-stream', data: toBase64(bytes) };
  assert.ok(parseWire(letterWire(wire({ attachments: [good] }))));
  assert.equal(parseWire(letterWire(wire({ attachments: [{ ...good, size: 6 }] }))), null);
  assert.equal(parseWire(letterWire(wire({ attachments: [{ ...good, data: '!!!!' }] }))), null);
  const big = new Uint8Array(MAX_INLINE_BYTES / 2 + 1);
  const half = { ...good, size: big.length, data: toBase64(big) };
  assert.equal(parseWire(letterWire(wire({ attachments: [half, { ...half, hash: hash('y') }] }))), null, 'inline total is capped');
  // Without data an attachment travels by reference, up to the file service's 8 MiB.
  const { data: _data, ...byRef } = half;
  const shared = parseWire(letterWire(wire({ attachments: [half, { ...byRef, hash: hash('y'), size: MAX_SHARED_BYTES }] })));
  assert.equal(shared?.type === 'letter' && shared.letter.attachments[1].data, undefined);
  assert.equal(parseWire(letterWire(wire({ attachments: [{ ...byRef, size: MAX_SHARED_BYTES + 1 }] }))), null);
  assert.deepEqual(
    [...inlineHashes([{ ...byRef, hash: hash('a'), size: 100_000 }, { ...byRef, hash: hash('b'), size: 100_000 }, { ...byRef, hash: hash('c'), size: 60_000 }])],
    [hash('a'), hash('c')],
    'inline while the total fits, the rest by reference',
  );
  // Display names are cleaned.
  const named = parseWire(letterWire(wire({ fromName: '  Al\u0000ice \n ' })));
  assert.equal(named?.type === 'letter' && named.letter.fromName, 'Al ice');
});

test('addresses and recipients: two contacts with the same name stay separate and distinguishable', async () => {
  assert.ok(validAddress(A));
  assert.ok(!validAddress('off1short'));
  assert.ok(!validAddress('OFF1QALICE0DEVICE0000000000000000000000000'));
  assert.equal(fromTyped(' ' + A.toUpperCase() + ' ', '').address, A, 'typed addresses are trimmed and lowercased');
  assert.throws(() => fromTyped('bob@example.com', 'Bob'), /starts with off1/);

  const ev = (id: string, displayName: string, address: string): Integration => ({ v: 1, type: 'contacts.selected', id, displayName, address });
  const sam1 = fromContact(ev('c-1', 'Sam Rivera', B))!;
  const sam2 = fromContact(ev('c-2', 'Sam Rivera', B2))!;
  assert.equal(fromContact(ev('c-3', 'Nobody', 'not-an-address')), null);
  assert.equal(fromContact({ v: 1, type: 'asset.selected', asset: { hash: hash('a'), size: 1, mime: '', name: '', holder: A } }), null);
  const list = [sam1, sam2];
  assert.notEqual(detail(sam1, list), detail(sam2, list));
  assert.match(detail(sam1, list), /contact c-1/);
  assert.match(detail(sam2, list), /contact c-2/);
  // The labelled examples have two people with one name too.
  const [ex1, ex2] = EXAMPLE_CONTACTS;
  assert.equal(ex1.name, ex2.name);
  assert.notEqual(detail(ex1, EXAMPLE_CONTACTS), detail(ex2, EXAMPLE_CONTACTS));
  assert.match(detail(ex1, EXAMPLE_CONTACTS), /Example, not a real device/);
  assert.equal(pickerList([sam1], [sam1, sam2]).length, 2);

  const w = await createTestWorkspace();
  try {
    const space = w.snapshot().space!;
    const { doc } = await createDraft(w.data, space, A);
    await addRecipient(w.data, space, doc, sam1);
    await addRecipient(w.data, space, doc, sam2);
    let d = (await readDraft(w.data, space, doc))!;
    assert.deepEqual(d.to.map((r) => [r.name, r.contact]), [['Sam Rivera', 'c-1'], ['Sam Rivera', 'c-2']]);
    await removeRecipient(w.data, space, doc, B);
    d = (await readDraft(w.data, space, doc))!;
    assert.deepEqual(d.to.map((r) => r.contact), ['c-2'], 'removing one Sam keeps the other');
    await assert.rejects(addRecipient(w.data, space, doc, { address: 'nope', name: 'X', contact: '' }), MailError);
  } finally {
    await w.close();
  }
});

test('drafts: text edits from a stale view rebase onto newer text, and nothing is created by reading', async () => {
  assert.deepEqual(rebase({ start: 0, remove: 0, insert: 'A' }, { start: 5, remove: 0, insert: 'B' }), { start: 0, remove: 0 });
  assert.deepEqual(rebase({ start: 10, remove: 2, insert: '' }, { start: 0, remove: 0, insert: 'xyz' }), { start: 13, remove: 2 });
  const w = await createTestWorkspace();
  try {
    const space = w.snapshot().space!;
    assert.equal(await readDraft(w.data, space, draftDoc('missing-000000')), null);
    assert.deepEqual(await listDocsByPrefix(w.data, space, 'mail.'), [], 'a read creates no empty copy');

    const { doc } = await createDraft(w.data, space, A, { subject: 'Plans' });
    await editDraftText(w.data, space, doc, C.body, '', 'Hello there.');
    // Another device appended while this screen still showed 'Hello there.'
    await w.data.textInsert(space, doc, C.body, 12, ' From the phone.');
    const merged = await editDraftText(w.data, space, doc, C.body, 'Hello there.', 'Well, hello there.');
    assert.equal(merged, 'Well, hello there. From the phone.');
    await w.data.flush(space, doc);
    const d = (await readDraft(w.data, space, doc))!;
    assert.equal(d.subject, 'Plans');
    assert.equal(d.by, A);
    await discardDraft(w.data, space, doc);
    assert.equal(await readDraft(w.data, space, doc), null);
    await assert.rejects(editDraftText(w.data, space, doc, C.body, '', 'x'), /gone/);
  } finally {
    await w.close();
  }
});

test('send: problems are explained, then the draft becomes an immutable letter with a fresh ID', async () => {
  const w = await createTestWorkspace();
  try {
    const space = w.snapshot().space!;
    await setName(w.data, space, '  Alice  ');
    assert.equal(await readName(w.data, space), 'Alice');
    const { doc } = await createDraft(w.data, space, A);
    let d = (await readDraft(w.data, space, doc))!;
    assert.deepEqual(sendProblems(d, () => true), ['Add at least one recipient.', 'Write something first.']);
    await addRecipient(w.data, space, doc, EXAMPLE_CONTACTS[2]);
    await editDraftText(w.data, space, doc, C.body, '', 'Hi');
    d = (await readDraft(w.data, space, doc))!;
    assert.match(sendProblems(d, () => true)[0], /Ada Okafor is an example, not a real device/);
    await removeRecipient(w.data, space, doc, EXAMPLE_CONTACTS[2].address);
    await addRecipient(w.data, space, doc, { address: B, name: 'Bob', contact: 'c-9' });
    const f = exampleFile();
    const asset = await importBytes(w, f.bytes, f.name, f.mime);
    await addAttachment(w.data, space, doc, asset);
    d = (await readDraft(w.data, space, doc))!;
    assert.match(sendProblems(d, () => false)[0], /Get “Example itinerary\.txt” onto this device first/);
    await assert.rejects(sendDraft(w.data, space, A, 'Alice', d, () => false), /onto this device/);
    await addAttachment(w.data, space, doc, { ...asset, hash: hash('big'), size: MAX_INLINE_BYTES + 1, name: 'big.bin' });
    d = (await readDraft(w.data, space, doc))!;
    assert.deepEqual(sendProblems(d, () => true), [], 'over the inline limit travels by reference');
    await addAttachment(w.data, space, doc, { ...asset, hash: hash('huge'), size: MAX_SHARED_BYTES + 1, name: 'huge.bin' });
    d = (await readDraft(w.data, space, doc))!;
    assert.ok(sendProblems(d, () => true).some((p) => /“huge\.bin” is over 8\.0 MB/.test(p)));
    await w.data.mapDelete(space, doc, C.att, hash('huge'));
    await w.data.mapDelete(space, doc, C.att, hash('big'));
    await w.data.flush(space, doc);
    d = (await readDraft(w.data, space, doc))!;

    const id = await sendDraft(w.data, space, A, 'Alice', d, () => true, 1_700_000_000_000);
    assert.equal(await readDraft(w.data, space, doc), null, 'the draft is removed');
    const sent = (await readLetter(w.data, space, `mail.sent.${id}`))!;
    assert.equal(sent.box, 'sent');
    assert.equal(sent.thread, id, 'a new letter starts its own thread');
    assert.equal(sent.from, A);
    assert.equal(sent.fromName, 'Alice');
    assert.equal(sent.body, 'Hi');
    assert.equal(sent.sentAt, 1_700_000_000_000);
    assert.deepEqual(sent.to, [{ address: B, name: 'Bob', contact: 'c-9' }]);
    assert.deepEqual(sent.attachments.map((a) => a.name), [f.name]);
    assert.deepEqual(sent.holders[asset.hash], [A]);
    assert.equal(sent.delivery[0].state, 'queued');
    assert.deepEqual(folders([], [sent]).outbox.map((l) => l.id), [id]);
  } finally {
    await w.close();
  }
});

test('delivery states only move forward to delivered', () => {
  const base = { tries: 0, lastTry: 0, reached: 0, delivered: 0, error: '' };
  assert.equal(deliveryState(base), 'queued');
  assert.equal(deliveryState({ ...base, tries: 1 }), 'sending');
  assert.equal(deliveryState({ ...base, tries: 1, reached: 5 }), 'reached');
  assert.equal(deliveryState({ ...base, tries: 1, error: 'away' }), 'failed');
  assert.equal(deliveryState({ ...base, tries: 3, error: 'late failure', delivered: 9 }), 'delivered', 'a receipt is sticky');
});

function letter(box: 'sent' | 'inbox', id: string, thread: string, at: number, over: Record<string, unknown> = {}): Letter {
  return parseLetter(`mail.${box}.${id}`, {
    meta: { v: 1, id, thread, reply_to: '', from: box === 'sent' ? A : B, from_name: box === 'sent' ? 'Alice' : 'Bob', subject: 'Trip', body: 'x', sent_at: at, ...over },
    to: { [box === 'sent' ? B : A]: box === 'sent' ? 'Bob' : 'Alice' },
    delivered: {},
  })!;
}

test('threads, folders, replies and correspondents', async () => {
  const s1 = letter('sent', 'mxa-00000001', 'mxa-00000001', 100);
  const r1 = letter('inbox', 'mxb-00000002', 'mxa-00000001', 200, { reply_to: 'mxa-00000001', subject: 'Re: Trip' });
  const other = letter('inbox', 'mxc-00000003', 'mxc-00000003', 150, { subject: 'Lunch' });
  const ts = threads([r1, other, s1]);
  assert.deepEqual(ts.map((t) => t.id), ['mxa-00000001', 'mxc-00000003'], 'newest thread first');
  assert.deepEqual(ts[0].letters.map((l) => l.id), ['mxa-00000001', 'mxb-00000002'], 'oldest letter first');
  assert.equal(ts[0].subject, 'Trip');
  assert.equal(ts[0].unread, 1);
  const f = folders([], [s1, r1, other]);
  assert.equal(f.inbox.length, 2);
  assert.deepEqual(f.outbox.map((l) => l.id), ['mxa-00000001']);
  assert.equal(parseLetter('mail.sent.mxz-00000009', { meta: { subject: 'no id yet' } }), null, 'a letter shows once its meta names it');

  assert.equal(replySubject('Trip'), 'Re: Trip');
  assert.equal(replySubject('RE: Trip'), 'RE: Trip');
  assert.equal(replySubject(''), 'Re: (no subject)');
  const toSent = replyInit(s1, A);
  assert.deepEqual(toSent.to?.map((r) => r.address), [B], 'replying to your own letter writes to its recipients');
  assert.equal(toSent.thread, 'mxa-00000001');
  assert.equal(toSent.replyTo, 'mxa-00000001');
  const long = letter('inbox', 'mxd-00000004', 'mxd-00000004', 1, { body: 'y'.repeat(MAX_BODY_BYTES) });
  assert.ok(Buffer.byteLength(replyInit(long, A).body!) <= MAX_BODY_BYTES / 2, 'the quote leaves room to write');

  const people = correspondents([s1, r1, other], A);
  assert.deepEqual(people.map((p) => p.address), [B]);
  assert.equal(people[0].name, 'Bob');

  const w = await createTestWorkspace();
  try {
    const space = w.snapshot().space!;
    const doc = 'mail.inbox.mxb-00000002';
    await w.data.mapSet(space, doc, C.meta, 'id', { kind: 'text', value: 'mxb-00000002' });
    await w.data.flush(space, doc);
    await markRead(w.data, space, doc);
    assert.equal((await readLetter(w.data, space, doc))!.read, true);
    await markRead(w.data, space, 'mail.inbox.mxq-00000000');
    assert.deepEqual(await listDocsByPrefix(w.data, space, 'mail.inbox.'), [doc], 'marking a missing letter creates nothing');
    assert.equal((await listMail(w.data, space)).letters.length, 1);
  } finally {
    await w.close();
  }
});

test('attachments: availability, verified reads, the asset contract and read-only Drive and Photos sources', async () => {
  const net = { address: A, devices: [A, B], nearby: [B] };
  assert.deepEqual(availability([A], net, true), { state: 'local' });
  assert.deepEqual(availability([B], net, false), { state: 'peer', holder: B });
  assert.deepEqual(availability([B], net, false, { holder: B }), { state: 'transferring', holder: B, waiting: false });
  assert.equal(availability([B], { ...net, nearby: [] }, false).state, 'unavailable');
  assert.match(describeAvailability(availability([B], { ...net, nearby: [] }, false), (x) => x), /not connected right now/);
  assert.match(describeAvailability(availability([], net, false), (x) => x), /No device has these bytes/);
  assert.match(describeAvailability(availability([B2], net, false), (x) => x), /not linked/);
  assert.match(describeAvailability(availability([B], net, false, undefined, 'declined'), (x) => x), /no longer has/);

  assert.equal(sha256Sync(new TextEncoder().encode('abc')), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  assert.equal(await sha256(new Uint8Array(1000).fill(7)), createHash('sha256').update(new Uint8Array(1000).fill(7)).digest('hex'));
  assert.equal(formatSize(MAX_INLINE_BYTES), '160 KB');

  const sel = fromSelected({ v: 1, type: 'asset.selected', asset: { hash: hash('p'), size: 9, mime: 'application/pdf', name: '../../etc/x.pdf', holder: B } });
  assert.equal(sel?.name, '.. .. etc x.pdf', 'names are display text, never paths');
  assert.equal(fromSelected({ v: 1, type: 'asset.selected', asset: { hash: 'nope', size: 9, mime: '', name: '', holder: B } }), null);

  const w = await createTestWorkspace();
  const bytes = new AttachmentBytes(w, w.snapshot().space!);
  bytes.start();
  try {
    const space = w.snapshot().space!;
    const me = w.snapshot().address;
    const f = exampleFile();
    const asset = await importBytes(w, f.bytes, f.name, f.mime);
    const ref = { hash: asset.hash, size: asset.size, name: asset.name, mime: asset.mime };
    assert.equal(await bytes.check(ref), true);
    assert.deepEqual(await bytes.read(ref), f.bytes);
    // Bytes whose length does not match the reference are reported as damaged.
    await assert.rejects(bytes.read({ ...ref, size: ref.size + 1 }), /did not match/);
    // Missing bytes with no holder anywhere.
    const missing = { ...ref, hash: hash('elsewhere') };
    assert.equal(await bytes.check(missing), false);
    await assert.rejects(bytes.download(missing, []), /No device has these bytes/);

    // Drive and Photos documents in their published layouts are read, never written.
    const drive = 'drive.entry.f1';
    await w.data.mapSet(space, drive, 'meta', 'kind', { kind: 'text', value: 'file' });
    await w.data.mapSet(space, drive, 'meta', 'name', { kind: 'text', value: 'Report.pdf' });
    await w.data.mapSet(space, drive, 'meta', 'head', { kind: 'text', value: 'r1' });
    await w.data.mapSet(space, drive, 'rev_file', 'r1', { kind: 'attachment', hash: hash('pdf'), size: 1234, name: 'old.pdf', mime: 'application/pdf' });
    await w.data.mapSet(space, drive, 'rev_by', 'r1', { kind: 'text', value: B });
    await w.data.mapSet(space, drive, 'holders', `${hash('pdf')}@${me}`, { kind: 'int', value: 1 });
    const trashed = 'drive.entry.f2';
    await w.data.mapSet(space, trashed, 'meta', 'kind', { kind: 'text', value: 'file' });
    await w.data.mapSet(space, trashed, 'meta', 'trashed', { kind: 'bool', value: true });
    await w.data.mapSet(space, trashed, 'rev_file', 'r1', { kind: 'attachment', hash: hash('t'), size: 1, name: 't', mime: '' });
    const photo = 'photos.photo.p1';
    await w.data.mapSet(space, photo, 'meta', 'name', { kind: 'text', value: 'Mac.jpg' });
    await w.data.mapSet(space, photo, 'files', 'original', { kind: 'attachment', hash: hash('jpg'), size: 5000, name: 'IMG_1.jpg', mime: 'image/jpeg' });
    await w.data.mapSet(space, photo, 'holders', `${hash('jpg')}:${B}`, { kind: 'int', value: 1 });
    for (const d of [drive, trashed, photo]) await w.data.flush(space, d);
    const before = JSON.stringify(await Promise.all([drive, trashed, photo].map((d) => w.data.docJson(space, d))));
    const sources = await attachableFiles(w.data, space, { address: me, devices: [me, B], nearby: [] });
    assert.deepEqual(
      sources.map((s) => [s.app, s.asset.name, s.asset.holder, s.holders]),
      [
        // Drive counts the uploader (rev_by B) only when no device has reported holding the bytes.
        ['drive', 'Report.pdf', me, [me]],
        ['photos', 'Mac.jpg', B, [B]],
      ],
    );
    assert.equal(JSON.stringify(await Promise.all([drive, trashed, photo].map((d) => w.data.docJson(space, d)))), before, 'nothing written');
  } finally {
    bytes.stop();
    await w.close();
  }
});
