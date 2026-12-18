import { documentId, type Integration } from '@suite/contracts';
import { hasDoc, listDocsByPrefix, type Documents } from '@suite/workspace';

// Pure readers over Forms documents for other apps (Sheets). This file imports
// only `@suite/workspace` and `@suite/contracts`, so another app can import it
// directly. It never writes and never reads a document it has not listed,
// because reading a missing name creates an empty local copy on the real SDK.
//
// Pinned schema (shared with Sheets):
//
//   forms.form.<formId>
//     map meta            v (int 1), title (text), version (int), …
//     map questionTitles  <questionId> -> title (kept for removed questions)
//     map questionKinds   <questionId> -> 'short' | 'choice' | 'checkbox'
//   forms.response.<submissionId>
//     map response        v (int 1), formId (text), version (int), submittedAt (ISO 8601 text)
//     map answers         <questionId> -> text. Checkbox answers are a JSON
//                         encoded string array such as '["A","C"]'.

export type FormResponseEvent = Extract<Integration, { type: 'forms.response' }>;
/** A `forms.response` event plus the time it was submitted. */
export type FormSubmission = FormResponseEvent & { submittedAt: string };
/** A response document as stored: answers are still encoded strings. */
export type StoredResponse = {
  submissionId: string;
  formId: string;
  version: number;
  submittedAt: string;
  answers: Record<string, string>;
};
export type FormSchema = {
  title: string;
  /** 0 when this device does not hold the form yet. */
  version: number;
  questionTitles: Record<string, string>;
};
export type QuestionKind = 'short' | 'choice' | 'checkbox';

export const SCHEMA = 1;
export const FORM_PREFIX = 'forms.form.';
export const RESPONSE_PREFIX = 'forms.response.';
export const formDoc = (formId: string) => documentId('forms', 'form', formId);
export const responseDoc = (submissionId: string) => documentId('forms', 'response', submissionId);
export const formIdOf = (doc: string) =>
  doc.startsWith(FORM_PREFIX) ? doc.slice(FORM_PREFIX.length) : null;
export const submissionIdOf = (doc: string) =>
  doc.startsWith(RESPONSE_PREFIX) ? doc.slice(RESPONSE_PREFIX.length) : null;

type Json = Record<string, unknown>;
const obj = (v: unknown): Json =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {};
const isInt = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v);
const strings = (v: unknown) => {
  const out: Record<string, string> = {};
  for (const [k, s] of Object.entries(obj(v))) if (typeof s === 'string') out[k] = s;
  return out;
};
const isKind = (v: unknown): v is QuestionKind =>
  v === 'short' || v === 'choice' || v === 'checkbox';

/** Encodes one answer for the `answers` map. */
export function encodeAnswer(kind: QuestionKind, value: string | string[]) {
  if (kind === 'checkbox') return JSON.stringify(Array.isArray(value) ? value : [value]);
  return Array.isArray(value) ? value.join(', ') : value;
}

/**
 * Decodes one stored answer. Checkbox answers become string arrays. When the
 * question kind is unknown (the form has not reached this device), a value
 * that parses as a JSON array of strings is treated as a checkbox answer.
 */
export function decodeAnswer(raw: string, kind?: QuestionKind): string | string[] {
  if (kind !== undefined && kind !== 'checkbox') return raw;
  if (kind === undefined && !(raw.startsWith('[') && raw.endsWith(']'))) return raw;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed) && parsed.every((s) => typeof s === 'string')) return parsed;
  } catch {
    // Not JSON: keep the text so nothing is lost.
  }
  return raw;
}

/** Parses a response document's `docJson`. Null when it is not a valid v1 response. */
export function parseResponse(doc: string, json: unknown): StoredResponse | null {
  const submissionId = submissionIdOf(doc);
  if (!submissionId) return null;
  const root = obj(json);
  const r = obj(root.response);
  if (r.v !== SCHEMA || typeof r.formId !== 'string' || !r.formId) return null;
  if (!isInt(r.version) || typeof r.submittedAt !== 'string' || !r.submittedAt) return null;
  return {
    submissionId,
    formId: r.formId,
    version: r.version,
    submittedAt: r.submittedAt,
    answers: strings(root.answers),
  };
}

