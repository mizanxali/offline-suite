import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Workspace } from '@suite/workspace';
import {
  CALENDAR_INBOX,
  EVENT_PREFIX,
  ID,
  INVITE_PREFIX,
  type CalendarEvent,
  type Invite,
  type RsvpStatus,
} from './schema';
import {
  addAttendee,
  createEvent,
  createSample,
  editNotes,
  listEvents,
  listInvites,
  readEvent,
  readInvite,
  removeAttendee,
  updateEvent,
  type AttendeeInput,
  type EventPatch,
  type NewEvent,
} from './store';
import {
  handleMessage,
  invitedGuests,
  respond,
  sendInvites,
  trackDelivery,
  type Outgoing,
} from './invites';
import { planReminders, ReminderScheduler, type Reminder } from './reminders';
import { readTaskDue } from '../../tasks/shared/calendar';
import {
  applyTask,
  CONTACT_PREFIX,
  contactFromEvent,
  drop,
  EXAMPLE_CONTACTS,
  exampleTasks,
  loadContacts,
  loadTasks,
  refreshContact,
  validContactId,
  TASK_PREFIX,
  taskIdOf,
  upsert,
  withExamples,
  type ContactEntry,
  type TaskEntry,
} from './sources';
import { deviceZone, today } from './time';

// React state for the web and iPhone screens. React only: no DOM or React
// Native imports. Views are rebuilt from durable documents when mounted, then
// updated one document at a time from `data_changed`.

type Map_<T> = ReadonlyMap<string, T>;
const without = <T>(m: Map_<T>, id: string) => drop(m, id);
const withValue = <T>(m: Map_<T>, id: string, v: T | null) =>
  v ? new Map(m).set(id, v) : without(m, id);

export type Alert = { id: string; reminder: Reminder; late: boolean };

