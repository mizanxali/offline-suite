import { zonedTimeToUtc, dueInstant } from './calendar';
import type { Task } from './schema';

// Reminders are device-local: each device plans its own from the synced due
// dates and nothing about them is written to the workspace, so a reminder
// never fires twice because two devices both recorded it. A due date moved
// on another device reschedules the reminder here when the change arrives.
//
// A timed task reminds at its due instant. An all-day task reminds at 09:00
// on that date in this device's zone. Only reminders still in the future are
// scheduled: one whose time passed while the app was closed is shown as
// overdue rather than fired late.

export const ALL_DAY_TIME = '09:00';
// setTimeout cannot wait longer than 2^31-1 ms. Later reminders are planned
// again on the periodic re-check.
export const HORIZON_MS = 20 * 24 * 3600 * 1000;
export const RECHECK_MS = 60 * 60 * 1000;

export type Reminder = { taskId: string; title: string; at: number; allDay: boolean };

export function reminderAt(task: Pick<Task, 'due'>, zone: string) {
  if (!task.due) return null;
  return task.due.time ? dueInstant(task.due) : zonedTimeToUtc(task.due.date, ALL_DAY_TIME, zone);
}

/** Upcoming reminders within the horizon, soonest first. */
export function planReminders(tasks: Iterable<Task>, now: number, zone: string, horizon = HORIZON_MS) {
  const out: Reminder[] = [];
  for (const t of tasks) {
    if (t.done || t.deleted || !t.due) continue;
    const at = reminderAt(t, zone)!;
    if (at > now && at <= now + horizon)
      out.push({ taskId: t.id, title: t.title || 'Untitled task', at, allDay: !t.due.time });
  }
  return out.sort((a, b) => a.at - b.at || (a.taskId < b.taskId ? -1 : 1));
}

type Timers = {
  set: (fn: () => void, ms: number) => unknown;
  clear: (handle: unknown) => void;
  now: () => number;
};
const realTimers: Timers = {
  set: (fn, ms) => setTimeout(fn, ms),
  clear: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
  now: () => Date.now(),
};

/**
 * Keeps one timer per task in step with the current tasks. `sync` cancels
 * reminders for tasks that were completed, deleted or undated, and replaces
 * a reminder whose time or title changed. Timers are injectable for tests.
 */
export class ReminderClock {
  private timers = new Map<string, { reminder: Reminder; handle: unknown }>();
  private recheck: unknown;
  private last: Task[] = [];
  private stopped = false;
  constructor(
    private fire: (r: Reminder) => void,
    private zone: () => string,
    private t: Timers = realTimers,
  ) {}
  /** Currently scheduled reminders, soonest first. */
  scheduled() {
    return [...this.timers.values()].map((v) => v.reminder).sort((a, b) => a.at - b.at);
  }
  sync(tasks: Iterable<Task>) {
    if (this.stopped) return;
    this.last = [...tasks];
    const now = this.t.now();
    const plan = new Map(planReminders(this.last, now, this.zone()).map((r) => [r.taskId, r]));
    for (const [id, { reminder, handle }] of this.timers) {
      const next = plan.get(id);
      if (!next || next.at !== reminder.at || next.title !== reminder.title) {
        this.t.clear(handle);
        this.timers.delete(id);
      }
    }
    for (const [id, reminder] of plan) {
      if (this.timers.has(id)) continue;
      const handle = this.t.set(() => {
        this.timers.delete(id);
        if (!this.stopped) this.fire(reminder);
      }, reminder.at - now);
      this.timers.set(id, { reminder, handle });
    }
    if (this.recheck === undefined)
      this.recheck = this.t.set(() => {
        this.recheck = undefined;
        this.sync(this.last);
      }, RECHECK_MS);
  }
  stop() {
    this.stopped = true;
    for (const { handle } of this.timers.values()) this.t.clear(handle);
    this.timers.clear();
    if (this.recheck !== undefined) this.t.clear(this.recheck);
    this.recheck = undefined;
  }
}
