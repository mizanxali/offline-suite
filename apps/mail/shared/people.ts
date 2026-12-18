import type { Integration } from '@suite/contracts';
import type { ContactChoice, ContactSelected } from '../../contacts/shared/export';
import { cleanLine, isExample, validAddress, type Letter, type Recipient } from './schema';

// Recipients. Contacts owns people; Mail never writes Contacts' documents.
// Mail takes a person from the `contacts.selected` contract (contact ID,
// display name and the selected peer address) through Contacts' embedded
// picker, from people it has already exchanged letters with, or from an
// address typed by hand. Cards are read only through Contacts' published
// reader (`apps/contacts/shared/export.ts`). Recipients are keyed by device
// address and store the contact ID, never a name lookup, so two contacts with
// the same name stay separate and are always shown with something that tells
// them apart.

/**
 * Labelled example contacts, shown only while no contact card has a device
 * address, and used by tests. They cannot receive letters; Send says so.
 */
export const EXAMPLE_CONTACTS: Recipient[] = [
  { contact: 'example:sam-studio', name: 'Sam Rivera', address: 'off1samstudio0example00000000000studio' },
  { contact: 'example:sam-workshop', name: 'Sam Rivera', address: 'off1samworkshop0example00000000workshop' },
  { contact: 'example:ada', name: 'Ada Okafor', address: 'off1adaokafor0example0000000000000okafor' },
];

export function shortAddress(address: string) {
  return address.length > 16 ? address.slice(0, 9) + '…' + address.slice(-5) : address;
}

/** A recipient from the Contacts contract, or null when the event cannot address a letter. */
export function fromContact(event: Integration | ContactSelected): Recipient | null {
  if (event.type !== 'contacts.selected' || event.v !== 1) return null;
  if (!validAddress(event.address) || typeof event.id !== 'string' || !event.id) return null;
  return {
    address: event.address,
    name: cleanLine(event.displayName) || 'Unnamed',
    contact: event.id.slice(0, 120),
  };
}

/** A recipient typed by hand. Throws a plain-language message when the address is wrong. */
export function fromTyped(address: string, name: string): Recipient {
  const a = address.trim().toLowerCase();
  if (!validAddress(a))
    throw Error('That is not a device address. Copy it from the other person’s Devices screen: it starts with off1.');
  return { address: a, name: cleanLine(name) || shortAddress(a), contact: '' };
}

/**
 * People this person has exchanged letters with, newest first, one per
 * address. A derived view: it is rebuilt from letters and never stored.
 */
export function correspondents(letters: Letter[], me: string): Recipient[] {
  const seen = new Map<string, { r: Recipient; at: number }>();
  const note = (r: Recipient, at: number) => {
    if (r.address === me || isExample(r) || !validAddress(r.address)) return;
    const prev = seen.get(r.address);
    if (!prev || prev.at < at) seen.set(r.address, { r: { ...r, contact: r.contact || prev?.r.contact || '' }, at });
  };
  for (const l of letters) {
    if (l.box === 'inbox') note({ address: l.from, name: l.fromName, contact: '' }, l.sentAt);
    else l.to.forEach((r) => note(r, l.sentAt));
  }
  return [...seen.values()].sort((a, b) => b.at - a.at).map((x) => x.r);
}

/**
 * The second line for each person in a list: the short address, plus the
 * contact ID when two people in the list share a name. Never empty, so two
 * people can always be told apart.
 */
export function detail(r: Recipient, list: Recipient[]) {
  const twins = list.filter((x) => x.name.toLowerCase() === r.name.toLowerCase() && x.address !== r.address);
  const short = shortAddress(r.address);
  // Show the whole address if a namesake's short form looks the same.
  const parts = [twins.some((x) => shortAddress(x.address) === short) ? r.address : short];
  if (twins.length) parts.push(r.contact ? `contact ${r.contact.replace(/^example:/, '')}` : 'typed by hand');
  if (isExample(r)) parts.push('Example, not a real device');
  return parts.join(' · ');
}

/** Merges recipient sources for a picker, one entry per address, in order. */
export function pickerList(...sources: Recipient[][]) {
  const out = new Map<string, Recipient>();
  for (const list of sources) for (const r of list) if (!out.has(r.address)) out.set(r.address, r);
  return [...out.values()];
}

// ---- Contact cards (read through Contacts' reader) --------------------------------

/** Device address -> the cards that list it. More than one card can list a device. */
export function cardsByAddress(choices: ContactChoice[]) {
  const out = new Map<string, ContactChoice[]>();
  for (const c of choices) for (const a of c.addresses) out.set(a.address, [...(out.get(a.address) ?? []), c]);
  return out;
}

export type ResolvedRecipient = Recipient & {
  /** The card's current name differs from the one stored on the letter. */
  renamed: boolean;
  /** The card no longer lists this address (or the card is gone). Keep using it, or choose again. */
  stale: boolean;
  /** The card's own second line, which tells same-name cards apart. */
  cardDetail: string;
};

/**
 * A stored recipient re-read against the current cards by contact ID, as
 * Contacts' `resolveSelection` does: the current display name, and whether
 * the card still lists the stored address. Hand-typed and example recipients
 * are matched to a card that lists their address, if exactly one does.
 */
export function resolveRecipient(r: Recipient, choices: ContactChoice[]): ResolvedRecipient {
  const plain = { ...r, renamed: false, stale: false, cardDetail: '' };
  if (isExample(r)) return plain;
  const byId = r.contact ? choices.find((c) => c.id === r.contact) : undefined;
  if (byId) {
    const onCard = byId.addresses.some((a) => a.address === r.address);
    return { ...r, name: byId.displayName, renamed: byId.displayName !== r.name, stale: !onCard, cardDetail: byId.detail };
  }
  if (r.contact) return { ...plain, stale: choices.length > 0 };
  const listing = choices.filter((c) => c.addresses.some((a) => a.address === r.address));
  if (listing.length === 1)
    return { ...r, name: listing[0].displayName, contact: listing[0].id, renamed: listing[0].displayName !== r.name, stale: false, cardDetail: listing[0].detail };
  return plain;
}

/**
 * Who a received letter is from, for display: the card(s) that list the
 * sender's device, else the name the sender claimed. The claim is never
 * trusted to pick a card.
 */
export function senderName(address: string, claimed: string, byAddress: Map<string, ContactChoice[]>) {
  const cards = byAddress.get(address) ?? [];
  if (!cards.length) return { name: claimed, known: false, detail: '' };
  return { name: cards.map((c) => c.displayName).join(' or '), known: true, detail: cards.map((c) => c.detail).filter(Boolean).join(' · ') };
}
