// Dates, wall-clock times and IANA time zones, with no dependencies beyond
// Intl. Portable: runs in Node, browsers and Hermes (which needs Intl with
// time zone data, present in React Native 0.82's Hermes on iOS).
//
// Two kinds of time are kept apart on purpose:
//   - A **date** ("2026-12-18") has no zone. An all-day event on that date is
//     on that date for everyone, wherever they are.
//   - A **wall time** ("2026-12-18T09:00") plus an IANA **zone**
//     ("America/New_York") is an instant. Stored this way, 09:00 New York
//     stays 09:00 New York across daylight-saving changes, and every viewer
//     converts it to their own zone for display.

export type DateStr = string; // YYYY-MM-DD
export type WallStr = string; // YYYY-MM-DDTHH:mm
export type Wall = { y: number; m: number; d: number; h: number; mi: number };

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const WALL = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/;
const pad = (n: number, w = 2) => String(n).padStart(w, '0');
export const DAY_MS = 86_400_000;
export const MINUTE_MS = 60_000;

function validYmd(y: number, m: number, d: number) {
  if (y < 1900 || y > 2200 || m < 1 || m > 12 || d < 1) return false;
  return d <= new Date(Date.UTC(y, m, 0)).getUTCDate();
}
export function parseDate(s: unknown): { y: number; m: number; d: number } | null {
  if (typeof s !== 'string') return null;
  const x = DATE.exec(s);
  if (!x) return null;
  const [y, m, d] = [+x[1], +x[2], +x[3]];
  return validYmd(y, m, d) ? { y, m, d } : null;
}
export function parseWall(s: unknown): Wall | null {
  if (typeof s !== 'string') return null;
  const x = WALL.exec(s);
  if (!x) return null;
  const [y, m, d, h, mi] = [+x[1], +x[2], +x[3], +x[4], +x[5]];
  if (!validYmd(y, m, d) || h > 23 || mi > 59) return null;
  return { y, m, d, h, mi };
}
export const isDate = (s: unknown): s is DateStr => parseDate(s) !== null;
export const isWall = (s: unknown): s is WallStr => parseWall(s) !== null;
export const dateStr = (y: number, m: number, d: number) => `${pad(y, 4)}-${pad(m)}-${pad(d)}`;
export const wallStr = (w: Wall) => `${dateStr(w.y, w.m, w.d)}T${pad(w.h)}:${pad(w.mi)}`;
export const wallDate = (w: WallStr) => w.slice(0, 10);
export const wallMinutes = (w: WallStr) => +w.slice(11, 13) * 60 + +w.slice(14, 16);

/** Days since 1970-01-01 for a date string. */
export function dayNumber(date: DateStr) {
  const p = parseDate(date);
  if (!p) throw RangeError('Invalid date ' + date);
  return Math.round(Date.UTC(p.y, p.m - 1, p.d) / DAY_MS);
}
export function fromDayNumber(n: number): DateStr {
  const t = new Date(n * DAY_MS);
  return dateStr(t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate());
}
export const addDays = (date: DateStr, n: number) => fromDayNumber(dayNumber(date) + n);
export const daysBetween = (a: DateStr, b: DateStr) => dayNumber(b) - dayNumber(a);
/** 0 = Sunday. */
export const weekday = (date: DateStr) => (((dayNumber(date) + 4) % 7) + 7) % 7;

/** Adds minutes to a wall time as plain calendar arithmetic (no zone involved). */
export function addMinutesWall(w: WallStr, minutes: number): WallStr {
  const p = parseWall(w);
  if (!p) throw RangeError('Invalid time ' + w);
  const t = new Date(Date.UTC(p.y, p.m - 1, p.d, p.h, p.mi) + minutes * MINUTE_MS);
  return wallStr({
    y: t.getUTCFullYear(),
    m: t.getUTCMonth() + 1,
    d: t.getUTCDate(),
    h: t.getUTCHours(),
    mi: t.getUTCMinutes(),
  });
}
export const wallDiffMinutes = (a: WallStr, b: WallStr) => {
  const x = parseWall(a)!,
    y = parseWall(b)!;
  return (
    (Date.UTC(y.y, y.m - 1, y.d, y.h, y.mi) - Date.UTC(x.y, x.m - 1, x.d, x.h, x.mi)) / MINUTE_MS
  );
};

// ---- Zones -----------------------------------------------------------------

const formatters = new Map<string, Intl.DateTimeFormat>();
function formatter(zone: string) {
  let f = formatters.get(zone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: zone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    formatters.set(zone, f);
  }
  return f;
}
/** Whether `zone` is an IANA zone this runtime knows. */
export function isZone(zone: unknown): zone is string {
  if (typeof zone !== 'string' || !zone || zone.length > 64) return false;
  try {
    formatter(zone);
    return true;
  } catch {
    return false;
  }
}
/** This device's zone, or UTC when the runtime cannot say. */
export function deviceZone() {
  try {
    const z = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return isZone(z) ? z : 'UTC';
  } catch {
    return 'UTC';
  }
}

