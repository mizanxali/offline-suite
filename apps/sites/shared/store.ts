import {
  hasDoc,
  listDocsByPrefix,
  orderBetween,
  type Documents,
  type Workspace,
} from '@suite/workspace';
import type { Asset, Integration } from '@suite/contracts';
import { assetRefs, imageMarkup, invalidLinks, pageLinkMarkup, pageLinks, parse } from './markup';
import { sampleBanner } from './png';
import {
  ASSET_MAX,
  C,
  MAX_BODY,
  MAX_PAGES,
  MAX_TITLE,
  SCHEMA,
  SITE_PREFIX,
  assetFromContract,
  attachment,
  cleanText,
  compareReleases,
  holderKey,
  isImageMime,
  newId,
  pageDoc,
  pagePrefix,
  parseManifest,
  parsePage,
  parseSite,
  parseSnapshot,
  releaseDoc,
  releasePrefix,
  siteDoc,
  snapDoc,
  snapshotJson,
  tail,
  type AssetRef,
  type Manifest,
  type ManifestAsset,
  type ManifestPage,
  type Page,
  type SiteInfo,
  type Snapshot,
} from './schema';
import { sha256 } from './sha256';
import { arrange, freshKeys, planMove, type Move, type Placement } from './tree';

// Portable Sites operations over the shared document and file APIs. Each one
// is a discrete user action and flushes before returning. Sites writes only
// `sites.*` documents.

type Value = Parameters<Documents['mapSet']>[4];
const int = (value: number): Value => ({ kind: 'int', value: Math.round(value) });
const bool = (value: boolean): Value => ({ kind: 'bool', value });
const text = (value: string): Value => ({ kind: 'text', value });

/** The parts of a Workspace the operations use. */
export type Host = Pick<Workspace, 'data' | 'files' | 'snapshot'>;

// ---- reading ------------------------------------------------------------

export async function readSite(data: Documents, space: string, site: string) {
  const doc = siteDoc(site);
  // Reading a name this device does not hold would create an empty copy.
  if (!(await hasDoc(data, space, doc))) return null;
  return parseSite(doc, await data.docJson(space, doc));
}
export async function listSites(data: Documents, space: string) {
  const docs = (await listDocsByPrefix(data, space, SITE_PREFIX)).filter((d) =>
    tail(d, SITE_PREFIX),
  );
  const all = await Promise.all(
    docs.map((d) => readSite(data, space, d.slice(SITE_PREFIX.length)).catch(() => null)),
  );
  return all
    .filter((s): s is SiteInfo => s !== null)
    .sort(
      (a, b) => a.title.localeCompare(b.title) || a.created - b.created || (a.id < b.id ? -1 : 1),
    );
}
export async function readPage(data: Documents, space: string, site: string, doc: string) {
  if (!(await hasDoc(data, space, doc))) return null;
  return parsePage(site, doc, await data.docJson(space, doc));
}
export async function listPages(data: Documents, space: string, site: string) {
  const docs = await listDocsByPrefix(data, space, pagePrefix(site));
  const all = await Promise.all(docs.map((d) => readPage(data, space, site, d).catch(() => null)));
  return all.filter((p): p is Page => p !== null);
}
export async function readRelease(data: Documents, space: string, site: string, doc: string) {
  const rel = tail(doc, releasePrefix(site));
  if (!rel || !(await hasDoc(data, space, doc))) return null;
  const json = await data.mapGet(space, doc, C.manifest, 'json');
  const digest = await data.mapGet(space, doc, C.manifest, 'digest');
  if (json?.kind !== 'text' || digest?.kind !== 'text') return null;
  return parseManifest(site, rel, json.value, digest.value);
}
export async function listReleases(data: Documents, space: string, site: string) {
  const docs = await listDocsByPrefix(data, space, releasePrefix(site));
  const all = await Promise.all(
    docs.map((d) => readRelease(data, space, site, d).catch(() => null)),
  );
  return all.filter((m): m is Manifest => m !== null).sort(compareReleases);
}
/** A published page, verified against the hash in its name, or null. */
export async function readSnapshot(
  data: Documents,
  space: string,
  site: string,
  sha: string,
): Promise<Snapshot | null> {
  const doc = snapDoc(site, sha);
  if (!(await hasDoc(data, space, doc))) return null;
  const json = await data.mapGet(space, doc, C.page, 'json');
  return json?.kind === 'text' ? parseSnapshot(sha, json.value) : null;
}

