// Day and month layout and labels shared by the web and iPhone screens. Pure.
// Every position is computed in the viewer's zone; the event keeps its own.

import type { CalendarEvent, When } from './schema';
import { endsAt, startsAt } from './reminders';
import {
  addDays,
  daysBetween,
  formatClock,
  formatDate,
  isDate,
  isZone,
  startOfDay,
  wallDate,
  wallIn,
  wallMinutes,
  zoneCity,
  zoneOffsetLabel,
  type DateStr,
} from './time';

export type DayItem = {
  event: CalendarEvent;
  /** Minutes after midnight on the viewed day, by the viewer's clock. */
  top: number;
  bottom: number;
  lane: number;
  lanes: number;
  /** Starts before or ends after the viewed day. */
  clippedStart: boolean;
  clippedEnd: boolean;
};

/** Whether `when` covers any part of `date` in `viewZone`. */
export function onDay(w: When, date: DateStr, viewZone: string) {
  if (w.allDay) return w.start <= date && date < w.end;
  const s = startsAt(w, viewZone),
    e = Math.max(endsAt(w, viewZone), s + 1);
  return e > startOfDay(date, viewZone) && s < startOfDay(addDays(date, 1), viewZone);
}

/** All-day events and laid-out timed events on `date`. Cancelled events are left out. */
export function dayLayout(events: Iterable<CalendarEvent>, date: DateStr, viewZone: string) {
  const allDay: CalendarEvent[] = [];
  const timed: DayItem[] = [];
  const dayStart = startOfDay(date, viewZone),
    dayEnd = startOfDay(addDays(date, 1), viewZone);
  for (const ev of events) {
    if (ev.cancelled || !onDay(ev.when, date, viewZone)) continue;
    if (ev.when.allDay) {
      allDay.push(ev);
      continue;
    }
    const s = startsAt(ev.when, viewZone),
      e = endsAt(ev.when, viewZone);
    const top = s <= dayStart ? 0 : wallMinutes(wallIn(s, viewZone));
    let bottom = e >= dayEnd ? 1440 : wallMinutes(wallIn(e, viewZone));
    bottom = Math.max(bottom, top + 20); // short and zero-length events stay tappable
    timed.push({
      event: ev,
      top,
      bottom: Math.min(bottom, 1440),
      lane: 0,
      lanes: 1,
      clippedStart: s < dayStart,
      clippedEnd: e > dayEnd,
    });
  }
  allDay.sort((a, b) => a.when.start.localeCompare(b.when.start) || a.title.localeCompare(b.title));
  timed.sort((a, b) => a.top - b.top || b.bottom - a.bottom || (a.event.id < b.event.id ? -1 : 1));
  // Overlapping events share the width: greedy lanes within each overlapping cluster.
  let cluster: DayItem[] = [],
    end = -1;
  const close = () => {
    const lanes = Math.max(1, ...cluster.map((i) => i.lane + 1));
    for (const i of cluster) i.lanes = lanes;
    cluster = [];
  };
  for (const item of timed) {
    if (item.top >= end) close();
    const used = new Set(cluster.filter((c) => c.bottom > item.top).map((c) => c.lane));
    let lane = 0;
    while (used.has(lane)) lane++;
    item.lane = lane;
    cluster.push(item);
    end = Math.max(end, item.bottom);
  }
  close();
  return { allDay, timed };
}

/** Events per date for a month grid, in the viewer's zone. */
export function monthEvents(events: Iterable<CalendarEvent>, dates: DateStr[], viewZone: string) {
  const out = new Map<DateStr, CalendarEvent[]>(dates.map((d) => [d, []]));
  const list = [...events].filter((e) => !e.cancelled);
  for (const d of dates) {
    const day = out.get(d)!;
    for (const ev of list) if (onDay(ev.when, d, viewZone)) day.push(ev);
    day.sort(
      (a, b) =>
        Number(b.when.allDay) - Number(a.when.allDay) ||
        startsAt(a.when, viewZone) - startsAt(b.when, viewZone),
    );
  }
  return out;
}

