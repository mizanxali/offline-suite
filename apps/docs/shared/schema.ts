import { documentId } from '@suite/contracts';

// Document layout (schema version 1)
//
//   docs.doc.<docId>                     one per document
//     map  `meta`   v: int 1, title: text, created: int (ms), trashed: bool
//     map  `order`  <sectionId>: text fractional position
//   docs.section.<docId>.<sectionId>     one per ordered section
//     map  `meta`   v: int 1, doc: text <docId>
//     text `body`   the section's characters, including its trailing newline
//
// The document's text is the concatenation of its section bodies sorted by
// (position, sectionId). Sections keep each SDK document far below the 32 KiB
// group sync blob, and the order map lets a section be inserted between two
// others without a list insert, which the shared Documents API does not have.
// Each field that can be edited on its own has its own key: a rename never
// touches body text and two concurrent renames resolve last-writer-wins.

export const VERSION = 1;
export const DOC_KIND = 'doc';
export const SECTION_KIND = 'section';
export const META = 'meta';
export const ORDER = 'order';
export const BODY = 'body';
export const UNTITLED = 'Untitled document';

/**
 * Split a section once its body passes this many UTF-8 bytes. Group snapshots
 * over 32 KiB do not replicate in the referenced SDK checkout, and a snapshot
 * carries history as well as text, so a section stays at a small fraction of it.
 */
export const SPLIT_TEXT_BYTES = 4 * 1024;
/** Split regardless of text length once the compacted section passes this size. */
export const SPLIT_DOC_BYTES = 16 * 1024;
/** Warn the user when a section is still this large after splitting. */
export const WARN_DOC_BYTES = 24 * 1024;
/** Flush at most about twice a second while typing, per the SDK guidance. */
export const FLUSH_MS = 450;

const ID = /^[a-z0-9]{4,24}$/;

export function newId(size = 12) {
  const alphabet = '0123456789abcdefghijklmnopqrstuvwxyz';
  const bytes = new Uint8Array(size);
  const c = (globalThis as { crypto?: { getRandomValues?(b: Uint8Array): Uint8Array } }).crypto;
  if (c?.getRandomValues) c.getRandomValues(bytes);
  else for (let i = 0; i < size; i++) bytes[i] = Math.floor(Math.random() * 256);
  return Array.from(bytes, (b) => alphabet[b % 36]).join('');
}

export function docName(docId: string) {
  if (!ID.test(docId)) throw Error('Invalid document ID');
  return documentId('docs', DOC_KIND, docId);
}
export function sectionName(docId: string, sectionId: string) {
  if (!ID.test(docId) || !ID.test(sectionId)) throw Error('Invalid section ID');
  return documentId('docs', SECTION_KIND, docId + '.' + sectionId);
}
export const sectionPrefix = (docId: string) => 'docs.section.' + docId + '.';
export function parseDocName(name: string) {
  const m = /^docs\.doc\.([a-z0-9]{4,24})$/.exec(name);
  return m ? m[1] : null;
}

export type SectionRef = { id: string; position: string };
export type DocMeta = { id: string; title: string; created: number; trashed: boolean };

/** Read title and section order from a `docs.doc.*` document's JSON. */
export function parseDocJson(id: string, json: unknown): { meta: DocMeta; order: SectionRef[] } {
  const root = (json && typeof json === 'object' ? json : {}) as Record<string, unknown>;
  const meta = (root[META] && typeof root[META] === 'object' ? root[META] : {}) as Record<
    string,
    unknown
  >;
  const order = (root[ORDER] && typeof root[ORDER] === 'object' ? root[ORDER] : {}) as Record<
    string,
    unknown
  >;
  const sections: SectionRef[] = [];
  for (const [sid, pos] of Object.entries(order))
    if (ID.test(sid) && typeof pos === 'string' && pos) sections.push({ id: sid, position: pos });
  sections.sort((x, y) =>
    x.position < y.position ? -1 : x.position > y.position ? 1 : x.id < y.id ? -1 : 1,
  );
  return {
    meta: {
      id,
      title: typeof meta.title === 'string' ? meta.title : '',
      created: typeof meta.created === 'number' ? meta.created : 0,
      trashed: meta.trashed === true,
    },
    order: sections,
  };
}
