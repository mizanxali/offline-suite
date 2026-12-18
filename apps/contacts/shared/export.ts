import type { Integration } from '@suite/contracts';
import { hasDoc, listDocsByPrefix, type Documents, type Workspace } from '@suite/workspace';
import {
  PREFIX,
  contactDoc,
  parseContact,
  shortAddress,
  sortContacts,
  matches,
  validId,
  type Avatar,
  type Contact,
} from './schema';

// The Contacts producer interface for Chat, Mail, Meet and Calendar.
//
// Consumers import this file (and through it `schema.ts`). Between them they
// import only `@suite/workspace` and `@suite/contracts`. Everything here reads;
// nothing writes a Contacts document, and nothing reads a document it has not
// listed, because reading a missing name creates an empty local copy.
//
// A consumer stores the contact ID and the chosen peer address from a
// `contacts.selected` event. Names are display text: two cards can share one,
// so never look a contact up by name. Re-read the card by ID with
// `readContactChoice` or `resolveSelection` to show its current name.

export type ContactSelected = Extract<Integration, { type: 'contacts.selected' }>;
export type ContactAddress = { id: string; label: string; address: string };
export type ContactChoice = {
  /** Stable contact ID, the `id` of `contacts.selected`. */
  id: string;
  doc: string;
  displayName: string;
  /**
   * A second line that tells this card apart: company, then an email or phone
   * number. When two cards share a name and that line, it also carries a short
   * device address or a card number.
   */
  detail: string;
  /** Peer addresses in the card's order. The first is the default. */
  addresses: ContactAddress[];
  emails: string[];
  phones: string[];
  starred: boolean;
  avatar: Avatar | null;
};

/** The picker view of a parsed card (the Contacts app uses it for its own hand-off button). */
export function choiceFromContact(c: Contact): ContactChoice {
  return {
    id: c.id,
    doc: c.doc,
    displayName: c.displayName,
    detail: [c.company, c.email[0]?.value ?? c.phone[0]?.value].filter(Boolean).join(' · '),
    addresses: c.peer.map((e) => ({ id: e.id, label: e.label, address: e.value })),
    emails: c.email.map((e) => e.value),
    phones: c.phone.map((e) => e.value),
    starred: c.starred,
    avatar: c.avatar,
  };
}

/**
 * Makes `detail` tell apart cards that share a display name. Cards with the
 * same name and detail get a short device address, or failing that the end of
 * their ID, appended.
 */
export function disambiguate(choices: ContactChoice[]) {
  const groups = new Map<string, ContactChoice[]>();
  for (const c of choices) {
    const key = c.displayName.trim().toLowerCase();
    groups.set(key, [...(groups.get(key) ?? []), c]);
  }
  return choices.map((c) => {
    const same = groups.get(c.displayName.trim().toLowerCase())!;
    if (same.length < 2) return c;
    const twins = same.filter((o) => o.detail === c.detail).length > 1;
    if (!twins && c.detail) return c;
    const tag = c.addresses[0] ? 'device ' + shortAddress(c.addresses[0].address) : 'card ' + c.id.slice(-4);
    return { ...c, detail: [c.detail, tag].filter(Boolean).join(' · ') };
  });
}

async function readCard(data: Documents, space: string, doc: string) {
  try {
    if (!(await hasDoc(data, space, doc))) return null;
    const c = parseContact(doc, await data.docJson(space, doc));
    return c && !c.trashed ? c : null;
  } catch {
    // A name another device removed refuses reads.
    return null;
  }
}

/**
 * Cards this device holds, sorted by name, trashed cards excluded. `query`
 * uses the same local search as the Contacts app. With `requireAddress`, only
 * cards with at least one peer address (needed for Chat, Meet and protocol
 * Mail) are returned.
 */
export async function listContactChoices(
  data: Documents,
  space: string,
  options: { query?: string; requireAddress?: boolean } = {},
) {
  const docs = await listDocsByPrefix(data, space, PREFIX);
  const cards = (await Promise.all(docs.map((doc) => readCard(data, space, doc)))).filter(
    (c): c is Contact => c !== null && (!options.query || matches(c, options.query)),
  );
  const choices = disambiguate(sortContacts(cards).map(choiceFromContact));
  return options.requireAddress ? choices.filter((c) => c.addresses.length) : choices;
}

/** One card by its stable ID, or null when absent, trashed or unreadable. */
export async function readContactChoice(data: Documents, space: string, id: string) {
  if (!validId(id)) return null;
  const card = await readCard(data, space, contactDoc(id));
  return card ? choiceFromContact(card) : null;
}

/**
 * The `contacts.selected` event for a card and one of its peer addresses (by
 * entry ID, default the first). Null when the card has no such address.
 */
export function selectionFor(choice: ContactChoice, addressId?: string): ContactSelected | null {
  const a = addressId ? choice.addresses.find((x) => x.id === addressId) : choice.addresses[0];
  if (!a) return null;
  return { v: 1, type: 'contacts.selected', id: choice.id, displayName: choice.displayName, address: a.address };
}

/**
 * Re-reads a stored selection by contact ID. Returns the current display name
 * and `addressOnCard: false` when the card no longer lists the stored
 * address (keep using it, or ask the user to choose again). Null when the
 * card is gone or trashed.
 */
export async function resolveSelection(data: Documents, space: string, id: string, address: string) {
  const choice = await readContactChoice(data, space, id);
  if (!choice) return null;
  const event: ContactSelected = { v: 1, type: 'contacts.selected', id, displayName: choice.displayName, address };
  return { event, choice, addressOnCard: choice.addresses.some((a) => a.address === address) };
}

/**
 * Cards that list `address`, for showing who a message or call came from.
 * More than one card can list the same device. Sorted by name.
 */
export async function contactsForAddress(data: Documents, space: string, address: string) {
  const all = await listContactChoices(data, space, { requireAddress: true });
  return all.filter((c) => c.addresses.some((a) => a.address === address));
}

/**
 * Hands a chosen contact to whichever app is listening in this process, and
 * returns the event. Call it only on an explicit user choice: the event
 * carries the contact's name and address.
 */
export function publishSelection(workspace: Pick<Workspace, 'publish'>, choice: ContactChoice, addressId?: string) {
  const event = selectionFor(choice, addressId);
  if (event) workspace.publish(event);
  return event;
}

/** Validates a `contacts.selected` event received from `onIntegration`. */
export function isContactSelected(e: unknown): e is ContactSelected {
  const o = e as Record<string, unknown> | null;
  return (
    !!o &&
    o.v === 1 &&
    o.type === 'contacts.selected' &&
    validId(o.id) &&
    typeof o.displayName === 'string' &&
    typeof o.address === 'string' &&
    o.address.length > 0
  );
}
