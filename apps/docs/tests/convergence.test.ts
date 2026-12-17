// Real SDK in Node: two (or more) WebAssembly engines from the sibling SDK's
// web binding behind real Workspace instances, linked into one personal space
// over in-memory links (`createReplicas`). Merges are Loro's, through the SDK.
// Not covered here: Bonjour, WebRTC, BroadcastChannel, the Python and React
// Native bindings, platform storage and physical devices.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createReplicas } from '@suite/workspace/replicas';
import { createDocument, readStructure, readText } from '../shared/store';
import { open, type, backspace, indexOf } from './helpers';

const PARAGRAPH = 'We meet at the harbour 🌊 at nine.\nBring 👨‍👩‍👧 snacks.\n';

test('first demo: type together, separate, edit one paragraph on both, reconnect to identical text', async () => {
  const net = await createReplicas({ names: ['mac', 'phone'] });
  const [macW, phoneW] = net.workspaces;
  const space = net.space!;
  const id = await createDocument(macW.data, space, 'Trip');
  await net.converge({ prefix: 'docs.' });
  const mac = open(macW, id),
    phone = open(phoneW, id);
  try {
    await mac.open();
    await phone.open();
    assert.equal(phone.getState().title, 'Trip');

    // Together: the Mac types, the phone sees it live, and the phone answers.
    type(mac, 0, PARAGRAPH);
    await mac.idle();
    await net.waitFor(() => phone.getState().text === PARAGRAPH, 'phone to show the Mac text');
    const end = indexOf(PARAGRAPH, '\nBring');
    phone.select({ start: end, end });
    type(phone, end, ' Sharp!');
    await phone.idle();
    const together = 'We meet at the harbour 🌊 at nine. Sharp!\nBring 👨‍👩‍👧 snacks.\n';
    await net.waitFor(() => mac.getState().text === together, 'Mac to show the phone text');

    // Separate. Each edits a different part of the same first paragraph.
    net.offline(phoneW);
    const harbour = indexOf(together, 'harbour');
    type(mac, harbour, 'old ');
    const nine = indexOf(together, 'nine');
    // The phone replaces "nine" with "ten 🕙" (select-and-type is one edit).
    const caret = nine + [...'ten 🕙'].length;
    phone.input(together.replace('nine', 'ten 🕙'), { start: caret, end: caret });
    await mac.idle();
    await phone.idle();
    await net.settle(100);
    assert.equal(mac.getState().text, together.replace('harbour', 'old harbour'));
    assert.equal(phone.getState().text, together.replace('nine', 'ten 🕙'));

    // Reconnect: identical text with both contributions, on screen and in the store.
    net.online(phoneW);
    await net.converge({ prefix: 'docs.' });
    const merged = 'We meet at the old harbour 🌊 at ten 🕙. Sharp!\nBring 👨‍👩‍👧 snacks.\n';
    await net.waitFor(
      () => mac.getState().text === merged && phone.getState().text === merged,
      'both editors to show the merged text',
    );
    assert.equal(await readText(macW.data, space, id), merged);
    assert.equal(await readText(phoneW.data, space, id), merged);
    // The phone's caret stayed after its own word although text arrived before it.
    assert.deepEqual(phone.getState().selection, {
      start: indexOf(merged, '. Sharp'),
      end: indexOf(merged, '. Sharp'),
    });
  } finally {
    await mac.close();
    await phone.close();
    await net.close();
  }
});

test('concurrent keystrokes in the same word while connected converge without loss', async () => {
  const net = await createReplicas({ names: ['mac', 'phone'] });
  const [macW, phoneW] = net.workspaces;
  const space = net.space!;
  const id = await createDocument(macW.data, space);
  await net.converge({ prefix: 'docs.' });
  const mac = open(macW, id),
    phone = open(phoneW, id);
  try {
    await mac.open();
    await phone.open();
    type(mac, 0, 'ab');
    await mac.idle();
    await net.waitFor(() => phone.getState().text === 'ab', 'phone to see ab');
    // Both type into the middle at the same moment, before either flush lands.
    type(mac, 1, 'MAC🍎');
    type(phone, 1, 'PHONE📱');
    await mac.idle();
    await phone.idle();
    await net.converge({ prefix: 'docs.' });
    await net.waitFor(
      () => mac.getState().text === phone.getState().text && mac.getState().text.length > 2,
      'editors to agree',
    );
    const text = mac.getState().text;
    assert.equal(text.length, 'aMAC🍎PHONE📱b'.length);
    assert(text.startsWith('a') && text.endsWith('b'));
    // Character-level merge keeps each run intact rather than interleaving letters.
    assert(text.includes('MAC🍎') && text.includes('PHONE📱'), text);
  } finally {
    await mac.close();
    await phone.close();
    await net.close();
  }
});

