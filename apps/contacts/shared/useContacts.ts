import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Documents, Workspace } from '@suite/workspace';
import { fromByteArray } from '@suite/workspace/files';
import { PREFIX, type Avatar, type Contact } from './schema';
import {
  cleanDraft,
  emptyDraft,
  listContacts,
  readContact,
  rebaseDraft,
  sameDraft,
  toDraft,
  validateDraft,
  type Draft,
} from './contacts';
import {
  CONTACTS_INBOX,
  dropReceived,
  keepReceived,
  listReceived,
  receivedFrom,
  sendCard,
  type Received,
  type SharedCard,
} from './share';

// React state shared by the web and iPhone screens. React only: no DOM or
// React Native imports.

export function useContacts(w: Workspace, space: string) {
  const [cards, setCards] = useState<ReadonlyMap<string, Contact>>(new Map());
  const [ready, setReady] = useState(false);
  // Cards removed here or elsewhere, then revived by a concurrent edit.
  const [revived, setRevived] = useState<ReadonlySet<string>>(new Set());
  // The last card another device deleted, so an open card can explain why it closed.
  const [gone, setGone] = useState<string | null>(null);
  // Cards other people shared, kept on this device (`contacts.local`) until saved or dismissed.
  const [inbox, setInbox] = useState<Received[]>([]);
  // Delivery of cards this device sent, by message ID.
  const [sent, setSent] = useState<Readonly<Record<string, 'sending' | 'delivered' | 'failed'>>>({});
  const removed = useRef(new Set<string>());
  const alive = useRef(true);

  const put = useCallback((doc: string, card: Contact | null) => {
    if (!alive.current) return;
    setCards((prev) => {
      const next = new Map(prev);
      if (card) next.set(doc, card);
      else next.delete(doc);
      return next;
    });
  }, []);
  const refresh = useCallback(
    async (doc: string) => put(doc, await readContact(w.data, space, doc)),
    [w, space, put],
  );

  useEffect(() => {
    alive.current = true;
    let version = 0;
    const loadAll = async () => {
      const n = ++version;
      try {
        const all = await listContacts(w.data, space);
        if (!alive.current || n !== version) return;
        setCards(new Map(all.map((c) => [c.doc, c])));
        setReady(true);
      } catch {
        if (alive.current) w.report('Could not read your contacts.');
      }
    };
    const add = (r: Received) => {
      if (alive.current) setInbox((list) => (list.some((x) => x.id === r.id) ? list : [...list, r]));
    };
    // Shared cards, including ones the workspace held while Contacts was
    // closed. Each is kept on the device before the inbox lets go of it.
    const offMessages = w.onMessage(
      'contacts',
      async (m) => {
        const r = receivedFrom(m.event);
        if (!r) return;
        try {
          await keepReceived(w.data, r);
        } catch {
          w.report('Could not keep a received card.');
        }
        add(r);
      },
      CONTACTS_INBOX,
    );
    void listReceived(w.data)
      .then((list) => list.forEach(add))
      .catch(() => undefined);
    const off = w.onEvent((e) => {
      if (e.type === 'message_delivered' || e.type === 'message_failed') {
        const id = e.message_id;
        if (typeof id === 'string')
          setSent((s) => (id in s ? { ...s, [id]: e.type === 'message_delivered' ? 'delivered' : 'failed' } : s));
        return;
      }
      if (e.space_id !== space || typeof e.doc_id !== 'string' || !e.doc_id.startsWith(PREFIX)) return;
      const doc = e.doc_id;
      if (e.type === 'data_changed') {
        if (removed.current.delete(doc)) setRevived((s) => new Set(s).add(doc));
        void refresh(doc);
      } else if (e.type === 'data_doc_removed') {
        removed.current.add(doc);
        put(doc, null);
        if (e.by === 'peer') setGone(doc);
      }
    });
    void loadAll();
    return () => {
      alive.current = false;
      off();
      offMessages();
      // Every operation flushes before returning, so nothing is pending here.
      void w.data.flushAll().catch(() => undefined);
    };
  }, [w, space, refresh, put]);

  /** Runs a card operation, reports failure and re-reads the card. */
  const act = useCallback(
    async <T>(doc: string | null, fn: (data: Documents, space: string) => Promise<T>, failure = 'Could not update the contact. Try again.') => {
      try {
        const out = await fn(w.data, space);
        if (doc) await refresh(doc);
        else if (typeof out === 'string' && out.startsWith(PREFIX)) await refresh(out);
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
      put(doc, null);
    },
    [put],
  );

  /** Sends a card to one peer address and tracks its delivery. */
  const share = useCallback(
    async (peer: string, card: SharedCard) => {
      try {
        const id = await sendCard(w, peer, card);
        if (alive.current) setSent((s) => ({ ...s, [id]: s[id] ?? 'sending' }));
        return id;
      } catch {
        w.report('Could not send the card. Check the address and try again.');
        return null;
      }
    },
    [w],
  );

  const list = useMemo(() => [...cards.values()], [cards]);
  return {
    contacts: list,
    get: (doc: string | null) => (doc ? (cards.get(doc) ?? null) : null),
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
    inbox,
    dismissReceived: (id: string) => {
      setInbox((list) => list.filter((r) => r.id !== id));
      void dropReceived(w.data, id).catch(() => undefined);
    },
    sent,
    share,
    refresh,
    act,
    forget,
  };
}
export type Book = ReturnType<typeof useContacts>;

/**
 * Editor state for one card: the card as it was when editing began (`base`)
 * and the user's `draft`. When the stored card changes underneath, the draft
 * is rebased so untouched fields follow the other device and touched fields
 * keep the user's value. `conflicts` lists fields both sides changed.
 */
export function useDraft(card: Contact | null) {
  const [state, setState] = useState(() => {
    const start = card ? toDraft(card) : emptyDraft();
    return { base: start, draft: start, conflicts: [] as string[], updated: false };
  });
  useEffect(() => {
    if (!card) return;
    const current = toDraft(card);
    setState((s) => {
      if (JSON.stringify(current) === JSON.stringify(s.base)) return s;
      const merged = rebaseDraft(s.base, s.draft, current);
      return {
        base: current,
        draft: merged.draft,
        conflicts: [...new Set([...s.conflicts, ...merged.conflicts])],
        updated: true,
      };
    });
  }, [card]);
  const { base, draft, conflicts, updated } = state;
  const problems = useMemo(() => validateDraft(draft), [draft]);
  const set = useCallback(
    (fn: (d: Draft) => Draft) => setState((s) => ({ ...s, draft: fn(s.draft) })),
    [],
  );
  return {
    base,
    draft,
    set,
    edit: <K extends keyof Draft>(key: K, value: Draft[K]) => set((d) => ({ ...d, [key]: value })),
    dirty: !sameDraft(base, draft),
    problems,
    valid: !Object.keys(problems).length,
    clean: () => cleanDraft(draft),
    conflicts,
    updated,
    dismissUpdated: () => setState((s) => ({ ...s, conflicts: [], updated: false })),
  };
}
export type Editor = ReturnType<typeof useDraft>;

export type AvatarState =
  | { status: 'none' }
  | { status: 'local'; uri: string }
  | { status: 'fetching' }
  | { status: 'unavailable' };

/**
 * An avatar as a data URI. Bytes come from this device's file cache; when
 * missing, they are requested once from the device that holds them, and
 * again whenever a device links or comes into range.
 */
export function useAvatar(w: Workspace, avatar: Avatar | null): AvatarState {
  const [state, setState] = useState<AvatarState>({ status: avatar ? 'fetching' : 'none' });
  const hash = avatar?.hash ?? null;
  const mime = avatar?.mime ?? '';
  const holder = avatar?.holder ?? '';
  const size = avatar?.size ?? 0;
  useEffect(() => {
    if (!hash) {
      setState({ status: 'none' });
      return;
    }
    let alive = true;
    const read = async () => {
      const bytes = await w.files.read(hash).catch(() => null);
      if (!alive) return false;
      if (bytes) setState({ status: 'local', uri: `data:${mime};base64,${fromByteArray(bytes)}` });
      return !!bytes;
    };
    const ask = async () => {
      if (await read()) return;
      const { address, devices } = w.snapshot();
      if (holder === address || !devices.includes(holder)) {
        setState({ status: 'unavailable' });
        return;
      }
      setState({ status: 'fetching' });
      await w.files.request(holder, hash, size).catch(() => alive && setState({ status: 'unavailable' }));
    };
    const off = w.onEvent((e) => {
      if (e.type === 'asset_saved' && e.hash === hash) void read();
      else if (e.type === 'data_attachment_unavailable' && e.hash === hash) setState({ status: 'unavailable' });
      else if ((e.type === 'neighbor_discovered' && e.peer_id === holder) || e.type === 'device_linked') void ask();
    });
    void ask();
    return () => {
      alive = false;
      off();
    };
  }, [w, hash, mime, holder, size]);
  return state;
}

/** Plain-language sync state for the header. */
export function syncLabel(s: { address: string; devices: string[]; nearby: string[] }) {
  const others = s.devices.filter((d) => d !== s.address);
  const near = others.filter((d) => s.nearby.includes(d)).length;
  if (!others.length) return 'Saved on this device';
  if (near) return near === 1 ? 'Syncing with 1 device' : `Syncing with ${near} devices`;
  return 'Offline · changes sync when your devices reconnect';
}