// ---- sites and pages ----------------------------------------------------

export type NewSite = { title: string; sample?: boolean };

async function writePage(
  data: Documents,
  space: string,
  site: string,
  page: { id?: string; title: string; parent?: string; order: string; body?: string },
) {
  const id = page.id ?? newId();
  const doc = pageDoc(site, id);
  await data.createDoc(space, doc);
  await data.mapSet(space, doc, C.meta, 'v', int(SCHEMA));
  await data.mapSet(
    space,
    doc,
    C.meta,
    'title',
    text(cleanText(page.title, MAX_TITLE, 'Untitled page')),
  );
  await data.mapSet(space, doc, C.meta, 'parent', text(page.parent ?? ''));
  await data.mapSet(space, doc, C.meta, 'order', text(page.order));
  await data.mapSet(space, doc, C.meta, 'created', int(Date.now()));
  if (page.body) await data.textInsert(space, doc, C.body, 0, page.body.slice(0, MAX_BODY));
  await data.flush(space, doc);
  return id;
}

/**
 * Creates a site with a home page. The sample is a small wiki with headings,
 * links between pages and a real generated image, so it can be published and
 * browsed straight away.
 */
export async function createSite(w: Host, space: string, opts: NewSite) {
  const site = newId();
  const doc = siteDoc(site);
  const data = w.data;
  const [k1, k2, k3] = freshKeys(3);
  const home = newId();
  await data.createDoc(space, doc);
  await data.mapSet(space, doc, C.meta, 'v', int(SCHEMA));
  await data.mapSet(
    space,
    doc,
    C.meta,
    'title',
    text(cleanText(opts.title, MAX_TITLE, 'Untitled site')),
  );
  await data.mapSet(space, doc, C.meta, 'created', int(Date.now()));
  await data.mapSet(space, doc, C.meta, 'home', text(home));
  await data.flush(space, doc);
  if (!opts.sample) {
    await writePage(data, space, site, {
      id: home,
      title: 'Home',
      order: k1,
      body: '# Welcome\n\nWrite your first page here.',
    });
    return site;
  }
  const guide = newId(),
    trip = newId(),
    kit = newId();
  const banner = await addImageBytes(w, space, site, {
    bytes: sampleBanner(),
    name: 'Example banner.png',
    mime: 'image/png',
  });
  await writePage(data, space, site, {
    id: home,
    title: 'Home',
    order: k1,
    body: [
      '# Field station wiki',
      '',
      'Everything the team needs while the station is **offline**. Start with the ' +
        pageLinkMarkup('Getting started', guide) +
        ' guide, then check the ' +
        pageLinkMarkup('Packing list', kit) +
        '.',
      '',
      imageMarkup('Ridge line at dusk (example image made by Sites)', banner.hash),
      '',
      '## This week',
      '- Survey the north ridge',
      '- Charge every radio before Friday',
      '- Read the ' + pageLinkMarkup('Trip notes', trip),
    ].join('\n'),
  });
  await writePage(data, space, site, {
    id: guide,
    title: 'Getting started',
    order: k2,
    body: [
      '# Getting started',
      '',
      'Pages are edited as drafts on any linked device. **Publish** freezes a version that readers browse, even after the publishing device goes away.',
      '',
      '## Links',
      'Link to another page with the toolbar, or back to the ' +
        pageLinkMarkup('Home', home) +
        ' page.',
      '',
      '---',
      '',
      'External links such as [the protocol site](https://example.org) open only when a network is available.',
    ].join('\n'),
  });
  await writePage(data, space, site, {
    id: trip,
    title: 'Trip notes',
    parent: guide,
    order: freshKeys(1)[0],
    body: '## Trip notes\n\nDay one: the trail was clear to the second cairn.',
  });
  await writePage(data, space, site, {
    id: kit,
    title: 'Packing list',
    order: k3,
    body: '# Packing list\n\n- Map and compass\n- Water filter\n- Spare batteries',
  });
  return site;
}

