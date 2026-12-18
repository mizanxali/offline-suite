import { useEffect, useRef, useState } from 'react';
import { FileText, Folder, Image as ImageIcon, Images, Search, X } from 'lucide-react';
import { short, useWorkspace } from '@suite/ui';
import type { Workspace } from '@suite/workspace';
import { answerPick, servePicks, type AssetPick } from '@suite/workspace/pick';
import { describeWhereabouts, matchesQuery, usePickable, type Pickable } from '../shared/pickable';
import './picker.css';

// The shell's Drive and Photos picker for the web and the Mac. It answers
// `asset.pick` requests from whichever app is open. It is a modal dialog on
// top of the app, which stays mounted underneath with its state intact.

const size = (n: number) =>
  n < 1024
    ? `${n} B`
    : n < 1024 * 1024
      ? `${Math.round(n / 1024)} KB`
      : `${(n / 1024 / 1024).toFixed(1)} MB`;

export function AssetPicker({ w }: { w: Workspace }) {
  const [request, setRequest] = useState<AssetPick | null>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => servePicks(w, setRequest), [w]);
  useEffect(() => {
    const d = dialog.current;
    if (!d) return;
    if (request && !d.open) d.showModal();
    if (!request && d.open) d.close();
  }, [request]);
  const cancel = () => request && answerPick(w, request.requestId, null);
  return (
    <dialog
      ref={dialog}
      className="picker"
      aria-label={request?.title || 'Choose a file'}
      onCancel={(e) => {
        e.preventDefault();
        cancel();
      }}
    >
      {request && <Picker key={request.requestId} w={w} request={request} cancel={cancel} />}
    </dialog>
  );
}

function Picker({ w, request, cancel }: { w: Workspace; request: AssetPick; cancel: () => void }) {
  const state = useWorkspace(w);
  const { space, lists, where, choose } = usePickable(w, request);
  const [tab, setTab] = useState<'drive' | 'photos'>(
    request.accept?.length && request.accept.every((a) => a.startsWith('image/'))
      ? 'photos'
      : 'drive',
  );
  const [query, setQuery] = useState('');
  const [busy, setBusy] = useState(false);
  const name = (a: string) => (a === state.address ? 'this device' : short(a));
  const items: Pickable[] = lists
    ? (tab === 'drive' ? lists.drive : lists.photos).filter((i) => matchesQuery(i, query))
    : [];
  const pick = async (item: Pickable) => {
    setBusy(true);
    try {
      answerPick(w, request.requestId, await choose(item));
    } finally {
      setBusy(false);
    }
  };
  const kinds = request.accept?.length ? request.accept.join(', ') : 'any file';
  return (
    <div className="picker-body">
      <div className="picker-head">
        <h2>{request.title || 'Choose a file'}</h2>
        <button className="plain" aria-label="Cancel" onClick={cancel}>
          <X size={19} />
        </button>
      </div>
      <div className="picker-tabs" role="tablist">
        {(['drive', 'photos'] as const).map((t) => (
          <button
            key={t}
            role="tab"
            aria-selected={tab === t}
            className={tab === t ? 'on' : ''}
            onClick={() => setTab(t)}
          >
            {t === 'drive' ? <Folder size={16} /> : <Images size={16} />}
            {t === 'drive' ? 'Drive' : 'Photos'}
            {lists && <small>{(t === 'drive' ? lists.drive : lists.photos).length}</small>}
          </button>
        ))}
      </div>
      <label className="picker-search">
        <Search size={16} />
        <input
          type="search"
          aria-label="Search files"
          placeholder="Search by name"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
      </label>
      {!space ? (
        <p className="picker-muted">Create or join a workspace first.</p>
      ) : !lists ? (
        <p className="picker-muted">Looking for files…</p>
      ) : !items.length ? (
        <p className="picker-muted">
          {query
            ? 'No matching files.'
            : tab === 'drive'
              ? `No Drive files of the kind this app takes (${kinds}).`
              : `No photos of the kind this app takes (${kinds}).`}
        </p>
      ) : (
        <ul className="picker-list">
          {items.map((item) => {
            const at = where(item);
            const Icon = item.asset.mime.startsWith('image/') ? ImageIcon : FileText;
            return (
              <li key={item.app + item.id}>
                <button disabled={busy} onClick={() => void pick(item)}>
                  <Icon size={20} />
                  <span>
                    <strong>{item.asset.name}</strong>
                    <small>
                      {[
                        item.app === 'drive'
                          ? item.folder || 'Drive'
                          : item.albums.join(', ') || 'Photos',
                        size(item.asset.size),
                        describeWhereabouts(at, name),
                      ].join(' · ')}
                    </small>
                  </span>
                  <i className={'picker-dot ' + at.state} aria-hidden="true" />
                </button>
              </li>
            );
          })}
        </ul>
      )}
      <p className="picker-muted picker-foot">
        The app keeps a reference. Files not on this device are fetched from a linked device that
        has them.
      </p>
    </div>
  );
}
