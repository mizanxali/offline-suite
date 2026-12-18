import { hasDoc, listDocsByPrefix, orderBetween, textEdit, type Documents } from '@suite/workspace';
import {
  C,
  FIELDS,
  KINDS,
  LIMITS,
  PREFIX,
  SCHEMA,
  contactDoc,
  digits,
  entryCollections,
  isPeerAddress,
  newId,
  obj,
  parseContact,
  validKey,
  type Avatar,
  type Contact,
  type Field,
  type Kind,
} from './schema';

// Portable contact operations over the shared document API. Every operation
// flushes before returning.
//
// Editing works like a form: the editor keeps the card as it was when editing
// began (`base`) and the user's `draft`. Saving writes only the keys that
// differ from `base`, so a field another device changed meanwhile is left
// alone. That is what lets a name changed on the Mac and a number changed on
// the phone both survive.

const now = () => Date.now();
const int = (value: number) => ({ kind: 'int', value: Math.round(value) }) as const;
const bool = (value: boolean) => ({ kind: 'bool', value }) as const;
const text = (value: string) => ({ kind: 'text', value }) as const;

export type DraftEntry = { id: string; label: string; value: string };
export type Draft = Record<Field, string> & { notes: string } & Record<Kind, DraftEntry[]>;

export const emptyDraft = (): Draft => ({
  given: '',
  family: '',
  company: '',
  title: '',
  notes: '',
  phone: [],
  email: [],
  peer: [],
});
export function toDraft(c: Contact): Draft {
  const strip = (list: Contact[Kind]) => list.map(({ id, label, value }) => ({ id, label, value }));
  return {
    given: c.given,
    family: c.family,
    company: c.company,
    title: c.title,
    notes: c.notes,
    phone: strip(c.phone),
    email: strip(c.email),
    peer: strip(c.peer),
  };
}
export const newEntry = (label = '', value = ''): DraftEntry => ({ id: newId(), label, value });

const one = (v: string, n: number) => Array.from(v.replace(/\s+/g, ' ').trim()).slice(0, n).join('');
/** Trims and caps every field and drops entries without a value. */
export function cleanDraft(d: Draft): Draft {
  const out = { ...d };
  for (const f of FIELDS) out[f] = one(d[f], LIMITS.field);
  out.notes = Array.from(d.notes).slice(0, LIMITS.notes).join('');
  for (const kind of KINDS)
    out[kind] = d[kind]
      .map((e) => ({
        id: e.id,
        label: one(e.label, LIMITS.label),
        value:
          kind === 'peer'
            ? e.value.replace(/\s+/g, '').toLowerCase()
            : one(e.value, LIMITS.value),
      }))
      .filter((e) => e.value);
  return out;
}

export type Problems = Record<string, string>;
/** Per-field problems keyed `card` or `<kind>.<entryId>`. Empty when valid. */
export function validateDraft(draft: Draft): Problems {
  const d = cleanDraft(draft);
  const out: Problems = {};
  const any = FIELDS.some((f) => d[f]) || KINDS.some((k) => d[k].length);
  if (!any) out.card = 'Add a name, phone number, email or device address.';
  for (const kind of KINDS) {
    if (d[kind].length > LIMITS.entries) out[kind] = `Keep to ${LIMITS.entries} entries.`;
    const seen = new Set<string>();
    for (const e of d[kind]) {
      const key = `${kind}.${e.id}`;
      if (kind === 'phone' && digits(e.value).length < 3) out[key] = 'Enter at least three digits.';
      if (kind === 'email' && !/^[^\s@]+@[^\s@]+$/.test(e.value)) out[key] = 'Enter an address like name@example.org.';
      if (kind === 'peer' && !isPeerAddress(e.value))
        out[key] = 'Device addresses start with off1. Copy it from the other device.';
      const norm = kind === 'phone' ? digits(e.value) : e.value.toLowerCase();
      if (seen.has(norm)) out[key] = 'Already on this card.';
      seen.add(norm);
    }
  }
  return out;
}

// ---- Reading ------------------------------------------------------------

