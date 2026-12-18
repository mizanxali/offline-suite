// In-memory fixture tests (createTestWorkspace): one device, no networking,
// no merging, no persistence. Pure logic is tested directly. Merges,
// transfers and restarts are in sync.test.ts against the real SDK.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { createTestWorkspace } from '@suite/workspace/testing';
import type { Integration } from '@suite/contracts';
import {
  decodeText,
  encodeText,
  formatSize,
  matches,
  sha256,
  sha256Sync,
  sniff,
} from '../shared/bytes';
import {
  addRevision,
  assetSelected,
  createFolder,
  deleteForever,
  importFile,
  listEntries,
  move,
  readEntry,
  rename,
  resolveConflict,
  restoreRevision,
  saveAsCopy,
  setKeep,
  setTrashed,
} from '../shared/drive';
import {
  C,
  MAX_FILE,
  PREFIX,
  cleanName,
  entryDoc,
  parseEntry,
  resolveRevisions,
  type Revision,
} from '../shared/schema';
import { buildTree, canMove, moveTargets } from '../shared/tree';
import { Transfers, availability } from '../shared/transfers';
import { deviceLabel, syncLabel } from '../shared/useDrive';

const pdf = (body = 'hello') => encodeText(`%PDF-1.4\n% ${body}\n%%EOF\n`);
const nodeHash = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');

test('portable SHA-256 matches Node for block-boundary lengths and a 1 MiB blob', async () => {
  for (const n of [0, 1, 55, 56, 63, 64, 65, 119, 120, 1000, 1024 * 1024 + 3]) {
    const b = new Uint8Array(randomBytes(n));
    assert.equal(sha256Sync(b), nodeHash(b), `length ${n}`);
    assert.equal(await sha256(b), nodeHash(b));
  }
  assert.equal(
    sha256Sync(encodeText('abc')),
    'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
  );
});

test('sniffing uses content, never the replicated name or MIME type', () => {
  assert.equal(sniff(pdf()).kind, 'pdf');
  assert.equal(
    sniff(Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0])).mime,
    'image/png',
  );
  assert.equal(sniff(Uint8Array.from([0xff, 0xd8, 0xff, 0xe0])).mime, 'image/jpeg');
  // HTML named report.pdf is shown as text, not rendered.
  assert.equal(sniff(encodeText('<script>alert(1)</script>')).kind, 'text');
  assert.equal(sniff(encodeText('Grüße 👋\n')).kind, 'text');
  assert.equal(sniff(Uint8Array.from([0, 1, 2, 3, 0xff])).kind, 'other');
  assert.equal(decodeText(encodeText('Grüße 👋')), 'Grüße 👋');
  assert.equal(formatSize(8 * 1024 * 1024), '8.0 MB');
  assert.equal(formatSize(1536), '1.5 KB');
});

test('names are display text: no separators, controls or empty names', () => {
  assert.equal(cleanName('  ../../etc/passwd '), '.. .. etc passwd');
  assert.equal(cleanName('a\u0000b\nc'), 'a b c');
  assert.equal(cleanName('   '), 'Untitled');
  assert.equal(cleanName('..'), 'Untitled');
  assert.equal(Array.from(cleanName('🙂'.repeat(500))).length, 200);
});

test('importing a PDF stores bytes by hash and an entry with separate keys', async () => {
  const w = await createTestWorkspace();
  try {
    const space = w.snapshot().space!;
    const bytes = pdf();
    const doc = await importFile(w, space, { bytes, name: 'Plan.pdf', mime: 'application/pdf' });
    assert(doc.startsWith(PREFIX));
    const json = (await w.data.docJson(space, doc)) as Record<string, Record<string, unknown>>;
    assert.equal(json[C.meta].v, 1);
    assert.equal(json[C.meta].kind, 'file');
    assert.equal(json[C.meta].name, 'Plan.pdf');
    assert.equal(json[C.meta].parent, '');
    const e = (await readEntry(w.data, space, doc))!;
    assert.equal(e.kind, 'file');
    assert.equal(e.current!.hash, nodeHash(bytes));
    assert.equal(e.current!.size, bytes.length);
    assert.equal(e.current!.mime, 'application/pdf');
    assert.deepEqual(e.holders[e.current!.hash], ['test-device']);
    const stored = await w.files.read(e.current!.hash);
    assert(stored && (await matches(stored, e.current!)));
  } finally {
    await w.close();
  }
});

