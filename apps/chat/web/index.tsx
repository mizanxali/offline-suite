import { AppTitle } from '@suite/ui/web';
import { useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import {
  ArrowLeft,
  BookUser,
  Check,
  CheckCheck,
  CircleAlert,
  Clock,
  Copy,
  MessagesSquare,
  MessageSquarePlus,
  Reply,
  Send,
  Trash2,
  Users,
  X,
} from 'lucide-react';
import type { AppProps, Workspace } from '@suite/workspace';
import ContactPicker from '../../contacts/web/ContactPicker';
import { useWorkspace } from '@suite/ui';
import { shortAddress } from '../shared/contacts';
import { MAX_TEXT, isAddress } from '../shared/protocol';
import { conversationTitle, type Conversation, type Member, type Message } from '../shared/schema';
import type { ChatStore } from '../shared/store';
import { deliveryLabel, preview, timeLabel, typingLine, useChatStore, useDraft, useSelection } from '../shared/useChat';
import './chat.css';

export default function ChatApp({ workspace }: AppProps) {
  const state = useWorkspace(workspace);
  const { store } = useChatStore(workspace);
  const [conv, select] = useSelection(store);
  const [composing, setComposing] = useState(false);
  if (!store)
    return (
      <div className="chat-app">
        <AppTitle id="chat" />
        <p className="ch-muted">Opening your conversations…</p>
      </div>
    );
  const open = (id: string | null) => {
    if (id) select(id);
    setComposing(false);
  };
  return (
    <div className="chat-app">
      <div className="ch-head">
        <AppTitle id="chat" />
        <small>
          {state.nearby.length
            ? `${state.nearby.length} ${state.nearby.length === 1 ? 'device' : 'devices'} in reach`
            : 'No devices in reach · messages wait and send later'}
        </small>
        <button className="primary" onClick={() => setComposing(true)}>
          <MessageSquarePlus size={16} /> New chat
        </button>
      </div>
      {!state.space && (
        <p className="ch-note">
          This device has no personal workspace yet. Chat still works: conversations are kept on this device only.
        </p>
      )}
      <div className={`ch-body ${conv || composing ? 'ch-open' : ''}`}>
        <aside className="ch-side">
          <ConversationList store={store} selected={conv?.id ?? null} pick={open} />
          <MyAddress address={state.address} />
        </aside>
        <section className="ch-main">
          {composing ? (
            <NewChat w={workspace} store={store} done={open} cancel={() => setComposing(false)} />
          ) : conv ? (
            <Thread key={conv.id} store={store} conv={conv} back={() => select(null)} />
          ) : (
            <div className="ch-empty app-empty">
              <MessagesSquare aria-hidden />
              <p>
                Pick a conversation or start a new one. Messages are encrypted end to end and travel directly between
                devices, with no internet.
              </p>
            </div>
          )}
        </section>
      </div>
    </div>
  );
}

function ConversationList({ store, selected, pick }: { store: ChatStore; selected: string | null; pick: (id: string) => void }) {
  if (!store.conversations.length) return <p className="ch-muted ch-pad">No conversations yet.</p>;
  return (
    <ul className="ch-convs" aria-label="Conversations">
      {store.conversations.map((c) => {
        const unread = store.unread(c);
        const typing = typingLine(store, c);
        return (
          <li key={c.id}>
            <button className={c.id === selected ? 'on' : ''} onClick={() => pick(c.id)}>
              <span className="ch-avatar" aria-hidden>
                {c.kind === 'group' ? <Users size={16} /> : initials(conversationTitle(c, (m) => m.name))}
              </span>
              <span className="ch-conv-text">
                <span className="ch-conv-top">
                  <strong>{conversationTitle(c, (m) => store.label(m.address))}</strong>
                  {c.messages.length > 0 && <time>{timeLabel(c.messages[c.messages.length - 1].at)}</time>}
                </span>
                <span className="ch-conv-sub">
                  <span className={typing ? 'ch-typing' : ''}>{typing ?? preview(c)}</span>
                  {unread > 0 && <span className="ch-badge" aria-label={`${unread} unread`}>{unread}</span>}
                </span>
              </span>
            </button>
          </li>
        );
      })}
    </ul>
  );
}

function MyAddress({ address }: { address: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(t);
  }, [copied]);
  return (
    <div className="ch-me">
      <small>Your chat address</small>
      <code title={address}>{shortAddress(address)}</code>
      <button
        className="plain"
        onClick={() =>
          navigator.clipboard
            ?.writeText(address)
            .then(() => setCopied(true))
            .catch(() => undefined)
        }
      >
        <Copy size={14} /> {copied ? 'Copied' : 'Copy'}
      </button>
    </div>
  );
}

