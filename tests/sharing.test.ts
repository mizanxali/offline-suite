// The file cache API, sharing files with another person and group spaces, on
// real SDK replicas (the web binding's WebAssembly engine in Node). Each
// person has their own personal space; nobody is linked to anyone else's
// devices unless a test links them.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { documentId } from '@suite/contracts';
import { SPACE_DOC, type EngineEvent, type Workspace } from '@suite/workspace';
import { createTestWorkspace } from '@suite/workspace/testing';
import { canonicalJson, createReplicas, type Replicas } from '@suite/workspace/replicas';
import {
  createContact,
  deleteForever,
  emptyDraft,
  newEntry,
  readContact,
  saveContact,
  toDraft,
} from '../apps/contacts/shared/contacts';

const MiB = 1024 * 1024;
type Outcome = { saved: boolean; reason?: string };
/** Resolves when this device saves `hash` or hears it is unavailable. */
function outcome(net: Replicas, w: Workspace, hash: string, label: string) {
  let result: Outcome | null = null;
  const off = w.onEvent((e: EngineEvent) => {
    if (e.hash !== hash) return;
    if (e.type === 'asset_saved') result = { saved: true };
    if (e.type === 'data_attachment_unavailable')
      result = { saved: false, reason: String(e.reason) };
  });
  return net
    .waitFor(() => result !== null, label)
    .then(() => result!)
    .finally(off);
}
/** Links `joiner` into `owner`'s personal space with a link code. */
async function link(net: Replicas, owner: Workspace, joiner: Workspace) {
  await joiner.join(await owner.issue());
  await net.waitFor(() => joiner.snapshot().space === owner.snapshot().space, 'link');
  await net.waitFor(async () => {
    await owner.refresh();
    await joiner.refresh();
    return owner.snapshot().devices.length === 2 && joiner.snapshot().devices.length === 2;
  }, 'rosters');
}

/** Records what this device provides from now on. */
function spy(w: Workspace) {
  const storage = (w.files as unknown as { storage: { provide: Function } }).storage;
  const sent: string[] = [];
  const real = storage.provide;
  storage.provide = (scope: string, peer: string, hash: string, bytes: Uint8Array) => {
    sent.push(hash);
    return real(scope, peer, hash, bytes);
  };
  return sent;
}

test('files.has and files.evict on the fixture and on a real replica', async () => {
  const fixture = await createTestWorkspace();
  try {
    const put = await fixture.files.put(Uint8Array.of(1, 2, 3));
    assert.equal(await fixture.files.has(put.hash), true);
    await fixture.files.evict(put.hash);
    assert.equal(await fixture.files.has(put.hash), false);
    assert.equal(await fixture.files.read(put.hash), null);
    await fixture.files.evict(put.hash); // evicting twice is fine
    assert.throws(() => fixture.files.has('nothex'));
  } finally {
    await fixture.close();
  }
  const net = await createReplicas();
  try {
    const [mac, phone] = net.workspaces;
    const put = await mac.files.put(randomBytes(2000));
    assert.equal(await mac.files.has(put.hash), true);
    assert.equal(await phone.files.has(put.hash), false);
    // An evicted file is declined like any missing one.
    await mac.files.evict(put.hash);
    assert.equal(await mac.files.has(put.hash), false);
    const done = outcome(net, phone, put.hash, 'refusal');
    await phone.files.request(mac.snapshot().address, put.hash, put.size);
    assert.deepEqual((await done).saved, false);
  } finally {
    await net.close();
  }
});

test('converge compares documents with keys in any order', async () => {
  assert.equal(canonicalJson({ b: 1, a: { d: [2, { y: 1, x: 2 }], c: null } }),
    canonicalJson({ a: { c: null, d: [2, { x: 2, y: 1 }] }, b: 1 }));
  assert.notEqual(canonicalJson({ a: [1, 2] }), canonicalJson({ a: [2, 1] }));
  // A removed card revived by a concurrent offline edit, using Contacts'
  // own code: the replicas list its collections in a different order, which
  // made the old string comparison time out.
  const net = await createReplicas({ names: ['mac', 'phone'] });
  try {
    const [mac, phone] = net.workspaces;
    const space = net.space!;
    const doc = await createContact(mac.data, space, { ...emptyDraft(), given: 'Ola' });
    await net.converge({ prefix: 'contacts.' });
    net.offline(phone);
    await deleteForever(mac.data, space, doc);
    const base = toDraft((await readContact(phone.data, space, doc))!);
    await saveContact(phone.data, space, doc, base, { ...base, phone: [newEntry('', '555 7000')] });
    net.online(phone);
    await net.converge({ prefix: 'contacts.' });
    const [m, p] = [await mac.data.docJson(space, doc), await phone.data.docJson(space, doc)];
    assert.equal(canonicalJson(m), canonicalJson(p));
    assert.notEqual(JSON.stringify(m), JSON.stringify(p));
  } finally {
    await net.close();
  }
});