test('the 8 MiB limit is enforced with a clear message and writes nothing', async () => {
  const w = await createTestWorkspace();
  try {
    const space = w.snapshot().space!;
    await assert.rejects(
      importFile(w, space, { bytes: new Uint8Array(MAX_FILE + 1), name: 'Big video.mov' }),
      (e: Error) =>
        e.name === 'DriveError' && /8\.0 MB/.test(e.message) && /up to 8 MB/.test(e.message),
    );
    await assert.rejects(
      importFile(w, space, { bytes: new Uint8Array(), name: 'empty.txt' }),
      /empty/,
    );
    assert.deepEqual(await listEntries(w.data, space), []);
    const doc = await importFile(w, space, {
      bytes: new Uint8Array(MAX_FILE).fill(7),
      name: 'edge.bin',
    });
    assert.equal((await readEntry(w.data, space, doc))!.current!.size, MAX_FILE);
  } finally {
    await w.close();
  }
});

test('folders: create, rename, move, refuse moves into itself, trash and restore', async () => {
  const w = await createTestWorkspace();
  try {
    const space = w.snapshot().space!;
    const work = await createFolder(w, space, 'Work', '', 'a-work');
    const trips = await createFolder(w, space, 'Trips', '', 'b-trips');
    const japan = await createFolder(w, space, 'Japan', 'b-trips', 'c-japan');
    const file = await importFile(
      w,
      space,
      { bytes: pdf(), name: 'tickets.pdf' },
      'c-japan',
      'd-file',
    );
    let tree = buildTree(await listEntries(w.data, space));
    assert.deepEqual(
      tree.children('').map((e) => e.name),
      ['Trips', 'Work'],
    );
    assert.deepEqual(
      tree.path('d-file').map((e) => e.name),
      ['Trips', 'Japan', 'tickets.pdf'],
    );
    assert.equal(canMove(tree, 'b-trips', 'c-japan'), false);
    assert.equal(canMove(tree, 'b-trips', 'b-trips'), false);
    assert.deepEqual(
      moveTargets(tree, 'b-trips').map((t) => t.label),
      ['Work'],
    );
    await assert.rejects(
      move(w.data, space, tree, 'b-trips', 'c-japan'),
      /cannot move into itself/,
    );

    await move(w.data, space, tree, 'c-japan', 'a-work');
    await rename(w.data, space, japan, '  Japan 2027 / spring ');
    tree = buildTree(await listEntries(w.data, space));
    assert.deepEqual(
      tree.path('d-file').map((e) => e.name),
      ['Work', 'Japan 2027 spring', 'tickets.pdf'],
    );

    await setTrashed(w.data, space, work, true);
    tree = buildTree(await listEntries(w.data, space));
    assert.equal(tree.inTrash('d-file'), true);
    assert.deepEqual(
      tree.children('').map((e) => e.name),
      ['Trips'],
    );
    assert.deepEqual(
      tree.trash().map((e) => e.name),
      ['Work'],
    );
    await setTrashed(w.data, space, work, false);
    tree = buildTree(await listEntries(w.data, space));
    assert.equal(tree.inTrash('d-file'), false);

    await deleteForever(w.data, space, [...tree.descendants('b-trips')].map(entryDoc));
    assert.deepEqual((await listEntries(w.data, space)).map((e) => e.name).sort(), [
      'Japan 2027 spring',
      'Work',
      'tickets.pdf',
    ]);
    void trips;
    void file;
  } finally {
    await w.close();
  }
});

const rev = (id: string, at: number, base = '', setAside = false): Revision => ({
  id,
  hash: id.padEnd(64, '0'),
  size: 1,
  mime: '',
  name: '',
  at,
  by: '',
  base,
  setAside,
});

test('revision tips: one current, offline replacements become a conflict', () => {
  assert.equal(resolveRevisions([rev('a', 1)], 'a').current!.id, 'a');
  assert.deepEqual(resolveRevisions([], '').conflicts, []);
  const linear = resolveRevisions([rev('a', 1), rev('b', 2, 'a')], 'a');
  assert.equal(linear.current!.id, 'b');
  assert.equal(linear.conflicts.length, 0);
  const forked = resolveRevisions([rev('a', 1), rev('b', 3, 'a'), rev('c', 2, 'a')], 'c');
  assert.equal(forked.current!.id, 'c');
  assert.deepEqual(
    forked.conflicts.map((r) => r.id),
    ['b', 'c'],
  );
  const resolved = resolveRevisions([rev('a', 1), rev('b', 3, 'a', true), rev('c', 2, 'a')], 'c');
  assert.deepEqual(resolved.conflicts, []);
  // Both sides set each other aside: still a conflict, never a hidden file.
  const both = resolveRevisions([rev('a', 1), rev('b', 3, 'a', true), rev('c', 2, 'a', true)], 'c');
  assert.deepEqual(
    both.conflicts.map((r) => r.id),
    ['b', 'c'],
  );
});