function initials(name: string) {
  const parts = name.replace(/·.*$/, '').trim().split(/\s+/);
  return ((parts[0]?.[0] ?? '?') + (parts.length > 1 ? (parts[parts.length - 1][0] ?? '') : '')).toUpperCase();
}

function NewChat({
  w,
  store,
  done,
  cancel,
}: {
  w: Workspace;
  store: ChatStore;
  done: (id: string | null) => void;
  cancel: () => void;
}) {
  const [group, setGroup] = useState(false);
  const [picking, setPicking] = useState(false);
  // People picked from Contacts for a group, before the group exists.
  const [added, setAdded] = useState<Member[]>([]);
  const known = store.people();
  const people = [
    ...known,
    ...added.filter((m) => !known.some((k) => k.address === m.address)).map((m) => ({ ...m, label: m.name })),
  ];
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [title, setTitle] = useState('');
  const [name, setName] = useState('');
  const [address, setAddress] = useState('');
  const trimmed = address.trim();
  const addressProblem =
    !trimmed ? null : trimmed === store.me ? 'That is this device.' : !isAddress(trimmed) ? 'Not a chat address. It starts with off1.' : null;

  const start = async (p: Member) => done(await store.openDirect(p));
  const manual = async (e: FormEvent) => {
    e.preventDefault();
    if (!trimmed || addressProblem) return;
    done(await store.openDirect({ address: trimmed, name }));
  };
  const makeGroup = async () => {
    const members = people.filter((p) => picked.has(p.address));
    done(await store.createGroup(title, members));
  };
  if (picking)
    return (
      <div className="ch-new ch-picking">
        <ContactPicker
          workspace={w}
          title={group ? 'Add to group' : 'Message a contact'}
          requireAddress
          publish={false}
          onCancel={() => setPicking(false)}
          onPick={(e) => {
            const person: Member = { address: e.address, name: e.displayName, contactId: e.id };
            if (e.address === store.me) return;
            if (!group) return void store.openDirect(person).then(done);
            setAdded([...added.filter((m) => m.address !== e.address), person]);
            setPicked(new Set([...picked, e.address]));
            setPicking(false);
          }}
        />
      </div>
    );
  return (
    <div className="ch-new">
      <div className="ch-thread-head">
        <button className="plain" onClick={cancel} aria-label="Cancel">
          <ArrowLeft size={18} />
        </button>
        <h2>{group ? 'New group' : 'New chat'}</h2>
        <button className="ch-push" onClick={() => setGroup(!group)}>
          <Users size={16} /> {group ? 'Direct chat' : 'Group'}
        </button>
      </div>
      <button className="primary ch-from-contacts" onClick={() => setPicking(true)}>
        <BookUser size={16} /> {group ? 'Add from Contacts' : 'Choose from Contacts'}
      </button>
      {people.length > 0 && <h3>{group ? 'Pick at least two people' : 'Recent'}</h3>}
      {group && (
        <input
          className="ch-input"
          placeholder="Group name (optional)"
          maxLength={80}
          value={title}
          onChange={(e) => setTitle(e.target.value)}
        />
      )}
      <ul className="ch-people">
        {people.map((p) => (
          <li key={p.address}>
            {group ? (
              <label className={p.example ? 'ch-disabled' : ''}>
                <input
                  type="checkbox"
                  disabled={p.example}
                  checked={picked.has(p.address)}
                  onChange={(e) => {
                    const next = new Set(picked);
                    if (e.target.checked) next.add(p.address);
                    else next.delete(p.address);
                    setPicked(next);
                  }}
                />
                <Person p={p} />
              </label>
            ) : (
              <button onClick={() => void start(p)}>
                <Person p={p} />
              </button>
            )}
          </li>
        ))}
      </ul>
      {group ? (
        <button className="primary" disabled={picked.size < 2} onClick={() => void makeGroup()}>
          Create group with {picked.size} {picked.size === 1 ? 'person' : 'people'}
        </button>
      ) : (
        <form className="ch-manual" onSubmit={manual}>
          <h3>Message an address</h3>
          <input className="ch-input" placeholder="Name" maxLength={80} value={name} onChange={(e) => setName(e.target.value)} />
          <input
            className="ch-input"
            placeholder="off1…"
            spellCheck={false}
            autoCapitalize="off"
            value={address}
            onChange={(e) => setAddress(e.target.value)}
            aria-invalid={!!addressProblem}
          />
          {addressProblem && <small className="ch-error">{addressProblem}</small>}
          <button className="primary" type="submit" disabled={!trimmed || !!addressProblem}>
            Start chat
          </button>
        </form>
      )}
    </div>
  );
}

