import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type ReactNode,
} from 'react';
import {
  ArrowLeft,
  ChevronRight,
  CloudDownload,
  CloudOff,
  Download,
  Eye,
  File as FileIcon,
  FileImage,
  FileText,
  Folder,
  FolderInput,
  FolderPlus,
  HardDrive,
  History,
  LoaderCircle,
  Pencil,
  Pin,
  RefreshCw,
  RotateCcw,
  Send,
  ShieldCheck,
  Trash2,
  TriangleAlert,
  Upload,
  X,
} from 'lucide-react';
import type { AppProps, Workspace } from '@suite/workspace';
import { useWorkspace } from '@suite/ui';
import { decodeText, formatSize, sniff, type Sniffed } from '../shared/bytes';
import {
  DriveError,
  addRevision,
  assetSelected,
  checkSize,
  createFolder,
  deleteForever,
  importFile,
  move,
  rename,
  resolveConflict,
  restoreRevision,
  saveAsCopy,
  setKeep,
  setTrashed,
} from '../shared/drive';
import { ROOT, entryDoc, entryId, holdersOf, type Entry, type Revision } from '../shared/schema';
import type { Availability } from '../shared/transfers';
import { moveTargets } from '../shared/tree';
import {
  availabilityLabel,
  deviceLabel,
  syncLabel,
  useDrive,
  when,
  type Drive,
} from '../shared/useDrive';
import './drive.css';

const ENTRY_TYPE = 'application/x-offline-drive-entry';