test('conflict actions keep every version: resolve, save as copy, restore', async () => {
  const w = await createTestWorkspace();
  try {
    const space = w.snapshot().space!;
    const doc = await importFile(w, space, { bytes: pdf('v1'), name: 'Plan.pdf' });
    const v1 = (await readEntry(w.data, space, doc))!;
    await addRevision(w, space, v1, { bytes: pdf('mac'), name: 'Plan.pdf' });
    // Simulate a second device's revision on the same base.
    await addRevision(w, space, v1, { bytes: pdf('phone'), name: 'Plan.pdf' });
    let e = (await readEntry(w.data, space, doc))!;
    assert.equal(e.conflicts.length, 2);
    assert.equal(e.revisions.length, 3);

    const [first, second] = e.conflicts;
    const copy = await saveAsCopy(w, space, e, second, 'from iPhone');
    e = (await readEntry(w.data, space, doc))!;
    assert.equal(e.conflicts.length, 0);
    assert.equal(e.current!.id, first.id);
    const c = (await readEntry(w.data, space, copy))!;
    assert.equal(c.name, 'Plan (from iPhone).pdf');
    assert.equal(c.current!.hash, second.hash);
    assert.equal(c.parent, e.parent);

    // Same-millisecond revisions sort by random ID, so find the original by its empty base.
    await restoreRevision(
      w,
      space,
      e,
      e.revisions.find((r) => !r.base)!,
    );
    e = (await readEntry(w.data, space, doc))!;
    assert.equal(e.current!.hash, nodeHash(pdf('v1')));
    assert.equal(e.revisions.length, 4);
    assert.equal(e.conflicts.length, 0);

    await addRevision(w, space, (await readEntry(w.data, space, doc))!, {
      bytes: pdf('x'),
      name: 'Plan.pdf',
    });
    await addRevision(w, space, e, { bytes: pdf('y'), name: 'Plan.pdf' });
    e = (await readEntry(w.data, space, doc))!;
    const kept = e.conflicts[1];
    await resolveConflict(w.data, space, e, kept);
    e = (await readEntry(w.data, space, doc))!;
    assert.equal(e.conflicts.length, 0);
    assert.equal(e.current!.id, kept.id);
    assert.equal(e.revisions.length, 6);
    assert.equal(e.revisions.filter((r) => r.setAside).length, 2);
  } finally {
    await w.close();
  }
});

test('a loop made by two offline folder moves is cut at the smallest ID on every device', () => {
  const folder = (id: string, parent: string) =>
    parseEntry(entryDoc(id), { meta: { v: 1, kind: 'folder', name: id, parent } })!;
  const a = folder('a', 'b');
  const b = folder('b', 'a');
  const c = folder('c', 'b');
  for (const order of [
    [a, b, c],
    [c, b, a],
    [b, c, a],
  ]) {
    const tree = buildTree(order);
    assert.deepEqual(
      tree.children('').map((e) => e.id),
      ['a'],
    );
    assert.deepEqual(
      tree.path('c').map((e) => e.id),
      ['a', 'b', 'c'],
    );
    assert.equal(tree.repaired('a'), true);
  }
  // A missing parent shows the entry at the top level.
  const orphan = folder('o', 'gone');
  assert.deepEqual(
    buildTree([orphan])
      .children('')
      .map((e) => e.id),
    ['o'],
  );
});

