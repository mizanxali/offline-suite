import { hasDoc, orderBetween, type Documents, type Workspace } from '@suite/workspace';
import {
  encodeAnswer,
  formDoc,
  listFormIds,
  readStoredResponse,
  responseDoc,
  toSubmission,
  type FormResponseEvent,
  type FormSubmission,
} from './export';
import {
  C,
  LIMITS,
  SCHEMA,
  newId,
  parseForm,
  snapshotOf,
  validKey,
  type Form,
  type Kind,
  type Snapshot,
} from './schema';

// Portable form operations over the shared document API. Every write
// operation flushes before returning.

const int = (value: number) => ({ kind: 'int', value: Math.round(value) }) as const;
const bool = (value: boolean) => ({ kind: 'bool', value }) as const;
const text = (value: string) => ({ kind: 'text', value }) as const;

// ---- Reading ---------------------------------------------------------------

/** Reads a form, or null when this device does not hold it or it was removed. */
export async function readForm(data: Documents, space: string, doc: string) {
  try {
    if (!(await hasDoc(data, space, doc))) return null;
    return parseForm(doc, await data.docJson(space, doc));
  } catch {
    return null;
  }
}

export async function listForms(data: Documents, space: string) {
  const ids = await listFormIds(data, space);
  const forms = await Promise.all(ids.map((id) => readForm(data, space, formDoc(id))));
  return forms.filter((f): f is Form => f !== null);
}

// ---- Building --------------------------------------------------------------

export type DraftQuestion = {
  id: string;
  title: string;
  kind: Kind;
  options: string[];
  required: boolean;
};
export type FormDraft = { title: string; description: string; questions: DraftQuestion[] };

export const newQuestion = (kind: Kind): DraftQuestion => ({
  id: newId('q'),
  title: '',
  kind,
  options: kind === 'short' ? [] : ['Option 1', 'Option 2'],
  required: false,
});

export const draftOf = (form: Form): FormDraft => ({
  title: form.title,
  description: form.description,
  questions: form.questions.map(({ id, title, kind, options, required }) => ({
    id,
    title,
    kind,
    options: [...options],
    required,
  })),
});

/** Trims text, drops blank and repeated options and applies the size limits. */
export function cleanDraft(draft: FormDraft): FormDraft {
  return {
    title: draft.title.trim().slice(0, LIMITS.title),
    description: draft.description.trim().slice(0, LIMITS.text),
    questions: draft.questions.slice(0, LIMITS.questions).map((q) => ({
      ...q,
      title: q.title.trim().slice(0, LIMITS.question),
      options:
        q.kind === 'short'
          ? []
          : [...new Set(q.options.map((o) => o.trim().slice(0, LIMITS.option)).filter(Boolean))].slice(
              0,
              LIMITS.options,
            ),
    })),
  };
}

/** Problems that block publishing, in reading order. Empty when the draft is publishable. */
export function draftProblems(draft: FormDraft) {
  const d = cleanDraft(draft);
  const out: string[] = [];
  if (!d.questions.length) out.push('Add at least one question.');
  d.questions.forEach((q, i) => {
    if (!q.title) out.push(`Question ${i + 1} needs a title.`);
    if (q.kind !== 'short' && !q.options.length) out.push(`Question ${i + 1} needs an option.`);
  });
  if (draft.questions.length > LIMITS.questions)
    out.push(`A form can have at most ${LIMITS.questions} questions.`);
  return out;
}

async function writeQuestion(data: Documents, space: string, doc: string, q: DraftQuestion) {
  await data.mapSet(space, doc, C.titles, q.id, text(q.title));
  await data.mapSet(space, doc, C.kinds, q.id, text(q.kind));
  if (q.kind !== 'short') await data.mapSet(space, doc, C.options, q.id, text(JSON.stringify(q.options)));
  await data.mapSet(space, doc, C.required, q.id, bool(q.required));
}

async function writeSnapshot(data: Documents, space: string, doc: string, version: number) {
  const form = parseForm(doc, await data.docJson(space, doc));
  const snap: Snapshot[] = snapshotOf(form?.questions ?? []);
  await data.mapSet(space, doc, C.versions, String(version), text(JSON.stringify(snap)));
}