// Reading a name this device does not hold creates an empty local copy on the
// real SDK, so check first. A name another device removed refuses reads.
export async function readContact(data: Documents, space: string, doc: string) {
  try {
    if (!(await hasDoc(data, space, doc))) return null;
    return parseContact(doc, await data.docJson(space, doc));
  } catch {
    return null;
  }
}
export async function listContacts(data: Documents, space: string) {
  const docs = await listDocsByPrefix(data, space, PREFIX);
  const all = await Promise.all(docs.map((doc) => readContact(data, space, doc)));
  return all.filter((c): c is Contact => c !== null);
}

// ---- Writing ------------------------------------------------------------

async function stamp(data: Documents, space: string, doc: string) {
  await data.mapSet(space, doc, C.meta, 'edited', int(now()));
}

async function lastKeys(data: Documents, space: string, doc: string) {
  const root = (await hasDoc(data, space, doc)) ? obj(await data.docJson(space, doc)) : {};
  const out = {} as Record<Kind, string | null>;
  for (const kind of KINDS) {
    const keys = Object.values(obj(root[entryCollections(kind).order])).filter(validKey).sort();
    out[kind] = keys.length ? keys[keys.length - 1] : null;
  }
  return out;
}

async function writeEntries(
  data: Documents,
  space: string,
  doc: string,
  base: Draft,
  next: Draft,
) {
  let writes = 0;
  const last = await lastKeys(data, space, doc);
  for (const kind of KINDS) {
    const c = entryCollections(kind);
    const before = new Map(base[kind].map((e) => [e.id, e]));
    const kept = new Set(next[kind].map((e) => e.id));
    for (const e of base[kind])
      if (!kept.has(e.id)) {
        await data.mapSet(space, doc, c.removed, e.id, bool(true));
        writes++;
      }
    for (const e of next[kind]) {
      const b = before.get(e.id);
      if (!b) {
        last[kind] = orderBetween(last[kind], null);
        await data.mapSet(space, doc, c.value, e.id, text(e.value));
        if (e.label) await data.mapSet(space, doc, c.label, e.id, text(e.label));
        await data.mapSet(space, doc, c.order, e.id, text(last[kind]!));
        writes++;
        continue;
      }
      if (b.value !== e.value) {
        await data.mapSet(space, doc, c.value, e.id, text(e.value));
        writes++;
      }
      if (b.label !== e.label) {
        await data.mapSet(space, doc, c.label, e.id, text(e.label));
        writes++;
      }
    }
  }
  return writes;
}

async function writeNotes(data: Documents, space: string, doc: string, base: string, next: string) {
  if (base === next) return 0;
  const current = (await hasDoc(data, space, doc)) ? await data.textValue(space, doc, C.notes) : '';
  const target = current === base ? next : mergeText(base, next, current);
  const { start, remove, insert } = textEdit(current, target);
  if (remove) await data.textDelete(space, doc, C.notes, start, remove);
  if (insert) await data.textInsert(space, doc, C.notes, start, insert);
  return remove || insert ? 1 : 0;
}

/** Creates a card from a draft. Returns its document name. */
export async function createContact(
  data: Documents,
  space: string,
  draft: Draft,
  id = newId(),
) {
  const doc = contactDoc(id);
  const d = cleanDraft(draft);
  const t = now();
  await data.createDoc(space, doc);
  await data.mapSet(space, doc, C.meta, 'v', int(SCHEMA));
  await data.mapSet(space, doc, C.meta, 'created', int(t));
  await data.mapSet(space, doc, C.meta, 'edited', int(t));
  for (const f of FIELDS) if (d[f]) await data.mapSet(space, doc, C.fields, f, text(d[f]));
  await writeNotes(data, space, doc, '', d.notes);
  await writeEntries(data, space, doc, emptyDraft(), d);
  await data.flush(space, doc);
  return doc;
}

/**
 * Saves the user's edits from `base` (the card when editing began) to `next`.
 * Only differing keys are written. Notes merge with any concurrent edit.
 * Returns how many fields changed; nothing is written when it is 0.
 */
export async function saveContact(
  data: Documents,
  space: string,
  doc: string,
  base: Draft,
  next: Draft,
) {
  const b = cleanDraft(base);
  const n = cleanDraft(next);
  let writes = 0;
  for (const f of FIELDS)
    if (b[f] !== n[f]) {
      await data.mapSet(space, doc, C.fields, f, text(n[f]));
      writes++;
    }
  writes += await writeNotes(data, space, doc, b.notes, n.notes);
  writes += await writeEntries(data, space, doc, b, n);
  if (!writes) return 0;
  await stamp(data, space, doc);
  await data.flush(space, doc);
  return writes;
}

