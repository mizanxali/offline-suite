import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Documents, Workspace } from '@suite/workspace';
import { PLACE_PREFIX, ROUTE_PREFIX, byRecent, type Place, type RouteLine } from './schema';
import { listPlaces, listRoutes, readPlace, readRoute } from './places';
import {
  LiveBoard,
  SEND_EVERY_MS,
  locationPacket,
  parseLive,
  stopPacket,
  type Peer,
} from './live';
import type { LatLon } from './pack';

// React state shared by the web and iPhone screens. Uses only React, so it
// runs under React DOM and React Native alike.

const FLUSH_MS = 500;

export function useAnnotations(w: Workspace, space: string) {
  const [places, setPlaces] = useState<ReadonlyMap<string, Place>>(new Map());
  const [routes, setRoutes] = useState<ReadonlyMap<string, RouteLine>>(new Map());
  const [ready, setReady] = useState(false);
  // A pin or route removed here or elsewhere, then revived by a concurrent edit.
  const [revived, setRevived] = useState<string | null>(null);
  const removed = useRef(new Set<string>());
  const pending = useRef(new Set<string>());
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const alive = useRef(true);

  const put = useCallback((doc: string, value: Place | RouteLine | null) => {
    if (!alive.current) return;
    const set = doc.startsWith(PLACE_PREFIX) ? setPlaces : setRoutes;
    (set as (fn: (prev: ReadonlyMap<string, unknown>) => ReadonlyMap<string, unknown>) => void)((prev) => {
      const next = new Map(prev);
      if (value) next.set(doc, value);
      else next.delete(doc);
      return next;
    });
  }, []);

  const refresh = useCallback(
    async (doc: string) => {
      try {
        put(doc, doc.startsWith(PLACE_PREFIX) ? await readPlace(w.data, space, doc) : await readRoute(w.data, space, doc));
      } catch {
        put(doc, null);
      }
    },
    [w, space, put],
  );

  const flushPending = useCallback(async () => {
    clearTimeout(timer.current);
    timer.current = undefined;
    const docs = [...pending.current];
    pending.current.clear();
    for (const doc of docs) await w.data.flush(space, doc).catch(() => w.report('Could not save a map change.'));
  }, [w, space]);

  const flushSoon = useCallback(
    (doc: string) => {
      pending.current.add(doc);
      timer.current ??= setTimeout(() => void flushPending(), FLUSH_MS);
    },
    [flushPending],
  );

  useEffect(() => {
    alive.current = true;
    let version = 0;
    const loadAll = async () => {
      const n = ++version;
      try {
        const [ps, rs] = await Promise.all([listPlaces(w.data, space), listRoutes(w.data, space)]);
        if (!alive.current || n !== version) return;
        setPlaces(new Map(ps.map((p) => [p.doc, p])));
        setRoutes(new Map(rs.map((r) => [r.doc, r])));
        setReady(true);
      } catch {
        if (alive.current) w.report('Could not read your saved places.');
      }
    };
    const off = w.onEvent((e) => {
      if (e.space_id !== space || typeof e.doc_id !== 'string') return;
      const doc = e.doc_id;
      if (!doc.startsWith(PLACE_PREFIX) && !doc.startsWith(ROUTE_PREFIX)) return;
      if (e.type === 'data_changed') {
        if (removed.current.delete(doc)) setRevived(doc);
        void refresh(doc);
      } else if (e.type === 'data_doc_removed') {
        removed.current.add(doc);
        pending.current.delete(doc);
        put(doc, null);
      }
    });
    void loadAll();
    return () => {
      alive.current = false;
      off();
      void flushPending();
    };
  }, [w, space, refresh, put, flushPending]);

  const act = useCallback(
    async <T>(doc: string | null, fn: (data: Documents, space: string) => Promise<T>, failure = 'Could not update the map. Try again.') => {
      try {
        const out = await fn(w.data, space);
        const target = doc ?? (typeof out === 'string' ? out : null);
        if (target) await refresh(target);
        return out;
      } catch {
        w.report(failure);
        return undefined;
      }
    },
    [w, space, refresh],
  );

  const forget = useCallback(
    (doc: string) => {
      removed.current.add(doc);
      pending.current.delete(doc);
      put(doc, null);
    },
    [put],
  );

  const placeList = useMemo(() => [...places.values()].sort(byRecent), [places]);
  const routeList = useMemo(() => [...routes.values()].sort((a, b) => b.created - a.created), [routes]);
  return {
    places: placeList,
    routes: routeList,
    place: (doc: string | null) => (doc ? (places.get(doc) ?? null) : null),
    route: (doc: string | null) => (doc ? (routes.get(doc) ?? null) : null),
    ready,
    revived,
    dismissRevived: () => setRevived(null),
    refresh,
    act,
    forget,
    flushSoon,
    flushPending,
  };
}
export type Annotations = ReturnType<typeof useAnnotations>;

