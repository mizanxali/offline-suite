import type { Documents, Workspace } from '@suite/workspace';
import { listMail } from '../../mail/shared/store';
import { listSites } from '../../sites/shared/store';
import { photoCacheUse } from '../../photos/shared/export';
import { withdrawPhotoHolder } from '../../photos/shared/photos';
import { slideCacheUse } from '../../slides/shared/export';
import { withdrawSlideHolder } from '../../slides/shared/deck';
import { withdrawHolder } from './drive';
import { driveCacheUse } from './export';

// When this device may drop cached bytes, shared by Drive, Photos and Slides.
//
// `workspace.files` keeps one copy of each hash per device, whichever app
// brought it, and `files.evict` drops it from this device only. Drive, Photos,
// Slides, Mail and Sites can all point at the same hash, so no app may evict
// on its own say. The rule:
//
//   1. Ask every app (its read-only `…CacheUse` export) about the hash on
//      this device: does a record still point at it (`referenced`, including
//      trash and history), does a record ask to keep it here (`keepHere`:
//      Drive's and Photos' "Keep on this device", every Photos thumbnail,
//      every Slides image, every Mail attachment and Sites asset), and which
//      devices its records say hold it.
//   2. Keep the bytes if any app wants them here, or if any app could not be
//      read (unknown counts as wanted).
//   3. Keep the bytes if any record still points at them and no other linked
//      device is recorded as holding them: never evict the last known copy.
//   4. Otherwise evict, and withdraw this device's holder records for the hash
//      in Drive, Photos and Slides, so other devices stop asking here.
//
// So "Keep on this device" off frees bytes only when another device has them,
// and "Delete forever" (no record left anywhere) frees them outright. Mail and
// Sites are read, never written: while they reference a hash it stays.
//
// Holder records are what devices reported, not proof. Two devices that turn
// "Keep on this device" off for the same file while apart can each see the
// other as the remaining holder and both evict.

export type HashUse = {
  /** A record of this app still points at the bytes (trash and history included). */
  referenced: boolean;
  /** A record asks for the bytes to stay on this device. */
  keepHere: boolean;
  /** Devices this app's records say hold the bytes, this one included when it claims to. */
  holders: string[];
};
export type HashUses = Map<string, HashUse>;

export type CacheConsumer = {
  app: string;
  /** Label for people, such as "Photos". */
  name: string;
  /** Read-only. Every requested hash appears in the result. */
  uses(data: Documents, space: string, address: string, hashes: readonly string[]): Promise<HashUses>;
  /** Removes this device's holder records for `hash` from the app's own records. */
  withdraw?(data: Documents, space: string, address: string, hash: string): Promise<void>;
};

/** Builds a `HashUses` with every requested hash, from records listing the hashes they point at. */
export function collectUses(
  hashes: readonly string[],
  records: Iterable<{ refs: Iterable<string>; keep: Iterable<string>; holders: Record<string, string[]> }>,
): HashUses {
  const out: HashUses = new Map(hashes.map((h) => [h, { referenced: false, keepHere: false, holders: [] }]));
  for (const r of records) {
    for (const hash of r.refs) {
      const use = out.get(hash);
      if (!use) continue;
      use.referenced = true;
      for (const h of r.holders[hash] ?? []) if (!use.holders.includes(h)) use.holders.push(h);
    }
    for (const hash of r.keep) {
      const use = out.get(hash);
      if (use) use.keepHere = use.referenced = true;
    }
  }
  for (const use of out.values()) use.holders.sort();
  return out;
}

const mailConsumer: CacheConsumer = {
  app: 'mail',
  name: 'Mail',
  async uses(data, space, _address, hashes) {
    const { drafts, letters } = await listMail(data, space);
    return collectUses(
      hashes,
      [...drafts, ...letters].map((r) => {
        const refs = r.attachments.map((a) => a.hash);
        return { refs, keep: refs, holders: r.holders };
      }),
    );
  },
};

const sitesConsumer: CacheConsumer = {
  app: 'sites',
  name: 'Sites',
  async uses(data, space, _address, hashes) {
    const sites = await listSites(data, space);
    return collectUses(
      hashes,
      sites.map((s) => {
        const refs = Object.keys(s.assets);
        return { refs, keep: refs, holders: s.holders };
      }),
    );
  },
};

export const CACHE_CONSUMERS: readonly CacheConsumer[] = [
  { app: 'drive', name: 'Drive', uses: driveCacheUse, withdraw: withdrawHolder },
  { app: 'photos', name: 'Photos', uses: photoCacheUse, withdraw: withdrawPhotoHolder },
  { app: 'slides', name: 'Slides', uses: slideCacheUse, withdraw: withdrawSlideHolder },
  mailConsumer,
  sitesConsumer,
];