export default function DriveApp({ workspace, onClose }: AppProps) {
  const state = useWorkspace(workspace);
  if (!state.space)
    return (
      <div className="drive">
        <h1>Drive</h1>
        <div className="drive-empty">
          <p>Files live in your personal workspace so your linked devices can open them.</p>
          <p>
            To use the workspace of another device, open Devices and join it first. Two separately
            created workspaces cannot be merged later.
          </p>
          <div className="drive-row">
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
  return <Board key={state.space} w={workspace} space={state.space} />;
}

type Notice = { tone: 'info' | 'warn'; text: string } | null;

function Board({ w, space }: { w: Workspace; space: string }) {
  const drive = useDrive(w, space);
  const { tree } = drive;
  const [folder, setFolder] = useState(ROOT);
  const [trashView, setTrashView] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [moving, setMoving] = useState<string | null>(null);
  const [notice, setNotice] = useState<Notice>(null);
  const [dropping, setDropping] = useState(false);
  const [busy, setBusy] = useState(0);
  const upload = useRef<HTMLInputElement>(null);

  // A folder that was deleted or trashed elsewhere: go to the nearest live parent.
  useEffect(() => {
    if (!drive.ready || folder === ROOT) return;
    if (!tree.entries.has(folder) || tree.inTrash(folder)) {
      const up = tree
        .path(folder)
        .reverse()
        .find((f) => !tree.inTrash(f.id));
      setFolder(up?.id ?? ROOT);
    }
  }, [drive.ready, folder, tree]);
  const chosen = drive.byId(selected);
  useEffect(() => {
    if (selected && drive.ready && !chosen) setSelected(null);
  }, [selected, chosen, drive.ready]);

  const shown = trashView ? tree.trash() : tree.children(folder);
  const path = tree.path(folder);

  const importFiles = useCallback(
    async (files: File[], into: string) => {
      const problems: string[] = [];
      let added = 0;
      setBusy((n) => n + 1);
      try {
        for (const f of files) {
          try {
            // Check before reading, so a 2 GB video is refused at once.
            checkSize(f.name, f.size);
            const bytes = new Uint8Array(await f.arrayBuffer());
            await importFile(w, space, { bytes, name: f.name, mime: f.type }, into);
            added++;
          } catch (e) {
            problems.push(e instanceof DriveError ? e.message : `Could not add “${f.name}”.`);
          }
        }
      } finally {
        setBusy((n) => n - 1);
      }
      if (problems.length)
        setNotice({
          tone: 'warn',
          text:
            (added ? `Added ${added} file${added === 1 ? '' : 's'}. ` : '') + problems.join(' '),
        });
      else if (added)
        setNotice({ tone: 'info', text: `Added ${added} file${added === 1 ? '' : 's'}.` });
    },
    [w, space],
  );

  const moveInto = useCallback(
    (id: string, target: string) =>
      drive.act(async () => {
        await move(w.data, space, tree, id, target);
        const e = tree.entries.get(id);
        if (e) await drive.refresh(e.doc);
      }),
    [drive, w, space, tree],
  );

  // Drag in files from Finder, or drag rows onto folders and the breadcrumb.
  const dropProps = (target: string | null) => ({
    onDragOver(e: DragEvent) {
      const types = [...e.dataTransfer.types];
      if (!types.includes('Files') && !(target !== null && types.includes(ENTRY_TYPE))) return;
      e.preventDefault();
      e.stopPropagation();
      e.dataTransfer.dropEffect = types.includes('Files') ? 'copy' : 'move';
      if (target === null) setDropping(true);
    },
    onDrop(e: DragEvent) {
      e.preventDefault();
      e.stopPropagation();
      setDropping(false);
      const id = e.dataTransfer.getData(ENTRY_TYPE);
      if (id && target !== null) {
        if (id !== target) void moveInto(id, target);
        return;
      }
      const files = [...e.dataTransfer.files];
      if (files.length && !trashView) void importFiles(files, target ?? folder);
    },
  });

  return (
    <div
      className={'drive' + (dropping ? ' dropping' : '')}
      {...dropProps(null)}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDropping(false);
      }}
    >
      <div className="drive-head">
        <h1>Drive</h1>
        <small role="status">{syncLabel(drive.net)}</small>
        <div className="drive-actions">
          {!trashView && (
            <>
              <button
                onClick={() =>
                  void drive.act(async () => {
                    const doc = await createFolder(w, space, 'Untitled folder', folder);
                    await drive.refresh(doc);
                    setRenaming(entryId(doc));
                  })
                }
              >
                <FolderPlus size={17} /> New folder
              </button>
              <button
                className="primary"
                onClick={() => upload.current?.click()}
                disabled={busy > 0}
              >
                {busy > 0 ? <LoaderCircle size={17} className="spin" /> : <Upload size={17} />}{' '}
                Upload
              </button>
              <input
                ref={upload}
                type="file"
                multiple
                hidden
                onChange={(e) => {
                  const files = [...(e.target.files ?? [])];
                  e.target.value = '';
                  if (files.length) void importFiles(files, folder);
                }}
              />
            </>
          )}
          <button
            aria-pressed={trashView}
            className={trashView ? 'active' : ''}
            onClick={() => setTrashView((v) => !v)}
          >
            <Trash2 size={17} /> Trash
          </button>
        </div>
      </div>

      {notice && (
        <div className={'drive-notice ' + notice.tone} role="alert">
          {notice.tone === 'warn' && <TriangleAlert size={17} />}
          <span>{notice.text}</span>
          <button className="plain" aria-label="Dismiss" onClick={() => setNotice(null)}>
            <X size={16} />
          </button>
        </div>
      )}
      {drive.gone && (
        <div className="drive-notice info" role="status">
          <span>An item was deleted on another device.</span>
          <button className="plain" aria-label="Dismiss" onClick={drive.clearGone}>
            <X size={16} />
          </button>
        </div>
      )}
      {[...drive.revived].map((doc) => (
        <div key={doc} className="drive-notice info" role="status">
          <span>
            Restored “{drive.get(doc)?.name ?? 'an item'}”: it was edited on another device while it
            was being deleted.
          </span>
          <button className="plain" aria-label="Dismiss" onClick={() => drive.dismissRevived(doc)}>
            <X size={16} />
          </button>
        </div>
      ))}

      {trashView ? (
        <nav className="drive-crumbs">
          <button className="plain" onClick={() => setTrashView(false)}>
            <ArrowLeft size={16} /> My Drive
          </button>
          <ChevronRight size={15} />
          <span>Trash</span>
        </nav>
      ) : (
        <nav className="drive-crumbs" aria-label="Folder path">
          <button className="plain" onClick={() => setFolder(ROOT)} {...dropProps(ROOT)}>
            My Drive
          </button>
          {path.map((f) => (
            <span key={f.id} className="drive-crumb">
              <ChevronRight size={15} />
              <button className="plain" onClick={() => setFolder(f.id)} {...dropProps(f.id)}>
                {f.name}
              </button>
            </span>
          ))}
        </nav>
      )}

      <div className={'drive-main' + (chosen && chosen.kind === 'file' ? ' with-details' : '')}>
        <div className="drive-list" role="table" aria-label={trashView ? 'Trash' : 'Files'}>
          <div className="drive-tr drive-th" role="row">
            <span role="columnheader">Name</span>
            <span role="columnheader">Availability</span>
            <span role="columnheader">Size</span>
            <span role="columnheader">Modified</span>
            <span role="columnheader" className="sr">
              Actions
            </span>
          </div>
          {!drive.ready && <p className="drive-muted">Loading…</p>}
          {drive.ready && !shown.length && (
            <div className="drive-drop-hint">
              {trashView ? (
                <p>Trash is empty.</p>
              ) : (
                <>
                  <Upload size={28} />
                  <p>Drop files here or choose Upload. Files up to 8 MB.</p>
                </>
              )}
            </div>
          )}
          {shown.map((e) => (
            <Row
              key={e.id}
              e={e}
              drive={drive}
              trashView={trashView}
              selected={selected === e.id}
              renaming={renaming === e.id}
              dropProps={e.kind === 'folder' && !trashView ? dropProps(e.id) : {}}
              onOpen={() => {
                if (trashView) return;
                if (e.kind === 'folder') {
                  setFolder(e.id);
                  setSelected(null);
                } else setSelected(e.id);
              }}
              onRename={() => setRenaming(e.id)}
              onRenamed={(name) => {
                setRenaming(null);
                if (name !== null && name.trim() && name !== e.name)
                  void drive.act(() => rename(w.data, space, e.doc, name), [e.doc]);
              }}
              onMove={() => setMoving(e.id)}
              onTrash={() => void drive.act(() => setTrashed(w.data, space, e.doc, true), [e.doc])}
              onRestore={() =>
                void drive.act(() => setTrashed(w.data, space, e.doc, false), [e.doc])
              }
              onDelete={() => {
                const ids = [...tree.descendants(e.id)];
                const count = ids.length - 1;
                if (
                  !confirm(
                    `Delete “${e.name}”${count ? ` and ${count} item${count === 1 ? '' : 's'} inside it` : ''} from every device? This cannot be undone.`,
                  )
                )
                  return;
                const docs = ids.map(entryDoc);
                void drive.act(async () => {
                  await deleteForever(w.data, space, docs);
                  drive.forget(docs);
                });
              }}
            />
          ))}
        </div>
        {chosen && chosen.kind === 'file' && !trashView && (
          <Details
            key={chosen.id}
            e={chosen}
            drive={drive}
            w={w}
            space={space}
            onClose={() => setSelected(null)}
          />
        )}
      </div>

      {moving && drive.byId(moving) && (
        <MoveDialog
          drive={drive}
          id={moving}
          onClose={() => setMoving(null)}
          onMove={(target) => {
            setMoving(null);
            void moveInto(moving, target);
          }}
        />
      )}
      {dropping && (
        <div className="drive-overlay" aria-hidden>
          <Upload size={34} />
          <p>Drop to add to {path.length ? path[path.length - 1].name : 'My Drive'}</p>
        </div>
      )}
      <p className="drive-foot drive-muted">
        <ShieldCheck size={14} /> Files are stored by SHA-256 and checked when they arrive and when
        they open.
      </p>
    </div>
  );
}