export async function renameSite(data: Documents, space: string, site: string, title: string) {
  const doc = siteDoc(site);
  await data.mapSet(
    space,
    doc,
    C.meta,
    'title',
    text(cleanText(title, MAX_TITLE, 'Untitled site')),
  );
  await data.flush(space, doc);
}
export async function setHome(data: Documents, space: string, site: string, page: string) {
  const doc = siteDoc(site);
  await data.mapSet(space, doc, C.meta, 'home', text(page));
  await data.flush(space, doc);
}

/** Adds a page as the last child of `parent` ('' for the top level). */
export async function addPage(
  data: Documents,
  space: string,
  site: string,
  title: string,
  parent = '',
) {
  const pages = (await listPages(data, space, site)).filter((p) => !p.trashed);
  if (pages.length >= MAX_PAGES) throw Error(`A site can have up to ${MAX_PAGES} pages.`);
  const placed = arrange(pages);
  const last = placed.filter((p) => p.resolvedParent === parent).pop();
  let order: string;
  try {
    order = orderBetween(last?.order ?? null, null);
  } catch {
    // A malformed key from a newer client: renumber the siblings first.
    const siblings = placed.filter((p) => p.resolvedParent === parent);
    const keys = freshKeys(siblings.length + 1);
    for (let i = 0; i < siblings.length; i++)
      await setPageMeta(data, space, site, siblings[i].id, { order: keys[i] });
    order = keys[siblings.length];
  }
  return writePage(data, space, site, {
    title,
    parent,
    order,
    body: `# ${cleanText(title, MAX_TITLE, 'New page')}\n\n`,
  });
}

export async function setPageMeta(
  data: Documents,
  space: string,
  site: string,
  page: string,
  fields: { title?: string; parent?: string; order?: string; trashed?: boolean },
) {
  const doc = pageDoc(site, page);
  if (fields.title !== undefined)
    await data.mapSet(
      space,
      doc,
      C.meta,
      'title',
      text(cleanText(fields.title, MAX_TITLE, 'Untitled page')),
    );
  if (fields.parent !== undefined)
    await data.mapSet(space, doc, C.meta, 'parent', text(fields.parent));
  if (fields.order !== undefined)
    await data.mapSet(space, doc, C.meta, 'order', text(fields.order));
  if (fields.trashed !== undefined)
    await data.mapSet(space, doc, C.meta, 'trashed', bool(fields.trashed));
  await data.flush(space, doc);
}

export async function applyPlacement(
  data: Documents,
  space: string,
  site: string,
  page: string,
  p: Placement,
) {
  if ('order' in p)
    return setPageMeta(data, space, site, page, { parent: p.parent, order: p.order });
  const keys = freshKeys(p.renumber.length);
  for (let i = 0; i < p.renumber.length; i++)
    await setPageMeta(data, space, site, p.renumber[i], {
      order: keys[i],
      ...(p.renumber[i] === page ? { parent: p.parent } : {}),
    });
}
/** Moves a page up, down, in or out in the tree. Returns false when nothing changes. */
export async function movePage(
  data: Documents,
  space: string,
  site: string,
  page: string,
  move: Move,
) {
  const pages = (await listPages(data, space, site)).filter((p) => !p.trashed);
  const plan = planMove(pages, page, move);
  if (!plan) return false;
  await applyPlacement(data, space, site, page, plan);
  return true;
}
/** Trash is a flag, so a page can be restored and a concurrent edit cannot half-revive it. */
export const trashPage = (
  data: Documents,
  space: string,
  site: string,
  page: string,
  trashed = true,
) => setPageMeta(data, space, site, page, { trashed });

// ---- assets -------------------------------------------------------------

