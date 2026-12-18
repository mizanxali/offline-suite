// Byte helpers that run unchanged in browsers, the Mac's WKWebView, Hermes on
// iPhone and Node: SHA-256 for verifying cached and received bytes, and
// content sniffing so a preview never trusts a replicated name or MIME type.

const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

/** Portable SHA-256 as lowercase hex. Used where `crypto.subtle` is missing (Hermes). */
export function sha256Sync(bytes: Uint8Array) {
  const h = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);
  const w = new Uint32Array(64);
  const total = bytes.length;
  // Message, 0x80, zero padding, then the bit length as 64-bit big-endian.
  const blocks = Math.ceil((total + 9) / 64);
  const tail = new Uint8Array(blocks * 64 - Math.floor(total / 64) * 64);
  const full = Math.floor(total / 64) * 64;
  tail.set(bytes.subarray(full));
  tail[total - full] = 0x80;
  const bits = total * 8;
  const view = new DataView(tail.buffer);
  view.setUint32(tail.length - 8, Math.floor(bits / 0x100000000));
  view.setUint32(tail.length - 4, bits >>> 0);
  const block = (src: Uint8Array, at: number) => {
    for (let i = 0; i < 16; i++) {
      const j = at + i * 4;
      w[i] = (src[j] << 24) | (src[j + 1] << 16) | (src[j + 2] << 8) | src[j + 3];
    }
    for (let i = 16; i < 64; i++) {
      const a = w[i - 15],
        b = w[i - 2];
      const s0 = ((a >>> 7) | (a << 25)) ^ ((a >>> 18) | (a << 14)) ^ (a >>> 3);
      const s1 = ((b >>> 17) | (b << 15)) ^ ((b >>> 19) | (b << 13)) ^ (b >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0;
    }
    let [a, b, c, d, e, f, g, hh] = h;
    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const t1 = (hh + S1 + ch + K[i] + w[i]) | 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) | 0;
      hh = g;
      g = f;
      f = e;
      e = (d + t1) | 0;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) | 0;
    }
    h[0] += a;
    h[1] += b;
    h[2] += c;
    h[3] += d;
    h[4] += e;
    h[5] += f;
    h[6] += g;
    h[7] += hh;
  };
  for (let at = 0; at < full; at += 64) block(bytes, at);
  for (let at = 0; at < tail.length; at += 64) block(tail, at);
  return Array.from(h, (v) => v.toString(16).padStart(8, '0')).join('');
}

/** SHA-256 hex, the SDK's attachment hash. Uses WebCrypto when the runtime has it. */
export async function sha256(bytes: Uint8Array) {
  const subtle = (globalThis as { crypto?: { subtle?: SubtleCrypto } }).crypto?.subtle;
  if (subtle) {
    const raw = await subtle.digest('SHA-256', Uint8Array.from(bytes));
    return Array.from(new Uint8Array(raw), (v) => v.toString(16).padStart(2, '0')).join('');
  }
  return sha256Sync(bytes);
}

/** Whether `bytes` are exactly the blob a reference names. */
export async function matches(bytes: Uint8Array, ref: { hash: string; size: number }) {
  return bytes.length === ref.size && (await sha256(bytes)) === ref.hash;
}

export type Kind = 'pdf' | 'image' | 'text' | 'other';
export type Sniffed = { kind: Kind; mime: string };

const starts = (b: Uint8Array, sig: number[], at = 0) => sig.every((v, i) => b[at + i] === v);

function utf8Text(b: Uint8Array) {
  const n = Math.min(b.length, 64 * 1024);
  for (let i = 0; i < n;) {
    const c = b[i];
    if (c === 0) return false;
    if (c < 0x80) {
      i++;
      continue;
    }
    const len =
      c >= 0xc2 && c <= 0xdf ? 2 : c >= 0xe0 && c <= 0xef ? 3 : c >= 0xf0 && c <= 0xf4 ? 4 : 0;
    if (!len) return false;
    // A sequence cut off by the sample limit still counts as text.
    for (let j = 1; j < len; j++) if (i + j < n && (b[i + j] & 0xc0) !== 0x80) return false;
    i += len;
  }
  return true;
}