/** The wall clock in `zone` at instant `ms` (seconds dropped). */
export function wallAt(ms: number, zone: string): Wall {
  const parts: Record<string, number> = {};
  for (const p of formatter(zone).formatToParts(new Date(ms)))
    if (p.type !== 'literal') parts[p.type] = Number(p.value);
  return { y: parts.year, m: parts.month, d: parts.day, h: parts.hour % 24, mi: parts.minute };
}
/** Offset of `zone` from UTC at instant `ms`, in minutes (New York in winter is -300). */
export function offsetMinutes(ms: number, zone: string) {
  const w = wallAt(ms, zone);
  const asUtc = Date.UTC(w.y, w.m - 1, w.d, w.h, w.mi);
  return Math.round((asUtc - Math.floor(ms / MINUTE_MS) * MINUTE_MS) / MINUTE_MS);
}

/**
 * The instant at which the clocks in `zone` show `wall`.
 * - In a daylight-saving gap (02:30 on a spring-forward night), the time
 *   moves forward by the gap (03:30), as most calendars do.
 * - In an overlap (01:30 on a fall-back night), the earlier instant wins.
 */
export function toInstant(wall: WallStr, zone: string): number {
  const p = parseWall(wall);
  if (!p) throw RangeError('Invalid time ' + wall);
  const local = Date.UTC(p.y, p.m - 1, p.d, p.h, p.mi);
  const before = offsetMinutes(local - DAY_MS / 2, zone);
  const after = offsetMinutes(local + DAY_MS / 2, zone);
  const found: number[] = [];
  for (const o of new Set([before, after])) {
    const t = local - o * MINUTE_MS;
    if (wallStr(wallAt(t, zone)) === wall) found.push(t);
  }
  if (found.length) return Math.min(...found);
  return local - before * MINUTE_MS; // gap: keep the pre-transition offset, which lands after it
}
/** The wall time string in `zone` at instant `ms`. */
export const wallIn = (ms: number, zone: string): WallStr => wallStr(wallAt(ms, zone));
/** Converts a wall time in one zone to the wall time in another. */
export const convertWall = (wall: WallStr, from: string, to: string) =>
  from === to ? wall : wallIn(toInstant(wall, from), to);
/** Today's date in `zone`. */
export const today = (zone: string, now = Date.now()) => wallDate(wallIn(now, zone));
/** The instant `zone`'s clocks show midnight starting `date` (handles zones without a midnight). */
export const startOfDay = (date: DateStr, zone: string) => toInstant(date + 'T00:00', zone);

// ---- Display ---------------------------------------------------------------

const MONTHS = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
];
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
export const monthName = (m: number) => MONTHS[m - 1];
export const dayName = (date: DateStr) => DAYS[weekday(date)];
export const shortDay = (date: DateStr) => DAYS[weekday(date)].slice(0, 3);
/** "Fri 18 Dec 2026" */
export function formatDate(date: DateStr, withYear = true) {
  const p = parseDate(date)!;
  return `${shortDay(date)} ${p.d} ${MONTHS[p.m - 1].slice(0, 3)}${withYear ? ' ' + p.y : ''}`;
}
/** "09:05" */
export const formatClock = (w: WallStr) => w.slice(11, 16);
/** "GMT-5" style abbreviation for `zone` at `ms`. */
export function zoneOffsetLabel(ms: number, zone: string) {
  const o = offsetMinutes(ms, zone);
  if (o === 0) return 'GMT';
  const sign = o < 0 ? '-' : '+';
  const a = Math.abs(o);
  return `GMT${sign}${Math.floor(a / 60)}${a % 60 ? ':' + pad(a % 60) : ''}`;
}
/** City part of a zone for compact labels: "America/New_York" → "New York". */
export const zoneCity = (zone: string) => (zone.split('/').pop() ?? zone).replace(/_/g, ' ');

/** Zones offered in pickers. The device and event zones are added when missing. */
export const COMMON_ZONES = [
  'UTC',
  'America/Los_Angeles',
  'America/Denver',
  'America/Chicago',
  'America/New_York',
  'America/Sao_Paulo',
  'Europe/London',
  'Europe/Paris',
  'Europe/Berlin',
  'Africa/Lagos',
  'Asia/Dubai',
  'Asia/Kolkata',
  'Asia/Singapore',
  'Asia/Tokyo',
  'Australia/Sydney',
  'Pacific/Auckland',
];
export function zoneChoices(...extra: (string | null | undefined)[]) {
  const all = new Set<string>();
  for (const z of [...extra, ...COMMON_ZONES]) if (z && isZone(z)) all.add(z);
  return [...all];
}

// ---- Month grid ------------------------------------------------------------

/** Six Monday-first weeks covering the month of `date`. */
export function monthGrid(date: DateStr): DateStr[][] {
  const p = parseDate(date)!;
  const first = dateStr(p.y, p.m, 1);
  const lead = (weekday(first) + 6) % 7;
  const start = addDays(first, -lead);
  return Array.from({ length: 6 }, (_, w) =>
    Array.from({ length: 7 }, (_, d) => addDays(start, w * 7 + d)),
  );
}
export const monthOf = (date: DateStr) => date.slice(0, 7);
export function addMonths(date: DateStr, n: number): DateStr {
  const p = parseDate(date)!;
  const index = p.y * 12 + (p.m - 1) + n;
  const y = Math.floor(index / 12),
    m = (index % 12) + 1;
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return dateStr(y, m, Math.min(p.d, last));
}
export function monthTitle(date: DateStr) {
  const p = parseDate(date)!;
  return `${MONTHS[p.m - 1]} ${p.y}`;
}
