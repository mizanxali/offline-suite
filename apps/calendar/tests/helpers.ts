// Test helpers. Tests write Tasks and Contacts documents with those apps' own
// functions (apps/tasks/shared/tasks.ts, apps/contacts/shared/contacts.ts),
// so Calendar is tested against real producer documents. Calendar itself
// never writes tasks.* or contacts.* documents; only tests do.
import type { Documents } from '@suite/workspace';
import { createContact, emptyDraft, newEntry } from '../../contacts/shared/contacts';

/** A Contacts card made by Offline Contacts' own code, with optional peer addresses. */
export async function makeContact(
  data: Documents,
  space: string,
  given: string,
  family: string,
  peers: [label: string, address: string][],
  company = '',
) {
  const doc = await createContact(data, space, {
    ...emptyDraft(),
    given,
    family,
    company,
    peer: peers.map(([label, address]) => newEntry(label, address)),
  });
  return doc.slice('contacts.card.'.length);
}

/** A fake timer queue for the reminder scheduler. */
export function fakeClock(start: number) {
  let now = start,
    next = 1;
  const timers = new Map<number, { at: number; fn: () => void }>();
  return {
    now: () => now,
    setTimer: (fn: () => void, ms: number) => {
      const id = next++;
      timers.set(id, { at: now + ms, fn });
      return id;
    },
    clearTimer: (id: unknown) => {
      timers.delete(id as number);
    },
    /** Moves time forward, running due timers in order. */
    advance(ms: number) {
      const end = now + ms;
      for (;;) {
        const due = [...timers.entries()]
          .filter(([, t]) => t.at <= end)
          .sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        timers.delete(due[0]);
        now = due[1].at;
        due[1].fn();
      }
      now = end;
    },
    count: () => timers.size,
  };
}
