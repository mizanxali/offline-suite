import type { Documents } from '@suite/workspace';
import {
  cellKey,
  inRegion,
  MAX_CELL_BYTES,
  otherSlot,
  parseAddr,
  regionDocId,
  regionKey,
  sheetDocId,
  SLOTS,
  utf8Bytes,
  type Region,
  type Slot,
} from './grid';

// Region generations: how a region document's edit history is kept under the
// SDK's 32 KiB group catch-up limit. Portable: only shared `Documents` calls.
//
// Every cell write is a stamped entry in the writing device's own map
// (`w_<deviceTag>`): key → `<stamp><total>:<raw>`, an empty raw being a
// cleared cell. A region's cells are, per key, the entry with the greatest
// stamp across every map of every document of the region. That view is a pure
// function of the entries, so copying entries between documents, merging two
// copies of a document or reading a stale one never changes it. Only a
// device writes its own map, so no write of one device can overwrite a newer
// entry of another.
//
// A region has two document slots. The sheet document records each slot's
// generation number (`gens`: `<region>.<slot>` → int), and the slot with the
// higher number is current: writes go there. When the current document's
// history passes ROLLOVER_BYTES, the device copies the winning entries into
// the other slot under the next number. Devices that have not heard of that
// keep writing the old slot; whoever holds such a late entry forwards it into
// the current slot (its stamp keeps it ordered), then records an
// acknowledgement (`acks`: `<region>@<deviceTag>` → `<slot><gen>`). An old
// slot is removed only once every linked device has acknowledged a newer
// generation, so every entry in it has been re-homed by the device that wrote
// it. A rollover needs the other slot free, so a device that stays away
// holds a region at one rollover until it returns and acknowledges.

export const ROLLOVER_BYTES = 16 * 1024;
/**
 * A rollover must shrink the history by at least this much, or it would only
 * repeat. A fresh copy exports at about twice its live bytes (history plus
 * state), so a region full of maximum-size cells (about 28 KB fresh) rolls
 * over at about 30 KB rather than at ROLLOVER_BYTES.
 */
export const ROLLOVER_MIN_GAIN = 2 * 1024;
export const SYNC_LIMIT_BYTES = 32 * 1024;
/** Schema 1 cells map: raw inputs without stamps, read as the oldest entries. */
export const LEGACY_MAP = 'cells';
export const OWNER_PREFIX = 'w_';
/** Key in an owner map holding its byte total after it deleted entries. */
const TOTAL_KEY = '~';
const STAMP_LEN = 13;
export const ZERO_STAMP = '0'.repeat(STAMP_LEN);
/**
 * Bytes of history one map write adds beyond its key and value, and the fixed
 * cost of a document, for the estimate used when the host cannot export a
 * document (`exportRaw`). Measured on the real engine: a 256-byte rewrite adds
 * about 265 bytes, a short stamped number about 12 (the engine compresses), so
 * counting whole values over-estimates and rolls over early, never late.
 */
const OP_BYTES = 12;
const DOC_BYTES = 160;
export const REGION_VERSION = 2;

const text = (value: string) => ({ kind: 'text' as const, value });
const int = (value: number) => ({ kind: 'int' as const, value });

// Stamps

/**
 * 9 base36 digits of milliseconds and 4 random ones, so string order is time
 * order. Always after `prev`, the stamp it replaces, whatever the clock says.
 */
export function nextStamp(prev: string | null | undefined, now = Date.now(), random = Math.random) {
  const before = prev && validStamp(prev) ? parseInt(prev.slice(0, 9), 36) : 0;
  const ms = Math.max(Math.floor(now), before + 1);
  return (
    ms.toString(36).padStart(9, '0') +
    Math.floor(random() * 36 ** 4)
      .toString(36)
      .padStart(4, '0')
  );
}
export const validStamp = (s: string) => /^[0-9a-z]{13}$/.test(s);

// Entries

/** One stamped cell value. `raw` is empty for a cleared cell. */
export type Entry = { stamp: string; raw: string };
type Owned = Entry & { total: number };

