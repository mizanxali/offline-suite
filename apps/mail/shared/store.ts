import { documentId, type Asset } from '@suite/contracts';
import { hasDoc, listDocsByPrefix, textEdit, type Documents } from '@suite/workspace';
import {
  C,
  DRAFT_PREFIX,
  INBOX_PREFIX,
  MAX_ATTACHMENTS,
  MAX_BODY_BYTES,
  MAX_RECIPIENTS,
  MAX_SHARED_BYTES,
  MAX_SUBJECT,
  SCHEMA,
  SENT_PREFIX,
  cleanFileName,
  cleanLine,
  draftDoc,
  holderKey,
  isExample,
  newId,
  parseDraft,
  parseLetter,
  sentDoc,
  utf8Length,
  validAddress,
  type Attachment,
  type Draft,
  type Letter,
  type Recipient,
} from './schema';
import { formatSize } from './bytes';

// Portable reads and writes over `Documents`. Every function that changes a
// record flushes before returning, except text edits, which the screens flush
// on a throttle while someone types.

export const text = (value: string) => ({ kind: 'text' as const, value });
export const int = (value: number) => ({ kind: 'int' as const, value: Math.round(value) });
export const bool = (value: boolean) => ({ kind: 'bool' as const, value });
export const attachment = (a: Attachment) => ({ kind: 'attachment' as const, ...a });

export class MailError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MailError';
  }
}

// ---- Reads ------------------------------------------------------------------

async function json(data: Documents, space: string, doc: string) {
  // Reading a missing name creates an empty local copy, so check first.
  if (!(await hasDoc(data, space, doc))) return null;
  return data.docJson(space, doc);
}
export async function readDraft(data: Documents, space: string, doc: string) {
  const j = await json(data, space, doc);
  return j ? parseDraft(doc, j) : null;
}
export async function readLetter(data: Documents, space: string, doc: string) {
  const j = await json(data, space, doc);
  return j ? parseLetter(doc, j) : null;
}
export async function readRecord(data: Documents, space: string, doc: string) {
  if (doc.startsWith(DRAFT_PREFIX)) return readDraft(data, space, doc);
  if (doc.startsWith(SENT_PREFIX) || doc.startsWith(INBOX_PREFIX)) return readLetter(data, space, doc);
  return null;
}

export async function listMail(data: Documents, space: string) {
  const names = await listDocsByPrefix(data, space, 'mail.');
  const drafts: Draft[] = [];
  const letters: Letter[] = [];
  for (const doc of names) {
    const r = await readRecord(data, space, doc).catch(() => null);
    if (!r) continue;
    if ('box' in r) letters.push(r);
    else drafts.push(r);
  }
  return { drafts, letters };
}

// ---- Profile ----------------------------------------------------------------

export const PROFILE = documentId('mail', 'profile', 'v1');
/** The name shown to people you write to. Shared by the person's devices. */
export async function readName(data: Documents, space: string) {
  if (!(await hasDoc(data, space, PROFILE))) return '';
  const v = await data.mapGet(space, PROFILE, C.meta, 'name');
  return v && v.kind === 'text' ? cleanLine(v.value) : '';
}
export async function setName(data: Documents, space: string, name: string) {
  await data.mapSet(space, PROFILE, C.meta, 'v', int(SCHEMA));
  await data.mapSet(space, PROFILE, C.meta, 'name', text(cleanLine(name)));
  await data.flush(space, PROFILE);
}

// ---- Drafts -----------------------------------------------------------------

export type DraftInit = {
  to?: Recipient[];
  subject?: string;
  body?: string;
  thread?: string;
  replyTo?: string;
};

export async function createDraft(
  data: Documents,
  space: string,
  me: string,
  init: DraftInit = {},
  now = Date.now(),
) {
  const id = newId(now);
  const doc = draftDoc(id);
  await data.createDoc(space, doc);
  await data.mapSet(space, doc, C.meta, 'v', int(SCHEMA));
  await data.mapSet(space, doc, C.meta, 'created', int(now));
  await data.mapSet(space, doc, C.meta, 'edited', int(now));
  await data.mapSet(space, doc, C.meta, 'by', text(me));
  await data.mapSet(space, doc, C.meta, 'thread', text(init.thread ?? ''));
  await data.mapSet(space, doc, C.meta, 'reply_to', text(init.replyTo ?? ''));
  if (init.subject) await data.textInsert(space, doc, C.subject, 0, init.subject);
  if (init.body) await data.textInsert(space, doc, C.body, 0, init.body);
  for (const r of init.to ?? []) await putRecipient(data, space, doc, r);
  await data.flush(space, doc);
  return { id, doc };
}

