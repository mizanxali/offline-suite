import { compareReleases, type Manifest, type ManifestAsset } from './schema';

// Which published version a reader sees. Pure, so every screen and test uses
// the same rule:
//
// - The target is the release the site's `published.current` pointer names
//   (the newest release this device holds when the pointer has not arrived).
// - A release is complete here when its manifest, every page snapshot and
//   every image's bytes are on this device.
// - Readers see the target when it is complete. Otherwise they keep seeing
//   the newest complete release older than the target, and a progress note
//   for the one arriving. A half-arrived version is never shown.

export type Progress = {
  id: string;
  release: Manifest | null;
  pagesMissing: number;
  assetsMissing: ManifestAsset[];
  complete: boolean;
};
export type ReaderView = {
  /** The release readers should see, possibly still arriving. Null before the first publish. */
  target: Progress | null;
  /** The release on screen. Null when nothing complete is here yet. */
  shown: Manifest | null;
  /** True when the target is on screen. */
  upToDate: boolean;
};

export function progress(
  release: Manifest,
  snapOk: (sha: string) => boolean,
  local: (hash: string) => boolean,
): Progress {
  const pagesMissing = release.pages.filter((p) => !snapOk(p.snap)).length;
  const assetsMissing = release.assets.filter((a) => !local(a.hash));
  return {
    id: release.id,
    release,
    pagesMissing,
    assetsMissing,
    complete: !pagesMissing && !assetsMissing.length,
  };
}

export function resolveView(
  current: string | null,
  releases: Manifest[],
  snapOk: (sha: string) => boolean,
  local: (hash: string) => boolean,
): ReaderView {
  const sorted = [...releases].sort(compareReleases);
  const complete = (r: Manifest) => progress(r, snapOk, local).complete;
  const pointed = current ? (sorted.find((r) => r.id === current) ?? null) : (sorted[0] ?? null);
  if (current && !pointed) {
    // The pointer arrived before its manifest.
    return {
      target: { id: current, release: null, pagesMissing: 0, assetsMissing: [], complete: false },
      shown: sorted.find(complete) ?? null,
      upToDate: false,
    };
  }
  if (!pointed) return { target: null, shown: null, upToDate: true };
  const target = progress(pointed, snapOk, local);
  if (target.complete) return { target, shown: pointed, upToDate: true };
  const older = sorted.filter((r) => compareReleases(pointed, r) < 0);
  return { target, shown: older.find(complete) ?? null, upToDate: false };
}