export async function recordHolder(
  data: Documents,
  space: string,
  site: string,
  hash: string,
  address: string,
  on = true,
) {
  const doc = siteDoc(site);
  if (on) await data.mapSet(space, doc, C.holders, holderKey(hash, address), int(Date.now()));
  else await data.mapDelete(space, doc, C.holders, holderKey(hash, address));
  await data.flush(space, doc);
}
/**
 * Notes in the personal space that `site` is shared into the reader space
 * `group`, so every one of this person's devices re-shares after a publish.
 */
export async function recordReader(
  data: Documents,
  space: string,
  site: string,
  group: string,
  on = true,
) {
  const doc = siteDoc(site);
  if (on) await data.mapSet(space, doc, C.readers, group, int(Date.now()));
  else await data.mapDelete(space, doc, C.readers, group);
  await data.flush(space, doc);
}
async function recordAsset(
  data: Documents,
  space: string,
  site: string,
  ref: AssetRef,
  holder: string,
) {
  const doc = siteDoc(site);
  await data.mapSet(space, doc, C.assets, ref.hash, attachment(ref));
  await data.mapSet(space, doc, C.holders, holderKey(ref.hash, holder), int(Date.now()));
  await data.flush(space, doc);
}

/** Imports image bytes into the shared hash cache and the site's asset table. */
export async function addImageBytes(
  w: Host,
  space: string,
  site: string,
  image: { bytes: Uint8Array; name: string; mime: string },
) {
  if (!isImageMime(image.mime)) throw Error('Sites can show PNG, JPEG, GIF and WebP images only.');
  if (!image.bytes.length || image.bytes.length > ASSET_MAX)
    throw Error('Choose an image up to 8 MB.');
  const stored = await w.files.put(image.bytes);
  const ref: AssetRef = {
    hash: stored.hash,
    size: stored.size,
    mime: image.mime,
    name: cleanText(image.name, MAX_TITLE, 'Image'),
  };
  await recordAsset(w.data, space, site, ref, stored.holder);
  return ref;
}

/**
 * Adds a Drive or Photos asset (the `asset.selected` contract) to the site.
 * Only the reference is copied into Sites' own document; the producer's
 * records are never written. The bytes are fetched from the holder later.
 */
export async function addContractAsset(data: Documents, space: string, site: string, asset: Asset) {
  const r = assetFromContract(asset);
  if ('problem' in r) throw Error(r.problem);
  await recordAsset(data, space, site, r.ref, r.holder);
  return r.ref;
}
export function assetEvent(asset: Asset): Extract<Integration, { type: 'asset.selected' }> {
  return { v: 1, type: 'asset.selected', asset };
}

// ---- publishing ---------------------------------------------------------

export type DraftRelease = {
  pages: ManifestPage[];
  snapshots: Map<string, string>;
  assets: string[];
  home: string;
};

// Screens recompute the draft release on every state change; most pages are
// unchanged between calls, so remember recent snapshot hashes.
const hashes = new Map<string, string>();
function snapHash(json: string) {
  let h = hashes.get(json);
  if (h === undefined) {
    if (hashes.size > 400) hashes.clear();
    h = sha256(json);
    hashes.set(json, h);
  }
  return h;
}

/** The release the current draft would produce, without writing anything. */
export function draftRelease(site: SiteInfo, pages: Page[]): DraftRelease {
  const live = arrange(pages.filter((p) => !p.trashed));
  const snapshots = new Map<string, string>();
  const assets = new Set<string>();
  const out: ManifestPage[] = live.map((p) => {
    const json = snapshotJson(p.title, p.body.slice(0, MAX_BODY));
    const snap = snapHash(json);
    snapshots.set(snap, json);
    for (const h of assetRefs(parse(p.body))) assets.add(h);
    return { id: p.id, title: p.title, parent: p.resolvedParent, order: p.order, snap };
  });
  const home = live.some((p) => p.id === site.home) ? site.home : (live[0]?.id ?? '');
  return { pages: out, snapshots, assets: [...assets], home };
}

/** True when publishing now would change what readers see. */
export function draftDiffers(site: SiteInfo, draft: DraftRelease, current: Manifest | null) {
  if (!current) return true;
  if (current.title !== site.title || current.home !== draft.home) return true;
  if (current.pages.length !== draft.pages.length) return true;
  return draft.pages.some((p, i) => {
    const q = current.pages[i];
    return q.id !== p.id || q.title !== p.title || q.parent !== p.parent || q.snap !== p.snap;
  });
}