export function encodeEntry(stamp: string, total: number, raw: string) {
  return `${stamp}${Math.max(0, Math.floor(total)).toString(36)}:${raw}`;
}
export function decodeEntry(value: unknown): Owned | null {
  if (typeof value !== 'string') return null;
  const m = /^([0-9a-z]{13})([0-9a-z]{1,11}):/.exec(value);
  if (!m) return null;
  const raw = value.slice(m[0].length);
  if (utf8Bytes(raw) > MAX_CELL_BYTES) return null;
  return { stamp: m[1], total: parseInt(m[2], 36), raw };
}
/** Total order on entries: stamp, then raw, so equal stamps still agree. */
export function beats(a: Entry, b: Entry | undefined) {
  return !b || a.stamp > b.stamp || (a.stamp === b.stamp && a.raw > b.raw);
}

/** A short stable tag for a device address: 32-bit FNV-1a in base36. */
export function deviceTag(address: string) {
  let h = 0x811c9dc5;
  for (let i = 0; i < address.length; i++) {
    h ^= address.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(36).padStart(7, '0');
}
export const ownerMap = (address: string) => OWNER_PREFIX + deviceTag(address);

// Without an address (older callers, tests), each `Documents` gets its own
// random owner for the life of the process. Entries still merge by stamp.
const anonymous = new WeakMap<object, string>();
function fallbackAddress(data: Documents) {
  let a = anonymous.get(data);
  if (!a) anonymous.set(data, (a = 'anon-' + Math.random().toString(36).slice(2, 12)));
  return a;
}

/** One region document as read: entries per owner map and the legacy map. */
export type DocState = {
  doc: string;
  slot: Slot;
  owners: Map<string, { entries: Map<string, Owned>; total: number }>;
  legacy: Map<string, string>;
};

const writeCost = (key: string, value: string) => utf8Bytes(key) + utf8Bytes(value) + OP_BYTES;
const deleteCost = (key: string) => utf8Bytes(key) + OP_BYTES;

export function parseDoc(doc: string, slot: Slot, region: Region, json: unknown): DocState {
  const state: DocState = { doc, slot, owners: new Map(), legacy: new Map() };
  if (!json || typeof json !== 'object') return state;
  const ok = (key: string) => cellKey(key) !== null && inRegion(region, parseAddr(key)!);
  for (const [name, value] of Object.entries(json as Record<string, unknown>)) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
    const map = value as Record<string, unknown>;
    if (name === LEGACY_MAP) {
      for (const [key, raw] of Object.entries(map))
        if (typeof raw === 'string' && raw && ok(key) && utf8Bytes(raw) <= MAX_CELL_BYTES)
          state.legacy.set(key, raw);
    } else if (name.startsWith(OWNER_PREFIX)) {
      const entries = new Map<string, Owned>();
      let total = 0;
      for (const [key, raw] of Object.entries(map)) {
        if (key === TOTAL_KEY) {
          const n = typeof raw === 'string' ? parseInt(raw, 36) : NaN;
          if (Number.isFinite(n)) total = Math.max(total, n);
          continue;
        }
        const e = decodeEntry(raw);
        if (!e || !ok(key)) continue;
        entries.set(key, e);
        total = Math.max(total, e.total);
      }
      state.owners.set(name, { entries, total });
    }
  }
  return state;
}

/** Per key, the entry with the greatest stamp across `docs`. Legacy cells have the zero stamp. */
export function winners(docs: Iterable<DocState>) {
  const out = new Map<string, Entry>();
  const offer = (key: string, e: Entry) => {
    if (beats(e, out.get(key))) out.set(key, { stamp: e.stamp, raw: e.raw });
  };
  for (const d of docs) {
    for (const [key, raw] of d.legacy) offer(key, { stamp: ZERO_STAMP, raw });
    for (const { entries } of d.owners.values()) for (const [key, e] of entries) offer(key, e);
  }
  return out;
}
export function liveCells(win: Map<string, Entry>) {
  const out = new Map<string, string>();
  for (const [key, e] of win) if (e.raw) out.set(key, e.raw);
  return out;
}