function Badge({ a, kept }: { a: Availability | null; kept: boolean }) {
  const label = availabilityLabel(a);
  const icon =
    a?.state === 'local' ? (
      <HardDrive size={15} />
    ) : a?.state === 'peer' ? (
      <CloudDownload size={15} />
    ) : a?.state === 'transferring' ? (
      <LoaderCircle size={15} className="spin" />
    ) : (
      <CloudOff size={15} />
    );
  return (
    <span
      className={'drive-badge ' + (a?.state ?? 'none')}
      title={a?.state === 'unavailable' ? a.reason : label}
    >
      {icon}
      <span>{label}</span>
      {kept && (
        <span className="drive-kept" title="Kept on this device">
          <Pin size={13} />
        </span>
      )}
    </span>
  );
}

function iconFor(e: Entry) {
  if (e.kind === 'folder') return <Folder size={19} className="drive-folder-icon" />;
  const mime = e.current?.mime ?? '';
  if (mime.startsWith('image/')) return <FileImage size={19} />;
  if (mime === 'application/pdf' || mime.startsWith('text/')) return <FileText size={19} />;
  return <FileIcon size={19} />;
}

function Row({
  e,
  drive,
  trashView,
  selected,
  renaming,
  dropProps,
  onOpen,
  onRename,
  onRenamed,
  onMove,
  onTrash,
  onRestore,
  onDelete,
}: {
  e: Entry;
  drive: Drive;
  trashView: boolean;
  selected: boolean;
  renaming: boolean;
  dropProps: object;
  onOpen: () => void;
  onRename: () => void;
  onRenamed: (name: string | null) => void;
  onMove: () => void;
  onTrash: () => void;
  onRestore: () => void;
  onDelete: () => void;
}) {
  const [draft, setDraft] = useState(e.name);
  // Enter or Escape ends the edit; the blur that follows must not apply it again.
  const ended = useRef(false);
  useEffect(() => {
    if (renaming) {
      setDraft(e.name);
      ended.current = false;
    }
  }, [renaming, e.name]);
  const finish = (name: string | null) => {
    if (ended.current) return;
    ended.current = true;
    onRenamed(name);
  };
  const a = e.kind === 'file' ? drive.status(e) : null;
  return (
    <div
      className={'drive-tr' + (selected ? ' selected' : '')}
      role="row"
      draggable={!trashView && !renaming}
      onDragStart={(ev) => {
        ev.dataTransfer.setData(ENTRY_TYPE, e.id);
        ev.dataTransfer.effectAllowed = 'move';
      }}
      {...dropProps}
    >
      <span role="cell" className="drive-name">
        {iconFor(e)}
        {renaming ? (
          <input
            autoFocus
            aria-label="New name"
            value={draft}
            maxLength={200}
            onChange={(ev) => setDraft(ev.target.value)}
            onFocus={(ev) => {
              const dot = e.kind === 'file' ? draft.lastIndexOf('.') : -1;
              ev.target.setSelectionRange(0, dot > 0 ? dot : draft.length);
            }}
            onKeyDown={(ev) => {
              if (ev.key === 'Enter') finish(draft);
              if (ev.key === 'Escape') finish(null);
            }}
            onBlur={() => finish(draft)}
          />
        ) : (
          <button
            className="plain drive-open"
            onClick={onOpen}
            onDoubleClick={onRename}
            title={e.name}
          >
            {e.name}
          </button>
        )}
        {e.conflicts.length > 0 && (
          <span className="drive-conflict" title="Two devices replaced this file while apart">
            <TriangleAlert size={14} /> {e.conflicts.length} versions
          </span>
        )}
        {drive.tree.repaired(e.id) && (
          <span
            className="drive-muted"
            title="Its folder is missing or was moved inside it on another device"
          >
            moved here
          </span>
        )}
      </span>
      <span role="cell">
        {e.kind === 'file' ? <Badge a={a} kept={e.keep.includes(drive.me)} /> : null}
      </span>
      <span role="cell" className="drive-muted">
        {e.current ? formatSize(e.current.size) : '—'}
      </span>
      <span role="cell" className="drive-muted">
        {when(e.edited)}
      </span>
      <span role="cell" className="drive-row-actions">
        {trashView ? (
          <>
            <button
              className="plain"
              title="Restore"
              aria-label={`Restore ${e.name}`}
              onClick={onRestore}
            >
              <RotateCcw size={16} />
            </button>
            <button
              className="plain"
              title="Delete forever"
              aria-label={`Delete ${e.name} forever`}
              onClick={onDelete}
            >
              <X size={16} />
            </button>
          </>
        ) : (
          <>
            <button
              className="plain"
              title="Rename"
              aria-label={`Rename ${e.name}`}
              onClick={onRename}
            >
              <Pencil size={16} />
            </button>
            <button className="plain" title="Move" aria-label={`Move ${e.name}`} onClick={onMove}>
              <FolderInput size={16} />
            </button>
            <button
              className="plain"
              title="Move to Trash"
              aria-label={`Move ${e.name} to Trash`}
              onClick={onTrash}
            >
              <Trash2 size={16} />
            </button>
          </>
        )}
      </span>
    </div>
  );
}

