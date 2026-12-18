import type { Integration } from '@suite/contracts';
import { hasDoc, type Documents } from '@suite/workspace';

// Read-only consumer of Offline Forms documents (pinned schema, version 1).
// Sheets never writes forms.* documents. The table is derived: it is rebuilt
// from the durable response documents when the screen opens, then kept up to
// date from `data_changed` and `forms.response` integration events. Rows are
// keyed by submission ID, so replaying a submission never adds a row.
//
//   forms.form.<formId>          map meta { v, title, version }
//                                map questionTitles  questionId → text
//   forms.response.<submissionId> map response { v: 1, formId, version, submittedAt }
//                                map answers  questionId → text
//                                (checkbox answers are a JSON string array)

export const FORM_PREFIX = 'forms.form.';
export const RESPONSE_PREFIX = 'forms.response.';

export type Answer = string | string[];
export type FormInfo = {
  formId: string;
  title: string;
  version: number | null;
  questionTitles: Record<string, string>;
  /**
   * Optional column order: Forms' `questionOrder` map (`orderBetween` keys,
   * sorted by key then ID). Not part of the pinned schema, so it is only a
   * hint; without it columns sort by question ID.
   */
  questionOrder: Record<string, string>;
  /** False when responses arrived before the form document. */
  present: boolean;
};
export type FormResponse = {
  submissionId: string;
  formId: string;
  version: number;
  submittedAt: string | null;
  answers: Record<string, Answer>;
  /** A durable document wins over an in-process event for the same submission. */
  source: 'document' | 'event';
};
export type FormTable = {
  formId: string;
  title: string;
  columns: { id: string; title: string }[];
  rows: { submissionId: string; submittedAt: string | null; version: number; cells: string[] }[];
};

const ID = /^[A-Za-z0-9_.-]{1,100}$/;
const isRecord = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v);
const int = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/** A checkbox answer is a JSON-encoded string array; anything else is plain text. */
export function parseAnswer(raw: unknown): Answer | null {
  if (Array.isArray(raw)) return raw.every((x) => typeof x === 'string') ? (raw as string[]) : null;
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  if (s.startsWith('[') && s.endsWith(']')) {
    try {
      const v: unknown = JSON.parse(s);
      if (Array.isArray(v) && v.every((x) => typeof x === 'string')) return v as string[];
    } catch {
      // Plain text that happens to start with a bracket.
    }
  }
  return raw;
}
export const answerText = (a: Answer | undefined) =>
  a === undefined ? '' : Array.isArray(a) ? a.join(', ') : a;

export function parseForm(formId: string, json: unknown): FormInfo {
  const doc = isRecord(json) ? json : {};
  const meta = isRecord(doc.meta) ? doc.meta : {};
  const titles: Record<string, string> = {};
  if (isRecord(doc.questionTitles))
    for (const [k, v] of Object.entries(doc.questionTitles)) if (typeof v === 'string') titles[k] = v;
  const order: Record<string, string> = {};
  if (isRecord(doc.questionOrder))
    for (const [k, v] of Object.entries(doc.questionOrder)) if (typeof v === 'string') order[k] = v;
  return {
    formId,
    title: typeof meta.title === 'string' && meta.title.trim() ? meta.title : formId,
    version: int(meta.version),
    questionTitles: titles,
    questionOrder: order,
    present: true,
  };
}

/** Null unless the document is a version 1 response with a form ID. */
export function parseResponse(submissionId: string, json: unknown): FormResponse | null {
  if (!isRecord(json) || !isRecord(json.response)) return null;
  const r = json.response;
  if (r.v !== 1 || typeof r.formId !== 'string' || !ID.test(r.formId)) return null;
  const answers: Record<string, Answer> = {};
  if (isRecord(json.answers))
    for (const [k, v] of Object.entries(json.answers)) {
      const a = parseAnswer(v);
      if (a !== null) answers[k] = a;
    }
  return {
    submissionId,
    formId: r.formId,
    version: int(r.version) ?? 0,
    submittedAt: typeof r.submittedAt === 'string' ? r.submittedAt : null,
    answers,
    source: 'document',
  };
}

/** A `forms.response` integration event as a provisional row, or null if malformed. */
export function responseFromEvent(e: Integration): FormResponse | null {
  if (e.type !== 'forms.response' || e.v !== 1) return null;
  if (!ID.test(e.formId) || !ID.test(e.submissionId)) return null;
  const answers: Record<string, Answer> = {};
  for (const [k, v] of Object.entries(e.answers ?? {})) {
    const a = parseAnswer(v);
    if (a !== null) answers[k] = a;
  }
  return {
    submissionId: e.submissionId,
    formId: e.formId,
    version: int(e.version) ?? 0,
    submittedAt: null,
    answers,
    source: 'event',
  };
}

const same = (a: FormResponse, b: FormResponse) => JSON.stringify(a) === JSON.stringify(b);
/**
 * Adds or replaces one submission, keyed by its ID. Returns the same map when
 * nothing changed, and never lets an event replace a document's row.
 */
