import test from 'node:test';
import assert from 'node:assert/strict';
import { DEVICES_DOC, deviceLabel, parseDevice, type Workspace } from '@suite/workspace';
import { createTestWorkspace } from '@suite/workspace/testing';
import { createReplicas } from '@suite/workspace/replicas';

const until = async (w: Workspace, ok: () => boolean, ms = 10000) => {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw Error('Timed out waiting for device info');
    await new Promise((r) => setTimeout(r, 20));
  }
};

test('device labels join brand and model without repeating the brand', () => {
  assert.equal(
    deviceLabel({ brand: 'Samsung', model: 'SM-S918B', kind: 'phone' }),
    'Samsung SM-S918B',
  );
  assert.equal(
    deviceLabel({ brand: 'Google', model: 'Google Pixel 8', kind: 'phone' }),
    'Google Pixel 8',
  );
  assert.equal(
    deviceLabel({ brand: 'Chrome', model: 'on macOS', kind: 'browser' }),
    'Chrome on macOS',
  );
  assert.equal(deviceLabel({ brand: 'Apple', model: '', kind: 'phone' }), 'Apple');
  assert.equal(deviceLabel(undefined), null);
});

test('untrusted device entries are cleaned or refused', () => {
  assert.equal(parseDevice('not json'), null);
  assert.equal(parseDevice({ brand: 1, model: null }), null);
  assert.deepEqual(parseDevice('{"brand":"  Apple ","model":"MacBook\\nAir","kind":"toaster"}'), {
    brand: 'Apple',
    model: 'MacBook Air',
    kind: 'computer',
  });
  assert.equal(
    parseDevice({ brand: 'x'.repeat(500), model: 'y', kind: 'phone' })!.brand.length,
    60,
  );
});

test('describe publishes once and lands in the snapshot', async () => {
  const w = await createTestWorkspace(),
    space = w.snapshot().space!;
  let writes = 0;
  const off = w.onEvent((e) => {
    if (e.type === 'data_changed' && e.doc_id === DEVICES_DOC) writes++;
  });
  const info = { brand: 'Apple', model: 'MacBook Air (M2)', kind: 'computer' } as const;
  w.describe(info);
  await until(w, () => !!w.snapshot().deviceInfo['test-device']);
  assert.deepEqual(w.snapshot().deviceInfo['test-device'], info);
  // Unchanged on the next start: no new write.
  w.describe({ ...info });
  await w.refresh();
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(writes, 1);
  // A malformed entry from another device is ignored, not shown.
  await w.data.mapSet(space, DEVICES_DOC, 'devices', 'other', { kind: 'text', value: '{' });
  await w.data.flush(space, DEVICES_DOC);
  await w.refresh();
  assert.equal(w.snapshot().deviceInfo.other, undefined);
  off();
  await w.close();
});

test('linked devices see each other’s brand and model over the real SDK', async () => {
  const net = await createReplicas();
  try {
    const [mac, phone] = net.workspaces;
    const [macAddress, phoneAddress] = net.addresses;
    mac.describe({ brand: 'Apple', model: 'MacBook Pro (M3 Pro)', kind: 'computer' });
    phone.describe({ brand: 'Samsung', model: 'SM-S918B', kind: 'phone' });
    await until(mac, () => !!mac.snapshot().deviceInfo[phoneAddress]);
    await until(phone, () => !!phone.snapshot().deviceInfo[macAddress]);
    assert.equal(deviceLabel(mac.snapshot().deviceInfo[phoneAddress]), 'Samsung SM-S918B');
    assert.equal(
      deviceLabel(phone.snapshot().deviceInfo[macAddress]),
      'Apple MacBook Pro (M3 Pro)',
    );
  } finally {
    await net.close();
  }
});
