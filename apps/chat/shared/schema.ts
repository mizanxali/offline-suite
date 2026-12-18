import { documentId } from '@suite/contracts';
import { isAddress, isGroupId, isMessageId, MAX_TEXT, MAX_TITLE } from './protocol';

// Local transcript schema (version 1).
//
// The transcript lives in a device-local data space. The SDK keeps a space
// whose name is neither a peer address nor a group ID on the device, so linking
// devices does not copy chat history, as the brief asks. Every record is keyed
// by message ID and written once.

/** Data space that stays on this device. Survives restarts with the SDK's store. */
export const LOCAL_SPACE = 'chat.local';
export const SCHEMA_VERSION = 1;
/** Messages per transcript batch document, so no document approaches the 1 MiB ceiling. */
export const BATCH_SIZE = 100;

export const CONV_PREFIX = 'chat.conv.';
export const LOG_PREFIX = 'chat.log.';
export const convDoc = (conv: string) => documentId('chat', 'conv', conv);
export const logDoc = (conv: string, n: number) => documentId('chat', 'log', `${conv}.${n}`);
export const logPrefix = (conv: string) => `${LOG_PREFIX}${conv}.`;

/** A direct conversation is named by the peer's address, a group by `g-<id>`. */
export const directId = (peer: string) => `d-${peer}`;
export const isConversationId = (v: string): boolean =>
  v.startsWith('d-') ? isAddress(v.slice(2)) : isGroupId(v);

export type Delivery = 'queued' | 'sent' | 'delivered' | 'read' | 'failed';
/** Progress order. `failed` sits below it and is left by any retry. */
export const RANK: Record<Delivery, number> = { failed: -1, queued: 0, sent: 1, delivered: 2, read: 3 };

/** One recipient's state for an outgoing message. */
export type Attempt = {
  s: Delivery;
  /** Last send attempt (ms). */
  t: number;
  /** Attempts so far. */
  n: number;
  /** SDK message ID of the last attempt. */
  sdk?: string;
};
/**
 * Whether `next` may replace `prev`: forward only. Failure replaces only
 * `queued`: once the peer's device acknowledged a copy, a later failed retry
 * does not undo that.
 */
export function advances(prev: Delivery, next: Delivery) {
  if (next === 'failed') return prev === 'queued';
  if (prev === 'failed') return true;
  return RANK[next] > RANK[prev];
}

export type Member = { address: string; name: string; contactId?: string; example?: boolean };

export type Message = {
  id: string;
  conv: string;
  from: string;
  text: string;
  at: number;
  lc: number;
  re?: string;
  mine: boolean;
  /** Outgoing: state per recipient address. */
  out: Record<string, Attempt>;
  /** Incoming: the receipt this device has sent. */
  seen?: 'delivered' | 'read';
  doc: string;
};

export type Conversation = {
  id: string;
  kind: 'direct' | 'group';
  title: string;
  /** Other participants, without this device. */
  members: Member[];
  created: number;
  updated: number;
  /** Lamport clock: the highest `lc` seen in this conversation. */
  lc: number;
  /** An example contact from the preview data. Nothing is sent. */
  example: boolean;
  messages: Message[];
};

/** Display order both participants agree on: causal (Lamport) first, then time, sender and ID. */
export function compareMessages(a: Message, b: Message) {
  return a.lc - b.lc || a.at - b.at || cmp(a.from, b.from) || cmp(a.id, b.id);
}
const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

let lastMs = 0;
let seq = 0;
function random(n: number) {
  const bytes = new Uint8Array(n);
  const c = (globalThis as { crypto?: { getRandomValues?: (b: Uint8Array) => Uint8Array } }).crypto;
  if (c?.getRandomValues) c.getRandomValues(bytes);
  else for (let i = 0; i < n; i++) bytes[i] = Math.floor(Math.random() * 256);
  return Array.from(bytes, (b) => (b % 36).toString(36)).join('');
}
/** Millisecond time (monotonic per process) plus randomness, base 36. Hermes has no randomUUID. */
export function newId(now = Date.now()) {
  const ms = Math.max(now, lastMs);
  seq = ms === lastMs ? seq + 1 : 0;
  lastMs = ms;
  return ms.toString(36).padStart(9, '0') + seq.toString(36).padStart(2, '0') + random(8);
}

// ---- Records -----------------------------------------------------------------

export type StoredMessage = { from: string; at: number; lc: number; text: string; re?: string };