export type Verdict =
  | {
      hash: string;
      evict: true;
      /** `unreferenced`: no record points at the bytes. `held_elsewhere`: another device has them. */
      why: 'unreferenced' | 'held_elsewhere';
      holders: string[];
    }
  | {
      hash: string;
      evict: false;
      /** `wanted`: an app keeps them here. `last_copy`: no other device has them. `unknown`: an app could not be read. */
      why: 'wanted' | 'last_copy' | 'unknown';
      /** Apps that want the bytes here, or could not be read. */
      by: string[];
      holders: string[];
    };

/**
 * The rule above for one hash, as a pure function. `uses` has one item per
 * app, with `use` null when that app could not be read.
 */
export function decide(
  hash: string,
  uses: readonly { app: string; use: HashUse | null }[],
  net: { address: string; devices: readonly string[] },
): Verdict {
  const unknown = uses.filter((u) => !u.use).map((u) => u.app);
  const holders = [
    ...new Set(
      uses.flatMap((u) => u.use?.holders ?? []).filter((h) => h !== net.address && net.devices.includes(h)),
    ),
  ].sort();
  if (unknown.length) return { hash, evict: false, why: 'unknown', by: unknown, holders };
  const wanted = uses.filter((u) => u.use!.keepHere).map((u) => u.app);
  if (wanted.length) return { hash, evict: false, why: 'wanted', by: wanted, holders };
  const referenced = uses.some((u) => u.use!.referenced);
  if (referenced && !holders.length) return { hash, evict: false, why: 'last_copy', by: [], holders };
  return { hash, evict: true, why: referenced ? 'held_elsewhere' : 'unreferenced', holders };
}

/** Every app's answer for `hashes` on this device. Null for an app that could not be read. */
export async function cacheUses(
  data: Documents,
  space: string,
  address: string,
  hashes: readonly string[],
  consumers: readonly CacheConsumer[] = CACHE_CONSUMERS,
) {
  return Promise.all(
    consumers.map(async (c) => ({
      app: c.app,
      uses: await c.uses(data, space, address, hashes).catch(() => null),
    })),
  );
}

/** What `releaseBytes` decided for one hash, and whether bytes were actually here to drop. */
export type Release = Verdict & { freed: boolean };

const HASH = /^[0-9a-f]{64}$/;

/**
 * Drops the bytes behind `hashes` from this device where the rule above
 * allows, and withdraws this device's holder records for them. Call it after
 * a record stops wanting bytes here: "Keep on this device" turned off, a
 * record deleted forever, an image removed. Never throws for one hash: a hash
 * whose eviction fails is reported as kept for `unknown`.
 */
export async function releaseBytes(
  w: Pick<Workspace, 'data' | 'files' | 'snapshot'>,
  space: string,
  hashes: Iterable<string>,
  consumers: readonly CacheConsumer[] = CACHE_CONSUMERS,
): Promise<Release[]> {
  const list = [...new Set(hashes)].filter((h) => HASH.test(h));
  if (!list.length) return [];
  const net = w.snapshot();
  const answers = await cacheUses(w.data, space, net.address, list, consumers);
  const out: Release[] = [];
  for (const hash of list) {
    const verdict = decide(
      hash,
      answers.map((a) => ({ app: a.app, use: a.uses?.get(hash) ?? null })),
      net,
    );
    if (!verdict.evict) {
      out.push({ ...verdict, freed: false });
      continue;
    }
    try {
      const freed = await w.files.has(hash);
      await w.files.evict(hash);
      for (const c of consumers)
        await c.withdraw?.(w.data, space, net.address, hash).catch(() => undefined);
      out.push({ ...verdict, freed });
    } catch {
      out.push({ hash, evict: false, why: 'unknown', by: [], holders: verdict.holders, freed: false });
    }
  }
  return out;
}

/** A sentence for the person after "Keep on this device" was turned off, or null when nothing needs saying. */
export function describeRelease(
  r: Release | undefined,
  label: (address: string) => string = (a) => a,
  consumers: readonly CacheConsumer[] = CACHE_CONSUMERS,
) {
  if (!r) return null;
  if (r.evict)
    return r.freed
      ? r.holders.length
        ? `Removed from this device. ${label(r.holders[0])} still has it.`
        : 'Removed from this device.'
      : null;
  if (r.why === 'last_copy')
    return 'Still on this device: no other device has a copy yet, so it stays here.';
  if (r.why === 'wanted') {
    const names = r.by.map((app) => consumers.find((c) => c.app === app)?.name ?? app);
    return `Still on this device: ${names.join(' and ')} ${names.length > 1 ? 'keep' : 'keeps'} it here.`;
  }
  return 'Still on this device: other apps could not be checked.';
}
