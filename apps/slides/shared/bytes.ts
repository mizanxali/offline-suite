// Byte helpers that run unchanged in browsers, the Mac's WKWebView, Hermes on
// iPhone and Node: SHA-256 to verify asset bytes against their reference, and
// a tiny PNG encoder for the labelled example images. The portable hashing,
// sniffing and size helpers live in `@suite/workspace/bytes`.
import { crc32 } from '@suite/workspace/bytes';
export {
  crc32,
  formatSize,
  matches,
  sha256,
  sha256Sync,
  sniffImage,
} from '@suite/workspace/bytes';

// ---- PNG -------------------------------------------------------------------

function adler32(bytes: Uint8Array) {
  let a = 1,
    b = 0;
  for (let i = 0; i < bytes.length; i++) {
    a = (a + bytes[i]) % 65521;
    b = (b + a) % 65521;
  }
  return ((b << 16) | a) >>> 0;
}

/**
 * An RGB PNG with uncompressed (stored) deflate blocks. Small images only: it
 * needs no zlib, so the same bytes come out on every platform.
 */
export function encodePng(width: number, height: number, pixel: (x: number, y: number) => [number, number, number]) {
  const row = 1 + width * 3;
  const raw = new Uint8Array(row * height);
  for (let y = 0; y < height; y++) {
    raw[y * row] = 0; // filter: none
    for (let x = 0; x < width; x++) {
      const [r, g, b] = pixel(x, y);
      const o = y * row + 1 + x * 3;
      raw[o] = r;
      raw[o + 1] = g;
      raw[o + 2] = b;
    }
  }
  const blocks = Math.max(1, Math.ceil(raw.length / 65535));
  const z = new Uint8Array(2 + raw.length + blocks * 5 + 4);
  z[0] = 0x78;
  z[1] = 0x01;
  let o = 2;
  for (let i = 0; i < blocks; i++) {
    const chunk = raw.subarray(i * 65535, Math.min(raw.length, (i + 1) * 65535));
    z[o++] = i === blocks - 1 ? 1 : 0;
    z[o++] = chunk.length & 0xff;
    z[o++] = chunk.length >>> 8;
    z[o++] = ~chunk.length & 0xff;
    z[o++] = (~chunk.length >>> 8) & 0xff;
    z.set(chunk, o);
    o += chunk.length;
  }
  const ad = adler32(raw);
  z[o++] = ad >>> 24;
  z[o++] = (ad >>> 16) & 0xff;
  z[o++] = (ad >>> 8) & 0xff;
  z[o++] = ad & 0xff;

  const chunks: Uint8Array[] = [Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])];
  const chunk = (type: string, data: Uint8Array) => {
    const out = new Uint8Array(12 + data.length);
    const v = new DataView(out.buffer);
    v.setUint32(0, data.length);
    for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
    out.set(data, 8);
    v.setUint32(8 + data.length, crc32(out, 4, 8 + data.length));
    chunks.push(out);
  };
  const ihdr = new Uint8Array(13);
  const hv = new DataView(ihdr.buffer);
  hv.setUint32(0, width);
  hv.setUint32(4, height);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // truecolor
  chunk('IHDR', ihdr);
  chunk('IDAT', z);
  chunk('IEND', new Uint8Array());
  const total = chunks.reduce((n, c) => n + c.length, 0);
  const png = new Uint8Array(total);
  let p = 0;
  for (const c of chunks) {
    png.set(c, p);
    p += c.length;
  }
  return png;
}
