// Local notifications, shared by every platform implementation.
//
// `index.ts` is the browser and Mac implementation (page timers plus the
// Notification API where it exists). `native.ts` is the iPhone implementation,
// which hands notifications to iOS so they arrive while the app is closed.
// Metro picks `native.ts` through this package's `react-native` field.

export type Permission = 'granted' | 'denied' | 'default' | 'unsupported';

export type Scheduled = {
  /**
   * Owner-prefixed ID, for example `tasks.<taskId>@<at>`. Put the fire time in
   * the ID so a moved item gets a new ID and the old notification is cancelled.
   */
  id: string;
  /** Fire time in ms since 1970. Times already past are not scheduled. */
  at: number;
  title: string;
  body?: string;
  /**
   * Show nothing while the app is in the foreground, because the open screen
   * shows its own banner. Background and closed delivery are unaffected.
   */
  quietInForeground?: boolean;
};

export interface Notifications {
  /**
   * True when the OS shows scheduled notifications while the app is in the
   * background or closed (iPhone). False on web and Mac, where a notification
   * needs the page open and the apps' own in-app timers already cover it.
   */
  readonly background: boolean;
  /** Whether the app is in the foreground right now. */
  foreground(): boolean;
  permission(): Promise<Permission>;
  requestPermission(): Promise<Permission>;
  /** Schedule or replace one notification. Asks for permission once if it was never asked. */
  schedule(n: Scheduled): Promise<void>;
  /** Cancel a scheduled notification. One already shown stays in Notification Center. */
  cancel(id: string): Promise<void>;
  /**
   * Cancel a scheduled notification and also withdraw it from Notification
   * Center if it was already shown, for alerts that stop being true, such as
   * an incoming call that ended.
   */
  dismiss(id: string): Promise<void>;
  /**
   * Make the scheduled notifications whose IDs start with `${owner}.` exactly
   * `items` (the soonest MAX_PER_OWNER of them): cancels the rest, adds new
   * ones and leaves unchanged ones alone.
   */
  replace(owner: string, items: readonly Scheduled[]): Promise<void>;
  /** True when `id` was handed to the OS for a time that has passed, so the OS already showed it. */
  delivered(id: string): Promise<boolean>;
}

/** iOS keeps at most 64 pending local notifications for the whole app. */
export const MAX_PER_OWNER = 24;
/** An in-app reminder firing this much after its time was delayed by suspension. */
export const LATE_GRACE_MS = 5000;

/**
 * Hands one app's in-app reminder plan to OS notifications without showing a
 * reminder twice.
 *
 * - While the app's screen is open, its in-app timers show the banner and the
 *   OS notification is quiet in the foreground. In the background or when the
 *   app is closed, the OS shows it.
 * - `release()` (screen closed) reschedules the same plan with foreground
 *   banners, because no in-app timer is left to show them.
 * - `shownByOs` tells an in-app timer that fires late, or while the app is in
 *   the background, that the OS already showed that reminder.
 *
 * Everything is a no-op where `background` is false (web, Mac and Node tests),
 * so there the in-app timers and browser notifications stay the only path.
 */
export class ReminderHandoff {
  private last: Scheduled[] = [];
  private planned = false;
  private open = true;
  constructor(
    readonly owner: string,
    private n: Notifications,
  ) {}
  get active() {
    return this.n.background;
  }
  id(local: string) {
    return `${this.owner}.${local}`;
  }
  /** Replace the OS schedule with this plan. Call only once the app's records are loaded. */
  plan(items: readonly Omit<Scheduled, 'quietInForeground'>[]) {
    if (!this.n.background) return;
    this.open = true;
    this.planned = true;
    this.last = [...items];
    this.push();
  }
  /** The screen is closing. Keep the plan, with foreground banners. */
  release() {
    if (!this.n.background || !this.planned || !this.open) return;
    this.open = false;
    this.push();
  }
  /** Whether an in-app reminder for `id`, due at `at`, would repeat an OS notification. */
  async shownByOs(id: string, at: number, now = Date.now()) {
    if (!this.n.background) return false;
    if (now - at < LATE_GRACE_MS && this.n.foreground()) return false;
    return this.n.delivered(id).catch(() => false);
  }
  private push() {
    const quiet = this.open;
    void this.n
      .replace(
        this.owner,
        this.last.map((x) => ({ ...x, quietInForeground: quiet })),
      )
      .catch(() => undefined);
  }
}