/** One response document, or null when absent, incomplete or refused. */
export async function readStoredResponse(data: Documents, space: string, doc: string) {
  try {
    if (!(await hasDoc(data, space, doc))) return null;
    return parseResponse(doc, await data.docJson(space, doc));
  } catch {
    // A name another device removed refuses reads.
    return null;
  }
}

/** Every complete response this device holds, for any form, unsorted. */
export async function readStoredResponses(data: Documents, space: string) {
  const docs = await listDocsByPrefix(data, space, RESPONSE_PREFIX);
  const all = await Promise.all(docs.map((doc) => readStoredResponse(data, space, doc)));
  return all.filter((r): r is StoredResponse => r !== null);
}

async function formJson(data: Documents, space: string, formId: string) {
  const doc = formDoc(formId);
  try {
    if (!(await hasDoc(data, space, doc))) return null;
    return obj(await data.docJson(space, doc));
  } catch {
    return null;
  }
}

/** The question kinds a form declares, or {} when this device does not hold it. */
export async function readQuestionKinds(data: Documents, space: string, formId: string) {
  const out: Record<string, QuestionKind> = {};
  const root = await formJson(data, space, formId);
  for (const [id, kind] of Object.entries(obj(root?.questionKinds))) if (isKind(kind)) out[id] = kind;
  return out;
}

/**
 * Title, current version and every question title the form ever had
 * (removed questions included), so old answers still have a heading.
 * Returns version 0 and empty fields when this device does not hold the form.
 */
export async function readFormSchema(
  data: Documents,
  space: string,
  formId: string,
): Promise<FormSchema> {
  const root = await formJson(data, space, formId);
  const meta = obj(root?.meta);
  return {
    title: typeof meta.title === 'string' ? meta.title : '',
    version: isInt(meta.version) ? meta.version : 0,
    questionTitles: strings(root?.questionTitles),
  };
}

/** Forms this device holds, by ID. */
export async function listFormIds(data: Documents, space: string) {
  return (await listDocsByPrefix(data, space, FORM_PREFIX))
    .map(formIdOf)
    .filter((id): id is string => !!id);
}

export const bySubmission = (
  a: { submittedAt: string; submissionId: string },
  b: { submittedAt: string; submissionId: string },
) =>
  a.submittedAt < b.submittedAt
    ? -1
    : a.submittedAt > b.submittedAt
      ? 1
      : a.submissionId < b.submissionId
        ? -1
        : a.submissionId > b.submissionId
          ? 1
          : 0;

/** Converts a stored response to the contract event, decoding checkbox answers. */
export function toSubmission(
  r: StoredResponse,
  kinds: Record<string, QuestionKind> = {},
): FormSubmission {
  const answers: Record<string, string | string[]> = {};
  for (const [id, raw] of Object.entries(r.answers)) answers[id] = decodeAnswer(raw, kinds[id]);
  return {
    v: 1,
    type: 'forms.response',
    formId: r.formId,
    version: r.version,
    submissionId: r.submissionId,
    answers,
    submittedAt: r.submittedAt,
  };
}

/** A form's submissions with `submittedAt`, sorted by submittedAt then submissionId. */
export async function listFormSubmissions(
  data: Documents,
  space: string,
  formId: string,
): Promise<FormSubmission[]> {
  const kinds = await readQuestionKinds(data, space, formId);
  return (await readStoredResponses(data, space))
    .filter((r) => r.formId === formId)
    .sort(bySubmission)
    .map((r) => toSubmission(r, kinds));
}

/**
 * A form's responses as `forms.response` contract events, sorted by
 * submittedAt then submissionId. One event per response document, so a
 * submission that was retried or replayed still appears once.
 */
export async function listFormResponses(
  data: Documents,
  space: string,
  formId: string,
): Promise<FormResponseEvent[]> {
  return (await listFormSubmissions(data, space, formId)).map(
    ({ submittedAt: _, ...event }) => event,
  );
}
