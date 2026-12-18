// Pure tests: dates, wall times and IANA zones (Node's full ICU).
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  addDays,
  addMinutesWall,
  addMonths,
  convertWall,
  isZone,
  monthGrid,
  offsetMinutes,
  parseWall,
  toInstant,
  wallIn,
  weekday,
  zoneOffsetLabel,
} from '../shared/time';
import { dayLayout, formFromWhen, whenFromForm, whenLabel } from '../shared/views';
import { parseWhen, type CalendarEvent, type When } from '../shared/schema';
import { moveToDate, shiftWhen } from '../shared/store';

test('wall time in a zone round-trips to the same instant', () => {
  const t = toInstant('2026-12-18T09:00', 'America/New_York');
  assert.equal(new Date(t).toISOString(), '2026-12-18T14:00:00.000Z');
  assert.equal(wallIn(t, 'America/New_York'), '2026-12-18T09:00');
  assert.equal(wallIn(t, 'Europe/London'), '2026-12-18T14:00');
  assert.equal(wallIn(t, 'Asia/Kolkata'), '2026-12-18T19:30');
  assert.equal(wallIn(t, 'Pacific/Auckland'), '2026-12-19T03:00'); // a different date
  assert.equal(offsetMinutes(t, 'America/New_York'), -300);
  assert.equal(offsetMinutes(t, 'Asia/Kolkata'), 330);
  assert.equal(zoneOffsetLabel(t, 'Asia/Kolkata'), 'GMT+5:30');
  assert.equal(zoneOffsetLabel(t, 'UTC'), 'GMT');
});

test('09:00 New York stays 09:00 New York across a daylight-saving change', () => {
  // US clocks change on 8 March 2026; the UK on 29 March.
  const before = toInstant('2026-03-06T09:00', 'America/New_York');
  const after = toInstant('2026-03-09T09:00', 'America/New_York');
  assert.equal(new Date(before).toISOString(), '2026-03-06T14:00:00.000Z');
  assert.equal(new Date(after).toISOString(), '2026-03-09T13:00:00.000Z');
  // For a London viewer the same meeting moves from 14:00 to 13:00.
  assert.equal(wallIn(before, 'Europe/London').slice(11), '14:00');
  assert.equal(wallIn(after, 'Europe/London').slice(11), '13:00');
});

test('a time in the spring-forward gap moves forward; an ambiguous time takes the earlier instant', () => {
  // 02:30 does not exist in New York on 8 March 2026.
  const gap = toInstant('2026-03-08T02:30', 'America/New_York');
  assert.equal(wallIn(gap, 'America/New_York'), '2026-03-08T03:30');
  // 01:30 happens twice on 1 November 2026: first in EDT (05:30Z), then EST (06:30Z).
  const twice = toInstant('2026-11-01T01:30', 'America/New_York');
  assert.equal(new Date(twice).toISOString(), '2026-11-01T05:30:00.000Z');
  // Zones with half-hour and southern-hemisphere rules.
  assert.equal(
    new Date(toInstant('2026-12-18T12:00', 'Australia/Sydney')).toISOString(),
    '2026-12-18T01:00:00.000Z',
  );
  assert.equal(convertWall('2026-06-01T12:00', 'Australia/Sydney', 'UTC'), '2026-06-01T02:00');
});

test('dates and wall arithmetic do not involve a zone', () => {
  assert.equal(addDays('2026-12-31', 1), '2027-01-01');
  assert.equal(addDays('2028-03-01', -1), '2028-02-29');
  assert.equal(addMinutesWall('2026-12-31T23:30', 45), '2027-01-01T00:15');
  // A wall shift across a DST change keeps the clock time, not the elapsed time.
  assert.equal(addMinutesWall('2026-03-07T09:00', 1440), '2026-03-08T09:00');
  assert.equal(weekday('2026-12-18'), 5); // Friday
  assert.equal(addMonths('2026-01-31', 1), '2026-02-28');
  assert.equal(addMonths('2026-12-18', 1), '2027-01-18');
  const grid = monthGrid('2026-12-18');
  assert.equal(grid.length, 6);
  assert.equal(grid[0][0], '2026-11-30'); // Monday-first
  assert.ok(grid.flat().includes('2026-12-31'));
  assert.equal(parseWall('2026-02-30T10:00'), null);
  assert.equal(parseWall('2026-12-18T24:00'), null);
  assert.ok(isZone('America/New_York'));
  assert.ok(!isZone('Mars/Olympus_Mons'));
});

test('when values are validated and all-day dates are kept apart from instants', () => {
  assert.deepEqual(
    parseWhen(JSON.stringify({ allDay: true, start: '2026-12-24', end: '2026-12-26' })),
    {
      allDay: true,
      start: '2026-12-24',
      end: '2026-12-26',
    },
  );
  assert.equal(
    parseWhen({ allDay: true, start: '2026-12-24', end: '2026-12-24' }),
    null,
    'end is exclusive',
  );
  assert.equal(
    parseWhen({ allDay: false, start: '2026-12-18T10:00', end: '2026-12-18T09:00', zone: 'UTC' }),
    null,
  );
  assert.equal(
    parseWhen({
      allDay: false,
      start: '2026-12-18T10:00',
      end: '2026-12-18T11:00',
      zone: 'Nowhere/City',
    }),
    null,
  );
  assert.equal(
    parseWhen({ allDay: false, start: '2026-12-18T10:00', end: '2026-12-18T11:00' }),
    null,
    'needs a zone',
  );
  assert.equal(parseWhen('not json'), null);

  const timed: When = {
    allDay: false,
    start: '2026-12-18T23:30',
    end: '2026-12-19T00:30',
    zone: 'Europe/London',
  };
  assert.deepEqual(shiftWhen(timed, 30), {
    ...timed,
    start: '2026-12-19T00:00',
    end: '2026-12-19T01:00',
  });
  assert.deepEqual(moveToDate(timed, '2026-12-25'), {
    ...timed,
    start: '2026-12-25T23:30',
    end: '2026-12-26T00:30',
  });
  const day: When = { allDay: true, start: '2026-12-24', end: '2026-12-26' };
  assert.deepEqual(moveToDate(day, '2026-12-31'), {
    allDay: true,
    start: '2026-12-31',
    end: '2027-01-02',
  });
});

