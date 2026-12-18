// Phone implementation (iPhone and Android): notifications are handed to the
// OS through Notifee, so they arrive while the app is in the background or
// closed. On Android they post to one "Reminders" channel and fire through
// AlarmManager while the phone idles (inexact by a few minutes, which needs
// no exact-alarm permission). Selected by Metro
// through the `react-native` field in package.json. The browser and Mac
// implementation is `index.ts`.

import { AppState, Platform } from 'react-native';
import FS from 'react-native-fs';
import notifee, {
  AlarmType,
  AndroidImportance,
  AuthorizationStatus,
  TriggerType,
} from '@notifee/react-native';
import { MAX_PER_OWNER, type Notifications, type Permission, type Scheduled } from './core';
export * from './core';

// react-native-fs has no LibraryDirectoryPath on Android; use the app's files folder.
const DIR =
  (Platform.OS === 'ios' ? FS.LibraryDirectoryPath : FS.DocumentDirectoryPath) +
  '/Application Support';
const CHANNEL = 'reminders';
let channel: Promise<unknown> | null = null;
const androidChannel = () =>
  (channel ??= notifee.createChannel({
    id: CHANNEL,
    name: 'Reminders',
    importance: AndroidImportance.HIGH,
  }));
// IDs handed to iOS and their fire times, kept across launches so a reminder
// iOS showed while the app was closed is not shown again in the app.
const LEDGER = DIR + '/SuiteNotifications.json';
const KEEP_MS = 7 * 24 * 3600 * 1000;
// iOS refuses a trigger that is not in the future.
const MIN_LEAD_MS = 1000;

let queue: Promise<unknown> = Promise.resolve();
function serial<T>(f: () => Promise<T>): Promise<T> {
  const run = queue.then(f, f);
  queue = run.catch(() => undefined);
  return run;
}

let ledger: Promise<Map<string, number>> | null = null;
function load() {
  ledger ??= (async () => {
    const map = new Map<string, number>();
    try {
      if (await FS.exists(LEDGER)) {
        const json: unknown = JSON.parse(await FS.readFile(LEDGER, 'utf8'));
        if (json && typeof json === 'object')
          for (const [id, at] of Object.entries(json)) if (typeof at === 'number') map.set(id, at);
      }
    } catch {
      // A damaged ledger only means a late in-app reminder may show again.
    }
    return map;
  })();
  return ledger;
}
async function save(map: Map<string, number>) {
  const cutoff = Date.now() - KEEP_MS;
  for (const [id, at] of map) if (at < cutoff) map.delete(id);
  try {
    if (!(await FS.exists(DIR))) await FS.mkdir(DIR);
    await FS.writeFile(LEDGER, JSON.stringify(Object.fromEntries(map)), 'utf8');
  } catch {
    // Scheduling still worked; only the duplicate check after a relaunch is weaker.
  }
}

const toPermission = (s: AuthorizationStatus): Permission =>
  s === AuthorizationStatus.AUTHORIZED || s === AuthorizationStatus.PROVISIONAL
    ? 'granted'
    : s === AuthorizationStatus.DENIED
      ? 'denied'
      : 'default';

async function allowed(ask: boolean) {
  let s = (await notifee.getNotificationSettings()).authorizationStatus;
  if (s === AuthorizationStatus.NOT_DETERMINED && ask)
    s = (await notifee.requestPermission({ alert: true, sound: true, badge: false }))
      .authorizationStatus;
  return toPermission(s) === 'granted';
}

// What this launch last handed to iOS per ID, to skip unchanged notifications.
const shapes = new Map<string, string>();
const shape = (n: Scheduled) =>
  JSON.stringify([n.at, n.title, n.body ?? '', !!n.quietInForeground]);

async function create(n: Scheduled, map: Map<string, number>) {
  if (shapes.get(n.id) === shape(n)) return;
  if (Platform.OS === 'android') await androidChannel();
  await notifee.createTriggerNotification(
    {
      id: n.id,
      title: n.title,
      body: n.body,
      ios: {
        sound: 'default',
        foregroundPresentationOptions: n.quietInForeground
          ? { banner: false, list: true, sound: false, badge: false }
          : { banner: true, list: true, sound: true, badge: false },
      },
      android: { channelId: CHANNEL, pressAction: { id: 'default' } },
    },
    {
      type: TriggerType.TIMESTAMP,
      timestamp: n.at,
      alarmManager: { type: AlarmType.SET_AND_ALLOW_WHILE_IDLE },
    },
  );
  shapes.set(n.id, shape(n));
  map.set(n.id, n.at);
}

export const notifications: Notifications = {
  background: true,
  foreground: () => AppState.currentState === 'active',
  async permission() {
    return toPermission((await notifee.getNotificationSettings()).authorizationStatus);
  },
  async requestPermission() {
    return toPermission(
      (await notifee.requestPermission({ alert: true, sound: true, badge: false }))
        .authorizationStatus,
    );
  },
  schedule: (n) =>
    serial(async () => {
      if (n.at <= Date.now() + MIN_LEAD_MS || !(await allowed(true))) return;
      const map = await load();
      shapes.delete(n.id);
      await create(n, map);
      await save(map);
    }),
  cancel: (id) =>
    serial(async () => {
      await notifee.cancelTriggerNotification(id);
      shapes.delete(id);
      const map = await load();
      if ((map.get(id) ?? 0) > Date.now()) {
        map.delete(id);
        await save(map);
      }
    }),
  dismiss: (id) =>
    serial(async () => {
      // Removes a pending trigger and a notification already shown with this ID.
      await notifee.cancelNotification(id);
      shapes.delete(id);
      const map = await load();
      if ((map.get(id) ?? 0) > Date.now()) {
        map.delete(id);
        await save(map);
      }
    }),
  replace: (owner, items) =>
    serial(async () => {
      const prefix = owner + '.';
      const now = Date.now();
      const want = items
        .filter((n) => n.id.startsWith(prefix) && n.at > now + MIN_LEAD_MS)
        .sort((a, b) => a.at - b.at)
        .slice(0, MAX_PER_OWNER);
      const keep = new Set(want.map((n) => n.id));
      const map = await load();
      const pending = (await notifee.getTriggerNotificationIds()).filter((id) =>
        id.startsWith(prefix),
      );
      const stale = pending.filter((id) => !keep.has(id));
      if (stale.length) await notifee.cancelTriggerNotifications(stale);
      for (const id of stale) shapes.delete(id);
      // Forget cancelled future entries. Past ones record what iOS already showed.
      for (const [id, at] of map)
        if (id.startsWith(prefix) && at > now && !keep.has(id)) map.delete(id);
      if (want.length && (await allowed(true))) {
        const live = new Set(pending);
        for (const n of want) {
          if (!live.has(n.id)) shapes.delete(n.id);
          await create(n, map);
        }
      }
      await save(map);
    }),
  async delivered(id) {
    const at = (await load()).get(id);
    return at !== undefined && at <= Date.now() && (await allowed(false));
  },
};
