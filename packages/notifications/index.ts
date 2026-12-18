// Browser and Mac implementation. Notifications need the page open: timers
// run in the page and show through the Notification API where the host has
// it. WKWebView in the Mac app does not, so there this only keeps timers that
// show nothing; Tasks and Calendar keep their in-app banners on every platform.
// The iPhone implementation is `native.ts`.

import { MAX_PER_OWNER, type Notifications, type Permission, type Scheduled } from './core';
export * from './core';

const MAX_WAIT = 6 * 3600 * 1000;
const timers = new Map<string, { n: Scheduled; handle: ReturnType<typeof setTimeout> }>();
// Shown notifications by ID, so `dismiss` can close them.
const shown = new Map<string, Notification>();
const api = () => (typeof Notification === 'undefined' ? null : Notification);
const visible = () => typeof document === 'undefined' || document.visibilityState === 'visible';

function clear(id: string) {
  const t = timers.get(id);
  if (t) clearTimeout(t.handle);
  timers.delete(id);
}

function arm(n: Scheduled) {
  const wait = n.at - Date.now();
  if (wait <= 0) return;
  const handle = setTimeout(
    () => {
      if (timers.get(n.id)?.n !== n) return;
      if (n.at > Date.now()) return arm(n);
      timers.delete(n.id);
      const N = api();
      if (N?.permission !== 'granted' || (n.quietInForeground && visible())) return;
      try {
        const note = new N(n.title, { body: n.body, tag: n.id });
        shown.set(n.id, note);
        note.onclose = () => {
          if (shown.get(n.id) === note) shown.delete(n.id);
        };
      } catch {
        // Some hosts expose the constructor but refuse it outside a service worker.
      }
    },
    Math.min(wait, MAX_WAIT),
  );
  timers.set(n.id, { n, handle });
}

export const notifications: Notifications = {
  background: false,
  foreground: visible,
  async permission(): Promise<Permission> {
    return api()?.permission ?? 'unsupported';
  },
  async requestPermission(): Promise<Permission> {
    const N = api();
    return N ? await N.requestPermission() : 'unsupported';
  },
  async schedule(n) {
    clear(n.id);
    if (api()) arm(n);
  },
  async cancel(id) {
    clear(id);
  },
  async dismiss(id) {
    clear(id);
    shown.get(id)?.close();
    shown.delete(id);
  },
  async replace(owner, items) {
    const prefix = owner + '.';
    const now = Date.now();
    const want = items
      .filter((n) => n.id.startsWith(prefix) && n.at > now)
      .sort((a, b) => a.at - b.at)
      .slice(0, MAX_PER_OWNER);
    const keep = new Set(want.map((n) => n.id));
    for (const id of [...timers.keys()]) if (id.startsWith(prefix) && !keep.has(id)) clear(id);
    if (!api()) return;
    for (const n of want) {
      const t = timers.get(n.id)?.n;
      if (
        t &&
        t.at === n.at &&
        t.title === n.title &&
        t.body === n.body &&
        t.quietInForeground === n.quietInForeground
      )
        continue;
      clear(n.id);
      arm(n);
    }
  },
  async delivered() {
    return false;
  },
};
