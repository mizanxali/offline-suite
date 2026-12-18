import { documentId, inboxPolicies, type Asset } from '@suite/contracts';

// Document layout and wire format for Offline Mail, schema version 1.
//
// Three kinds of document live in the person's own personal space. Delivery to
// another person goes over an encrypted SDK message (see `Letter wire format`
// below), never through a shared document, so the recipient's mail lands in
// the recipient's own space and the sender's history stays in the sender's.
//
// mail.draft.<id>         one per draft, edited on any of the person's devices
//   map  meta        v (int 1), created / edited (int ms), by (text address),
//                    thread (text letter ID, '' for a new thread),
//                    reply_to (text letter ID or ''), sent (text letter ID once sent)
//   text subject     collaborative
//   text body        collaborative
//   map  to          <address> -> text display name
//   map  to_contact  <address> -> text Contacts ID ('' when typed by hand,
//                    'example:<id>' for a labelled example)
//   map  att         <hash> -> attachment { hash, size, name, mime }
//   map  holders     <hash>@<address> -> int ms, a device that holds the bytes
//
// mail.sent.<letterId>    the sender's history copy, written once on Send
//   map  meta        v, id, thread, reply_to, from (the sending device),
//                    from_name, subject, body, sent_at (int ms)
//   map  to / to_contact / att / holders   as in a draft, frozen
//   map  tries       <address> -> int, delivery attempts by the sending device
//   map  last_try    <address> -> int ms
//   map  reached     <address> -> int ms, the SDK confirmed the recipient's
//                    device acknowledged a copy (transport level only)
//   map  delivered   <address> -> int ms, the recipient's Mail stored it and
//                    sent a receipt. Sticky: nothing clears it
//   map  error       <address> -> text, the last failure ('' after a new try)
//
// mail.inbox.<letterId>   a received letter, written once by the device that
//                         received it, then copied to the person's other devices
//   map  meta        v, id, thread, reply_to, from (authenticated sender
//                    address), from_name (their claim, display only), subject,
//                    body, sent_at, received_at (int ms), received_by (address)
//   map  to / att / holders  as above. holders names the receiving device
//   map  state       read (bool), LWW
//
// Every independently written value has its own key, so a read flag, a
// receipt and a retry never overwrite each other. A letter's ID is chosen once
// on Send and never changes: the recipient stores one inbox document per ID,
// so any number of retried sends produce one letter.
export const SCHEMA = 1;
export const APP = 'mail';
export const PREFIX = 'mail.';
export const DRAFT_PREFIX = 'mail.draft.';
export const SENT_PREFIX = 'mail.sent.';
export const INBOX_PREFIX = 'mail.inbox.';

/** Subject limit, in characters. */
export const MAX_SUBJECT = 300;
/** Body limit in UTF-8 bytes, so a letter document stays well under the 32 KiB group snapshot limit. */
export const MAX_BODY_BYTES = 16 * 1024;
export const MAX_RECIPIENTS = 20;
export const MAX_ATTACHMENTS = 10;
/**
 * Attachments to another person travel inside the letter's encrypted message,
 * which the SDK caps at 256 KiB. Base64 grows bytes by a third, so the bytes of
 * inline attachments together stay under 160 KiB. The rest travel by
 * reference and are fetched from the sending device (`inlineHashes`).
 */
export const MAX_INLINE_BYTES = 160 * 1024;
/** Largest attachment sent by reference: the shared file service's per-file limit. */
export const MAX_SHARED_BYTES = 8 * 1024 * 1024;
/** The SDK refuses message content over 256 KiB. Leave headroom for the envelope. */
export const MAX_WIRE_BYTES = 250 * 1024;
/**
 * Mail's opt-in to the workspace inbox: letters and receipts that reach this
 * device while Mail is closed are held on the device (at most 100, 4 MiB) and
 * replayed when Mail opens. `hello` is live only.
 */
export const MAIL_INBOX = inboxPolicies.mail;
export const MAX_NAME = 120;

export const C = {
  meta: 'meta',
  subject: 'subject',
  body: 'body',
  to: 'to',
  contact: 'to_contact',
  att: 'att',
  holders: 'holders',
  tries: 'tries',
  lastTry: 'last_try',
  reached: 'reached',
  delivered: 'delivered',
  error: 'error',
  state: 'state',
} as const;

