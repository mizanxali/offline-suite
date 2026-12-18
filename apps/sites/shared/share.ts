import { SPACE_DOC, hasDoc, type SpaceInfo, type Workspace } from '@suite/workspace';
import {
  C,
  READER_SPACE,
  SCHEMA,
  releaseDoc,
  siteDoc,
  snapDoc,
  type Manifest,
  type SiteInfo,
} from './schema';
import { listSites, readRelease, readSite, readSnapshot, recordReader } from './store';

// Publishing to readers who are not this person's devices. A reader space is
// a group space (`workspace.createSpace`) whose members are other people's
// devices (`workspace.invite`). Sharing copies one complete release into it:
// the page snapshots, the manifest and a small site record whose pointer
// names that release. Drafts, page history and holder records never leave
// the personal space. Image bytes are not copied: the space's members fetch
// them from the publisher's devices, which grant each image hash to the
// space (`files.share`). The reader space uses the same `sites.*` names and
// version 1 layout, so `listReleases`, `readSnapshot` and `resolveView` read
// it unchanged.

/** The release copied into `to`, after checking it in `from`. */
export async function shareRelease(
  w: Pick<Workspace, 'data' | 'files'>,
  from: string,
  to: string,
  site: string,
  rel: string,
): Promise<Manifest> {
  const { data } = w;
  if (from === to) throw Error('Choose a reader space, not your own workspace.');
  const info = await readSite(data, from, site);
  const manifest = await readRelease(data, from, site, releaseDoc(site, rel));
  if (!info || !manifest) throw Error('That release is not on this device.');
  // Snapshots first, then the manifest, then the pointer, as `publish` does,
  // so a reader never sees a pointer to a release that is half here.
  for (const page of manifest.pages) {
    if (await readSnapshot(data, to, site, page.snap)) continue;
    const json = await data.mapGet(from, snapDoc(site, page.snap), C.page, 'json');
    if (json?.kind !== 'text' || !(await readSnapshot(data, from, site, page.snap)))
      throw Error('A page of that release is missing on this device.');
    const doc = snapDoc(site, page.snap);
    await data.createDoc(to, doc);
    await data.mapSet(to, doc, C.page, 'json', json);
    await data.flush(to, doc);
  }
  const doc = releaseDoc(site, rel);
  if (!(await readRelease(data, to, site, doc))) {
    for (const key of ['json', 'digest']) {
      const value = await data.mapGet(from, doc, C.manifest, key);
      if (value?.kind !== 'text') throw Error('That release is damaged on this device.');
      await data.mapSet(to, doc, C.manifest, key, value);
    }
    await data.flush(to, doc);
  }
  for (const a of manifest.assets) await w.files.share(to, a.hash);
  const sdoc = siteDoc(site);
  const text = (value: string) => ({ kind: 'text', value }) as const;
  await data.mapSet(to, sdoc, C.meta, 'v', { kind: 'int', value: SCHEMA });
  await data.mapSet(to, sdoc, C.meta, 'title', text(manifest.title));
  await data.mapSet(to, sdoc, C.meta, 'created', { kind: 'int', value: info.created });
  await data.mapSet(to, sdoc, C.meta, 'home', text(manifest.home));
  await data.mapSet(to, sdoc, C.published, 'current', text(rel));
  await data.flush(to, sdoc);
  return manifest;
}

/**
 * Asks a reader space's members who hold an image for its bytes, first
 * holder first. The publisher's devices serve it because `shareRelease`
 * granted the hash to the space. Listen for `asset_saved` as usual.
 */
export async function fetchSharedImage(
  w: Pick<Workspace, 'files' | 'members' | 'snapshot'>,
  space: string,
  image: { hash: string; size: number; holders: string[] },
) {
  const members = (await w.members(space)) ?? [];
  const me = w.snapshot().address;
  const holder = image.holders.find((h) => h !== me && members.includes(h));
  if (!holder) throw Error('No member of this space holds that image.');
  await w.files.requestShared(holder, image.hash, image.size, space);
  return holder;
}

// ---- Sharing a site with people ---------------------------------------------

/** What the share and reader screens need from a Workspace. */
export type Sharer = Pick<
  Workspace,
  'data' | 'files' | 'snapshot' | 'createSpace' | 'invite' | 'members' | 'spaces'
>;

export const isAddress = (v: string) => /^off1[0-9a-z]{8,100}$/.test(v);

export type ShareRequest = {
  /** An existing reader space, or omit to create one named `name`. */
  space?: string;
  name?: string;
  /** Another person's device address to invite. Omit to only (re)share. */
  peer?: string;
};

/**
 * "Share with a person": creates or reuses a reader space, invites `peer`
 * when given, copies the site's current release into the space and records
 * the space on the site, so later publishes move the readers' pointer too.
 * Only the device that created a space can invite into it. The peer must be
 * in reach while the invite runs (up to 20 s).
 */