export function encodeMessage(m: Pick<Message, 'from' | 'at' | 'lc' | 'text' | 're'>) {
  const r: StoredMessage & { v: number } = { v: SCHEMA_VERSION, from: m.from, at: m.at, lc: m.lc, text: m.text };
  if (m.re) r.re = m.re;
  return JSON.stringify(r);
}
function json(v: unknown): Record<string, unknown> | null {
  if (typeof v !== 'string') return null;
  try {
    const o = JSON.parse(v);
    return o && typeof o === 'object' && !Array.isArray(o) ? o : null;
  } catch {
    return null;
  }
}
const int = (v: unknown, min = 0) => typeof v === 'number' && Number.isInteger(v) && v >= min;
export function decodeMessage(v: unknown): StoredMessage | null {
  const o = json(v);
  if (!o || o.v !== SCHEMA_VERSION) return null;
  if (!isAddress(o.from) || !int(o.at) || !int(o.lc, 1) || typeof o.text !== 'string') return null;
  if (Array.from(o.text).length > MAX_TEXT) return null;
  if (o.re !== undefined && !isMessageId(o.re)) return null;
  return { from: o.from, at: o.at as number, lc: o.lc as number, text: o.text, ...(o.re ? { re: o.re as string } : {}) };
}
export function encodeAttempt(a: Attempt) {
  return JSON.stringify(a);
}
export function decodeAttempt(v: unknown): Attempt | null {
  const o = json(v);
  if (!o || typeof o.s !== 'string' || !Object.prototype.hasOwnProperty.call(RANK, o.s) || !int(o.t) || !int(o.n)) return null;
  if (o.sdk !== undefined && typeof o.sdk !== 'string') return null;
  return { s: o.s as Delivery, t: o.t as number, n: o.n as number, ...(o.sdk ? { sdk: o.sdk as string } : {}) };
}
/** Key of one recipient's attempt in a batch's `out` map. */
export const outKey = (id: string, recipient: string) => `${id}|${recipient}`;

export function encodeMember(m: Member) {
  const r: Record<string, unknown> = { name: m.name };
  if (m.contactId) r.contactId = m.contactId;
  if (m.example) r.example = true;
  return JSON.stringify(r);
}
export function decodeMember(address: string, v: unknown): Member | null {
  const o = json(v);
  if (!o || !isAddress(address) || typeof o.name !== 'string') return null;
  const m: Member = { address, name: o.name.slice(0, MAX_TITLE) };
  if (typeof o.contactId === 'string' && o.contactId) m.contactId = o.contactId;
  if (o.example === true) m.example = true;
  return m;
}

/** Parses one `chat.log.<conv>.<n>` document into messages. Malformed records are skipped. */
export function parseBatch(conv: string, doc: string, me: string, j: Record<string, unknown>) {
  const map = (k: string) => {
    const v = j[k];
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  };
  const m = map('m'),
    out = map('out'),
    seen = map('in');
  const messages: Message[] = [];
  for (const [id, raw] of Object.entries(m)) {
    const r = isMessageId(id) ? decodeMessage(raw) : null;
    if (!r) continue;
    const mine = r.from === me;
    const msg: Message = { id, conv, ...r, mine, out: {}, doc };
    if (!mine && (seen[id] === 'delivered' || seen[id] === 'read')) msg.seen = seen[id] as 'delivered' | 'read';
    messages.push(msg);
  }
  const byId = new Map(messages.map((x) => [x.id, x]));
  for (const [key, raw] of Object.entries(out)) {
    const [id, recipient] = key.split('|');
    const msg = byId.get(id);
    const a = decodeAttempt(raw);
    if (msg?.mine && a && isAddress(recipient)) msg.out[recipient] = a;
  }
  return messages;
}

/** The state shown for an outgoing message: the least advanced recipient, failure first. */
export function summary(m: Message): Delivery | null {
  const all = Object.values(m.out);
  if (!m.mine || !all.length) return null;
  if (all.some((a) => a.s === 'failed')) return 'failed';
  return all.reduce<Delivery>((lo, a) => (RANK[a.s] < RANK[lo] ? a.s : lo), 'read');
}

export const conversationTitle = (c: Pick<Conversation, 'kind' | 'title' | 'members'>, label: (m: Member) => string) =>
  c.kind === 'group' ? c.title.trim() || c.members.map(label).join(', ') || 'Group' : c.members[0] ? label(c.members[0]) : 'Chat';
