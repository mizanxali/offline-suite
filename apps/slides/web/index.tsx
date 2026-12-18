import { AppTitle } from '@suite/ui/web';
import {
  memo,
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import {
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Copy,
  Download,
  FolderOpen,
  GripHorizontal,
  ImagePlus,
  MonitorPlay,
  Play,
  Plus,
  Presentation as PresentationIcon,
  RotateCcw,
  Smartphone,
  Trash2,
  Type,
  X,
} from 'lucide-react';
import type { AppProps, Workspace } from '@suite/workspace';
import { pickAsset } from '@suite/workspace/pick';
import { useWorkspace } from '@suite/ui';
import { describe, exampleAsset, importImage, type AssetTracker, type ExampleKey } from '../shared/assets';
import { formatSize } from '../shared/bytes';
import type { PresenterLink } from '../shared/present';
import {
  BACKGROUNDS,
  MAX_BOXES,
  MAX_IMAGE_BYTES,
  IMAGE_RECT,
  MAX_IMAGES,
  SLIDE_H,
  SLIDE_W,
  TITLE_RECT,
  clampRect,
  deckTitle,
  fitRect,
  slideTitle,
  type Background,
  type Box,
  type Rect,
  type Slide,
  type SlideImage,
} from '../shared/schema';
import type { DeckSession } from '../shared/session';
import {
  deviceName,
  remoteLabel,
  syncLabel,
  useAssetInbox,
  useAssets,
  useDeck,
  useDecks,
  useImageSource,
  usePresenter,
  useRemote,
  useSharedText,
} from '../shared/useSlides';
import './slides.css';

// macOS and web screen. Editing, a full-screen audience view, a presenter
// view with notes, and a remote control for a presentation on another device.

const pct = (r: Rect): CSSProperties => ({
  left: `${(r.x / SLIDE_W) * 100}%`,
  top: `${(r.y / SLIDE_H) * 100}%`,
  width: `${(r.w / SLIDE_W) * 100}%`,
  height: `${(r.h / SLIDE_H) * 100}%`,
});
const colors = (bg: Background): CSSProperties => ({ background: BACKGROUNDS[bg].fill, color: BACKGROUNDS[bg].ink });

const blobUrl = (bytes: Uint8Array, _hash: string, mime: string) =>
  URL.createObjectURL(new Blob([Uint8Array.from(bytes)], { type: mime }));
const revoke = (url: string) => URL.revokeObjectURL(url);

export default function SlidesApp({ workspace, onClose }: AppProps) {
  const state = useWorkspace(workspace);
  if (!state.space)
    return (
      <div className="slides-app">
        <AppTitle id="slides" />
        <div className="sl-empty">
          <p>Decks live in your personal workspace so your iPhone can edit them and act as a remote.</p>
          <p>
            To use another device's workspace, open Devices and join it first. Two separately created workspaces
            cannot be merged later.
          </p>
          <div className="sl-row">
            <button
              className="primary"
              onClick={() => workspace.create().catch(() => workspace.report('Could not create a workspace.'))}
            >
              Create workspace on this device
            </button>
            <button onClick={onClose}>Back</button>
          </div>
        </div>
      </div>
    );
  return <Decks key={state.space} w={workspace} space={state.space} />;
}

function Decks({ w, space }: { w: Workspace; space: string }) {
  const state = useWorkspace(w);
  const { decks, ready, create, trash } = useDecks(w, space);
  const [picked, setPicked] = useState<string | null>(null);
  const [remote, setRemote] = useState(false);
  // Open the most recently edited deck, so an edit from the phone shows up.
  const current = decks.find((d) => d.id === picked) ?? decks[0] ?? null;
  const add = async () => {
    const id = await create();
    if (id) {
      setPicked(id);
      setRemote(false);
    }
  };
  return (
    <div className="slides-app">
      <div className="sl-head">
        <AppTitle id="slides" />
        {decks.length > 0 && !remote && (
          <select aria-label="Deck" value={current?.id ?? ''} onChange={(e) => setPicked(e.target.value)}>
            {decks.map((d) => (
              <option key={d.id} value={d.id}>
                {deckTitle(d)}
              </option>
            ))}
          </select>
        )}
        <button onClick={() => void add()}>
          <Plus size={16} /> New deck
        </button>
        <button className={remote ? 'primary' : ''} onClick={() => setRemote(!remote)}>
          <Smartphone size={16} /> {remote ? 'Back to editing' : 'Remote'}
        </button>
        <small>{syncLabel(state)}</small>
      </div>
      {remote ? (
        <RemotePanel w={w} space={space} />
      ) : current ? (
        <DeckEditor
          key={current.id}
          w={w}
          space={space}
          deck={current.id}
          onTrash={() => {
            if (confirm(`Delete “${deckTitle(current)}” on all your devices?`)) void trash(current.id);
          }}
        />
      ) : ready ? (
        <div className="sl-empty app-empty">
          <PresentationIcon size={36} />
          <p>Create your first deck. Present here or use your phone as a remote.</p>
          <button className="primary" onClick={() => void add()}>
            <Plus size={16} /> New deck
          </button>
        </div>
      ) : (
        <p className="sl-muted">Loading…</p>
      )}
    </div>
  );
}

// ---- Editor -----------------------------------------------------------------

// Image types Slides draws on the web, the Mac and the iPhone.
const SHOWN = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'] as const;

function DeckEditor({ w, space, deck, onTrash }: { w: Workspace; space: string; deck: string; onTrash: () => void }) {
  const { session } = useDeck(w, space, deck);
  const { tracker } = useAssets(w, space, session);
  const inbox = useAssetInbox(w);
  const state = useWorkspace(w);
  const [selected, setSelected] = useState<string | null>(null);
  const [show, setShow] = useState<null | 'audience' | 'presenter'>(null);
  const file = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!session) return;
    const save = () => void session.flush();
    const hidden = () => document.visibilityState === 'hidden' && save();
    document.addEventListener('visibilitychange', hidden);
    window.addEventListener('pagehide', save);
    return () => {
      document.removeEventListener('visibilitychange', hidden);
      window.removeEventListener('pagehide', save);
    };
  }, [session]);

  if (!session) return <p className="sl-muted">Opening…</p>;
  const slide = session.slide(selected) ?? session.slides[0] ?? null;
  const name = (a: string) => deviceName(a, state.address);

  const addSlide = async () => {
    const id = await session.addSlide(slide?.id ?? null);
    if (id) setSelected(id);
  };
  const example = async (key: ExampleKey) => {
    if (!slide) return;
    try {
      const asset = await exampleAsset(w.files, key);
      await session.insertImage(slide.id, asset, fitRect(16 / 9, IMAGE_RECT));
    } catch {
      w.report('Could not add the example image.');
    }
  };
  // The shell's picker opens over Slides; this deck stays open underneath.
  const choose = async () => {
    if (!slide) return;
    const target = slide.id;
    try {
      const asset = await pickAsset(w, { accept: [...SHOWN], title: 'Insert an image' });
      if (asset) await session.insertImage(target, asset);
    } catch (e) {
      w.report((e as Error).message);
    }
  };
  const pickFile = async (f: File | undefined) => {
    if (!f || !slide) return;
    if (f.size > MAX_IMAGE_BYTES) {
      w.report(`“${f.name}” is ${formatSize(f.size)}. Slides keeps images up to 8 MB so they can travel to your phone.`);
      return;
    }
    try {
      const bytes = new Uint8Array(await f.arrayBuffer());
      const asset = await importImage(w.files, bytes, f.name);
      let aspect = 16 / 9;
      try {
        const bmp = await createImageBitmap(f);
        aspect = bmp.width / bmp.height;
        bmp.close();
      } catch {
        /* Keep the default frame; the image is drawn contained. */
      }
      await session.insertImage(slide.id, asset, fitRect(aspect, IMAGE_RECT));
    } catch (e) {
      w.report(e instanceof Error && e.message.startsWith('Choose') ? e.message : 'Could not add the image.');
    }
  };

  return (
    <>
      <div className="sl-head" style={{ marginTop: 12 }}>
        <DeckTitle session={session} />
        <button className="primary" disabled={!session.slides.length} onClick={() => setShow('audience')}>
          <Play size={16} /> Present
        </button>
        <button disabled={!session.slides.length} onClick={() => setShow('presenter')}>
          <MonitorPlay size={16} /> Presenter view
        </button>
        <button className="plain" title="Delete deck" onClick={onTrash}>
          <Trash2 size={16} />
        </button>
      </div>

      <div className="sl-tools" role="toolbar" aria-label="Slide tools">
        <button onClick={() => void addSlide()}>
          <Plus size={16} /> Slide
        </button>
        <button disabled={!slide} onClick={() => slide && void session.duplicate(slide.id).then((id) => id && setSelected(id))}>
          <Copy size={16} /> Duplicate
        </button>
        <span className="sep" />
        <button
          disabled={!slide || slide.boxes.length >= MAX_BOXES}
          onClick={() => slide && void session.addBox(slide.id)}
        >
          <Type size={16} /> Text box
        </button>
        <button disabled={!slide || slide.images.length >= MAX_IMAGES} onClick={() => file.current?.click()}>
          <ImagePlus size={16} /> Image from file
        </button>
        <input
          ref={file}
          type="file"
          accept="image/png,image/jpeg,image/gif,image/webp"
          hidden
          onChange={(e) => {
            void pickFile(e.target.files?.[0]);
            e.target.value = '';
          }}
        />
        <button disabled={!slide || slide.images.length >= MAX_IMAGES} onClick={() => void choose()}>
          <FolderOpen size={16} /> Choose from Drive/Photos
        </button>
        <button disabled={!slide || slide.images.length >= MAX_IMAGES} onClick={() => void example('amber')}>
          Example image (sample)
        </button>
        <span className="sep" />
        {(Object.keys(BACKGROUNDS) as Background[]).map((bg) => (
          <button
            key={bg}
            className={'sl-swatch' + (slide?.bg === bg ? ' on' : '')}
            style={{ background: BACKGROUNDS[bg].fill }}
            title={`${BACKGROUNDS[bg].name} background`}
            aria-label={`${BACKGROUNDS[bg].name} background`}
            disabled={!slide}
            onClick={() => slide && void session.setBackground(slide.id, bg)}
          />
        ))}
        <span className="sep" />
        <button
          className="plain"
          title="Delete slide"
          disabled={!slide}
          onClick={() => {
            if (!slide) return;
            const i = session.slides.findIndex((s) => s.id === slide.id);
            const next = session.slides[i + 1] ?? session.slides[i - 1] ?? null;
            void session.deleteSlide(slide.id);
            setSelected(next?.id ?? null);
          }}
        >
          <Trash2 size={16} /> Delete slide
        </button>
      </div>

      {inbox.offers.map(({ asset }) => (
        <div className="sl-banner" key={asset.hash}>
          <ImagePlus size={16} />
          <span>
            <b>{asset.name}</b> ({formatSize(asset.size)}) was shared from another app.
          </span>
          <button
            className="primary"
            disabled={!slide || slide.images.length >= MAX_IMAGES}
            onClick={() => {
              if (!slide) return;
              void session.insertImage(slide.id, asset);
              inbox.dismiss(asset.hash);
            }}
          >
            Insert on this slide
          </button>
          <button className="plain" title="Dismiss" onClick={() => inbox.dismiss(asset.hash)}>
            <X size={16} />
          </button>
        </div>
      ))}
      {inbox.problem && (
        <div className="sl-banner warn">
          {inbox.problem}
          <button className="plain" onClick={inbox.clearProblem}>
            <X size={16} />
          </button>
        </div>
      )}
      {session.waiting > 0 && (
        <div className="sl-banner">
          Waiting for {session.waiting} {session.waiting === 1 ? 'slide' : 'slides'} from another device.
        </div>
      )}
      {slide && session.large.has(slide.id) && (
        <div className="sl-banner warn">This slide is close to the sync size limit. Move some text to a new slide.</div>
      )}

      <div className="sl-work">
        <Rail session={session} tracker={tracker} current={slide?.id ?? null} select={setSelected} />
        <div>
          {slide ? (
            <>
              <Stage key={slide.id} session={session} slide={slide} tracker={tracker} name={name} />
              <Notes key={'n' + slide.id} session={session} slide={slide} />
            </>
          ) : (
            <div className="sl-empty">
              <p>This deck has no slides.</p>
              <button className="primary" onClick={() => void addSlide()}>
                <Plus size={16} /> Add a slide
              </button>
            </div>
          )}
        </div>
      </div>

      {show && (
        <Show
          w={w}
          session={session}
          tracker={tracker}
          start={slide?.id ?? null}
          mode={show}
          setMode={setShow}
          name={name}
        />
      )}
    </>
  );
}

