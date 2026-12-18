// The shared byte helpers against published SHA-256 vectors (FIPS 180-2 and
// NIST CAVS), Node's own SHA-256 at every padding boundary, and both text paths.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import {
  crc32,
  decodeText,
  encodeText,
  formatSize,
  fromBase64,
  fromHex,
  isHash,
  matches,
  sha256,
  sha256Sync,
  sha256Text,
  sniffImage,
  toBase64,
  toHex,
} from '@suite/workspace/bytes';
import { sha256 as sitesSha256, sha256Bytes, utf8 } from '../apps/sites/shared/sha256';
import * as drive from '../apps/drive/shared/bytes';
import * as mail from '../apps/mail/shared/bytes';
import * as slides from '../apps/slides/shared/bytes';

const vectors: [string, string][] = [
  ['', 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'],
  ['abc', 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'],
  [
    'abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq',
    '248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1',
  ],
  [
    'abcdefghbcdefghicdefghijdefghijkefghijklfghijklmghijklmnhijklmnoijklmnopjklmnopqklmnopqrlmnopqrsmnopqrstnopqrstu',
    'cf5b16a778af8380036ce59e7b0492370b249b11e8f07a51afac45037afee9d1',
  ],
  [
    'The quick brown fox jumps over the lazy dog',
    'd7a8fbb307d7809469ca9abcb0082e4f8d5651e46d3cdb762d02d0bf37c9e592',
  ],
];

test('SHA-256 matches the published vectors on the portable and WebCrypto paths', async () => {
  for (const [input, digest] of vectors) {
    const bytes = encodeText(input);
    assert.equal(sha256Sync(bytes), digest, JSON.stringify(input));
    assert.equal(await sha256(bytes), digest);
    assert.equal(sha256Text(input), digest);
  }
  // NIST: one million repetitions of "a", and a one-byte message.
  assert.equal(
    sha256Sync(new Uint8Array(1_000_000).fill(0x61)),
    'cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0',
  );
  assert.equal(sha256Sync(Uint8Array.of(0xbd)), '68325720aabd7c82f30f554b313d0570c95accbb7dc4b5aae11204c08ffe732b');
});

test('the portable SHA-256 agrees with Node at every padding boundary', async () => {
  for (const n of [1, 55, 56, 57, 63, 64, 65, 119, 120, 127, 128, 129, 1000, 65_537]) {
    const bytes = randomBytes(n);
    const node = createHash('sha256').update(bytes).digest('hex');
    assert.equal(sha256Sync(bytes), node, `length ${n}`);
    // A view into a larger buffer hashes only its own bytes.
    const padded = new Uint8Array(n + 10);
    padded.set(bytes, 5);
    assert.equal(sha256Sync(padded.subarray(5, 5 + n)), node);
    assert.equal(await sha256(padded.subarray(5, 5 + n)), node);
  }
});

test('matches checks length and hash; hex and base64 round-trip', async () => {
  const bytes = encodeText('hello');
  const hash = sha256Sync(bytes);
  assert.ok(isHash(hash));
  assert.ok(!isHash(hash.toUpperCase()) && !isHash(hash.slice(1)) && !isHash(42));
  assert.equal(await matches(bytes, { hash, size: 5 }), true);
  assert.equal(await matches(bytes, { hash, size: 6 }), false);
  assert.equal(await matches(encodeText('hellp'), { hash, size: 5 }), false);
  assert.equal(toHex(Uint8Array.of(0, 15, 255)), '000fff');
  assert.deepEqual(fromHex('000FfF'), Uint8Array.of(0, 15, 255));
  assert.throws(() => fromHex('abc'));
  assert.throws(() => fromHex('zz'));
  const random = randomBytes(300);
  assert.equal(toBase64(random), Buffer.from(random).toString('base64'));
  assert.deepEqual(fromBase64(toBase64(random)), Uint8Array.from(random));
});

test('text helpers give the same bytes without TextEncoder and TextDecoder, as on Hermes', () => {
  const samples = ['', 'plain', 'Grüße 🌊 日本', 'lone \ud800 surrogate', 'end \udc00', '\ud83c'];
  const withApi = samples.map((s) => encodeText(s));
  const decoded = samples.map((s) => decodeText(encodeText(s)));
  const g = globalThis as { TextEncoder?: unknown; TextDecoder?: unknown };
  const saved = { enc: g.TextEncoder, dec: g.TextDecoder };
  try {
    delete g.TextEncoder;
    delete g.TextDecoder;
    samples.forEach((s, i) => {
      assert.deepEqual(encodeText(s), withApi[i], JSON.stringify(s));
      assert.equal(decodeText(encodeText(s)), decoded[i]);
    });
  } finally {
    g.TextEncoder = saved.enc;
    g.TextDecoder = saved.dec;
  }
  assert.equal(decodeText(encodeText('abcdef'), 3), 'abc');
});

test('sniffing, CRC-32 and sizes', () => {
  assert.equal(sniffImage(Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)), 'image/png');
  assert.equal(sniffImage(Uint8Array.of(0xff, 0xd8, 0xff, 0xe0)), 'image/jpeg');
  assert.equal(sniffImage(encodeText('GIF89a')), 'image/gif');
  assert.equal(sniffImage(encodeText('RIFF\0\0\0\0WEBPVP8 ')), 'image/webp');
  assert.equal(sniffImage(encodeText('<svg>')), null);
  // The standard check value of CRC-32/ISO-HDLC.
  assert.equal(crc32(encodeText('123456789')), 0xcbf43926);
  assert.equal(crc32(encodeText('xx123456789'), 2), 0xcbf43926);
  assert.equal(formatSize(1), '1 byte');
  assert.equal(formatSize(1023), '1023 bytes');
  assert.equal(formatSize(1536), '1.5 KB');
  assert.equal(formatSize(160 * 1024), '160 KB');
  assert.equal(formatSize(8 * 1024 * 1024), '8.0 MB');
});

test('the apps re-export the shared helpers instead of carrying copies', () => {
  for (const mod of [drive, mail, slides]) {
    assert.equal(mod.sha256Sync, sha256Sync);
    assert.equal(mod.sha256, sha256);
    assert.equal(mod.matches, matches);
    assert.equal(mod.formatSize, formatSize);
  }
  assert.equal(drive.encodeText, encodeText);
  assert.equal(drive.decodeText, decodeText);
  assert.equal(mail.toBase64, toBase64);
  assert.equal(slides.sniffImage, sniffImage);
  assert.equal(slides.crc32, crc32);
  assert.equal(sitesSha256('abc'), vectors[1][1]);
  assert.equal(sha256Bytes, sha256Sync);
  assert.equal(utf8, encodeText);
});