export function useCalendar(
  w: Workspace,
  space: string,
  opts: { notify?: (r: Reminder, late: boolean) => void } = {},
) {
  const [events, setEvents] = useState<Map_<CalendarEvent>>(new Map());
  const [invites, setInvites] = useState<Map_<Invite>>(new Map());
  const [tasks, setTasks] = useState<Map_<TaskEntry>>(new Map());
  const [contacts, setContacts] = useState<Map_<ContactEntry>>(new Map());
  const [ready, setReady] = useState(false);
  const [viewZone, setViewZone] = useState(deviceZone);
  const [alerts, setAlerts] = useState<Alert[]>([]);
  const [plan, setPlan] = useState<Reminder[]>([]);
  const alive = useRef(true);
  const pending = useRef(new Map<string, Outgoing>());
  const notify = useRef(opts.notify);
  notify.current = opts.notify;
  const seq = useRef(new Map<string, number>());

  /** Applies only the newest read per document. */
  const latest = useCallback(
    async <T>(key: string, read: () => Promise<T>, apply: (v: T) => void) => {
      const n = (seq.current.get(key) ?? 0) + 1;
      seq.current.set(key, n);
      const v = await read();
      if (alive.current && seq.current.get(key) === n) apply(v);
    },
    [],
  );

  const loadEvent = useCallback(
    (id: string) =>
      latest(
        EVENT_PREFIX + id,
        () => readEvent(w.data, space, id),
        (e) => setEvents((m) => withValue(m, id, e)),
      ),
    [w, space, latest],
  );
  const loadInvite = useCallback(
    (id: string) =>
      latest(
        INVITE_PREFIX + id,
        () => readInvite(w.data, space, id),
        (i) => setInvites((m) => withValue(m, id, i)),
      ),
    [w, space, latest],
  );
  const loadTask = useCallback(
    (id: string) =>
      latest(
        TASK_PREFIX + id,
        () => readTaskDue(w.data, space, id),
        (e) => {
          // Null: this device does not hold the task, so an event entry stays.
          // A deleted task or a cleared date reads as due: null, which drops the entry.
          if (e) setTasks((m) => applyTask(m, e, 'document'));
        },
      ),
    [w, space, latest],
  );
  const loadContact = useCallback(
    (id: string, keepMissing = false) =>
      latest(
        CONTACT_PREFIX + id,
        () => refreshContact(new Map(), w.data, space, id),
        (one) => {
          const c = one.get(id);
          // The card replaces any event entry. After a data change, a trashed or
          // removed card leaves; after a hand-off, a card this device does not
          // hold yet keeps the hand-off's entry.
          setContacts((m) => (c ? upsert(m, c) : keepMissing ? m : drop(m, id)));
        },
      ),
    [w, space, latest],
  );

  useEffect(() => {
    alive.current = true;
    setReady(false);
    const send = (peer: string, content: string) => w.send(peer, content);
    // Calendar's own packets. Invitations and replies that arrived while
    // Calendar was closed are replayed first, from the workspace inbox. The
    // promise lets the inbox drop a held copy only once it is stored.
    const offMessages = w.onMessage(
      'calendar',
      (m) => {
        const s = w.snapshot();
        return handleMessage(w.data, space, { address: s.address, devices: s.devices }, m.event, send)
          .then((h) => {
            if (h.kind === 'invite') void loadInvite(h.eventId);
            if (h.kind === 'rsvp') void loadEvent(h.eventId);
          })
          .catch(() => w.report('Could not save a calendar invitation or reply.'));
      },
      CALENDAR_INBOX,
    );
    const off = w.onEvent((e) => {
      if (
        e.type === 'message_delivered' ||
        e.type === 'message_failed' ||
        e.type === 'message_deferred'
      ) {
        void trackDelivery(w.data, space, pending.current, e).catch(() => undefined);
        return;
      }
      if (e.space_id !== space || typeof e.doc_id !== 'string') return;
      if (e.type !== 'data_changed' && e.type !== 'data_doc_removed') return;
      const d = e.doc_id;
      const removed = e.type === 'data_doc_removed';
      const tail = (p: string) => d.slice(p.length);
      if (d.startsWith(EVENT_PREFIX) && ID.test(tail(EVENT_PREFIX))) {
        if (removed) setEvents((m) => without(m, tail(EVENT_PREFIX)));
        else void loadEvent(tail(EVENT_PREFIX)).catch(() => undefined);
      } else if (d.startsWith(INVITE_PREFIX) && ID.test(tail(INVITE_PREFIX))) {
        if (removed) setInvites((m) => without(m, tail(INVITE_PREFIX)));
        else void loadInvite(tail(INVITE_PREFIX)).catch(() => undefined);
      } else if (taskIdOf(d)) {
        if (removed) setTasks((m) => without(m, taskIdOf(d)!));
        else void loadTask(taskIdOf(d)!).catch(() => undefined);
      } else if (d.startsWith(CONTACT_PREFIX) && validContactId(tail(CONTACT_PREFIX))) {
        if (removed) setContacts((m) => without(m, tail(CONTACT_PREFIX)));
        else void loadContact(tail(CONTACT_PREFIX)).catch(() => undefined);
      }
    });
    const offIntegration = w.onIntegration((e) => {
      if (e.type === 'tasks.due') {
        setTasks((m) => applyTask(m, e));
        // Then confirm from the durable document, which is the source of truth.
        void loadTask(e.id).catch(() => undefined);
      }
      const c = contactFromEvent(e);
      if (c) {
        setContacts((m) => upsert(m, c));
        void loadContact(c.id, true).catch(() => undefined);
      }
    });
    void (async () => {
      try {
        const [evs, invs, ts, cs] = await Promise.all([
          listEvents(w.data, space),
          listInvites(w.data, space),
          loadTasks(w.data, space),
          loadContacts(w.data, space),
        ]);
        if (!alive.current) return;
        setEvents(new Map(evs.map((e) => [e.id, e])));
        setInvites(new Map(invs.map((i) => [i.eventId, i])));
        // Merge rather than replace, so an integration event that raced the load is kept.
        setTasks((prev) =>
          [...prev.values()].reduce((m, t) => (m.has(t.id) ? m : new Map(m).set(t.id, t)), ts),
        );
        setContacts((prev) =>
          [...prev.values()].reduce((m, c) => (m.has(c.id) ? m : upsert(m, c)), cs),
        );
        setReady(true);
      } catch {
        if (alive.current) w.report('Could not open your calendar.');
      }
    })();
    return () => {
      alive.current = false;
      off();
      offMessages();
      offIntegration();
    };
  }, [w, space, loadEvent, loadInvite, loadTask, loadContact]);

  // Local reminders: replanned whenever an event changes on any device.
  const scheduler = useRef<ReminderScheduler | null>(null);
  useEffect(() => {
    const s = new ReminderScheduler({
      fire: (r, late) => {
        if (!alive.current) return;
        setAlerts((a) => [
          ...a.filter((x) => x.reminder.eventId !== r.eventId),
          { id: r.key, reminder: r, late },
        ]);
        notify.current?.(r, late);
        setPlan(s.pending());
      },
    });
    scheduler.current = s;
    return () => {
      s.dispose();
      scheduler.current = null;
    };
  }, []);
  useEffect(() => {
    const s = scheduler.current;
    // Wait for the first load: an empty plan would cancel this device's OS reminders.
    if (!s || !ready) return;
    s.update(planReminders(events.values(), viewZone, Date.now()));
    setPlan(s.pending());
  }, [events, viewZone, ready]);

  const run = useCallback(
    async <T>(fail: string, f: () => Promise<T>): Promise<T | null> => {
      try {
        return await f();
      } catch (e) {
        w.report(e instanceof Error && e.message ? e.message : fail);
        return null;
      }
    },
    [w],
  );
  const send = useCallback((peer: string, content: string) => w.send(peer, content), [w]);
  const invite = useCallback(
    async (id: string, only?: string[]) => {
      const sent = await sendInvites(w.data, space, id, send, { only });
      for (const [k, v] of sent) pending.current.set(k, v);
      await loadEvent(id);
    },
    [w, space, send, loadEvent],
  );

  const actions = useMemo(
    () => ({
      create: (init: Omit<NewEvent, 'organizer'>) =>
        run('Could not create the event.', async () => {
          const id = await createEvent(w.data, space, { ...init, organizer: w.snapshot().address });
          await loadEvent(id);
          return id;
        }),
      sample: () =>
        run('Could not create the sample events.', async () => {
          const zone = deviceZone();
          const ids = await createSample(w.data, space, w.snapshot().address, today(zone), zone);
          await Promise.all(ids.map(loadEvent));
          return ids[0];
        }),
      /** Saves changed fields. Guests who were already invited hear about the change. */
      update: (id: string, patch: EventPatch) =>
        run('Could not save the event.', async () => {
          const before = await readEvent(w.data, space, id);
          const ev = await updateEvent(w.data, space, id, patch);
          await loadEvent(id);
          const changed =
            before &&
            (JSON.stringify(before.when) !== JSON.stringify(ev.when) ||
              before.title !== ev.title ||
              before.location !== ev.location ||
              before.cancelled !== ev.cancelled);
          const guests = invitedGuests(ev);
          if (changed && guests.length) await invite(id, guests);
          return ev;
        }),
      notes: (id: string, before: string, after: string) =>
        run('Could not save the notes.', async () => {
          const ok = await editNotes(w.data, space, id, before, after);
          await loadEvent(id);
          return ok;
        }),
      addGuest: (id: string, guest: AttendeeInput) =>
        run('Could not add the guest.', async () => {
          const s = w.snapshot();
          if (s.devices.includes(guest.address.trim()))
            throw Error(
              'That address is one of your own devices, which already share your calendar.',
            );
          await addAttendee(w.data, space, id, guest);
          await loadEvent(id);
          return true;
        }),
      removeGuest: (id: string, address: string) =>
        run('Could not remove the guest.', async () => {
          await removeAttendee(w.data, space, id, address);
          await loadEvent(id);
        }),
      invite: (id: string, only?: string[]) =>
        run('Could not send the invitations.', () => invite(id, only)),
      respond: (eventId: string, status: RsvpStatus) =>
        run('Could not send your reply.', async () => {
          try {
            await respond(w.data, space, eventId, status, send);
          } finally {
            await loadInvite(eventId);
          }
        }),
      dismissAlert: (id: string) => setAlerts((a) => a.filter((x) => x.id !== id)),
    }),
    [w, space, run, send, invite, loadEvent, loadInvite],
  );

  const taskView = useMemo(
    () => withExamples(tasks, exampleTasks(today(viewZone), viewZone)),
    [tasks, viewZone],
  );
  const contactView = useMemo(() => withExamples(contacts, EXAMPLE_CONTACTS), [contacts]);

  return {
    ready,
    events,
    invites,
    tasks: taskView.list,
    exampleTasks: taskView.examples,
    contacts: contactView.list,
    exampleContacts: contactView.examples,
    viewZone,
    setViewZone,
    alerts,
    reminders: plan,
    ...actions,
  };
}
export type CalendarState = ReturnType<typeof useCalendar>;

/** Plain-language sync state for the header. */
export function syncLabel(s: { address: string; devices: string[]; nearby: string[] }) {
  const others = s.devices.filter((d) => d !== s.address);
  const near = others.filter((d) => s.nearby.includes(d)).length;
  if (!others.length) return 'Saved on this device';
  if (near) return near === 1 ? 'Syncing with 1 device' : `Syncing with ${near} devices`;
  return 'Offline · changes sync when your devices reconnect';
}
