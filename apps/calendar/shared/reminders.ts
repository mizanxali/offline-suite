// Local reminders. Each device plans its own from the durable events it
// holds; nothing about a reminder is synced except the event's `reminder`
// setting. When an event moves (on this device or another), the next plan
// has a different key for it, so its old timer is cancelled and a new one set.

import type { CalendarEvent, When } from './schema';
import { MINUTE_MS, startOfDay, toInstant } from './time';

/** All-day events remind relative to 09:00 on their first day, in the viewer's zone. */
export const ALL_DAY_REMINDER_HOUR = 9;

/** Start instant. All-day events start at midnight in the viewer's zone. */
export const startsAt = (w: When, viewZone: string) =>
  w.allDay ? startOfDay(w.start, viewZone) : toInstant(w.start, w.zone);
export const endsAt = (w: When, viewZone: string) =>
  w.allDay ? startOfDay(w.end, viewZone) : toInstant(w.end, w.zone);

export type Reminder = {
  /** Event ID plus fire time: changes whenever the event moves or the setting changes. */
  key: string;
  eventId: string;
  title: string;
  fireAt: number;
  startsAt: number;
  /** After this, a missed reminder is no longer worth showing. */
  expiresAt: number;
  allDay: boolean;
};

export function reminderFor(ev: CalendarEvent, viewZone: string): Reminder | null {
  if (ev.cancelled || ev.reminder < 0) return null;
  const start = startsAt(ev.when, viewZone);
  const base = ev.when.allDay
    ? toInstant(`${ev.when.start}T${String(ALL_DAY_REMINDER_HOUR).padStart(2, '0')}:00`, viewZone)
    : start;
  const fireAt = base - ev.reminder * MINUTE_MS;
  const end = endsAt(ev.when, viewZone);
  return {
    key: `${ev.id}@${fireAt}`,
    eventId: ev.id,
    title: ev.title,
    fireAt,
    startsAt: start,
    // A timed reminder is stale once the event has started (or a minute after, for "at start").
    expiresAt: ev.when.allDay ? end : Math.max(start, fireAt + MINUTE_MS),
    allDay: ev.when.allDay,
  };
}

/** Reminders still relevant at `now`, soonest first. */
export function planReminders(events: Iterable<CalendarEvent>, viewZone: string, now: number) {
  const out: Reminder[] = [];
  for (const ev of events) {
    const r = reminderFor(ev, viewZone);
    if (r && now < r.expiresAt) out.push(r);
  }
  return out.sort((a, b) => a.fireAt - b.fireAt || (a.eventId < b.eventId ? -1 : 1));
}

type Timer = unknown;
export type SchedulerOptions = {
  fire: (r: Reminder, late: boolean) => void;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => Timer;
  clearTimer?: (t: Timer) => void;
  /** Longest single timer. Long waits are split so clock changes and sleep are noticed. */
  maxDelay?: number;
};

/**
 * Keeps one timer per event. `update` with a fresh plan cancels timers for
 * events that moved, were cancelled or disappeared, and arms new ones. A
 * reminder fires at most once per key in this session; a reminder whose time
 * passed while the app was closed fires once, marked late, if its event has
 * not started yet.
 */
export class ReminderScheduler {
  private timers = new Map<string, { key: string; handle: Timer; reminder: Reminder }>();
  private fired = new Set<string>();
  private now: () => number;
  private setTimer: (fn: () => void, ms: number) => Timer;
  private clearTimer: (t: Timer) => void;
  private maxDelay: number;
  private disposed = false;
  constructor(private opts: SchedulerOptions) {
    this.now = opts.now ?? Date.now;
    this.setTimer = opts.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = opts.clearTimer ?? ((t) => clearTimeout(t as ReturnType<typeof setTimeout>));
    this.maxDelay = opts.maxDelay ?? 6 * 60 * MINUTE_MS;
  }

  update(plan: Reminder[]) {
    if (this.disposed) return;
    const next = new Map(plan.map((r) => [r.eventId, r]));
    for (const [id, t] of this.timers)
      if (next.get(id)?.key !== t.key) {
        this.clearTimer(t.handle);
        this.timers.delete(id);
      }
    for (const r of next.values()) {
      if (this.fired.has(r.key) || this.timers.has(r.eventId)) continue;
      this.arm(r);
    }
  }

  /** Reminders waiting to fire, soonest first. */
  pending() {
    return [...this.timers.values()].map((t) => t.reminder).sort((a, b) => a.fireAt - b.fireAt);
  }
  pendingFor(eventId: string) {
    return this.timers.get(eventId)?.reminder ?? null;
  }
  hasFired(key: string) {
    return this.fired.has(key);
  }

  dispose() {
    this.disposed = true;
    for (const t of this.timers.values()) this.clearTimer(t.handle);
    this.timers.clear();
  }

  private arm(r: Reminder) {
    const now = this.now();
    if (now >= r.expiresAt) return;
    const wait = r.fireAt - now;
    if (wait <= 0) {
      this.fired.add(r.key);
      this.opts.fire(r, wait < -MINUTE_MS);
      return;
    }
    const handle = this.setTimer(
      () => {
        const t = this.timers.get(r.eventId);
        if (!t || t.key !== r.key || this.disposed) return;
        this.timers.delete(r.eventId);
        this.arm(r);
      },
      Math.min(wait, this.maxDelay),
    );
    this.timers.set(r.eventId, { key: r.key, handle, reminder: r });
  }
}