export const draftDoc = (id: string) => documentId('mail', 'draft', id);
export const sentDoc = (id: string) => documentId('mail', 'sent', id);
export const inboxDoc = (id: string) => documentId('mail', 'inbox', id);
export const idOf = (doc: string, prefix: string) =>
  doc.startsWith(prefix) && doc.length > prefix.length ? doc.slice(prefix.length) : null;

// IDs only need to be unique and stable. Hermes lacks crypto.randomUUID.
export function newId(now = Date.now()) {
  const rand = Array.from({ length: 10 }, () => Math.floor(Math.random() * 36).toString(36));
  return now.toString(36) + '-' + rand.join('');
}
const ID = /^[0-9a-z][0-9a-z-]{5,39}$/;
export const validId = (id: unknown): id is string => typeof id === 'string' && ID.test(id);
const HASH = /^[0-9a-f]{64}$/;
export const validHash = (h: unknown): h is string => typeof h === 'string' && HASH.test(h);
// Device addresses are `off1…` strings of lowercase letters and digits.
const ADDRESS = /^off1[0-9a-z]{20,120}$/;
export const validAddress = (a: unknown): a is string => typeof a === 'string' && ADDRESS.test(a);

export type Recipient = {
  address: string;
  name: string;
  /** Contacts ID, '' when typed by hand, `example:…` for a labelled example. */
  contact: string;
};
export const isExample = (r: Pick<Recipient, 'contact'>) => r.contact.startsWith('example:');

export type Attachment = { hash: string; size: number; name: string; mime: string };

export type Draft = {
  id: string;
  doc: string;
  version: number;
  created: number;
  edited: number;
  by: string;
  thread: string;
  replyTo: string;
  sent: string;
  subject: string;
  body: string;
  to: Recipient[];
  attachments: Attachment[];
  holders: Record<string, string[]>;
};

export type DeliveryState = 'queued' | 'sending' | 'reached' | 'delivered' | 'failed';
export type Delivery = {
  recipient: Recipient;
  state: DeliveryState;
  tries: number;
  lastTry: number;
  reached: number;
  delivered: number;
  error: string;
};

export type Letter = {
  box: 'sent' | 'inbox';
  id: string;
  doc: string;
  version: number;
  thread: string;
  replyTo: string;
  from: string;
  fromName: string;
  subject: string;
  body: string;
  sentAt: number;
  to: Recipient[];
  attachments: Attachment[];
  holders: Record<string, string[]>;
  /** Sent letters: one entry per recipient. Empty for received letters. */
  delivery: Delivery[];
  /** Received letters only. */
  receivedAt: number;
  receivedBy: string;
  read: boolean;
};

type Json = Record<string, unknown>;
const obj = (v: unknown): Json =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {};
const num = (v: unknown, d = 0) => (typeof v === 'number' && Number.isFinite(v) ? v : d);
const str = (v: unknown, d = '') => (typeof v === 'string' ? v : d);

/** Display text: no control characters, collapsed whitespace, bounded length. */
export function cleanLine(text: string, max = MAX_NAME) {
  return Array.from(text.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim())
    .slice(0, max)
    .join('')
    .trim();
}
/** A file name safe to show: no separators or control characters. */
export function cleanFileName(name: string) {
  const n = cleanLine(name.replace(/[/\\]/g, ' '), 200);
  return n && n !== '.' && n !== '..' ? n : 'attachment';
}

export function utf8Length(text: string) {
  let n = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0)!;
    n += cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
  }
  return n;
}

/** An attachment reference in `docJson` form, or null when it is not one. */
export function parseAttachment(v: unknown): Attachment | null {
  const o = obj(v);
  // The SDK may wrap the reference ({ kind, hash, ... }) or flatten it.
  const ref = typeof o.hash === 'string' ? o : obj(o.value);
  const hash = str(ref.hash);
  const size = num(ref.size, -1);
  if (!validHash(hash) || !Number.isSafeInteger(size) || size < 1) return null;
  return { hash, size, name: cleanFileName(str(ref.name)), mime: str(ref.mime).slice(0, 100) };
}