function Person({ p }: { p: Member & { label: string } }) {
  return (
    <span className="ch-person">
      <span className="ch-avatar" aria-hidden>
        {initials(p.name)}
      </span>
      <span>
        <strong>{p.label}</strong>
        <small>
          {p.example ? 'Example · ' : p.contactId ? 'Contact · ' : ''}
          <code>{shortAddress(p.address)}</code>
        </small>
      </span>
    </span>
  );
}

function Thread({ store, conv, back }: { store: ChatStore; conv: Conversation; back: () => void }) {
  const { draft, setDraft, send } = useDraft(store, conv);
  const [replyTo, setReplyTo] = useState<string | null>(null);
  const list = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const label = (m: Member) => store.label(m.address);
  const title = conversationTitle(conv, label);
  const typing = typingLine(store, conv);
  const count = conv.messages.length;
  const unread = store.unread(conv);

  // Keep the newest message in view.
  useEffect(() => {
    const el = list.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [count, typing]);

  // Mark read while the conversation is on screen and the window is visible.
  useEffect(() => {
    const mark = () => {
      if (document.visibilityState === 'visible' && unread) void store.markRead(conv.id);
    };
    mark();
    document.addEventListener('visibilitychange', mark);
    return () => document.removeEventListener('visibilitychange', mark);
  }, [store, conv.id, unread]);

  // Tell the other side typing stopped when leaving the conversation.
  useEffect(() => () => store.typing(conv.id, ''), [store, conv.id]);

  const submit = async () => {
    if (await send(replyTo ?? undefined)) setReplyTo(null);
    input.current?.focus();
  };
  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void submit();
    }
    if (e.key === 'Escape') setReplyTo(null);
  };
  const quoted = store.message(replyTo ?? undefined);
  const subtitle = conv.example
    ? 'Example contact · nothing is sent'
    : conv.kind === 'group'
      ? conv.members.map(label).join(', ')
      : `${shortAddress(conv.members[0]?.address ?? '')} · ${store.reachable(conv) ? 'in reach' : 'not in reach, messages wait'}`;
  const tooLong = Array.from(draft).length > MAX_TEXT;

  return (
    <div className="ch-thread">
      <div className="ch-thread-head">
        <button className="plain ch-back" onClick={back} aria-label="Back to conversations">
          <ArrowLeft size={18} />
        </button>
        <div className="ch-thread-title">
          <h2>{title}</h2>
          <small>{subtitle}</small>
        </div>
        <button
          className="plain ch-push"
          title="Delete conversation from this device"
          aria-label="Delete conversation from this device"
          onClick={() => {
            if (confirm(`Delete the conversation with ${title} from this device? The other side keeps its copy.`))
              void store.deleteConversation(conv.id).then(back);
          }}
        >
          <Trash2 size={16} />
        </button>
      </div>
      <div className="ch-messages" ref={list} aria-live="polite">
        {conv.messages.length === 0 && <p className="ch-muted ch-center">Say hello. Nothing has been sent yet.</p>}
        {conv.messages.map((m, i) => (
          <Bubble
            key={m.id}
            store={store}
            m={m}
            group={conv.kind === 'group'}
            showSender={conv.kind === 'group' && !m.mine && conv.messages[i - 1]?.from !== m.from}
            reply={() => {
              setReplyTo(m.id);
              input.current?.focus();
            }}
          />
        ))}
        {typing && <p className="ch-typing ch-typing-line">{typing}</p>}
      </div>
      {quoted && (
        <div className="ch-replying">
          <Reply size={14} />
          <span>
            Replying to {quoted.mine ? 'yourself' : store.label(quoted.from)}: {quoted.text.slice(0, 120)}
          </span>
          <button className="plain" onClick={() => setReplyTo(null)} aria-label="Cancel reply">
            <X size={14} />
          </button>
        </div>
      )}
      <div className="ch-compose">
        <textarea
          ref={input}
          aria-label="Message"
          placeholder={conv.example ? 'Example contacts cannot receive messages' : 'Message'}
          disabled={conv.example}
          rows={1}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={onKey}
          onBlur={() => store.typing(conv.id, '')}
        />
        <button
          className="primary"
          aria-label="Send"
          disabled={conv.example || !draft.trim() || tooLong}
          onClick={() => void submit()}
        >
          <Send size={16} />
        </button>
      </div>
      {tooLong && <small className="ch-error">Messages can be up to {MAX_TEXT} characters.</small>}
    </div>
  );
}

