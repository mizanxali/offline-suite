import { AppTitle } from '@suite/ui/web';
import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent } from 'react';
import {
  CheckCheck,
  Clock,
  Download,
  FileText,
  FolderOpen,
  Inbox,
  Mail as MailIcon,
  Paperclip,
  PenSquare,
  Reply,
  RotateCw,
  Send,
  Trash2,
  BookUser,
  UserPlus,
  X,
} from 'lucide-react';
import type { AppProps, Workspace } from '@suite/workspace';
import { useWorkspace } from '@suite/ui';
import { pickAsset } from '@suite/workspace/pick';
import ContactPicker from '../../contacts/web/ContactPicker';
import { describe, type Source } from '../shared/attachments';
import { formatSize, guessMime } from '../shared/bytes';
import { detail, fromTyped, pickerList, shortAddress } from '../shared/people';
import { C, type Attachment, type Draft, type Letter, type Recipient } from '../shared/schema';
import type { Thread } from '../shared/store';
import { deliveryLabel, formatTime, syncLabel, useMail, useSharedText, type Mail } from '../shared/useMail';
import './mail.css';

const FILE_LIMIT = 8 * 1024 * 1024;

export default function MailApp({ workspace, onClose }: AppProps) {
  const { space } = useWorkspace(workspace);
  if (!space)
    return (
      <div className="mail">
        <AppTitle id="mail" />
        <div className="mail-empty">
          <p>Mail keeps your letters, drafts and outbox in your personal workspace, so your linked devices share them.</p>
          <p>
            To use the workspace of another device, open Devices and join it first. Two separately created
            workspaces cannot be merged later.
          </p>
          <div className="mail-row">
            <button className="primary" onClick={() => workspace.create().catch(() => workspace.report('Could not create a workspace.'))}>
              Create workspace on this device
            </button>
            <button onClick={onClose}>Back</button>
          </div>
        </div>
      </div>
    );
  return <Home key={space} w={workspace} space={space} />;
}

type Folder = 'inbox' | 'outbox' | 'sent' | 'drafts';
type Selection = { kind: 'thread'; id: string } | { kind: 'draft'; doc: string } | null;

function useNamer(mail: Mail) {
  return useCallback(
    (address: string) =>
      address === mail.me
        ? 'this device'
        : mail.net.devices.includes(address)
          ? `your device ${shortAddress(address)}`
          : shortAddress(address),
    [mail.me, mail.net.devices],
  );
}

function Home({ w, space }: { w: Workspace; space: string }) {
  const mail = useMail(w, space);
  const [folder, setFolder] = useState<Folder>('inbox');
  const [sel, setSel] = useState<Selection>(null);
  const f = mail.folders;
  const unread = f.inbox.reduce((n, t) => n + t.unread, 0);
  const openDraft = (doc: string | undefined) => {
    if (!doc) return;
    setFolder('drafts');
    setSel({ kind: 'draft', doc });
  };
  const boxes: [Folder, string, number, typeof Inbox][] = [
    ['inbox', 'Inbox', unread, Inbox],
    ['outbox', 'Outbox', f.outbox.length, Clock],
    ['sent', 'Sent', 0, Send],
    ['drafts', 'Drafts', f.drafts.length, FileText],
  ];
  return (
    <div className="mail">
      <div className="mail-head">
        <AppTitle id="mail" />
        <button className="primary" onClick={async () => openDraft(await mail.newDraft())}>
          <PenSquare size={16} /> New letter
        </button>
        <NameField mail={mail} />
        <small role="status">{syncLabel(mail.net)}</small>
      </div>
      {mail.problem && (
        <div className="mail-banner" role="alert">
          {mail.problem}
          <button aria-label="Dismiss" onClick={mail.clearProblem}>
            <X size={14} />
          </button>
        </div>
      )}
      <div className="mail-layout">
        <nav className="mail-folders" aria-label="Folders">
          {boxes.map(([id, label, count, Icon]) => (
            <button
              key={id}
              className={folder === id ? 'active' : ''}
              aria-pressed={folder === id}
              onClick={() => {
                setFolder(id);
                setSel(null);
              }}
            >
              <Icon size={16} /> {label}
              {count > 0 && <span className="mail-count">{count}</span>}
            </button>
          ))}
          <p className="mail-muted mail-me">
            Your address on this device
            <code title={mail.me}>{shortAddress(mail.me)}</code>
            <button className="link" onClick={() => void navigator.clipboard?.writeText(mail.me)}>
              Copy
            </button>
          </p>
        </nav>
        <section className="mail-list" aria-label={folder}>
          {!mail.ready ? (
            <p className="mail-muted">Opening mail…</p>
          ) : (
            <FolderList mail={mail} folder={folder} sel={sel} setSel={setSel} />
          )}
        </section>
        <section className="mail-detail">
          {sel?.kind === 'thread' && mail.thread(sel.id) ? (
            <ThreadView key={sel.id} mail={mail} thread={mail.thread(sel.id)!} onReply={openDraft} />
          ) : sel?.kind === 'draft' && mail.draft(sel.doc) ? (
            <Composer key={sel.doc} mail={mail} draft={mail.draft(sel.doc)!} onDone={() => setSel(null)} />
          ) : sel?.kind === 'draft' && mail.gone === sel.doc ? (
            <p className="mail-muted">This draft was discarded on another device.</p>
          ) : (
            <div className="mail-none app-empty">
              <MailIcon size={42} strokeWidth={1.4} />
              <p>Choose a letter, or write a new one. Letters wait in the outbox until the other person is in reach, then go once.</p>
            </div>
          )}
        </section>
      </div>
    </div>
  );
}

