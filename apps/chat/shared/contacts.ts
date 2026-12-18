import type { Integration } from '@suite/contracts';
import { isAddress, MAX_TITLE } from './protocol';
import type { Member } from './schema';

// Chat consumes Contacts through its picker (which emits the
// `contacts.selected` event: contact ID, display name and chosen peer address)
// and its read-only interface `apps/contacts/shared/export.ts`. Contacts owns
// the cards; Chat keeps the contact ID, the address and a cached name per
// participant, and never writes Contacts' documents.

export type ContactSelected = Extract<Integration, { type: 'contacts.selected' }>;

/** Turns a `contacts.selected` event into a chat participant, or null when it cannot be messaged. */
export function fromContact(e: Integration, me: string): Member | null {
  if (e.type !== 'contacts.selected' || e.v !== 1) return null;
  if (!isAddress(e.address) || e.address === me) return null;
  const name = cleanName(e.displayName) || 'Unnamed contact';
  return { address: e.address, name, ...(e.id ? { contactId: e.id } : {}) };
}

export const cleanName = (s: string) => s.replace(/\s+/g, ' ').trim().slice(0, MAX_TITLE);

/**
 * Labelled example records for tests. The screens use Contacts' own picker and
 * reader. Two share a name on purpose, to check that Chat tells them apart.
 * Their addresses belong to no device; a conversation opened with one is
 * marked as an example and Chat never sends to it.
 */
export const EXAMPLE_CONTACTS: Member[] = [
  { address: 'off1qexamp1e0sam0rivera0north0000000000aa', name: 'Sam Rivera', contactId: 'example-sam-north', example: true },
  { address: 'off1qexamp1e0sam0rivera0south0000000000bb', name: 'Sam Rivera', contactId: 'example-sam-south', example: true },
  { address: 'off1qexamp1e0priya0nair00000000000000000cc', name: 'Priya Nair', contactId: 'example-priya', example: true },
];

/** `off1qy…ab12c`: enough of an address to tell two people apart at a glance. */
export function shortAddress(address: string) {
  return address.length > 16 ? `${address.slice(0, 6)}…${address.slice(-5)}` : address;
}

/**
 * A display label per address. A name shared by two different people gets the
 * short address appended (or the full address, should the short forms collide), so
 * every person in the list is distinguishable.
 */
export function labelPeople(people: Iterable<Member>) {
  const byAddress = new Map<string, Member>();
  for (const p of people) {
    const prev = byAddress.get(p.address);
    // Keep the most informative record for an address: a named contact beats "Unknown".
    if (!prev || (!prev.contactId && p.contactId) || (prev.name === UNKNOWN && p.name !== UNKNOWN))
      byAddress.set(p.address, p);
  }
  const byName = new Map<string, Member[]>();
  for (const p of byAddress.values()) {
    const key = p.name.trim().toLowerCase();
    byName.set(key, [...(byName.get(key) ?? []), p]);
  }
  const labels = new Map<string, string>();
  for (const group of byName.values()) {
    for (const p of group) {
      if (group.length === 1 && p.name !== UNKNOWN) {
        labels.set(p.address, p.name);
        continue;
      }
      const short = shortAddress(p.address);
      const clash = group.filter((q) => shortAddress(q.address) === short).length > 1;
      labels.set(p.address, `${p.name} · ${clash ? p.address : short}`);
    }
  }
  return labels;
}

export const UNKNOWN = 'Unknown sender';
