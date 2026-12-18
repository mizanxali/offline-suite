import { useMemo, useRef, useState, type ChangeEvent } from 'react';
import {
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  BookOpen,
  FilePlus,
  FolderOpen,
  Globe,
  Home as HomeIcon,
  ImagePlus,
  Link2,
  LoaderCircle,
  Pencil,
  RotateCcw,
  Send,
  Trash2,
} from 'lucide-react';
import type { AppProps, Workspace } from '@suite/workspace';
import { useWorkspace } from '@suite/ui';
import { pickAsset } from '@suite/workspace/pick';
import type { Asset } from '@suite/contracts';
import type { Availability } from '../shared/assets';
import {
  connection,
  deviceName,
  useAssetInbox,
  useBody,
  useImageSource,
  useSite,
  useSites,
} from '../shared/hooks';
import { imageMarkup, pageLinkMarkup } from '../shared/markup';
import {
  ASSET_MAX,
  IMAGE_MIMES,
  formatBytes,
  isImageMime,
  mimeFromName,
  pageDoc,
  type Page,
} from '../shared/schema';
import type { SiteModel, SiteState } from '../shared/site';
import { addPage, movePage, renameSite, setHome, setPageMeta, trashPage } from '../shared/store';
import { arrange } from '../shared/tree';
import { sampleBanner } from '../shared/png';
import { PageContent } from './content';
import './sites.css';

export default function Sites({ workspace, onClose }: AppProps) {
  const state = useWorkspace(workspace);
  if (!state.space)
    return (
      <div className="sites">
        <h1>Sites</h1>
        <div className="sites-empty">
          <p>
            Sites live in your personal workspace so your linked devices can edit and read them.
          </p>
          <p>
            To use the workspace of another device, open Devices and join it first. Two separately
            created workspaces cannot be merged later.
          </p>
          <div className="sites-row">
            <button
              className="primary"
              onClick={() =>
                workspace.create().catch(() => workspace.report('Could not create a workspace.'))
              }
            >
              Create workspace on this device
            </button>
            <button onClick={onClose}>Back</button>
          </div>
        </div>
      </div>
    );
  return <Home key={state.space} w={workspace} space={state.space} />;
}

function Home({ w, space }: { w: Workspace; space: string }) {
  const ws = useWorkspace(w);
  const { sites, create } = useSites(w, space);
  const [chosen, setChosen] = useState<string | null>(null);
  const current = sites?.find((s) => s.id === chosen) ?? sites?.[0] ?? null;
  const conn = connection(ws);
  const make = async (sample: boolean) => {
    const id = await create(
      sample ? { title: 'Field station wiki', sample: true } : { title: 'Untitled site' },
    );
    if (id) setChosen(id);
  };
  return (
    <div className="sites">
      <div className="sites-head">
        <h1>Sites</h1>
        {sites && sites.length > 0 && (
          <select
            aria-label="Site"
            value={current?.id ?? ''}
            onChange={(e) => setChosen(e.target.value)}
          >
            {sites.map((s) => (
              <option key={s.id} value={s.id}>
                {s.title}
              </option>
            ))}
          </select>
        )}
        <button onClick={() => void make(false)}>
          <FilePlus size={16} /> New site
        </button>
        <button onClick={() => void make(true)}>
          <BookOpen size={16} /> Sample wiki
        </button>
        <small role="status" className={conn.live ? 'sites-live' : ''}>
          {conn.label}
        </small>
      </div>
      {!sites ? (
        <p className="sites-muted">Opening sites…</p>
      ) : !current ? (
        <div className="sites-none">
          <Globe size={42} strokeWidth={1.4} />
          <p>Create a site, or start from the sample wiki with linked pages and an image.</p>
        </div>
      ) : (
        <SiteView key={current.id} w={w} space={space} site={current.id} />
      )}
    </div>
  );
}

const options = {};

