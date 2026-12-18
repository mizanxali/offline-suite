import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { Asset } from '@suite/contracts';
import type { Workspace } from '@suite/workspace';
import { useWorkspace } from '@suite/ui';
import { AttachmentBytes, attachableFiles, exampleFile, fromSelected, importBytes, type Source } from './attachments';
import { listContactChoices, type ContactChoice } from '../../contacts/shared/export';
import { PREFIX as CONTACTS_PREFIX } from '../../contacts/shared/schema';
import { EXAMPLE_CONTACTS, cardsByAddress, correspondents, fromContact, resolveRecipient, senderName } from './people';
import { Postman } from './postman';
import { C, PREFIX, type Attachment, type Draft, type Letter, type Recipient } from './schema';
import {
  PROFILE,
  MailError,
  addAttachment,
  addRecipient,
  createDraft,
  discardDraft,
  editDraftText,
  folders,
  markRead,
  readName,
  readRecord,
  recordHolder,
  removeAttachment,
  removeRecipient,
  replyInit,
  sendDraft,
  sendProblems,
  setName,
  threads,
  listMail,
  type DraftInit,
} from './store';

// React state shared by the web and iPhone screens. Uses only React, so it
// runs under React DOM and React Native alike.

const FLUSH_MS = 500;

export function useMail(w: Workspace, space: string) {
  const net = useWorkspace(w);
  const me = net.address;
  const [drafts, setDrafts] = useState<ReadonlyMap<string, Draft>>(new Map());
  const [letters, setLetters] = useState<ReadonlyMap<string, Letter>>(new Map());
  const [name, setNameState] = useState('');
  const [ready, setReady] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  // Drafts removed elsewhere while open here, so the editor can say why it closed.
  const [gone, setGone] = useState<string | null>(null);
  // `contacts.selected` and `asset.selected` events seen while Mail is open.
  const [picked, setPicked] = useState<Recipient[]>([]);
  const [offered, setOffered] = useState<Asset[]>([]);
  // Contact cards, read through Contacts' published reader. Never written.
  const [contacts, setContacts] = useState<ContactChoice[]>([]);
  const alive = useRef(true);
  const openDraft = useRef<string | null>(null);
  const latest = useRef({ drafts, letters });
  latest.current = { drafts, letters };

  const put = useCallback((doc: string, record: Draft | Letter | null) => {
    if (!alive.current) return;
    const isLetter = !doc.startsWith('mail.draft.');
    const set = isLetter ? setLetters : setDrafts;
    set((prev: ReadonlyMap<string, any>) => {
      const next = new Map(prev);
      if (record && !(!isLetter && (record as Draft).sent)) next.set(doc, record);
      else next.delete(doc);
      return next;
    });
  }, []);

  const refresh = useCallback(
    async (doc: string) => {
      if (doc === PROFILE) {
        const n = await readName(w.data, space).catch(() => '');
        if (alive.current) setNameState(n);
        return;
      }
      try {
        put(doc, (await readRecord(w.data, space, doc)) as Draft | Letter | null);
      } catch {
        // A removed name refuses reads.
        put(doc, null);
      }
    },
    [w, space, put],
  );
  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;

  const report = useCallback(
    (e: unknown, fallback: string) => {
      const message = e instanceof MailError ? e.message : fallback;
      if (alive.current) setProblem(message);
    },
    [],
  );

  const bytes = useMemo(
    () =>
      new AttachmentBytes(w, space, {
        // Record this device as a holder wherever the hash is referenced, so
        // the person's other devices can fetch it from here.
        onSaved: (hash) => {
          const me = w.snapshot().address;
          const { drafts, letters } = latest.current;
          for (const r of [...drafts.values(), ...letters.values()])
            if (r.attachments.some((a) => a.hash === hash) && !r.holders[hash]?.includes(me))
              void recordHolder(w.data, space, r.doc, hash, me).then(() => refreshRef.current(r.doc)).catch(() => undefined);
        },
      }),
    [w, space],
  );
  const bytesVersion = useSyncExternalStore(bytes.subscribe, bytes.getVersion);

  const postman = useMemo(
    () =>
      new Postman(w, space, {
        onChange: (doc) => void refreshRef.current(doc),
        onProblem: (m) => w.report(m),
      }),
    [w, space],
  );

  // Text edits flush on a throttle, about twice a second.
  const pending = useRef(new Set<string>());
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const flushPending = useCallback(async () => {
    clearTimeout(timer.current);
    timer.current = undefined;
    const docs = [...pending.current];
    pending.current.clear();
    for (const doc of docs) await w.data.flush(space, doc).catch(() => w.report('Could not save a draft.'));
  }, [w, space]);
  const flushSoon = useCallback(
    (doc: string) => {
      pending.current.add(doc);
      timer.current ??= setTimeout(() => void flushPending(), FLUSH_MS);
    },
    [flushPending],
  );

  useEffect(() => {
    alive.current = true;
    bytes.start();
    postman.start();
    let version = 0;
    const loadAll = async () => {
      const n = ++version;
      try {
        const [all, who] = await Promise.all([listMail(w.data, space), readName(w.data, space)]);
        if (!alive.current || n !== version) return;
        setDrafts(new Map(all.drafts.filter((d) => !d.sent).map((d) => [d.doc, d])));
        setLetters(new Map(all.letters.map((l) => [l.doc, l])));
        setNameState(who);
        setReady(true);
      } catch {
        if (alive.current) w.report('Could not read your mail.');
      }
    };
    const off = w.onEvent((e) => {
      if (e.space_id !== space || typeof e.doc_id !== 'string' || !e.doc_id.startsWith(PREFIX)) return;
      const doc = e.doc_id;
      if (e.type === 'data_changed') void refresh(doc);
      else if (e.type === 'data_doc_removed') {
        pending.current.delete(doc);
        put(doc, null);
        if (e.by === 'peer' && doc === openDraft.current) setGone(doc);
      }
    });
    const offIntegration = w.onIntegration((event) => {
      const person = fromContact(event);
      if (person) {
        setPicked((list) => [person, ...list.filter((r) => r.address !== person.address)].slice(0, 20));
        const doc = openDraft.current;
        if (doc)
          void addRecipient(w.data, space, doc, person)
            .then(() => refreshRef.current(doc))
            .catch((e) => report(e, 'Could not add that person.'));
      }
      const asset = fromSelected(event);
      if (asset) {
        setOffered((list) => [asset, ...list.filter((a) => a.hash !== asset.hash)].slice(0, 20));
        const doc = openDraft.current;
        if (doc)
          void addAttachment(w.data, space, doc, asset)
            .then(() => refreshRef.current(doc))
            .catch((e) => report(e, 'Could not attach that file.'));
      }
    });
    let cardVersion = 0;
    const loadCards = async () => {
      const n = ++cardVersion;
      const list = await listContactChoices(w.data, space).catch(() => null);
      if (list && alive.current && n === cardVersion) setContacts(list);
    };
    const offCards = w.onEvent((e) => {
      if (
        e.space_id === space &&
        typeof e.doc_id === 'string' &&
        e.doc_id.startsWith(CONTACTS_PREFIX) &&
        (e.type === 'data_changed' || e.type === 'data_doc_removed')
      )
        void loadCards();
    });
    void loadAll();
    void loadCards();
    return () => {
      alive.current = false;
      offCards();
      off();
      offIntegration();
      postman.stop();
      bytes.stop();
      void flushPending();
    };
  }, [w, space, refresh, put, report, postman, bytes, flushPending]);

  // Look in this device's cache once for every attachment it has not claimed.
  useEffect(() => {
    let active = true;
    void (async () => {
      for (const r of [...drafts.values(), ...letters.values()])
        for (const a of r.attachments) {
          if (!active) return;
          const claimed = r.holders[a.hash]?.includes(me);
          if ((await bytes.check(a)) && !claimed) await recordHolder(w.data, space, r.doc, a.hash, me).catch(() => undefined);
        }
    })();
    return () => {
      active = false;
    };
  }, [drafts, letters, bytes, w, space, me]);

  const draftList = useMemo(() => [...drafts.values()], [drafts]);
  const letterList = useMemo(() => [...letters.values()], [letters]);
  const view = useMemo(() => folders(draftList, letterList), [draftList, letterList]);
  const threadList = useMemo(() => threads(letterList), [letterList]);
  const byAddress = useMemo(() => cardsByAddress(contacts), [contacts]);
  // People already written with, named from their card when one lists them.
  const known = useMemo(
    () => correspondents(letterList, me).map((r) => resolveRecipient(r, contacts)),
    [letterList, me, contacts],
  );
  const withAddress = contacts.some((c) => c.addresses.length > 0);

  const act = useCallback(
    async <T>(doc: string | null, fn: () => Promise<T>, fallback: string) => {
      try {
        setProblem(null);
        const out = await fn();
        if (doc) await refresh(doc);
        return out;
      } catch (e) {
        report(e, fallback);
        return undefined;
      }
    },
    [refresh, report],
  );

  const local = useCallback((hash: string) => bytes.isLocal(hash), [bytes, bytesVersion]);

  return {
    workspace: w,
    me,
    net,
    ready,
    name,
    problem,
    clearProblem: () => setProblem(null),
    gone,
    clearGone: () => setGone(null),
    folders: view,
    threads: threadList,
    thread: (id: string) => threadList.find((t) => t.id === id) ?? null,
    draft: (doc: string | null) => (doc ? drafts.get(doc) ?? null : null),
    letter: (doc: string | null) => (doc ? letters.get(doc) ?? null : null),
    // Examples are a labelled preview until some contact card has a device address.
    people: { examples: withAddress ? [] : EXAMPLE_CONTACTS, picked, known },
    contacts,
    hasContacts: withAddress,
    /** A stored recipient with its card's current name and whether the card still lists the address. */
    resolve: (r: Recipient) => resolveRecipient(r, contacts),
    /** Who a received letter is from: the card that lists the sender's device, else their claim. */
    sender: (l: Letter) => senderName(l.from, l.fromName, byAddress),
    /** Adds the person chosen in Contacts' picker, keyed by address and contact ID. */
    addContact: (doc: string, event: Parameters<typeof fromContact>[0]) => {
      const r = fromContact(event);
      if (!r) {
        setProblem('That contact has no device address Mail can write to.');
        return Promise.resolve(undefined);
      }
      return act(doc, () => addRecipient(w.data, space, doc, r), 'Could not add that person.');
    },
    offered,
    bytes,
    bytesVersion,
    local,
    /** Tells Mail which draft is on screen, so a picked contact or file goes into it. */
    setOpenDraft: (doc: string | null) => {
      openDraft.current = doc;
    },
    saveName: (n: string) => act(PROFILE, () => setName(w.data, space, n), 'Could not save your name.'),
    newDraft: (init?: DraftInit) =>
      act(null, async () => {
        const { doc } = await createDraft(w.data, space, me, init);
        await refresh(doc);
        return doc;
      }, 'Could not start a letter.'),
    reply: (letter: Letter) =>
      act(null, async () => {
        const { doc } = await createDraft(w.data, space, me, replyInit(letter, me));
        await refresh(doc);
        return doc;
      }, 'Could not start a reply.'),
    editText: async (doc: string, field: typeof C.subject | typeof C.body, before: string, after: string) => {
      try {
        const merged = await editDraftText(w.data, space, doc, field, before, after);
        flushSoon(doc);
        return merged;
      } catch (e) {
        report(e, 'Could not save the draft.');
        return undefined;
      }
    },
    flushPending,
    addRecipient: (doc: string, r: Recipient) => act(doc, () => addRecipient(w.data, space, doc, r), 'Could not add that person.'),
    removeRecipient: (doc: string, address: string) =>
      act(doc, () => removeRecipient(w.data, space, doc, address), 'Could not remove that person.'),
    attach: (doc: string, asset: Asset, holders: string[] = []) =>
      act(doc, () => addAttachment(w.data, space, doc, asset, holders), 'Could not attach that file.'),
    attachBytes: (doc: string, data: Uint8Array, fileName: string, mime: string) =>
      act(doc, async () => {
        const asset = await importBytes(w, data, fileName, mime);
        bytes.markLocal(asset.hash);
        await addAttachment(w.data, space, doc, asset);
      }, 'Could not attach that file. Files can be up to 8 MB, and a letter carries up to 160 KB.'),
    attachExample: (doc: string) => {
      const f = exampleFile();
      return act(doc, async () => {
        const asset = await importBytes(w, f.bytes, f.name, f.mime);
        bytes.markLocal(asset.hash);
        await addAttachment(w.data, space, doc, asset);
      }, 'Could not attach the example file.');
    },
    detach: (doc: string, hash: string) => act(doc, () => removeAttachment(w.data, space, doc, hash), 'Could not remove that file.'),
    loadFiles: (): Promise<Source[]> => attachableFiles(w.data, space, w.snapshot()).catch(() => []),
    discard: (doc: string) =>
      act(null, async () => {
        pending.current.delete(doc);
        await discardDraft(w.data, space, doc);
        put(doc, null);
      }, 'Could not discard the draft.'),
    problemsFor: (d: Draft) => sendProblems(d, (h) => bytes.isLocal(h)),
    send: (d: Draft) =>
      act(null, async () => {
        await flushPending();
        const id = await sendDraft(w.data, space, me, name, d, (h) => bytes.isLocal(h));
        put(d.doc, null);
        await refresh(`mail.sent.${id}`);
        void postman.retry(id);
        return id;
      }, 'Could not send the letter. It is still in Drafts.'),
    retry: (letter: Letter) => act(letter.doc, () => postman.retry(letter.id), 'Could not retry.'),
    markRead: (letter: Letter) => {
      if (letter.box === 'inbox' && !letter.read)
        void markRead(w.data, space, letter.doc).then(() => refresh(letter.doc)).catch(() => undefined);
    },
    download: (record: Draft | Letter, a: Attachment) =>
      bytes.download(a, record.holders[a.hash] ?? []).catch((e) => setProblem((e as Error).message)),
    readBytes: (a: Attachment) => bytes.read(a),
  };
}
export type Mail = ReturnType<typeof useMail>;

