// React hooks shared by the web and iPhone views. React only: no DOM or
// React Native imports.
import { useEffect, useState, useSyncExternalStore } from 'react';
import type { Snapshot, Workspace } from '@suite/workspace';
import { DocSession, mayRestructure, type DocState } from './session';
import { createDocument, listDocuments } from './store';
import type { DocMeta } from './schema';

/** Documents in the space, refreshed whenever a `docs.doc.*` record changes on any device. */
export function useDocuments(w: Workspace, space: string) {
  const [docs, setDocs] = useState<DocMeta[] | null>(null);
  useEffect(() => {
    let active = true,
      version = 0;
    const load = () => {
      const n = ++version;
      listDocuments(w.data, space)
        .then((list) => {
          if (active && n === version) setDocs(list);
        })
        .catch(() => active && w.report('Could not read your documents.'));
    };
    const off = w.onEvent((e) => {
      if (e.space_id !== space || typeof e.doc_id !== 'string' || !e.doc_id.startsWith('docs.doc.'))
        return;
      if (e.type === 'data_changed' || e.type === 'data_doc_removed') load();
    });
    load();
    return () => {
      active = false;
      off();
    };
  }, [w, space]);
  const create = async () => {
    try {
      return await createDocument(w.data, space);
    } catch {
      w.report('Could not create a document.');
      return null;
    }
  };
  return { docs, create };
}

const EMPTY: DocState = {
  phase: 'loading',
  text: '',
  selection: { start: 0, end: 0 },
  title: '',
  trashed: false,
  save: 'saved',
  waiting: 0,
  sections: 0,
  warning: null,
  version: 0,
  remote: null,
};
const noop = () => () => {};

/** One open document session for the lifetime of the component. Flushes and unsubscribes on unmount. */
export function useDocSession(w: Workspace, space: string, docId: string) {
  const [session, setSession] = useState<DocSession | null>(null);
  useEffect(() => {
    const s = new DocSession(w, space, docId, {
      canRestructure: () => mayRestructure(w.snapshot()),
    });
    setSession(s);
    s.open().catch(() => w.report('Could not open the document.'));
    return () => {
      void s.close().catch(() => w.report('Could not save the document.'));
    };
  }, [w, space, docId]);
  const state = useSyncExternalStore(
    session?.subscribe ?? noop,
    session?.getState ?? (() => EMPTY),
  );
  return { session, state };
}

/** The connection indicator: whether edits can reach another device right now. */
export function connection(s: Snapshot) {
  const others = s.devices.filter((d) => d !== s.address);
  const near = others.filter((d) => s.nearby.includes(d)).length;
  if (!others.length)
    return { live: false, label: 'This device only', detail: 'Link a device to share documents.' };
  if (near)
    return {
      live: true,
      label: near === 1 ? 'Connected to 1 device' : `Connected to ${near} devices`,
      detail: 'Edits reach your other device as you type.',
    };
  return {
    live: false,
    label: 'Offline',
    detail: 'Edits are saved here and merge when your devices reconnect.',
  };
}

export function saveLabel(st: DocState) {
  if (st.phase === 'loading') return 'Opening…';
  if (st.save === 'error') return 'Not saved';
  if (st.save === 'saving') return 'Saving…';
  return 'Saved on this device';
}