const stateBytes = (key: string, raw: string) => utf8Bytes(key) + utf8Bytes(raw) + STAMP_LEN + 4;
/**
 * Estimated export size of a document: the byte totals its owners record
 * (history) plus its current entries (state). Legacy cells count twice, as
 * their history is unknown.
 */
export function estimateBytes(state: DocState) {
  let n = DOC_BYTES;
  for (const [key, raw] of state.legacy) n += 2 * writeCost(key, raw);
  for (const { entries, total } of state.owners.values()) {
    n += total;
    for (const [key, e] of entries) n += stateBytes(key, e.raw);
  }
  return n;
}
/** Estimated export size of a fresh document holding these entries: history and state. */
export function copyBytes(win: Map<string, Entry>) {
  let n = DOC_BYTES;
  for (const [key, e] of win) n += 2 * stateBytes(key, e.raw) + OP_BYTES;
  return n;
}

function byteLength(v: unknown): number | null {
  if (v instanceof Uint8Array) return v.byteLength;
  if (v instanceof ArrayBuffer) return v.byteLength;
  if (Array.isArray(v)) return v.length;
  if (typeof v === 'string') {
    // The React Native binding returns base64.
    const pad = v.endsWith('==') ? 2 : v.endsWith('=') ? 1 : 0;
    return Math.floor((v.length * 3) / 4) - pad;
  }
  return null;
}
/**
 * The size of the document's full-history export, which is what group
 * catch-up sends as a snapshot. Exact when the host's data store has the SDK's
 * `exportRaw` (web, iPhone); otherwise estimated from the owners' byte totals
 * (the Mac host does not forward `exportRaw`). `docSize` is the compacted
 * size without history, so it cannot be used.
 */
export async function historyBytes(data: Documents, space: string, state: DocState) {
  const exportRaw = (data as { exportRaw?: (s: string, d: string) => Promise<unknown> }).exportRaw;
  if (typeof exportRaw === 'function') {
    try {
      const n = byteLength(await exportRaw.call(data, space, state.doc));
      if (n !== null) return { bytes: n, exact: true };
    } catch {
      // Fall back to the estimate.
    }
  }
  return { bytes: estimateBytes(state), exact: false };
}

// Generations in the sheet document

export type Generation = { slot: Slot; gen: number };
export type Control = {
  /** `<region>.<slot>` → generation number. */
  gens: Record<string, number>;
  /** `<region>@<deviceTag>` → acknowledged generation, e.g. `b3`. */
  acks: Record<string, string>;
};
export const genId = (g: Generation) => `${g.slot}${g.gen}`;
export function parseGenId(s: unknown): Generation | null {
  const m = typeof s === 'string' ? /^([ab])([0-9]{1,9})$/.exec(s) : null;
  return m ? { slot: m[1] as Slot, gen: Number(m[2]) } : null;
}
export function parseControl(json: unknown): Control {
  const doc = (json && typeof json === 'object' ? json : {}) as Record<string, unknown>;
  const gens: Record<string, number> = {},
    acks: Record<string, string> = {};
  const g = doc.gens,
    a = doc.acks;
  if (g && typeof g === 'object')
    for (const [k, v] of Object.entries(g))
      if (typeof v === 'number' && Number.isInteger(v) && v >= 0) gens[k] = v;
  if (a && typeof a === 'object')
    for (const [k, v] of Object.entries(a)) if (parseGenId(v)) acks[k] = v as string;
  return { gens, acks };
}
/** A slot's generation: slot `a` starts at 0, slot `b` at -1 (never used). */
export function slotGen(c: Control, region: Region, slot: Slot) {
  return c.gens[`${regionKey(region)}.${slot}`] ?? (slot === 'a' ? 0 : -1);
}
/** The region's current generation: the slot with the higher number, `a` on a tie. */
export function currentGen(c: Control, region: Region): Generation {
  const a = slotGen(c, region, 'a'),
    b = slotGen(c, region, 'b');
  return b > a ? { slot: 'b', gen: b } : { slot: 'a', gen: a };
}
/** The generation a device last acknowledged; a device that never did is at `a0`. */
export function ackOf(c: Control, region: Region, tag: string): Generation {
  return parseGenId(c.acks[`${regionKey(region)}@${tag}`]) ?? { slot: 'a', gen: 0 };
}
/**
 * Whether the region's non-current slot may be removed or reused: every
 * device has acknowledged a generation newer than the one in that slot.
 */
