// Real SDK replica tests (createReplicas from @suite/workspace/replicas). Each
// replica runs the Offline Protocol engine's WebAssembly build in Node behind
// a real Workspace, linked into one personal space over in-memory links. This
// covers the SDK's merge, replication, ephemeral messages and durable
// restart, but not Bonjour, WebRTC, the Python or React Native bindings, or
// physical devices.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createReplicas } from '@suite/workspace/replicas';
import {
  createPlace,
  createRoute,
  editText,
  listPlaces,
  movePlace,
  readPlace,
  readRoute,
  removeAnnotation,
  setPlaceColor,
} from '../shared/places';
import { defaultPack } from '../shared/region';
import { walkRoute } from '../shared/route';
import { LiveBoard, locationPacket, parseLive } from '../shared/live';

const opts = { prefix: 'maps.' };
const pier = { lat: 37.8087, lon: -122.4098 };

test('first demo: a pin dropped on the phone appears on the Mac and survives a relaunch', async () => {
  const net = await createReplicas({ names: ['mac', 'phone'], durable: true });
  try {
    const space = net.space!;
    const [, phone] = net.workspaces;
    const doc = await createPlace(phone.data, space, { pos: pier, title: 'Meet at the pier', by: net.addresses[1] });
    await net.converge(opts);
    const onMac = (await readPlace(net.workspaces[0].data, space, doc))!;
    assert.deepEqual(onMac.pos, pier);
    assert.equal(onMac.title, 'Meet at the pier');
    assert.equal(onMac.by, net.addresses[1]);

    const mac = await net.restart(0);
    const phoneAgain = await net.restart(1);
    for (const w of [mac, phoneAgain]) {
      const places = await listPlaces(w.data, space);
      assert.deepEqual(places.map((p) => [p.doc, p.title, p.pos]), [[doc, 'Meet at the pier', pier]]);
    }
  } finally {
    await net.close();
  }
});

test('offline: the Mac renames a pin while the phone moves it and recolours it; all three survive', async () => {
  const net = await createReplicas({ names: ['mac', 'phone'] });
  try {
    const [mac, phone] = net.workspaces;
    const space = net.space!;
    const doc = await createPlace(mac.data, space, { pos: pier, title: 'Pier' });
    await net.converge(opts);
    net.offline(phone);
    await editText(mac.data, space, doc, 'title', 'Pier', 'Pier 39');
    await mac.data.flush(space, doc);
    const moved = { lat: 37.8095, lon: -122.4101 };
    await movePlace(phone.data, space, doc, moved);
    await setPlaceColor(phone.data, space, doc, 'red');
    await editText(phone.data, space, doc, 'note', '', 'Sea lions 🦭');
    await phone.data.flush(space, doc);
    net.online(phone);
    await net.converge(opts);
    for (const w of [mac, phone]) {
      const p = (await readPlace(w.data, space, doc))!;
      assert.equal(p.title, 'Pier 39');
      assert.deepEqual(p.pos, moved);
      assert.equal(p.color, 'red');
      assert.equal(p.note, 'Sea lions 🦭');
    }
  } finally {
    await net.close();
  }
});

test('two offline moves of the same pin resolve to one whole position, never a mix', async () => {
  const net = await createReplicas({ names: ['mac', 'phone'] });
  try {
    const [mac, phone] = net.workspaces;
    const space = net.space!;
    const doc = await createPlace(mac.data, space, { pos: pier });
    await net.converge(opts);
    net.offline(phone);
    const a = { lat: 37.801, lon: -122.401 },
      b = { lat: 37.792, lon: -122.392 };
    await movePlace(mac.data, space, doc, a);
    await movePlace(phone.data, space, doc, b);
    net.online(phone);
    await net.converge(opts);
    const final = (await readPlace(mac.data, space, doc))!.pos;
    assert.ok(
      JSON.stringify(final) === JSON.stringify(a) || JSON.stringify(final) === JSON.stringify(b),
      JSON.stringify(final),
    );
    assert.deepEqual((await readPlace(phone.data, space, doc))!.pos, final);
  } finally {
    await net.close();
  }
});

test('a walking route computed on the Mac replicates and a removal reaches the phone', async () => {
  const net = await createReplicas({ names: ['mac', 'phone'] });
  try {
    const [mac, phone] = net.workspaces;
    const space = net.space!;
    const pack = defaultPack();
    const from = { lat: 37.7955, lon: -122.3937 },
      to = { lat: 37.788, lon: -122.4075 };
    const r = walkRoute(pack, pack.project(from), pack.project(to));
    assert.ok(typeof r === 'object');
    const line = r.points.map((p) => pack.unproject(p));
    const doc = await createRoute(mac.data, space, { line, meters: r.meters, mode: 'walk', title: 'Lunch walk' });
    await net.converge(opts);
    const there = (await readRoute(phone.data, space, doc))!;
    assert.equal(there.title, 'Lunch walk');
    assert.equal(there.line.length, line.length);
    assert.ok(Math.abs(there.line[1].lat - line[1].lat) < 1e-6);
    const bytes = await phone.data.docSize(space, doc);
    assert.ok(bytes < 32 * 1024, `route document ${bytes} bytes`);

    const pin = await createPlace(phone.data, space, { pos: to });
    await net.converge(opts);
    await removeAnnotation(mac.data, space, pin);
    await net.converge(opts);
    assert.equal(await readPlace(phone.data, space, pin).catch(() => null), null);
  } finally {
    await net.close();
  }
});

test('live location travels as an ephemeral message and is not stored', async () => {
  const net = await createReplicas({ names: ['mac', 'phone'] });
  try {
    const [mac, phone] = net.workspaces;
    const board = new LiveBoard();
    const got = new Promise<void>((resolve) => {
      const off = mac.onMessage('maps', ({ packet, from }) => {
        const p = parseLive(packet);
        if (p && board.receive(from, p, from === net.addresses[1])) {
          off();
          resolve();
        }
      });
    });
    const before = await mac.data.listDocs(net.space!);
    await net.waitFor(async () => {
      try {
        await phone.send(net.addresses[0], JSON.stringify(locationPacket('abc', 1, pier, 8, 'gps')), true);
        return true;
      } catch {
        return false;
      }
    });
    await got;
    assert.deepEqual(
      board.list().map((p) => [p.from, p.lat, p.lon, p.acc]),
      [[net.addresses[1], pier.lat, pier.lon, 8]],
    );
    await net.settle();
    assert.deepEqual(await mac.data.listDocs(net.space!), before, 'no documents written');
  } finally {
    await net.close();
  }
});
