import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import { SPACE_DOC, type Snapshot, type SpaceInfo, type Workspace } from '@suite/workspace';
import type { Asset } from '@suite/contracts';
import { BodyEditor, type BodyState } from './editor';
import { READER_SPACE, SITE_PREFIX, type SiteInfo } from './schema';
import {
  forgetReaders,
  listSharedSites,
  readerSpaces,
  shareSite,
  syncReaders,
  type ReaderSpace,
  type ShareRequest,
  type SharedSite,
} from './share';
import { SiteModel, type ModelOptions } from './site';
import { listContactChoices } from '../../contacts/shared/export';
import { createSite, listSites, type NewSite } from './store';

// React bindings shared by the web and iPhone screens. React only: no DOM or
// React Native imports.

/** Sites in the space, refreshed when any `sites.site.*` record changes. */
export function useSites(w: Workspace, space: string) {
  const [sites, setSites] = useState<SiteInfo[] | null>(null);
  useEffect(() => {
    let active = true,
      version = 0;
    const load = () => {
      const n = ++version;
      listSites(w.data, space)
        .then((list) => active && n === version && setSites(list))
        .catch(() => active && w.report('Could not read your sites.'));
    };
    const off = w.onEvent((e) => {
      if (e.space_id !== space || typeof e.doc_id !== 'string' || !e.doc_id.startsWith(SITE_PREFIX))
        return;
      if (e.type === 'data_changed' || e.type === 'data_doc_removed') load();
    });
    load();
    return () => {
      active = false;
      off();
    };
  }, [w, space]);
  const create = async (opts: NewSite) => {
    try {
      return await createSite(w, space, opts);
    } catch {
      w.report('Could not create the site.');
      return null;
    }
  };
  return { sites, create };
}

const noop = () => () => {};

