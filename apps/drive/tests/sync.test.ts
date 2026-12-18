// Real SDK replica tests (createReplicas from @suite/workspace/replicas). Each
// replica runs the Offline Protocol engine's WebAssembly build in Node behind
// a real Workspace and its real file adapter, linked into one personal space
// over in-memory links. This covers the SDK's merge, replication, attachment
// requests and durable restart, but not Bonjour, WebRTC, the Python or React
// Native bindings, platform storage (OPFS, Application Support) or devices.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createReplicas, type Replicas } from '@suite/workspace/replicas';
import type { Workspace } from '@suite/workspace';
import { encodeText, matches } from '../shared/bytes';
import {
  addRevision,
  createFolder,
  deleteForever,
  importFile,
  listEntries,
  move,
  readEntry,
  recordHolder,
  rename,
  resolveConflict,
  setKeep,
} from '../shared/drive';
import { PREFIX, holdersOf, type Entry } from '../shared/schema';
import { buildTree } from '../shared/tree';
import { Transfers } from '../shared/transfers';

const opts = { prefix: PREFIX };
const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
// A small but real PDF: header, one empty page, xref and trailer.
const PDF = encodeText(
  '%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n' +
    '2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n' +
    '3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]>>endobj\n' +
    'trailer<</Root 1 0 R>>\n%%EOF\n',
);
const entry = async (w: Workspace, doc: string) =>
  (await readEntry(w.data, w.snapshot().space!, doc))!;

// What the screens do: a Transfers manager that records this device as a
// holder whenever new bytes are cached.
function transfers(w: Workspace, space: string, timeoutMs?: number) {
  const t: Transfers = new Transfers(w, space, {
    timeoutMs,
    onSaved: (hash) =>
      void listEntries(w.data, space).then((all) =>
        recordHolder(w.data, space, all, hash, w.snapshot().address),
      ),
  });
  return t;
}

async function withNet(fn: (net: Replicas) => Promise<void>, options = {}) {
  const net = await createReplicas({ names: ['mac', 'phone'], ...options });
  try {
    await fn(net);
  } finally {
    await net.close();
  }
}

test('first demo: a PDF imported on the Mac opens on the phone, a rename travels back, and the cached PDF opens with the Mac gone', () =>
  withNet(async (net) => {
    const [mac, phone] = net.workspaces;
    const space = net.space!;
    const macT = transfers(mac, space);
    const phoneT = transfers(phone, space);
    try {
      const doc = await importFile(mac, space, {
        bytes: PDF,
        name: 'Boarding pass.pdf',
        mime: 'application/pdf',
      });
      await net.converge(opts);

      // The phone sees the entry and that the connected Mac has the bytes.
      let onPhone = await entry(phone, doc);
      assert.equal(onPhone.name, 'Boarding pass.pdf');
      assert.equal(onPhone.current!.hash, sha(PDF));
      assert.equal(await phoneT.check(onPhone.current!.hash), false);
      assert.deepEqual(phoneT.status(onPhone.current!, holdersOf(onPhone, onPhone.current!)), {
        state: 'peer',
        holders: [net.addresses[0]],
      });

      // Opening downloads it from the Mac and verifies the bytes.
      const opened = await phoneT.open(onPhone.current!, holdersOf(onPhone, onPhone.current!));
      assert.deepEqual(opened, PDF);
      assert(await matches(opened, onPhone.current!));
      assert.equal(phoneT.status(onPhone.current!, []).state, 'local');
      await net.waitFor(
        async () => (await entry(phone, doc)).holders[sha(PDF)]?.length === 2,
        'phone to record itself as a holder',
      );

      // A rename on the phone travels back to the Mac.
      await rename(phone.data, space, doc, 'Boarding pass – Tokyo.pdf');
      await net.converge(opts);
      assert.equal((await entry(mac, doc)).name, 'Boarding pass – Tokyo.pdf');
      assert.deepEqual((await entry(mac, doc)).holders[sha(PDF)], [...net.addresses].sort());

      // The Mac disconnects. The phone still opens its verified copy.
      net.offline(mac);
      await phone.refresh();
      onPhone = await entry(phone, doc);
      const again = await phoneT.read(onPhone.current!);
      assert.deepEqual(again, PDF);
      assert.equal(sha(again!), onPhone.current!.hash);
      assert.equal(onPhone.name, 'Boarding pass – Tokyo.pdf');
    } finally {
      macT.close();
      phoneT.close();
    }
  }));

