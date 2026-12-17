import { DocSession, type SessionOptions } from '../shared/session';
import { applyEdit, codePoints } from '../shared/text';
import type { Workspace } from '@suite/workspace';

export function open(w: Workspace, docId: string, options: SessionOptions = {}) {
  const space = w.snapshot().space!;
  const s = new DocSession(w, space, docId, { flushMs: 20, ...options });
  return s;
}

/** Type `text` at code point `at`, one keystroke per code point, as a text field reports it. */
export function type(s: DocSession, at: number, text: string) {
  let pos = at;
  for (const ch of codePoints(text)) {
    const after = applyEdit(s.getState().text, { start: pos, remove: 0, insert: ch });
    pos++;
    s.input(after, { start: pos, end: pos });
  }
}

/** Backspace `count` code points before `at`. */
export function backspace(s: DocSession, at: number, count: number) {
  for (let i = 0; i < count; i++) {
    const pos = at - i;
    const after = applyEdit(s.getState().text, { start: pos - 1, remove: 1, insert: '' });
    s.input(after, { start: pos - 1, end: pos - 1 });
  }
}

export const indexOf = (text: string, needle: string) =>
  codePoints(text.slice(0, text.indexOf(needle))).length;
