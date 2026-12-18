import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { Workspace } from '@suite/workspace';
import { createBoard, deleteBoard, listBoards, renameBoard } from './board';
import { BoardSession } from './session';
import { BOARD_PREFIX, type Board } from './schema';

// React state shared by the web and iPhone screens. React only: no DOM or
// React Native imports.

export function useBoards(w: Workspace, space: string) {
  const [boards, setBoards] = useState<Board[]>([]);
  const [ready, setReady] = useState(false);
  useEffect(() => {
    let alive = true,
      version = 0;
    const load = async () => {
      const n = ++version;
      try {
        const all = await listBoards(w.data, space);
        if (alive && n === version) {
          setBoards(all);
          setReady(true);
        }
      } catch {
        if (alive) w.report('Could not read your boards.');
      }
    };
    const off = w.onEvent((e) => {
      if (e.space_id !== space || typeof e.doc_id !== 'string' || !e.doc_id.startsWith(BOARD_PREFIX)) return;
      if (e.type === 'data_changed' || e.type === 'data_doc_removed') void load();
    });
    void load();
    return () => {
      alive = false;
      off();
    };
  }, [w, space]);

  const act = useCallback(
    async <T>(fn: () => Promise<T>, problem: string) => {
      try {
        return await fn();
      } catch {
        w.report(problem);
        return undefined;
      }
    },
    [w],
  );
  return {
    boards,
    ready,
    create: (title = '') => act(() => createBoard(w.data, space, title), 'Could not create a board.'),
    rename: (id: string, before: string, after: string) =>
      act(() => renameBoard(w.data, space, id, before, after), 'Could not rename the board.'),
    remove: (id: string) => act(() => deleteBoard(w.data, space, id), 'Could not delete the board.'),
  };
}

/** Opens a board session for as long as the board is shown. */
export function useBoardSession(w: Workspace, space: string, board: string) {
  const [session, setSession] = useState<BoardSession | null>(null);
  useEffect(() => {
    const s = new BoardSession(w, space, board);
    let alive = true;
    s.open()
      .then(() => {
        if (alive) setSession(s);
      })
      .catch(() => {
        if (alive) w.report('Could not open the board.');
      });
    return () => {
      alive = false;
      setSession(null);
      void s.close();
    };
  }, [w, space, board]);
  const subscribe = useCallback(
    (fn: () => void) => (session ? session.subscribe(fn) : () => undefined),
    [session],
  );
  const version = useSyncExternalStore(subscribe, () => session?.version ?? -1);
  return { session, version };
}

/**
 * A controlled text field over shared note text. Each change is applied as an
 * edit from what the user last saw and merged with other devices' edits.
 */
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

/** Plain-language sync state for the header. */
export function syncLabel(s: { address: string; devices: string[]; nearby: string[] }) {
  const others = s.devices.filter((d) => d !== s.address);
  const near = others.filter((d) => s.nearby.includes(d)).length;
  if (!others.length) return 'Saved on this device';
  if (near) return near === 1 ? 'Live with 1 device' : `Live with ${near} devices`;
  return 'Offline · strokes sync when your devices reconnect';
}

export const boardTitle = (b: Pick<Board, 'title'> | null | undefined) => b?.title.trim() || 'Untitled board';