/** Creates a form at version 1. Returns its document name. */
export async function createForm(data: Documents, space: string, draft: FormDraft, id = newId()) {
  const d = cleanDraft(draft);
  const doc = formDoc(id);
  const t = Date.now();
  await data.createDoc(space, doc);
  await data.mapSet(space, doc, C.meta, 'v', int(SCHEMA));
  await data.mapSet(space, doc, C.meta, 'title', text(d.title));
  await data.mapSet(space, doc, C.meta, 'description', text(d.description));
  await data.mapSet(space, doc, C.meta, 'version', int(1));
  await data.mapSet(space, doc, C.meta, 'created', int(t));
  await data.mapSet(space, doc, C.meta, 'edited', int(t));
  let key: string | null = null;
  for (const q of d.questions) {
    await writeQuestion(data, space, doc, q);
    key = orderBetween(key, null);
    await data.mapSet(space, doc, C.order, q.id, text(key));
  }
  await writeSnapshot(data, space, doc, 1);
  await data.flush(space, doc);
  return doc;
}

const sameList = (a: string[], b: string[]) => a.length === b.length && a.every((v, i) => v === b[i]);

/**
 * Writes the difference between `base` (the form as it was when editing
 * began) and `draft`. Only changed fields are written, so a concurrent edit
 * on another device to anything this draft left alone survives. When any
 * question was added, removed, reordered or changed, the form version goes
 * up by one and the new question layout is recorded under that version.
 * Removed questions keep their titles so old answers still have a heading.
 */
export async function publishForm(data: Documents, space: string, base: Form, draft: FormDraft) {
  const d = cleanDraft(draft);
  const doc = base.doc;
  let questionsChanged = false;
  let changed = false;
  const meta = async (key: string, value: string) => {
    await data.mapSet(space, doc, C.meta, key, text(value));
    changed = true;
  };
  if (d.title !== base.title) await meta('title', d.title);
  if (d.description !== base.description) await meta('description', d.description);

  const before = new Map(base.questions.map((q) => [q.id, q]));
  const ids = d.questions.map((q) => q.id);
  for (const q of d.questions) {
    const b = before.get(q.id);
    const known = base.kinds[q.id];
    if (known && known !== q.kind) throw Error('A published question cannot change type.');
    if (!b) {
      await writeQuestion(data, space, doc, q);
      questionsChanged = true;
      continue;
    }
    if (q.title !== b.title) {
      await data.mapSet(space, doc, C.titles, q.id, text(q.title));
      questionsChanged = true;
    }
    if (q.kind !== 'short' && !sameList(q.options, b.options)) {
      await data.mapSet(space, doc, C.options, q.id, text(JSON.stringify(q.options)));
      questionsChanged = true;
    }
    if (q.required !== b.required) {
      await data.mapSet(space, doc, C.required, q.id, bool(q.required));
      questionsChanged = true;
    }
  }
  for (const b of base.questions)
    if (!ids.includes(b.id)) {
      await data.mapSet(space, doc, C.removed, b.id, bool(true));
      questionsChanged = true;
    }

  // Order. When the surviving questions keep their relative order with
  // distinct keys, only new questions get keys, between their neighbours.
  // Otherwise every question is re-keyed in draft order.
  const kept = ids.filter((id) => before.has(id));
  const keptBefore = base.questions.map((q) => q.id).filter((id) => ids.includes(id));
  const keys = kept.map((id) => before.get(id)!.order);
  const increasing = keys.every((k, i) => validKey(k) && (i === 0 || keys[i - 1] < k));
  const setKey = (id: string, key: string) => data.mapSet(space, doc, C.order, id, text(key));
  if (sameList(kept, keptBefore) && increasing) {
    let prev: string | null = null;
    for (let i = 0; i < ids.length; i++) {
      const b = before.get(ids[i]);
      if (b) {
        prev = b.order;
        continue;
      }
      const nextId = ids.slice(i + 1).find((id) => before.has(id));
      prev = orderBetween(prev, nextId ? before.get(nextId)!.order : null);
      await setKey(ids[i], prev);
    }
  } else {
    let key: string | null = null;
    for (const id of ids) {
      key = orderBetween(key, null);
      await setKey(id, key);
    }
    questionsChanged = true;
  }

  let version = base.version;
  if (questionsChanged) {
    const stored = await data.mapGet(space, doc, C.meta, 'version');
    const latest = Math.max(
      base.version,
      stored?.kind === 'int' ? stored.value : 0,
      ...Object.keys(base.versions).map(Number),
    );
    version = latest + 1;
    await data.mapSet(space, doc, C.meta, 'version', int(version));
    await writeSnapshot(data, space, doc, version);
    changed = true;
  }
  if (changed) {
    await data.mapSet(space, doc, C.meta, 'edited', int(Date.now()));
    await data.flush(space, doc);
  }
  return { doc, version, changed, questionsChanged };
}