function DeckTitle({ session }: { session: DeckSession }) {
  const write = useCallback((b: string, a: string) => session.renameDeck(b, a), [session]);
  const [value, change] = useSharedText(session.meta?.title ?? '', write);
  return (
    <input
      className="sl-deck-title"
      aria-label="Deck title"
      placeholder="Untitled deck"
      value={value}
      maxLength={120}
      onChange={(e) => change(e.target.value)}
      onBlur={() => void session.flush()}
    />
  );
}

function Rail({
  session,
  tracker,
  current,
  select,
}: {
  session: DeckSession;
  tracker: AssetTracker;
  current: string | null;
  select: (id: string) => void;
}) {
  const [drag, setDrag] = useState<string | null>(null);
  const [over, setOver] = useState<number | null>(null);
  const slides = session.slides;
  const deleted = session.deleted();
  return (
    <nav className="sl-rail" aria-label="Slides">
      {slides.map((s, i) => (
        <div
          key={s.id}
          className={'sl-thumb' + (s.id === current ? ' on' : '') + (over === i && drag && drag !== s.id ? ' drop' : '')}
          draggable
          onDragStart={(e) => {
            setDrag(s.id);
            e.dataTransfer.effectAllowed = 'move';
          }}
          onDragOver={(e) => {
            if (!drag) return;
            e.preventDefault();
            setOver(i);
          }}
          onDragEnd={() => {
            setDrag(null);
            setOver(null);
          }}
          onDrop={(e) => {
            e.preventDefault();
            if (drag && drag !== s.id) {
              const from = slides.findIndex((x) => x.id === drag);
              void session.moveSlide(drag, from < i ? i - 1 : i);
            }
            setDrag(null);
            setOver(null);
          }}
          onClick={() => select(s.id)}
        >
          <span className="num">{i + 1}</span>
          <SlideView slide={s} tracker={tracker} />
          <span className="moves">
            <button
              className="plain"
              title="Move up"
              disabled={i === 0}
              onClick={(e) => {
                e.stopPropagation();
                void session.moveSlide(s.id, i - 1);
              }}
            >
              <ChevronUp size={14} />
            </button>
            <button
              className="plain"
              title="Move down"
              disabled={i === slides.length - 1}
              onClick={(e) => {
                e.stopPropagation();
                void session.moveSlide(s.id, i + 1);
              }}
            >
              <ChevronDown size={14} />
            </button>
          </span>
        </div>
      ))}
      {deleted.length > 0 && (
        <details className="sl-deleted">
          <summary>Deleted ({deleted.length})</summary>
          {deleted.slice(0, 10).map((s) => (
            <div className="sl-row" key={s.id}>
              <span>{slideTitle(s)}</span>
              <button className="plain" title="Restore" onClick={() => void session.restoreSlide(s.id)}>
                <RotateCcw size={14} />
              </button>
            </div>
          ))}
        </details>
      )}
    </nav>
  );
}

