// Real SDK replicas in Node, two people (Alice's Mac and iPhone, Bob's Mac
// and iPhone). An attachment over the inline limit travels by reference:
// Alice's sending device shares the hash with Bob's address, and Bob fetches
// it from her device over a direct session. Not covered: Bonjour, WebRTC, the
// Python and React Native bindings, platform storage or physical devices.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { Workspace } from '@suite/workspace';
import { AttachmentBytes, exampleFile, importBytes } from '../shared/attachments';
import { C, MAX_INLINE_BYTES, inboxDoc, sentDoc } from '../shared/schema';
import { addAttachment, createDraft, editDraftText, readDraft, readLetter, sendDraft } from '../shared/store';
import { converge, countLetters, people, postmen } from './helpers';

async function compose(w: Workspace, space: string, to: { address: string; name: string }[], subject: string) {
  const { doc } = await createDraft(w.data, space, w.snapshot().address, {
    to: to.map((r) => ({ ...r, contact: '' })),
  });
  await editDraftText(w.data, space, doc, C.subject, '', subject);
  await w.data.flush(space, doc);
  return doc;
}

test('an attachment over the inline limit is shared with the recipient’s device and fetched from the sender', async () => {
  const { net, alice, bobSpace, addresses } = await people({ bobDevices: 2 });
  const [mac, phone, bob, bobPhone] = net.workspaces;
  const [, phoneAddr, bobAddr] = addresses;
  const mail = postmen([
    [phone, alice],
    [bob, bobSpace],
  ]);
  const bobBytes = new AttachmentBytes(bob, bobSpace, { timeoutMs: 8000 });
  const bobPhoneBytes = new AttachmentBytes(bobPhone, bobSpace, { timeoutMs: 8000 });
  bobBytes.start();
  bobPhoneBytes.start();
  try {
    const sends = countLetters(phone);
    // 1.5 MiB: over the letter's 160 KiB inline limit and the 1 MiB group transfer limit.
    const large = Uint8Array.from({ length: 1536 * 1024 }, (_, i) => (i * 13 + 7) % 251);
    const ex = exampleFile();
    const doc = await compose(phone, alice, [{ address: bobAddr, name: 'Bob' }], 'Plans');
    const big = await importBytes(phone, large, 'Plans.pdf', 'application/pdf');
    await addAttachment(phone.data, alice, doc, big);
    await addAttachment(phone.data, alice, doc, await importBytes(phone, ex.bytes, ex.name, ex.mime));
    const draft = (await readDraft(phone.data, alice, doc))!;
    assert.ok(big.size > MAX_INLINE_BYTES);
    const id = await sendDraft(phone.data, alice, phoneAddr, 'Alice', draft, () => true);
    await mail.list[0].retry(id);
    await net.waitFor(async () => (await readLetter(phone.data, alice, sentDoc(id)))?.delivery[0].state === 'delivered', 'delivery');
    assert.ok(sends.letters >= 1);

    // The grant names Bob's device only, and reached Alice's Mac through her space.
    assert.deepEqual(await phone.files.shared(bobAddr), [big.hash]);
    await converge(net, [mac, phone], alice, 'workspace.share.');
    assert.deepEqual(await mac.files.shared(bobAddr), [big.hash]);

    // Bob holds the inline file; the large one is recorded as held by Alice's phone.
    const letter = (await readLetter(bob.data, bobSpace, inboxDoc(id)))!;
    const ref = letter.attachments.find((a) => a.name === 'Plans.pdf')!;
    const note = letter.attachments.find((a) => a.name === ex.name)!;
    assert.deepEqual(letter.holders[note.hash], [bobAddr]);
    assert.deepEqual(letter.holders[ref.hash], [phoneAddr]);
    assert.equal(await bob.files.has(ref.hash), false);
    assert.deepEqual(bobBytes.status(ref, letter.holders[ref.hash]), { state: 'peer', holder: phoneAddr });

    // Bob fetches it from Alice's phone and verifies it.
    await bobBytes.download(ref, letter.holders[ref.hash]);
    assert.deepEqual(await bobBytes.read(ref), large);
    assert.equal(bobBytes.status(ref, letter.holders[ref.hash]).state, 'local');

    // Bob's phone is another address: Alice never shared with it, so it is declined.
    await converge(net, [bob, bobPhone], bobSpace);
    const onPhone = (await readLetter(bobPhone.data, bobSpace, inboxDoc(id)))!;
    await assert.rejects(() => bobPhoneBytes.download(ref, onPhone.holders[ref.hash]), /no longer has/);
    assert.equal(await bobPhone.files.has(ref.hash), false);
    // Once Bob's Mac is recorded as a holder (Mail does this on `asset_saved`), the phone gets it from there.
    const mine = await bobPhoneBytes.download(ref, [bobAddr]).then(() => bobPhoneBytes.read(ref));
    assert.deepEqual(mine, large);
  } finally {
    bobBytes.stop();
    bobPhoneBytes.stop();
    mail.stop();
    await net.close();
  }
});