// ---- Answering -------------------------------------------------------------

export type Values = Record<string, string | string[]>;

/** Validates answers against the form's current questions and encodes them for storage. */
export function checkAnswers(form: Form, values: Values) {
  const answers: Record<string, string> = {};
  const errors: Record<string, string> = {};
  for (const q of form.questions) {
    const v = values[q.id];
    if (q.kind === 'checkbox') {
      const picked = Array.isArray(v) ? v : typeof v === 'string' && v ? [v] : [];
      const chosen = q.options.filter((o) => picked.includes(o));
      if (picked.length && chosen.length !== new Set(picked).size)
        errors[q.id] = 'Choose from the listed options.';
      else if (chosen.length) answers[q.id] = encodeAnswer('checkbox', chosen);
      else if (q.required) errors[q.id] = 'Choose at least one option.';
      continue;
    }
    const s = (Array.isArray(v) ? v.join(', ') : (v ?? '')).trim();
    if (!s) {
      if (q.required) errors[q.id] = q.kind === 'choice' ? 'Choose an option.' : 'This question is required.';
    } else if (q.kind === 'choice' && !q.options.includes(s)) errors[q.id] = 'Choose one of the options.';
    else if (s.length > LIMITS.text) errors[q.id] = `Keep it under ${LIMITS.text} characters.`;
    else answers[q.id] = encodeAnswer(q.kind, s);
  }
  return { answers, errors };
}

export class AnswerError extends Error {
  constructor(readonly errors: Record<string, string>) {
    super('Some answers need attention.');
  }
}

export const newSubmissionId = () => newId('s');

/**
 * Stores one submission as its own document, `forms.response.<submissionId>`.
 * The caller picks `submissionId` once per filled-in form and reuses it for
 * every retry. A submission ID this device already holds is never written
 * again, so a retried, replayed or double-tapped submit leaves exactly one
 * response with its original answers and time. The `answers` map is written
 * before the `response` map, so a response with `submittedAt` is complete.
 */
export async function submitResponse(
  data: Documents,
  space: string,
  form: Form,
  values: Values,
  submissionId: string,
  submittedAt = new Date().toISOString(),
): Promise<{ submission: FormSubmission; replayed: boolean }> {
  const doc = responseDoc(submissionId);
  const existing = await readStoredResponse(data, space, doc);
  if (existing) return { submission: toSubmission(existing, form.kinds), replayed: true };
  const { answers, errors } = checkAnswers(form, values);
  if (Object.keys(errors).length) throw new AnswerError(errors);
  await data.createDoc(space, doc);
  for (const [q, a] of Object.entries(answers)) await data.mapSet(space, doc, 'answers', q, text(a));
  await data.mapSet(space, doc, 'response', 'v', int(SCHEMA));
  await data.mapSet(space, doc, 'response', 'formId', text(form.id));
  await data.mapSet(space, doc, 'response', 'version', int(form.version));
  await data.mapSet(space, doc, 'response', 'submittedAt', text(submittedAt));
  await data.flush(space, doc);
  const stored = { submissionId, formId: form.id, version: form.version, submittedAt, answers };
  return { submission: toSubmission(stored, form.kinds), replayed: false };
}

export const toEvent = ({ submittedAt: _, ...event }: FormSubmission): FormResponseEvent => event;

/** Submits and hands the `forms.response` event to other open apps, such as Sheets. */
export async function submitAndPublish(
  w: Workspace,
  space: string,
  form: Form,
  values: Values,
  submissionId: string,
) {
  const result = await submitResponse(w.data, space, form, values, submissionId);
  w.publish(toEvent(result.submission));
  return result;
}

// ---- Results -----------------------------------------------------------------

export type OptionCount = { label: string; count: number; current: boolean };
export type QuestionSummary = {
  id: string;
  title: string;
  kind: Kind;
  removed: boolean;
  answered: number;
  options: OptionCount[];
  texts: { submissionId: string; text: string; version: number }[];
};
export type Summary = {
  total: number;
  versions: { version: number; count: number }[];
  questions: QuestionSummary[];
};

