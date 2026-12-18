import { useEffect, useState, useSyncExternalStore } from 'react';
import type { Snapshot, Workspace } from '@suite/workspace';
import type { Asset } from '@suite/contracts';
import { BodyEditor, type BodyState } from './editor';
import { SITE_PREFIX, type SiteInfo } from './schema';
import { SiteModel, type ModelOptions } from './site';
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