export function upsertResponse(
  rows: ReadonlyMap<string, FormResponse>,
  r: FormResponse,
): ReadonlyMap<string, FormResponse> {
  const old = rows.get(r.submissionId);
  if (old && (same(old, r) || (old.source === 'document' && r.source === 'event'))) return rows;
  return new Map(rows).set(r.submissionId, r);
}
export function removeResponse(rows: ReadonlyMap<string, FormResponse>, submissionId: string) {
  if (!rows.has(submissionId)) return rows;
  const next = new Map(rows);
  next.delete(submissionId);
  return next;
}

const natural = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });
const byId = (a: string, b: string) => natural.compare(a, b) || (a < b ? -1 : a > b ? 1 : 0);

/**
 * One row per submission of `formId`, oldest first (submissions without a
 * time go last, then by ID). Columns are the form's questions (in
 * `questionOrder` when present, then by ID), then any answered question the
 * form document does not name. Headers use `questionTitles`, falling back to
 * the question ID.
 */
export function buildTable(
  formId: string,
  form: FormInfo | null | undefined,
  responses: Iterable<FormResponse>,
): FormTable {
  const mine = [...responses].filter((r) => r.formId === formId);
  const titles = form?.questionTitles ?? {};
  const order = form?.questionOrder ?? {};
  const known = Object.keys(titles).sort((a, b) => {
    const x = order[a],
      y = order[b];
    if (x !== undefined && y !== undefined && x !== y) return x < y ? -1 : 1;
    if ((x === undefined) !== (y === undefined)) return x === undefined ? 1 : -1;
    return byId(a, b);
  });
  const extra = [...new Set(mine.flatMap((r) => Object.keys(r.answers)))]
    .filter((id) => !(id in titles))
    .sort(byId);
  const columns = [...known, ...extra].map((id) => ({ id, title: titles[id]?.trim() || id }));
  mine.sort((a, b) => {
    if (a.submittedAt !== b.submittedAt) {
      if (a.submittedAt === null) return 1;
      if (b.submittedAt === null) return -1;
      return a.submittedAt < b.submittedAt ? -1 : 1;
    }
    return byId(a.submissionId, b.submissionId);
  });
  return {
    formId,
    title: form?.title ?? formId,
    columns,
    rows: mine.map((r) => ({
      submissionId: r.submissionId,
      submittedAt: r.submittedAt,
      version: r.version,
      cells: columns.map((c) => answerText(r.answers[c.id])),
    })),
  };
}

// Reads. Every document is listed before it is read, because reading a
// missing document creates an empty local copy on the real SDK.

export const formDocId = (formId: string) => FORM_PREFIX + formId;
export const responseDocId = (submissionId: string) => RESPONSE_PREFIX + submissionId;

export async function readForm(data: Documents, space: string, formId: string) {
  if (!ID.test(formId) || !(await hasDoc(data, space, formDocId(formId)))) return null;
  return parseForm(formId, await data.docJson(space, formDocId(formId)));
}
export async function readResponse(data: Documents, space: string, submissionId: string) {
  if (!ID.test(submissionId) || !(await hasDoc(data, space, responseDocId(submissionId))))
    return null;
  return parseResponse(submissionId, await data.docJson(space, responseDocId(submissionId)));
}

/** Every form and response this device holds, from the durable documents. */
export async function loadForms(data: Documents, space: string) {
  const names = await data.listDocs(space);
  const forms = new Map<string, FormInfo>();
  let responses: ReadonlyMap<string, FormResponse> = new Map();
  for (const name of names.filter((n) => n.startsWith(FORM_PREFIX)).sort()) {
    const formId = name.slice(FORM_PREFIX.length);
    if (ID.test(formId)) forms.set(formId, parseForm(formId, await data.docJson(space, name)));
  }
  for (const name of names.filter((n) => n.startsWith(RESPONSE_PREFIX)).sort()) {
    const id = name.slice(RESPONSE_PREFIX.length);
    if (!ID.test(id)) continue;
    const r = parseResponse(id, await data.docJson(space, name));
    if (r) responses = upsertResponse(responses, r);
  }
  return { forms, responses };
}

/** Forms with documents plus forms known only from their responses, by title. */
export function formChoices(
  forms: ReadonlyMap<string, FormInfo>,
  responses: ReadonlyMap<string, FormResponse>,
) {
  const all = new Map(forms);
  for (const r of responses.values())
    if (!all.has(r.formId))
      all.set(r.formId, {
        formId: r.formId,
        title: r.formId,
        version: null,
        questionTitles: {},
        questionOrder: {},
        present: false,
      });
  const counts = new Map<string, number>();
  for (const r of responses.values()) counts.set(r.formId, (counts.get(r.formId) ?? 0) + 1);
  return [...all.values()]
    .map((f) => ({ ...f, responses: counts.get(f.formId) ?? 0 }))
    .sort((a, b) => natural.compare(a.title, b.title) || byId(a.formId, b.formId));
}