/**
 * The preview type of some bytes, from their content only. A replicated name
 * or MIME type is chosen by whoever wrote it, so an `.pdf` holding HTML is
 * still shown as text, never rendered as a page.
 */
export function sniff(bytes: Uint8Array): Sniffed {
  const b = bytes;
  if (starts(b, [0x25, 0x50, 0x44, 0x46, 0x2d])) return { kind: 'pdf', mime: 'application/pdf' };
  if (starts(b, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
    return { kind: 'image', mime: 'image/png' };
  if (starts(b, [0xff, 0xd8, 0xff])) return { kind: 'image', mime: 'image/jpeg' };
  if (starts(b, [0x47, 0x49, 0x46, 0x38])) return { kind: 'image', mime: 'image/gif' };
  if (starts(b, [0x52, 0x49, 0x46, 0x46]) && starts(b, [0x57, 0x45, 0x42, 0x50], 8))
    return { kind: 'image', mime: 'image/webp' };
  if (b.length && utf8Text(b)) return { kind: 'text', mime: 'text/plain;charset=utf-8' };
  return { kind: 'other', mime: 'application/octet-stream' };
}

/** UTF-8 decode that works on Hermes, which may lack TextDecoder. */
export function decodeText(bytes: Uint8Array, limit = 200_000) {
  const b = bytes.subarray(0, limit);
  if (typeof TextDecoder !== 'undefined') return new TextDecoder().decode(b);
  let out = '';
  for (let i = 0; i < b.length;) {
    const c = b[i++];
    let cp = c;
    if (c >= 0xf0)
      cp = ((c & 7) << 18) | ((b[i++] & 63) << 12) | ((b[i++] & 63) << 6) | (b[i++] & 63);
    else if (c >= 0xe0) cp = ((c & 15) << 12) | ((b[i++] & 63) << 6) | (b[i++] & 63);
    else if (c >= 0xc0) cp = ((c & 31) << 6) | (b[i++] & 63);
    out += String.fromCodePoint(Number.isFinite(cp) ? cp : 0xfffd);
  }
  return out;
}

export function encodeText(text: string) {
  if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(text);
  const out: number[] = [];
  for (const ch of text) {
    const cp = ch.codePointAt(0)!;
    if (cp < 0x80) out.push(cp);
    else if (cp < 0x800) out.push(0xc0 | (cp >> 6), 0x80 | (cp & 63));
    else if (cp < 0x10000) out.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 63), 0x80 | (cp & 63));
    else
      out.push(
        0xf0 | (cp >> 18),
        0x80 | ((cp >> 12) & 63),
        0x80 | ((cp >> 6) & 63),
        0x80 | (cp & 63),
      );
  }
  return Uint8Array.from(out);
}

const units = ['bytes', 'KB', 'MB'];
/** Human file size. Uses 1024-based units, matching the 8 MiB limit message. */
export function formatSize(n: number) {
  if (n < 1024) return n === 1 ? '1 byte' : `${n} bytes`;
  let v = n,
    u = 0;
  while (v >= 1024 && u < units.length - 1) {
    v /= 1024;
    u++;
  }
  return `${v < 10 ? v.toFixed(1) : Math.round(v)} ${units[u]}`;
}

const byExt: Record<string, string> = {
  pdf: 'application/pdf',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  heic: 'image/heic',
  txt: 'text/plain',
  md: 'text/markdown',
  csv: 'text/csv',
  json: 'application/json',
  zip: 'application/zip',
  mp4: 'video/mp4',
  mov: 'video/quicktime',
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};
/** A display MIME type from a file name, for icons only. Previews use `sniff`. */
export function guessMime(name: string) {
  const ext = name.toLowerCase().split('.').pop() ?? '';
  return byExt[ext] ?? 'application/octet-stream';
}