export function slotReleased(c: Control, region: Region, tags: string[]) {
  const cur = currentGen(c, region);
  const old = slotGen(c, region, otherSlot(cur.slot));
  return tags.every((t) => ackOf(c, region, t).gen > old);
}

async function readControl(data: Documents, space: string, sheetId: string, names: string[]) {
  const doc = sheetDocId(sheetId);
  return names.includes(doc) ? parseControl(await data.docJson(space, doc)) : null;
}

// Serialization: one region's reads and writes on one device never interleave,
// so a write cannot land in a slot that a concurrent maintenance pass is
// rolling over or removing.
const queues = new WeakMap<object, Map<string, Promise<unknown>>>();
export function serial<T>(data: Documents, key: string, fn: () => Promise<T>): Promise<T> {
  let m = queues.get(data);
  if (!m) queues.set(data, (m = new Map()));
  const prev = m.get(key) ?? Promise.resolve();
  const run = prev.then(fn, fn);
  const tail = run.catch(() => undefined);
  m.set(key, tail);
  void tail.then(() => {
    if (m!.get(key) === tail) m!.delete(key);
  });
  return run;
}
const lockKey = (space: string, sheetId: string, region: Region) =>
  `${space}|${sheetId}|${regionKey(region)}`;

/**
 * Who this device is: its address, and the addresses of every linked device,
 * this one included (as `Workspace.snapshot().devices` lists them). Without
 * `devices`, nothing is acknowledged, rolled over or removed: only writes and
 * reads happen. A list without this device's address is taken as not loaded:
 * late edits are re-homed and acknowledged, but nothing is removed or rolled
 * over.
 */
export type DeviceContext = {
  address?: string;
  devices?: string[];
  /** Test hook: roll over at this many bytes instead of ROLLOVER_BYTES. */
  rolloverBytes?: number;
};

type RegionDocs = { names: string[]; states: DocState[]; control: Control | null };

async function readRegionDocs(
  data: Documents,
  space: string,
  sheetId: string,
  region: Region,
  withControl = true,
) {
  const names = await data.listDocs(space);
  const states: DocState[] = [];
  for (const slot of SLOTS) {
    const doc = regionDocId(sheetId, region, slot);
    if (names.includes(doc)) states.push(parseDoc(doc, slot, region, await data.docJson(space, doc)));
  }
  const control = withControl ? await readControl(data, space, sheetId, names) : null;
  return { names, states, control } satisfies RegionDocs;
}

/** A region's cells across both slots, by greatest stamp. Reads only documents this device holds. */
export async function readRegionCells(data: Documents, space: string, sheetId: string, region: Region) {
  const { states } = await readRegionDocs(data, space, sheetId, region, false);
  return liveCells(winners(states));
}

async function ensureMeta(data: Documents, space: string, doc: string, sheetId: string, held: boolean) {
  if (held) return;
  // A slot name this device removed must be created again before it is
  // written; it comes back empty and keeps its removal floor.
  await data.createDoc(space, doc);
  await data.mapSet(space, doc, 'meta', 'v', int(REGION_VERSION));
  await data.mapSet(space, doc, 'meta', 'sheet', text(sheetId));
}

/**
 * Writes `cells` (key → raw, '' clears) into the region's current slot and
 * flushes it. Returns the document written, or null when nothing was (only
 * clears of cells that are already empty).
 */
