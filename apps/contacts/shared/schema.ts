import { documentId } from '@suite/contracts';

// Document layout for one contact card, `contacts.card.<id>`, schema version 1.
// This file imports only `@suite/contracts`, so other apps can import the
// reader in `export.ts`, which builds on it.
//
// Every field a person edits on its own has its own key, so the SDK's
// per-key last-writer-wins maps keep concurrent edits from different devices:
// a new name from the Mac and a new number from the phone both survive.
//
//   map  meta            v (int), created / edited (int ms), starred / trashed (bool),
//                        avatar (text: JSON {hash,size,mime,holder} or ''). The avatar
//                        is one key so a concurrent change replaces it as a unit.
//   map  fields          given / family / company / title (text), one key each
//   text notes           private notes, merged at character level
//   map  <kind>_value    <entryId> -> text   for kind phone, email, peer
//   map  <kind>_label    <entryId> -> text   ('mobile', 'work', 'iPhone', …)
//   map  <kind>_order    <entryId> -> text   orderBetween key; ties break by entry ID
//   map  <kind>_removed  <entryId> -> true   tombstone, so a concurrent edit cannot
//                                            half-revive a removed number
//
// `peer` entries are Offline Protocol peer addresses (`off1…`). A collection
// name has one type for the life of a document.
export const SCHEMA = 1;
export const PREFIX = 'contacts.card.';
export const C = { meta: 'meta', fields: 'fields', notes: 'notes' } as const;
export const KINDS = ['phone', 'email', 'peer'] as const;
export type Kind = (typeof KINDS)[number];
export const FIELDS = ['given', 'family', 'company', 'title'] as const;
export type Field = (typeof FIELDS)[number];
export const entryCollections = (kind: Kind) => ({
  value: `${kind}_value`,
  label: `${kind}_label`,
  order: `${kind}_order`,
  removed: `${kind}_removed`,
});

export const LIMITS = { field: 200, notes: 4000, label: 40, value: 200, entries: 20 } as const;
/** Avatars are downscaled before saving, so they always travel over the personal space. */
export const AVATAR_MAX = 192 * 1024;
export const AVATAR_EDGE = 256;

export const defaultLabels: Record<Kind, string[]> = {
  phone: ['mobile', 'home', 'work', 'other'],
  email: ['home', 'work', 'other'],
  peer: ['iPhone', 'Mac', 'browser', 'other'],
};
export const kindNames: Record<Kind, { one: string; many: string }> = {
  phone: { one: 'phone', many: 'Phone numbers' },
  email: { one: 'email', many: 'Email addresses' },
  peer: { one: 'device address', many: 'Device addresses' },
};

export type Entry = { id: string; label: string; value: string; order: string };
export type Avatar = { hash: string; size: number; mime: string; holder: string };
export type Contact = {
  id: string;
  doc: string;
  version: number;
  given: string;
  family: string;
  company: string;
  title: string;
  notes: string;
  phone: Entry[];
  email: Entry[];
  peer: Entry[];
  starred: boolean;
  trashed: boolean;
  created: number;
  edited: number;
  avatar: Avatar | null;
  displayName: string;
};

export const contactDoc = (id: string) => documentId('contacts', 'card', id);
export const contactId = (doc: string) =>
  doc.startsWith(PREFIX) && doc.length > PREFIX.length ? doc.slice(PREFIX.length) : null;

// Hermes lacks crypto.randomUUID, so use time plus randomness. IDs only need
// to be unique and stable.
export function newId() {
  const rand = Array.from({ length: 8 }, () => Math.floor(Math.random() * 36).toString(36));
  return Date.now().toString(36) + '-' + rand.join('');
}
export const validId = (id: unknown): id is string =>
  typeof id === 'string' && /^[a-z0-9][a-z0-9-]{2,63}$/.test(id);

type Json = Record<string, unknown>;
export const obj = (v: unknown): Json =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {};
const num = (v: unknown, d = 0) => (typeof v === 'number' && Number.isFinite(v) ? v : d);
const str = (v: unknown) => (typeof v === 'string' ? v : '');
const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
export const validKey = (v: unknown): v is string =>
  typeof v === 'string' && /^[0-9A-Za-z]+$/.test(v) && !v.endsWith('0');
// Entries with a key first, by (key, id); entries without one after, by id.
export const byOrder = (a: Entry, b: Entry) =>
  (a.order ? (b.order ? cmp(a.order, b.order) : -1) : b.order ? 1 : 0) || cmp(a.id, b.id);

/** Offline Protocol peer addresses look like `off1` followed by lowercase bech32 text. */
export const isPeerAddress = (v: string) => /^off1[0-9a-z]{20,100}$/.test(v);
export const digits = (v: string) => v.replace(/\D/g, '');
export function shortAddress(address: string) {
  return address.length > 16 ? address.slice(0, 8) + '…' + address.slice(-5) : address;
}