test('a file shared with another person: granted, fetched over a direct session, revoked', async () => {
  const net = await createReplicas({ count: 3, names: ['alice', 'bob', 'carol'], link: false, durable: true });
  try {
    const [alice, bob, carol] = net.workspaces;
    for (const w of net.workspaces) await w.create();
    const [a, b] = net.addresses;
    const big = randomBytes(3 * MiB);
    const put = await alice.files.put(big);

    // Without a grant, Bob is declined and nothing is stored.
    let done = outcome(net, bob, put.hash, 'refusal without a grant');
    await bob.files.requestShared(a, put.hash, put.size);
    assert.equal((await done).saved, false);
    assert.equal(await bob.files.has(put.hash), false);

    await alice.files.share(b, put.hash);
    assert.deepEqual(await alice.files.shared(b), [put.hash]);
    assert.deepEqual(await alice.files.shared(net.addresses[2]), []);

    // The grant persists across a restart.
    const alice2 = await net.restart(0);
    assert.deepEqual(await alice2.files.shared(b), [put.hash]);
    done = outcome(net, bob, put.hash, 'shared bytes');
    await bob.files.requestShared(a, put.hash, put.size);
    assert.equal((await done).saved, true);
    assert.deepEqual(await bob.files.read(put.hash), Uint8Array.from(big));

    // Carol knows the hash but has no grant.
    done = outcome(net, carol, put.hash, 'refusal for Carol');
    await carol.files.requestShared(a, put.hash, put.size);
    assert.equal((await done).saved, false);
    assert.equal(await carol.files.has(put.hash), false);

    // Revoked before Bob asks. (The SDK ignores a repeat ask for the same
    // hash in the same scope for 30 s, so a revocation is shown on a second file.)
    const other = await alice2.files.put(randomBytes(1000));
    await alice2.files.share(b, other.hash);
    await alice2.files.unshare(b, other.hash);
    assert.deepEqual(await alice2.files.shared(b), [put.hash]);
    done = outcome(net, bob, other.hash, 'refusal after revoking');
    await bob.files.requestShared(a, other.hash, other.size);
    assert.equal((await done).saved, false);
    // And a revoked grant is no longer honoured for a hash Bob fetched before.
    await alice2.files.unshare(b, put.hash);
    assert.deepEqual(await alice2.files.shared(b), []);
    const answered = spy(alice2);
    await alice2.files.handle({ type: 'data_attachment_requested', space_id: b, peer_id: b, hash: put.hash });
    assert.deepEqual(answered, []);

    // Grants name a device or a group space, never this person's own space or device.
    await assert.rejects(() => alice2.files.share(alice2.snapshot().space!, put.hash));
    await assert.rejects(() => alice2.files.share(a, put.hash));
    await assert.rejects(() => alice2.files.share('somebody', put.hash));
  } finally {
    await net.close();
  }
});

test('bytes from another person are kept only when this device asked that peer for that hash', async () => {
  const net = await createReplicas({ count: 3, names: ['alice', 'bob', 'carol'], link: false });
  try {
    const [alice, bob, carol] = net.workspaces;
    for (const w of net.workspaces) await w.create();
    const [a, b, c] = net.addresses;
    const bytes = randomBytes(5000);
    const put = await alice.files.put(bytes);
    const data = Buffer.from(bytes).toString('base64');
    const received = (scope: string, peer: string, hash = put.hash, body = data) =>
      bob.files.handle({ type: 'data_attachment_received', space_id: scope, peer_id: peer, hash, data: body });
    let saved = 0;
    bob.onEvent((e) => {
      if (e.type === 'asset_saved') saved++;
    });
    // The SDK itself drops a blob nobody asked for (checked separately: a
    // pushed blob raises no event). The file service checks again, so a
    // binding that passed one on would not store it either.
    assert.equal(await received(a, a), undefined);
    assert.equal(await bob.files.has(put.hash), false);
    // Bob asks Alice: an answer from Carol, or in another scope, is not kept.
    await alice.files.share(b, put.hash);
    await bob.files.requestShared(a, put.hash, put.size);
    await net.waitFor(() => saved === 1, 'Alice’s answer');
    await bob.files.evict(put.hash);
    assert.equal(await received(c, c), undefined);
    assert.equal(await bob.files.has(put.hash), false);
    // Bytes that do not hash to the name are refused even when asked for.
    // (Recorded directly: a real answer would race the forged one.)
    const wrong = randomBytes(32).toString('hex');
    (bob.files as unknown as { ask: Function }).ask(a, a, wrong);
    await assert.rejects(() => received(a, a, wrong), /Invalid attachment/);
    assert.equal(await bob.files.has(wrong), false);
    // An asked-for answer from the right peer is kept.
    (bob.files as unknown as { ask: Function }).ask(a, a, put.hash);
    assert.equal((await received(a, a))?.type, 'asset_saved');
    assert.deepEqual(await bob.files.read(put.hash), Uint8Array.from(bytes));
    void carol;
  } finally {
    await net.close();
  }
});