/** One SiteModel per mounted site screen. It unsubscribes and stops timers on unmount. */
export function useSite(w: Workspace, space: string, site: string, options?: ModelOptions) {
  const [model, setModel] = useState<SiteModel | null>(null);
  useEffect(() => {
    const m = new SiteModel(w, space, site, options);
    setModel(m);
    void m.start();
    return () => {
      m.close();
      void w.data.flushAll().catch(() => {});
    };
    // Options are module-level constants on both screens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [w, space, site]);
  const state = useSyncExternalStore(model?.subscribe ?? noop, () => model?.getState() ?? null);
  return { model, state };
}

const EMPTY: BodyState = { text: '', save: 'saved', tooLong: false, version: 0 };

/** The body editor for one page. Flushes and unsubscribes on unmount. */
export function useBody(w: Workspace, space: string, doc: string) {
  const [editor, setEditor] = useState<BodyEditor | null>(null);
  useEffect(() => {
    const e = new BodyEditor(w, space, doc);
    setEditor(e);
    e.open().catch(() => w.report('Could not open the page.'));
    return () => {
      void e.close().catch(() => w.report('Could not save the page.'));
    };
  }, [w, space, doc]);
  const state = useSyncExternalStore(editor?.subscribe ?? noop, editor?.getState ?? (() => EMPTY));
  return { editor, state };
}

/**
 * Assets other apps selected (`asset.selected`) while Sites was open. The
 * events are transient, so only selections made during this screen's
 * lifetime appear.
 */
export function useAssetInbox(w: Workspace) {
  const [assets, setAssets] = useState<Asset[]>([]);
  useEffect(
    () =>
      w.onIntegration((e) => {
        if (e.type === 'asset.selected')
          setAssets((list) =>
            [e.asset, ...list.filter((a) => a.hash !== e.asset.hash)].slice(0, 12),
          );
      }),
    [w],
  );
  return assets;
}

/**
 * Local bytes for an image whenever they are on this device, turned into a
 * source an image element can show. `release` frees it (blob URLs on web).
 */
export function useImageSource(
  model: SiteModel | null,
  hash: string,
  local: boolean,
  toSource: (bytes: Uint8Array, hash: string) => string | null,
  release?: (source: string) => void,
) {
  const [source, setSource] = useState<string | null>(null);
  useEffect(() => {
    if (!model || !local) {
      setSource(null);
      return;
    }
    let alive = true;
    let made: string | null = null;
    void model.read(hash).then((bytes) => {
      if (!alive || !bytes) return;
      made = toSource(bytes, hash);
      setSource(made);
    });
    return () => {
      alive = false;
      if (made) release?.(made);
    };
    // toSource and release are module-level helpers on both platforms.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [model, hash, local]);
  return source;
}

/** Whether edits and published versions can reach another device right now. */
export function connection(s: Snapshot) {
  const others = s.devices.filter((d) => d !== s.address);
  const near = others.filter((d) => s.nearby.includes(d)).length;
  if (!others.length) return { live: false, label: 'This device only' };
  if (near)
    return {
      live: true,
      label: near === 1 ? 'Connected to 1 device' : `Connected to ${near} devices`,
    };
  return { live: false, label: 'Offline: changes are saved here' };
}

/** A short label for a linked device address. */
export function deviceName(s: Snapshot, address: string) {
  if (address === s.address) return 'this device';
  return 'device ' + address.slice(0, 6) + '…';
}

// ---- sharing with other people -------------------------------------------

/**
 * Sites other people shared with this device (reader spaces), refreshed when
 * a site record or a space record changes in any group space.
 */
export function useSharedSites(w: Workspace, personal: string) {
  const [shared, setShared] = useState<SharedSite[] | null>(null);
  const [version, setVersion] = useState(0);
  useEffect(() => {
    let active = true,
      n = 0,
      timer: ReturnType<typeof setTimeout> | undefined;
    const load = () => {
      const mine = ++n;
      listSharedSites(w, personal)
        .then((list) => active && mine === n && setShared(list))
        .catch(() => active && setShared((x) => x ?? []));
    };
    const off = w.onEvent((e) => {
      if (typeof e.space_id !== 'string' || !READER_SPACE.test(e.space_id)) return;
      if (typeof e.doc_id !== 'string') return;
      if (!e.doc_id.startsWith(SITE_PREFIX) && e.doc_id !== SPACE_DOC) return;
      clearTimeout(timer);
      timer = setTimeout(load, 150);
    });
    load();
    return () => {
      active = false;
      clearTimeout(timer);
      off();
    };
  }, [w, personal, version]);
  return { shared, refresh: () => setVersion((v) => v + 1) };
}

/**
 * Keeps reader spaces on the current release: re-shares when Sites opens
 * and whenever a publish arrives from another linked device. A publish on
 * this device re-shares by itself (`SiteModel.publish`).
 */
export function useReaderSync(w: Workspace, personal: string) {
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const run = () =>
      void syncReaders(w, personal)
        .then(({ failed }) => {
          if (failed.length) w.report('Could not update everyone a site is shared with.');
        })
        .catch(() => {});
    const off = w.onEvent((e) => {
      if (e.space_id !== personal || e.type !== 'data_changed' || typeof e.doc_id !== 'string') return;
      if (!e.doc_id.startsWith(SITE_PREFIX) && !e.doc_id.startsWith('sites.release.')) return;
      clearTimeout(timer);
      timer = setTimeout(run, 400);
    });
    run();
    return () => {
      clearTimeout(timer);
      off();
    };
  }, [w, personal]);
}

export type ShareTask = { phase: 'idle' | 'working' | 'done' | 'failed'; message: string | null };

/**
 * The "Share with a person" panel for one of this person's sites: its reader
 * spaces with members, the reader spaces made for this person's other sites
 * (to reuse one),
 * and share, remove and stop actions with plain-language progress.
 */
export function useSharing(w: Workspace, personal: string, site: SiteInfo | null) {
  const [readers, setReaders] = useState<ReaderSpace[] | null>(null);
  const [spaces, setSpaces] = useState<SpaceInfo[]>([]);
  const [task, setTask] = useState<ShareTask>({ phase: 'idle', message: null });
  const key = site ? site.id + '|' + site.readers.join(',') + '|' + site.current : '';
  const load = useCallback(async () => {
    if (!site) return;
    const [r, all, mine] = await Promise.all([readerSpaces(w, site), w.spaces(), listSites(w.data, personal)]);
    // Only reader spaces this person made for their own sites: another
    // person's space would refuse the invite, and must not receive our pages.
    const ours = new Set(mine.flatMap((x) => x.readers));
    setReaders(r);
    setSpaces(all.filter((x) => ours.has(x.id)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [w, key]);
  useEffect(() => {
    let active = true;
    void load().catch(() => active && setReaders([]));
    return () => {
      active = false;
    };
  }, [load]);
  const run = async (working: string, fn: () => Promise<string>) => {
    setTask({ phase: 'working', message: working });
    try {
      const message = await fn();
      setTask({ phase: 'done', message });
    } catch (e) {
      setTask({ phase: 'failed', message: plain(e) });
    }
    await load().catch(() => {});
  };
  const share = (req: ShareRequest, who?: string) =>
    site &&
    run(
      req.peer
        ? `Inviting ${who ?? 'them'}… keep their device nearby and Sites open there (up to 20 s).`
        : 'Sharing…',
      async () => {
        await shareSite(w, personal, site.id, req);
        return req.peer
          ? `Shared with ${who ?? 'them'}. They see published versions only, and each publish reaches them.`
          : 'Shared the current version.';
      },
    );
  const remove = (space: string, peer: string, who?: string) =>
    run('Removing…', async () => {
      await w.removeMember(space, peer);
      return `Removed ${who ?? 'them'}. They keep what they already have but get no later versions or images.`;
    });
  const stop = (space: string) =>
    site &&
    run('Stopping…', async () => {
      await forgetReaders(w, personal, site.id, space);
      return 'Later versions will not be shared into that space. Its members keep what they have.';
    });
  return { readers, spaces, task, share, remove, stop, refresh: load };
}

function plain(e: unknown) {
  const m = e instanceof Error ? e.message : String(e);
  if (/key ?package/i.test(m))
    return 'Could not reach that device to invite it. Keep both devices nearby with Sites open, then try again.';
  if (/admin|permission|not allowed|creator/i.test(m))
    return 'Only the device that created this reader space can change its members.';
  return m || 'Something went wrong.';
}

/**
 * Names for device addresses from this person's Contacts cards (read only,
 * through Contacts' export). Unknown addresses fall back to a short form.
 */
export function useAddressNames(w: Workspace, personal: string) {
  const [names, setNames] = useState<ReadonlyMap<string, string>>(new Map());
  useEffect(() => {
    let active = true;
    const load = () =>
      listContactChoices(w.data, personal, { requireAddress: true })
        .then((list) => {
          const m = new Map<string, string>();
          for (const c of list) for (const a of c.addresses) if (!m.has(a.address)) m.set(a.address, c.displayName);
          if (active) setNames(m);
        })
        .catch(() => {});
    const off = w.onEvent((e) => {
      if (e.space_id === personal && typeof e.doc_id === 'string' && e.doc_id.startsWith('contacts.card.'))
        void load();
    });
    void load();
    return () => {
      active = false;
      off();
    };
  }, [w, personal]);
  const s = w.snapshot();
  return (address: string) =>
    address === s.address
      ? 'this device'
      : (names.get(address) ??
        (s.devices.includes(address) ? deviceName(s, address) : address.slice(0, 10) + '…'));
}
