import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { Asset } from '@suite/contracts';
import type { Workspace } from '@suite/workspace';
import { AssetTracker } from './assets';
import { SlideImageCache } from './cache';
import { createDeck, listDecks, trashDeck } from './deck';
import { PresenterLink, RemoteLink } from './present';
import { Presenter, Remote } from './remote';
import { DECK_PREFIX, parseAsset, type DeckMeta } from './schema';
import { DeckSession } from './session';

// React state shared by the web and iPhone screens. React only: no DOM or
// React Native imports.

export function useDecks(w: Workspace, space: string) {
  const [decks, setDecks] = useState<DeckMeta[]>([]);
  const [ready, setReady] = useState(false);
  useEffect(() => {
    let alive = true,
      version = 0;
    const load = async () => {
      const n = ++version;
      try {
        const all = await listDecks(w.data, space);
        if (alive && n === version) {
          setDecks(all);
          setReady(true);
        }
      } catch {
        if (alive) w.report('Could not read your decks.');
      }
    };
    const off = w.onEvent((e) => {
      if (e.space_id !== space || typeof e.doc_id !== 'string' || !e.doc_id.startsWith(DECK_PREFIX)) return;
      if (e.type === 'data_changed' || e.type === 'data_doc_removed') void load();
    });
    void load();
    return () => {
      alive = false;
      off();
    };
  }, [w, space]);
  // Frees image bytes once no slide (and no other app) uses them, while Slides is open.
  useEffect(() => {
    const cache = new SlideImageCache(w, space);
    void cache.start().catch(() => undefined);
    return () => cache.close();
  }, [w, space]);
  return {
    decks,
    ready,
    create: async (title = '') => {
      try {
        return (await createDeck(w.data, space, title)).deck;
      } catch {
        w.report('Could not create a deck.');
        return null;
      }
    },
    trash: async (deck: string) => {
      try {
        await trashDeck(w.data, space, deck);
      } catch {
        w.report('Could not delete the deck.');
      }
    },
  };
}

/** Opens a deck for as long as it is shown. Flushes typing and unsubscribes on unmount. */
export function useDeck(w: Workspace, space: string, deck: string | null) {
  const [session, setSession] = useState<DeckSession | null>(null);
  useEffect(() => {
    if (!deck) {
      setSession(null);
      return;
    }
    const s = new DeckSession(w, space, deck);
    let alive = true;
    s.open()
      .then(() => {
        if (alive) setSession(s);
      })
      .catch(() => {
        if (alive) w.report('Could not open the deck.');
      });
    return () => {
      alive = false;
      setSession(null);
      void s.close().catch(() => undefined);
    };
  }, [w, space, deck]);
  const subscribe = useCallback((fn: () => void) => (session ? session.subscribe(fn) : () => undefined), [session]);
  const version = useSyncExternalStore(subscribe, () => session?.version ?? -1);
  return { session, version };
}

/** Tracks image bytes for an open deck and records this device as a holder after a download. */
export function useAssets(w: Workspace, space: string, session: DeckSession | null) {
  const [tracker] = useState(() => new AssetTracker(w, space, { onSaved: (hash) => void current.current?.recordHolder(hash) }));
  const current = useRef<DeckSession | null>(session);
  current.current = session;
  useEffect(() => {
    tracker.start();
    return () => tracker.close();
  }, [tracker]);
  const subscribe = useCallback((fn: () => void) => tracker.subscribe(fn), [tracker]);
  const version = useSyncExternalStore(subscribe, tracker.getVersion);
  const deckVersion = session?.version ?? -1;
  useEffect(() => {
    if (session) tracker.watch(session.imageRefs());
  }, [tracker, session, deckVersion]);
  return { tracker, version };
}

/**
 * Loads verified bytes for `hash` once they are local and turns them into
 * something an image element can show (a blob URL on the web, a cached file
 * on iPhone). `release` frees it.
 */