// A controlled text field over a shared text collection: each change is
// applied as an edit from what the user last saw and merged with changes
// from other devices. `value` is the latest stored text.
export function useSharedText(value: string, write: (before: string, after: string) => Promise<string | undefined>) {
  const [draft, setDraft] = useState(value);
  const shown = useRef(value);
  const busy = useRef(0);
  const queue = useRef<Promise<unknown>>(Promise.resolve());
  useEffect(() => {
    if (!busy.current && value !== shown.current) {
      shown.current = value;
      setDraft(value);
    }
  }, [value]);
  const change = useCallback(
    (next: string) => {
      const before = shown.current;
      if (before === next) return;
      shown.current = next;
      setDraft(next);
      busy.current++;
      queue.current = queue.current
        .then(() => write(before, next))
        .catch(() => undefined)
        .then((merged) => {
          busy.current--;
          if (!busy.current && merged !== undefined && merged !== shown.current) {
            shown.current = merged;
            setDraft(merged);
          }
        });
    },
    [write],
  );
  return [draft, change] as const;
}

// A position source the platform supplies, such as the browser's geolocation.
export type Locator = {
  watch(onPos: (pos: LatLon, accuracy: number | null) => void, onError: (message: string) => void): () => void;
};

const sessionId = () =>
  Date.now().toString(36) + '-' + Array.from({ length: 6 }, () => Math.floor(Math.random() * 36).toString(36)).join('');

// Live location. Off on every launch. While on, sends this device's position
// as ephemeral messages to linked devices in reach; shows theirs until they
// stop or go stale. Nothing is stored.
export function useLiveLocation(w: Workspace, address: string, devices: string[], nearby: string[], locator: Locator | null) {
  const board = useRef(new LiveBoard());
  const [peers, setPeers] = useState<Peer[]>([]);
  const [sharing, setSharing] = useState(false);
  const [mine, setMine] = useState<{ pos: LatLon; acc: number | null; source: 'gps' | 'manual' } | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [, tick] = useState(0);
  const linked = useRef<string[]>([]);
  linked.current = devices.filter((d) => d !== address);
  const reach = useRef<string[]>([]);
  reach.current = linked.current.filter((d) => nearby.includes(d));
  const session = useRef(sessionId());
  const seq = useRef(0);
  const latest = useRef(mine);
  latest.current = mine;

  // Receive positions from linked devices only.
  useEffect(() => {
    const off = w.onMessage('maps', ({ packet, from }) => {
      const p = parseLive(packet);
      if (!p) return;
      if (board.current.receive(from, p, linked.current.includes(from))) setPeers(board.current.list());
    });
    const t = setInterval(() => {
      if (board.current.expire()) setPeers(board.current.list());
      tick((n) => n + 1);
    }, 2000);
    return () => {
      off();
      clearInterval(t);
    };
  }, [w]);

  // A device unlinked or out of reach stops showing at once.
  useEffect(() => {
    let changed = false;
    for (const p of board.current.list()) if (!devices.includes(p.from)) changed = board.current.forget(p.from) || changed;
    if (changed) setPeers(board.current.list());
  }, [devices]);

  const send = useCallback(async () => {
    const m = latest.current;
    if (!m) return;
    const content = JSON.stringify(locationPacket(session.current, ++seq.current, m.pos, m.acc, m.source));
    await Promise.all(reach.current.map((peer) => w.send(peer, content, true).catch(() => undefined)));
  }, [w]);

  useEffect(() => {
    if (!sharing) return;
    void send();
    const t = setInterval(() => void send(), SEND_EVERY_MS);
    return () => clearInterval(t);
  }, [sharing, send, mine]);

  // Device position, when the platform has one.
  useEffect(() => {
    if (!sharing || !locator) return;
    setProblem(null);
    return locator.watch(
      (pos, acc) => setMine({ pos, acc, source: 'gps' }),
      (message) => setProblem(message),
    );
  }, [sharing, locator]);

  const stop = useCallback(() => {
    setSharing(false);
    setMine(null);
    const content = JSON.stringify(stopPacket(session.current));
    for (const peer of reach.current) void w.send(peer, content, true).catch(() => undefined);
    session.current = sessionId();
    seq.current = 0;
  }, [w]);

  // Stop telling others where this device is when the screen closes.
  const stopRef = useRef(stop);
  stopRef.current = stop;
  const sharingRef = useRef(sharing);
  sharingRef.current = sharing;
  useEffect(
    () => () => {
      if (sharingRef.current) stopRef.current();
    },
    [],
  );

  return {
    peers,
    fading: (p: Peer) => board.current.fading(p),
    sharing,
    mine,
    problem,
    reachable: reach.current.length,
    start: () => {
      setProblem(null);
      setSharing(true);
    },
    stop,
    // Manual position, for devices without a location source or to share a spot.
    setManual: (pos: LatLon) => setMine({ pos, acc: null, source: 'manual' }),
  };
}
export type Live = ReturnType<typeof useLiveLocation>;

// Plain-language sync state for the header.
export function syncLabel(s: { address: string; devices: string[]; nearby: string[] }) {
  const others = s.devices.filter((d) => d !== s.address);
  const near = others.filter((d) => s.nearby.includes(d)).length;
  if (!others.length) return 'Saved on this device';
  if (near) return near === 1 ? 'Syncing with 1 device' : `Syncing with ${near} devices`;
  return 'Offline · changes sync when your devices reconnect';
}