async function setMeta(
  data: Documents,
  space: string,
  doc: string,
  key: string,
  value: ReturnType<typeof bool | typeof text>,
) {
  await data.mapSet(space, doc, C.meta, key, value);
  await stamp(data, space, doc);
  await data.flush(space, doc);
}
export const setStarred = (data: Documents, space: string, doc: string, starred: boolean) =>
  setMeta(data, space, doc, 'starred', bool(starred));
// Trash is a field rather than a removal so it can be restored and a
// concurrent edit on another device cannot quietly undo it.
export const setTrashed = (data: Documents, space: string, doc: string, trashed: boolean) =>
  setMeta(data, space, doc, 'trashed', bool(trashed));
/** Sets or clears the avatar reference. The bytes live in `workspace.files`. */
export const setAvatar = (data: Documents, space: string, doc: string, avatar: Avatar | null) =>
  setMeta(
    data,
    space,
    doc,
    'avatar',
    text(
      avatar
        ? JSON.stringify({ hash: avatar.hash, size: avatar.size, mime: avatar.mime, holder: avatar.holder })
        : '',
    ),
  );
/** Removes the card from every replica. A concurrent edit elsewhere revives it. */
export const deleteForever = (data: Documents, space: string, doc: string) =>
  data.removeDoc(space, doc);

// ---- Merging an open editor with changes from other devices -------------

type Edit = { start: number; remove: number; insert: string };
/** Maps a local edit's range through a concurrent remote edit of the same base. */
export function rebase(local: Edit, remote: Edit) {
  const added = Array.from(remote.insert).length;
  const end = remote.start + remote.remove;
  const map = (p: number) =>
    p <= remote.start ? p : p >= end ? p + added - remote.remove : remote.start + added;
  const start = map(local.start);
  return { start, remove: Math.max(0, map(local.start + local.remove) - start) };
}
/** Three-way character merge: my edit of `base` applied on top of theirs. */
export function mergeText(base: string, mine: string, theirs: string) {
  if (mine === base) return theirs;
  if (theirs === base) return mine;
  const local = textEdit(base, mine);
  const { start, remove } = rebase(local, textEdit(base, theirs));
  const chars = Array.from(theirs);
  chars.splice(start, remove, local.insert);
  return chars.join('');
}

/**
 * Moves an open draft onto a newer stored card. Fields the user has not
 * touched take the stored value; touched fields keep the user's value.
 * `conflicts` names fields where both sides changed to different values (the
 * user's value will win on save). An entry another device removed while the
 * user edited it comes back as a new entry, so the edit is not lost.
 */
export function rebaseDraft(base: Draft, draft: Draft, current: Draft) {
  const out = { ...draft } as Draft;
  const conflicts: string[] = [];
  for (const f of FIELDS) {
    if (draft[f] === base[f]) out[f] = current[f];
    else if (current[f] !== base[f] && current[f] !== draft[f]) conflicts.push(f);
  }
  out.notes = mergeText(base.notes, draft.notes, current.notes);
  for (const kind of KINDS) {
    const before = new Map(base[kind].map((e) => [e.id, e]));
    const now = new Map(current[kind].map((e) => [e.id, e]));
    const mine = new Set(draft[kind].map((e) => e.id));
    const list: DraftEntry[] = [];
    for (const e of draft[kind]) {
      const b = before.get(e.id);
      const c = now.get(e.id);
      if (!b) {
        list.push(e);
        continue;
      }
      const changed = e.value !== b.value || e.label !== b.label;
      if (!c) {
        if (changed) {
          list.push({ ...e, id: newId() });
          conflicts.push(kind);
        }
        continue;
      }
      if (e.value !== b.value && c.value !== b.value && c.value !== e.value) conflicts.push(kind);
      list.push({
        id: e.id,
        value: e.value === b.value ? c.value : e.value,
        label: e.label === b.label ? c.label : e.label,
      });
    }
    for (const c of current[kind]) if (!before.has(c.id) && !mine.has(c.id)) list.push(c);
    out[kind] = list;
  }
  return { draft: out, conflicts: [...new Set(conflicts)] };
}

export const sameDraft = (a: Draft, b: Draft) =>
  JSON.stringify(cleanDraft(a)) === JSON.stringify(cleanDraft(b));
