import { AppTitle } from '@suite/ui/web';
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  ContactRound,
  Copy,
  ImagePlus,
  Inbox,
  Mail,
  Pencil,
  Phone,
  Plus,
  RotateCcw,
  Search,
  Send,
  Share2,
  Smartphone,
  Star,
  StarOff,
  Trash2,
  Users,
  X,
} from 'lucide-react';
import type { AppProps, Workspace } from '@suite/workspace';
import { useWorkspace } from '@suite/ui';
import {
  createContact,
  deleteForever,
  newEntry,
  saveContact,
  setAvatar,
  setStarred,
  setTrashed,
  type Draft,
} from '../shared/contacts';
import { choiceFromContact, publishSelection, type ContactSelected } from '../shared/export';
import {
  KINDS,
  defaultLabels,
  filterContacts,
  initials,
  kindNames,
  letterOf,
  shortAddress,
  tint,
  type Contact,
  type Kind,
  type View,
} from '../shared/schema';
import { cardFor, saveReceived, type Include, type Received } from '../shared/share';
import { syncLabel, useAvatar, useContacts, useDraft, type Book } from '../shared/useContacts';
import ContactPicker from './ContactPicker';
import { prepareAvatar } from './avatar';
import './contacts.css';

export default function ContactsApp({ workspace, onClose }: AppProps) {
  const state = useWorkspace(workspace);
  if (!state.space)
    return (
      <div className="contacts">
        <AppTitle id="contacts" />
        <div className="contacts-empty">
          <p>Contacts live in your personal workspace, which only your own linked devices hold.</p>
          <p>
            To use the workspace of another device, open Devices and join it first. Two separately
            created workspaces cannot be merged later.
          </p>
          <div className="contacts-row">
            <button
              className="contacts-primary"
              onClick={() => workspace.create().catch(() => workspace.report('Could not create a workspace.'))}
            >
              Create workspace on this device
            </button>
            <button onClick={onClose}>Back</button>
          </div>
        </div>
      </div>
    );
  return <Address key={state.space} w={workspace} space={state.space} />;
}

type Mode = { kind: 'view' } | { kind: 'edit' } | { kind: 'new' };

