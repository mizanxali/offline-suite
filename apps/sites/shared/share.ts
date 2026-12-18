import type { Workspace } from '@suite/workspace';
import { C, SCHEMA, releaseDoc, siteDoc, snapDoc, type Manifest } from './schema';
import { readRelease, readSite, readSnapshot } from './store';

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