function NameField({ mail }: { mail: Mail }) {
  const [value, setValue] = useState<string | null>(null);
  const save = () => {
    if (value !== null && value.trim() !== mail.name) void mail.saveName(value);
    setValue(null);
  };
  return (
    <label className="mail-name">
      Your name
      <input
        value={value ?? mail.name}
        placeholder="Shown to people you write to"
        maxLength={120}
        onChange={(e) => setValue(e.target.value)}
        onBlur={save}
        onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
      />
    </label>
  );
}

function FolderList({ mail, folder, sel, setSel }: { mail: Mail; folder: Folder; sel: Selection; setSel: (s: Selection) => void }) {
  const f = mail.folders;
  const threadFor = (l: Letter) => () => setSel({ kind: 'thread', id: l.thread });
  if (folder === 'inbox')
    return f.inbox.length ? (
      <ul>
        {f.inbox.map((t) => (
          <ThreadRow key={t.id} t={t} active={sel?.kind === 'thread' && sel.id === t.id} open={() => setSel({ kind: 'thread', id: t.id })} />
        ))}
      </ul>
    ) : (
      <p className="mail-muted">No letters yet. Share your address so people can write to you.</p>
    );
  if (folder === 'drafts')
    return f.drafts.length ? (
      <ul>
        {f.drafts.map((d) => (
          <li key={d.doc}>
            <button className={`mail-item ${sel?.kind === 'draft' && sel.doc === d.doc ? 'active' : ''}`} onClick={() => setSel({ kind: 'draft', doc: d.doc })}>
              <strong>{d.to.map((r) => r.name).join(', ') || 'No recipient'}</strong>
              <span>{d.subject || '(no subject)'}</span>
              <small>Edited {formatTime(d.edited)}</small>
            </button>
          </li>
        ))}
      </ul>
    ) : (
      <p className="mail-muted">No drafts. Drafts sync to your other devices as you type.</p>
    );
  const list = folder === 'outbox' ? f.outbox : f.sent;
  return list.length ? (
    <ul>
      {list.map((l) => (
        <li key={l.doc}>
          <button className={`mail-item ${sel?.kind === 'thread' && sel.id === l.thread ? 'active' : ''}`} onClick={threadFor(l)}>
            <strong>To {l.to.map((r) => r.name).join(', ')}</strong>
            <span>{l.subject || '(no subject)'}</span>
            <small>
              <DeliveryBadge letter={l} /> · {formatTime(l.sentAt)}
            </small>
          </button>
        </li>
      ))}
    </ul>
  ) : (
    <p className="mail-muted">{folder === 'outbox' ? 'Nothing waiting. Every letter has been delivered.' : 'No sent letters yet.'}</p>
  );
}