export function writeRegion(
  data: Documents,
  space: string,
  sheetId: string,
  region: Region,
  cells: [string, string][],
  ctx: DeviceContext = {},
) {
  return serial(data, lockKey(space, sheetId, region), async () => {
    const { names, states, control } = await readRegionDocs(data, space, sheetId, region);
    const win = winners(states);
    const cur = currentGen(control ?? { gens: {}, acks: {} }, region);
    const doc = regionDocId(sheetId, region, cur.slot);
    const own = ownerMap(ctx.address ?? fallbackAddress(data));
    const state = states.find((s) => s.doc === doc);
    let total = state?.owners.get(own)?.total ?? 0;
    let wrote = false;
    for (const [key, raw] of cells) {
      const prev = win.get(key);
      if (!raw && (!prev || !prev.raw)) continue;
      if (!wrote) await ensureMeta(data, space, doc, sheetId, names.includes(doc));
      const stamp = nextStamp(prev?.stamp);
      const value0 = encodeEntry(stamp, total, raw);
      total += writeCost(key, value0);
      await data.mapSet(space, doc, own, key, text(encodeEntry(stamp, total, raw)));
      win.set(key, { stamp, raw });
      wrote = true;
    }
    if (!wrote) return null;
    await data.flush(space, doc);
    if (ctx.devices) await maintainLocked(data, space, sheetId, region, ctx);
    return doc;
  });
}

export type MaintenanceReport = {
  /** Entries this device copied into the current slot from elsewhere. */
  forwarded: number;
  /** Own superseded entries deleted from the current slot. */
  pruned: number;
  acknowledged: string | null;
  removed: string[];
  rolledOver: string | null;
  /** The current slot's history after this pass, if measured. */
  bytes: number | null;
  exact: boolean;
};

/**
 * Brings one region up to date on this device: re-homes entries from the
 * non-current slot into the current one, deletes this device's own entries
 * that newer ones replaced, acknowledges the current generation, removes the
 * old slot once every device has acknowledged past it, and rolls the current
 * slot over when its history is too large. Needs `ctx.devices`.
 */
export function maintainRegion(
  data: Documents,
  space: string,
  sheetId: string,
  region: Region,
  ctx: DeviceContext,
) {
  return serial(data, lockKey(space, sheetId, region), () =>
    maintainLocked(data, space, sheetId, region, ctx),
  );
}