/** Start clock in the viewer's zone, or "All day". */
export function startLabel(w: When, viewZone: string) {
  return w.allDay ? 'All day' : formatClock(wallIn(startsAt(w, viewZone), viewZone));
}

/**
 * The event's time in the viewer's zone, plus its own zone when that differs:
 *   primary   "Sat 19 Dec 2026, 14:00 – 14:30"
 *   secondary "09:00 – 09:30 New York time (GMT-5)"
 */
export function whenLabel(
  w: When,
  viewZone: string,
): { primary: string; secondary: string | null } {
  if (w.allDay) {
    const days = daysBetween(w.start, w.end);
    return {
      primary:
        days <= 1
          ? `${formatDate(w.start)} · All day`
          : `${formatDate(w.start)} – ${formatDate(addDays(w.end, -1))} · All day`,
      secondary: null,
    };
  }
  const s = startsAt(w, viewZone),
    e = endsAt(w, viewZone);
  const ws = wallIn(s, viewZone),
    we = wallIn(e, viewZone);
  const sameDay = wallDate(ws) === wallDate(we);
  const primary = `${formatDate(wallDate(ws))}, ${formatClock(ws)} – ${sameDay ? '' : formatDate(wallDate(we)) + ', '}${formatClock(we)}`;
  if (w.zone === viewZone) return { primary, secondary: null };
  const own = `${formatClock(w.start)} – ${formatClock(w.end)}`;
  const differentDay =
    wallDate(w.start) !== wallDate(ws) ? ` on ${formatDate(wallDate(w.start), false)}` : '';
  return {
    primary,
    secondary: `${own}${differentDay} ${zoneCity(w.zone)} time (${zoneOffsetLabel(s, w.zone)})`,
  };
}

export const hourLabel = (h: number) => `${String(h).padStart(2, '0')}:00`;

// ---- Edit form ----------------------------------------------------------------

/** The editable fields of a When as plain strings, as both screens show them. */
export type WhenForm = {
  allDay: boolean;
  /** First day. */
  date: DateStr;
  /** Last day, inclusive (all-day only). */
  lastDate: DateStr;
  start: string; // HH:mm
  end: string; // HH:mm
  zone: string;
};
export function formFromWhen(w: When): WhenForm {
  if (w.allDay)
    return {
      allDay: true,
      date: w.start,
      lastDate: addDays(w.end, -1),
      start: '09:00',
      end: '10:00',
      zone: '',
    };
  return {
    allDay: false,
    date: wallDate(w.start),
    lastDate: wallDate(w.end),
    start: formatClock(w.start),
    end: formatClock(w.end),
    zone: w.zone,
  };
}
const CLOCK = /^([01]\d|2[0-3]):([0-5]\d)$/;
/**
 * A When from the form, or a message saying what to fix. A timed event whose
 * end is not after its start ends the next day (an overnight event).
 */
export function whenFromForm(f: WhenForm, fallbackZone: string): When | string {
  if (!isDate(f.date)) return 'Enter the date as YYYY-MM-DD.';
  if (f.allDay) {
    const last = isDate(f.lastDate) ? f.lastDate : f.date;
    if (last < f.date) return 'The last day is before the first.';
    if (daysBetween(f.date, last) >= 366) return 'An event can last at most a year.';
    return { allDay: true, start: f.date, end: addDays(last, 1) };
  }
  if (!CLOCK.test(f.start) || !CLOCK.test(f.end)) return 'Enter times as HH:MM, for example 09:30.';
  const zone = isZone(f.zone) ? f.zone : fallbackZone;
  const endDate = f.end > f.start ? f.date : addDays(f.date, 1);
  return { allDay: false, start: `${f.date}T${f.start}`, end: `${endDate}T${f.end}`, zone };
}
/** Quick moves offered on both screens, in minutes of the event's own clock. */
export const NUDGES: { label: string; minutes: number }[] = [
  { label: '−15 min', minutes: -15 },
  { label: '+15 min', minutes: 15 },
  { label: '+1 hour', minutes: 60 },
  { label: '+1 day', minutes: 1440 },
];
