import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { Workspace } from '@suite/workspace';
import { ChatStore } from './store';
import { summary, type Conversation, type Delivery, type Message } from './schema';

// React state shared by the web and iPhone screens. React only: no DOM or
// React Native imports.

/** Opens the chat store for as long as Chat is shown. */
export function useChatStore(w: Workspace) {
  const [store, setStore] = useState<ChatStore | null>(null);
  useEffect(() => {
    const s = new ChatStore(w);
    let alive = true;
    s.open()
      .then(() => {
        if (alive) setStore(s);
      })
      .catch(() => {
        if (alive) w.report('Could not open Chat.');
      });
    return () => {
      alive = false;
      setStore(null);
      void s.close();
    };
  }, [w]);
  const subscribe = useCallback((fn: () => void) => (store ? store.subscribe(fn) : () => undefined), [store]);
  const version = useSyncExternalStore(subscribe, () => store?.version ?? -1);
  return { store, version };
}

/**
 * The selected conversation, following a contact picked in Contacts, and
 * falling back to nothing when the selected one is deleted.
 */
export function useSelection(store: ChatStore | null) {
  const [selected, setSelected] = useState<string | null>(null);
  const focus = store?.focus ?? null;
  useEffect(() => {
    if (store && focus) {
      setSelected(focus);
      store.focus = null;
    }
  }, [store, focus]);
  const conv = store?.conversation(selected) ?? null;
  return [conv, setSelected] as const;
}

/** A draft per conversation, with throttled typing signals. */
export function useDraft(store: ChatStore | null, conv: Conversation | null) {
  const drafts = useRef(new Map<string, string>());
  const [draft, setDraftState] = useState('');
  const id = conv?.id ?? null;
  useEffect(() => {
    setDraftState(id ? (drafts.current.get(id) ?? '') : '');
  }, [id]);
  const setDraft = useCallback(
    (next: string) => {
      if (!id) return;
      drafts.current.set(id, next);
      setDraftState(next);
      store?.typing(id, next);
    },
    [store, id],
  );
  const send = useCallback(
    async (re?: string) => {
      if (!store || !id) return false;
      const text = drafts.current.get(id) ?? '';
      if (!text.trim()) return false;
      drafts.current.set(id, '');
      setDraftState('');
      const sent = await store.send(id, text, re);
      if (!sent) {
        // Put it back so nothing is lost.
        drafts.current.set(id, text);
        setDraftState(text);
      }
      return !!sent;
    },
    [store, id],
  );
  return { draft, setDraft, send };
}

/** Plain-language delivery state for one outgoing message. */
export function deliveryLabel(m: Message): { state: Delivery; text: string } | null {
  const s = summary(m);
  if (!s) return null;
  const text = {
    queued: 'Waiting to send',
    sent: 'Sent to their device',
    delivered: 'Delivered',
    read: 'Read',
    failed: 'Not sent. Tap to retry',
  }[s];
  return { state: s, text };
}

/** "Sam is typing…", "Sam and Priya are typing…" or null. */
export function typingLine(store: ChatStore, conv: Conversation) {
  const who = store.typingIn(conv.id);
  if (!who.length) return null;
  if (conv.kind === 'direct') return 'Typing…';
  const names = who.map(store.label);
  return names.length === 1
    ? `${names[0]} is typing…`
    : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]} are typing…`;
}

export function timeLabel(at: number, now = Date.now()) {
  const d = new Date(at);
  const today = new Date(now);
  const hm = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  if (d.toDateString() === today.toDateString()) return hm;
  return `${d.toLocaleDateString([], { month: 'short', day: 'numeric' })}, ${hm}`;
}

export function preview(conv: Conversation) {
  const last = conv.messages[conv.messages.length - 1];
  if (!last) return conv.example ? 'Example contact' : 'No messages yet';
  return (last.mine ? 'You: ' : '') + last.text.replace(/\s+/g, ' ').slice(0, 80);
}
