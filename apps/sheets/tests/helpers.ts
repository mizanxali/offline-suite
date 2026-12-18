// Simulates the Offline Forms producer by writing documents in the pinned
// schema. Sheets itself never writes forms.* documents; only tests do.
import type { Documents } from '@suite/workspace';

const text = (value: string) => ({ kind: 'text' as const, value });
const int = (value: number) => ({ kind: 'int' as const, value });

export async function seedForm(
  data: Documents,
  space: string,
  formId: string,
  title: string,
  questionTitles: Record<string, string>,
  version = 1,
) {
  const doc = `forms.form.${formId}`;
  await data.mapSet(space, doc, 'meta', 'v', int(1));
  await data.mapSet(space, doc, 'meta', 'title', text(title));
  await data.mapSet(space, doc, 'meta', 'version', int(version));
  for (const [q, t] of Object.entries(questionTitles))
    await data.mapSet(space, doc, 'questionTitles', q, text(t));
  await data.flush(space, doc);
  return doc;
}

export async function seedResponse(
  data: Documents,
  space: string,
  submissionId: string,
  formId: string,
  answers: Record<string, string | string[]>,
  submittedAt = '2026-12-18T10:00:00.000Z',
  version = 1,
) {
  const doc = `forms.response.${submissionId}`;
  await data.mapSet(space, doc, 'response', 'v', int(1));
  await data.mapSet(space, doc, 'response', 'formId', text(formId));
  await data.mapSet(space, doc, 'response', 'version', int(version));
  await data.mapSet(space, doc, 'response', 'submittedAt', text(submittedAt));
  for (const [q, a] of Object.entries(answers))
    await data.mapSet(space, doc, 'answers', q, text(Array.isArray(a) ? JSON.stringify(a) : a));
  await data.flush(space, doc);
  return doc;
}
