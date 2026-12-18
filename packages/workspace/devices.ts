import type { Documents } from './index';

// Each linked device describes itself (brand and model) in one shared map in
// the personal space, keyed by its address, so the Devices screen can name
// the others. A device writes only its own entry.

export const DEVICES_DOC = 'workspace.devices.v1';
const ENTRIES = 'devices';
const KINDS = ['computer', 'phone', 'tablet', 'browser'] as const;
export type DeviceKind = (typeof KINDS)[number];
/** What a device says it is, e.g. `{ brand: 'Samsung', model: 'SM-S918B', kind: 'phone' }`. */
export type DeviceInfo = { brand: string; model: string; kind: DeviceKind };

const clean = (value: unknown) =>
  typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, 60) : '';

/** A valid `DeviceInfo` from untrusted input, or null. */
export function parseDevice(value: unknown): DeviceInfo | null {
  let raw = value;
  if (typeof raw === 'string')
    try {
      raw = JSON.parse(raw);
    } catch {
      return null;
    }
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  const brand = clean(o.brand),
    model = clean(o.model);
  const kind = KINDS.includes(o.kind as DeviceKind) ? (o.kind as DeviceKind) : 'computer';
  return brand || model ? { brand, model, kind } : null;
}

/** "Samsung SM-S918B", "Apple MacBook Air", "Chrome on macOS". Null without info. */
export function deviceLabel(info: DeviceInfo | null | undefined) {
  if (!info) return null;
  const { brand, model } = info;
  if (!brand || !model) return brand || model || null;
  return model.toLowerCase().startsWith(brand.toLowerCase()) ? model : `${brand} ${model}`;
}

/** Every device's published description in `space`, by address. */
export async function readDevices(data: Documents, space: string) {
  const out: Record<string, DeviceInfo> = {};
  if (!(await data.listDocs(space)).includes(DEVICES_DOC)) return out;
  const json = (await data.docJson(space, DEVICES_DOC)) as Record<string, unknown>;
  const map = json?.[ENTRIES];
  if (!map || typeof map !== 'object') return out;
  for (const [address, value] of Object.entries(map)) {
    const info = parseDevice(value);
    if (info) out[address] = info;
  }
  return out;
}

/** Writes this device's entry when it changed. Returns whether it wrote. */
export async function publishDevice(
  data: Documents,
  space: string,
  address: string,
  info: DeviceInfo,
) {
  const next = parseDevice(info);
  if (!next) return false;
  const value = JSON.stringify(next);
  const current = await data.mapGet(space, DEVICES_DOC, ENTRIES, address);
  if (current?.kind === 'text' && current.value === value) return false;
  await data.mapSet(space, DEVICES_DOC, ENTRIES, address, { kind: 'text', value });
  await data.flush(space, DEVICES_DOC);
  return true;
}

/** Drops an unlinked device's entry. */
export async function forgetDevice(data: Documents, space: string, address: string) {
  if (!(await data.mapGet(space, DEVICES_DOC, ENTRIES, address))) return;
  await data.mapDelete(space, DEVICES_DOC, ENTRIES, address);
  await data.flush(space, DEVICES_DOC);
}