export function parseAvatar(v: unknown): Avatar | null {
  if (typeof v !== 'string' || !v) return null;
  try {
    const a = obj(JSON.parse(v));
    if (
      typeof a.hash === 'string' &&
      /^[0-9a-f]{64}$/.test(a.hash) &&
      typeof a.size === 'number' &&
      Number.isSafeInteger(a.size) &&
      a.size > 0 &&
      a.size <= AVATAR_MAX &&
      typeof a.mime === 'string' &&
      a.mime.startsWith('image/') &&
      typeof a.holder === 'string' &&
      a.holder
    )
      return { hash: a.hash, size: a.size, mime: a.mime, holder: a.holder };
  } catch {
    // An unreadable avatar shows initials instead.
  }
  return null;
}

function entries(root: Json, kind: Kind): Entry[] {
  const c = entryCollections(kind);
  const value = obj(root[c.value]);
  const label = obj(root[c.label]);
  const order = obj(root[c.order]);
  const removed = obj(root[c.removed]);
  const out: Entry[] = [];
  for (const [id, v] of Object.entries(value)) {
    if (typeof v !== 'string' || !v || removed[id] === true) continue;
    const key = order[id];
    out.push({ id, value: v, label: str(label[id]), order: validKey(key) ? key : '' });
  }
  return out.sort(byOrder);
}

export function displayName(c: Pick<Contact, Field | 'email' | 'phone' | 'peer'>) {
  const name = [c.given.trim(), c.family.trim()].filter(Boolean).join(' ');
  return (
    name ||
    c.company.trim() ||
    c.email[0]?.value ||
    c.phone[0]?.value ||
    (c.peer[0] ? 'Device ' + shortAddress(c.peer[0].value) : '') ||
    'Unnamed contact'
  );
}

export function initials(name: string) {
  const parts = name.split(/\s+/).filter((w) => /\p{L}/u.test(w));
  const letters = parts.slice(0, 2).map((w) => Array.from(w.replace(/^[^\p{L}]+/u, ''))[0] ?? '');
  return letters.join('').toUpperCase() || '?';
}

/**
 * Reads `docJson` output. Missing or odd fields fall back to defaults so a
 * partially replicated or newer card still renders.
 */
export function parseContact(doc: string, json: unknown): Contact | null {
  const id = contactId(doc);
  if (!id) return null;
  const root = obj(json);
  const meta = obj(root[C.meta]);
  const fields = obj(root[C.fields]);
  const base = {
    given: str(fields.given),
    family: str(fields.family),
    company: str(fields.company),
    title: str(fields.title),
    phone: entries(root, 'phone'),
    email: entries(root, 'email'),
    peer: entries(root, 'peer'),
  };
  return {
    id,
    doc,
    version: num(meta.v, SCHEMA),
    ...base,
    notes: str(root[C.notes]),
    starred: meta.starred === true,
    trashed: meta.trashed === true,
    created: num(meta.created),
    edited: num(meta.edited),
    avatar: parseAvatar(meta.avatar),
    displayName: displayName(base),
  };
}

export function sortContacts(list: Contact[]) {
  return [...list].sort(
    (a, b) =>
      a.displayName.localeCompare(b.displayName, undefined, { sensitivity: 'base' }) ||
      cmp(a.id, b.id),
  );
}

export type View = 'all' | 'starred' | 'trash';
/**
 * Local search over the records this device holds. Every word must match
 * some field. A query with three or more digits also matches phone numbers
 * ignoring spaces and punctuation.
 */
export function matches(c: Contact, query: string) {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return true;
  const hay = [
    c.displayName,
    c.given,
    c.family,
    c.company,
    c.title,
    c.notes,
    ...c.email.map((e) => e.value),
    ...c.phone.map((e) => e.value),
    ...c.peer.map((e) => e.value + ' ' + e.label),
  ]
    .join('\n')
    .toLowerCase();
  const phones = c.phone.map((e) => digits(e.value));
  return words.every((w) => {
    if (hay.includes(w)) return true;
    const d = digits(w);
    return d.length >= 3 && d.length === w.replace(/[\s()+.-]/g, '').length && phones.some((p) => p.includes(d));
  });
}
export function filterContacts(list: Contact[], view: View, query = '') {
  return sortContacts(list).filter(
    (c) =>
      (view === 'trash' ? c.trashed : !c.trashed) &&
      (view !== 'starred' || c.starred) &&
      matches(c, query),
  );
}

/** Groups a sorted list under first letters for the list headers. */
export function letterOf(c: Contact) {
  const first = Array.from(c.displayName.trim())[0] ?? '#';
  return /\p{L}/u.test(first) ? first.toLocaleUpperCase() : '#';
}

/** A stable soft background for an initials avatar, from the contact ID. */
export function tint(id: string) {
  let h = 0;
  for (const ch of id) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return `hsl(${h % 360}, 45%, 86%)`;
}
