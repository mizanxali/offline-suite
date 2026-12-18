import type { Integration } from '@suite/contracts';
import type { Documents } from '@suite/workspace';
import { listNotes, readNote } from '../../keep/shared/notes';
import { PREFIX as KEEP_PREFIX, revision as keepRevision, type Note } from '../../keep/shared/schema';
import { displayTitle, listDocuments, readStructure } from '../../docs/shared/store';
import { revisionOf } from '../../docs/shared/session';
import type { SourceKind } from './schema';

// Read-only views of Keep notes and Docs documents for the AI picker. Nothing
// here writes another app's documents, and every read lists first, because
// reading a missing name creates an empty local copy.

export type Source = {
  kind: Exclude<SourceKind, 'text'>;
  /** The producer's document name: `keep.note.<id>` or `docs.doc.<id>`. */
  id: string;
  title: string;
  /** Plain text in the form the AI reads it. */
  text: string;
  revision: string;
  edited: number;
  /** Docs sections listed in the document that have not arrived on this device yet. */
  missing: number;
};

/** A Keep note as the AI reads it: title, body, then checklist items. Matches Keep's own hand-off. */
export function noteText(n: Pick<Note, 'body' | 'items'>) {
  return [n.body, ...n.items.map((i) => (i.done ? '[x] ' : '[ ] ') + i.text)]
    .filter((s) => s.trim())
    .join('\n');
}
const fromNote = (n: Note): Source => ({
  kind: 'keep',
  id: n.doc,
  title: n.title.trim() || 'Untitled note',
  text: noteText(n),
  revision: keepRevision(n),
  edited: n.edited || n.created,
  missing: 0,
});

export async function listSources(data: Documents, space: string): Promise<Source[]> {
  const notes = (await listNotes(data, space)).filter((n) => !n.trashed && !n.archived);
  const docs = await listDocuments(data, space).catch(() => []);
  const out = notes.map(fromNote);
  for (const d of docs) {
    const s = await readDocsSource(data, space, 'docs.doc.' + d.id).catch(() => null);
    if (s) out.push(s);
  }
  return out.sort((a, b) => b.edited - a.edited || (a.id < b.id ? -1 : 1));
}

async function readDocsSource(data: Documents, space: string, id: string): Promise<Source | null> {
  const docId = /^docs\.doc\.([a-z0-9]{4,24})$/.exec(id)?.[1];
  if (!docId) return null;
  const st = await readStructure(data, space, docId);
  if (!st.exists || st.meta.trashed) return null;
  const text = st.sections.map((x) => x.text).join('');
  return {
    kind: 'docs',
    id,
    title: displayTitle(st.meta.title),
    text,
    revision: revisionOf(text),
    edited: st.meta.created,
    missing: st.sections.filter((x) => !x.held).length,
  };
}

/** The current version of a source by its document name, or null when it is gone. */
export async function readSource(data: Documents, space: string, id: string): Promise<Source | null> {
  if (id.startsWith(KEEP_PREFIX)) {
    const n = await readNote(data, space, id).catch(() => null);
    return n && !n.trashed ? fromNote(n) : null;
  }
  return readDocsSource(data, space, id);
}

/** Whether a document change can affect a source's text. */
export const isSourceDoc = (doc: string) => doc.startsWith(KEEP_PREFIX) || doc.startsWith('docs.');

export type Selection = Extract<Integration, { type: 'ai.selection' }>;
export const sourceKindOf = (sourceId: string): SourceKind =>
  sourceId.startsWith(KEEP_PREFIX) ? 'keep' : sourceId.startsWith('docs.') ? 'docs' : 'text';

/**
 * Hand-off holder for `ai.selection`. The shell mounts one app at a time, so
 * Keep and Docs publish while AI is closed. A host that wants the hand-off to
 * reach AI calls `holdSelection` from its `onIntegration` listener and opens
 * AI, which takes the held selection when it mounts. In-process only.
 */
const slot = globalThis as { __suiteAiSelection?: Selection | null };
export function holdSelection(event: Integration) {
  if (event.type === 'ai.selection' && typeof event.text === 'string' && event.text.trim())
    slot.__suiteAiSelection = event;
}
export function takeSelection(): Selection | null {
  const held = slot.__suiteAiSelection ?? null;
  slot.__suiteAiSelection = null;
  return held;
}
