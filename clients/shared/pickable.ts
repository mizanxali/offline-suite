import { useCallback, useEffect, useRef, useState } from 'react';
import type { Asset } from '@suite/contracts';
import type { Workspace } from '@suite/workspace';
import { whereabouts, type AssetPick, type Reach, type Whereabouts } from '@suite/workspace/pick';
import { driveAssetFor, listDriveAssets, type DriveAsset } from '../../apps/drive/shared/export';
import { listPhotoAssets, photoAssetFor, type PhotoAsset } from '../../apps/photos/shared/export';

// The shell's Drive and Photos picker state, shared by the web, Mac and
// iPhone overlays. React only, no DOM or React Native imports.
//
// Lists come from Drive's and Photos' read-only exports. "On this device" is
// shown only after this device's cache was read and the length matched: a
// holder record alone can outlive the bytes.

export type Pickable = DriveAsset | PhotoAsset;

/** Lists both apps' files for a request. Exposed for tests; the hook uses it. */
export async function loadPickable(w: Workspace, space: string, accept?: readonly string[]) {
  const net = w.snapshot();
  const [drive, photos] = await Promise.all([
    listDriveAssets(w.data, space, net, { accept }).catch(() => [] as DriveAsset[]),
    listPhotoAssets(w.data, space, net, { accept }).catch(() => [] as PhotoAsset[]),
  ]);
  return { drive, photos };
}

/**
 * Asks this device's cache: true when the bytes are here. Uses `files.has`
 * where the file service offers it (no read; the cache only keeps bytes
 * that hashed to their name), otherwise reads and compares the length.
 */
export async function inCache(w: Workspace, ref: { hash: string; size: number }) {
  const files = w.files as Workspace['files'] & { has?: (hash: string) => Promise<boolean> };
  if (typeof files.has === 'function') return files.has(ref.hash).catch(() => false);
  const bytes = await w.files.read(ref.hash).catch(() => null);
  return !!bytes && bytes.length === ref.size;
}

export function assetFor(item: Pickable, net: Reach, local: boolean): Asset {
  return item.app === 'drive' ? driveAssetFor(item, net, local) : photoAssetFor(item, net, local);
}

export function describeWhereabouts(w: Whereabouts, name: (address: string) => string) {
  switch (w.state) {
    case 'checking':
      return 'Checking this device…';
    case 'local':
      return 'On this device';
    case 'nearby':
      return `Not on this device · ${name(w.holder)} is connected`;
    case 'away':
      return `Not on this device · on ${name(w.holder)}, away`;
    case 'nowhere':
      return 'Not on this device · no linked device has it';
  }
}

export function matchesQuery(item: Pickable, query: string) {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  const extra = item.app === 'drive' ? item.folder : item.albums.join(' ');
  return (item.asset.name + ' ' + extra + ' ' + item.asset.mime).toLowerCase().includes(q);
}

const PREFIXES = ['drive.entry.', 'photos.photo.', 'photos.album.'];
const CONCURRENT_READS = 3;

export function usePickable(w: Workspace, request: AssetPick | null) {
  const [space, setSpace] = useState(w.snapshot().space);
  const [lists, setLists] = useState<{ drive: DriveAsset[]; photos: PhotoAsset[] } | null>(null);
  const [local, setLocal] = useState<ReadonlyMap<string, boolean>>(new Map());
  const checked = useRef(new Map<string, boolean>());
  const accept = request?.accept;
  const key = request ? request.requestId : null;

  useEffect(() => w.subscribe(() => setSpace(w.snapshot().space)), [w]);

  useEffect(() => {
    setLists(null);
    if (!key || !space) return;
    let alive = true,
      version = 0,
      timer: ReturnType<typeof setTimeout> | undefined;
    const load = async () => {
      const n = ++version;
      const next = await loadPickable(w, space, accept);
      if (alive && n === version) setLists(next);
    };
    const off = w.onEvent((e) => {
      if (e.space_id !== space) return;
      if (e.type === 'asset_saved' && typeof e.hash === 'string') {
        checked.current.delete(e.hash);
        setLocal((m) => new Map(m).set(e.hash as string, true));
      }
      if (
        typeof e.doc_id === 'string' &&
        PREFIXES.some((p) => (e.doc_id as string).startsWith(p)) &&
        (e.type === 'data_changed' || e.type === 'data_doc_removed')
      ) {
        clearTimeout(timer);
        timer = setTimeout(() => void load(), 150);
      }
    });
    void load();
    return () => {
      alive = false;
      clearTimeout(timer);
      off();
    };
    // `accept` belongs to the request identified by `key`.
  }, [w, space, key]); // eslint-disable-line react-hooks/exhaustive-deps

  // Read the cache for each listed hash, a few at a time.
  useEffect(() => {
    if (!lists) return;
    let alive = true;
    const queue = [...lists.drive, ...lists.photos]
      .map((i) => i.asset)
      .filter((a, i, all) => all.findIndex((b) => b.hash === a.hash) === i)
      .filter((a) => !checked.current.has(a.hash));
    const worker = async () => {
      for (let a = queue.shift(); a && alive; a = queue.shift()) {
        const here = await inCache(w, a);
        checked.current.set(a.hash, here);
        if (alive) setLocal((m) => new Map(m).set(a!.hash, here));
      }
    };
    for (let i = 0; i < CONCURRENT_READS; i++) void worker();
    return () => {
      alive = false;
    };
  }, [w, lists]);

  const where = useCallback(
    (item: Pickable) => whereabouts(item.holders, w.snapshot(), local.get(item.asset.hash) ?? null),
    [w, local],
  );
  /** The asset to answer with, after reading the cache if that has not finished. */
  const choose = useCallback(
    async (item: Pickable) => {
      const here = local.get(item.asset.hash) ?? (await inCache(w, item.asset));
      return assetFor(item, w.snapshot(), here);
    },
    [w, local],
  );
  return { space, lists, where, choose };
}
