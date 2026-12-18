// Wire format for Chat's SDK messages. Every packet is JSON with a version and
// the app tag, so Chat ignores other apps' messages (Canvas previews arrive as
// `message_received` too) and other apps can ignore Chat's.
//
// The sender of a packet is the SDK's authenticated `sender` field on the
// event, never a field inside the packet.
import { inboxPolicies } from '@suite/contracts';

export const PROTOCOL_VERSION = 1;
export const MAX_TEXT = 4000;
export const MAX_PACKET = 16 * 1024;
export const MAX_MEMBERS = 16;
export const MAX_RECEIPT_IDS = 200;
export const MAX_TITLE = 80;

/** Device addresses: `off1` followed by bech32 characters. */
const ADDRESS = /^off1[a-z0-9]{20,100}$/;
/** Message IDs: lowercase base 36, unique per sender. */
const ID = /^[a-z0-9]{8,40}$/;
/** Group conversation IDs. Direct conversations are named by the peer's address. */
const GROUP = /^g-[a-z0-9]{8,40}$/;

export const isAddress = (v: unknown): v is string => typeof v === 'string' && ADDRESS.test(v);
export const isMessageId = (v: unknown): v is string => typeof v === 'string' && ID.test(v);
export const isGroupId = (v: unknown): v is string => typeof v === 'string' && GROUP.test(v);

export type MessagePacket = {
  v: 1;
  app: 'chat';
  type: 'chat.message';
  /** Stable message ID chosen by the sender. Retries reuse it. */
  id: string;
  text: string;
  /** Sender's wall clock in ms, for display. */
  at: number;
  /** Lamport clock within the conversation, for an order both sides agree on. */
  lc: number;
  /** The message this one replies to. */
  re?: string;
  /** Group only: the group ID, its title and every member including the sender. */
  conv?: string;
  title?: string;
  members?: string[];
};
export type ReceiptState = 'delivered' | 'read';
export type ReceiptPacket = {
  v: 1;
  app: 'chat';
  type: 'chat.receipt';
  ids: string[];
  state: ReceiptState;
};
export type TypingPacket = {
  v: 1;
  app: 'chat';
  type: 'chat.typing';
  /** Group ID, or absent for a direct conversation. */
  conv?: string;
  on: boolean;
};
/** Sent ephemerally when Chat opens, so peers resend anything this device's Chat missed. */
export type HelloPacket = { v: 1; app: 'chat'; type: 'chat.hello' };
export type Packet = MessagePacket | ReceiptPacket | TypingPacket | HelloPacket;

/**
 * Chat's opt-in to the workspace inbox: messages and receipts that reach this
 * device while Chat is closed are held on the device and replayed when it
 * opens. Typing and hello are live only and never held.
 */
export const CHAT_INBOX = inboxPolicies.chat;

type Body<T> = T extends Packet ? Omit<T, 'v' | 'app'> : never;
export function encodePacket(body: Body<Packet>) {
  return JSON.stringify({ v: PROTOCOL_VERSION, app: 'chat', ...body });
}

const isInt = (v: unknown, min = 0, max = Number.MAX_SAFE_INTEGER): v is number =>
  typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;

/** Validates received content. Returns null for anything that is not a well-formed Chat packet. */
export function parsePacket(content: unknown): Packet | null {
  if (typeof content !== 'string' || content.length > MAX_PACKET || content[0] !== '{') return null;
  let raw: unknown;
  try {
    raw = JSON.parse(content);
  } catch {
    return null;
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const p = raw as Record<string, unknown>;
  if (p.v !== PROTOCOL_VERSION || p.app !== 'chat') return null;
  switch (p.type) {
    case 'chat.message': {
      if (!isMessageId(p.id) || typeof p.text !== 'string') return null;
      if (!p.text.trim() || Array.from(p.text).length > MAX_TEXT) return null;
      if (!isInt(p.at) || !isInt(p.lc, 1)) return null;
      if (p.re !== undefined && !isMessageId(p.re)) return null;
      const out: MessagePacket = { v: 1, app: 'chat', type: 'chat.message', id: p.id, text: p.text, at: p.at, lc: p.lc };
      if (p.re !== undefined) out.re = p.re as string;
      if (p.conv !== undefined || p.members !== undefined) {
        if (!isGroupId(p.conv) || !Array.isArray(p.members)) return null;
        if (p.members.length < 2 || p.members.length > MAX_MEMBERS || !p.members.every(isAddress)) return null;
        if (new Set(p.members).size !== p.members.length) return null;
        if (p.title !== undefined && (typeof p.title !== 'string' || p.title.length > MAX_TITLE)) return null;
        out.conv = p.conv;
        out.members = [...(p.members as string[])];
        out.title = typeof p.title === 'string' ? p.title : '';
      }
      return out;
    }
    case 'chat.receipt': {
      if (p.state !== 'delivered' && p.state !== 'read') return null;
      if (!Array.isArray(p.ids) || !p.ids.length || p.ids.length > MAX_RECEIPT_IDS) return null;
      if (!p.ids.every(isMessageId)) return null;
      return { v: 1, app: 'chat', type: 'chat.receipt', ids: [...(p.ids as string[])], state: p.state };
    }
    case 'chat.typing': {
      if (typeof p.on !== 'boolean') return null;
      if (p.conv !== undefined && !isGroupId(p.conv)) return null;
      const out: TypingPacket = { v: 1, app: 'chat', type: 'chat.typing', on: p.on };
      if (p.conv !== undefined) out.conv = p.conv as string;
      return out;
    }
    case 'chat.hello':
      return { v: 1, app: 'chat', type: 'chat.hello' };
    default:
      return null;
  }
}
