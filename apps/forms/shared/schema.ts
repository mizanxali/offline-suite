import { formIdOf, SCHEMA, type QuestionKind } from './export';

// Document layout for one form, `forms.form.<formId>`, schema version 1.
// The pinned part shared with Sheets is `meta.v`, `meta.title`,
// `meta.version` and `questionTitles`. The rest is Forms' own.
//
//   map meta              v (int 1), title (text), version (int), description (text),
//                         created / edited (int, ms since epoch)
//   map questionTitles    <qid> -> text   kept after a question is removed
//   map questionKinds     <qid> -> 'short' | 'choice' | 'checkbox'; never changes once published
//   map questionOptions   <qid> -> text   JSON string array of option labels
//   map questionRequired  <qid> -> bool
//   map questionOrder     <qid> -> text   sort key from orderBetween; ties break by qid
//   map questionRemoved   <qid> -> true   tombstone; the title stays
//   map versions          "<n>" -> text   JSON snapshot of the questions in version n
//
// Each question field has its own key, so concurrent edits to different
// questions, or different fields of one question, merge.
export { SCHEMA };
export const C = {
  meta: 'meta',
  titles: 'questionTitles',
  kinds: 'questionKinds',
  options: 'questionOptions',
  required: 'questionRequired',
  order: 'questionOrder',
  removed: 'questionRemoved',
  versions: 'versions',
} as const;

export type Kind = QuestionKind;
export const KINDS: Record<Kind, string> = {
  short: 'Short text',
  choice: 'Multiple choice',
  checkbox: 'Checkboxes',
};
export const LIMITS = { title: 200, question: 300, option: 100, options: 20, questions: 40, text: 2000 };

/** A question as it appeared in one version, for rendering old answers. */
export type Snapshot = { id: string; title: string; kind: Kind; options: string[] };
export type Question = Snapshot & { required: boolean; order: string };
export type Form = {
  id: string;
  doc: string;
  v: number;
  title: string;
  description: string;
  version: number;
  created: number;
  edited: number;
  /** Visible questions in display order. */
  questions: Question[];
  /** Every title the form ever had, removed questions included. */
  titles: Record<string, string>;
  kinds: Record<string, Kind>;
  /** Question IDs that were removed. */
  removed: string[];
  /** Question layout per version. Missing when two devices published the same number. */
  versions: Record<number, Snapshot[]>;
};

// IDs need to be unique and stable. Hermes lacks crypto.randomUUID, so use
// time plus randomness. Lowercase base36 and hyphens fit document names.
export function newId(prefix = '') {
  const rand = Array.from({ length: 10 }, () => Math.floor(Math.random() * 36).toString(36));
  return prefix + Date.now().toString(36) + '-' + rand.join('');
}

type Json = Record<string, unknown>;
const obj = (v: unknown): Json =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {};
const num = (v: unknown, d = 0) => (typeof v === 'number' && Number.isFinite(v) ? v : d);
const str = (v: unknown) => (typeof v === 'string' ? v : '');
export const isKind = (v: unknown): v is Kind => v === 'short' || v === 'choice' || v === 'checkbox';
const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
export const byOrder = (a: { order: string; id: string }, b: { order: string; id: string }) =>
  (a.order ? (b.order ? cmp(a.order, b.order) : -1) : b.order ? 1 : 0) || cmp(a.id, b.id);
export const validKey = (v: unknown): v is string =>
  typeof v === 'string' && /^[0-9A-Za-z]+$/.test(v) && !v.endsWith('0');

/** Parses a JSON string array, dropping anything else. */
export function parseOptions(v: unknown): string[] {
  if (typeof v !== 'string') return [];
  try {
    const parsed: unknown = JSON.parse(v);
    return Array.isArray(parsed) ? parsed.filter((s): s is string => typeof s === 'string') : [];
  } catch {
    return [];
  }
}

function parseSnapshot(v: unknown): Snapshot[] | null {
  if (typeof v !== 'string') return null;
  try {
    const parsed: unknown = JSON.parse(v);
    if (!Array.isArray(parsed)) return null;
    return parsed
      .map(obj)
      .filter((q) => typeof q.id === 'string' && isKind(q.kind))
      .map((q) => ({
        id: q.id as string,
        title: str(q.title),
        kind: q.kind as Kind,
        options: Array.isArray(q.options) ? q.options.filter((s): s is string => typeof s === 'string') : [],
      }));
  } catch {
    return null;
  }
}

// Reads `docJson` output. Missing fields fall back to defaults so a partially
// replicated or newer form still renders.
export function parseForm(doc: string, json: unknown): Form | null {
  const id = formIdOf(doc);
  if (!id) return null;
  const root = obj(json);
  const meta = obj(root[C.meta]);
  const titles: Record<string, string> = {};
  for (const [q, t] of Object.entries(obj(root[C.titles]))) if (typeof t === 'string') titles[q] = t;
  const kinds: Record<string, Kind> = {};
  for (const [q, k] of Object.entries(obj(root[C.kinds]))) if (isKind(k)) kinds[q] = k;
  const options = obj(root[C.options]);
  const required = obj(root[C.required]);
  const order = obj(root[C.order]);
  const removedMap = obj(root[C.removed]);
  const removed = Object.keys(removedMap).filter((q) => removedMap[q] === true);
  const questions: Question[] = [];
  for (const [q, title] of Object.entries(titles)) {
    if (removedMap[q] === true || !kinds[q]) continue;
    const key = order[q];
    questions.push({
      id: q,
      title,
      kind: kinds[q],
      options: kinds[q] === 'short' ? [] : parseOptions(options[q]),
      required: required[q] === true,
      order: validKey(key) ? key : '',
    });
  }
  questions.sort(byOrder);
  const versions: Record<number, Snapshot[]> = {};
  for (const [n, v] of Object.entries(obj(root[C.versions]))) {
    const snap = parseSnapshot(v);
    if (snap && /^\d+$/.test(n)) versions[Number(n)] = snap;
  }
  return {
    id,
    doc,
    v: num(meta.v, SCHEMA),
    title: str(meta.title),
    description: str(meta.description),
    version: num(meta.version, 1),
    created: num(meta.created),
    edited: num(meta.edited),
    questions,
    titles,
    kinds,
    removed,
    versions,
  };
}

export const snapshotOf = (questions: Snapshot[]): Snapshot[] =>
  questions.map(({ id, title, kind, options }) => ({ id, title, kind, options }));

export const displayTitle = (f: Pick<Form, 'title'>) => f.title.trim() || 'Untitled form';
