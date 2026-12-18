// A tiny PNG encoder (uncompressed deflate) for the sample wiki's banner, so
// the sample site has a real image to publish and transfer without bundling
// an asset or needing an image library. Pure TypeScript for web and Hermes.

let table: Uint32Array | null = null;
function crc32(bytes: Uint8Array, start: number, end: number) {
  if (!table) {
    table = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      table[n] = c >>> 0;
    }
  }
  let c = 0xffffffff;
  for (let i = start; i < end; i++) c = table[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** Encodes 8-bit RGB pixels (`width * height * 3` bytes) as a PNG file. */
export function encodePng(width: number, height: number, rgb: Uint8Array) {
  if (rgb.length !== width * height * 3) throw Error('Pixel buffer size mismatch');
  const row = width * 3 + 1;
  const raw = new Uint8Array(row * height);
  for (let y = 0; y < height; y++)
    raw.set(rgb.subarray(y * width * 3, (y + 1) * width * 3), y * row + 1);
  // zlib stream of stored (uncompressed) deflate blocks.
  const blocks = Math.max(1, Math.ceil(raw.length / 65535));
  const z = new Uint8Array(2 + blocks * 5 + raw.length + 4);
  z[0] = 0x78;
  z[1] = 0x01;
  let o = 2;
  for (let b = 0; b < blocks; b++) {
    const chunk = raw.subarray(b * 65535, Math.min(raw.length, (b + 1) * 65535));
    z[o++] = b === blocks - 1 ? 1 : 0;
    z[o++] = chunk.length & 0xff;
    z[o++] = chunk.length >>> 8;
    z[o++] = ~chunk.length & 0xff;
    z[o++] = (~chunk.length >>> 8) & 0xff;
    z.set(chunk, o);
    o += chunk.length;
  }
  let a = 1,
    s = 0;
  for (let i = 0; i < raw.length; i++) {
    a = (a + raw[i]) % 65521;
    s = (s + a) % 65521;
  }
  const adler = ((s << 16) | a) >>> 0;
  z.set([adler >>> 24, (adler >>> 16) & 0xff, (adler >>> 8) & 0xff, adler & 0xff], o);

  const chunks: [string, Uint8Array][] = [
    ['IHDR', Uint8Array.from([...u32(width), ...u32(height), 8, 2, 0, 0, 0])],
    ['IDAT', z],
    ['IEND', new Uint8Array()],
  ];
  const size = 8 + chunks.reduce((n, [, d]) => n + 12 + d.length, 0);
  const out = new Uint8Array(size);
  out.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  let p = 8;
  for (const [type, data] of chunks) {
    out.set(u32(data.length), p);
    for (let i = 0; i < 4; i++) out[p + 4 + i] = type.charCodeAt(i);
    out.set(data, p + 8);
    out.set(u32(crc32(out, p + 4, p + 8 + data.length)), p + 8 + data.length);
    p += 12 + data.length;
  }
  return out;
}
const u32 = (n: number) => [n >>> 24, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];

/** A 240 x 120 landscape banner: sky, sun and two ridges. About 87 KB. */
export function sampleBanner() {
  const w = 240,
    h = 120;
  const rgb = new Uint8Array(w * h * 3);
  const mix = (a: number, b: number, t: number) => Math.round(a + (b - a) * t);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const t = y / h;
      let c = [mix(80, 236, t), mix(107, 214, t), mix(193, 190, t)];
      const sun = Math.hypot(x - 178, y - 40);
      if (sun < 16) c = [255, 226, 150];
      else if (sun < 20)
        c = [
          mix(255, c[0], (sun - 16) / 4),
          mix(226, c[1], (sun - 16) / 4),
          mix(150, c[2], (sun - 16) / 4),
        ];
      const far = 78 + 14 * Math.sin(x / 23) + 6 * Math.sin(x / 7);
      const near = 96 + 10 * Math.sin(x / 31 + 2) + 4 * Math.sin(x / 11);
      if (y > near) c = [52, 84, 72];
      else if (y > far) c = [92, 125, 150];
      rgb.set(c, (y * w + x) * 3);
    }
  return encodePng(w, h, rgb);
}