function parseRecipients(root: Json): Recipient[] {
  const names = obj(root[C.to]);
  const contacts = obj(root[C.contact]);
  return Object.keys(names)
    .filter(validAddress)
    .map((address) => ({
      address,
      name: cleanLine(str(names[address])) || 'Unnamed',
      contact: str(contacts[address]),
    }))
    .sort((a, b) => a.name.localeCompare(b.name) || cmp(a.address, b.address));
}
function parseAttachments(root: Json) {
  return Object.values(obj(root[C.att]))
    .map(parseAttachment)
    .filter((a): a is Attachment => !!a)
    .sort((a, b) => a.name.localeCompare(b.name) || cmp(a.hash, b.hash));
}
/** `<hash>@<address>` keys to hash -> sorted addresses. */
export function parseHolders(v: unknown) {
  const holders: Record<string, string[]> = {};
  for (const key of Object.keys(obj(v))) {
    const at = key.indexOf('@');
    const hash = key.slice(0, at);
    const address = key.slice(at + 1);
    if (at < 0 || !validHash(hash) || !address) continue;
    (holders[hash] ??= []).push(address);
  }
  for (const list of Object.values(holders)) list.sort();
  return holders;
}
export const holderKey = (hash: string, address: string) => `${hash}@${address}`;

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

export function parseDraft(doc: string, json: unknown): Draft | null {
  const id = idOf(doc, DRAFT_PREFIX);
  if (!id) return null;
  const root = obj(json);
  const meta = obj(root[C.meta]);
  return {
    id,
    doc,
    version: num(meta.v, SCHEMA),
    created: num(meta.created),
    edited: num(meta.edited),
    by: str(meta.by),
    thread: str(meta.thread),
    replyTo: str(meta.reply_to),
    sent: str(meta.sent),
    subject: str(root[C.subject]),
    body: str(root[C.body]),
    to: parseRecipients(root),
    attachments: parseAttachments(root),
    holders: parseHolders(root[C.holders]),
  };
}

/** Pure delivery state for one recipient of a sent letter. */
export function deliveryState(d: Omit<Delivery, 'state' | 'recipient'>): DeliveryState {
  if (d.delivered) return 'delivered';
  if (d.error) return 'failed';
  if (d.reached) return 'reached';
  if (d.tries) return 'sending';
  return 'queued';
}

export function parseLetter(doc: string, json: unknown): Letter | null {
  const box = doc.startsWith(SENT_PREFIX) ? 'sent' : doc.startsWith(INBOX_PREFIX) ? 'inbox' : null;
  const id = box && idOf(doc, box === 'sent' ? SENT_PREFIX : INBOX_PREFIX);
  if (!box || !id) return null;
  const root = obj(json);
  const meta = obj(root[C.meta]);
  // A letter whose meta has not arrived yet is not shown.
  if (str(meta.id) !== id) return null;
  const to = parseRecipients(root);
  const tries = obj(root[C.tries]),
    last = obj(root[C.lastTry]),
    reached = obj(root[C.reached]),
    delivered = obj(root[C.delivered]),
    error = obj(root[C.error]);
  const delivery =
    box === 'sent'
      ? to.map((recipient) => {
          const a = recipient.address;
          const d = {
            tries: num(tries[a]),
            lastTry: num(last[a]),
            reached: num(reached[a]),
            delivered: num(delivered[a]),
            error: str(error[a]),
          };
          return { recipient, ...d, state: deliveryState(d) };
        })
      : [];
  const state = obj(root[C.state]);
  return {
    box,
    id,
    doc,
    version: num(meta.v, SCHEMA),
    thread: validId(meta.thread) ? meta.thread : id,
    replyTo: str(meta.reply_to),
    from: str(meta.from),
    fromName: cleanLine(str(meta.from_name)) || 'Unnamed',
    subject: str(meta.subject),
    body: str(meta.body),
    sentAt: num(meta.sent_at),
    to,
    attachments: parseAttachments(root),
    holders: parseHolders(root[C.holders]),
    delivery,
    receivedAt: num(meta.received_at),
    receivedBy: str(meta.received_by),
    read: box === 'sent' || state.read === true,
  };
}

/** Devices that hold an attachment's bytes for this record. */
export function holdersOf(record: { holders: Record<string, string[]> }, hash: string) {
  return record.holders[hash] ?? [];
}

