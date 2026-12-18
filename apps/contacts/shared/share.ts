import { inboxPolicies } from '@suite/contracts';
import { hasDoc, listDocsByPrefix, type Documents, type EngineEvent, type Workspace } from '@suite/workspace';
import { createContact, emptyDraft, newEntry, validateDraft, type Draft } from './contacts';
import { FIELDS, KINDS, LIMITS, contactDoc, newId, obj, validId, type Contact, type Field, type Kind } from './schema';

// Sharing one card with another person. Cards live in the personal space,
// which only the user's own linked devices hold. Nothing leaves it unless the
// user picks a recipient and confirms exactly which parts go. The card travels
// as an encrypted SDK message; notes and the avatar never do.
//
// Message (JSON in `content`):
//   { v: 1, app: 'contacts', type: 'contacts.card', id, card }
//   card: { given, family, company, title, phone, email, peer }
//         where each kind is [{ label, value }]

export type SharedEntry = { label: string; value: string };
export type SharedCard = Record<Field, string> & Record<Kind, SharedEntry[]>;
export type CardMessage = { v: 1; app: 'contacts'; type: 'contacts.card'; id: string; card: SharedCard };
export type Include = Record<Kind, boolean>;
/** A card received from another device, held until the user saves or dismisses it. */
export type Received = { id: string; messageId: string; from: string; at: number; card: SharedCard };

export const MAX_MESSAGE = 16 * 1024;

export function cardFor(c: Contact, include: Include = { phone: true, email: true, peer: true }): SharedCard {
  const pick = (kind: Kind) =>
    include[kind] ? c[kind].map(({ label, value }) => ({ label, value })) : [];
  return {
    given: c.given,
    family: c.family,
    company: c.company,
    title: c.title,
    phone: pick('phone'),
    email: pick('email'),
    peer: pick('peer'),
  };
}

export function encodeCard(card: SharedCard, id = newId()) {
  const message: CardMessage = { v: 1, app: 'contacts', type: 'contacts.card', id, card };
  return JSON.stringify(message);
}

const fits = (v: unknown, n: number): v is string => typeof v === 'string' && Array.from(v).length <= n;
/** Validates a received message. Null for anything that is not a well-formed card. */
export function parseCardMessage(content: unknown): CardMessage | null {
  if (typeof content !== 'string' || content.length > MAX_MESSAGE) return null;
  let m: Record<string, unknown>;
  try {
    m = obj(JSON.parse(content));
  } catch {
    return null;
  }
  if (m.v !== 1 || m.app !== 'contacts' || m.type !== 'contacts.card' || !validId(m.id)) return null;
  const raw = obj(m.card);
  const card = {} as SharedCard;
  for (const f of FIELDS) {
    const v = raw[f] ?? '';
    if (!fits(v, LIMITS.field)) return null;
    card[f] = v;
  }
  for (const kind of KINDS) {
    const list = raw[kind] ?? [];
    if (!Array.isArray(list) || list.length > LIMITS.entries) return null;
    card[kind] = [];
    for (const item of list) {
      const e = obj(item);
      if (!fits(e.label ?? '', LIMITS.label) || !fits(e.value, LIMITS.value)) return null;
      card[kind].push({ label: (e.label as string | undefined) ?? '', value: e.value });
    }
  }
  const draft = toDraftFrom(card);
  if (Object.keys(validateDraft(draft)).length) return null;
  return { v: 1, app: 'contacts', type: 'contacts.card', id: m.id, card };
}

function toDraftFrom(card: SharedCard): Draft {
  const d = emptyDraft();
  for (const f of FIELDS) d[f] = card[f];
  for (const kind of KINDS) d[kind] = card[kind].map((e) => newEntry(e.label, e.value));
  return d;
}