type Edit = { start: number; remove: number; insert: string };
// Maps a local edit's range through a concurrent remote edit. Both ranges are
// in the coordinates of the common base text. The same rule Keep uses: at the
// remote position the local edit stays in front and never removes it.
export function rebase(local: Edit, remote: Edit) {
  const added = Array.from(remote.insert).length;
  const rEnd = remote.start + remote.remove;
  const map = (p: number) =>
    p <= remote.start ? p : p >= rEnd ? p + added - remote.remove : remote.start + added;
  const start = map(local.start);
  const end = map(local.start + local.remove);
  return { start, remove: Math.max(0, end - start) };
}

/**
 * Applies a person's edit of a draft's subject or body, made from `before`, to
 * the stored text, which may have changed on another device since. Returns
 * the merged text. Does not flush: screens flush on a throttle.
 */
export async function editDraftText(
  data: Documents,
  space: string,
  doc: string,
  field: typeof C.subject | typeof C.body,
  before: string,
  after: string,
  now = Date.now(),
) {
  if (!(await hasDoc(data, space, doc))) throw new MailError('This draft is gone.');
  const current = await data.textValue(space, doc, field);
  if (before === after) return current;
  const local = textEdit(before, after);
  const { start, remove } = current === before ? local : rebase(local, textEdit(before, current));
  const length = Array.from(current).length;
  const at = Math.min(start, length);
  const n = Math.min(remove, length - at);
  if (n > 0) await data.textDelete(space, doc, field, at, n);
  if (local.insert) await data.textInsert(space, doc, field, at, local.insert);
  await data.mapSet(space, doc, C.meta, 'edited', int(now));
  return data.textValue(space, doc, field);
}

async function putRecipient(data: Documents, space: string, doc: string, r: Recipient) {
  if (!validAddress(r.address)) throw new MailError('That is not a device address. It starts with off1.');
  await data.mapSet(space, doc, C.to, r.address, text(cleanLine(r.name) || 'Unnamed'));
  await data.mapSet(space, doc, C.contact, r.address, text(r.contact));
}
/** Adds or renames a recipient. Recipients are keyed by address, so two people with one name stay separate. */
export async function addRecipient(data: Documents, space: string, doc: string, r: Recipient) {
  const d = await readDraft(data, space, doc);
  if (!d) throw new MailError('This draft is gone.');
  if (!d.to.some((x) => x.address === r.address) && d.to.length >= MAX_RECIPIENTS)
    throw new MailError(`A letter can go to at most ${MAX_RECIPIENTS} people.`);
  await putRecipient(data, space, doc, r);
  await data.mapSet(space, doc, C.meta, 'edited', int(Date.now()));
  await data.flush(space, doc);
}
export async function removeRecipient(data: Documents, space: string, doc: string, address: string) {
  await data.mapDelete(space, doc, C.to, address);
  await data.mapDelete(space, doc, C.contact, address);
  await data.mapSet(space, doc, C.meta, 'edited', int(Date.now()));
  await data.flush(space, doc);
}

/**
 * Attaches an asset reference (from Drive, Photos or a local import). Only the
 * reference and its holder are written. The bytes stay in `workspace.files`.
 */
