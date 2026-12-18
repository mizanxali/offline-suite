import { AppTitle } from '@suite/ui/web';
import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent, type DragEvent } from 'react';
import {
  Camera,
  Check,
  ChevronLeft,
  ChevronRight,
  CircleAlert,
  CloudOff,
  Download,
  FolderPlus,
  HardDrive,
  Heart,
  ImagePlus,
  Images,
  LoaderCircle,
  Pencil,
  Pin,
  RotateCcw,
  Share2,
  Smartphone,
  Trash2,
  X,
} from 'lucide-react';
import type { AppProps, Workspace } from '@suite/workspace';
import { useWorkspace } from '@suite/ui';
import { describe, type Availability } from '../shared/availability';
import type { PhotoLibrary, LibraryState } from '../shared/library';
import {
  addToAlbum,
  createAlbum,
  removeFromAlbum,
  renameAlbum,
  setAlbumTrashed,
  setFavorite,
  setTrashed,
} from '../shared/photos';
import {
  ORIGINAL_MAX,
  filterPhotos,
  formatBytes,
  isImageMime,
  mimeFromName,
  type Album,
  type Photo,
  type View,
} from '../shared/schema';
import { deviceName, syncLabel, useImageSource, useLibrary } from '../shared/usePhotos';
import { blobUrl, makeThumbnail, revoke } from './thumbnail';
import './photos.css';

