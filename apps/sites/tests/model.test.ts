// In-memory fixture and pure logic tests. `createTestWorkspace` is one
// device with no networking, merging or persistence; the real SDK scenarios
// are in sync.test.ts.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createTestWorkspace } from '@suite/workspace/testing';
import { listDocsByPrefix } from '@suite/workspace';
import type { Asset } from '@suite/contracts';
import { sha256 } from '../shared/sha256';
import {
  assetRefs,
  imageMarkup,
  linkTarget,
  pageLinkMarkup,
  pageLinks,
  parse,
  parseInline,
} from '../shared/markup';
import { arrange, planMove, resolveParents } from '../shared/tree';
import { sampleBanner } from '../shared/png';
import { rebase, BodyEditor } from '../shared/editor';
import { resolveView } from '../shared/view';
import { SiteModel } from '../shared/site';
import {
  C,
  MAX_BODY,
  pageDoc,
  parseManifest,
  parseSnapshot,
  releaseDoc,
  snapPrefix,
  snapshotJson,
  type Manifest,
} from '../shared/schema';
import {
  addContractAsset,
  addPage,
  applyPlacement,
  checkDraft,
  createSite,
  listPages,
  listReleases,
  movePage,
  publish,
  readSite,
  readSnapshot,
  setPageMeta,
  trashPage,
} from '../shared/store';
import { PageContent } from '../web/content';

const nodeSha = (s: string | Uint8Array) => createHash('sha256').update(s).digest('hex');

