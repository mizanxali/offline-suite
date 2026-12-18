import { useEffect, useState, useSyncExternalStore } from 'react';
import type { Workspace } from '@suite/workspace';
import { CallManager, type Call, type MeetSnapshot } from './calls';
import type { MediaFactory } from './media';
import { duration } from './schema';

// React glue shared by the web and iPhone screens. React only: no DOM or
// React Native imports.

const EMPTY: MeetSnapshot = { ready: false, me: '', call: null, log: [], names: {}, media: 0 };
const noop = () => () => {};

/** One call manager for the life of the screen. Unmounting ends a call in progress and releases media. */
export function useMeet(workspace: Workspace, media: MediaFactory) {
  const [manager, setManager] = useState<CallManager | null>(null);
  useEffect(() => {
    const m = new CallManager(workspace, media);
    let live = true;
    m.open().then(
      () => live && setManager(m),
      () => workspace.report('Could not open the call log.'),
    );
    return () => {
      live = false;
      void m.close();
    };
  }, [workspace, media]);
  const snap = useSyncExternalStore(manager?.subscribe ?? noop, manager?.snapshot ?? (() => EMPTY));
  return { manager, ...snap };
}

/** Re-renders every second while a call is connected, for its timer. */
export function useClock(on: boolean) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!on) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [on]);
  return now;
}

export function shortAddress(address: string) {
  return address.length > 16 ? `${address.slice(0, 6)}…${address.slice(-5)}` : address;
}

/** A person's label: their Contacts name, "My device", or the short address. */
export function nameOf(names: Record<string, string>, address: string) {
  return names[address] || shortAddress(address);
}

export function statusLine(call: Call, now: number) {
  switch (call.phase) {
    case 'outgoing':
      return call.reachable ? 'Ringing…' : 'Not in reach yet · still trying';
    case 'incoming':
      return call.video ? 'Incoming video call' : 'Incoming call';
    case 'connecting':
      return 'Connecting…';
    case 'connected':
      return duration(now - (call.connectedAt ?? now));
    case 'reconnecting':
      return 'Reconnecting…';
    case 'ended':
      return call.note ?? 'Call ended';
  }
}

export function when(at: number, now = Date.now()) {
  const d = new Date(at);
  const today = new Date(now);
  const sameDay = d.toDateString() === today.toDateString();
  const time = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  if (sameDay) return time;
  const y = new Date(now - 86_400_000);
  if (d.toDateString() === y.toDateString()) return `Yesterday ${time}`;
  return d.toLocaleDateString([], { month: 'short', day: 'numeric' }) + ' ' + time;
}