// ---- Slide rendering ------------------------------------------------------------

/**
 * A read-only slide at any size: thumbnails, the audience view and remote
 * previews. It takes no notes, so an audience view can never show them.
 */
const SlideView = memo(function SlideView({
  slide,
  tracker,
  name,
}: {
  slide: Slide;
  tracker: AssetTracker;
  name?: (a: string) => string;
}) {
  return (
    <div className="sl-slide" style={colors(slide.bg)} aria-label={slideTitle(slide)}>
      {slide.images.map((img) => (
        <div key={img.id} className="sl-el" style={pct(img.rect)}>
          <ImageView img={img} tracker={tracker} name={name} />
        </div>
      ))}
      <div className="sl-el" style={pct(TITLE_RECT)}>
        <p className="sl-title-text" style={{ height: '100%' }}>
          {slide.title}
        </p>
      </div>
      {slide.boxes.map((b) => (
        <div key={b.id} className="sl-el" style={pct(b.rect)}>
          <p className="sl-body-text" style={{ height: '100%' }}>
            {b.text}
          </p>
        </div>
      ))}
    </div>
  );
});

/** An image when its verified bytes are here, otherwise why not and what to do. */
function ImageView({
  img,
  tracker,
  name,
  actions = !!name,
}: {
  img: SlideImage;
  tracker: AssetTracker;
  name?: (a: string) => string;
  actions?: boolean;
}) {
  // Subscribe here: thumbnails are memoised and would not see tracker changes.
  useSyncExternalStore(tracker.subscribe, tracker.getVersion);
  const st = tracker.status(img.ref.hash);
  const src = useImageSource(tracker, img.ref.hash, st.status === 'local', blobUrl, revoke);
  if (st.status === 'local' && src) return <img src={src} alt={img.ref.name} draggable={false} />;
  return (
    <div className="sl-missing" title={img.ref.name}>
      <span>{st.status === 'local' ? 'Loading…' : describe(st, name)}</span>
      {actions && (st.status === 'peer' || st.status === 'missing') && (
        <button
          onPointerDown={(e) => e.stopPropagation()}
          onClick={() => (st.status === 'peer' ? void tracker.request(img.ref.hash) : tracker.retry(img.ref.hash))}
        >
          {st.status === 'peer' ? <Download size={12} /> : <RotateCcw size={12} />}
          {st.status === 'peer' ? 'Download' : 'Retry'}
        </button>
      )}
      <small>
        {img.ref.name} · {formatSize(img.ref.size)}
      </small>
    </div>
  );
}