test('availability: local, from a connected peer, transferring, unavailable', () => {
  const ref = { hash: 'f'.repeat(64), size: 10 };
  const net = { address: 'me', devices: ['me', 'mac'], nearby: ['mac'] };
  assert.equal(availability(ref, ['mac'], net, true).state, 'local');
  assert.deepEqual(availability(ref, ['mac'], net, false), { state: 'peer', holders: ['mac'] });
  const t = availability({ ...ref, size: 2 * 1024 * 1024 }, ['mac'], net, false, {
    holder: 'mac',
    since: 1,
  });
  assert.equal(t.state === 'transferring' && t.direct, true);
  const away = availability(ref, ['mac'], { ...net, nearby: [] }, false);
  assert.equal(away.state, 'unavailable');
  assert.match(away.state === 'unavailable' ? away.reason : '', /not connected/);
  const unlinked = availability(ref, ['old-laptop'], net, false);
  assert.match(unlinked.state === 'unavailable' ? unlinked.reason : '', /no longer linked/);
  const failed = availability(ref, ['mac'], { ...net, nearby: [] }, false, undefined, 'declined');
  assert.match(failed.state === 'unavailable' ? failed.reason : '', /no longer has/);
  const retry = availability(ref, ['mac'], net, false, undefined, 'peer_gone');
  assert.equal(retry.state === 'peer' && !!retry.note, true);
  assert.equal(syncLabel(net), 'Connected to 1 device');
  assert.equal(deviceLabel('me', 'me'), 'this device');
});

test('transfers: verified reads, damaged bytes, and no holder to ask', async () => {
  const w = await createTestWorkspace();
  try {
    const space = w.snapshot().space!;
    const t = new Transfers(w, space, { timeoutMs: 50 });
    const doc = await importFile(w, space, { bytes: pdf(), name: 'a.pdf' });
    const e = (await readEntry(w.data, space, doc))!;
    const bytes = await t.read(e.current!);
    assert(bytes && nodeHash(bytes) === e.current!.hash);
    assert.equal(t.status(e.current!, ['test-device']).state, 'local');
    // The same hash with a different length is not the referenced blob.
    await assert.rejects(t.read({ ...e.current!, size: e.current!.size + 1 }), /did not match/);
    const missing = { hash: 'a'.repeat(64), size: 5 };
    assert.equal(await t.read(missing), null);
    assert.equal(await t.check(missing.hash), false);
    await assert.rejects(t.download(missing, []), /No answer/);
    await assert.rejects(t.download(missing, ['old-laptop']), /no longer linked/);
    assert.equal(t.status(missing, ['old-laptop']).state, 'unavailable');
    // React may unmount and remount an effect: the manager must listen again.
    let saved = 0;
    const t2 = new Transfers(w, space, { onSaved: () => saved++ });
    t2.close();
    t2.resume();
    await (w as unknown as { receive(e: object): void }).receive({
      type: 'asset_saved',
      space_id: space,
      hash: missing.hash,
    });
    assert.equal(saved, 1);
    assert.equal(t2.isLocal(missing.hash), true);
    t2.close();
    t.close();
  } finally {
    await w.close();
  }
});

test('keep on this device and asset.selected for another app', async () => {
  const w = await createTestWorkspace();
  try {
    const space = w.snapshot().space!;
    const doc = await importFile(w, space, {
      bytes: pdf(),
      name: 'Plan.pdf',
      mime: 'application/pdf',
    });
    await setKeep(w.data, space, doc, 'test-device', true);
    let e = (await readEntry(w.data, space, doc))!;
    assert.deepEqual(e.keep, ['test-device']);
    await setKeep(w.data, space, doc, 'test-device', false);
    e = (await readEntry(w.data, space, doc))!;
    assert.deepEqual(e.keep, []);

    const seen: Integration[] = [];
    const off = w.onIntegration((ev) => seen.push(ev));
    w.publish(assetSelected(e, e.current!, 'test-device', true));
    off();
    assert.deepEqual(seen, [
      {
        v: 1,
        type: 'asset.selected',
        asset: {
          hash: e.current!.hash,
          size: e.current!.size,
          mime: 'application/pdf',
          name: 'Plan.pdf',
          holder: 'test-device',
        },
      },
    ]);
    // Without local bytes the holder is a device that has them.
    const elsewhere = {
      ...e,
      holders: { [e.current!.hash]: ['mac'] },
      current: { ...e.current!, by: 'mac' },
    };
    assert.equal(assetSelected(elsewhere, elsewhere.current, 'phone', false).asset.holder, 'mac');
  } finally {
    await w.close();
  }
});

test('reading an entry this device does not hold creates no empty copy', async () => {
  const w = await createTestWorkspace();
  try {
    const space = w.snapshot().space!;
    assert.equal(await readEntry(w.data, space, entryDoc('missing')), null);
    assert.deepEqual(await w.data.listDocs(space), []);
  } finally {
    await w.close();
  }
});
