// Pure logic and the call log on the in-memory fixture (createTestWorkspace:
// no networking, encryption or SDK persistence).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createTestWorkspace } from '@suite/workspace/testing';
import {
  MAX_SKEW,
  RING_MS,
  encodePacket,
  glareWinner,
  isCallId,
  newCallId,
  parsePacket,
  ringDeadline,
} from '../shared/protocol';
import {
  BATCH,
  CallLog,
  LOCAL_SPACE,
  duration,
  encodeRecord,
  logDoc,
  outcomeLabel,
  parseRecord,
  type CallRecord,
} from '../shared/schema';
import { mediaError } from '../shared/media';

const CALL = newCallId(1_700_000_000_000);
const PEER = 'off1q' + 'a'.repeat(40);

test('packets round-trip and every type validates', () => {
  const bodies = [
    { type: 'meet.ring', call: CALL, at: 5, ttl: RING_MS, video: true },
    { type: 'meet.accept', call: CALL, mic: true, cam: false },
    { type: 'meet.decline', call: CALL, reason: 'busy' },
    { type: 'meet.cancel', call: CALL },
    { type: 'meet.offer', call: CALL, sdp: 'v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\n' },
    { type: 'meet.answer', call: CALL, sdp: 'v=0\r\n' },
    {
      type: 'meet.ice',
      call: CALL,
      c: [
        {
          candidate: 'candidate:1 1 udp 1 192.168.1.2 5000 typ host',
          sdpMid: '0',
          sdpMLineIndex: 0,
        },
      ],
    },
    { type: 'meet.ice', call: CALL, c: [], done: true },
    { type: 'meet.state', call: CALL, mic: false, cam: true },
    { type: 'meet.hangup', call: CALL },
    { type: 'meet.hangup', call: CALL, reason: 'failed' },
  ] as const;
  for (const b of bodies) {
    const text = encodePacket(b as Parameters<typeof encodePacket>[0]);
    const parsed = parsePacket(text);
    assert.deepEqual(parsed, { v: 1, app: 'meet', ...b }, b.type);
    assert.deepEqual(parsePacket(JSON.parse(text)), parsed, 'objects parse like text');
  }
});

test('malformed, stale-format and foreign packets are rejected', () => {
  const ok = { v: 1, app: 'meet', call: CALL };
  const bad: unknown[] = [
    null,
    'hello',
    '[1]',
    '{bad json',
    { ...ok, type: 'meet.ring', at: 1, ttl: RING_MS, video: true, v: 2 },
    { ...ok, type: 'meet.ring', at: 1, ttl: RING_MS, video: true, app: 'chat' },
    { ...ok, type: 'meet.ring', at: 1, ttl: RING_MS, video: true, call: 'short' },
    { ...ok, type: 'meet.ring', at: 1, ttl: RING_MS, video: true, call: 'UPPERCASE00000' },
    { ...ok, type: 'meet.ring', at: 1, ttl: 600_000, video: true },
    { ...ok, type: 'meet.ring', at: 1, ttl: 10, video: true },
    { ...ok, type: 'meet.ring', at: -1, ttl: RING_MS, video: true },
    { ...ok, type: 'meet.ring', at: 1, ttl: RING_MS, video: 'yes' },
    { ...ok, type: 'meet.accept', mic: 1, cam: true },
    { ...ok, type: 'meet.decline', reason: 'nope' },
    { ...ok, type: 'meet.offer', sdp: '' },
    { ...ok, type: 'meet.offer', sdp: 'not sdp' },
    { ...ok, type: 'meet.offer', sdp: 'v=0' + 'x'.repeat(30_000) },
    { ...ok, type: 'meet.ice', c: [] },
    { ...ok, type: 'meet.ice', c: [{ candidate: 'evil', sdpMid: '0', sdpMLineIndex: 0 }] },
    {
      ...ok,
      type: 'meet.ice',
      c: [{ candidate: 'candidate:1', sdpMid: null, sdpMLineIndex: null }],
    },
    {
      ...ok,
      type: 'meet.ice',
      c: Array(41).fill({ candidate: 'candidate:1', sdpMid: '0', sdpMLineIndex: 0 }),
    },
    { ...ok, type: 'meet.hangup', reason: 'bored' },
    { ...ok, type: 'meet.video' },
    'x'.repeat(50 * 1024),
  ];
  for (const b of bad)
    assert.equal(
      parsePacket(typeof b === 'string' ? b : JSON.stringify(b)),
      null,
      JSON.stringify(b)?.slice(0, 80),
    );
});

