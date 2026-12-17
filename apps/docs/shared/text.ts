// Text positions in Offline Docs.
//
// The SDK's text collection is Loro text addressed by Unicode scalar values:
// `textInsert(position)` and `textDelete(position, count)` count code points
// (Rust `len_unicode`), not UTF-16 units and not bytes. Text areas on the web
// and in React Native report UTF-16 offsets. Every position held by the
// shared layer is therefore a code point index, and the platform views convert
// at the edge with `toUtf16` and `fromUtf16`.

/** One contiguous change in code points: remove `remove` at `start`, then insert `insert` there. */
export type Edit = { start: number; remove: number; insert: string };
/** A selection in code point indices. `start <= end`. */
export type Range = { start: number; end: number };

export const codePoints = (text: string) => Array.from(text);
export const length = (text: string) => {
  let n = 0;
  for (const _ of text) n++;
  return n;
};

/** UTF-8 byte length without relying on TextEncoder (absent on some RN runtimes). */
export function utf8Bytes(text: string) {
  let bytes = 0;
  for (const ch of text) {
    const c = ch.codePointAt(0)!;
    bytes += c < 0x80 ? 1 : c < 0x800 ? 2 : c < 0x10000 ? 3 : 4;
  }
  return bytes;
}

/** Code point index to UTF-16 offset. Clamps to the end of the text. */
export function toUtf16(text: string, index: number) {
  let units = 0,
    n = 0;
  for (const ch of text) {
    if (n >= index) break;
    units += ch.length;
    n++;
  }
  return units;
}

/** UTF-16 offset to code point index. An offset inside a surrogate pair rounds down. */
export function fromUtf16(text: string, offset: number) {
  let units = 0,
    n = 0;
  for (const ch of text) {
    if (units + ch.length > offset) break;
    units += ch.length;
    n++;
  }
  return n;
}

type Segmenter = { segment(text: string): Iterable<{ index: number }> };
let segmenter: Segmenter | null | undefined;
function graphemes(): Segmenter | null {
  if (segmenter === undefined) {
    const Ctor = (Intl as unknown as { Segmenter?: new (l?: string, o?: object) => Segmenter })
      .Segmenter;
    segmenter = Ctor ? new Ctor(undefined, { granularity: 'grapheme' }) : null;
  }
  return segmenter;
}

/**
 * Move a code point index that falls inside a grapheme cluster (a ZWJ family,
 * a flag, a base with combining marks) to the cluster's start. Merged remote
 * edits can leave a mapped caret between the parts of one visible character.
 * Without Intl.Segmenter (Hermes) the index is returned unchanged; it is
 * still a valid code point position.
 */
export function snapToGrapheme(text: string, index: number) {
  const seg = graphemes();
  if (!seg || index <= 0) return index;
  const units = toUtf16(text, index);
  if (units >= text.length) return index;
  // Clusters are short; look at a bounded window around the caret.
  const from = Math.max(0, units - 64);
  let lo = from;
  for (const { index: at } of seg.segment(text.slice(from, units + 64))) {
    const abs = from + at;
    if (abs > units) break;
    lo = abs;
  }
  // `from` may itself sit mid-cluster; only trust boundaries found after it.
  if (lo === from && from > 0) return index;
  return fromUtf16(text, lo);
}

/**
 * The single edit a text field made, as minimal code point operations.
 *
 * A text field reports its whole new value. Common prefix and suffix are
 * stripped in code points, so a surrogate pair or a ZWJ sequence is never
 * split into halves. `caret` (code point index after the change, if known)
 * places an insertion or deletion inside a run of equal characters where the
 * user actually typed, which keeps concurrent edits next to the right words.
 */
