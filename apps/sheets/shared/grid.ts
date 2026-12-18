import { documentId } from '@suite/contracts';

// Sheet geometry, A1 addresses and the region partition. Pure, no I/O.

/** Rows and columns a sheet can address (A1 to Z100). */
export const ROWS = 100;
export const COLS = 26;
/**
 * Cells are stored in region documents of REGION_ROWS × REGION_COLS cells, so
 * no document approaches the 32 KiB group snapshot limit on live values alone:
 * a full region holds at most 50 × 256 B = 12.5 KiB. A full sheet is
 * 10 × 6 = 60 regions; only regions that ever held a value exist. Catch-up
 * after a separation also carries each region's edit history, so a region
 * document is rolled over to a fresh one (its other slot) before that history
 * nears the limit (see `region.ts` and the README).
 */
export const REGION_ROWS = 10;
export const REGION_COLS = 5;
/** Largest cell input, in UTF-8 bytes. Formulas share the limit. */
export const MAX_CELL_BYTES = 256;

export const PREFIX = 'sheets.';
export const SHEET_PREFIX = 'sheets.sheet.';
export const REGION_PREFIX = 'sheets.region.';

/** Zero-based row and column. */
export type Addr = { r: number; c: number };
/** Inclusive, normalized so r0 <= r1 and c0 <= c1. */
export type Range = { r0: number; c0: number; r1: number; c1: number };

export function colName(c: number) {
  let s = '';
  for (let n = c + 1; n > 0; n = Math.floor((n - 1) / 26))
    s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  return s;
}
/** 'A' → 0, 'Z' → 25, 'AA' → 26. Case-insensitive. */
export function colIndex(letters: string) {
  let n = 0;
  for (const ch of letters.toUpperCase()) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}
export function inBounds({ r, c }: Addr) {
  return Number.isInteger(r) && Number.isInteger(c) && r >= 0 && c >= 0 && r < ROWS && c < COLS;
}
export function addrKey({ r, c }: Addr) {
  return colName(c) + (r + 1);
}
/**
 * Parses `B7` or `$B$7` without checking bounds (see `inBounds`). Null for
 * anything else. Row numbers are limited to 7 digits.
 */
export function parseAddr(text: string): Addr | null {
  const m = /^\$?([A-Za-z]{1,3})\$?([0-9]{1,7})$/.exec(text.trim());
  if (!m) return null;
  return { r: Number(m[2]) - 1, c: colIndex(m[1]) };
}
/** A cell key as stored: an in-bounds canonical address like `B7`, or null. */
export function cellKey(text: string) {
  const a = parseAddr(text);
  return a && inBounds(a) && addrKey(a) === text ? text : null;
}
export function normalize(a: Addr, b: Addr): Range {
  return {
    r0: Math.min(a.r, b.r),
    c0: Math.min(a.c, b.c),
    r1: Math.max(a.r, b.r),
    c1: Math.max(a.c, b.c),
  };
}
/** `A1:B5` (either corner order) or a single `A1`, within the sheet. */
export function parseRange(text: string): Range | null {
  const parts = text.trim().split(':');
  if (parts.length > 2) return null;
  const a = parseAddr(parts[0]);
  const b = parts.length === 2 ? parseAddr(parts[1]) : a;
  if (!a || !b || !inBounds(a) || !inBounds(b)) return null;
  return normalize(a, b);
}
export function rangeText(r: Range) {
  const a = addrKey({ r: r.r0, c: r.c0 }),
    b = addrKey({ r: r.r1, c: r.c1 });
  return a === b ? a : `${a}:${b}`;
}
export function rangeSize(r: Range) {
  return (r.r1 - r.r0 + 1) * (r.c1 - r.c0 + 1);
}
export function inRange(range: Range, { r, c }: Addr) {
  return r >= range.r0 && r <= range.r1 && c >= range.c0 && c <= range.c1;
}
/** Row-major order: A1, B1, …, A2. Used to iterate cells deterministically. */
export function compareKeys(a: string, b: string) {
  const x = parseAddr(a)!,
    y = parseAddr(b)!;
  return x.r - y.r || x.c - y.c;
}