function MoveDialog({
  drive,
  id,
  onClose,
  onMove,
}: {
  drive: Drive;
  id: string;
  onClose: () => void;
  onMove: (target: string) => void;
}) {
  const e = drive.byId(id)!;
  const targets = useMemo(() => moveTargets(drive.tree, id), [drive.tree, id]);
  const current = drive.tree.parent.get(id) ?? ROOT;
  return (
    <div
      className="drive-modal"
      role="dialog"
      aria-modal="true"
      aria-label={`Move ${e.name}`}
      onClick={onClose}
    >
      <div className="drive-modal-body" onClick={(ev) => ev.stopPropagation()}>
        <h2>Move “{e.name}”</h2>
        <ul className="drive-targets">
          <li>
            <button disabled={current === ROOT} onClick={() => onMove(ROOT)}>
              <HardDrive size={16} /> My Drive
            </button>
          </li>
          {targets.map((t) => (
            <li key={t.folder.id}>
              <button disabled={current === t.folder.id} onClick={() => onMove(t.folder.id)}>
                <Folder size={16} /> {t.label}
              </button>
            </li>
          ))}
        </ul>
        <div className="drive-row">
          <button onClick={onClose}>Cancel</button>
        </div>
      </div>
    </div>
  );
}

function revLabel(rev: Revision, me: string) {
  return `${formatSize(rev.size)} · ${when(rev.at)} · from ${deviceLabel(rev.by, me)}`;
}