export async function shareSite(w: Sharer, personal: string, site: string, req: ShareRequest) {
  const info = await readSite(w.data, personal, site);
  if (!info) throw Error('This site is not on this device.');
  if (!info.current) throw Error('Publish the site first. People you share with see published versions only.');
  const peer = req.peer?.trim();
  const me = w.snapshot();
  if (peer !== undefined && peer !== '') {
    if (!isAddress(peer)) throw Error('That is not a device address. Addresses start with off1.');
    if (peer === me.address) throw Error('That is this device.');
    if (me.devices.includes(peer))
      throw Error('That is one of your own linked devices. It already has your sites.');
  }
  let space = req.space;
  if (space) {
    if (!READER_SPACE.test(space) || space === personal) throw Error('Choose a reader space.');
    // Someone else's space would get our pages without our say over who reads them.
    if (!info.readers.includes(space) && !peer) throw Error('Choose a person to invite.');
    const members = await w.members(space);
    if (!members?.includes(me.address)) throw Error('This device is not in that space.');
  } else space = await w.createSpace(req.name?.trim() || `${info.title} readers`);
  if (peer && !((await w.members(space)) ?? []).includes(peer)) await w.invite(space, peer);
  await shareRelease(w, personal, space, site, info.current);
  if (!info.readers.includes(space)) await recordReader(w.data, personal, site, space);
  return space;
}

/** Stops re-sharing `site` into `space`. Readers keep what they already have. */
export async function forgetReaders(w: Pick<Workspace, 'data'>, personal: string, site: string, space: string) {
  await recordReader(w.data, personal, site, space, false);
}

const syncing = new WeakMap<object, Promise<unknown>>();

/**
 * Re-shares the current release of every site (or just `site`) into each of
 * its reader spaces this device is a member of, when the space's pointer
 * lags. Run after a publish on this device and when a publish from another
 * linked device arrives. Returns the spaces that moved. Serialised per
 * workspace; failures for one space do not stop the others.
 */
export async function syncReaders(w: Sharer, personal: string, site?: string) {
  const prev = syncing.get(w) ?? Promise.resolve();
  const run = prev.catch(() => {}).then(() => syncNow(w, personal, site));
  syncing.set(w, run);
  return run;
}
async function syncNow(w: Sharer, personal: string, only?: string) {
  const moved: { site: string; space: string; release: string }[] = [];
  const failed: { site: string; space: string; error: string }[] = [];
  const me = w.snapshot().address;
  const sites = only
    ? [await readSite(w.data, personal, only)].filter((x): x is SiteInfo => !!x)
    : await listSites(w.data, personal);
  for (const info of sites) {
    if (!info.current || !info.readers.length) continue;
    // Only when this device has the whole release to copy.
    if (!(await readRelease(w.data, personal, info.id, releaseDoc(info.id, info.current)))) continue;
    for (const space of info.readers) {
      try {
        if (!(await w.members(space))?.includes(me)) continue;
        if ((await readSite(w.data, space, info.id))?.current === info.current) continue;
        await shareRelease(w, personal, space, info.id, info.current);
        moved.push({ site: info.id, space, release: info.current });
      } catch (e) {
        failed.push({ site: info.id, space, error: (e as Error).message });
      }
    }
  }
  return { moved, failed };
}

/** A reader space of one of this person's sites, as the share screen shows it. */
export type ReaderSpace = {
  id: string;
  name: string;
  /** Current members, or null when this device is not in the space (another device manages it). */
  members: string[] | null;
};

/** The reader spaces `info` is shared into, with names and members where this device knows them. */
export async function readerSpaces(w: Pick<Workspace, 'spaces'>, info: SiteInfo): Promise<ReaderSpace[]> {
  const all = new Map((await w.spaces()).map((x) => [x.id, x]));
  return info.readers.map((id) => {
    const x = all.get(id);
    return { id, name: x?.name ?? 'Reader space', members: x ? x.members : null };
  });
}

/**
 * A site someone else shared with this device. `member` is false once this
 * device was removed from the space: it keeps what it received, and gets no
 * later versions.
 */
export type SharedSite = { space: SpaceInfo; site: SiteInfo; member: boolean };

/**
 * Sites in group spaces that are not this person's own (own sites live in
 * the personal space; the publisher's device is also a member of its reader
 * spaces), including spaces this device was removed from but still holds.
 * Read only: nothing is created.
 */
export async function listSharedSites(
  w: Pick<Workspace, 'data' | 'spaces'>,
  personal: string,
): Promise<SharedSite[]> {
  const own = new Set((await listSites(w.data, personal)).map((x) => x.id));
  const joined = await w.spaces();
  const ids = new Set(joined.map((x) => x.id));
  const left: SpaceInfo[] = (await w.data.listSpaces().catch(() => [] as string[]))
    .filter((id) => READER_SPACE.test(id) && id !== personal && !ids.has(id))
    .map((id) => ({ id, name: null as string | null, members: [] as string[] }));
  for (const x of left) {
    if (!(await hasDoc(w.data, x.id, SPACE_DOC).catch(() => false))) continue;
    const name = await w.data.mapGet(x.id, SPACE_DOC, 'meta', 'name').catch(() => null);
    if (name?.kind === 'text') x.name = name.value;
  }
  const out: SharedSite[] = [];
  for (const space of [...joined, ...left]) {
    for (const site of await listSites(w.data, space.id).catch(() => [])) {
      if (!own.has(site.id) && site.current) out.push({ space, site, member: ids.has(space.id) });
    }
  }
  return out.sort(
    (a, b) => a.site.title.localeCompare(b.site.title) || (a.space.id < b.space.id ? -1 : 1),
  );
}