test('offline deletes and inserts on both sides of a ZWJ emoji converge and stay well formed', async () => {
  const net = await createReplicas({ names: ['mac', 'phone'] });
  const [macW, phoneW] = net.workspaces;
  const space = net.space!;
  const id = await createDocument(macW.data, space);
  const mac = open(macW, id),
    phone = open(phoneW, id);
  try {
    await net.converge({ prefix: 'docs.' });
    await mac.open();
    await phone.open();
    const start = 'Family: 👨‍👩‍👧 and flag 🇯🇵 end';
    type(mac, 0, start);
    await mac.idle();
    await net.waitFor(() => phone.getState().text === start, 'phone to catch up');
    net.offline(macW);
    // Mac deletes the whole family emoji (5 code points) with one edit.
    const fam = indexOf(start, '👨');
    mac.input(start.replace('👨‍👩‍👧', ''), { start: fam, end: fam });
    // Phone types after the flag and backspaces the word "end".
    const flagEnd = indexOf(start, ' end');
    type(phone, flagEnd, '!');
    const len = [...phone.getState().text].length;
    backspace(phone, len, 3);
    await mac.idle();
    await phone.idle();
    net.online(macW);
    await net.converge({ prefix: 'docs.' });
    const merged = 'Family:  and flag 🇯🇵! ';
    await net.waitFor(
      () => mac.getState().text === merged && phone.getState().text === merged,
      'merged text on both',
    );
    assert(!/[\ud800-\udbff](?![\udc00-\udfff])/.test(merged));
  } finally {
    await mac.close();
    await phone.close();
    await net.close();
  }
});

test('restart: the merged document and title survive a durable restart of both replicas', async () => {
  const net = await createReplicas({ names: ['mac', 'phone'], durable: true });
  const space = net.space!;
  const id = await createDocument(net.workspaces[0].data, space, 'Persist');
  await net.converge({ prefix: 'docs.' });
  let mac = open(net.workspaces[0], id);
  await mac.open();
  type(mac, 0, 'Saved 🌱 text');
  mac.setTitle('Persisted');
  await mac.close();
  await net.converge({ prefix: 'docs.' });
  const macW = await net.restart(0);
  const phoneW = await net.restart(1);
  try {
    mac = open(macW, id);
    const phone = open(phoneW, id);
    await mac.open();
    await phone.open();
    for (const s of [mac, phone]) {
      assert.equal(s.getState().text, 'Saved 🌱 text');
      assert.equal(s.getState().title, 'Persisted');
      assert.equal(s.getState().phase, 'ready');
    }
    await mac.close();
    await phone.close();
  } finally {
    await net.close();
  }
});

test('a long document splits into sections on the leader and stays identical on both devices', async () => {
  const net = await createReplicas({ names: ['mac', 'phone'] });
  const [macW, phoneW] = net.workspaces;
  const space = net.space!;
  const id = await createDocument(macW.data, space);
  await net.converge({ prefix: 'docs.' });
  // Small thresholds so the test exercises splitting quickly. Only the Mac may restructure.
  const mac = open(macW, id, { splitTextBytes: 200 }),
    phone = open(phoneW, id, { splitTextBytes: 200, canRestructure: () => false });
  try {
    await mac.open();
    await phone.open();
    const para = (n: number) => `Paragraph ${n} with an emoji 🐙 and some words to fill it.\n`;
    let text = '';
    for (let i = 0; i < 8; i++) {
      type(mac, [...text].length, para(i));
      text += para(i);
      await mac.idle();
    }
    await net.converge({ prefix: 'docs.' });
    await net.waitFor(() => phone.getState().text === text, 'phone to show every section');
    const structure = await readStructure(phoneW.data, space, id);
    assert(structure.sections.length > 1, 'expected sections, got ' + structure.sections.length);
    assert(structure.sections.every((s) => Buffer.byteLength(s.text) <= 200));
    // Phone edits the last paragraph and the Mac the first, offline.
    net.offline(phoneW);
    type(phone, indexOf(text, 'Paragraph 7') + 'Paragraph 7'.length, ' (phone)');
    type(mac, indexOf(text, 'Paragraph 0') + 'Paragraph 0'.length, ' (mac)');
    await mac.idle();
    await phone.idle();
    net.online(phoneW);
    await net.converge({ prefix: 'docs.' });
    const merged = text
      .replace('Paragraph 7', 'Paragraph 7 (phone)')
      .replace('Paragraph 0', 'Paragraph 0 (mac)');
    await net.waitFor(
      () => mac.getState().text === merged && phone.getState().text === merged,
      'merged sectioned text',
    );
  } finally {
    await mac.close();
    await phone.close();
    await net.close();
  }
});

test('stress: both devices type words at random places while connected; every word survives intact', async () => {
  const net = await createReplicas({ names: ['mac', 'phone'] });
  const [macW, phoneW] = net.workspaces;
  const space = net.space!;
  const id = await createDocument(macW.data, space);
  await net.converge({ prefix: 'docs.' });
  const mac = open(macW, id),
    phone = open(phoneW, id);
  let seed = 42;
  const rand = (n: number) => {
    seed = (seed * 48271) % 2147483647;
    return seed % n;
  };
  try {
    await mac.open();
    await phone.open();
    const words: string[] = [];
    for (let round = 0; round < 12; round++) {
      for (const [who, s] of [['m', mac], ['p', phone]] as const) {
        const word = ` ${who}${round}${round % 3 ? '🌊' : 'é'}`;
        words.push(word.trim());
        const t = [...s.getState().text];
        // Only at word boundaries, so a word never lands inside another one.
        const spots = [0, ...t.flatMap((c, i) => (c === ' ' ? [i] : [])), t.length];
        type(s, spots[rand(spots.length)], word);
      }
      if (round % 4 === 3) await Promise.all([mac.idle(), phone.idle()]);
    }
    await mac.idle();
    await phone.idle();
    await net.converge({ prefix: 'docs.' });
    await net.waitFor(() => mac.getState().text === phone.getState().text, 'editors to agree');
    const tokens = mac.getState().text.split(' ').filter(Boolean).sort();
    assert.deepEqual(tokens, [...words].sort());
  } finally {
    await mac.close();
    await phone.close();
    await net.close();
  }
});