const ev = (id: string, when: When, title = id): CalendarEvent => ({
  id,
  title,
  when,
  location: '',
  notes: '',
  reminder: 10,
  cancelled: false,
  created: 0,
  organizer: 'me',
  attendees: [],
  responses: {},
  delivery: {},
});

test('the day view places events by the viewer clock and an all-day event on the same dates everywhere', () => {
  const ny = ev('ny', {
    allDay: false,
    start: '2026-12-18T20:00',
    end: '2026-12-18T21:00',
    zone: 'America/New_York',
  });
  const holiday = ev('holiday', { allDay: true, start: '2026-12-18', end: '2026-12-19' });
  // In Tokyo the New York evening is the next morning; the all-day date does not move.
  const tokyo18 = dayLayout([ny, holiday], '2026-12-18', 'Asia/Tokyo');
  assert.deepEqual(
    tokyo18.allDay.map((e) => e.id),
    ['holiday'],
  );
  assert.deepEqual(tokyo18.timed, []);
  const tokyo19 = dayLayout([ny, holiday], '2026-12-19', 'Asia/Tokyo');
  assert.deepEqual(tokyo19.allDay, []);
  assert.equal(tokyo19.timed[0].top, 10 * 60);
  assert.equal(tokyo19.timed[0].bottom, 11 * 60);
  const label = whenLabel(ny.when, 'Asia/Tokyo');
  assert.equal(label.primary, 'Sat 19 Dec 2026, 10:00 – 11:00');
  assert.equal(label.secondary, '20:00 – 21:00 on Fri 18 Dec New York time (GMT-5)');
  assert.equal(whenLabel(ny.when, 'America/New_York').secondary, null);
});

test('overlapping events share lanes and an overnight event is clipped to each day', () => {
  const a = ev('a', {
    allDay: false,
    start: '2026-12-18T09:00',
    end: '2026-12-18T10:30',
    zone: 'UTC',
  });
  const b = ev('b', {
    allDay: false,
    start: '2026-12-18T10:00',
    end: '2026-12-18T11:00',
    zone: 'UTC',
  });
  const c = ev('c', {
    allDay: false,
    start: '2026-12-18T12:00',
    end: '2026-12-18T13:00',
    zone: 'UTC',
  });
  const night = ev('n', {
    allDay: false,
    start: '2026-12-18T22:00',
    end: '2026-12-19T02:00',
    zone: 'UTC',
  });
  const d18 = dayLayout([a, b, c, night], '2026-12-18', 'UTC').timed;
  assert.deepEqual(
    d18.map((i) => [i.event.id, i.lane, i.lanes]),
    [
      ['a', 0, 2],
      ['b', 1, 2],
      ['c', 0, 1],
      ['n', 0, 1],
    ],
  );
  assert.equal(d18[3].bottom, 1440);
  assert.ok(d18[3].clippedEnd);
  const d19 = dayLayout([night], '2026-12-19', 'UTC').timed;
  assert.equal(d19[0].top, 0);
  assert.equal(d19[0].bottom, 120);
  assert.ok(d19[0].clippedStart);
  assert.deepEqual(dayLayout([{ ...a, cancelled: true }], '2026-12-18', 'UTC').timed, []);
});

test('the edit form round-trips a When; an end before the start means overnight', () => {
  const timed: When = {
    allDay: false,
    start: '2026-12-18T22:00',
    end: '2026-12-19T01:30',
    zone: 'Asia/Kolkata',
  };
  const f = formFromWhen(timed);
  assert.deepEqual(f, {
    allDay: false,
    date: '2026-12-18',
    lastDate: '2026-12-19',
    start: '22:00',
    end: '01:30',
    zone: 'Asia/Kolkata',
  });
  assert.deepEqual(whenFromForm(f, 'UTC'), timed);
  const day: When = { allDay: true, start: '2026-12-24', end: '2026-12-27' };
  assert.equal(formFromWhen(day).lastDate, '2026-12-26', 'the form shows the last day inclusively');
  assert.deepEqual(whenFromForm(formFromWhen(day), 'UTC'), day);
  assert.equal(typeof whenFromForm({ ...f, start: '9:00' }, 'UTC'), 'string');
  assert.equal(typeof whenFromForm({ ...f, date: '18/12/2026' }, 'UTC'), 'string');
  assert.deepEqual(whenFromForm({ ...f, zone: 'Nowhere/City' }, 'Europe/Paris'), {
    ...timed,
    zone: 'Europe/Paris',
  });
});