export default function Photos({ workspace, onClose }: AppProps) {
  const state = useWorkspace(workspace);
  if (!state.space)
    return (
      <div className="photos">
        <AppTitle id="photos" />
        <div className="photos-empty">
          <p>Photos live in your personal workspace so your linked devices can share them.</p>
          <p>
            To use the workspace of another device, open Devices and join it first. Two separately
            created workspaces cannot be merged later.
          </p>
          <div className="photos-row">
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
  return <Gallery key={state.space} w={workspace} space={state.space} />;
}

const options = { makeThumbnail };

function Gallery({ w, space }: { w: Workspace; space: string }) {
  const { library, state } = useLibrary(w, space, options);
  const ws = useWorkspace(w);
  const [view, setView] = useState<View>({ kind: 'all' });
  const [open, setOpen] = useState<string | null>(null);
  const [importing, setImporting] = useState(0);
  const [dragging, setDragging] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const albums = useMemo(() => state.albums.filter((a) => !a.trashed), [state.albums]);
  const shown = useMemo(() => filterPhotos(state.photos, state.albums, view), [state.photos, state.albums, view]);
  const album = view.kind === 'album' ? albums.find((a) => a.id === view.id) ?? null : null;

  useEffect(() => {
    if (view.kind === 'album' && state.ready && !album) setView({ kind: 'all' });
  }, [view, album, state.ready]);
  const openPhoto = open ? state.photos.find((p) => p.id === open) ?? null : null;
  useEffect(() => {
    if (open && state.ready && !openPhoto) setOpen(null);
  }, [open, openPhoto, state.ready]);
  useEffect(() => {
    if (!notice) return;
    const t = setTimeout(() => setNotice(null), 4000);
    return () => clearTimeout(t);
  }, [notice]);

  const add = useCallback(
    async (files: File[], source: 'camera' | 'import') => {
      const added: string[] = [];
      for (const file of files) {
        const mime = file.type || mimeFromName(file.name);
        if (!isImageMime(mime)) {
          w.report(`${file.name} is not a photo.`);
          continue;
        }
        if (file.size > ORIGINAL_MAX) {
          w.report(`${file.name} is larger than 8 MB.`);
          continue;
        }
        setImporting((n) => n + 1);
        try {
          const bytes = new Uint8Array(await file.arrayBuffer());
          const doc = await library.add({ bytes, name: file.name, mime, taken: file.lastModified || Date.now(), source });
          added.push(doc.slice('photos.photo.'.length));
        } catch {
          w.report(`Could not add ${file.name}.`);
        } finally {
          setImporting((n) => n - 1);
        }
      }
      if (album && added.length)
        await addToAlbum(w.data, space, album.doc, added).catch(() => w.report('Could not add to the album.'));
      if (added.length) setNotice(added.length === 1 ? 'Photo added' : `${added.length} photos added`);
    },
    [library, w, space, album],
  );
  const pick = (source: 'camera' | 'import') => (e: ChangeEvent<HTMLInputElement>) => {
    const files = [...(e.target.files ?? [])];
    e.target.value = '';
    void add(files, source);
  };
  const drop = (e: DragEvent) => {
    e.preventDefault();
    setDragging(false);
    void add([...e.dataTransfer.files], 'import');
  };

  const newAlbum = async (photoIds: string[] = []) => {
    const name = window.prompt('Album name', 'New album');
    if (name === null) return null;
    try {
      const doc = await createAlbum(w.data, space, name, photoIds);
      return doc.slice('photos.album.'.length);
    } catch {
      w.report('Could not create the album.');
      return null;
    }
  };

  const tab = (v: View, label: string, key = label, count?: number) => {
    const active = view.kind === v.kind && (v.kind !== 'album' || (view.kind === 'album' && view.id === v.id));
    return (
      <button key={key} className={active ? 'active' : ''} aria-pressed={active} onClick={() => setView(v)}>
        {label}
        {count !== undefined && <span className="photos-count">{count}</span>}
      </button>
    );
  };
  const live = state.photos.filter((p) => !p.trashed);

  return (
    <div
      className={'photos' + (dragging ? ' dragging' : '')}
      onDragOver={(e) => {
        if ([...e.dataTransfer.types].includes('Files')) {
          e.preventDefault();
          setDragging(true);
        }
      }}
      onDragLeave={(e) => {
        if (e.currentTarget === e.target) setDragging(false);
      }}
      onDrop={drop}
    >
      <div className="photos-head">
        <AppTitle id="photos" />
        <small>{syncLabel(ws)}</small>
        <span className="photos-grow" />
        {importing > 0 && (
          <span className="photos-muted">
            <LoaderCircle size={14} className="spin" /> Adding {importing}…
          </span>
        )}
        <label className="button">
          <Camera size={16} /> Take photo
          <input type="file" accept="image/*" capture="environment" onChange={pick('camera')} hidden />
        </label>
        <label className="button primary">
          <ImagePlus size={16} /> Import
          <input type="file" accept="image/*" multiple onChange={pick('import')} hidden />
        </label>
      </div>

      <nav className="photos-views" aria-label="Views">
        {tab({ kind: 'all' }, 'Photos', 'all', live.length)}
        {tab({ kind: 'favorites' }, 'Favorites')}
        {albums.map((a) => tab({ kind: 'album', id: a.id }, a.name, a.id, a.members.filter((m) => live.some((p) => p.id === m)).length))}
        <button
          className="plain"
          onClick={() => void newAlbum().then((id) => id && setView({ kind: 'album', id }))}
        >
          <FolderPlus size={16} /> New album
        </button>
        {tab({ kind: 'trash' }, 'Trash')}
      </nav>

      {album && (
        <div className="photos-row photos-album-head">
          <h2>{album.name}</h2>
          <button
            className="plain"
            title="Rename album"
            onClick={() => {
              const name = window.prompt('Rename album', album.name);
              if (name) void renameAlbum(w.data, space, album.doc, name).catch(() => w.report('Could not rename the album.'));
            }}
          >
            <Pencil size={15} /> Rename
          </button>
          <button
            className="plain"
            onClick={() => {
              if (window.confirm(`Delete the album "${album.name}"? Its photos stay in your library.`))
                void setAlbumTrashed(w.data, space, album.doc, true).catch(() => w.report('Could not delete the album.'));
            }}
          >
            <Trash2 size={15} /> Delete album
          </button>
          <span className="photos-muted">Drop or import photos here to add them to this album.</span>
        </div>
      )}

      {notice && <div className="photos-notice">{notice}</div>}

      {!state.ready ? (
        <p className="photos-muted">Loading photos…</p>
      ) : shown.length === 0 ? (
        <div className="photos-empty app-empty">
          <Images size={36} />
          <p>
            {view.kind === 'trash'
              ? 'Trash is empty.'
              : view.kind === 'favorites'
                ? 'Heart a photo to see it here.'
                : view.kind === 'album'
                  ? 'This album is empty. Open a photo and add it, or import photos while this album is open.'
                  : 'Take or import a photo, or drop image files here. Photos from your phone appear here when your devices connect.'}
          </p>
        </div>
      ) : (
        <div className="photos-grid">
          {shown.map((p) => (
            <Tile key={p.doc} library={library} state={state} photo={p} onOpen={() => setOpen(p.id)} />
          ))}
        </div>
      )}

      {openPhoto && (
        <Viewer
          key={openPhoto.id}
          w={w}
          space={space}
          library={library}
          state={state}
          photo={openPhoto}
          albums={albums}
          list={shown}
          onStep={setOpen}
          onClose={() => setOpen(null)}
          onNotice={setNotice}
          newAlbum={newAlbum}
        />
      )}
    </div>
  );
}

function StatusIcon({ a, size = 14 }: { a: Availability; size?: number }) {
  switch (a.status) {
    case 'local':
      return <HardDrive size={size} />;
    case 'peer':
      return <Smartphone size={size} />;
    case 'transferring':
      return <LoaderCircle size={size} className="spin" />;
    case 'unavailable':
      return <CloudOff size={size} />;
    default:
      return <CircleAlert size={size} />;
  }
}

const shortStatus = (a: Availability) =>
  a.status === 'local'
    ? 'On this device'
    : a.status === 'peer'
      ? 'On another device'
      : a.status === 'transferring'
        ? a.waiting
          ? 'Waiting'
          : 'Transferring'
        : a.status === 'unavailable'
          ? 'Unavailable'
          : 'No original';

function Tile({
  library,
  state,
  photo,
  onOpen,
}: {
  library: PhotoLibrary;
  state: LibraryState;
  photo: Photo;
  onOpen: () => void;
}) {
  const thumb = library.availability(photo, 'thumb');
  const original = library.availability(photo, 'original');
  const src = useImageSource(library, photo.thumb?.hash ?? null, thumb.status === 'local', blobUrl, revoke);
  const name = (a: string) => deviceName(a, state.peers.self);
  return (
    <div className="photos-tile">
      <button className="photos-thumb" onClick={onOpen} title={photo.name} aria-label={`Open ${photo.name}`}>
        {src ? (
          <img src={src} alt={photo.name} draggable={false} />
        ) : (
          <span className="photos-placeholder">
            <StatusIcon a={thumb.status === 'none' ? original : thumb} size={22} />
            <small>
              {thumb.status === 'none'
                ? 'No preview yet'
                : describe(thumb, name)}
            </small>
          </span>
        )}
        {photo.favorite && <Heart size={14} className="photos-fav" fill="currentColor" />}
        <span className={'photos-badge ' + original.status} title={'Original: ' + describe(original, name)}>
          <StatusIcon a={original} size={12} /> {shortStatus(original)}
        </span>
        {photo.kept.includes(state.peers.self) && <Pin size={12} className="photos-pin" />}
      </button>
      {thumb.status === 'unavailable' && (
        <button className="plain photos-retry" onClick={() => void library.retry(photo.id, 'thumb')}>
          <RotateCcw size={12} /> Retry
        </button>
      )}
    </div>
  );
}

function Viewer({
  w,
  space,
  library,
  state,
  photo,
  albums,
  list,
  onStep,
  onClose,
  onNotice,
  newAlbum,
}: {
  w: Workspace;
  space: string;
  library: PhotoLibrary;
  state: LibraryState;
  photo: Photo;
  albums: Album[];
  list: Photo[];
  onStep: (id: string) => void;
  onClose: () => void;
  onNotice: (text: string) => void;
  newAlbum: (photoIds: string[]) => Promise<string | null>;
}) {
  const original = library.availability(photo, 'original');
  const thumb = library.availability(photo, 'thumb');
  const big = useImageSource(library, photo.original?.hash ?? null, original.status === 'local', blobUrl, revoke);
  const small = useImageSource(library, photo.thumb?.hash ?? null, thumb.status === 'local', blobUrl, revoke);
  const self = state.peers.self;
  const name = (a: string) => deviceName(a, self);
  const kept = photo.kept.includes(self);
  const index = list.findIndex((p) => p.id === photo.id);
  const prev = index > 0 ? list[index - 1] : null;
  const next = index >= 0 && index < list.length - 1 ? list[index + 1] : null;
  const asked = useRef(false);

  // Opening a photo asks for its original once, from a nearby holder only.
  useEffect(() => {
    if (!asked.current && original.status === 'peer') {
      asked.current = true;
      void library.requestOriginal(photo.id);
    }
  }, [original.status, library, photo.id]);
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLInputElement) return;
      if (e.key === 'Escape') onClose();
      if (e.key === 'ArrowLeft' && prev) onStep(prev.id);
      if (e.key === 'ArrowRight' && next) onStep(next.id);
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [onClose, onStep, prev, next]);

  const run = (fn: () => Promise<unknown>, failure: string) => void fn().catch(() => w.report(failure));
  const holders = photo.original ? (photo.holders[photo.original.hash] ?? []) : [];
  const dims = photo.width && photo.height ? `${photo.width} × ${photo.height}` : null;

  return (
    <div className="photos-viewer" role="dialog" aria-modal="true" aria-label={photo.name}>
      <div className="photos-stage">
        <button className="plain photos-close" onClick={onClose} aria-label="Close">
          <X size={20} />
        </button>
        {prev && (
          <button className="plain photos-nav left" onClick={() => onStep(prev.id)} aria-label="Previous photo">
            <ChevronLeft size={28} />
          </button>
        )}
        {big || small ? (
          <img src={big ?? small!} alt={photo.name} className={big ? '' : 'preview'} />
        ) : (
          <div className="photos-placeholder large">
            <StatusIcon a={original} size={40} />
            <p>{describe(original, name)}</p>
          </div>
        )}
        {!big && small && <span className="photos-stage-note">Preview · {describe(original, name)}</span>}
        {next && (
          <button className="plain photos-nav right" onClick={() => onStep(next.id)} aria-label="Next photo">
            <ChevronRight size={28} />
          </button>
        )}
      </div>

      <div className="photos-info">
        <h2 title={photo.name}>{photo.name || 'Photo'}</h2>
        <p className="photos-muted">
          {new Date(photo.taken).toLocaleString()}
          {photo.source === 'camera' ? ' · Camera' : ' · Imported'}
        </p>
        <p className="photos-muted">
          {[dims, photo.original && formatBytes(photo.original.size), photo.original?.mime].filter(Boolean).join(' · ')}
        </p>

        <section>
          <h3>Original</h3>
          <p className={'photos-state ' + original.status}>
            <StatusIcon a={original} /> {describe(original, name)}
          </p>
          <div className="photos-row">
            {(original.status === 'peer' || original.status === 'unavailable') && (
              <button
                onClick={() =>
                  run(
                    () => (original.status === 'unavailable' ? library.retry(photo.id, 'original') : library.requestOriginal(photo.id)),
                    'Could not request the original.',
                  )
                }
                disabled={original.status === 'unavailable' && original.reason === 'no_holder'}
              >
                {original.status === 'unavailable' ? <RotateCcw size={15} /> : <Download size={15} />}
                {original.status === 'unavailable' ? 'Retry' : 'Download original'}
              </button>
            )}
            {big && photo.original && (
              <a className="button" href={big} download={photo.name || 'photo'}>
                <Download size={15} /> Save a copy
              </a>
            )}
          </div>
          <label className="photos-check">
            <input
              type="checkbox"
              checked={kept}
              onChange={(e) => run(() => library.keep(photo.id, e.target.checked), 'Could not update Keep on this device.')}
            />
            Keep on this device
          </label>
          {!kept && library.keepNote(photo.id) && <p className="photos-muted small">{library.keepNote(photo.id)}</p>}
          <p className="photos-muted small">
            {holders.length
              ? 'Held by ' + holders.map((h) => (h === self ? 'this device' : name(h))).join(', ')
              : 'No device has recorded the original yet.'}
          </p>
        </section>

        <section>
          <h3>Albums</h3>
          {albums.length === 0 && <p className="photos-muted small">No albums yet.</p>}
          {albums.map((a) => {
            const member = a.members.includes(photo.id);
            return (
              <label key={a.id} className="photos-check">
                <input
                  type="checkbox"
                  checked={member}
                  onChange={() =>
                    run(
                      () => (member ? removeFromAlbum : addToAlbum)(w.data, space, a.doc, [photo.id]),
                      'Could not update the album.',
                    )
                  }
                />
                {a.name}
              </label>
            );
          })}
          <button className="plain" onClick={() => void newAlbum([photo.id]).then((id) => id && onNotice('Album created'))}>
            <FolderPlus size={15} /> New album with this photo
          </button>
        </section>

        <section className="photos-row">
          <button onClick={() => run(() => setFavorite(w.data, space, photo.doc, !photo.favorite), 'Could not update the photo.')}>
            <Heart size={15} fill={photo.favorite ? 'currentColor' : 'none'} /> {photo.favorite ? 'Unfavorite' : 'Favorite'}
          </button>
          <button
            disabled={!photo.original}
            title="Hand this photo to Docs, Slides, Mail or Sites"
            onClick={() => {
              const asset = library.select(photo.id);
              if (asset) onNotice(`Selected "${asset.name}" for other apps`);
            }}
          >
            <Share2 size={15} /> Use in another app
          </button>
        </section>

        <section className="photos-row">
          {photo.trashed ? (
            <>
              <button onClick={() => run(() => setTrashed(w.data, space, photo.doc, false), 'Could not restore the photo.')}>
                <RotateCcw size={15} /> Restore
              </button>
              <button
                className="danger"
                onClick={() => {
                  if (window.confirm('Delete this photo from every device? This cannot be undone.'))
                    run(() => library.deleteForever(photo.id), 'Could not delete the photo.');
                }}
              >
                <Trash2 size={15} /> Delete forever
              </button>
            </>
          ) : (
            <button onClick={() => run(() => setTrashed(w.data, space, photo.doc, true).then(onClose), 'Could not move to Trash.')}>
              <Trash2 size={15} /> Move to Trash
            </button>
          )}
        </section>
        {original.status === 'local' && (
          <p className="photos-muted small">
            <Check size={12} /> Opens offline on this device.
          </p>
        )}
      </div>
    </div>
  );
}
