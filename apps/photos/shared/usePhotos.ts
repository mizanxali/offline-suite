import { useEffect, useState, useSyncExternalStore } from 'react';
import type { Workspace } from '@suite/workspace';
import { PhotoLibrary, type LibraryOptions } from './library';

// React bindings shared by the web and iPhone screens. React only: no DOM or
// React Native imports.

/** One library per mounted screen. It unsubscribes and stops timers on unmount. */
export function useLibrary(w: Workspace, space: string, options: LibraryOptions) {
  const [library] = useState(() => new PhotoLibrary(w, space, options));
  useEffect(() => {
    void library.start();
    return () => {
      void library.close();
      // Holder and keep records are flushed by each operation; flush once more on exit.
      void w.data.flushAll().catch(() => {});
    };
  }, [library, w]);
  const state = useSyncExternalStore(library.subscribe, library.getState);
  return { library, state };
}

/**
 * Loads local bytes for `hash` whenever they become available and turns them
 * into something an image element can show. `toSource` makes the URL and
 * `release` frees it (blob URLs on the web, temp files on iPhone).
 */
export function useImageSource(
  library: PhotoLibrary,
  hash: string | null,
  local: boolean,
  toSource: (bytes: Uint8Array, hash: string) => Promise<string> | string,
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
      const bytes = await library.read(hash);
      if (!alive || !bytes) return;
      made = await toSource(bytes, hash);
      if (alive) setSource(made);
      else if (made) release?.(made);
    })().catch(() => {});
    return () => {
      alive = false;
      if (made) release?.(made);
    };
    // toSource and release are module-level helpers on both platforms.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [library, hash, local]);
  return source;
}

/** Plain-language sync state for the header. */
export function syncLabel(s: { address: string; devices: string[]; nearby: string[] }) {
  const others = s.devices.filter((d) => d !== s.address);
  const near = others.filter((d) => s.nearby.includes(d)).length;
  if (!others.length) return 'Saved on this device';
  if (near) return near === 1 ? 'Connected to 1 device' : `Connected to ${near} devices`;
  return 'Offline · photos sync when your devices reconnect';
}

/** A short label for a linked device address. */
export function deviceName(address: string, self: string) {
  if (address === self) return 'this device';
  return 'device ' + address.slice(4, 9) + '…' + address.slice(-4);
}