function Details({
  e,
  drive,
  w,
  space,
  onClose,
}: {
  e: Entry;
  drive: Drive;
  w: Workspace;
  space: string;
  onClose: () => void;
}) {
  const [rev, setRev] = useState<Revision | null>(e.current);
  const [preview, setPreview] = useState(false);
  const [history, setHistory] = useState(false);
  const replace = useRef<HTMLInputElement>(null);
  // Follow the current revision unless the person picked another one that still exists.
  const shownRev = (rev && e.revisions.find((r) => r.id === rev.id)) || e.current;
  useEffect(() => {
    if (rev && !e.revisions.some((r) => r.id === rev.id)) setRev(e.current);
  }, [e, rev]);
  const a = drive.status(e, shownRev);
  const kept = e.keep.includes(drive.me);

  const download = () =>
    shownRev && void drive.act(() => drive.transfers.download(shownRev, holdersOf(e, shownRev)));
  const saveCopy = () =>
    shownRev &&
    void drive.act(async () => {
      const bytes = await drive.open(e, shownRev);
      const kind = sniff(bytes);
      const url = URL.createObjectURL(new Blob([Uint8Array.from(bytes)], { type: kind.mime }));
      const link = document.createElement('a');
      link.href = url;
      link.download = e.name;
      link.rel = 'noopener';
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
    });

  return (
    <aside className="drive-details" aria-label={`Details for ${e.name}`}>
      <div className="drive-details-head">
        <h2 title={e.name}>{e.name}</h2>
        <button className="plain" aria-label="Close details" onClick={onClose}>
          <X size={18} />
        </button>
      </div>

      {e.conflicts.length > 0 && (
        <div className="drive-conflict-box" role="alert">
          <p>
            <TriangleAlert size={16} /> This file was replaced on two devices while they were apart.
            Both versions are kept. Choose one, or keep both as separate files.
          </p>
          {e.conflicts.map((r) => (
            <div key={r.id} className="drive-version">
              <span>{revLabel(r, drive.me)}</span>
              <div className="drive-row">
                <button
                  onClick={() => {
                    setRev(r);
                    setPreview(true);
                  }}
                >
                  <Eye size={15} /> Open
                </button>
                <button
                  onClick={() =>
                    void drive.act(() => resolveConflict(w.data, space, e, r), [e.doc])
                  }
                >
                  Use this version
                </button>
                <button
                  onClick={() =>
                    void drive.act(async () => {
                      const copy = await saveAsCopy(
                        w,
                        space,
                        e,
                        r,
                        `from ${deviceLabel(r.by, drive.me)}`,
                      );
                      await drive.refresh(copy);
                    }, [e.doc])
                  }
                >
                  Keep as copy
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      <div className="drive-avail">
        <Badge a={a} kept={kept} />
        {a?.state === 'unavailable' && <p className="drive-muted">{a.reason}</p>}
        {a?.state === 'peer' && a.note && <p className="drive-muted">{a.note}</p>}
        {a?.state === 'transferring' && (
          <p className="drive-muted">
            Asking {deviceLabel(a.holder, drive.me)}
            {a.direct ? ' over a direct link (over 1 MB)' : ''}.
          </p>
        )}
        <div className="drive-row">
          {(a?.state === 'peer' || a?.state === 'unavailable') && (
            <button onClick={download}>
              {a.state === 'peer' && !a.note ? <Download size={15} /> : <RefreshCw size={15} />}
              {a.state === 'peer' && !a.note ? 'Download' : 'Retry'}
            </button>
          )}
          <label className="drive-toggle">
            <input
              type="checkbox"
              checked={kept}
              onChange={(ev) =>
                void drive.act(
                  () => setKeep(w.data, space, e.doc, drive.me, ev.target.checked),
                  [e.doc],
                )
              }
            />
            Keep on this device
          </label>
        </div>
      </div>

      <div className="drive-row drive-wrap">
        <button className="primary" disabled={!shownRev} onClick={() => setPreview(true)}>
          <Eye size={15} /> Preview
        </button>
        <button disabled={!shownRev} onClick={saveCopy}>
          <Download size={15} /> Save a copy
        </button>
        <button
          disabled={!shownRev}
          title="Hand this file to another app"
          onClick={() => {
            if (!shownRev) return;
            w.publish(assetSelected(e, shownRev, drive.me, a?.state === 'local'));
          }}
        >
          <Send size={15} /> Use in another app
        </button>
        <button onClick={() => replace.current?.click()}>
          <Upload size={15} /> New version
        </button>
        <input
          ref={replace}
          type="file"
          hidden
          onChange={(ev) => {
            const f = ev.target.files?.[0];
            ev.target.value = '';
            if (!f) return;
            void drive.act(async () => {
              checkSize(f.name, f.size);
              const bytes = new Uint8Array(await f.arrayBuffer());
              await addRevision(w, space, e, { bytes, name: f.name, mime: f.type });
              setRev(null);
            }, [e.doc]);
          }}
        />
      </div>

      {preview && shownRev && <Preview key={shownRev.id} e={e} rev={shownRev} drive={drive} />}

      <dl className="drive-meta">
        <dt>Size</dt>
        <dd>{shownRev ? formatSize(shownRev.size) : '—'}</dd>
        <dt>Version</dt>
        <dd>{shownRev ? revLabel(shownRev, drive.me) : '—'}</dd>
        <dt>Held by</dt>
        <dd>
          {shownRev
            ? holdersOf(e, shownRev)
                .map((h) => deviceLabel(h, drive.me))
                .join(', ') || '—'
            : '—'}
        </dd>
        <dt>SHA-256</dt>
        <dd className="drive-hash">{shownRev?.hash ?? '—'}</dd>
      </dl>

      {e.revisions.length > 1 && (
        <div>
          <button className="plain" onClick={() => setHistory((v) => !v)} aria-expanded={history}>
            <History size={15} /> {e.revisions.length} versions
          </button>
          {history && (
            <ul className="drive-history">
              {[...e.revisions].reverse().map((r) => (
                <li key={r.id} className={r.id === shownRev?.id ? 'current' : ''}>
                  <span>
                    {revLabel(r, drive.me)}
                    {r.id === e.current?.id ? ' · current' : r.setAside ? ' · set aside' : ''}
                  </span>
                  <span className="drive-row">
                    <button
                      className="plain"
                      onClick={() => {
                        setRev(r);
                        setPreview(true);
                      }}
                    >
                      Open
                    </button>
                    {r.id !== e.current?.id && (
                      <button
                        className="plain"
                        onClick={() =>
                          void drive.act(() => restoreRevision(w, space, e, r), [e.doc])
                        }
                      >
                        Restore
                      </button>
                    )}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </aside>
  );
}

function Preview({ e, rev, drive }: { e: Entry; rev: Revision; drive: Drive }) {
  const [state, setState] = useState<
    | { kind: 'loading' }
    | { kind: 'error'; text: string }
    | { kind: 'ready'; sniffed: Sniffed; url: string; text?: string }
  >({ kind: 'loading' });
  const [attempt, setAttempt] = useState(0);
  const { open } = drive;
  useEffect(() => {
    let url = '';
    let active = true;
    setState({ kind: 'loading' });
    open(e, rev).then(
      (bytes) => {
        if (!active) return;
        const sniffed = sniff(bytes);
        url = URL.createObjectURL(new Blob([Uint8Array.from(bytes)], { type: sniffed.mime }));
        setState({
          kind: 'ready',
          sniffed,
          url,
          text: sniffed.kind === 'text' ? decodeText(bytes) : undefined,
        });
      },
      (err: unknown) => {
        if (active)
          setState({
            kind: 'error',
            text: err instanceof Error ? err.message : 'Could not open the file.',
          });
      },
    );
    return () => {
      active = false;
      if (url) URL.revokeObjectURL(url);
    };
    // Reopen only for another revision or an explicit retry.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rev.id, attempt]);

  let body: ReactNode;
  if (state.kind === 'loading') body = <p className="drive-muted">Opening…</p>;
  else if (state.kind === 'error')
    body = (
      <div>
        <p className="drive-muted">{state.text}</p>
        <button onClick={() => setAttempt((n) => n + 1)}>
          <RefreshCw size={15} /> Try again
        </button>
      </div>
    );
  else if (state.sniffed.kind === 'pdf')
    body = <iframe className="drive-pdf" src={state.url} title={`Preview of ${e.name}`} />;
  else if (state.sniffed.kind === 'image')
    body = <img className="drive-img" src={state.url} alt={e.name} />;
  else if (state.sniffed.kind === 'text') body = <pre className="drive-text">{state.text}</pre>;
  else
    body = (
      <p className="drive-muted">No preview for this kind of file. Use Save a copy to open it.</p>
    );
  return (
    <section className="drive-preview" aria-label="Preview">
      {state.kind === 'ready' && (
        <p className="drive-verified">
          <ShieldCheck size={14} /> Verified: the bytes match this version’s SHA-256.
        </p>
      )}
      {body}
    </section>
  );
}