test('a ring expires by arrival time and by its sender clock, allowing for skew', () => {
  const ring = { at: 1_000_000, ttl: 45_000 };
  // Fresh: arrived at once.
  assert.equal(ringDeadline(ring, 1_000_100, 1_000_200), 1_045_100);
  // Its lifetime after arrival has passed.
  assert.equal(ringDeadline(ring, 1_000_100, 1_046_000), null);
  // A sender clock 90 s behind ours is within the allowed skew.
  assert.equal(ringDeadline(ring, 1_090_000, 1_090_000), 1_135_000);
  // Sent more than lifetime plus skew before it arrived: a held or replayed copy.
  assert.equal(
    ringDeadline(ring, ring.at + 45_000 + MAX_SKEW + 1, ring.at + 45_000 + MAX_SKEW + 1),
    null,
  );
  // A sender clock far ahead cannot extend it past its lifetime after arrival.
  assert.equal(ringDeadline({ at: 9_000_000, ttl: 45_000 }, 1_000_000, 1_000_000), 1_045_000);
});

test('call IDs are valid, unique and sort by creation; crossed calls agree on one', () => {
  const ids = Array.from({ length: 200 }, (_, i) => newCallId(1_700_000_000_000 + i * 1000));
  assert.ok(ids.every(isCallId));
  assert.equal(new Set(ids).size, ids.length);
  assert.deepEqual([...ids].sort(), ids);
  const [a, b] = [newCallId(), newCallId()];
  assert.equal(glareWinner(a, b), glareWinner(b, a));
});

test('call records round-trip and reject bad data', () => {
  const r: CallRecord = {
    v: 1,
    id: CALL,
    peer: PEER,
    dir: 'out',
    video: true,
    at: 10,
    connected: 20,
    ended: 80_000,
    outcome: 'completed',
  };
  assert.deepEqual(parseRecord(CALL, encodeRecord(r)), r);
  assert.equal(parseRecord('other0000000000', encodeRecord(r)), null, 'ID must match the key');
  assert.equal(parseRecord(CALL, encodeRecord({ ...r, outcome: 'weird' as never })), null);
  assert.equal(parseRecord(CALL, '{'), null);
  assert.equal(outcomeLabel({ outcome: 'completed', dir: 'in' }), 'Incoming');
  assert.equal(outcomeLabel({ outcome: 'busy', dir: 'out' }), 'Busy');
  assert.equal(duration(65_000), '1:05');
  assert.equal(duration(3_725_000), '1:02:05');
});

test('the call log stores each call once, rolls into batches and reloads', async () => {
  const w = await createTestWorkspace();
  try {
    const log = new CallLog(w.data);
    await log.load();
    const records: CallRecord[] = Array.from({ length: BATCH + 5 }, (_, i) => ({
      v: 1,
      id: newCallId(1_700_000_000_000 + i),
      peer: PEER,
      dir: i % 2 ? 'in' : 'out',
      video: false,
      at: 1_700_000_000_000 + i,
      ended: 1_700_000_000_000 + i + 10,
      outcome: 'missed',
    }));
    for (const r of records) await log.add(r);
    assert.equal(await log.add(records[3]), false, 'a second record for one ID is ignored');
    await log.idle();
    const docs = (await w.data.listDocs(LOCAL_SPACE)).sort();
    assert.deepEqual(docs, [logDoc(0), logDoc(1)]);
    assert.equal((await w.data.listSpaces()).includes(LOCAL_SPACE), true);
    const again = new CallLog(w.data);
    await again.load();
    assert.equal(again.list(1000).length, records.length);
    assert.equal(again.list(1)[0].id, records[records.length - 1].id, 'newest first');
    assert.ok(again.has(records[0].id));
    // Writing after a reload continues the last batch.
    await again.add({ ...records[0], id: newCallId(1_800_000_000_000) });
    assert.deepEqual((await w.data.listDocs(LOCAL_SPACE)).sort(), [logDoc(0), logDoc(1)]);
  } finally {
    await w.close();
  }
});

test('media errors become messages a person can act on', () => {
  assert.match(mediaError({ name: 'NotAllowedError' }, 'microphone').message, /denied/);
  assert.equal(mediaError({ name: 'NotFoundError' }, 'camera').kind, 'missing');
  assert.equal(mediaError({ name: 'NotReadableError' }, 'camera').kind, 'busy');
  assert.equal(mediaError(new Error('x'), 'camera').kind, 'other');
});