export function localEdit(before: string, after: string, caret?: number): Edit {
  const a = codePoints(before),
    b = codePoints(after);
  const min = Math.min(a.length, b.length);
  let start = 0;
  while (start < min && a[start] === b[start]) start++;
  let tail = 0;
  while (tail < min - start && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  let aEnd = a.length - tail,
    bEnd = b.length - tail;
  if (caret !== undefined) {
    if (aEnd === start && bEnd > start) {
      // Pure insertion: slide left while the inserted text still ends past the caret.
      while (start > 0 && bEnd > caret && b[bEnd - 1] === b[start - 1]) {
        start--;
        aEnd--;
        bEnd--;
      }
    } else if (bEnd === start && aEnd > start) {
      // Pure deletion: slide left while the deletion still starts past the caret.
      while (start > 0 && start > caret && a[aEnd - 1] === a[start - 1]) {
        start--;
        aEnd--;
        bEnd--;
      }
    }
  }
  return { start, remove: aEnd - start, insert: b.slice(start, bEnd).join('') };
}

export function applyEdit(text: string, edit: Edit) {
  const a = codePoints(text);
  if (edit.start + edit.remove > a.length) throw RangeError('Edit is out of range');
  a.splice(edit.start, edit.remove, edit.insert);
  return a.join('');
}

/**
 * Every change between two texts as ordered, non-overlapping hunks in the
 * coordinates of `before` (Myers' O(ND) diff over code points after trimming
 * common ends). Used to map a caret through remote changes and to rebase a
 * local operation over changes that reached the store first. Falls back to a
 * single hunk when the texts differ too much for a cheap exact diff.
 */
export function diff(before: string, after: string, maxD = 800): Edit[] {
  const a = codePoints(before),
    b = codePoints(after);
  const min = Math.min(a.length, b.length);
  let pre = 0;
  while (pre < min && a[pre] === b[pre]) pre++;
  let suf = 0;
  while (suf < min - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++;
  const x = a.slice(pre, a.length - suf),
    y = b.slice(pre, b.length - suf);
  if (!x.length && !y.length) return [];
  if (!x.length || !y.length) return [{ start: pre, remove: x.length, insert: y.join('') }];
  const hunks = myers(x, y, maxD);
  if (!hunks) return [{ start: pre, remove: x.length, insert: y.join('') }];
  return hunks.map((h) => ({ ...h, start: h.start + pre }));
}

function myers(a: string[], b: string[], maxD: number): Edit[] | null {
  const n = a.length,
    m = b.length,
    max = n + m,
    off = max + 1;
  const v = new Int32Array(2 * max + 3);
  const trace: Int32Array[] = [];
  let found = -1;
  outer: for (let d = 0; d <= Math.min(max, maxD); d++) {
    trace.push(v.slice(off - d - 1, off + d + 2));
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[off + k - 1] < v[off + k + 1]) ? v[off + k + 1] : v[off + k - 1] + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }
      v[off + k] = x;
      if (x >= n && y >= m) {
        found = d;
        break outer;
      }
    }
  }
  if (found < 0) return null;
  // Walk back through the saved frontiers, collecting single-character moves.
  type Move = { del: boolean; ax: number; by: number };
  const moves: Move[] = [];
  let x = n,
    y = m;
  for (let d = found; d > 0; d--) {
    const t = trace[d],
      at = (k: number) => t[k + d + 1];
    const k = x - y;
    const down = k === -d || (k !== d && at(k - 1) < at(k + 1));
    const prevK = down ? k + 1 : k - 1;
    const px = at(prevK),
      py = px - prevK;
    // The move lands on (mx, my); a diagonal snake of equal characters follows.
    const mx = down ? px : px + 1;
    while (x > mx && y > mx - k) {
      x--;
      y--;
    }
    moves.push({ del: !down, ax: px, by: py });
    x = px;
    y = py;
  }
  moves.reverse();
  const hunks: Edit[] = [];
  for (const mv of moves) {
    const last = hunks[hunks.length - 1];
    if (mv.del) {
      if (last && last.start + last.remove === mv.ax) last.remove++;
      else hunks.push({ start: mv.ax, remove: 1, insert: '' });
    } else {
      if (last && last.start + last.remove === mv.ax) last.insert += b[mv.by];
      else hunks.push({ start: mv.ax, remove: 0, insert: b[mv.by] });
    }
  }
  return hunks;
}

/**
 * Map a code point index in `before` through hunks from `diff`. A caret at an
 * insertion point stays before the inserted text; a caret inside removed text
 * moves to where the removal happened.
 */
export function mapIndex(index: number, hunks: Edit[]) {
  let delta = 0;
  for (const h of hunks) {
    if (index <= h.start) break;
    if (index < h.start + h.remove) return h.start + delta;
    delta += length(h.insert) - h.remove;
  }
  return index + delta;
}

export function mapRange(range: Range, hunks: Edit[], text?: string): Range {
  let start = mapIndex(range.start, hunks),
    end = range.end === range.start ? start : mapIndex(range.end, hunks);
  if (text !== undefined) {
    start = snapToGrapheme(text, start);
    end = range.end === range.start ? start : Math.max(start, snapToGrapheme(text, end));
  }
  return { start, end };
}

/**
 * Rebase a local edit, computed against `expected`, onto `actual`, the text a
 * store holds after changes this view has not seen. Positions move through the
 * unseen hunks; a removal shrinks to the part that still exists.
 */
export function rebase(edit: Edit, expected: string, actual: string): Edit {
  if (expected === actual) return edit;
  const hunks = diff(expected, actual);
  const start = mapIndex(edit.start, hunks);
  const end = edit.remove ? Math.max(start, mapIndex(edit.start + edit.remove, hunks)) : start;
  return { start, remove: end - start, insert: edit.insert };
}