async function maintainLocked(
  data: Documents,
  space: string,
  sheetId: string,
  region: Region,
  ctx: DeviceContext,
): Promise<MaintenanceReport> {
  const report: MaintenanceReport = {
    forwarded: 0,
    pruned: 0,
    acknowledged: null,
    removed: [],
    rolledOver: null,
    bytes: null,
    exact: false,
  };
  if (!ctx.devices) return report;
  let { names, states, control } = await readRegionDocs(data, space, sheetId, region);
  // A region that arrives before its sheet waits for the sheet's generations.
  if (!states.length || !control) return report;
  const address = ctx.address ?? fallbackAddress(data);
  const me = deviceTag(address);
  const own = ownerMap(address);
  const tags = [...new Set([me, ...ctx.devices.map(deviceTag)])];
  const sheetDoc = sheetDocId(sheetId);
  const rk = regionKey(region);
  const cur = currentGen(control, region);
  const doc = regionDocId(sheetId, region, cur.slot);
  const win = winners(states);
  let state = states.find((s) => s.doc === doc);

  // 1. Re-home: the current slot gets every winner it lacks, in this device's
  // map. Cleared cells travel too, so a stale copy cannot bring one back.
  const curWin = winners(state ? [state] : []);
  let total = state?.owners.get(own)?.total ?? 0;
  let changed = false;
  const forwarded = new Set<string>();
  for (const [key, e] of win) {
    const has = curWin.get(key);
    if (has && has.stamp === e.stamp && has.raw === e.raw) continue;
    if (!changed) await ensureMeta(data, space, doc, sheetId, !!state);
    const value0 = encodeEntry(e.stamp, total, e.raw);
    total += writeCost(key, value0);
    await data.mapSet(space, doc, own, key, text(encodeEntry(e.stamp, total, e.raw)));
    forwarded.add(key);
    changed = true;
  }
  report.forwarded = forwarded.size;
  // 2. Prune this device's own entries in the current slot that a newer
  // entry replaced. Only the owner deletes from its map, so a delete never
  // races a newer write.
  const mine = state?.owners.get(own)?.entries;
  if (mine)
    for (const [key, e] of mine) {
      const w = win.get(key)!;
      if (forwarded.has(key) || (w.stamp === e.stamp && w.raw === e.raw)) continue;
      await data.mapDelete(space, doc, own, key);
      total += deleteCost(key);
      report.pruned++;
      changed = true;
    }
  if (report.pruned) {
    total += writeCost(TOTAL_KEY, total.toString(36)) + 2;
    await data.mapSet(space, doc, own, TOTAL_KEY, text(total.toString(36)));
  }
  if (changed) await data.flush(space, doc);

  // 3. Acknowledge: this device holds nothing for the region outside the current slot.
  const ackKey = `${rk}@${me}`;
  if (control.acks[ackKey] !== genId(cur)) {
    await data.mapSet(space, sheetDoc, 'acks', ackKey, text(genId(cur)));
    await data.flush(space, sheetDoc);
    control = { ...control, acks: { ...control.acks, [ackKey]: genId(cur) } };
    report.acknowledged = genId(cur);
  }

  // A roster that does not list this device is not loaded (the SDK lists
  // every linked device, this one included), so nothing is released on it.
  if (!ctx.devices.includes(address)) return report;

  // 4. Remove the old slot once every device has acknowledged past it.
  const other = regionDocId(sheetId, region, otherSlot(cur.slot));
  const released = slotReleased(control, region, tags);
  if (released && names.includes(other)) {
    await data.removeDoc(space, other);
    report.removed.push(other);
  }

  // 5. Roll over when the current slot's history is too large.
  ({ names, states, control } = await readRegionDocs(data, space, sheetId, region));
  state = states.find((s) => s.doc === doc);
  if (!state || !control) return report;
  const size = await historyBytes(data, space, state);
  report.bytes = size.bytes;
  report.exact = size.exact;
  const all = winners(states);
  const limit = Math.max(ctx.rolloverBytes ?? ROLLOVER_BYTES, copyBytes(all) + ROLLOVER_MIN_GAIN);
  if (size.bytes < limit || !released) return report;
  if (names.includes(other)) {
    await data.removeDoc(space, other);
    report.removed.push(other);
  }
  // The other slot's name is reused: its removal floor covers the old
  // contents, and the new document's history is disjoint from it.
  const next: Generation = { slot: otherSlot(cur.slot), gen: cur.gen + 1 };
  await ensureMeta(data, space, other, sheetId, false);
  let fresh = 0;
  for (const [key, e] of all) {
    const value0 = encodeEntry(e.stamp, fresh, e.raw);
    fresh += writeCost(key, value0);
    await data.mapSet(space, other, own, key, text(encodeEntry(e.stamp, fresh, e.raw)));
  }
  await data.flush(space, other);
  await data.mapSet(space, sheetDoc, 'gens', `${rk}.${next.slot}`, int(next.gen));
  await data.mapSet(space, sheetDoc, 'acks', ackKey, text(genId(next)));
  await data.flush(space, sheetDoc);
  report.rolledOver = other;
  report.acknowledged = genId(next);
  // With no other device to wait for, the slot just left is released at once.
  if (tags.length === 1) {
    await data.removeDoc(space, doc);
    report.removed.push(doc);
  }
  return report;
}

/** Maintains every region of a sheet this device holds. */
export async function maintainSheet(data: Documents, space: string, sheetId: string, ctx: DeviceContext) {
  const prefix = `sheets.region.${sheetId}.`;
  const regions = new Map<string, Region>();
  for (const name of await data.listDocs(space)) {
    if (!name.startsWith(prefix)) continue;
    const m = /^([0-9]{1,3})-([0-9]{1,3})(\.b)?$/.exec(name.slice(prefix.length));
    if (m) regions.set(`${m[1]}-${m[2]}`, { br: Number(m[1]), bc: Number(m[2]) });
  }
  const out: MaintenanceReport[] = [];
  for (const region of regions.values()) out.push(await maintainRegion(data, space, sheetId, region, ctx));
  return out;
}