export type Check = { problems: string[]; warnings: string[] };
/** Reasons a draft cannot be published, and things worth a look before it is. */
export function checkDraft(site: SiteInfo, pages: Page[], devices: string[]): Check {
  const problems: string[] = [];
  const warnings: string[] = [];
  const live = pages.filter((p) => !p.trashed);
  if (!live.length) problems.push('Add a page before publishing.');
  if (live.length > MAX_PAGES) problems.push(`A site can have up to ${MAX_PAGES} pages.`);
  const ids = new Set(live.map((p) => p.id));
  for (const p of live) {
    const blocks = parse(p.body);
    if (p.body.length > MAX_BODY)
      problems.push(`“${p.title}” is longer than ${MAX_BODY} characters.`);
    for (const h of assetRefs(blocks)) {
      const ref = site.assets[h];
      if (!ref) problems.push(`“${p.title}” shows an image that is not in this site’s assets.`);
      else if (!(site.holders[h] ?? []).some((a) => devices.includes(a)))
        problems.push(
          `No linked device holds “${ref.name}”. Add it again from Drive, Photos or a file.`,
        );
    }
    for (const id of pageLinks(blocks))
      if (!ids.has(id)) warnings.push(`“${p.title}” links to a page that is not published.`);
    for (const raw of invalidLinks(blocks))
      warnings.push(`“${p.title}” has a link that will show as text: ${raw.slice(0, 60)}`);
  }
  return { problems: [...new Set(problems)], warnings: [...new Set(warnings)] };
}

/**
 * Publishes the draft as a new immutable release: page snapshots first, then
 * the manifest, then the site's pointer. A peer that sees the pointer before
 * the rest keeps showing its previous complete release until everything
 * arrives. Returns the manifest.
 */
export async function publish(w: Host, space: string, site: string): Promise<Manifest> {
  const data = w.data;
  const info = await readSite(data, space, site);
  if (!info) throw Error('This site is not on this device.');
  const pages = await listPages(data, space, site);
  const { devices, address } = w.snapshot();
  const check = checkDraft(info, pages, [...devices, address]);
  if (check.problems.length) throw Error(check.problems[0]);
  const draft = draftRelease(info, pages);
  for (const [snap, json] of draft.snapshots) {
    const doc = snapDoc(site, snap);
    // Content-addressed: an unchanged page reuses the snapshot already published.
    if (await readSnapshot(data, space, site, snap)) continue;
    await data.createDoc(space, doc);
    await data.mapSet(space, doc, C.page, 'json', text(json));
    await data.flush(space, doc);
  }
  const releases = await listReleases(data, space, site);
  const assets: ManifestAsset[] = draft.assets.map((h) => ({
    ...info.assets[h],
    holders: info.holders[h] ?? [],
  }));
  const rel = newId();
  const manifest: Manifest = {
    v: SCHEMA,
    site,
    id: rel,
    number: (releases[0]?.number ?? 0) + 1,
    published: Date.now(),
    by: address,
    title: info.title,
    home: draft.home,
    pages: draft.pages,
    assets,
  };
  const json = JSON.stringify(manifest);
  const doc = releaseDoc(site, rel);
  await data.createDoc(space, doc);
  await data.mapSet(space, doc, C.manifest, 'json', text(json));
  await data.mapSet(space, doc, C.manifest, 'digest', text(sha256(json)));
  await data.flush(space, doc);
  const sdoc = siteDoc(site);
  await data.mapSet(space, sdoc, C.published, 'current', text(rel));
  await data.flush(space, sdoc);
  return parseManifest(site, rel, json, sha256(json))!;
}

/** Points readers back at an earlier release that this device holds. */
export async function restoreRelease(data: Documents, space: string, site: string, rel: string) {
  const doc = siteDoc(site);
  await data.mapSet(space, doc, C.published, 'current', text(rel));
  await data.flush(space, doc);
}
