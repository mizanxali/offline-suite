// Pure state machine tests for presentation control (no I/O, simulated
// clock). The same rules run over real ephemeral messages in tests/sync.test.ts.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  HELLO_RETRY_MS,
  PENDING_MS,
  Presenter,
  Remote,
  STALE_MS,
  parsePacket,
  type CommandPacket,
  type StatePacket,
} from '../shared/remote';

const order = ['slide01', 'slide02', 'slide03', 'slide04', 'slide05'];
const MAC = 'off1mac',
  PHONE = 'off1phone';

/** A remote that has said hello and received the answer. */
function connected(p: Presenter, now = 0, id = 'remote1') {
  const r = new Remote(id);
  const hello = r.hello(now);
  p.hello(PHONE, hello.remote);
  assert.ok(r.receive(MAC, p.state(), now));
  assert.equal(r.status(now), 'live');
  return r;
}
const cmd = (r: Remote, op: 'next' | 'prev', now: number) => {
  const c = r.tap(op, now, order);
  assert.ok(!('refused' in c), 'refused' in c ? c.refused : '');
  return c as CommandPacket;
};

test('packets: only well-formed Slides packets parse; notes never appear in state', () => {
  const p = new Presenter('deck0001', order);
  const state = p.state();
  assert.deepEqual(parsePacket(JSON.stringify(state)), state);
  assert.equal('notes' in state, false);
  assert.equal(JSON.stringify(state).includes('notes'), false);
  const hello = { v: 1, app: 'slides', type: 'remote.hello', remote: 'remote1' };
  assert.deepEqual(parsePacket(JSON.stringify(hello)), hello);
  const good = { v: 1, app: 'slides', type: 'remote.command', session: p.session, remote: 'remote1', n: 1, base: 0, op: 'next', from: 'slide01', to: null };
  assert.deepEqual(parsePacket(JSON.stringify(good)), good);
  const bad: unknown[] = [
    'not json',
    42,
    JSON.stringify(null),
    JSON.stringify([]),
    JSON.stringify({ ...state, app: 'canvas' }),
    JSON.stringify({ ...state, v: 2 }),
    JSON.stringify({ ...state, slide: '../x' }),
    JSON.stringify({ ...state, index: 9, count: 5 }),
    JSON.stringify({ ...state, seq: -1 }),
    JSON.stringify({ ...state, acks: { bad_id: 1 } }),
    JSON.stringify({ ...good, n: 0 }),
    JSON.stringify({ ...good, op: 'delete' }),
    JSON.stringify({ ...good, op: 'goto', to: null }),
    JSON.stringify({ ...good, to: 'x y' }),
    JSON.stringify({ ...hello, remote: '' }),
    JSON.stringify({ type: 'chat', text: 'hello' }),
    'x'.repeat(5000),
  ];
  for (const b of bad) assert.equal(parsePacket(b), null, String(b).slice(0, 60));
});

test('presenter: next, prev and goto from a remote; duplicates change nothing', () => {
  const p = new Presenter('deck0001', order);
  const r = connected(p);
  const c1 = cmd(r, 'next', 10);
  assert.equal(r.shown(10), 'slide02', 'the remote shows its tap at once');
  assert.equal(p.command(PHONE, c1), 'applied');
  assert.equal(p.slide, 'slide02');
  assert.equal(p.command(PHONE, c1), 'duplicate', 'a repeated packet is ignored');
  assert.equal(p.slide, 'slide02');
  r.receive(MAC, p.state(), 20);
  assert.equal(r.pending, null, 'the state acknowledged the tap');

  // Two quick taps before any state comes back both count.
  const c2 = cmd(r, 'next', 30);
  const c3 = cmd(r, 'next', 31);
  assert.equal(c3.from, 'slide03');
  assert.equal(p.command(PHONE, c2), 'applied');
  assert.equal(p.command(PHONE, c3), 'applied');
  assert.equal(p.slide, 'slide04');
  r.receive(MAC, p.state(), 40);
  const back = cmd(r, 'prev', 50);
  assert.equal(p.command(PHONE, back), 'applied');
  assert.equal(p.slide, 'slide03');
  r.receive(MAC, p.state(), 60);
  const jump = r.tap('goto', 70, order, 'slide05') as CommandPacket;
  assert.equal(p.command(PHONE, jump), 'applied');
  assert.equal(p.slide, 'slide05');
  r.receive(MAC, p.state(), 80);
  assert.deepEqual(r.tap('next', 90, order), { refused: 'This is the last slide' });
});

test('a tap made for a slide the presenter already left is dropped, not applied twice', () => {
  const p = new Presenter('deck0001', order);
  const r = connected(p);
  const c = cmd(r, 'next', 10); // the phone means "slide01 -> slide02"
  p.next(); // the Mac's own arrow key got there first
  assert.equal(p.command(PHONE, c), 'stale');
  assert.equal(p.slide, 'slide02', 'not slide03');
  // The answer acknowledges the dropped tap, so the remote shows the truth.
  r.receive(MAC, p.state(), 20);
  assert.equal(r.pending, null);
  assert.equal(r.shown(20), 'slide02');
});