function ThreadRow({ t, active, open }: { t: Thread; active: boolean; open: () => void }) {
  return (
    <li>
      <button className={`mail-item ${active ? 'active' : ''} ${t.unread ? 'unread' : ''}`} onClick={open}>
        <strong>
          {t.people.join(', ')}
          {t.letters.length > 1 && <span className="mail-muted"> ({t.letters.length})</span>}
        </strong>
        <span>{t.subject || '(no subject)'}</span>
        <small>{formatTime(t.latest.sentAt)}</small>
      </button>
    </li>
  );
}

function DeliveryBadge({ letter }: { letter: Letter }) {
  const done = letter.delivery.filter((d) => d.state === 'delivered').length;
  const failed = letter.delivery.some((d) => d.state === 'failed');
  if (done === letter.delivery.length)
    return (
      <span className="mail-state delivered">
        <CheckCheck size={13} /> Delivered
      </span>
    );
  return (
    <span className={`mail-state ${failed ? 'failed' : 'waiting'}`}>
      <Clock size={13} /> {failed ? 'Not delivered yet' : 'In the outbox'}
      {letter.delivery.length > 1 ? ` · ${done}/${letter.delivery.length}` : ''}
    </span>
  );
}

function ThreadView({ mail, thread, onReply }: { mail: Mail; thread: Thread; onReply: (doc: string | undefined) => void }) {
  const name = useNamer(mail);
  useEffect(() => {
    thread.letters.forEach((l) => mail.markRead(l));
  }, [thread, mail]);
  const last = thread.letters[thread.letters.length - 1];
  return (
    <article className="mail-thread">
      <h2>{thread.subject || '(no subject)'}</h2>
      {thread.letters.map((l) => (
        <div key={l.doc} className={`mail-letter ${l.box}`}>
          <div className="mail-letter-head">
            <strong>{l.box === 'sent' ? (mail.net.devices.includes(l.from) ? 'You' : l.fromName) : mail.sender(l).name}</strong>
            <span className="mail-muted" title={l.from}>
              {l.box === 'inbox'
                ? [mail.sender(l).known ? `signs as “${l.fromName}”` : 'not in your contacts', shortAddress(l.from)].join(' · ')
                : `from ${name(l.from)}`}
            </span>
            <span className="mail-muted mail-time">{formatTime(l.sentAt)}</span>
          </div>
          <div className="mail-muted">
            To{' '}
            {l.to.map((r, i) => (
              <span key={r.address} title={r.address}>
                {i > 0 && ', '}
                {r.address === mail.me ? 'you' : mail.resolve(r).name} ({shortAddress(r.address)})
              </span>
            ))}
          </div>
          <div className="mail-body">{l.body}</div>
          {l.attachments.length > 0 && <AttachmentList mail={mail} record={l} />}
          {l.box === 'sent' && (
            <ul className="mail-delivery">
              {l.delivery.map((d) => (
                <li key={d.recipient.address}>
                  <span className={`mail-state ${d.state}`}>{d.state === 'delivered' ? <CheckCheck size={13} /> : <Clock size={13} />}</span>
                  {d.recipient.name}: {deliveryLabel(d.state, l.from, mail.me, name)}
                  {d.state === 'delivered' ? ` · ${formatTime(d.delivered)}` : d.tries ? ` · ${d.tries} ${d.tries === 1 ? 'try' : 'tries'}` : ''}
                  {d.error && <div className="mail-error">{d.error}</div>}
                </li>
              ))}
              {l.from === mail.me && l.delivery.some((d) => d.state !== 'delivered') && (
                <li>
                  <button onClick={() => void mail.retry(l)}>
                    <RotateCw size={14} /> Retry now
                  </button>
                </li>
              )}
            </ul>
          )}
        </div>
      ))}
      <div className="mail-row">
        <button className="primary" onClick={async () => onReply(await mail.reply(last))}>
          <Reply size={16} /> Reply
        </button>
      </div>
    </article>
  );
}

