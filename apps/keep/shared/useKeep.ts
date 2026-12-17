import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Documents, Workspace } from '@suite/workspace';
import { PREFIX, type Note } from './schema';
import { listNotes, readNote } from './notes';

// React state shared by the web and iPhone screens. Uses only React, so it
// runs under React DOM and React Native alike.

const FLUSH_MS = 500;

export function useNotes(w: Workspace, space: string) {
  const [notes, setNotes] = useState<ReadonlyMap<string, Note>>(new Map());
  const [ready, setReady] = useState(false);
  // Notes that were removed here or elsewhere, then revived by a concurrent edit.
  const [revived, setRevived] = useState<ReadonlySet<string>>(new Set());
  // The last note another device deleted, so an open editor can explain why it closed.
  const [gone, setGone] = useState<string | null>(null);
  const removed = useRef(new Set<string>());
  const pending = useRef(new Set<string>());
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const alive = useRef(true);

  const put = useCallback((doc: string, note: Note | null) => {
    if (!alive.current) return;
    setNotes((prev) => {
      const next = new Map(prev);
      if (note) next.set(doc, note);
      else next.delete(doc);
      return next;
    });
  }, []);

  const refresh = useCallback(
    async (doc: string) => {
      try {
        put(doc, await readNote(w.data, space, doc));
      } catch {
        // A removed name refuses reads.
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
    for (const doc of docs)
      await w.data.flush(space, doc).catch(() => w.report('Could not save a note.'));
  }, [w, space]);

  // Typing flushes on a throttle, about twice a second.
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
        const all = await listNotes(w.data, space);
        if (!alive.current || n !== version) return;
        setNotes(new Map(all.map((note) => [note.doc, note])));
        setReady(true);
      } catch {
        if (alive.current) w.report('Could not read your notes.');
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
        removed.current.add(doc);
        pending.current.delete(doc);
        put(doc, null);
        if (e.by === 'peer') setGone(doc);
      }
    });
    void loadAll();
    return () => {
      alive.current = false;
      off();
      void flushPending();
    };
  }, [w, space, refresh, put, flushPending]);

  // Runs a note operation, reports failure and re-reads the note.
  const act = useCallback(
    async <T>(doc: string | null, fn: (data: Documents, space: string) => Promise<T>) => {
      try {
        const out = await fn(w.data, space);
        if (doc) await refresh(doc);
        return out;
      } catch {
        w.report('Could not update the note. Try again.');
        return undefined;
      }
    },
    [w, space, refresh],
  );

  const forget = useCallback((doc: string) => {
    removed.current.add(doc);
    put(doc, null);
  }, [put]);

  const list = useMemo(() => [...notes.values()], [notes]);
  return {
    notes: list,
    get: (doc: string | null) => (doc ? notes.get(doc) ?? null : null),
    ready,
    revived,
    dismissRevived: (doc: string) =>
      setRevived((s) => {
        const next = new Set(s);
        next.delete(doc);
        return next;
      }),
    gone,
    clearGone: () => setGone(null),
    refresh,
    act,
    forget,
    flushSoon,
    flushPending,
  };
}
export type Keep = ReturnType<typeof useNotes>;

// A controlled text field over a shared text collection. Each keystroke is
// applied as an edit from what the user last saw, in order, and merged with
// changes from other devices. `value` is the latest stored text.
export function useSharedText(
  value: string,
  write: (before: string, after: string) => Promise<string | undefined>,
) {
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

// Plain-language sync state for the header.
export function syncLabel(s: { address: string; devices: string[]; nearby: string[] }) {
  const others = s.devices.filter((d) => d !== s.address);
  const near = others.filter((d) => s.nearby.includes(d)).length;
  if (!others.length) return 'Saved on this device';
  if (near) return near === 1 ? 'Syncing with 1 device' : `Syncing with ${near} devices`;
  return 'Offline · changes sync when your devices reconnect';
}
