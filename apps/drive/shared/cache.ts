import type { Workspace } from '@suite/workspace';
import { deleteForever, setKeep } from './drive';
import { describeRelease, releaseBytes, type Release } from './retention';
import type { Entry } from './schema';

// Drive's two actions that free cached bytes, without React so the tests run
// them as the screens do. The rule for when bytes may go is in retention.ts.

type Host = Pick<Workspace, 'data' | 'files' | 'snapshot'>;

/**
 * "Keep on this device" for this device. Turning it off frees this device's
 * copy of every version of the file where the shared rule allows: another
 * linked device holds it and no app (Drive itself for another entry, Photos,
 * Slides, Mail, Sites) wants it here. `note` says what happened to the
 * current version, for the screens.
 */
export async function setKeepHere(
  w: Host,
  space: string,
  entry: Entry,
  on: boolean,
  label?: (address: string) => string,
): Promise<{ releases: Release[]; note: string | null }> {
  await setKeep(w.data, space, entry.doc, w.snapshot().address, on);
  if (on) return { releases: [], note: null };
  const releases = await releaseBytes(
    w,
    space,
    entry.revisions.map((r) => r.hash),
  );
  const note = describeRelease(
    releases.find((r) => r.hash === entry.current?.hash),
    label,
  );
  return { releases, note };
}

/**
 * Delete forever: removes the entries on every device, then frees the bytes
 * of all their versions here unless another app still uses them. No record
 * left anywhere means the last copy may go too.
 */
export async function deleteForeverAndFree(w: Host, space: string, entries: Entry[]) {
  await deleteForever(
    w.data,
    space,
    entries.map((e) => e.doc),
  );
  return releaseBytes(
    w,
    space,
    entries.flatMap((e) => e.revisions.map((r) => r.hash)),
  );
}