// ---- Letter wire format ------------------------------------------------------
//
// Sent with `workspace.send(recipientAddress, JSON.stringify(payload))` over the
// SDK's encrypted session. Other apps share the event stream, so every payload
// names the app and a version, and anything else is ignored.
//
//   { v: 1, app: 'mail', type: 'letter', letter: WireLetter }
//   { v: 1, app: 'mail', type: 'receipt', id: <letterId> }
//   { v: 1, app: 'mail', type: 'hello' }      ephemeral: "my Mail just opened"
//
// The sender's address is never taken from the payload: the receiver uses the
// SDK's authenticated `sender`. `fromName` is a display claim only.

/**
 * `data` is the bytes as base64, inline. Without it the attachment travels by
 * reference: the recipient fetches it from the sending device, which shared
 * that hash with the recipient's address (`workspace.files.share`).
 */
export type WireAttachment = Attachment & { data?: string };
export type WireLetter = {
  id: string;
  thread: string;
  replyTo: string;
  fromName: string;
  subject: string;
  body: string;
  sentAt: number;
  to: { address: string; name: string }[];
  attachments: WireAttachment[];
};
export type Wire =
  | { v: 1; app: 'mail'; type: 'letter'; letter: WireLetter }
  | { v: 1; app: 'mail'; type: 'receipt'; id: string }
  | { v: 1; app: 'mail'; type: 'hello' };

const B64 = /^[A-Za-z0-9+/]*={0,2}$/;
/** Bytes a base64 string decodes to, without decoding it. */
export function base64Length(s: string) {
  if (s.length % 4) return -1;
  const pad = s.endsWith('==') ? 2 : s.endsWith('=') ? 1 : 0;
  return (s.length / 4) * 3 - pad;
}

/**
 * Parses message content as a Mail payload. Returns null for anything that is
 * not a well-formed version 1 Mail payload, including other apps' messages.
 */
export function parseWire(content: unknown): Wire | null {
  if (typeof content !== 'string' || content.length > MAX_WIRE_BYTES * 2) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(content);
  } catch {
    return null;
  }
  const m = obj(raw);
  if (m.v !== 1 || m.app !== APP) return null;
  if (m.type === 'receipt') return validId(m.id) ? { v: 1, app: 'mail', type: 'receipt', id: m.id } : null;
  if (m.type === 'hello') return { v: 1, app: 'mail', type: 'hello' };
  if (m.type !== 'letter') return null;
  const l = obj(m.letter);
  if (!validId(l.id) || !validId(l.thread)) return null;
  if (l.replyTo !== '' && !validId(l.replyTo)) return null;
  if (typeof l.subject !== 'string' || Array.from(l.subject).length > MAX_SUBJECT) return null;
  if (typeof l.body !== 'string' || utf8Length(l.body) > MAX_BODY_BYTES) return null;
  if (typeof l.fromName !== 'string' || typeof l.sentAt !== 'number' || !Number.isFinite(l.sentAt))
    return null;
  if (!Array.isArray(l.to) || !l.to.length || l.to.length > MAX_RECIPIENTS) return null;
  const to: WireLetter['to'] = [];
  for (const r of l.to) {
    const o = obj(r);
    if (!validAddress(o.address) || typeof o.name !== 'string') return null;
    to.push({ address: o.address, name: cleanLine(o.name) || 'Unnamed' });
  }
  if (!Array.isArray(l.attachments) || l.attachments.length > MAX_ATTACHMENTS) return null;
  const attachments: WireAttachment[] = [];
  let total = 0;
  for (const a of l.attachments) {
    const o = obj(a);
    const ref = parseAttachment(o);
    if (!ref) return null;
    if (o.data === undefined) {
      if (ref.size > MAX_SHARED_BYTES) return null;
      attachments.push(ref);
      continue;
    }
    if (typeof o.data !== 'string' || !B64.test(o.data)) return null;
    if (base64Length(o.data) !== ref.size) return null;
    total += ref.size;
    attachments.push({ ...ref, data: o.data });
  }
  if (total > MAX_INLINE_BYTES) return null;
  return {
    v: 1,
    app: 'mail',
    type: 'letter',
    letter: {
      id: l.id,
      thread: l.thread,
      replyTo: str(l.replyTo),
      fromName: cleanLine(l.fromName) || 'Unnamed',
      subject: l.subject,
      body: l.body,
      sentAt: l.sentAt,
      to,
      attachments,
    },
  };
}

/** The contract shape for an attachment, for handing to other apps. */
export function toAsset(a: Attachment, holder: string): Asset {
  return { hash: a.hash, size: a.size, mime: a.mime, name: a.name, holder };
}