function Bubble({
  store,
  m,
  group,
  showSender,
  reply,
}: {
  store: ChatStore;
  m: Message;
  group: boolean;
  showSender: boolean;
  reply: () => void;
}) {
  const quoted = store.message(m.re);
  const d = deliveryLabel(m);
  const perRecipient = useMemo(
    () =>
      group && m.mine
        ? Object.entries(m.out)
            .map(([a, x]) => `${store.label(a)}: ${x.s}`)
            .join('\n')
        : undefined,
    [group, m, store],
  );
  return (
    <div className={`ch-row ${m.mine ? 'mine' : ''}`}>
      <div className="ch-bubble">
        {showSender && <strong className="ch-sender">{store.label(m.from)}</strong>}
        {m.re && (
          <blockquote>
            {quoted ? (
              <>
                <b>{quoted.mine ? 'You' : store.label(quoted.from)}</b> {quoted.text.slice(0, 140)}
              </>
            ) : (
              'A message not on this device'
            )}
          </blockquote>
        )}
        <p>{m.text}</p>
        <span className="ch-meta">
          <time dateTime={new Date(m.at).toISOString()}>{timeLabel(m.at)}</time>
          {d &&
            (d.state === 'failed' ? (
              <button className="ch-retry" onClick={() => void store.retry(m.id)} title={perRecipient}>
                <CircleAlert size={13} /> Retry
              </button>
            ) : (
              <span className={`ch-state ch-${d.state}`} title={perRecipient ?? d.text} aria-label={d.text}>
                {d.state === 'queued' ? <Clock size={13} /> : d.state === 'sent' ? <Check size={13} /> : <CheckCheck size={13} />}
              </span>
            ))}
        </span>
      </div>
      <button className="plain ch-reply" onClick={reply} aria-label="Reply" title="Reply">
        <Reply size={14} />
      </button>
    </div>
  );
}