test('offline rename on one device and move on the other both survive', () =>
  withNet(async (net) => {
    const [mac, phone] = net.workspaces;
    const space = net.space!;
    const folder = await createFolder(mac, space, 'Receipts');
    const doc = await importFile(mac, space, { bytes: PDF, name: 'scan.pdf' });
    await net.converge(opts);
    const folderId = (await entry(mac, folder)).id;

    net.offline(phone);
    await rename(mac.data, space, doc, 'Hotel receipt.pdf');
    const tree = buildTree(await listEntries(phone.data, space));
    await move(phone.data, space, tree, (await entry(phone, doc)).id, folderId);
    await net.settle(100);
    assert.equal((await entry(mac, doc)).parent, '');
    assert.equal((await entry(phone, doc)).name, 'scan.pdf');

    net.online(phone);
    await net.converge(opts);
    for (const w of [mac, phone]) {
      const e = await entry(w, doc);
      assert.equal(e.name, 'Hotel receipt.pdf');
      assert.equal(e.parent, folderId);
      const t = buildTree(await listEntries(w.data, space));
      assert.deepEqual(
        t.path(e.id).map((x) => x.name),
        ['Receipts', 'Hotel receipt.pdf'],
      );
    }
  }));

test('opposite offline folder moves make a loop that both devices repair the same way', () =>
  withNet(async (net) => {
    const [mac, phone] = net.workspaces;
    const space = net.space!;
    const a = await createFolder(mac, space, 'A', '', 'loop-a');
    const b = await createFolder(mac, space, 'B', '', 'loop-b');
    await net.converge(opts);
    net.offline(phone);
    await move(mac.data, space, buildTree(await listEntries(mac.data, space)), 'loop-a', 'loop-b');
    await move(
      phone.data,
      space,
      buildTree(await listEntries(phone.data, space)),
      'loop-b',
      'loop-a',
    );
    net.online(phone);
    await net.converge(opts);
    for (const w of [mac, phone]) {
      const t = buildTree(await listEntries(w.data, space));
      assert.deepEqual(
        t.children('').map((e) => e.name),
        ['A'],
      );
      assert.deepEqual(
        t.children('loop-a').map((e) => e.name),
        ['B'],
      );
    }
    void a;
    void b;
  }));

test('conflicting offline revisions stay accessible on both devices until someone resolves them', () =>
  withNet(async (net) => {
    const [mac, phone] = net.workspaces;
    const space = net.space!;
    const macT = transfers(mac, space);
    const phoneT = transfers(phone, space);
    try {
      const doc = await importFile(mac, space, { bytes: PDF, name: 'Plan.pdf' });
      await net.converge(opts);
      const base = await entry(phone, doc);

      net.offline(phone);
      const macBytes = encodeText('%PDF-1.4\n% Mac edit\n%%EOF\n');
      const phoneBytes = encodeText('%PDF-1.4\n% Phone edit 📱\n%%EOF\n');
      await addRevision(mac, space, await entry(mac, doc), { bytes: macBytes, name: 'Plan.pdf' });
      await addRevision(phone, space, base, { bytes: phoneBytes, name: 'Plan.pdf' });
      net.online(phone);
      await net.converge(opts);

      for (const [w, t] of [
        [mac, macT],
        [phone, phoneT],
      ] as const) {
        const e = await entry(w, doc);
        assert.equal(e.conflicts.length, 2, 'both tips are shown');
        assert.deepEqual(
          new Set(e.conflicts.map((r) => r.hash)),
          new Set([sha(macBytes), sha(phoneBytes)]),
        );
        // Each device opens the other's version, fetched and verified.
        for (const rev of e.conflicts) {
          const bytes = await t.open(rev, holdersOf(e, rev));
          assert.equal(sha(bytes), rev.hash);
        }
      }

      const e = await entry(mac, doc);
      const keep = e.conflicts.find((r) => r.hash === sha(phoneBytes))!;
      await resolveConflict(mac.data, space, e, keep);
      await net.converge(opts);
      for (const w of [mac, phone]) {
        const after = await entry(w, doc);
        assert.equal(after.conflicts.length, 0);
        assert.equal(after.current!.hash, sha(phoneBytes));
        assert(
          after.revisions.some((r) => r.hash === sha(macBytes) && r.setAside),
          'the other version stays in history',
        );
      }
    } finally {
      macT.close();
      phoneT.close();
    }
  }));

test('a file whose only holder is offline is unavailable, then downloads on retry after it reconnects', () =>
  withNet(async (net) => {
    const [mac, phone] = net.workspaces;
    const space = net.space!;
    const phoneT = transfers(phone, space, 400);
    try {
      const doc = await importFile(mac, space, { bytes: PDF, name: 'away.pdf' });
      await net.converge(opts);
      net.offline(mac);
      await net.settle(50);
      const e = await entry(phone, doc);
      const holders = holdersOf(e, e.current!);
      // The shell's `nearby` follows the SDK's neighbour events.
      assert.equal(phone.snapshot().nearby.includes(net.addresses[0]), false);
      // Until the cache answers, the state is "checking", never a guess.
      assert.equal(phoneT.status(e.current!, holders).state, 'checking');
      assert.equal(await phoneT.check(e.current!.hash), false);
      const first = phoneT.status(e.current!, holders);
      assert.equal(first.state, 'unavailable');
      assert.match(first.state === 'unavailable' ? first.reason : '', /not connected/);
      // Retrying anyway ends with a visible "no answer" rather than a spinner.
      await assert.rejects(phoneT.open(e.current!, holders), /No answer/);
      const after = phoneT.status(e.current!, holders);
      assert.match(after.state === 'unavailable' ? after.reason : '', /No answer/);

      net.online(mac);
      await net.waitFor(
        () => phone.snapshot().nearby.includes(net.addresses[0]),
        'Mac to reconnect',
      );
      // The SDK still delivers the request made while the Mac was away, and a
      // late arrival clears the "no answer" state without another tap.
      await net.waitFor(
        () => phoneT.status(e.current!, holders).state === 'local',
        'late delivery',
      );
      const bytes = await phoneT.open(e.current!, holders);
      assert.equal(sha(bytes), e.current!.hash);
      assert.equal(phoneT.status(e.current!, holders).state, 'local');
    } finally {
      phoneT.close();
    }
  }));