/** Content-sniffed preview type: a replicated name or MIME type is never trusted. */
function sniffImage(b: Uint8Array) {
  const at = (sig: number[], o = 0) => sig.every((v, i) => b[o + i] === v);
  if (at([0x89, 0x50, 0x4e, 0x47])) return 'image/png';
  if (at([0xff, 0xd8, 0xff])) return 'image/jpeg';
  if (at([0x47, 0x49, 0x46, 0x38])) return 'image/gif';
  if (at([0x52, 0x49, 0x46, 0x46]) && at([0x57, 0x45, 0x42, 0x50], 8)) return 'image/webp';
  return null;
}

function AttachmentList({ mail, record }: { mail: Mail; record: Draft | Letter }) {
  const name = useNamer(mail);
  const [preview, setPreview] = useState<{ hash: string; url: string } | null>(null);
  useEffect(() => () => void (preview && URL.revokeObjectURL(preview.url)), [preview]);
  const open = async (a: Attachment) => {
    try {
      const bytes = await mail.readBytes(a);
      if (!bytes) return;
      const image = sniffImage(bytes);
      const url = URL.createObjectURL(new Blob([Uint8Array.from(bytes)], { type: image ?? 'application/octet-stream' }));
      if (image) setPreview({ hash: a.hash, url });
      else {
        const link = document.createElement('a');
        link.href = url;
        link.download = a.name;
        link.click();
        setTimeout(() => URL.revokeObjectURL(url), 10_000);
      }
    } catch {
      // The availability line now shows why the bytes cannot be opened.
    }
  };
  return (
    <ul className="mail-attachments">
      {record.attachments.map((a) => {
        const status = mail.bytes.status(a, record.holders[a.hash] ?? []);
        return (
          <li key={a.hash}>
            <Paperclip size={14} />
            <span className="mail-file">
              {a.name} <small className="mail-muted">{formatSize(a.size)}</small>
            </span>
            <small className={`mail-avail ${status.state}`}>{describe(status, name)}</small>
            {status.state === 'local' ? (
              <button onClick={() => void open(a)}>
                <Download size={14} /> Open
              </button>
            ) : status.state === 'peer' || (status.state === 'unavailable' && status.holders.length) ? (
              <button onClick={() => void mail.download(record, a)}>
                <Download size={14} /> {status.state === 'peer' ? 'Get it' : 'Try again'}
              </button>
            ) : null}
            {preview?.hash === a.hash && <img className="mail-preview" src={preview.url} alt={a.name} />}
          </li>
        );
      })}
    </ul>
  );
}

