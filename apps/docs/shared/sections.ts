import { codePoints, length, snapToGrapheme, type Edit } from './text';

export type Part = { id: string; text: string };
export type SectionOp = { id: string; edit: Edit };

/**
 * Translate an edit of the whole document into per-section text operations.
 * Sections concatenate without separators. A deletion that crosses a section
 * boundary becomes one deletion per section; the inserted text goes where the
 * deletion starts. A pure insertion exactly on a boundary joins the earlier
 * section unless that section ends a paragraph, so new paragraphs typed at a
 * section start stay in the section that holds the rest of that paragraph.
 * Returns null when there is no section to write into.
 */
export function resolve(edit: Edit, parts: Part[]): SectionOp[] | null {
  if (!parts.length) return null;
  const ops: SectionOp[] = [];
  const lens = parts.map((p) => length(p.text));
  const total = lens.reduce((a, b) => a + b, 0);
  if (edit.start + edit.remove > total) throw RangeError('Edit is out of range');
  if (edit.remove > 0) {
    const end = edit.start + edit.remove;
    let offset = 0,
      inserted = false;
    for (let i = 0; i < parts.length; i++) {
      const from = Math.max(edit.start, offset),
        to = Math.min(end, offset + lens[i]);
      if (from < to) {
        ops.push({
          id: parts[i].id,
          edit: { start: from - offset, remove: to - from, insert: inserted ? '' : edit.insert },
        });
        inserted = true;
      }
      offset += lens[i];
    }
    return ops;
  }
  let offset = 0;
  for (let i = 0; i < parts.length; i++) {
    const end = offset + lens[i];
    const last = i === parts.length - 1;
    if (edit.start < end || (edit.start === end && (last || !parts[i].text.endsWith('\n'))))
      return [{ id: parts[i].id, edit: { start: edit.start - offset, remove: 0, insert: edit.insert } }];
    offset = end;
  }
  return null;
}

/**
 * Where to cut an oversized section: after the paragraph break nearest the
 * middle, else after the space nearest the middle, else at the middle grapheme
 * boundary. Returns the code point index where the new section begins, or
 * null when the text cannot be cut into two non-empty halves.
 */
export function planSplit(text: string): number | null {
  const cps = codePoints(text);
  if (cps.length < 2) return null;
  const mid = Math.floor(cps.length / 2);
  for (const sep of ['\n', ' ']) {
    let best = -1;
    for (let i = 0; i < cps.length - 1; i++)
      if (cps[i] === sep && (best < 0 || Math.abs(i + 1 - mid) < Math.abs(best - mid))) best = i + 1;
    if (best > 0) return best;
  }
  const at = snapToGrapheme(text, mid);
  return at > 0 && at < cps.length ? at : null;
}