test('sha256 matches node crypto, including emoji and lone surrogates', () => {
  for (const s of ['', 'abc', 'Field station — 🏔️ wiki', 'x'.repeat(1000), '\ud800 lone'])
    assert.equal(sha256(s), nodeSha(Buffer.from(s, 'utf8')));
  assert.equal(sha256('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
});

test('markup parses headings, lists, images, dividers and links', () => {
  const hash = 'a'.repeat(64);
  const blocks = parse(
    [
      '# Title',
      'Some **bold** and a [page](page:abc-1) plus [web](https://example.org/x?y=1).',
      '',
      '- one',
      '- two',
      '',
      imageMarkup('Alt', hash),
      '---',
      '### Small',
    ].join('\n'),
  );
  assert.deepEqual(
    blocks.map((b) => b.t),
    ['heading', 'paragraph', 'list', 'image', 'divider', 'heading'],
  );
  assert.deepEqual(pageLinks(blocks), ['abc-1']);
  assert.deepEqual(assetRefs(blocks), [hash]);
  const para = blocks[1];
  assert.ok(para.t === 'paragraph');
  assert.deepEqual(
    para.inlines.map((x) => x.t),
    ['text', 'strong', 'text', 'link', 'text', 'link', 'text'],
  );
  assert.equal(pageLinkMarkup('A [weird] title', 'p1'), '[A weird title](page:p1)');
});

test('unsafe link targets are refused and stay visible as text', () => {
  for (const raw of [
    'javascript:alert(1)',
    'JAVASCRIPT:alert(1)',
    'data:text/html,hi',
    '/relative',
    'vbscript:x',
    'https://a b',
    'page:../x',
    'file:///etc/passwd',
  ])
    assert.equal(linkTarget(raw).kind, 'invalid', raw);
  assert.deepEqual(linkTarget('mailto:team@example.org'), {
    kind: 'url',
    href: 'mailto:team@example.org',
  });
  const inl = parseInline('[click](javascript:alert(1))');
  // The parenthesis inside the target means it does not even parse as a link.
  assert.ok(inl.every((x) => x.t !== 'link' || x.to.kind !== 'url'));
});

test('the web renderer escapes user text and never emits a script or unsafe href', () => {
  const body = [
    '# <script>alert(1)</script>',
    '<img src=x onerror=alert(1)> and [bad](javascript:void) and [ok](https://example.org)',
    '[home](page:home) [gone](page:missing)',
    '![<b>alt</b>](asset:' + 'b'.repeat(64) + ')',
  ].join('\n\n');
  const html = renderToStaticMarkup(
    createElement(PageContent, {
      body,
      onPage: () => {},
      hasPage: (id: string) => id === 'home',
      image: (hash: string, alt: string) => createElement('span', { 'data-hash': hash }, alt),
    }),
  );
  assert.ok(!html.includes('<script'), html);
  assert.ok(!html.includes('<img'), html);
  assert.ok(!/href="(?!https:\/\/example\.org)/.test(html), html);
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.ok(html.includes('&lt;img src=x onerror=alert(1)&gt;'));
  assert.ok(html.includes('rel="noopener noreferrer nofollow"'));
  assert.ok(html.includes('class="sites-broken" title="This page is not published">gone'));
  assert.ok(html.includes('&lt;b&gt;alt&lt;/b&gt;'));
});

test('the page tree orders siblings, breaks concurrent cycles the same way everywhere and plans moves', () => {
  const pages = [
    { id: 'a', parent: '', order: 'V' },
    { id: 'b', parent: '', order: 'k' },
    { id: 'c', parent: 'a', order: 'V' },
    { id: 'd', parent: 'gone', order: 'G' },
  ];
  assert.deepEqual(
    arrange(pages).map((p) => [p.id, p.depth]),
    // d's parent is gone, so it sits at the top level.
    [
      ['d', 0],
      ['a', 0],
      ['c', 1],
      ['b', 0],
    ],
  );
  // Two devices made x a child of y and y a child of x while apart.
  const cyclic = [
    { id: 'y', parent: 'x', order: 'V' },
    { id: 'x', parent: 'y', order: 'V' },
    { id: 'z', parent: 'y', order: 'V' },
  ];
  const parents = resolveParents(cyclic);
  assert.equal(parents.get('x'), '');
  assert.equal(parents.get('y'), 'x');
  assert.deepEqual(resolveParents([...cyclic].reverse()), parents);
  const indent = planMove(pages, 'b', 'indent')!;
  assert.equal(indent.parent, 'a');
  assert.ok('order' in indent && indent.order > 'V', 'after the existing child');
  assert.equal(planMove(pages, 'd', 'up'), null);
  // Equal keys break ties by ID.
  assert.deepEqual(
    arrange([
      { id: 'n', parent: '', order: 'V' },
      { id: 'm', parent: '', order: 'V' },
    ]).map((p) => p.id),
    ['m', 'n'],
  );
  const out = planMove(pages, 'c', 'outdent')!;
  assert.equal(out.parent, '');
  assert.ok('order' in out && out.order > 'V' && out.order < 'k');
  // Two siblings with the same key (chosen offline): the move renumbers.
  const tied = [
    { id: 'p', parent: '', order: 'V' },
    { id: 'q', parent: '', order: 'V' },
    { id: 'r', parent: '', order: 'V' },
  ];
  assert.deepEqual(planMove(tied, 'r', 'up'), { parent: '', renumber: ['p', 'r', 'q'] });
});

test('the sample banner is a valid PNG', () => {
  const png = sampleBanner();
  assert.deepEqual([...png.slice(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  assert.ok(png.length > 80_000 && png.length < 1024 * 1024, 'under the group transfer cap');
  const view = new DataView(png.buffer);
  assert.equal(view.getUint32(16), 240);
  assert.equal(view.getUint32(20), 120);
});

test('a sample site is created with pages, links and a stored image', async () => {
  const w = await createTestWorkspace();
  const space = w.snapshot().space!;
  try {
    const site = await createSite(w, space, { title: 'Field wiki', sample: true });
    const info = (await readSite(w.data, space, site))!;
    assert.equal(info.title, 'Field wiki');
    const pages = await listPages(w.data, space, site);
    assert.equal(pages.length, 4);
    const tree = arrange(pages);
    assert.deepEqual(
      tree.map((p) => [p.title, p.depth]),
      [
        ['Home', 0],
        ['Getting started', 0],
        ['Trip notes', 1],
        ['Packing list', 0],
      ],
    );
    assert.equal(info.home, tree[0].id);
    const [hash] = Object.keys(info.assets);
    assert.equal(info.assets[hash].mime, 'image/png');
    assert.deepEqual(info.holders[hash], ['test-device']);
    const bytes = (await w.files.read(hash))!;
    assert.equal(nodeSha(bytes), hash);
    // Sites writes only its own documents.
    const all = await w.data.listDocs(space);
    assert.ok(
      all.every((d) => d.startsWith('sites.')),
      all.join(','),
    );
  } finally {
    await w.close();
  }
});

test('publishing freezes a release; later draft edits do not change it until the next publish', async () => {
  const w = await createTestWorkspace();
  const space = w.snapshot().space!;
  try {
    const site = await createSite(w, space, { title: 'Wiki', sample: true });
    const v1 = await publish(w, space, site);
    assert.equal(v1.number, 1);
    assert.equal(v1.pages.length, 4);
    assert.equal(v1.assets.length, 1);
    assert.deepEqual(v1.assets[0].holders, ['test-device']);
    for (const p of v1.pages) assert.ok(await readSnapshot(w.data, space, site, p.snap));
    const snaps1 = await listDocsByPrefix(w.data, space, snapPrefix(site));
    assert.equal(snaps1.length, 4);

    // Edit one draft page: the published snapshot is unchanged.
    const home = v1.pages.find((p) => p.id === v1.home)!;
    const doc = pageDoc(site, home.id);
    await w.data.textInsert(space, doc, C.body, 0, 'DRAFT ');
    await w.data.flush(space, doc);
    const published = (await readSnapshot(w.data, space, site, home.snap))!;
    assert.ok(!published.body.startsWith('DRAFT'));
    assert.equal((await readSite(w.data, space, site))!.current, v1.id);

    const v2 = await publish(w, space, site);
    assert.equal(v2.number, 2);
    const snaps2 = await listDocsByPrefix(w.data, space, snapPrefix(site));
    assert.equal(snaps2.length, 5, 'only the changed page gets a new snapshot');
    assert.ok(
      (await readSnapshot(
        w.data,
        space,
        site,
        v2.pages.find((p) => p.id === home.id)!.snap,
      ))!.body.startsWith('DRAFT'),
    );
    assert.equal((await readSite(w.data, space, site))!.current, v2.id);
    assert.deepEqual(
      (await listReleases(w.data, space, site)).map((r) => r.number),
      [2, 1],
    );
  } finally {
    await w.close();
  }
});

test('tampered manifests and snapshots are rejected', () => {
  const json = JSON.stringify({
    v: 1,
    site: 's1',
    id: 'r1',
    number: 1,
    published: 1,
    by: 'x',
    title: 'T',
    home: 'p',
    pages: [{ id: 'p', title: 'P', parent: '', order: 'V', snap: 'c'.repeat(64) }],
    assets: [],
  });
  assert.ok(parseManifest('s1', 'r1', json, sha256(json)));
  assert.equal(parseManifest('s1', 'r1', json, sha256(json + ' ')), null);
  assert.equal(parseManifest('s1', 'other', json, sha256(json)), null);
  const noHome = json.replace('"home":"p"', '"home":"q"');
  assert.equal(parseManifest('s1', 'r1', noHome, sha256(noHome)), null);
  const snap = snapshotJson('Title', 'Body');
  assert.deepEqual(parseSnapshot(sha256(snap), snap), { v: 1, title: 'Title', body: 'Body' });
  assert.equal(parseSnapshot(sha256(snap), snap.replace('Body', 'Evil')), null);
});

test('publishing is refused for an image no linked device holds, and for an unknown image', async () => {
  const w = await createTestWorkspace();
  const space = w.snapshot().space!;
  try {
    const site = await createSite(w, space, { title: 'Wiki' });
    // A labelled example record from another app whose holder is not linked.
    const example: Asset = {
      hash: 'e'.repeat(64),
      size: 1234,
      mime: 'image/png',
      name: 'Example from Photos.png',
      holder: 'not-linked',
    };
    await addContractAsset(w.data, space, site, example);
    const [home] = await listPages(w.data, space, site);
    await w.data.textInsert(space, home.doc, C.body, 0, imageMarkup('x', example.hash) + '\n\n');
    await w.data.flush(space, home.doc);
    const info = (await readSite(w.data, space, site))!;
    const pages = await listPages(w.data, space, site);
    assert.match(checkDraft(info, pages, ['test-device']).problems[0], /No linked device holds/);
    await assert.rejects(publish(w, space, site), /No linked device holds/);

    await w.data.textInsert(space, home.doc, C.body, 0, imageMarkup('y', 'f'.repeat(64)) + '\n\n');
    await w.data.flush(space, home.doc);
    assert.ok(
      checkDraft(info, await listPages(w.data, space, site), ['test-device']).problems.some((p) =>
        /not in this site/.test(p),
      ),
    );
  } finally {
    await w.close();
  }
});

test('asset.selected records are validated before they become site images', async () => {
  const w = await createTestWorkspace();
  const space = w.snapshot().space!;
  try {
    const site = await createSite(w, space, { title: 'Wiki' });
    const base: Asset = {
      hash: 'a'.repeat(64),
      size: 10,
      mime: 'image/jpeg',
      name: 'Photo.jpg',
      holder: 'phone',
    };
    await assert.rejects(
      addContractAsset(w.data, space, site, { ...base, mime: 'image/svg+xml' }),
      /PNG, JPEG/,
    );
    await assert.rejects(addContractAsset(w.data, space, site, { ...base, hash: 'nope' }), /hash/);
    await assert.rejects(
      addContractAsset(w.data, space, site, { ...base, size: 9 * 1024 * 1024 }),
      /8 MB/,
    );
    const ref = await addContractAsset(w.data, space, site, { ...base, name: 'Photo\u0000.jpg' });
    assert.equal(ref.name, 'Photo .jpg');
    const info = (await readSite(w.data, space, site))!;
    assert.deepEqual(info.holders[base.hash], ['phone']);
    assert.equal(info.assets[base.hash].size, 10);
  } finally {
    await w.close();
  }
});

test('page operations: add, move, indent, trash', async () => {
  const w = await createTestWorkspace();
  const space = w.snapshot().space!;
  try {
    const site = await createSite(w, space, { title: 'Wiki' });
    const a = await addPage(w.data, space, site, 'Alpha');
    const b = await addPage(w.data, space, site, 'Beta');
    const titles = async () =>
      arrange((await listPages(w.data, space, site)).filter((p) => !p.trashed)).map(
        (p) => `${p.depth}:${p.title}`,
      );
    assert.deepEqual(await titles(), ['0:Home', '0:Alpha', '0:Beta']);
    assert.ok(await movePage(w.data, space, site, b, 'up'));
    assert.deepEqual(await titles(), ['0:Home', '0:Beta', '0:Alpha']);
    assert.ok(await movePage(w.data, space, site, a, 'indent'));
    assert.deepEqual(await titles(), ['0:Home', '0:Beta', '1:Alpha']);
    assert.equal(await movePage(w.data, space, site, a, 'down'), false);
    assert.ok(await movePage(w.data, space, site, a, 'outdent'));
    assert.deepEqual(await titles(), ['0:Home', '0:Beta', '0:Alpha']);
    await trashPage(w.data, space, site, b);
    assert.deepEqual(await titles(), ['0:Home', '0:Alpha']);
    await setPageMeta(w.data, space, site, b, { trashed: false });
    // Renumbering path.
    const pages = (await listPages(w.data, space, site)).filter((p) => !p.trashed);
    await applyPlacement(w.data, space, site, a, {
      parent: '',
      renumber: [a, ...pages.filter((p) => p.id !== a).map((p) => p.id)],
    });
    assert.equal((await titles())[0], '0:Alpha');
  } finally {
    await w.close();
  }
});

test('the reader keeps the previous complete release while the new one is missing pieces', () => {
  const rel = (id: string, number: number, snaps: string[], assets: string[]): Manifest => ({
    v: 1,
    site: 's',
    id,
    number,
    published: number,
    by: 'mac',
    title: 'T',
    home: 'p0',
    pages: snaps.map((snap, i) => ({ id: 'p' + i, title: 'P', parent: '', order: 'V', snap })),
    assets: assets.map((hash) => ({
      hash,
      size: 1,
      mime: 'image/png',
      name: 'i',
      holders: ['mac'],
    })),
  });
  const v1 = rel('r1', 1, ['1'.repeat(64)], []);
  const v2 = rel('r2', 2, ['1'.repeat(64), '2'.repeat(64)], ['a'.repeat(64)]);
  const snaps = new Set(['1'.repeat(64), '2'.repeat(64)]);
  const has = (s: string) => snaps.has(s);
  let view = resolveView('r2', [v1, v2], has, () => false);
  assert.equal(view.shown?.id, 'r1');
  assert.equal(view.target?.id, 'r2');
  assert.equal(view.target?.assetsMissing.length, 1);
  assert.equal(view.upToDate, false);
  view = resolveView('r2', [v1, v2], has, () => true);
  assert.equal(view.shown?.id, 'r2');
  assert.ok(view.upToDate);
  // The pointer arrived before its manifest.
  view = resolveView('r3', [v1, v2], has, () => true);
  assert.equal(view.shown?.id, 'r2');
  assert.equal(view.target?.release, null);
  // A missing page snapshot also holds the new release back.
  view = resolveView(
    'r2',
    [v1, v2],
    (s) => s === '1'.repeat(64),
    () => true,
  );
  assert.equal(view.shown?.id, 'r1');
  assert.equal(view.target?.pagesMissing, 1);
  // Nothing published yet.
  assert.deepEqual(
    resolveView(null, [], has, () => true),
    { target: null, shown: null, upToDate: true },
  );
});

test('rebase keeps both edits when they touch different places, and never drops typed text', () => {
  assert.equal(rebase('hello world', 'hello brave world', 'hello world!'), 'hello brave world!');
  assert.equal(rebase('hello world', 'hi world', 'hello world, again'), 'hi world, again');
  assert.equal(rebase('abc', 'aXc', 'aYc'), 'aYXc');
  assert.equal(rebase('😀 a', '😀 ab', 'x😀 a'), 'x😀 ab');
});

test('the body editor writes through, flushes and refuses an over-long page', async () => {
  const w = await createTestWorkspace();
  const space = w.snapshot().space!;
  try {
    const site = await createSite(w, space, { title: 'Wiki' });
    const [home] = await listPages(w.data, space, site);
    const ed = new BodyEditor(w, space, home.doc, 10);
    await ed.open();
    assert.equal(ed.getState().text, home.body);
    ed.change(home.body + 'More text.');
    await ed.flush();
    assert.equal(await w.data.textValue(space, home.doc, C.body), home.body + 'More text.');
    assert.equal(ed.getState().save, 'saved');
    assert.equal(ed.change('x'.repeat(MAX_BODY + 1)), false);
    assert.ok(ed.getState().tooLong);
    assert.equal(ed.getState().text, home.body + 'More text.');
    // A change made elsewhere on this device (another screen) is picked up.
    await w.data.textInsert(space, home.doc, C.body, 0, 'Top. ');
    await w.data.flush(space, home.doc);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(ed.getState().text, 'Top. ' + home.body + 'More text.');
    await ed.close();
  } finally {
    await w.close();
  }
});

test('the site model shows the draft, publishes and reports the reader view', async () => {
  const w = await createTestWorkspace();
  const space = w.snapshot().space!;
  try {
    const site = await createSite(w, space, { title: 'Wiki', sample: true });
    const model = new SiteModel(w, space, site);
    await model.start();
    let s = model.getState();
    assert.ok(s.ready);
    assert.equal(s.tree.length, 4);
    assert.equal(s.view.target, null);
    assert.ok(s.dirty);
    assert.deepEqual(s.check.problems, []);
    const m = await model.publish();
    s = model.getState();
    assert.equal(s.view.shown?.id, m.id);
    assert.ok(s.view.upToDate);
    assert.equal(s.dirty, false);
    const hash = m.assets[0].hash;
    assert.deepEqual(model.availability(hash), { status: 'local' });
    // A draft change marks the draft as unpublished.
    await setPageMeta(w.data, space, site, m.home, { title: 'Start' });
    await model.touch(m.home);
    assert.ok(model.getState().dirty);
    assert.equal(model.getState().view.shown?.pages[0].title, 'Home');
    model.close();
    // The release document is the only place the published manifest lives.
    assert.ok((await w.data.listDocs(space)).includes(releaseDoc(site, m.id)));
  } finally {
    await w.close();
  }
});

test('image availability uses files.has without reading bytes, and a cleared cache withdraws the holder record', async () => {
  const w = await createTestWorkspace();
  const space = w.snapshot().space!;
  const self = w.snapshot().address;
  let reads = 0;
  const read = w.files.read.bind(w.files);
  w.files.read = (hash: string) => (reads++, read(hash));
  try {
    const site = await createSite(w, space, { title: 'Wiki', sample: true });
    const hash = Object.keys((await readSite(w.data, space, site))!.assets)[0];
    assert.deepEqual((await readSite(w.data, space, site))!.holders[hash], [self]);

    // Opening the site finds the bytes with `has`, never reading them.
    let model = new SiteModel(w, space, site);
    await model.start();
    assert.deepEqual(model.availability(hash), { status: 'local' });
    assert.equal(reads, 0, 'no bytes read to decide availability');
    model.close();

    // The cache is cleared: the next open withdraws this device's holder record.
    await w.files.evict(hash);
    model = new SiteModel(w, space, site);
    await model.start();
    assert.equal(model.availability(hash).status, 'unavailable');
    assert.equal((await readSite(w.data, space, site))!.holders[hash], undefined);
    assert.equal(model.getState().site!.holders[hash], undefined);
    assert.ok(
      model.getState().check.problems.some((p) => /linked device/.test(p)),
      'publishing now says no device holds it',
    );
    model.close();

    // The bytes come back: the device claims the image again.
    const again = await w.files.put(sampleBanner());
    assert.equal(again.hash, hash);
    model = new SiteModel(w, space, site);
    await model.start();
    assert.deepEqual(model.availability(hash), { status: 'local' });
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual((await readSite(w.data, space, site))!.holders[hash], [self]);
    // Bytes believed local but gone when read are withdrawn at once.
    await w.files.evict(hash);
    assert.equal(await model.read(hash), null);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal((await readSite(w.data, space, site))!.holders[hash], undefined);
    model.close();
  } finally {
    await w.close();
  }
});
