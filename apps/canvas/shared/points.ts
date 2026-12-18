// Point sampling, simplification, quantization and a compact text encoding.
//
// Strokes live in board coordinates ("world units"), independent of screen
// size and zoom. At zoom 1 one world unit is one CSS pixel or one iOS point.
// Stored points are integers in steps of `q` world units, where `q` is a
// power of two picked from the zoom at drawing time: a stroke drawn zoomed out
// is stored coarser, one drawn zoomed in keeps its detail.

export type Point = { x: number; y: number };

/** Stored step exponents: q = 2 ** exp, from 1/8 to 8 world units. */
export const Q_MIN = -3;
export const Q_MAX = 3;
export const qStep = (exp: number) => 2 ** exp;

/** The step exponent for a stroke drawn at `zoom`: about one screen pixel per step. */
export function qForZoom(zoom: number) {
  if (!Number.isFinite(zoom) || zoom <= 0) return 0;
  return Math.max(Q_MIN, Math.min(Q_MAX, Math.floor(Math.log2(1 / zoom) + 1e-9)));
}

const dist2 = (a: Point, b: Point) => (a.x - b.x) ** 2 + (a.y - b.y) ** 2;

/**
 * Input sampling: keep a new pointer position only when it moved at least
 * `minDist` world units from the last kept one. Callers pass about 1.5 screen
 * pixels converted to world units.
 */
export function shouldSample(last: Point | undefined, next: Point, minDist: number) {
  if (!Number.isFinite(next.x) || !Number.isFinite(next.y)) return false;
  return !last || dist2(last, next) >= minDist * minDist;
}

function segDist2(p: Point, a: Point, b: Point) {
  const dx = b.x - a.x,
    dy = b.y - a.y;
  const len = dx * dx + dy * dy;
  if (!len) return dist2(p, a);
  const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / len));
  return dist2(p, { x: a.x + t * dx, y: a.y + t * dy });
}

/**
 * Ramer-Douglas-Peucker simplification with tolerance `epsilon` world units.
 * Iterative, so a very long stroke cannot overflow the stack.
 */
export function simplify(points: Point[], epsilon: number): Point[] {
  if (points.length <= 2 || epsilon <= 0) return points.slice();
  const keep = new Uint8Array(points.length);
  keep[0] = keep[points.length - 1] = 1;
  const stack: [number, number][] = [[0, points.length - 1]];
  const eps2 = epsilon * epsilon;
  while (stack.length) {
    const [first, last] = stack.pop()!;
    let index = -1,
      max = eps2;
    for (let i = first + 1; i < last; i++) {
      const d = segDist2(points[i], points[first], points[last]);
      if (d > max) {
        max = d;
        index = i;
      }
    }
    if (index >= 0) {
      keep[index] = 1;
      stack.push([first, index], [index, last]);
    }
  }
  return points.filter((_, i) => keep[i]);
}

/** Rounds to integer steps of 2**exp and drops consecutive duplicates. */
export function quantize(points: Point[], exp: number): [number, number][] {
  const q = qStep(exp);
  const out: [number, number][] = [];
  for (const p of points) {
    const x = Math.round(p.x / q),
      y = Math.round(p.y / q);
    const prev = out[out.length - 1];
    if (!prev || prev[0] !== x || prev[1] !== y) out.push([x, y]);
  }
  return out;
}
export const dequantize = (ints: [number, number][], exp: number): Point[] => {
  const q = qStep(exp);
  return ints.map(([x, y]) => ({ x: x * q, y: y * q }));
};

// ---- Encoding ---------------------------------------------------------------
//
// The first point is absolute, every later one a delta from the previous.
// Each number is zigzag-mapped to a nonnegative integer and written as base-32
// digits, least significant first: the first 32 characters of the alphabet end
// a number, the last 32 continue it. A step under 16 units costs one
// character. Only URL-safe characters, so the text is valid in a map value,
// JSON and a message.

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const VALUE = new Map([...ALPHABET].map((c, i) => [c, i]));
/** Coordinates beyond this (in steps) are refused, which keeps arithmetic exact. */
export const MAX_COORD = 2 ** 30;

function putInt(out: string[], n: number) {
  let z = n >= 0 ? n * 2 : -n * 2 - 1;
  while (z >= 32) {
    out.push(ALPHABET[32 + (z % 32)]);
    z = Math.floor(z / 32);
  }
  out.push(ALPHABET[z]);
}

export function encodePoints(ints: [number, number][]) {
  const out: string[] = [];
  let px = 0,
    py = 0;
  for (const [x, y] of ints) {
    if (!Number.isInteger(x) || !Number.isInteger(y) || Math.abs(x) > MAX_COORD || Math.abs(y) > MAX_COORD)
      throw new RangeError('Point out of range');
    putInt(out, x - px);
    putInt(out, y - py);
    px = x;
    py = y;
  }
  return out.join('');
}

/** Decodes `encodePoints` output, or null when the text is malformed. */
export function decodePoints(text: string, maxPoints = 50_000): [number, number][] | null {
  if (typeof text !== 'string') return null;
  const nums: number[] = [];
  let z = 0,
    scale = 1;
  for (const c of text) {
    const v = VALUE.get(c);
    if (v === undefined) return null;
    if (v >= 32) {
      z += (v - 32) * scale;
      scale *= 32;
      if (scale > 2 ** 36) return null;
    } else {
      z += v * scale;
      nums.push(z % 2 ? -(z + 1) / 2 : z / 2);
      if (nums.length > maxPoints * 2) return null;
      z = 0;
      scale = 1;
    }
  }
  if (scale !== 1 || nums.length % 2) return null;
  const out: [number, number][] = [];
  let x = 0,
    y = 0;
  for (let i = 0; i < nums.length; i += 2) {
    x += nums[i];
    y += nums[i + 1];
    if (Math.abs(x) > MAX_COORD || Math.abs(y) > MAX_COORD) return null;
    out.push([x, y]);
  }
  return out;
}

/**
 * Turns raw world points into the stored form: simplified to about half a
 * step, quantized, encoded. When the result is longer than `maxChars` the
 * tolerance doubles, then the step coarsens, until it fits. A stroke can
 * never outgrow its batch this way.
 */
export function packPoints(points: Point[], exp: number, maxChars: number) {
  let e = Math.max(Q_MIN, Math.min(Q_MAX, Math.round(exp)));
  let epsilon = qStep(e) * 0.5;
  for (let round = 0; ; round++) {
    const ints = quantize(simplify(points, epsilon), e);
    const text = encodePoints(ints);
    if (text.length <= maxChars || round > 40) return { q: e, pts: text, count: ints.length };
    epsilon *= 2;
    if (epsilon > qStep(e) * 8 && e < Q_MAX) e++;
  }
}