function Composer({ mail, draft, onDone }: { mail: Mail; draft: Draft; onDone: () => void }) {
  const doc = draft.doc;
  useEffect(() => {
    mail.setOpenDraft(doc);
    return () => {
      mail.setOpenDraft(null);
      void mail.flushPending();
    };
  }, [doc]); // eslint-disable-line react-hooks/exhaustive-deps
  const writeSubject = useCallback((b: string, a: string) => mail.editText(doc, C.subject, b, a), [doc]); // eslint-disable-line react-hooks/exhaustive-deps
  const writeBody = useCallback((b: string, a: string) => mail.editText(doc, C.body, b, a), [doc]); // eslint-disable-line react-hooks/exhaustive-deps
  const [subject, setSubject] = useSharedText(draft.subject, writeSubject);
  const [body, setBody] = useSharedText(draft.body, writeBody);
  const [picking, setPicking] = useState<'contacts' | 'people' | 'files' | null>(null);
  const problems = mail.problemsFor(draft);
  const [sending, setSending] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const [note, setNote] = useState('');

  // The shell's picker answers over Mail, so this draft stays open underneath.
  const chooseFile = async () => {
    setNote('');
    try {
      const asset = await pickAsset(mail.workspace, { title: 'Attach a file' });
      if (asset) await mail.attach(doc, asset);
    } catch (e) {
      setNote((e as Error).message);
    }
  };
  const pickFile = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    if (file.size > FILE_LIMIT) {
      setNote(`“${file.name}” is ${formatSize(file.size)}. Files can be up to 8 MB.`);
      return;
    }
    setNote('');
    await mail.attachBytes(doc, new Uint8Array(await file.arrayBuffer()), file.name, file.type || guessMime(file.name));
  };
  const send = async () => {
    setSending(true);
    const id = await mail.send(draft);
    setSending(false);
    if (id) onDone();
  };
  const allPeople = pickerList(draft.to, mail.people.picked, mail.people.known, mail.people.examples);

  return (
    <div className="mail-compose">
      <h2>{draft.replyTo ? 'Reply' : 'New letter'}</h2>
      <div className="mail-field">
        <span>To</span>
        <div className="mail-chips">
          {draft.to.map((stored) => {
            const r = mail.resolve(stored);
            return (
            <span key={r.address} className={`mail-chip ${r.contact.startsWith('example:') ? 'example' : ''} ${r.stale ? 'stale' : ''}`} title={r.address}>
              {r.name}
              <small>
                {[r.cardDetail, detail(r, allPeople), r.stale && 'no longer on this contact card'].filter(Boolean).join(' · ')}
              </small>
              <button aria-label={`Remove ${r.name}`} onClick={() => void mail.removeRecipient(doc, r.address)}>
                <X size={12} />
              </button>
            </span>
            );
          })}
          <button onClick={() => setPicking(picking === 'contacts' ? null : 'contacts')}>
            <BookUser size={14} /> Choose from Contacts
          </button>
          <button onClick={() => setPicking(picking === 'people' ? null : 'people')}>
            <UserPlus size={14} /> Other
          </button>
        </div>
      </div>
      {picking === 'contacts' && (
        <div className="mail-contacts">
          <ContactPicker
            workspace={mail.workspace}
            title="Write to"
            requireAddress
            // Mail adds the person itself, so the event is not broadcast again.
            publish={false}
            onPick={(event) => {
              void mail.addContact(doc, event);
              setPicking(null);
            }}
            onCancel={() => setPicking(null)}
          />
        </div>
      )}
      {picking === 'people' && <PeoplePicker mail={mail} draft={draft} all={allPeople} close={() => setPicking(null)} />}
      <label className="mail-field">
        <span>Subject</span>
        <input value={subject} maxLength={300} onChange={(e) => setSubject(e.target.value)} />
      </label>
      <textarea aria-label="Letter" value={body} onChange={(e) => setBody(e.target.value)} placeholder="Write your letter. It saves as you type." />
      {draft.attachments.length > 0 && <AttachmentList mail={mail} record={draft} />}
      <div className="mail-row">
        <button onClick={() => fileInput.current?.click()} title="Copies the file into this device’s shared file cache, the same one Drive and Photos use">
          <Paperclip size={14} /> Attach file
        </button>
        <button onClick={() => void chooseFile()} title="Opens the Drive and Photos picker over Mail">
          <FolderOpen size={14} /> Choose from Drive/Photos
        </button>
        <button onClick={() => setPicking(picking === 'files' ? null : 'files')}>Your Drive and Photos files</button>
        <button onClick={() => void mail.attachExample(doc)}>Example file</button>
        <input ref={fileInput} type="file" hidden onChange={(e) => void pickFile(e)} />
      </div>
      {note && <p className="mail-error">{note}</p>}
      {picking === 'files' && <FilePicker mail={mail} draft={draft} close={() => setPicking(null)} />}
      {problems.length > 0 && (
        <ul className="mail-problems">
          {problems.map((p) => (
            <li key={p}>{p}</li>
          ))}
        </ul>
      )}
      <div className="mail-row">
        <button className="primary" disabled={!!problems.length || sending} onClick={() => void send()}>
          <Send size={16} /> {sending ? 'Sending…' : 'Send'}
        </button>
        <button
          onClick={async () => {
            await mail.discard(doc);
            onDone();
          }}
        >
          <Trash2 size={14} /> Discard
        </button>
        <small className="mail-muted">
          Saved as a draft on your devices. Send puts it in this device’s outbox, and it goes when the recipient is in reach.
        </small>
      </div>
    </div>
  );
}

