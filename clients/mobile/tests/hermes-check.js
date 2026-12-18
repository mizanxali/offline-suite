// Separate simulator-only entry point. Never imported in the shipping client.
// Runs the Intl calls Tasks and Calendar use for time zones under the app's
// Hermes, checks the native notification and date picker modules are linked,
// and writes the results to Documents/hermes-check.json for hermes-check.sh.
import React from 'react';
import { AppRegistry, ScrollView, Text } from 'react-native';
import FS from 'react-native-fs';
import DateTimePicker from '@react-native-community/datetimepicker';
import notifee, { TriggerType } from '@notifee/react-native';
import { notifications } from '@suite/notifications';
import * as tasks from '../../../apps/tasks/shared/calendar';
import * as cal from '../../../apps/calendar/shared/time';

const out = FS.DocumentDirectoryPath + '/hermes-check.json';
const at = Date.UTC(2026, 11, 18, 15, 30, 5);
const midnight = Date.UTC(2026, 11, 18, 5, 0, 0); // 00:00 in New York

function attempt(f) {
  try {
    return f();
  } catch (e) {
    return { error: String(e && e.message ? e.message : e) };
  }
}
const parts = (options, ms) =>
  attempt(() =>
    new Intl.DateTimeFormat('en-US', options)
      .formatToParts(new Date(ms))
      .map((p) => p.type + '=' + p.value)
      .join(' '),
  );
const base = {
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
};
// The same cases as apps/tasks/tests/calendar.test.ts and apps/calendar/tests/time.test.ts.
const walls = [
  ['2026-07-01', '09:00', 'Europe/London'],
  ['2026-12-18', '09:00', 'America/New_York'],
  ['2026-03-08', '02:30', 'America/New_York'],
  ['2026-11-01', '01:30', 'America/New_York'],
  ['2026-10-25', '01:30', 'Europe/London'],
  ['2026-12-18', '09:00', 'Asia/Kolkata'],
  ['2026-12-18', '09:00', 'Pacific/Auckland'],
];

async function check() {
  const r = {
    hermes: typeof HermesInternal === 'object' && HermesInternal !== null,
    hermesVersion: attempt(() => HermesInternal.getRuntimeProperties()['OSS Release Version']),
    intl: typeof Intl === 'object',
    dateTimeFormat: typeof Intl?.DateTimeFormat,
    formatToParts: typeof Intl?.DateTimeFormat?.prototype?.formatToParts,
    resolvedZone: attempt(() => Intl.DateTimeFormat().resolvedOptions().timeZone),
    tasksParts: parts({ ...base, timeZone: 'America/New_York', hour12: false }, at),
    calendarParts: parts({ ...base, timeZone: 'America/New_York', hourCycle: 'h23' }, at),
    tasksMidnight: parts({ ...base, timeZone: 'America/New_York', hour12: false }, midnight),
    calendarMidnight: parts({ ...base, timeZone: 'America/New_York', hourCycle: 'h23' }, midnight),
    kolkataParts: parts({ ...base, timeZone: 'Asia/Kolkata', hourCycle: 'h23' }, at),
    badZoneThrows: attempt(
      () => (new Intl.DateTimeFormat('en-US', { timeZone: 'Not/AZone' }), false),
    ),
    tasksIsZone: [tasks.isZone('Europe/London'), tasks.isZone('Not/AZone'), tasks.isZone('UTC')],
    calendarIsZone: [cal.isZone('Europe/London'), cal.isZone('Not/AZone'), cal.isZone('UTC')],
    tasksDeviceZone: tasks.deviceZone(),
    calendarDeviceZone: cal.deviceZone(),
    tasksInstants: walls.map(([d, t, z]) => attempt(() => tasks.zonedTimeToUtc(d, t, z))),
    calendarInstants: walls.map(([d, t, z]) => attempt(() => cal.toInstant(d + 'T' + t, z))),
    calendarTokyo: attempt(() => cal.wallIn(at, 'Asia/Tokyo')),
    calendarOffsets: attempt(() => [
      cal.offsetMinutes(at, 'America/New_York'),
      cal.offsetMinutes(at, 'Asia/Kolkata'),
    ]),
  };
  r.badZoneThrows = typeof r.badZoneThrows === 'object' && 'error' in r.badZoneThrows;
  r.notifications = {
    background: notifications.background,
    permission: await notifications.permission().catch((e) => 'error: ' + e.message),
  };
  // iOS refuses requests without authorization. Provisional authorization is
  // granted without a prompt (quiet delivery), so this test app can check the
  // round trip. The shipping app asks for full alerts instead.
  r.trigger = await (async () => {
    const granted = await notifee.requestPermission({ provisional: true });
    const status = granted.authorizationStatus;
    const permission = await notifications.permission();
    const id = 'check.trigger@1';
    await notifee.createTriggerNotification(
      { id, title: 'Check', ios: { foregroundPresentationOptions: { banner: false, list: true } } },
      { type: TriggerType.TIMESTAMP, timestamp: Date.now() + 3600e3 },
    );
    const pending = (await notifee.getTriggerNotificationIds()).includes(id);
    await notifee.cancelTriggerNotification(id);
    const cancelled = !(await notifee.getTriggerNotificationIds()).includes(id);
    return { status, permission, pending, cancelled };
  })().catch((e) => ({ error: String(e) }));
  // The suite's own adapter: schedule two, move one, clear.
  r.replace = await (async () => {
    const ids = async () =>
      (await notifee.getTriggerNotificationIds()).filter((id) => id.startsWith('check.')).sort();
    const soon = Date.now() + 3600e3;
    await notifications.replace('check', [
      { id: 'check.a@' + soon, at: soon, title: 'A', quietInForeground: true },
      { id: 'check.b@' + (soon + 60e3), at: soon + 60e3, title: 'B' },
    ]);
    const first = await ids();
    await notifications.replace('check', [
      { id: 'check.a@' + (soon + 120e3), at: soon + 120e3, title: 'A' },
    ]);
    const moved = await ids();
    await notifications.replace('check', []);
    return {
      first: first.length,
      moved,
      cleared: (await ids()).length,
      deliveredFuture: await notifications.delivered(moved[0]),
    };
  })().catch((e) => ({ error: String(e) }));
  await FS.writeFile(out, JSON.stringify(r, null, 1), 'utf8');
  return r;
}

function Check() {
  const [result, setResult] = React.useState('Checking Hermes Intl…');
  React.useEffect(() => {
    check()
      .then((r) => setResult(JSON.stringify(r, null, 1)))
      .catch((e) => {
        void FS.writeFile(out, JSON.stringify({ failed: String(e) }), 'utf8');
        setResult('Failed: ' + e);
      });
  }, []);
  return (
    <ScrollView contentContainerStyle={{ paddingTop: 70, padding: 16 }}>
      <DateTimePicker
        testID="picker"
        value={new Date(at)}
        mode="date"
        display="compact"
        onChange={() => {}}
      />
      <Text style={{ fontSize: 10, fontFamily: 'Menlo' }}>{result}</Text>
    </ScrollView>
  );
}
AppRegistry.registerComponent('OfflineSuite', () => Check);
