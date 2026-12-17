import { orderBetween, type Documents } from '@suite/workspace';
import {
  BODY,
  META,
  ORDER,
  UNTITLED,
  VERSION,
  docName,
  newId,
  parseDocJson,
  parseDocName,
  sectionName,
  type DocMeta,
  type SectionRef,
} from './schema';

export type Section = SectionRef & { text: string; held: boolean };
export type Structure = { meta: DocMeta; sections: Section[]; exists: boolean };

export const displayTitle = (title: string) => title.trim() || UNTITLED;

/** Every document in the space that is not in the trash, newest first. */
export async function listDocuments(data: Documents, space: string): Promise<DocMeta[]> {
  const names = await data.listDocs(space);
  const out: DocMeta[] = [];
  for (const name of names) {
    const id = parseDocName(name);
    if (!id) continue;
    const { meta } = parseDocJson(id, await data.docJson(space, name));
    if (!meta.trashed) out.push(meta);
  }
  return out.sort((a, b) => b.created - a.created || (a.id < b.id ? -1 : 1));
}

/** Create a section document with its schema record. Text is inserted by the caller. */
export async function createSection(
  data: Documents,
  space: string,
  docId: string,
  sectionId: string,
  position: string,
  text = '',
) {
  const name = sectionName(docId, sectionId);
  await data.createDoc(space, name);
  await data.mapSet(space, name, META, 'v', { kind: 'int', value: VERSION });
  await data.mapSet(space, name, META, 'doc', { kind: 'text', value: docId });
  if (text) await data.textInsert(space, name, BODY, 0, text);
  await data.mapSet(space, docName(docId), ORDER, sectionId, { kind: 'text', value: position });
}

export async function createDocument(data: Documents, space: string, title = '', now = Date.now()) {
  const id = newId();
  const name = docName(id);
  await data.createDoc(space, name);
  await data.mapSet(space, name, META, 'v', { kind: 'int', value: VERSION });
  await data.mapSet(space, name, META, 'title', { kind: 'text', value: title });
  await data.mapSet(space, name, META, 'created', { kind: 'int', value: now });
  await data.mapSet(space, name, META, 'trashed', { kind: 'bool', value: false });
  const section = newId(8);
  await createSection(data, space, id, section, orderBetween(null, null));
  await data.flush(space, sectionName(id, section));
  await data.flush(space, name);
  return id;
}

export async function renameDocument(data: Documents, space: string, id: string, title: string) {
  await data.mapSet(space, docName(id), META, 'title', { kind: 'text', value: title });
  await data.flush(space, docName(id));
}

/**
 * Move a document to the trash. This is a field, not `removeDoc`: a removal
 * can be revived by a concurrent edit and a removed name cannot be reopened,
 * so the replicated flag keeps both devices in agreement.
 */
export async function trashDocument(data: Documents, space: string, id: string, trashed = true) {
  await data.mapSet(space, docName(id), META, 'trashed', { kind: 'bool', value: trashed });
  await data.flush(space, docName(id));
}

/**
 * Read a document's title, ordered sections and their text. A section listed
 * in the order map whose document has not arrived yet reads as empty and is
 * marked `held: false`, so the view can say it is still waiting.
 */
export async function readStructure(data: Documents, space: string, id: string): Promise<Structure> {
  const names = new Set(await data.listDocs(space));
  const name = docName(id);
  const { meta, order } = parseDocJson(id, names.has(name) ? await data.docJson(space, name) : {});
  const sections: Section[] = [];
  for (const ref of order) {
    const sname = sectionName(id, ref.id);
    const held = names.has(sname);
    sections.push({ ...ref, held, text: held ? await data.textValue(space, sname, BODY) : '' });
  }
  return { meta, sections, exists: names.has(name) };
}

/** The whole text of a document, for list previews, export and tests. */
export async function readText(data: Documents, space: string, id: string) {
  return (await readStructure(data, space, id)).sections.map((s) => s.text).join('');
}
