// Pure logic: no workspace, no SDK.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  applyEdit,
  diff,
  fromUtf16,
  length,
  localEdit,
  mapIndex,
  mapRange,
  rebase,
  snapToGrapheme,
  toUtf16,
  utf8Bytes,
} from '../shared/text';
import { planSplit, resolve } from '../shared/sections';
import { parseDocJson, sectionName, docName } from '../shared/schema';
import { revisionOf } from '../shared/session';

const FAMILY = '👨‍👩‍👧'; // 5 code points, 8 UTF-16 units
const FLAG = '🇯🇵'; // 2 code points (regional indicators), 4 UTF-16 units

test('positions are code points, as the SDK text collection counts them', () => {
  assert.equal(length('a🌊b'), 3);
  assert.equal('a🌊b'.length, 4);
  assert.equal(length(FAMILY), 5);
  assert.equal(FAMILY.length, 8);
  assert.equal(utf8Bytes('aé🌊'), 1 + 2 + 4);
});

test('UTF-16 offsets convert to code points and back, never splitting a surrogate pair', () => {
  const t = 'x🌊y' + FAMILY + 'z';
  for (let cp = 0; cp <= length(t); cp++) assert.equal(fromUtf16(t, toUtf16(t, cp)), cp);
  assert.equal(toUtf16(t, 2), 3); // after the wave
  assert.equal(fromUtf16(t, 2), 1); // inside the wave's surrogate pair rounds down
  assert.equal(toUtf16(t, 99), t.length);
});

test('a text field change becomes one minimal edit in code points', () => {
  assert.deepEqual(localEdit('a🌱b', 'a🌼b'), { start: 1, remove: 1, insert: '🌼' });
  assert.deepEqual(localEdit('hello', 'hello!'), { start: 5, remove: 0, insert: '!' });
  assert.deepEqual(localEdit('hello world', 'hello'), { start: 5, remove: 6, insert: '' });
  // Emoji sharing a high surrogate are still told apart as whole code points.
  assert.deepEqual(localEdit('🌊🌱', '🌊🌼🌱'), { start: 1, remove: 0, insert: '🌼' });
  // Deleting a ZWJ family is one deletion of five code points.
  assert.deepEqual(localEdit('a' + FAMILY + 'b', 'ab'), { start: 1, remove: 5, insert: '' });
  // Inserting after a flag does not touch the regional indicators.
  assert.deepEqual(localEdit(FLAG, FLAG + '!'), { start: 2, remove: 0, insert: '!' });
  assert.deepEqual(localEdit('same', 'same'), { start: 4, remove: 0, insert: '' });
});

test('the caret places an edit inside a run of equal characters where it was typed', () => {
  // Typing "a" at the start of "aa": without a caret it looks like an append.
  assert.deepEqual(localEdit('aa', 'aaa'), { start: 2, remove: 0, insert: 'a' });
  assert.deepEqual(localEdit('aa', 'aaa', 1), { start: 0, remove: 0, insert: 'a' });
  // Backspace in the middle of "lll".
  assert.deepEqual(localEdit('lll', 'll', 1), { start: 1, remove: 1, insert: '' });
  // Emoji runs too.
  assert.deepEqual(localEdit('🌊🌊', '🌊🌊🌊', 1), { start: 0, remove: 0, insert: '🌊' });
  // Pasting "abab" next to "ab".
  assert.deepEqual(localEdit('ab', 'abab', 2), { start: 0, remove: 0, insert: 'ab' });
});

test('diff finds every hunk and applying them reproduces the target (fuzz)', () => {
  const alphabet = ['a', 'b', '\n', ' ', '🌊', FAMILY, FLAG, 'é', 'e\u0301'];
  let seed = 1;
  const rand = (n: number) => {
    seed = (seed * 48271) % 2147483647;
    return seed % n;
  };
  const word = () => Array.from({ length: rand(14) }, () => alphabet[rand(alphabet.length)]).join('');
  for (let i = 0; i < 3000; i++) {
    const a = word(),
      b = word();
    const hunks = diff(a, b);
    let out = a,
      delta = 0;
    let last = -1;
    for (const h of hunks) {
      assert(h.start > last, 'hunks are ordered and separate');
      last = h.start + h.remove;
      out = applyEdit(out, { ...h, start: h.start + delta });
      delta += length(h.insert) - h.remove;
    }
    assert.equal(out, b);
  }
  assert.deepEqual(diff('hello world', 'hallo world!'), [
    { start: 1, remove: 1, insert: 'a' },
    { start: 11, remove: 0, insert: '!' },
  ]);
});