function Address({ w, space }: { w: Workspace; space: string }) {
  const book = useContacts(w, space);
  const state = useWorkspace(w);
  const [view, setView] = useState<View>('all');
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState<string | null>(null);
  const [mode, setMode] = useState<Mode>({ kind: 'view' });
  const [sharing, setSharing] = useState(false);
  const [reviewing, setReviewing] = useState<Received | null>(null);
  const [tryPicker, setTryPicker] = useState(false);
  const [picked, setPicked] = useState<ContactSelected | null>(null);
  const shown = useMemo(() => filterContacts(book.contacts, view, query), [book.contacts, view, query]);
  const card = book.get(open);

  useEffect(() => {
    if (open && book.ready && !card && mode.kind !== 'new') {
      setOpen(null);
      setMode({ kind: 'view' });
    }
  }, [open, card, book.ready, mode.kind]);

  const counts = {
    all: book.contacts.filter((c) => !c.trashed).length,
    starred: book.contacts.filter((c) => c.starred && !c.trashed).length,
    trash: book.contacts.filter((c) => c.trashed).length,
  };

  return (
    <div className="contacts">
      <div className="contacts-head">
        <AppTitle id="contacts" />
        <label className="contacts-search app-search">
          <Search size={17} />
          <input
            type="search"
            aria-label="Search contacts"
            placeholder="Search name, email, number or note"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </label>
        <small role="status">{syncLabel(state)}</small>
        <button onClick={() => setTryPicker(true)} title="Open the picker Chat, Mail, Meet and Calendar use">
          <Users size={16} /> Try the picker
        </button>
        <button
          className="contacts-primary"
          onClick={() => {
            setOpen(null);
            setMode({ kind: 'new' });
          }}
        >
          <Plus size={16} /> New contact
        </button>
      </div>

      {book.inbox.map((r) => (
        <div key={r.id} className="contacts-banner" role="status">
          <Inbox size={16} />
          <span>
            <strong>{nameOf(r)}</strong> was shared with you by <Sender book={book} address={r.from} />.
          </span>
          <button onClick={() => setReviewing(r)}>Review</button>
          <button className="contacts-plain" aria-label="Dismiss" onClick={() => book.dismissReceived(r.id)}>
            <X size={16} />
          </button>
        </div>
      ))}
      {book.gone && (
        <div className="contacts-banner" role="status">
          A contact was deleted on another device.
          <button className="contacts-plain" aria-label="Dismiss" onClick={book.clearGone}>
            <X size={16} />
          </button>
        </div>
      )}
      {[...book.revived].map((doc) => (
        <div key={doc} className="contacts-banner" role="status">
          Restored {book.get(doc)?.displayName ?? 'a contact'}: it was edited on another device while being deleted.
          <button className="contacts-plain" aria-label="Dismiss" onClick={() => book.dismissRevived(doc)}>
            <X size={16} />
          </button>
        </div>
      ))}

      <div className="contacts-split">
        <aside className="contacts-side">
          <nav className="contacts-views" aria-label="Contact views">
            {(['all', 'starred', 'trash'] as const).map((v) => (
              <button
                key={v}
                className={view === v ? 'active' : ''}
                aria-pressed={view === v}
                onClick={() => setView(v)}
              >
                {v === 'all' ? 'All' : v === 'starred' ? 'Starred' : 'Trash'}
                <span>{counts[v]}</span>
              </button>
            ))}
          </nav>
          {!book.ready ? (
            <p className="contacts-muted">Opening contacts…</p>
          ) : !shown.length ? (
            <div className="contacts-none app-empty">
              <ContactRound size={40} strokeWidth={1.4} />
              <p>
                {query
                  ? 'No matching contacts.'
                  : view === 'trash'
                    ? 'Trash is empty.'
                    : view === 'starred'
                      ? 'Starred contacts appear here.'
                      : 'People you add appear here.'}
              </p>
            </div>
          ) : (
            <ul className="contacts-list" aria-label="Contacts">
              {shown.map((c, i) => (
                <li key={c.doc}>
                  {(i === 0 || letterOf(shown[i - 1]) !== letterOf(c)) && (
                    <div className="contacts-letter" aria-hidden="true">
                      {letterOf(c)}
                    </div>
                  )}
                  <button
                    className={'contacts-item' + (open === c.doc ? ' active' : '')}
                    aria-current={open === c.doc}
                    onClick={() => {
                      setOpen(c.doc);
                      setMode({ kind: 'view' });
                    }}
                  >
                    <Face w={w} card={c} />
                    <span className="contacts-item-text">
                      <strong>{c.displayName}</strong>
                      <small>{c.company || c.email[0]?.value || c.phone[0]?.value || ''}</small>
                    </span>
                    {c.starred && <Star size={14} className="contacts-star-on" aria-label="Starred" />}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </aside>

        <section className="contacts-main">
          {mode.kind === 'new' ? (
            <Editor
              key="new"
              w={w}
              card={null}
              save={async (base, next) => {
                const doc = await book.act(null, (data, s) => createContact(data, s, next), 'Could not save the contact.');
                if (doc) {
                  setOpen(doc);
                  setMode({ kind: 'view' });
                }
              }}
              cancel={() => setMode({ kind: 'view' })}
            />
          ) : card && mode.kind === 'edit' ? (
            <Editor
              key={card.doc}
              w={w}
              card={card}
              save={async (base, next) => {
                await book.act(card.doc, (data, s) => saveContact(data, s, card.doc, base, next), 'Could not save the contact.');
                setMode({ kind: 'view' });
              }}
              cancel={() => setMode({ kind: 'view' })}
            />
          ) : card ? (
            <Card
              w={w}
              book={book}
              card={card}
              edit={() => setMode({ kind: 'edit' })}
              share={() => setSharing(true)}
              closed={() => {
                setOpen(null);
                setMode({ kind: 'view' });
              }}
            />
          ) : (
            <div className="contacts-none app-empty">
              <ContactRound size={48} strokeWidth={1.2} />
              <p>Select a contact, or add one with New contact.</p>
            </div>
          )}
        </section>
      </div>

      {sharing && card && (
        <Dialog label="Share card" close={() => setSharing(false)}>
          <ShareCard w={w} book={book} card={card} close={() => setSharing(false)} />
        </Dialog>
      )}
      {reviewing && (
        <Dialog label="Shared card" close={() => setReviewing(null)}>
          <ReviewReceived
            book={book}
            r={reviewing}
            save={async () => {
              const doc = await book.act(null, (data, s) => saveReceived(data, s, reviewing), 'Could not save the card.');
              book.dismissReceived(reviewing.id);
              setReviewing(null);
              if (doc) {
                setView('all');
                setOpen(doc);
                setMode({ kind: 'view' });
              }
            }}
            dismiss={() => {
              book.dismissReceived(reviewing.id);
              setReviewing(null);
            }}
          />
        </Dialog>
      )}
      {tryPicker && (
        <Dialog label="Contact picker" close={() => setTryPicker(false)}>
          <ContactPicker
            workspace={w}
            title="Choose a contact"
            onPick={(event) => {
              setPicked(event);
              setTryPicker(false);
            }}
            onCancel={() => setTryPicker(false)}
          />
        </Dialog>
      )}
      {picked && (
        <div className="contacts-banner" role="status">
          <Check size={16} />
          <span>
            Handed to open apps: <strong>{picked.displayName}</strong> (card {picked.id}) at{' '}
            <code>{shortAddress(picked.address)}</code>
          </span>
          <button className="contacts-plain" aria-label="Dismiss" onClick={() => setPicked(null)}>
            <X size={16} />
          </button>
        </div>
      )}
    </div>
  );
}

const nameOf = (r: Received) =>
  [r.card.given, r.card.family].filter(Boolean).join(' ') || r.card.company || 'A contact';

function Sender({ book, address }: { book: Book; address: string }) {
  const known = book.contacts.find((c) => !c.trashed && c.peer.some((e) => e.value === address));
  return known ? <>{known.displayName}</> : <code>{shortAddress(address)}</code>;
}

function Dialog({ label, close, children }: { label: string; close: () => void; children: React.ReactNode }) {
  return (
    <div
      className="contacts-overlay"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) close();
      }}
      onKeyDown={(e) => {
        if (e.key === 'Escape') close();
      }}
      aria-label={label}
    >
      {children}
    </div>
  );
}

function Face({ w, card, big }: { w: Workspace; card: Contact; big?: boolean }) {
  const avatar = useAvatar(w, card.avatar);
  const cls = 'contacts-avatar' + (big ? ' big' : '');
  return avatar.status === 'local' ? (
    <img className={cls} src={avatar.uri} alt="" />
  ) : (
    <span
      className={cls}
      style={{ background: tint(card.id) }}
      aria-hidden="true"
      title={avatar.status === 'fetching' ? 'Fetching photo from another device' : avatar.status === 'unavailable' ? 'Photo is on a device that is not connected' : undefined}
    >
      {initials(card.displayName)}
    </span>
  );
}

const icons: Record<Kind, typeof Phone> = { phone: Phone, email: Mail, peer: Smartphone };

function Card({
  w,
  book,
  card,
  edit,
  share,
  closed,
}: {
  w: Workspace;
  book: Book;
  card: Contact;
  edit: () => void;
  share: () => void;
  closed: () => void;
}) {
  const [handed, setHanded] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const file = useRef<HTMLInputElement>(null);
  const run = (fn: Parameters<Book['act']>[1]) => book.act(card.doc, fn);
  const role = [card.title, card.company].filter(Boolean).join(' · ');

  return (
    <article className="contacts-card" aria-label={card.displayName}>
      <div className="contacts-card-head">
        <div className="contacts-face">
          <Face w={w} card={card} big />
          {!card.trashed && (
            <div className="contacts-face-actions">
              <button className="contacts-plain" aria-label="Choose photo" title="Choose photo" onClick={() => file.current?.click()}>
                <ImagePlus size={16} />
              </button>
              {card.avatar && (
                <button className="contacts-plain" aria-label="Remove photo" title="Remove photo" onClick={() => void run((d, s) => setAvatar(d, s, card.doc, null))}>
                  <X size={16} />
                </button>
              )}
            </div>
          )}
          <input
            ref={file}
            type="file"
            accept="image/*"
            hidden
            onChange={async (e) => {
              const f = e.target.files?.[0];
              e.target.value = '';
              if (!f) return;
              try {
                const { bytes, mime } = await prepareAvatar(f);
                const put = await w.files.put(bytes);
                await run((d, s) => setAvatar(d, s, card.doc, { ...put, mime }));
              } catch {
                w.report('Could not use that image. Try a JPEG or PNG photo.');
              }
            }}
          />
        </div>
        <div>
          <h2>{card.displayName}</h2>
          {role && <p className="contacts-muted">{role}</p>}
        </div>
      </div>

      <div className="contacts-row contacts-actions">
        {card.trashed ? (
          <>
            <button onClick={() => void run((d, s) => setTrashed(d, s, card.doc, false))}>
              <RotateCcw size={16} /> Restore
            </button>
            <button
              className="contacts-danger"
              onClick={async () => {
                if (!confirm(`Delete ${card.displayName} from all your devices? This cannot be undone.`)) return;
                book.forget(card.doc);
                await book.act(null, (d, s) => deleteForever(d, s, card.doc));
                closed();
              }}
            >
              <Trash2 size={16} /> Delete forever
            </button>
          </>
        ) : (
          <>
            <button onClick={edit}>
              <Pencil size={16} /> Edit
            </button>
            <button aria-pressed={card.starred} onClick={() => void run((d, s) => setStarred(d, s, card.doc, !card.starred))}>
              {card.starred ? <StarOff size={16} /> : <Star size={16} />} {card.starred ? 'Unstar' : 'Star'}
            </button>
            <button onClick={share} title="Send this card to another person">
              <Share2 size={16} /> Share card
            </button>
            <button onClick={() => void run((d, s) => setTrashed(d, s, card.doc, true))}>
              <Trash2 size={16} /> Move to trash
            </button>
          </>
        )}
      </div>

      {KINDS.map(
        (kind) =>
          card[kind].length > 0 && (
            <section key={kind} className="contacts-section">
              <h3>{kindNames[kind].many}</h3>
              <ul>
                {card[kind].map((e) => {
                  const Icon = icons[kind];
                  return (
                    <li key={e.id} className="contacts-entry">
                      <Icon size={16} aria-hidden="true" />
                      <span className="contacts-entry-text">
                        {kind === 'peer' ? <code title={e.value}>{shortAddress(e.value)}</code> : <span>{e.value}</span>}
                        {e.label && <small>{e.label}</small>}
                      </span>
                      <button
                        className="contacts-plain"
                        aria-label={`Copy ${kindNames[kind].one}`}
                        title="Copy"
                        onClick={() =>
                          navigator.clipboard
                            .writeText(e.value)
                            .then(() => setCopied(e.id))
                            .catch(() => w.report('Could not copy.'))
                        }
                      >
                        {copied === e.id ? <Check size={16} /> : <Copy size={16} />}
                      </button>
                      {kind === 'peer' && !card.trashed && (
                        <button
                          title="Hand this contact and device to Chat, Mail, Meet or Calendar"
                          onClick={() => {
                            if (publishSelection(w, choiceFromContact(card), e.id)) setHanded(e.id);
                          }}
                        >
                          {handed === e.id ? 'Handed to apps' : 'Use in apps'}
                        </button>
                      )}
                    </li>
                  );
                })}
              </ul>
            </section>
          ),
      )}
      {card.notes && (
        <section className="contacts-section">
          <h3>Notes</h3>
          <p className="contacts-notes">{card.notes}</p>
        </section>
      )}
      <p className="contacts-muted contacts-private">
        Private to your linked devices. Only Share card sends it to someone else.
      </p>
    </article>
  );
}

function Editor({
  w,
  card,
  save,
  cancel,
}: {
  w: Workspace;
  card: Contact | null;
  save: (base: Draft, next: Draft) => Promise<void>;
  cancel: () => void;
}) {
  const editor = useDraft(card);
  const { draft, edit, problems } = editor;
  const [tried, setTried] = useState(false);
  const [busy, setBusy] = useState(false);
  const state = useWorkspace(w);
  const suggestions = useMemo(
    () => [...new Set([...state.nearby, ...state.devices])],
    [state.nearby, state.devices],
  );
  const first = useRef<HTMLInputElement>(null);
  useEffect(() => first.current?.focus(), []);
  const show = (key: string) => (tried ? problems[key] : undefined);

  const submit = async () => {
    setTried(true);
    if (!editor.valid || busy) return;
    if (card && !editor.dirty) return cancel();
    setBusy(true);
    try {
      await save(editor.base, editor.clean());
    } finally {
      setBusy(false);
    }
  };

  return (
    <form
      className="contacts-editor"
      aria-label={card ? `Edit ${card.displayName}` : 'New contact'}
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
      onKeyDown={(e) => {
        if (e.key === 'Escape') cancel();
      }}
    >
      <h2>{card ? 'Edit contact' : 'New contact'}</h2>
      {editor.updated && (
        <div className="contacts-banner" role="status">
          <span>
            Updated with changes from another device.
            {editor.conflicts.length > 0 &&
              ` Your edits to ${editor.conflicts.map(fieldName).join(', ')} differ from theirs and will replace them when you save.`}
          </span>
          <button type="button" className="contacts-plain" aria-label="Dismiss" onClick={editor.dismissUpdated}>
            <X size={16} />
          </button>
        </div>
      )}
      <div className="contacts-grid">
        <Field label="First name" value={draft.given} set={(v) => edit('given', v)} inputRef={first} autoComplete="given-name" />
        <Field label="Last name" value={draft.family} set={(v) => edit('family', v)} autoComplete="family-name" />
        <Field label="Company" value={draft.company} set={(v) => edit('company', v)} autoComplete="organization" />
        <Field label="Job title" value={draft.title} set={(v) => edit('title', v)} autoComplete="organization-title" />
      </div>
      {KINDS.map((kind) => (
        <fieldset key={kind} className="contacts-entries">
          <legend>{kindNames[kind].many}</legend>
          {draft[kind].map((e, i) => (
            <div key={e.id} className="contacts-entry-edit">
              <input
                aria-label={`Label for ${kindNames[kind].one} ${i + 1}`}
                className="contacts-label"
                list={`contacts-labels-${kind}`}
                placeholder="label"
                value={e.label}
                onChange={(ev) =>
                  edit(kind, draft[kind].map((x) => (x.id === e.id ? { ...x, label: ev.target.value } : x)))
                }
              />
              <input
                aria-label={`${kindNames[kind].one} ${i + 1}`}
                aria-invalid={!!show(`${kind}.${e.id}`)}
                type={kind === 'email' ? 'email' : kind === 'phone' ? 'tel' : 'text'}
                inputMode={kind === 'phone' ? 'tel' : undefined}
                list={kind === 'peer' ? 'contacts-peers' : undefined}
                spellCheck={false}
                placeholder={kind === 'peer' ? 'off1…' : kind === 'email' ? 'name@example.org' : '+1 555 0100'}
                value={e.value}
                onChange={(ev) =>
                  edit(kind, draft[kind].map((x) => (x.id === e.id ? { ...x, value: ev.target.value } : x)))
                }
              />
              <button
                type="button"
                className="contacts-plain"
                aria-label={`Remove ${kindNames[kind].one} ${i + 1}`}
                onClick={() => edit(kind, draft[kind].filter((x) => x.id !== e.id))}
              >
                <X size={16} />
              </button>
              {show(`${kind}.${e.id}`) && <p className="contacts-error">{show(`${kind}.${e.id}`)}</p>}
            </div>
          ))}
          {show(kind) && <p className="contacts-error">{show(kind)}</p>}
          <button
            type="button"
            className="contacts-add"
            onClick={() => edit(kind, [...draft[kind], newEntry(defaultLabels[kind][0])])}
          >
            <Plus size={15} /> Add {kindNames[kind].one}
          </button>
          <datalist id={`contacts-labels-${kind}`}>
            {defaultLabels[kind].map((l) => (
              <option key={l} value={l} />
            ))}
          </datalist>
        </fieldset>
      ))}
      <datalist id="contacts-peers">
        {suggestions.map((a) => (
          <option key={a} value={a}>
            {a === state.address ? 'This device' : state.devices.includes(a) ? 'Your linked device' : 'Nearby device'}
          </option>
        ))}
      </datalist>
      <label className="contacts-field">
        <span>Notes</span>
        <textarea rows={4} value={draft.notes} onChange={(e) => edit('notes', e.target.value)} />
      </label>
      {show('card') && <p className="contacts-error">{show('card')}</p>}
      <div className="contacts-row">
        <button className="contacts-primary" type="submit" disabled={busy}>
          {busy ? 'Saving…' : 'Save'}
        </button>
        <button type="button" onClick={cancel}>
          Cancel
        </button>
      </div>
    </form>
  );
}

const fieldName = (f: string) =>
  ({ given: 'first name', family: 'last name', company: 'company', title: 'job title', phone: 'phone numbers', email: 'email addresses', peer: 'device addresses' })[f] ?? f;

function Field({
  label,
  value,
  set,
  inputRef,
  autoComplete,
}: {
  label: string;
  value: string;
  set: (v: string) => void;
  inputRef?: React.Ref<HTMLInputElement>;
  autoComplete?: string;
}) {
  return (
    <label className="contacts-field">
      <span>{label}</span>
      <input ref={inputRef} value={value} autoComplete={autoComplete} onChange={(e) => set(e.target.value)} />
    </label>
  );
}

function ShareCard({ w, book, card, close }: { w: Workspace; book: Book; card: Contact; close: () => void }) {
  const [include, setInclude] = useState<Include>({ phone: true, email: true, peer: true });
  const [to, setTo] = useState<ContactSelected | null>(null);
  const [typed, setTyped] = useState('');
  const [choosing, setChoosing] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const address = to?.address ?? typed.trim().toLowerCase();
  const valid = /^off1[0-9a-z]{20,100}$/.test(address);
  const status = message ? book.sent[message] : undefined;
  const preview = cardFor(card, include);

  if (choosing)
    return (
      <ContactPicker
        workspace={w}
        title="Send to"
        requireAddress
        publish={false}
        onPick={(event) => {
          setTo(event);
          setTyped('');
          setChoosing(false);
        }}
        onCancel={() => setChoosing(false)}
      />
    );
  return (
    <div className="contacts-picker contacts-share" role="dialog" aria-modal="true" aria-label={`Share ${card.displayName}`}>
      <div className="contacts-picker-head">
        <h2>Share {card.displayName}</h2>
        <button className="contacts-plain" aria-label="Close" onClick={close}>
          <X size={18} />
        </button>
      </div>
      <p className="contacts-muted">
        The card goes to one person as an encrypted message. Notes and the photo stay on your devices.
      </p>
      <div className="contacts-field">
        <span>Send to</span>
        <div className="contacts-row">
          {to ? (
            <span className="contacts-chip">
              {to.displayName} <code>{shortAddress(to.address)}</code>
              <button className="contacts-plain" aria-label="Clear recipient" onClick={() => setTo(null)}>
                <X size={14} />
              </button>
            </span>
          ) : (
            <input
              aria-label="Recipient device address"
              placeholder="off1… device address"
              spellCheck={false}
              value={typed}
              onChange={(e) => setTyped(e.target.value)}
            />
          )}
          <button onClick={() => setChoosing(true)}>
            <Users size={16} /> From contacts
          </button>
        </div>
      </div>
      <fieldset className="contacts-include">
        <legend>Include</legend>
        {KINDS.map((k) => (
          <label key={k}>
            <input
              type="checkbox"
              checked={include[k]}
              disabled={!card[k].length}
              onChange={(e) => setInclude({ ...include, [k]: e.target.checked })}
            />
            {kindNames[k].many} ({card[k].length})
          </label>
        ))}
      </fieldset>
      <div className="contacts-preview" aria-label="What will be sent">
        <strong>{[preview.given, preview.family].filter(Boolean).join(' ') || preview.company || 'Unnamed'}</strong>
        {[preview.title, preview.company].filter(Boolean).join(' · ')}
        {KINDS.flatMap((k) => preview[k].map((e) => <span key={k + e.value}>{k === 'peer' ? shortAddress(e.value) : e.value}</span>))}
      </div>
      <div className="contacts-row">
        <button
          className="contacts-primary"
          disabled={!valid || !!message}
          onClick={async () => {
            const id = await book.share(address, preview);
            if (id) setMessage(id);
          }}
        >
          <Send size={16} /> {message ? 'Sent' : 'Send card'}
        </button>
        {status && (
          <span role="status" className="contacts-muted">
            {status === 'delivered'
              ? 'Delivered.'
              : status === 'failed'
                ? 'Not delivered. Try again when the other device is nearby.'
                : 'Waiting for the other device. It is delivered when it comes into range.'}
          </span>
        )}
      </div>
    </div>
  );
}

function ReviewReceived({ book, r, save, dismiss }: { book: Book; r: Received; save: () => void; dismiss: () => void }) {
  return (
    <div className="contacts-picker contacts-share" role="dialog" aria-modal="true" aria-label="Shared card">
      <div className="contacts-picker-head">
        <h2>{nameOf(r)}</h2>
        <button className="contacts-plain" aria-label="Close" onClick={dismiss}>
          <X size={18} />
        </button>
      </div>
      <p className="contacts-muted">
        Shared by <Sender book={book} address={r.from} /> on {new Date(r.at).toLocaleString()}. Nothing is saved until you choose Save.
      </p>
      <div className="contacts-preview">
        {[r.card.title, r.card.company].filter(Boolean).join(' · ')}
        {KINDS.flatMap((k) =>
          r.card[k].map((e) => (
            <span key={k + e.value}>
              {k === 'peer' ? shortAddress(e.value) : e.value} {e.label && <small>{e.label}</small>}
            </span>
          )),
        )}
      </div>
      <div className="contacts-row">
        <button className="contacts-primary" onClick={save}>
          Save to contacts
        </button>
        <button onClick={dismiss}>Dismiss</button>
      </div>
    </div>
  );
}
