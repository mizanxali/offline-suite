import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { Workspace } from '@suite/workspace';
import { useWorkspace } from '@suite/ui';
import { deleteForeverAndFree, setKeepHere } from './cache';
import { DriveError, dropHolder, listEntries, readEntry, recordHolder } from './drive';
import { releaseBytes, type Release } from './retention';
import { PREFIX, holdersOf, type Entry, type Revision } from './schema';
import { Transfers, TransferError, type Availability } from './transfers';
import { buildTree } from './tree';

// React state shared by the web and iPhone screens. Uses only React, so it
// runs under React DOM and React Native alike.

export function useDrive(w: Workspace, space: string) {
  const net = useWorkspace(w);
  const me = net.address;
  const [entries, setEntries] = useState<ReadonlyMap<string, Entry>>(new Map());
  const [ready, setReady] = useState(false);
  // Entries removed here or elsewhere and then revived by a concurrent edit.
  const [revived, setRevived] = useState<ReadonlySet<string>>(new Set());
  // The last entry another device deleted forever, so an open view can say why it closed.
  const [gone, setGone] = useState<string | null>(null);
  const removed = useRef(new Set<string>());
  // What turning "Keep on this device" off did, per entry document.
  const [notes, setNotes] = useState<ReadonlyMap<string, string>>(new Map());
  const alive = useRef(true);
  const latest = useRef(entries);
  latest.current = entries;

  const transfers = useMemo(
    () =>
      new Transfers(w, space, {
        onSaved: (hash) =>
          void recordHolder(w.data, space, latest.current.values(), hash, w.snapshot().address)
            .then((docs) => docs.forEach((d) => void refreshRef.current(d)))
            .catch(() => w.report('Could not record a downloaded file.')),
      }),
    [w, space],
  );
  useEffect(() => {
    transfers.resume();
    return () => transfers.close();
  }, [transfers]);
  const version = useSyncExternalStore(transfers.subscribe, transfers.getVersion);

  const evicted = useCallback(
    (out: Release[]) => {
      for (const r of out) if (r.evict) transfers.markEvicted(r.hash);
      return out;
    },
    [transfers],
  );
  /** Frees bytes no app wants here any more (retention.ts) and updates availability. */
  const release = useCallback(
    async (hashes: Iterable<string>) => evicted(await releaseBytes(w, space, hashes)),
    [w, space, evicted],
  );
  const releaseRef = useRef(release);
  releaseRef.current = release;

  const put = useCallback((doc: string, entry: Entry | null) => {
    if (!alive.current) return;
    setEntries((prev) => {
      const next = new Map(prev);
      if (entry) next.set(doc, entry);
      else next.delete(doc);
      return next;
    });
  }, []);

  const refresh = useCallback(
    async (doc: string) => {
      try {
        put(doc, await readEntry(w.data, space, doc));
      } catch {
        // A removed name refuses reads.
        put(doc, null);
      }
    },
    [w, space, put],
  );
  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;

  useEffect(() => {
    alive.current = true;
    let version = 0;
    const loadAll = async () => {
      const n = ++version;
      try {
        const all = await listEntries(w.data, space);
        if (!alive.current || n !== version) return;
        setEntries(new Map(all.map((e) => [e.doc, e])));
        setReady(true);
      } catch {
        if (alive.current) w.report('Could not read your files.');
      }
    };
    const off = w.onEvent((e) => {
      if (e.space_id !== space || typeof e.doc_id !== 'string' || !e.doc_id.startsWith(PREFIX))
        return;
      const doc = e.doc_id;
      if (e.type === 'data_changed') {
        if (removed.current.delete(doc)) setRevived((s) => new Set(s).add(doc));
        void refresh(doc);
      } else if (e.type === 'data_doc_removed') {
        const was = latest.current.get(doc);
        removed.current.add(doc);
        put(doc, null);
        if (e.by === 'peer') {
          setGone(doc);
          // Deleted forever on another device: free this device's copy too.
          if (was)
            void releaseRef
              .current(was.revisions.map((r) => r.hash))
              .catch(() => undefined);
        }
      }
    });
    void loadAll();
    return () => {
      alive.current = false;
      off();
    };
  }, [w, space, refresh, put]);

  const list = useMemo(() => [...entries.values()], [entries]);
  const tree = useMemo(() => buildTree(list), [list]);

  // Ask the cache (`files.has`, no read) once per version and session, and
  // make this device's holder records match the answer: claim bytes that are
  // here (for example saved by Photos under the same hash) and withdraw a
  // claim the cache cannot back (evicted by another app, or cleared storage).
  const checked = useRef(new Set<string>());
  useEffect(() => {
    let active = true;
    void (async () => {
      for (const e of list)
        for (const rev of e.current ? [e.current, ...e.conflicts] : []) {
          if (!active) return;
          if (checked.current.has(rev.hash)) continue;
          checked.current.add(rev.hash);
          const here = await transfers.check(rev.hash);
          const all = latest.current.values();
          if (here) {
            const docs = await recordHolder(w.data, space, all, rev.hash, me);
            docs.forEach((d) => void refresh(d));
          } else
            for (const x of all)
              if (x.holders[rev.hash]?.includes(me)) {
                await dropHolder(w.data, space, x, rev.hash, me);
                void refresh(x.doc);
              }
        }
    })().catch(() => undefined);
    return () => {
      active = false;
    };
  }, [list, transfers, w, space, me, refresh]);

  // "Keep on this device": fetch every tip of kept files whenever a holder is reachable.
  useEffect(() => {
    for (const e of list) {
      if (!e.keep.includes(me) || tree.inTrash(e.id)) continue;
      for (const rev of e.current ? [e.current, ...e.conflicts] : []) {
        const status = transfers.status(rev, holdersOf(e, rev));
        if (status.state === 'peer' && !status.note)
          void transfers.download(rev, holdersOf(e, rev)).catch(() => undefined);
      }
    }
  }, [list, tree, transfers, me, version, net.nearby, net.devices]);

  const status = useCallback(
    (entry: Entry, rev: Revision | null = entry.current): Availability | null =>
      rev ? transfers.status(rev, holdersOf(entry, rev)) : null,
    // `version` changes whenever a transfer does.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [transfers, me, version, net.nearby, net.devices],
  );

  /** Opens a revision's bytes, downloading and verifying them as needed. */
  const open = useCallback(
    async (entry: Entry, rev: Revision | null = entry.current) => {
      if (!rev) throw new DriveError('This file has no content yet.');
      try {
        return await transfers.open(rev, holdersOf(entry, rev));
      } catch (e) {
        // A claim this device can no longer back would mislead other devices.
        if (e instanceof TransferError && e.reason !== 'damaged' && transfers.isMissing(rev.hash))
          await dropHolder(w.data, space, entry, rev.hash, me).catch(() => undefined);
        throw e;
      }
    },
    [transfers, w, space, me],
  );

  /** Runs an action, turns failures into a visible message and re-reads touched entries. */
  const act = useCallback(
    async <T>(fn: () => Promise<T>, docs: string[] = []) => {
      try {
        const out = await fn();
        for (const d of docs) await refresh(d);
        return out;
      } catch (e) {
        w.report(
          e instanceof DriveError || e instanceof TransferError
            ? e.message
            : 'Could not update Drive. Try again.',
        );
        return undefined;
      }
    },
    [w, refresh],
  );

  const forget = useCallback(
    (docs: string[]) => {
      for (const d of docs) {
        removed.current.add(d);
        put(d, null);
      }
    },
    [put],
  );

  /**
   * "Keep on this device". Turning it off frees this device's copy of every
   * version when the cache rule allows (retention.ts): another device holds
   * it and no other app wants it here. The result is kept as a note.
   */
  const setKeep = useCallback(
    async (entry: Entry, on: boolean): Promise<Release[]> => {
      const { releases, note } = await setKeepHere(w, space, entry, on, (a) => deviceLabel(a, me));
      evicted(releases);
      setNotes((n) => {
        const next = new Map(n);
        if (note) next.set(entry.doc, note);
        else next.delete(entry.doc);
        return next;
      });
      await refresh(entry.doc);
      return releases;
    },
    [w, space, me, evicted, refresh],
  );

  /**
   * Delete forever: removes the entries everywhere, then frees the bytes of
   * every version on this device unless another app still uses them.
   */
  const deleteForever = useCallback(
    async (docs: string[]) => {
      const entries = docs.map((d) => latest.current.get(d)).filter((e): e is Entry => !!e);
      const out = await deleteForeverAndFree(w, space, entries);
      forget(docs);
      return evicted(out);
    },
    [w, space, forget, evicted],
  );

  return {
    me,
    net,
    entries: list,
    tree,
    get: (doc: string | null) => (doc ? (entries.get(doc) ?? null) : null),
    byId: (id: string | null) => (id ? (tree.entries.get(id) ?? null) : null),
    ready,
    transfers,
    status,
    open,
    act,
    refresh,
    forget,
    setKeep,
    deleteForever,
    /** What turning "Keep on this device" off did for this entry, if anything. */
    keepNote: (doc: string) => notes.get(doc) ?? null,
    revived,
    dismissRevived: (doc: string) =>
      setRevived((s) => {
        const next = new Set(s);
        next.delete(doc);
        return next;
      }),
    gone,
    clearGone: () => setGone(null),
  };
}
export type Drive = ReturnType<typeof useDrive>;