function lastSnapshot(form: Form, id: string) {
  const ns = Object.keys(form.versions).map(Number).sort((a, b) => b - a);
  for (const n of ns) {
    const q = form.versions[n].find((s) => s.id === id);
    if (q) return q;
  }
  return null;
}

/**
 * Counts derived from the submissions alone. Current questions come first in
 * form order, then removed questions that still have answers. Options that
 * only older versions offered are listed after the current ones.
 */
export function summarize(form: Form, submissions: FormSubmission[]): Summary {
  const subs = submissions.filter((s) => s.formId === form.id);
  const byVersion = new Map<number, number>();
  for (const s of subs) byVersion.set(s.version, (byVersion.get(s.version) ?? 0) + 1);
  const current = new Set(form.questions.map((q) => q.id));
  const ids = [...form.questions.map((q) => q.id)];
  for (const s of subs) for (const id of Object.keys(s.answers)) if (!ids.includes(id)) ids.push(id);
  const questions: QuestionSummary[] = [];
  for (const id of ids) {
    const q = form.questions.find((x) => x.id === id) ?? lastSnapshot(form, id);
    const answered = subs.filter((s) => {
      const a = s.answers[id];
      return Array.isArray(a) ? a.length > 0 : !!a;
    });
    const removed = !current.has(id);
    if (removed && !answered.length) continue;
    const kind: Kind =
      form.kinds[id] ?? q?.kind ?? (answered.some((s) => Array.isArray(s.answers[id])) ? 'checkbox' : 'short');
    const summary: QuestionSummary = {
      id,
      title: form.titles[id] ?? q?.title ?? 'Untitled question',
      kind,
      removed,
      answered: answered.length,
      options: [],
      texts: [],
    };
    if (kind === 'short') {
      for (const s of answered) {
        const a = s.answers[id];
        summary.texts.push({
          submissionId: s.submissionId,
          text: Array.isArray(a) ? a.join(', ') : a,
          version: s.version,
        });
      }
    } else {
      const counts = new Map<string, OptionCount>();
      for (const label of q?.options ?? []) counts.set(label, { label, count: 0, current: !removed });
      for (const s of answered) {
        const a = s.answers[id];
        for (const label of new Set(Array.isArray(a) ? a : [a])) {
          const c = counts.get(label) ?? { label, count: 0, current: false };
          c.count++;
          counts.set(label, c);
        }
      }
      summary.options = [...counts.values()];
    }
    questions.push(summary);
  }
  return {
    total: subs.length,
    versions: [...byVersion].sort((a, b) => a[0] - b[0]).map(([version, count]) => ({ version, count })),
    questions,
  };
}

export type AnswerRow = { id: string; title: string; answer: string | null; removed: boolean };

/**
 * One submission laid out as it was asked: question titles and order from
 * the version it was submitted against, then any other answered questions.
 */
export function describeSubmission(form: Form, s: FormSubmission): AnswerRow[] {
  const snap = form.versions[s.version];
  const ids = snap ? snap.map((q) => q.id) : form.questions.map((q) => q.id);
  for (const id of Object.keys(s.answers)) if (!ids.includes(id)) ids.push(id);
  const current = new Set(form.questions.map((q) => q.id));
  return ids.map((id) => {
    const a = s.answers[id];
    const answer = a === undefined ? null : Array.isArray(a) ? a.join(', ') : a;
    return {
      id,
      title: snap?.find((q) => q.id === id)?.title ?? form.titles[id] ?? 'Untitled question',
      answer: answer === '' ? null : answer,
      removed: !current.has(id),
    };
  });
}

/** A ready-made survey for demos. */
export const sampleSurvey = (): FormDraft => ({
  title: 'Team offsite survey',
  description: 'Help us plan the offsite. Takes under a minute.',
  questions: [
    { ...newQuestion('choice'), title: 'Which day works best?', options: ['Friday', 'Saturday', 'Sunday'], required: true },
    {
      ...newQuestion('checkbox'),
      title: 'What should we do?',
      options: ['Hiking', 'Board games', 'Cooking class', 'Karaoke'],
    },
    { ...newQuestion('short'), title: 'Anything else we should know?' },
  ],
});