function SiteView({ w, space, site }: { w: Workspace; space: string; site: string }) {
  const { model, state } = useSite(w, space, site, options);
  const [mode, setMode] = useState<'edit' | 'read'>('edit');
  const [title, setTitle] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  if (!model || !state?.ready) return <p className="sites-muted">Opening the site…</p>;
  if (!state.site) return <p className="sites-muted">This site is not on this device any more.</p>;
  const info = state.site;
  const target = state.view.target;
  const doPublish = async () => {
    setBusy(true);
    setNotice(null);
    try {
      const m = await model.publish();
      setNotice(
        `Published version ${m.number}. Readers on linked devices keep it after this device goes away.`,
      );
    } catch (e) {
      setNotice((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const saveTitle = () => {
    if (title !== null && title.trim() && title.trim() !== info.title)
      void renameSite(w.data, space, site, title).catch(() =>
        w.report('Could not rename the site.'),
      );
    setTitle(null);
  };
  return (
    <>
      <div className="sites-bar">
        <input
          className="sites-title"
          aria-label="Site title"
          value={title ?? info.title}
          onChange={(e) => setTitle(e.target.value)}
          onBlur={saveTitle}
          onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
        />
        <nav className="sites-tabs" aria-label="Site views">
          <button
            className={mode === 'edit' ? 'active' : ''}
            aria-pressed={mode === 'edit'}
            onClick={() => setMode('edit')}
          >
            <Pencil size={15} /> Draft
          </button>
          <button
            className={mode === 'read' ? 'active' : ''}
            aria-pressed={mode === 'read'}
            onClick={() => setMode('read')}
          >
            <Globe size={15} /> Published
          </button>
        </nav>
        <span className="sites-muted" role="status">
          {!target
            ? 'Not published yet'
            : state.dirty
              ? `Draft differs from version ${target.release?.number ?? '…'}`
              : `Version ${target.release?.number ?? '…'} is up to date`}
        </span>
        <button
          className="primary"
          disabled={busy || !state.dirty || state.check.problems.length > 0}
          onClick={() => void doPublish()}
        >
          {busy ? <LoaderCircle size={15} className="sites-spin" /> : <Send size={15} />} Publish
        </button>
      </div>
      {notice && (
        <div className="sites-banner" role="status">
          {notice}
        </div>
      )}
      {mode === 'edit' && (state.check.problems.length > 0 || state.check.warnings.length > 0) && (
        <ul className="sites-checks" aria-label="Before publishing">
          {state.check.problems.map((p) => (
            <li key={p} className="problem">
              {p}
            </li>
          ))}
          {state.check.warnings.map((p) => (
            <li key={p}>{p}</li>
          ))}
        </ul>
      )}
      {state.unsyncable.length > 0 && (
        <div className="sites-banner" role="alert">
          Part of this site is too large to reach other devices. Shorten long pages or split them.
        </div>
      )}
      {mode === 'edit' ? (
        <Editor w={w} space={space} model={model} state={state} />
      ) : (
        <Reader w={w} model={model} state={state} />
      )}
    </>
  );
}

// ---- images ---------------------------------------------------------------

const blobUrl = (mime: string) => (bytes: Uint8Array) =>
  isImageMime(mime)
    ? URL.createObjectURL(new Blob([Uint8Array.from(bytes)], { type: mime }))
    : null;
const revoke = (url: string) => URL.revokeObjectURL(url);

function SiteImage({
  w,
  model,
  hash,
  alt,
  mime,
}: {
  w: Workspace;
  model: SiteModel;
  hash: string;
  alt: string;
  mime: string;
}) {
  const ws = useWorkspace(w);
  const a: Availability = model.availability(hash);
  const toSource = useMemo(() => blobUrl(mime), [mime]);
  const src = useImageSource(model, hash, a.status === 'local', toSource, revoke);
  if (!isImageMime(mime)) return <div className="sites-missing">Unsupported image type</div>;
  if (src) return <img src={src} alt={alt} />;
  return (
    <div className="sites-missing" role="img" aria-label={alt || 'Image'}>
      {a.status === 'transferring' && <LoaderCircle size={16} className="sites-spin" />}
      <span>{model.describe(hash, (x) => deviceName(ws, x))}</span>
      {a.status === 'unavailable' && (
        <button onClick={() => void model.retry(hash)}>
          <RotateCcw size={14} /> Retry
        </button>
      )}
      {a.status === 'peer' && <button onClick={() => void model.retry(hash)}>Download</button>}
    </div>
  );
}

function mimeOf(state: SiteState, hash: string) {
  const own = state.site?.assets[hash]?.mime;
  if (own) return own;
  for (const r of state.releases) for (const x of r.assets) if (x.hash === hash) return x.mime;
  return '';
}

// ---- published reader ----------------------------------------------------

function Reader({ w, model, state }: { w: Workspace; model: SiteModel; state: SiteState }) {
  const ws = useWorkspace(w);
  const shown = state.view.shown;
  const target = state.view.target;
  const [at, setAt] = useState<string | null>(null);
  const tree = useMemo(() => (shown ? arrange(shown.pages) : []), [shown]);
  const pageId = shown && shown.pages.some((p) => p.id === at) ? at! : (shown?.home ?? null);
  const entry = shown?.pages.find((p) => p.id === pageId);
  const snap = entry ? state.snapshots.get(entry.snap) : null;
  return (
    <div className="sites-reader">
      {target && !state.view.upToDate && (
        <div className="sites-banner" role="status">
          {target.release
            ? `Version ${target.release.number} is arriving`
            : 'A new version is arriving'}
          {target.pagesMissing > 0 &&
            `: ${target.pagesMissing} page${target.pagesMissing === 1 ? '' : 's'} to go`}
          {target.assetsMissing.length > 0 &&
            `: ${target.assetsMissing.length} image${target.assetsMissing.length === 1 ? '' : 's'} to go (${model.describe(target.assetsMissing[0].hash, (x) => deviceName(ws, x))})`}
          . {shown ? `Showing version ${shown.number}.` : 'Nothing complete is on this device yet.'}{' '}
          {target.assetsMissing.length > 0 && (
            <button onClick={() => void model.fetchMissing()}>Fetch now</button>
          )}
        </div>
      )}
      {!shown ? (
        <div className="sites-none">
          <Globe size={42} strokeWidth={1.4} />
          <p>
            {target
              ? 'Waiting for the published version to arrive.'
              : 'Publish the draft to give readers a version that stays put.'}
          </p>
        </div>
      ) : (
        <div className="sites-split">
          <nav className="sites-nav" aria-label="Pages">
            <strong>{shown.title}</strong>
            <small className="sites-muted">
              Version {shown.number} · {new Date(shown.published).toLocaleString()}
            </small>
            {tree.map((p) => (
              <button
                key={p.id}
                className={p.id === pageId ? 'active' : ''}
                style={{ paddingLeft: 10 + p.depth * 16 }}
                onClick={() => setAt(p.id)}
              >
                {p.title}
              </button>
            ))}
          </nav>
          <section className="sites-view">
            {snap ? (
              <PageContent
                body={snap.body}
                onPage={setAt}
                hasPage={(id) => shown.pages.some((p) => p.id === id)}
                image={(hash, alt) => (
                  <SiteImage w={w} model={model} hash={hash} alt={alt} mime={mimeOf(state, hash)} />
                )}
              />
            ) : (
              <p className="sites-muted">This page has not arrived yet.</p>
            )}
          </section>
        </div>
      )}
    </div>
  );
}

// ---- draft editor --------------------------------------------------------

function Editor({
  w,
  space,
  model,
  state,
}: {
  w: Workspace;
  space: string;
  model: SiteModel;
  state: SiteState;
}) {
  const site = state.site!;
  const [chosen, setChosen] = useState<string | null>(null);
  const page =
    state.tree.find((p) => p.id === chosen) ??
    state.tree.find((p) => p.id === site.home) ??
    state.tree[0] ??
    null;
  const act = (fn: () => Promise<unknown>, problem: string) =>
    void fn().catch((e) => w.report((e as Error).message || problem));
  const add = (parent: string) =>
    act(async () => {
      const id = await addPage(w.data, space, site.id, 'New page', parent);
      await model.touch(id);
      setChosen(id);
    }, 'Could not add a page.');
  const move = (dir: 'up' | 'down' | 'indent' | 'outdent') =>
    page &&
    act(
      async () => (await movePage(w.data, space, site.id, page.id, dir)) && model.touch(page.id),
      'Could not move the page.',
    );
  return (
    <div className="sites-editor">
      <aside className="sites-tree" aria-label="Draft pages">
        <div className="sites-row">
          <button onClick={() => add('')}>
            <FilePlus size={14} /> Page
          </button>
          <button disabled={!page} onClick={() => page && add(page.id)}>
            <FilePlus size={14} /> Subpage
          </button>
        </div>
        {state.tree.map((p) => (
          <button
            key={p.id}
            className={p.id === page?.id ? 'active' : ''}
            style={{ paddingLeft: 10 + p.depth * 16 }}
            onClick={() => setChosen(p.id)}
          >
            {p.id === site.home && <HomeIcon size={13} aria-label="Home page" />} {p.title}
          </button>
        ))}
        {page && (
          <div className="sites-row sites-tools" aria-label="Move page">
            <button title="Move up" aria-label="Move up" onClick={() => move('up')}>
              <ArrowUp size={14} />
            </button>
            <button title="Move down" aria-label="Move down" onClick={() => move('down')}>
              <ArrowDown size={14} />
            </button>
            <button title="Make subpage" aria-label="Make subpage" onClick={() => move('indent')}>
              <ArrowRight size={14} />
            </button>
            <button title="Move out" aria-label="Move out" onClick={() => move('outdent')}>
              <ArrowLeft size={14} />
            </button>
            <button
              title="Set as home page"
              aria-label="Set as home page"
              disabled={page.id === site.home}
              onClick={() =>
                act(() => setHome(w.data, space, site.id, page.id), 'Could not set the home page.')
              }
            >
              <HomeIcon size={14} />
            </button>
            <button
              title="Move to trash"
              aria-label="Move to trash"
              disabled={state.tree.length < 2}
              onClick={() =>
                act(
                  async () => (
                    await trashPage(w.data, space, site.id, page.id),
                    model.touch(page.id)
                  ),
                  'Could not trash the page.',
                )
              }
            >
              <Trash2 size={14} />
            </button>
          </div>
        )}
        {state.trashed.length > 0 && (
          <details>
            <summary>Trash ({state.trashed.length})</summary>
            {state.trashed.map((p) => (
              <div key={p.id} className="sites-row">
                <span>{p.title}</span>
                <button
                  onClick={() =>
                    act(
                      async () => (
                        await setPageMeta(w.data, space, site.id, p.id, { trashed: false }),
                        model.touch(p.id)
                      ),
                      'Could not restore the page.',
                    )
                  }
                >
                  Restore
                </button>
              </div>
            ))}
          </details>
        )}
      </aside>
      {page ? (
        <PageEditor
          key={page.id}
          w={w}
          space={space}
          model={model}
          state={state}
          page={page}
          open={setChosen}
        />
      ) : (
        <p className="sites-muted">Add a page to start.</p>
      )}
    </div>
  );
}

function PageEditor({
  w,
  space,
  model,
  state,
  page,
  open,
}: {
  w: Workspace;
  space: string;
  model: SiteModel;
  state: SiteState;
  page: Page;
  open: (id: string) => void;
}) {
  const site = state.site!;
  const { editor, state: body } = useBody(w, space, pageDoc(site.id, page.id));
  const [title, setTitle] = useState<string | null>(null);
  const area = useRef<HTMLTextAreaElement>(null);
  const file = useRef<HTMLInputElement>(null);
  const inbox = useAssetInbox(w);
  const [problem, setProblem] = useState<string | null>(null);

  const insert = (snippet: string, block = false) => {
    if (!editor) return;
    const el = area.current;
    const text = body.text;
    const at = el ? el.selectionEnd : text.length;
    const piece = block ? `${at && text[at - 1] !== '\n' ? '\n\n' : ''}${snippet}\n\n` : snippet;
    if (editor.change(text.slice(0, at) + piece + text.slice(at)))
      requestAnimationFrame(() => {
        el?.focus();
        el?.setSelectionRange(at + piece.length, at + piece.length);
      });
  };
  const saveTitle = () => {
    if (title !== null && title.trim() !== page.title)
      void setPageMeta(w.data, space, site.id, page.id, { title })
        .then(() => model.touch(page.id))
        .catch(() => w.report('Could not rename the page.'));
    setTitle(null);
  };
  const importFile = async (e: ChangeEvent<HTMLInputElement>) => {
    const f = e.target.files?.[0];
    e.target.value = '';
    if (!f) return;
    setProblem(null);
    const mime = isImageMime(f.type) ? f.type : mimeFromName(f.name);
    if (!isImageMime(mime)) return setProblem('Choose a PNG, JPEG, GIF or WebP image.');
    if (f.size > ASSET_MAX) return setProblem('Choose an image up to 8 MB.');
    try {
      const ref = await model.addImage({
        bytes: new Uint8Array(await f.arrayBuffer()),
        name: f.name,
        mime,
      });
      insert(imageMarkup(f.name.replace(/\.[^.]+$/, ''), ref.hash), true);
    } catch (err) {
      setProblem((err as Error).message);
    }
  };
  const useAsset = async (a: Asset) => {
    setProblem(null);
    try {
      const ref = await model.addAsset(a);
      insert(imageMarkup(ref.name.replace(/\.[^.]+$/, ''), ref.hash), true);
    } catch (err) {
      setProblem((err as Error).message);
    }
  };
  // The shell's picker opens over Sites; this page editor stays open underneath.
  const choose = async () => {
    setProblem(null);
    try {
      const asset = await pickAsset(w, { accept: [...IMAGE_MIMES], title: 'Insert an image' });
      if (asset) await useAsset(asset);
    } catch (err) {
      setProblem((err as Error).message);
    }
  };
  const example = async () => {
    const ref = await model.addImage({
      bytes: sampleBanner(),
      name: 'Example banner.png',
      mime: 'image/png',
    });
    insert(imageMarkup('Example image made by Sites', ref.hash), true);
  };
  const others = state.tree.filter((p) => p.id !== page.id);
  const assets = Object.values(site.assets);
  return (
    <div className="sites-page-edit">
      <div className="sites-compose">
        <input
          className="sites-page-title"
          aria-label="Page title"
          value={title ?? page.title}
          onChange={(e) => setTitle(e.target.value)}
          onBlur={saveTitle}
          onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
        />
        <div className="sites-row sites-tools" aria-label="Insert">
          <button onClick={() => insert('## Heading', true)}>Heading</button>
          <button onClick={() => insert('- List item', true)}>List</button>
          <label className="sites-select">
            <Link2 size={14} />
            <select
              aria-label="Link to page"
              value=""
              onChange={(e) =>
                e.target.value &&
                insert(
                  pageLinkMarkup(
                    others.find((p) => p.id === e.target.value)!.title,
                    e.target.value,
                  ),
                )
              }
            >
              <option value="">Link to page…</option>
              {others.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.title}
                </option>
              ))}
            </select>
          </label>
          <button onClick={() => file.current?.click()}>
            <ImagePlus size={14} /> Image
          </button>
          <button onClick={() => void choose()} title="Opens the Drive and Photos picker over Sites">
            <FolderOpen size={14} /> Choose from Drive/Photos
          </button>
          <input
            ref={file}
            type="file"
            accept="image/png,image/jpeg,image/gif,image/webp"
            hidden
            onChange={(e) => void importFile(e)}
          />
          <small className="sites-muted">
            {body.save === 'saving'
              ? 'Saving…'
              : body.save === 'error'
                ? 'Not saved'
                : 'Saved on this device'}
          </small>
        </div>
        {problem && <p className="sites-error">{problem}</p>}
        {body.tooLong && (
          <p className="sites-error">
            Pages are limited to 8,000 characters. Split this into subpages.
          </p>
        )}
        <textarea
          ref={area}
          aria-label="Page text"
          value={body.text}
          disabled={!editor?.ready}
          onChange={(e) => editor?.change(e.target.value)}
          onBlur={() => void editor?.flush()}
          spellCheck
        />
        <details className="sites-assets">
          <summary>Images ({assets.length})</summary>
          <AssetList
            title="In this site"
            items={assets.map((a) => ({
              key: a.hash,
              label: a.name,
              detail: `${formatBytes(a.size)} · ${model.describe(a.hash)}`,
              action: () => insert(imageMarkup(a.name.replace(/\.[^.]+$/, ''), a.hash), true),
              actionLabel: 'Insert',
            }))}
          />
          <AssetList
            title="Selected in Drive or Photos"
            empty="Choose “Use in another app” on a file in Drive or Photos while Sites is open to see it here."
            items={inbox.map((a) => ({
              key: a.hash,
              label: a.name,
              detail: `${a.mime} · ${formatBytes(a.size)}`,
              action: () => void useAsset(a),
              actionLabel: 'Add',
            }))}
          />
          <AssetList
            title="Example record"
            items={[
              {
                key: 'example',
                label: 'Example banner.png',
                detail: 'Generated by Sites to stand in for a Drive or Photos image',
                action: () => void example(),
                actionLabel: 'Add',
              },
            ]}
          />
        </details>
      </div>
      <section className="sites-preview" aria-label="Draft preview">
        <small className="sites-muted">Draft preview</small>
        <PageContent
          body={body.text}
          onPage={open}
          hasPage={(id) => state.tree.some((p) => p.id === id)}
          image={(hash, alt) =>
            site.assets[hash] ? (
              <SiteImage w={w} model={model} hash={hash} alt={alt} mime={site.assets[hash].mime} />
            ) : (
              <div className="sites-missing">This image is not in the site’s assets</div>
            )
          }
        />
      </section>
    </div>
  );
}

function AssetList({
  title,
  items,
  empty,
}: {
  title: string;
  empty?: string;
  items: { key: string; label: string; detail: string; action: () => void; actionLabel: string }[];
}) {
  return (
    <div className="sites-asset-group">
      <strong>{title}</strong>
      {!items.length && empty && <p className="sites-muted">{empty}</p>}
      {items.map((i) => (
        <div key={i.key} className="sites-asset">
          <span>
            {i.label}
            <small className="sites-muted"> {i.detail}</small>
          </span>
          <button onClick={i.action}>{i.actionLabel}</button>
        </div>
      ))}
    </div>
  );
}