export async function addAttachment(
  data: Documents,
  space: string,
  doc: string,
  asset: Asset,
  holders: string[] = [],
) {
  const d = await readDraft(data, space, doc);
  if (!d) throw new MailError('This draft is gone.');
  if (!d.attachments.some((a) => a.hash === asset.hash) && d.attachments.length >= MAX_ATTACHMENTS)
    throw new MailError(`A letter can carry at most ${MAX_ATTACHMENTS} attachments.`);
  const ref: Attachment = {
    hash: asset.hash,
    size: asset.size,
    name: cleanFileName(asset.name),
    mime: asset.mime.slice(0, 100),
  };
  await data.mapSet(space, doc, C.att, asset.hash, attachment(ref));
  for (const h of new Set([asset.holder, ...holders]))
    if (h) await data.mapSet(space, doc, C.holders, holderKey(asset.hash, h), int(Date.now()));
  await data.mapSet(space, doc, C.meta, 'edited', int(Date.now()));
  await data.flush(space, doc);
}
export async function removeAttachment(data: Documents, space: string, doc: string, hash: string) {
  await data.mapDelete(space, doc, C.att, hash);
  await data.mapSet(space, doc, C.meta, 'edited', int(Date.now()));
  await data.flush(space, doc);
}
/** Records that `address` holds the bytes behind `hash` for a draft or letter. */
export async function recordHolder(
  data: Documents,
  space: string,
  doc: string,
  hash: string,
  address: string,
) {
  if (!(await hasDoc(data, space, doc))) return;
  await data.mapSet(space, doc, C.holders, holderKey(hash, address), int(Date.now()));
  await data.flush(space, doc);
}

/** Removes a draft from every device. A concurrent edit elsewhere brings it back. */
export async function discardDraft(data: Documents, space: string, doc: string) {
  if (await hasDoc(data, space, doc)) await data.removeDoc(space, doc);
}

/**
 * Plain-language reasons a draft cannot be sent yet, empty when it can.
 * `local` says whether this device holds an attachment's verified bytes.
 */
export function sendProblems(d: Draft, local: (hash: string) => boolean) {
  const out: string[] = [];
  if (!d.to.length) out.push('Add at least one recipient.');
  const examples = d.to.filter(isExample);
  if (examples.length)
    out.push(
      `${examples.map((r) => r.name).join(', ')} ${examples.length === 1 ? 'is an example' : 'are examples'}, not a real device. Remove ${examples.length === 1 ? 'it' : 'them'} to send.`,
    );
  if (Array.from(d.subject).length > MAX_SUBJECT) out.push(`Shorten the subject to ${MAX_SUBJECT} characters.`);
  const body = utf8Length(d.body);
  if (body > MAX_BODY_BYTES)
    out.push(`The letter is ${formatSize(body)}. Letters hold up to ${formatSize(MAX_BODY_BYTES)} of text.`);
  if (!d.subject.trim() && !d.body.trim() && !d.attachments.length) out.push('Write something first.');
  // Up to MAX_INLINE_BYTES travel inside the letter; the rest by reference,
  // fetched from this device, up to the file service's per-file limit.
  const large = d.attachments.filter((a) => a.size > MAX_SHARED_BYTES);
  if (large.length)
    out.push(
      `${large.map((a) => `“${a.name}”`).join(', ')} ${large.length === 1 ? 'is' : 'are'} over ${formatSize(MAX_SHARED_BYTES)}. Files up to ${formatSize(MAX_SHARED_BYTES)} can be sent.`,
    );
  const missing = d.attachments.filter((a) => !local(a.hash));
  if (missing.length)
    out.push(
      `Get ${missing.map((a) => `“${a.name}”`).join(', ')} onto this device first. Its bytes are on another device.`,
    );
  return out;
}

/**
 * Turns a draft into an immutable sent letter with a fresh ID and puts it in
 * the outbox of this device, which delivers it. The draft is removed. Returns
 * the letter ID.
 */
export async function sendDraft(
  data: Documents,
  space: string,
  me: string,
  myName: string,
  draft: Draft,
  local: (hash: string) => boolean,
  now = Date.now(),
) {
  const fresh = await readDraft(data, space, draft.doc);
  if (!fresh) throw new MailError('This draft is gone.');
  if (fresh.sent) throw new MailError('This draft was already sent.');
  const problems = sendProblems(fresh, local);
  if (problems.length) throw new MailError(problems[0]);
  const id = newId(now);
  const doc = sentDoc(id);
  await data.createDoc(space, doc);
  const m = (k: string, v: ReturnType<typeof text | typeof int>) => data.mapSet(space, doc, C.meta, k, v);
  await m('v', int(SCHEMA));
  await m('thread', text(fresh.thread || id));
  await m('reply_to', text(fresh.replyTo));
  await m('from', text(me));
  await m('from_name', text(cleanLine(myName) || 'Offline Mail user'));
  await m('subject', text(fresh.subject));
  await m('body', text(fresh.body));
  await m('sent_at', int(now));
  for (const r of fresh.to) {
    await data.mapSet(space, doc, C.to, r.address, text(r.name));
    await data.mapSet(space, doc, C.contact, r.address, text(r.contact));
    await data.mapSet(space, doc, C.tries, r.address, int(0));
  }
  for (const a of fresh.attachments) {
    await data.mapSet(space, doc, C.att, a.hash, attachment(a));
    await data.mapSet(space, doc, C.holders, holderKey(a.hash, me), int(now));
  }
  // `id` last: a reader shows the letter only once its meta names it.
  await m('id', text(id));
  await data.flush(space, doc);
  await data.mapSet(space, fresh.doc, C.meta, 'sent', text(id));
  await data.flush(space, fresh.doc);
  await data.removeDoc(space, fresh.doc);
  return id;
}

