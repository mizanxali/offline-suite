import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import { PAD, readPad, savePad, type Workspace } from '@suite/workspace';
export { Boundary, errorText, type BoundaryProps } from './boundary';
export const palette = {
  ink: '#161e2e',
  muted: '#525967',
  accent: '#0057fc',
  paper: '#f7f8fa',
  rule: '#dbdee3',
};
export function short(address: string) {
  return address.slice(0, 9) + '…' + address.slice(-5);
}
export function useWorkspace(w: Workspace) {
  return useSyncExternalStore(w.subscribe, w.snapshot);
}
export function usePad(w: Workspace, space: string) {
  const [base, setBase] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [remote, setRemote] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const dirty = base !== null && base !== draft;
  useEffect(() => {
    let version = 0;
    let active = true;
    const load = async () => {
      const n = ++version;
      try {
        const value = await readPad(w.data, space);
        if (!active || n !== version) return;
        if (dirty || busy) {
          setRemote(value);
          return;
        }
        if (value !== base) {
          setDraft(value);
          setBase(value);
          setSaved(false);
        }
        setRemote(null);
      } catch {
        if (active) w.report('Could not read the shared pad.');
      }
    };
    const off = w.onEvent((e) => {
      if (
        e.space_id === space &&
        e.doc_id === PAD &&
        (e.type === 'data_changed' || e.type === 'data_doc_removed')
      )
        void load();
    });
    void load();
    return () => {
      active = false;
      off();
    };
  }, [w, space, dirty, busy, base]);
  const save = useCallback(async () => {
    if (busy || !dirty || base === null) return;
    setBusy(true);
    try {
      if (await savePad(w.data, space, base, draft)) {
        setBase(draft);
        setSaved(true);
        setRemote(null);
      } else setRemote(await readPad(w.data, space));
    } catch {
      w.report('Could not save the pad. Your draft is still here.');
    } finally {
      setBusy(false);
    }
  }, [w, space, busy, dirty, base, draft]);
  const conflict = remote !== null && remote !== base && !busy;
  return {
    draft,
    edit: (v: string) => {
      setDraft(v);
      setSaved(false);
    },
    save,
    remote,
    conflict,
    reload: () => {
      if (remote !== null) {
        setDraft(remote);
        setBase(remote);
        setRemote(null);
      }
    },
    disabled: base === null || busy,
    canSave: dirty && !busy && !conflict,
    status: busy
      ? 'Saving…'
      : base === null
        ? 'Loading…'
        : conflict
          ? 'Another edit arrived'
          : dirty
            ? 'Unsaved draft'
            : saved
              ? 'Saved locally'
              : 'Shared with linked devices',
  };
}