test('a missed state is corrected by the next one; an unanswered tap expires', () => {
  const p = new Presenter('deck0001', order);
  const r = connected(p);
  p.next();
  const lost = p.state(); // never delivered
  p.next();
  assert.ok(lost.seq < p.state().seq);
  r.receive(MAC, p.state(), 100);
  assert.equal(r.shown(100), 'slide03');
  // An old state arriving late is ignored.
  assert.equal(r.receive(MAC, lost, 110), false);
  assert.equal(r.shown(110), 'slide03');
  // A command lost on the way: the remote shows its guess, then falls back.
  cmd(r, 'next', 200);
  assert.equal(r.shown(201), 'slide04');
  r.receive(MAC, p.state(), 300); // heartbeat without an ack
  assert.equal(r.shown(300), 'slide04', 'still pending');
  assert.equal(r.shown(200 + PENDING_MS + 1), 'slide03');
});

test('reconnecting restores the position and never replays taps from before the break', () => {
  const p = new Presenter('deck0001', order);
  const r = connected(p, 0);
  const before = cmd(r, 'next', 10);
  assert.equal(p.command(PHONE, before), 'applied');
  r.receive(MAC, p.state(), 20);
  // A tap is made just as the link drops; suppose a transport kept it.
  const queued = cmd(r, 'next', 30);
  r.lost();
  assert.equal(r.status(31), 'lost');
  assert.deepEqual(r.tap('next', 32, order), { refused: 'Not connected to the presentation' }, 'taps while lost are refused');
  // The Mac moves on by itself.
  p.next();
  p.next();
  assert.equal(p.slide, 'slide04');
  // Silence past the stale limit is also "lost".
  assert.equal(r.status(20 + STALE_MS + 1), 'lost');

  // Reconnect: hello first, and the presenter refuses anything older.
  const now = 20 + STALE_MS + 10;
  assert.ok(r.needsHello(now));
  p.hello(PHONE, r.hello(now).remote);
  assert.equal(p.command(PHONE, queued), 'stale', 'the old tap is not replayed');
  assert.equal(p.slide, 'slide04');
  // A heartbeat before the hello's answer does not count as synced... the answer does.
  r.receive(MAC, p.state(), now + 1);
  assert.equal(r.status(now + 1), 'live');
  assert.equal(r.shown(now + 1), 'slide04', 'the remote restores the current position');
  const fresh = cmd(r, 'next', now + 2);
  assert.equal(p.command(PHONE, fresh), 'applied');
  assert.equal(p.slide, 'slide05');
});

test('a remote that never said hello loses only its first tap; a restarted remote starts over', () => {
  const p = new Presenter('deck0001', order);
  const r = new Remote('remote1');
  // It heard a heartbeat but its hello was lost.
  r.receive(MAC, p.state(), 0);
  assert.equal(r.status(0), 'syncing');
  assert.ok(r.needsHello(0));
  r.hello(0);
  assert.equal(r.needsHello(1), false);
  assert.equal(r.needsHello(HELLO_RETRY_MS + 1), true, 'an unanswered hello is repeated');
  r.receive(MAC, p.state(), 2);
  assert.equal(r.status(2), 'live');
  const c = cmd(r, 'next', 3);
  assert.equal(p.command(PHONE, c), 'stale', 'unknown remote: registered, first tap dropped');
  r.receive(MAC, p.state(), 4);
  assert.equal(p.command(PHONE, cmd(r, 'next', 5)), 'applied');
  // The phone app restarts: new remote ID, counter from 1 again.
  const again = connected(p, 10, 'remote2');
  assert.equal(p.command(PHONE, cmd(again, 'next', 11)), 'applied');
  assert.equal(p.slide, 'slide03');
});

test('deck changes while presenting; ending; a second presentation takes over only when the first is away', () => {
  const p = new Presenter('deck0001', order, 'slide03');
  assert.equal(p.index, 2);
  assert.equal(p.setOrder(['slide03', 'slide01', 'slide02', 'slide04', 'slide05']), true);
  assert.equal(p.slide, 'slide03');
  assert.equal(p.index, 0);
  assert.equal(p.setOrder(['slide01', 'slide02', 'slide04', 'slide05']), true, 'current slide deleted');
  assert.equal(p.slide, 'slide01', 'the slide now at its place');
  assert.equal(p.setOrder(['slide01', 'slide02', 'slide04', 'slide05']), false);

  const r = connected(p, 0);
  const other = new Presenter('deck0002', ['slide09']);
  assert.equal(r.receive('off1ipad', other.state(), 100), false, 'the current presenter is still live');
  assert.equal(r.receive('off1ipad', other.state(), STALE_MS + 10), true);
  assert.equal(r.status(STALE_MS + 10), 'lost', 'must say hello to the new presenter first');

  const q = new Presenter('deck0001', order);
  const r2 = connected(q, 0);
  q.end();
  r2.receive(MAC, q.state(), 5);
  assert.equal(r2.status(5), 'searching');
  assert.equal(q.command(PHONE, { ...(r2.tap('next', 6, order) as CommandPacket) }), 'ignored');
  assert.throws(() => new Presenter('deck0001', []));
});

test('state packets stay small and carry only position', () => {
  const p = new Presenter('deck0001', order);
  for (let i = 0; i < 12; i++) p.hello('off1device' + i, 'remote' + String(i).padStart(2, '0'));
  const s: StatePacket = p.state();
  assert.ok(Object.keys(s.acks).length <= 8);
  assert.ok(JSON.stringify(s).length < 1024);
  assert.deepEqual(Object.keys(s).sort(), ['acks', 'app', 'count', 'deck', 'ended', 'index', 'seq', 'session', 'slide', 'type', 'v']);
});