test('a grant reaches the person’s other devices, and linked transfers are unchanged', async () => {
  const net = await createReplicas({ count: 3, names: ['alice-mac', 'alice-phone', 'bob'], link: false });
  try {
    const [mac, phone, bob] = net.workspaces;
    await mac.create();
    await bob.create();
    await link(net, mac, phone);
    const [m, p] = net.addresses;
    const bytes = randomBytes(200_000);
    const put = await mac.files.put(bytes);
    // Linked devices need no grant, as before.
    let done = outcome(net, phone, put.hash, 'linked fetch');
    await phone.files.request(m, put.hash, put.size);
    assert.equal((await done).saved, true);
    // Bob cannot use the linked-device path.
    await assert.rejects(() => bob.files.request(m, put.hash, put.size));
    // The grant is made on the Mac; the phone serves it while the Mac is away.
    await mac.files.share(net.addresses[2], put.hash);
    await net.converge({ space: mac.snapshot().space!, prefix: 'workspace.share.', among: [mac, phone] });
    net.offline(mac);
    done = outcome(net, bob, put.hash, 'shared by the phone');
    await bob.files.requestShared(p, put.hash, put.size);
    assert.equal((await done).saved, true);
    assert.deepEqual(await bob.files.read(put.hash), Uint8Array.from(bytes));
  } finally {
    await net.close();
  }
});

test('group spaces: create, invite a non-linked peer, replicate, serve files to members only', async () => {
  const net = await createReplicas({ count: 3, names: ['alice', 'bob', 'carol'], link: false });
  try {
    const [alice, bob, carol] = net.workspaces;
    for (const w of net.workspaces) await w.create();
    const [a, b, c] = net.addresses;
    const space = await alice.createSpace('Wiki readers');
    assert.match(space, /^group:/);
    await alice.invite(space, b);
    assert.deepEqual((await alice.members(space))?.sort(), [a, b].sort());
    await net.waitFor(async () => (await bob.spaces()).some((s) => s.id === space), 'Bob joins');
    const listed = (await bob.spaces()).find((s) => s.id === space)!;
    assert.equal(listed.name, 'Wiki readers');
    assert.deepEqual(await carol.spaces(), []);
    // The personal space is never listed or invitable.
    assert.ok(!(await alice.spaces()).some((s) => s.id === alice.snapshot().space));
    await assert.rejects(() => alice.invite(alice.snapshot().space!, b));
    // Only the admin invites.
    await assert.rejects(() => bob.invite(space, c, 0));

    // A document written there replicates to Bob and not to Carol.
    const doc = documentId('sites', 'release', 'r1');
    await alice.data.textInsert(space, doc, 'body', 0, 'Published');
    await alice.data.flush(space, doc);
    await net.waitFor(async () => (await bob.data.listDocs(space)).includes(doc), 'release');
    assert.equal(await bob.data.textValue(space, doc, 'body'), 'Published');
    assert.deepEqual((await bob.data.listDocs(space)).sort(), [doc, SPACE_DOC].sort());
    assert.ok(!(await carol.data.listSpaces()).includes(space));

    // Files shared into the space: small ones in the space, large over a direct session.
    const small = await alice.files.put(randomBytes(40_000));
    const large = await alice.files.put(randomBytes(2 * MiB));
    const secret = await alice.files.put(randomBytes(1000));
    const later = await alice.files.put(randomBytes(MiB + 1));
    await alice.files.share(space, small.hash);
    await alice.files.share(space, large.hash);
    await alice.files.share(space, later.hash);
    for (const f of [small, large]) {
      const done = outcome(net, bob, f.hash, `member fetch of ${f.size}`);
      await bob.files.requestShared(a, f.hash, f.size, space);
      assert.equal((await done).saved, true);
      assert.equal(await bob.files.has(f.hash), true);
    }
    // Not shared into the space: declined even for a member.
    let done = outcome(net, bob, secret.hash, 'unshared file');
    await bob.files.requestShared(a, secret.hash, secret.size, space);
    assert.equal((await done).saved, false);
    // A non-member cannot ask in the space and is declined over a direct session.
    await assert.rejects(() => carol.files.requestShared(a, small.hash, small.size, space));
    done = outcome(net, carol, large.hash, 'non-member');
    await carol.files.requestShared(a, large.hash, large.size);
    assert.equal((await done).saved, false);

    // Removed: Bob gets no later files or edits.
    await alice.removeMember(space, b);
    assert.deepEqual(await alice.members(space), [a]);
    await net.waitFor(async () => (await bob.spaces()).length === 0, 'Bob removed');
    await assert.rejects(() => bob.files.requestShared(a, later.hash, later.size, space));
    done = outcome(net, bob, later.hash, 'after removal');
    await bob.files.requestShared(a, later.hash, later.size);
    assert.equal((await done).saved, false);
    await alice.data.textInsert(space, doc, 'body', 0, 'Second ');
    await alice.data.flush(space, doc);
    await net.settle(300);
    assert.equal(await bob.data.textValue(space, doc, 'body'), 'Published');
  } finally {
    await net.close();
  }
});