test('a holder that lost the bytes declines, and the phone shows why', () =>
  withNet(async (net) => {
    const [mac, phone] = net.workspaces;
    const space = net.space!;
    const phoneT = transfers(phone, space, 2000);
    try {
      const doc = await importFile(mac, space, { bytes: PDF, name: 'gone.pdf' });
      await net.converge(opts);
      const e = await entry(phone, doc);
      // Point the reference at bytes no device has, as after a cleared cache.
      const missing = { ...e.current!, hash: 'b'.repeat(64) };
      await assert.rejects(
        phoneT.download(missing, [net.addresses[0]]),
        /no longer has this version/,
      );
      const status = phoneT.status(missing, [net.addresses[0]]);
      assert.equal(status.state, 'peer');
      assert.match(status.state === 'peer' ? (status.note ?? '') : '', /no longer has/);
    } finally {
      phoneT.close();
    }
  }));

test('a file over 1 MiB is fetched over a direct session and verified', () =>
  withNet(async (net) => {
    const [mac, phone] = net.workspaces;
    const space = net.space!;
    const phoneT = transfers(phone, space, 8000);
    try {
      const big = new Uint8Array(3 * 1024 * 1024 + 17);
      for (let i = 0; i < big.length; i++) big[i] = (i * 31 + (i >> 10)) & 0xff;
      const doc = await importFile(mac, space, { bytes: big, name: 'scan.tiff' });
      await net.converge(opts);
      const e = await entry(phone, doc);
      assert.equal(await phoneT.check(e.current!.hash), false);
      assert.equal(phoneT.status(e.current!, holdersOf(e, e.current!)).state, 'peer');
      const pending = phoneT.download(e.current!, holdersOf(e, e.current!));
      const during = phoneT.status(e.current!, holdersOf(e, e.current!));
      assert.equal(during.state === 'transferring' && during.direct, true);
      await pending;
      const bytes = (await phoneT.read(e.current!))!;
      assert.equal(bytes.length, big.length);
      assert.equal(sha(bytes), sha(big));
    } finally {
      phoneT.close();
    }
  }));

test('entries, keep choices and downloaded bytes survive a durable restart of both devices', () =>
  withNet(
    async (net) => {
      const [mac, phone] = net.workspaces;
      const space = net.space!;
      let phoneT = transfers(phone, space);
      const folder = await createFolder(mac, space, 'Travel');
      const doc = await importFile(
        mac,
        space,
        { bytes: PDF, name: 'pass.pdf' },
        (await entry(mac, folder)).id,
      );
      await net.converge(opts);
      const e = await entry(phone, doc);
      await setKeep(phone.data, space, doc, phone.snapshot().address, true);
      await phoneT.open(e.current!, holdersOf(e, e.current!));
      await net.waitFor(
        async () => (await entry(phone, doc)).holders[e.current!.hash]?.length === 2,
        'holder record',
      );
      await net.converge(opts);
      phoneT.close();

      net.offline(1);
      const phone2 = await net.restart(1);
      assert.equal(phone2.snapshot().space, space);
      const after = await entry(phone2, doc);
      assert.equal(after.name, 'pass.pdf');
      assert.deepEqual(after.keep, [phone2.snapshot().address]);
      assert.equal(
        buildTree(await listEntries(phone2.data, space)).path(after.id)[0].name,
        'Travel',
      );
      // The Mac is unreachable, so these bytes can only come from the phone's own cache.
      phoneT = transfers(phone2, space);
      const bytes = await phoneT.read(after.current!);
      assert(bytes && sha(bytes) === after.current!.hash);
      phoneT.close();

      const mac2 = await net.restart(0);
      assert.equal((await listEntries(mac2.data, space)).length, 2);
    },
    { durable: true },
  ));

test('an entry deleted forever on one device and renamed offline on the other comes back', () =>
  withNet(async (net) => {
    const [mac, phone] = net.workspaces;
    const space = net.space!;
    const doc = await importFile(mac, space, { bytes: PDF, name: 'draft.pdf' });
    await net.converge(opts);
    net.offline(phone);
    await deleteForever(mac.data, space, [doc]);
    await rename(phone.data, space, doc, 'final.pdf');
    assert.deepEqual(await listEntries(mac.data, space), []);
    net.online(phone);
    await net.converge(opts);
    const back: Entry = await entry(mac, doc);
    assert.equal(back.name, 'final.pdf');
  }));
