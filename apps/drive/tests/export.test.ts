// Drive's read-only export (`shared/export.ts`), against documents made by
// Drive's own code. The first tests use the in-memory fixture
// (createTestWorkspace: one device, no networking). The last uses real SDK
// replicas (createReplicas: the WebAssembly engine in Node, two linked
// devices over in-memory links) to check that availability is reported
// honestly on a device that does not hold the bytes.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { Documents } from '@suite/workspace';
import { createTestWorkspace } from '@suite/workspace/testing';
import { createReplicas } from '@suite/workspace/replicas';
import { whereabouts } from '@suite/workspace/pick';
import { encodeText } from '../shared/bytes';
import {
  addRevision,
  createFolder,
  importFile,
  readEntry,
  rename,
  setTrashed,
} from '../shared/drive';
import { driveAssetFor, listDriveAssets, readDriveAsset } from '../shared/export';
import { PREFIX, entryId } from '../shared/schema';

const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
async function snapshot(data: Documents, space: string) {
  const docs = (await data.listDocs(space)).sort();
  return JSON.stringify(
    await Promise.all(docs.map(async (d) => [d, await data.docJson(space, d)])),
  );
}

test('lists current file versions as assets, with folders, filters and trash, and writes nothing', async () => {
  const w = await createTestWorkspace();
  const space = w.snapshot().space!;
  const me = w.snapshot().address;
  const net = { address: me, devices: [me], nearby: [] };
  try {
    const trips = await createFolder(w, space, 'Trips');
    const tripsId = entryId(trips)!;
    const sub = await createFolder(w, space, '2026', tripsId);
    const old = await createFolder(w, space, 'Old');
    const map = await importFile(
      w,
      space,
      { bytes: PNG, name: 'Map.png', mime: 'image/png' },
      entryId(sub)!,
    );
    const notes = await importFile(w, space, {
      bytes: encodeText('v1'),
      name: 'Notes.txt',
      mime: 'text/plain',
    });
    await importFile(
      w,
      space,
      { bytes: encodeText('gone'), name: 'Gone.txt', mime: 'text/plain' },
      entryId(old)!,
    );
    const binned = await importFile(w, space, {
      bytes: encodeText('bin'),
      name: 'Binned.txt',
      mime: 'text/plain',
    });
    await setTrashed(w.data, space, old, true);
    await setTrashed(w.data, space, binned, true);
    // A new version and a rename: the export hands over the current version under the current name.
    const before = (await readEntry(w.data, space, notes))!;
    await addRevision(w, space, before, {
      bytes: encodeText('version two'),
      name: 'Notes.txt',
      mime: 'text/plain',
    });
    await rename(w.data, space, notes, 'Meeting notes.txt');

    const frozen = await snapshot(w.data, space);
    const all = await listDriveAssets(w.data, space, net);
    assert.deepEqual(all.map((a) => a.asset.name).sort(), ['Map.png', 'Meeting notes.txt']);
    const n = all.find((a) => a.asset.name === 'Meeting notes.txt')!;
    assert.equal(n.asset.size, 'version two'.length, 'the current revision');
    assert.equal(n.asset.mime, 'text/plain');
    assert.equal(n.asset.holder, me);
    assert.equal(n.claimedHere, true);
    assert.equal(n.folder, '');
    assert.equal(n.conflict, false);
    const m = all.find((a) => a.asset.name === 'Map.png')!;
    assert.equal(m.folder, 'Trips / 2026');
    assert.equal(m.doc, map);
    assert.deepEqual(m.holders, [me]);

    assert.deepEqual(
      (await listDriveAssets(w.data, space, net, { accept: ['image/*'] })).map((a) => a.asset.name),
      ['Map.png'],
    );
    assert.deepEqual(
      await listDriveAssets(w.data, space, net, { accept: ['application/pdf'] }),
      [],
    );

    // One file by ID; folders, trashed files and unknown IDs are null and are not created.
    assert.equal((await readDriveAsset(w.data, space, entryId(map)!, net))?.asset.name, 'Map.png');
    assert.equal(await readDriveAsset(w.data, space, tripsId, net), null);
    assert.equal(await readDriveAsset(w.data, space, entryId(binned)!, net), null);
    assert.equal(await readDriveAsset(w.data, space, 'missing-id', net), null);
    assert.equal(await readDriveAsset(w.data, space, 'bad/id', net), null);
    assert.equal(
      await snapshot(w.data, space),
      frozen,
      'the export wrote nothing and created no documents',
    );

    // The cache, not the record, decides who the holder is.
    assert.equal(
      driveAssetFor(m, { ...net, devices: [me, 'off1mac'] }, false).holder,
      me,
      'no other holder',
    );
    assert.equal(
      driveAssetFor(
        { ...m, holders: [me, 'off1mac'] },
        { address: me, devices: [me, 'off1mac'], nearby: [] },
        false,
      ).holder,
      'off1mac',
    );
  } finally {
    await w.close();
  }
});

test('real SDK: a file imported on the Mac is listed on the phone as not on this device, held by the Mac', async () => {
  const net = await createReplicas({ names: ['mac', 'phone'] });
  try {
    const [mac, phone] = net.workspaces;
    const space = net.space!;
    const doc = await importFile(mac, space, { bytes: PNG, name: 'Logo.png', mime: 'image/png' });
    await net.converge({ prefix: PREFIX });
    const macAddr = mac.snapshot().address;
    const reach = phone.snapshot();

    const [item] = await listDriveAssets(phone.data, space, reach);
    assert.equal(item.doc, doc);
    assert.equal(item.claimedHere, false);
    assert.deepEqual(item.holders, [macAddr]);
    assert.equal(item.asset.holder, macAddr);
    assert.equal(await phone.files.read(item.asset.hash), null, 'the bytes are not on the phone');
    // What the picker shows: never "on this device" for the phone.
    assert.notEqual(whereabouts(item.holders, reach, false).state, 'local');
    assert.equal(driveAssetFor(item, reach, false).holder, macAddr);

    // On the Mac the same entry is local, with the Mac as holder.
    const [onMac] = await listDriveAssets(mac.data, space, mac.snapshot());
    assert.equal(onMac.claimedHere, true);
    assert.ok(await mac.files.read(onMac.asset.hash));
    assert.equal(whereabouts(onMac.holders, mac.snapshot(), true).state, 'local');
    assert.equal(driveAssetFor(onMac, mac.snapshot(), true).holder, macAddr);
  } finally {
    await net.close();
  }
});