/** A received card from a `message_received` event, or null when it is not one. */
export function receivedFrom(e: EngineEvent): Received | null {
  if (e.type !== 'message_received' || typeof e.sender !== 'string') return null;
  const m = parseCardMessage(e.content);
  if (!m) return null;
  return {
    id: m.id,
    messageId: typeof e.message_id === 'string' ? e.message_id : m.id,
    from: e.sender,
    at: typeof e.timestamp === 'number' ? e.timestamp : Date.now(),
    card: m.card,
  };
}

/** Sends a card to one peer address. Returns the SDK message ID. */
export function sendCard(w: Pick<Workspace, 'send'>, peer: string, card: SharedCard) {
  return w.send(peer, encodeCard(card));
}

/** The card a received share is saved as. Saving the same share twice keeps one card. */
export const receivedDoc = (r: Pick<Received, 'id'>) => contactDoc('r-' + r.id.slice(0, 60));

/** Saves a received card into the personal space. Idempotent per share ID. */
export async function saveReceived(data: Documents, space: string, r: Received) {
  const doc = receivedDoc(r);
  if (await hasDoc(data, space, doc)) return doc;
  return createContact(data, space, toDraftFrom(r.card), doc.slice('contacts.card.'.length));
}

// ---- Received cards waiting for a decision -----------------------------------
//
// A shared card reaches Contacts through the workspace inbox (`onMessage` with
// `CONTACTS_INBOX`), so one that arrives while Contacts is closed is held by
// the workspace and handed over when Contacts opens. Contacts then keeps it,
// until the user saves or dismisses it, in its own device-local space: a space
// name that is neither a peer address nor a group ID never leaves the device,
// so pending cards are not copied to linked devices and survive restarts.

/** Contacts' opt-in to the workspace inbox: shared cards only. */
export const CONTACTS_INBOX = inboxPolicies.contacts;
export const RECEIVED_SPACE = 'contacts.local';
const PENDING_PREFIX = 'contacts.received.';
/** Most received cards kept waiting for a decision. The oldest is dropped first. */
export const MAX_PENDING = 50;
const pendingDoc = (id: string) => PENDING_PREFIX + id;

function parseReceived(json: string): Received | null {
  try {
    const r = obj(JSON.parse(json));
    if (!validId(r.id) || typeof r.from !== 'string' || typeof r.messageId !== 'string') return null;
    if (typeof r.at !== 'number' || !Number.isFinite(r.at)) return null;
    // The stored card passes the same validation as one arriving on the wire.
    const m = parseCardMessage(encodeCard(r.card as SharedCard, r.id));
    return m ? { id: m.id, messageId: r.messageId, from: r.from, at: r.at, card: m.card } : null;
  } catch {
    return null;
  }
}

/** Received cards waiting on this device, oldest first. */
export async function listReceived(data: Documents): Promise<Received[]> {
  const out: Received[] = [];
  for (const doc of await listDocsByPrefix(data, RECEIVED_SPACE, PENDING_PREFIX)) {
    const v = await data.mapGet(RECEIVED_SPACE, doc, 'm', 'json');
    const r = v?.kind === 'text' ? parseReceived(v.value) : null;
    if (r) out.push(r);
  }
  return out.sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : 1));
}

/** Keeps a received card on this device until it is saved or dismissed. One per share ID. */
export async function keepReceived(data: Documents, r: Received) {
  const doc = pendingDoc(r.id);
  if (!(await hasDoc(data, RECEIVED_SPACE, doc))) {
    await data.mapSet(RECEIVED_SPACE, doc, 'm', 'json', { kind: 'text', value: JSON.stringify(r) });
    await data.flush(RECEIVED_SPACE, doc);
  }
  const all = await listReceived(data);
  for (const old of all.slice(0, Math.max(0, all.length - MAX_PENDING))) await dropReceived(data, old.id);
}

/** Forgets a received card after it was saved or dismissed. */
export async function dropReceived(data: Documents, id: string) {
  if (await hasDoc(data, RECEIVED_SPACE, pendingDoc(id))) await data.deleteDoc(RECEIVED_SPACE, pendingDoc(id));
}