// Regions

export type Region = { br: number; bc: number };
export function regionOf({ r, c }: Addr): Region {
  return { br: Math.floor(r / REGION_ROWS), bc: Math.floor(c / REGION_COLS) };
}
export const regionCount = () => Math.ceil(ROWS / REGION_ROWS) * Math.ceil(COLS / REGION_COLS);
/** The cells a region document holds, e.g. `A1:E10`. */
export function regionRange({ br, bc }: Region): Range {
  return {
    r0: br * REGION_ROWS,
    c0: bc * REGION_COLS,
    r1: Math.min(ROWS, (br + 1) * REGION_ROWS) - 1,
    c1: Math.min(COLS, (bc + 1) * REGION_COLS) - 1,
  };
}
export function inRegion({ br, bc }: Region, a: Addr) {
  const r = regionOf(a);
  return r.br === br && r.bc === bc;
}

/** Sheet IDs are lowercase base36 with no dots, so document prefixes stay unambiguous. */
export function validSheetId(id: string) {
  return /^[a-z0-9]{4,40}$/.test(id);
}
export function sheetDocId(sheetId: string) {
  if (!validSheetId(sheetId)) throw Error('Invalid sheet ID');
  return documentId('sheets', 'sheet', sheetId);
}
/**
 * Each region has two document slots that take turns as its current
 * generation: slot `a` is `sheets.region.<sheetId>.<rowBlock>-<colBlock>` (the
 * schema 1 name) and slot `b` adds `.b`. A rollover copies the live cells into
 * the other slot, so a region never uses more than two document names.
 */
export const SLOTS = ['a', 'b'] as const;
export type Slot = (typeof SLOTS)[number];
export const otherSlot = (slot: Slot): Slot => (slot === 'a' ? 'b' : 'a');
/** `0-1` for the region with row block 0 and column block 1. */
export const regionKey = ({ br, bc }: Region) => `${br}-${bc}`;
export function regionDocId(sheetId: string, { br, bc }: Region, slot: Slot = 'a') {
  if (!validSheetId(sheetId)) throw Error('Invalid sheet ID');
  return documentId('sheets', 'region', `${sheetId}.${br}-${bc}${slot === 'a' ? '' : '.' + slot}`);
}
export function regionPrefix(sheetId: string) {
  return `${REGION_PREFIX}${sheetId}.`;
}
export function parseRegionDoc(docId: string): ({ sheetId: string; slot: Slot } & Region) | null {
  const m = /^sheets\.region\.([a-z0-9]{4,40})\.([0-9]{1,3})-([0-9]{1,3})(\.b)?$/.exec(docId);
  if (!m) return null;
  const br = Number(m[2]),
    bc = Number(m[3]);
  if (br * REGION_ROWS >= ROWS || bc * REGION_COLS >= COLS) return null;
  return { sheetId: m[1], br, bc, slot: m[4] ? 'b' : 'a' };
}
export function sheetIdOf(docId: string) {
  if (docId.startsWith(SHEET_PREFIX)) {
    const id = docId.slice(SHEET_PREFIX.length);
    return validSheetId(id) ? id : null;
  }
  return parseRegionDoc(docId)?.sheetId ?? null;
}

export function utf8Bytes(s: string) {
  let n = 0;
  for (const ch of s) {
    const cp = ch.codePointAt(0)!;
    n += cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
  }
  return n;
}

/** Time plus random base36. Hermes has no crypto.randomUUID. */
export function newSheetId() {
  return (
    Date.now().toString(36) +
    Math.floor(Math.random() * 36 ** 6)
      .toString(36)
      .padStart(6, '0')
  );
}