/** Pointer drag in slide units; calls `done` with the final rectangle. */
function useDrag(stage: React.RefObject<HTMLDivElement | null>, rect: Rect, done: (r: Rect) => void) {
  const [live, setLive] = useState<Rect | null>(null);
  const start = (kind: 'move' | 'size') => (e: ReactPointerEvent) => {
    const el = stage.current;
    if (!el || e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const target = e.currentTarget as HTMLElement;
    target.setPointerCapture(e.pointerId);
    const scale = SLIDE_W / el.getBoundingClientRect().width;
    const x0 = e.clientX,
      y0 = e.clientY;
    let last = rect;
    const move = (ev: PointerEvent) => {
      const dx = (ev.clientX - x0) * scale,
        dy = (ev.clientY - y0) * scale;
      last = clampRect(
        kind === 'move' ? { ...rect, x: rect.x + dx, y: rect.y + dy } : { ...rect, w: rect.w + dx, h: rect.h + dy },
      );
      setLive(last);
    };
    const up = () => {
      target.removeEventListener('pointermove', move);
      target.removeEventListener('pointerup', up);
      target.removeEventListener('pointercancel', up);
      setLive(null);
      if (last !== rect) done(last);
    };
    target.addEventListener('pointermove', move);
    target.addEventListener('pointerup', up);
    target.addEventListener('pointercancel', up);
  };
  return { rect: live ?? rect, move: start('move'), size: start('size') };
}

function Stage({
  session,
  slide,
  tracker,
  name,
}: {
  session: DeckSession;
  slide: Slide;
  tracker: AssetTracker;
  name: (a: string) => string;
}) {
  const stage = useRef<HTMLDivElement>(null);
  const writeTitle = useCallback((b: string, a: string) => session.editText(slide.id, 'title', b, a), [session, slide.id]);
  const [title, setTitle] = useSharedText(slide.title, writeTitle);
  return (
    <div className="sl-stage">
      <div className="sl-slide" ref={stage} style={colors(slide.bg)}>
        {slide.images.map((img) => (
          <StageImage key={img.id} stage={stage} session={session} slide={slide} img={img} tracker={tracker} name={name} />
        ))}
        <div className="sl-el" style={pct(TITLE_RECT)}>
          <textarea
            className="sl-title-text"
            aria-label="Slide title"
            placeholder="Title"
            value={title}
            maxLength={200}
            onChange={(e) => setTitle(e.target.value)}
            onBlur={() => void session.flush()}
          />
        </div>
        {slide.boxes.map((b) => (
          <StageBox key={b.id} stage={stage} session={session} slide={slide} box={b} />
        ))}
      </div>
    </div>
  );
}

function StageBox({
  stage,
  session,
  slide,
  box,
}: {
  stage: React.RefObject<HTMLDivElement | null>;
  session: DeckSession;
  slide: Slide;
  box: Box;
}) {
  const write = useCallback(
    (b: string, a: string) => session.editText(slide.id, { box: box.id }, b, a),
    [session, slide.id, box.id],
  );
  const [text, setText] = useSharedText(box.text, write);
  const drag = useDrag(stage, box.rect, (r) => void session.moveBox(slide.id, box.id, r));
  return (
    <div className="sl-el" style={pct(drag.rect)}>
      <span className="grip" onPointerDown={drag.move} title="Drag to move">
        <GripHorizontal size={14} />
      </span>
      <textarea
        className="sl-body-text"
        aria-label="Text box"
        placeholder="Text"
        value={text}
        maxLength={1000}
        onChange={(e) => setText(e.target.value)}
        onBlur={() => void session.flush()}
      />
      <span className="size" onPointerDown={drag.size} title="Drag to resize" />
      <button className="plain drop-x" title="Delete text box" onClick={() => void session.deleteBox(slide.id, box.id)}>
        <X size={12} />
      </button>
    </div>
  );
}

function StageImage({
  stage,
  session,
  slide,
  img,
  tracker,
  name,
}: {
  stage: React.RefObject<HTMLDivElement | null>;
  session: DeckSession;
  slide: Slide;
  img: SlideImage;
  tracker: AssetTracker;
  name: (a: string) => string;
}) {
  const drag = useDrag(stage, img.rect, (r) => void session.moveImage(slide.id, img.id, r));
  return (
    <div className="sl-el sl-img" style={pct(drag.rect)} onPointerDown={drag.move}>
      <ImageView img={img} tracker={tracker} name={name} />
      <span className="size" onPointerDown={drag.size} title="Drag to resize" />
      <button
        className="plain drop-x"
        title="Remove image"
        onPointerDown={(e) => e.stopPropagation()}
        onClick={() => void session.removeImage(slide.id, img.id)}
      >
        <X size={12} />
      </button>
    </div>
  );
}

function Notes({ session, slide }: { session: DeckSession; slide: Slide }) {
  const write = useCallback((b: string, a: string) => session.editText(slide.id, 'notes', b, a), [session, slide.id]);
  const [notes, setNotes] = useSharedText(slide.notes, write);
  return (
    <div className="sl-notes">
      <label htmlFor={'notes-' + slide.id}>Presenter notes · shown in the presenter view and on your remote, never to the audience</label>
      <textarea
        id={'notes-' + slide.id}
        value={notes}
        maxLength={4000}
        placeholder="What to say on this slide"
        onChange={(e) => setNotes(e.target.value)}
        onBlur={() => void session.flush()}
      />
    </div>
  );
}

// ---- Presenting ---------------------------------------------------------------------

function Show({
  w,
  session,
  tracker,
  start,
  mode,
  setMode,
  name,
}: {
  w: Workspace;
  session: DeckSession;
  tracker: AssetTracker;
  start: string | null;
  mode: 'audience' | 'presenter';
  setMode: (m: null | 'audience' | 'presenter') => void;
  name: (a: string) => string;
}) {
  const link = usePresenter(w, session, start);
  const root = useRef<HTMLDivElement>(null);
  const entered = useRef(false);
  const exit = useCallback(() => setMode(null), [setMode]);

  useEffect(() => {
    const el = root.current;
    if (el?.requestFullscreen && !document.fullscreenElement)
      el.requestFullscreen()
        .then(() => (entered.current = true))
        .catch(() => undefined);
    const change = () => {
      if (entered.current && !document.fullscreenElement) exit();
    };
    document.addEventListener('fullscreenchange', change);
    return () => {
      document.removeEventListener('fullscreenchange', change);
      if (document.fullscreenElement) void document.exitFullscreen().catch(() => undefined);
    };
  }, [exit]);

  useEffect(() => {
    if (!link) return;
    const key = (e: KeyboardEvent) => {
      if (['ArrowRight', 'ArrowDown', 'PageDown', ' ', 'Enter', 'n'].includes(e.key)) link.next();
      else if (['ArrowLeft', 'ArrowUp', 'PageUp', 'Backspace', 'p'].includes(e.key)) link.prev();
      else if (e.key === 'Home') link.go(link.presenter.order[0]);
      else if (e.key === 'End') link.go(link.presenter.order[link.presenter.order.length - 1]);
      else if (e.key === 'Escape') exit();
      else if (e.key === 'v') setMode(mode === 'audience' ? 'presenter' : 'audience');
      else return;
      e.preventDefault();
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [link, exit, mode, setMode]);

  const current = link ? session.slide(link.presenter.slide) : null;
  const remotes = link?.connectedRemotes() ?? [];
  const bar = link && (
    <div className="bar">
      <button title="Previous (←)" onClick={() => link.prev()}>
        <ChevronLeft size={14} />
      </button>
      <span>
        {link.presenter.index + 1} / {link.presenter.order.length}
      </span>
      <button title="Next (→)" onClick={() => link.next()}>
        <ChevronRight size={14} />
      </button>
      {remotes.length > 0 && (
        <span title="A remote is connected">
          <Smartphone size={13} /> remote
        </span>
      )}
      <button title="Switch view (V)" onClick={() => setMode(mode === 'audience' ? 'presenter' : 'audience')}>
        {mode === 'audience' ? <MonitorPlay size={14} /> : <PresentationIcon size={14} />}
        {mode === 'audience' ? 'Presenter view' : 'Audience view'}
      </button>
      <button title="Exit (Esc)" onClick={exit}>
        <X size={14} /> Exit
      </button>
    </div>
  );

  if (mode === 'presenter')
    return (
      <div className="sl-show presenter" ref={root}>
        {link && current ? <PresenterView link={link} session={session} tracker={tracker} name={name} /> : <p>Starting…</p>}
        {bar}
      </div>
    );
  return (
    <div
      className="sl-show"
      ref={root}
      onClick={(e) => {
        if ((e.target as HTMLElement).closest('.bar')) return;
        link?.next();
      }}
    >
      <div className="frame">{current ? <SlideView slide={current} tracker={tracker} /> : null}</div>
      {bar}
    </div>
  );
}

function PresenterView({
  link,
  session,
  tracker,
  name,
}: {
  link: PresenterLink;
  session: DeckSession;
  tracker: AssetTracker;
  name: (a: string) => string;
}) {
  const [started] = useState(() => Date.now());
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  const p = link.presenter;
  const current = session.slide(p.slide);
  const next = session.slide(p.order[p.index + 1]);
  const secs = Math.floor((now - started) / 1000);
  const remotes = link.connectedRemotes();
  return (
    <div className="sl-presenter">
      <div className="now">
        <h2>
          Slide {p.index + 1} of {p.order.length}
        </h2>
        {current && <SlideView slide={current} tracker={tracker} />}
      </div>
      <div>
        <h2>Next</h2>
        {next ? <SlideView slide={next} tracker={tracker} /> : <p>End of deck</p>}
        <p className="clock">
          {String(Math.floor(secs / 60)).padStart(2, '0')}:{String(secs % 60).padStart(2, '0')}
        </p>
        <p>
          <span className={'sl-dot' + (remotes.length ? ' live' : '')} />{' '}
          {remotes.length ? `Remote: ${remotes.map(name).join(', ')}` : 'No remote connected'}
        </p>
      </div>
      <div>
        <h2>Notes</h2>
        <div className="notes">{current?.notes || 'No notes for this slide.'}</div>
      </div>
    </div>
  );
}

// ---- Remote -------------------------------------------------------------------------

function RemotePanel({ w, space }: { w: Workspace; space: string }) {
  const link = useRemote(w);
  const state = useWorkspace(w);
  const st = link.remote.state;
  const status = link.status();
  const { session } = useDeck(w, space, st && !st.ended ? st.deck : null);
  const { tracker } = useAssets(w, space, session);
  const shown = link.shown();
  const slide = session?.slide(shown) ?? null;
  const order = session?.slides.map((s) => s.id) ?? [];
  const live = status === 'live';
  const index = slide ? order.indexOf(slide.id) : (st?.index ?? null);
  return (
    <div className="sl-remote">
      <p>
        <span className={'sl-dot' + (live ? ' live' : '')} /> {remoteLabel(status, index, st?.count ?? null)}
        {link.remote.presenter && live ? ` · presenting on ${deviceName(link.remote.presenter, state.address)}` : ''}
      </p>
      {status === 'searching' && (
        <p className="sl-muted">Start a presentation on your Mac or another linked device. This remote joins it by itself.</p>
      )}
      {slide && <SlideView slide={slide} tracker={tracker} />}
      <div className="big">
        <button disabled={!live} onClick={() => void link.tap('prev', order)}>
          <ChevronLeft size={22} /> Previous
        </button>
        <button className="primary" disabled={!live} onClick={() => void link.tap('next', order)}>
          Next <ChevronRight size={22} />
        </button>
      </div>
      {link.problem && <div className="sl-banner warn">{link.problem}</div>}
      {slide && (
        <>
          <b>{slideTitle(slide)}</b>
          <div className="notes">{slide.notes || 'No notes for this slide.'}</div>
        </>
      )}
    </div>
  );
}