test('a caret maps through remote changes on both sides of it', () => {
  const before = 'one two three';
  const after = 'zero one 🌊two three!';
  const hunks = diff(before, after);
  // Caret after "two" (code point 7) moves past "zero " and the wave.
  assert.equal(mapIndex(7, hunks), 7 + 5 + 1);
  const r = mapRange({ start: 4, end: 7 }, hunks, after);
  assert.equal([...after].slice(r.start, r.end).join(''), '🌊two');
  // A caret inside deleted text moves to the deletion point.
  assert.equal(mapIndex(5, diff('abcdef', 'af')), 1);
  // A remote insertion exactly at the caret goes after it; the caret stays put.
  assert.equal(mapIndex(3, diff('abc', 'abcXYZ')), 3);
});

test('a mapped caret snaps out of a grapheme cluster', () => {
  const t = 'a' + FAMILY + 'b';
  assert.equal(snapToGrapheme(t, 3), 1); // between the man and the woman
  assert.equal(snapToGrapheme(t, 6), 6); // after the family
  assert.equal(snapToGrapheme('e\u0301x', 1), 0); // between e and its combining accent
  assert.equal(snapToGrapheme(FLAG, 1), 0); // between two regional indicators
});

test('a local edit rebases over text the store merged in first', () => {
  // The view typed "!" after "world"; the store already holds a remote "big ".
  assert.deepEqual(rebase({ start: 11, remove: 0, insert: '!' }, 'hello world', 'hello big world'), {
    start: 15,
    remove: 0,
    insert: '!',
  });
  // A deletion whose text was partly removed remotely shrinks to what is left.
  assert.deepEqual(rebase({ start: 1, remove: 4, insert: '' }, 'abcdef', 'abef'), {
    start: 1,
    remove: 2,
    insert: '',
  });
});

test('a document edit resolves to per-section operations', () => {
  const parts = [
    { id: 's1', text: 'First 🌊\n' },
    { id: 's2', text: 'Second\n' },
    { id: 's3', text: 'Third' },
  ];
  // Typing at the start of the second paragraph goes into the second section.
  assert.deepEqual(resolve({ start: 8, remove: 0, insert: 'X' }, parts), [
    { id: 's2', edit: { start: 0, remove: 0, insert: 'X' } },
  ]);
  // Typing before the newline stays in the first.
  assert.deepEqual(resolve({ start: 7, remove: 0, insert: '!' }, parts), [
    { id: 's1', edit: { start: 7, remove: 0, insert: '!' } },
  ]);
  // A selection across sections deletes from each, inserting once.
  assert.deepEqual(resolve({ start: 6, remove: 5, insert: '—' }, parts), [
    { id: 's1', edit: { start: 6, remove: 2, insert: '—' } },
    { id: 's2', edit: { start: 0, remove: 3, insert: '' } },
  ]);
  // Appending at the very end.
  assert.deepEqual(resolve({ start: 20, remove: 0, insert: '.' }, parts), [
    { id: 's3', edit: { start: 5, remove: 0, insert: '.' } },
  ]);
  assert.equal(resolve({ start: 0, remove: 0, insert: 'x' }, []), null);
  assert.throws(() => resolve({ start: 30, remove: 0, insert: 'x' }, parts));
});

test('sections split at a paragraph break, then a space, then a grapheme boundary', () => {
  assert.equal(planSplit('aaaa\nbbbb\ncccc\n'), 5);
  assert.equal(planSplit('one two three'), 4);
  const t = FAMILY + FAMILY + FAMILY;
  const at = planSplit(t)!;
  assert(at > 0 && at < 15 && at % 5 === 0, 'split between families, got ' + at);
  assert.equal(planSplit('x'), null);
});

test('schema names are SDK-safe and the order map sorts by position, then ID', () => {
  assert.equal(docName('abcd1234'), 'docs.doc.abcd1234');
  assert.equal(sectionName('abcd1234', 'ef56'), 'docs.section.abcd1234.ef56');
  assert.throws(() => docName('../x'));
  const parsed = parseDocJson('abcd', {
    meta: { title: 'T', created: 5, trashed: false, v: 1 },
    order: { zzzz: 'V', aaaa: 'V', mmmm: 'G', bad: 7 },
  });
  assert.deepEqual(
    parsed.order.map((s) => s.id),
    ['mmmm', 'aaaa', 'zzzz'],
  );
  assert.equal(parsed.meta.title, 'T');
});

test('the AI revision is deterministic and changes with the text', () => {
  assert.equal(revisionOf('a🌊'), revisionOf('a🌊'));
  assert.notEqual(revisionOf('a🌊'), revisionOf('a🌊 '));
});

test('only one device restructures sections at a time', async () => {
  const { mayRestructure } = await import('../shared/session');
  assert(mayRestructure({ address: 'b', devices: ['b'], nearby: [] }));
  assert(!mayRestructure({ address: 'a', devices: ['a', 'b'], nearby: [] }), 'apart: nobody splits');
  assert(mayRestructure({ address: 'a', devices: ['a', 'b'], nearby: ['b'] }));
  assert(!mayRestructure({ address: 'b', devices: ['a', 'b'], nearby: ['a'] }));
  assert(!mayRestructure({ address: 'a', devices: ['a', 'b'], nearby: ['z'] }), 'unlinked peers do not count');
});