/** A short label for a device address: "This device", or the shell's short form. */
export function deviceLabel(address: string, me: string) {
  if (address === me) return 'this device';
  return address.length > 16 ? address.slice(0, 6) + '…' + address.slice(-4) : address;
}

/** Plain-language availability for badges and screen readers. */
export function availabilityLabel(a: Availability | null) {
  if (!a) return 'Empty';
  switch (a.state) {
    case 'checking':
      return 'Checking this device…';
    case 'local':
      return 'On this device';
    case 'peer':
      return a.note ? 'Retry from a connected device' : 'Available from a connected device';
    case 'transferring':
      return a.direct ? 'Transferring over a direct link…' : 'Transferring…';
    case 'unavailable':
      return 'Unavailable';
  }
}

/** Plain-language sync state for the header. */
export function syncLabel(s: { address: string; devices: string[]; nearby: string[] }) {
  const others = s.devices.filter((d) => d !== s.address);
  const near = others.filter((d) => s.nearby.includes(d)).length;
  if (!others.length) return 'Saved on this device';
  if (near) return near === 1 ? 'Connected to 1 device' : `Connected to ${near} devices`;
  return 'Offline · changes sync when your devices reconnect';
}

export function when(ms: number) {
  if (!ms) return '';
  const d = new Date(ms);
  const today = new Date();
  return d.toDateString() === today.toDateString()
    ? d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })
    : d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
}