// A controlled text field over a shared text collection. Each keystroke is
// applied as an edit from what the person last saw, in order, and merged with
// changes from other devices. `value` is the latest stored text.
export function useSharedText(value: string, write: (before: string, after: string) => Promise<string | undefined>) {
  const [draft, setDraft] = useState(value);
  const shown = useRef(value);
  const busy = useRef(0);
  const queue = useRef<Promise<unknown>>(Promise.resolve());
  useEffect(() => {
    if (!busy.current && value !== shown.current) {
      shown.current = value;
      setDraft(value);
    }
  }, [value]);
  const change = useCallback(
    (next: string) => {
      const before = shown.current;
      if (before === next) return;
      shown.current = next;
      setDraft(next);
      busy.current++;
      queue.current = queue.current
        .then(() => write(before, next))
        .catch(() => undefined)
        .then((merged) => {
          busy.current--;
          if (!busy.current && merged !== undefined && merged !== shown.current) {
            shown.current = merged;
            setDraft(merged);
          }
        });
    },
    [write],
  );
  return [draft, change] as const;
}

/** Plain-language connection state for the header. */
export function syncLabel(s: { address: string; devices: string[]; nearby: string[] }) {
  const others = s.devices.filter((d) => d !== s.address);
  const near = others.filter((d) => s.nearby.includes(d)).length;
  if (!others.length) return 'Saved on this device';
  if (near) return near === 1 ? 'Syncing with 1 of your devices' : `Syncing with ${near} of your devices`;
  return 'Offline · history syncs when your devices reconnect';
}

/** Words for a sent letter's delivery to one recipient. */
export function deliveryLabel(state: string, sender: string, me: string, name: (a: string) => string) {
  const where = sender === me ? '' : ` (sending from ${name(sender)})`;
  switch (state) {
    case 'delivered':
      return 'Delivered';
    case 'reached':
      return `Reached their device, waiting for their Mail to confirm${where}`;
    case 'sending':
      return `In the outbox, waiting for them to be in reach${where}`;
    case 'failed':
      return `Not delivered yet${where}`;
    default:
      return `Queued${where}`;
  }
}

export function formatTime(ms: number, now = Date.now()) {
  if (!ms) return '';
  const d = new Date(ms);
  const sameDay = new Date(now).toDateString() === d.toDateString();
  const pad = (n: number) => String(n).padStart(2, '0');
  const time = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  if (sameDay) return time;
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  return `${d.getDate()} ${months[d.getMonth()]} ${time}`;
}