export async function markRead(data: Documents, space: string, doc: string, read = true) {
  if (!doc.startsWith(INBOX_PREFIX) || !(await hasDoc(data, space, doc))) return;
  const v = await data.mapGet(space, doc, C.state, 'read');
  if (v?.kind === 'bool' && v.value === read) return;
  await data.mapSet(space, doc, C.state, 'read', bool(read));
  await data.flush(space, doc);
}

// ---- Replies ----------------------------------------------------------------

export function replySubject(subject: string) {
  const s = subject.trim();
  return /^re:/i.test(s) ? s : `Re: ${s || '(no subject)'}`;
}
function quote(letter: Letter) {
  const when = new Date(letter.sentAt).toISOString().slice(0, 16).replace('T', ' ');
  const lines = letter.body.split('\n').map((l) => `> ${l}`);
  return `\n\nOn ${when} UTC, ${letter.fromName} wrote:\n${lines.join('\n')}`;
}
/**
 * A reply in the same thread. A received letter is answered to its sender's
 * device; a sent letter to its recipients. The quote is trimmed to fit.
 */
export function replyInit(letter: Letter, me: string): DraftInit {
  const to: Recipient[] =
    letter.box === 'inbox'
      ? [{ address: letter.from, name: letter.fromName, contact: '' }]
      : letter.to.filter((r) => r.address !== me);
  let body = quote(letter);
  while (utf8Length(body) > MAX_BODY_BYTES / 2) body = body.slice(0, Math.floor(body.length * 0.8));
  return { to, subject: replySubject(letter.subject), body, thread: letter.thread, replyTo: letter.id };
}

// ---- Folders and threads ------------------------------------------------------

export type Thread = {
  id: string;
  letters: Letter[];
  subject: string;
  latest: Letter;
  unread: number;
  hasInbox: boolean;
  people: string[];
};

const byTime = (a: Letter, b: Letter) => a.sentAt - b.sentAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0) || (a.box < b.box ? -1 : 1);

/** Groups letters by thread, oldest letter first, newest thread first. */
export function threads(letters: Letter[]): Thread[] {
  const groups = new Map<string, Letter[]>();
  for (const l of letters) groups.set(l.thread, [...(groups.get(l.thread) ?? []), l]);
  const out: Thread[] = [];
  for (const [id, list] of groups) {
    list.sort(byTime);
    const latest = list[list.length - 1];
    const people = new Set<string>();
    for (const l of list) {
      if (l.box === 'inbox') people.add(l.fromName);
      else l.to.forEach((r) => people.add(r.name));
    }
    out.push({
      id,
      letters: list,
      subject: list[0].subject || latest.subject,
      latest,
      unread: list.filter((l) => !l.read).length,
      hasInbox: list.some((l) => l.box === 'inbox'),
      people: [...people].sort(),
    });
  }
  return out.sort((a, b) => byTime(b.latest, a.latest));
}

export function undelivered(l: Letter) {
  return l.box === 'sent' && l.delivery.some((d) => d.state !== 'delivered');
}
export type Folders = {
  inbox: Thread[];
  outbox: Letter[];
  sent: Letter[];
  drafts: Draft[];
};
export function folders(drafts: Draft[], letters: Letter[]): Folders {
  const sent = letters.filter((l) => l.box === 'sent').sort((a, b) => byTime(b, a));
  return {
    inbox: threads(letters).filter((t) => t.hasInbox),
    outbox: sent.filter(undelivered),
    sent,
    drafts: drafts.filter((d) => !d.sent).sort((a, b) => b.edited - a.edited || (a.id < b.id ? 1 : -1)),
  };
}