export function useImageSource(
  tracker: AssetTracker,
  hash: string | null,
  local: boolean,
  toSource: (bytes: Uint8Array, hash: string, mime: string) => Promise<string> | string,
  release?: (source: string) => void,
) {
  const [source, setSource] = useState<string | null>(null);
  useEffect(() => {
    if (!hash || !local) {
      setSource(null);
      return;
    }
    let alive = true;
    let made: string | null = null;
    void (async () => {
      const bytes = await tracker.read(hash);
      if (!alive || !bytes) return;
      const st = tracker.status(hash);
      made = await toSource(bytes, hash, st.status === 'local' ? st.mime : 'image/png');
      if (alive) setSource(made);
      else if (made) release?.(made);
    })().catch(() => undefined);
    return () => {
      alive = false;
      if (made) release?.(made);
    };
    // toSource and release are module-level helpers on both platforms.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tracker, hash, local]);
  return source;
}

/**
 * A controlled text field over shared text. Each change is applied as an
 * edit from what the person last saw and merged with other devices' edits.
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

/** Presents a deck from this device while mounted; ends the presentation on unmount. */
export function usePresenter(w: Workspace, session: DeckSession | null, start: string | null) {
  const [link, setLink] = useState<PresenterLink | null>(null);
  const ready = !!session && session.slides.length > 0;
  useEffect(() => {
    if (!session || !ready) return;
    const p = new Presenter(session.deck, session.slides.map((s) => s.id), start);
    const l = new PresenterLink(w, p);
    l.start();
    setLink(l);
    return () => {
      l.stop();
      setLink(null);
    };
    // Start position is read once; later moves come from the link.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [w, session, ready]);
  const order = session?.slides.map((s) => s.id).join(',') ?? '';
  useEffect(() => {
    if (link && session) link.setOrder(session.slides.map((s) => s.id));
  }, [link, session, order]);
  const subscribe = useCallback((fn: () => void) => (link ? link.subscribe(fn) : () => undefined), [link]);
  useSyncExternalStore(subscribe, () => link?.version ?? -1);
  return link;
}

/** A remote control for whatever presentation a linked device is running. */
export function useRemote(w: Workspace) {
  const [link] = useState(() => new RemoteLink(w, new Remote()));
  useEffect(() => {
    link.start();
    return () => link.stop();
  }, [link]);
  useSyncExternalStore(link.subscribe, link.getVersion);
  return link;
}

/**
 * Images other apps offered with `asset.selected` while Slides is open. The
 * events are in-process and transient, so this is only an inbox for the
 * current screen; the slide stores the reference durably once inserted.
 */
export function useAssetInbox(w: Workspace) {
  const [offers, setOffers] = useState<{ asset: Asset; at: number }[]>([]);
  const [problem, setProblem] = useState<string | null>(null);
  useEffect(
    () =>
      w.onIntegration((e) => {
        if (e.type !== 'asset.selected') return;
        const parsed = parseAsset(e.asset);
        if ('reason' in parsed) {
          setProblem(parsed.reason);
          return;
        }
        setProblem(null);
        setOffers((list) => [{ asset: parsed.asset, at: Date.now() }, ...list.filter((o) => o.asset.hash !== parsed.asset.hash)].slice(0, 4));
      }),
    [w],
  );
  return {
    offers,
    problem,
    dismiss: (hash: string) => setOffers((list) => list.filter((o) => o.asset.hash !== hash)),
    clearProblem: () => setProblem(null),
  };
}

/** Plain-language sync state for the header. */
export function syncLabel(s: { address: string; devices: string[]; nearby: string[] }) {
  const others = s.devices.filter((d) => d !== s.address);
  const near = others.filter((d) => s.nearby.includes(d)).length;
  if (!others.length) return 'Saved on this device';
  if (near) return near === 1 ? 'Connected to 1 device' : `Connected to ${near} devices`;
  return 'Offline · edits sync when your devices reconnect';
}

/** A short label for a linked device address. */
export function deviceName(address: string, self: string) {
  if (address === self) return 'this device';
  return 'device ' + address.slice(4, 9) + '…' + address.slice(-4);
}

export function remoteLabel(status: string, index: number | null, count: number | null) {
  switch (status) {
    case 'live':
      return index !== null && count ? `Slide ${index + 1} of ${count}` : 'Connected';
    case 'syncing':
      return 'Joining the presentation…';
    case 'lost':
      return 'Reconnecting… taps are paused';
    default:
      return 'Looking for a presentation on your linked devices';
  }
}