function PeoplePicker({ mail, draft, all, close }: { mail: Mail; draft: Draft; all: Recipient[]; close: () => void }) {
  const [address, setAddress] = useState('');
  const [name, setName] = useState('');
  const [error, setError] = useState('');
  const chosen = new Set(draft.to.map((r) => r.address));
  const groups: [string, Recipient[]][] = [
    ['Chosen in Contacts', mail.people.picked],
    ['People you have written with', mail.people.known],
    ...(mail.people.examples.length ? [['Examples (not real devices)', mail.people.examples] as [string, Recipient[]]] : []),
  ];
  const add = async (r: Recipient) => {
    await mail.addRecipient(draft.doc, r);
  };
  return (
    <div className="mail-picker">
      {groups.map(([title, list]) => (
        <div key={title}>
          <h3>{title}</h3>
          {list.length ? (
            <ul>
              {list.map((r) => (
                <li key={r.address}>
                  <button disabled={chosen.has(r.address)} onClick={() => void add(r)}>
                    <strong>{r.name}</strong>
                    <small>{detail(r, all)}</small>
                  </button>
                </li>
              ))}
            </ul>
          ) : (
            <p className="mail-muted">
              {title === 'Chosen in Contacts'
                ? 'People handed over from the Contacts app appear here. Or use “Choose from Contacts”, or type an address below.'
                : 'Nobody yet.'}
            </p>
          )}
        </div>
      ))}
      <form
        className="mail-row"
        onSubmit={(e) => {
          e.preventDefault();
          try {
            void add(fromTyped(address, name));
            setAddress('');
            setName('');
            setError('');
          } catch (err) {
            setError((err as Error).message);
          }
        }}
      >
        <input placeholder="off1… device address" value={address} onChange={(e) => setAddress(e.target.value)} aria-label="Device address" />
        <input placeholder="Name" value={name} onChange={(e) => setName(e.target.value)} aria-label="Name" maxLength={120} />
        <button type="submit">Add</button>
        <button type="button" onClick={close}>
          Done
        </button>
      </form>
      {error && <p className="mail-error">{error}</p>}
    </div>
  );
}

function FilePicker({ mail, draft, close }: { mail: Mail; draft: Draft; close: () => void }) {
  const [files, setFiles] = useState<Source[] | null>(null);
  useEffect(() => {
    let active = true;
    void mail.loadFiles().then((f) => active && setFiles(f));
    return () => {
      active = false;
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const attached = useMemo(() => new Set(draft.attachments.map((a) => a.hash)), [draft.attachments]);
  // Assets handed over with `asset.selected` while Mail was open. Rare today: the
  // shell mounts one app at a time, so the files below are read directly instead.
  const offered = mail.offered.map((asset) => ({ asset, app: 'shared' as const, holders: [asset.holder] }));
  const list = [...offered, ...(files ?? [])].filter((s, i, all) => all.findIndex((x) => x.asset.hash === s.asset.hash) === i);
  return (
    <div className="mail-picker">
      <h3>Files from Drive and Photos</h3>
      {files === null ? (
        <p className="mail-muted">Looking for files…</p>
      ) : !list.length ? (
        <p className="mail-muted">No files yet. Add some in Drive or Photos, or attach a file from this computer.</p>
      ) : (
        <ul>
          {list.map((s) => (
            <li key={s.asset.hash}>
              <button disabled={attached.has(s.asset.hash)} onClick={() => void mail.attach(draft.doc, s.asset, s.holders)}>
                <strong>{s.asset.name}</strong>
                <small>
                  {s.app === 'shared' ? 'Shared from another app' : s.app === 'drive' ? 'Drive' : 'Photos'} · {formatSize(s.asset.size)}
                </small>
              </button>
            </li>
          ))}
        </ul>
      )}
      <button onClick={close}>Done</button>
    </div>
  );
}
