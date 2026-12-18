import { hasDoc, listDocsByPrefix, textEdit, type Documents } from '@suite/workspace';
import { encodeLine, formatPos } from './geo';
import type { LatLon } from './pack';
import {
  C,
  PLACE_PREFIX,
  ROUTE_PREFIX,
  SCHEMA,
  newId,
  parsePlace,
  parseRoute,
  placeDoc,
  routeDoc,
  type PinColor,
  type Place,
  type RouteColor,
  type RouteLine,
} from './schema';

// Portable annotation operations over the shared document API. Discrete
// actions flush before returning. Typing goes through `editText`, which
// leaves flushing to a throttle in the caller.

const now = () => Date.now();
const int = (value: number) => ({ kind: 'int', value: Math.round(value) }) as const;
const bool = (value: boolean) => ({ kind: 'bool', value }) as const;
const text = (value: string) => ({ kind: 'text', value }) as const;

const MAX_TITLE = 120;
const MAX_NOTE = 2000;

// Reading a name this device does not hold would create an empty local copy,
// so check first. A name another device removed refuses reads.
export async function readPlace(data: Documents, space: string, doc: string) {
  if (!(await hasDoc(data, space, doc))) return null;
  return parsePlace(doc, await data.docJson(space, doc));
}
export async function listPlaces(data: Documents, space: string) {
  const docs = await listDocsByPrefix(data, space, PLACE_PREFIX);
  const all = await Promise.all(docs.map((d) => readPlace(data, space, d).catch(() => null)));
  return all.filter((p): p is Place => p !== null);
}
export async function readRoute(data: Documents, space: string, doc: string) {
  if (!(await hasDoc(data, space, doc))) return null;
  return parseRoute(doc, await data.docJson(space, doc));
}
export async function listRoutes(data: Documents, space: string) {
  const docs = await listDocsByPrefix(data, space, ROUTE_PREFIX);
  const all = await Promise.all(docs.map((d) => readRoute(data, space, d).catch(() => null)));
  return all.filter((r): r is RouteLine => r !== null);
}

export type PlaceDraft = {
  pos: LatLon;
  title?: string;
  note?: string;
  color?: PinColor;
  starred?: boolean;
  poi?: string | null;
  by?: string;
};
export async function createPlace(data: Documents, space: string, draft: PlaceDraft, id = newId()) {
  const doc = placeDoc(id);
  const t = now();
  await data.createDoc(space, doc);
  await data.mapSet(space, doc, C.meta, 'v', int(SCHEMA));
  await data.mapSet(space, doc, C.meta, 'pos', text(formatPos(draft.pos)));
  await data.mapSet(space, doc, C.meta, 'color', text(draft.color ?? 'teal'));
  await data.mapSet(space, doc, C.meta, 'created', int(t));
  await data.mapSet(space, doc, C.meta, 'edited', int(t));
  if (draft.by) await data.mapSet(space, doc, C.meta, 'by', text(draft.by));
  if (draft.poi) await data.mapSet(space, doc, C.meta, 'poi', text(draft.poi));
  if (draft.starred) await data.mapSet(space, doc, C.meta, 'starred', bool(true));
  const title = draft.title?.trim().slice(0, MAX_TITLE);
  if (title) await data.textInsert(space, doc, C.title, 0, title);
  const note = draft.note?.trim().slice(0, MAX_NOTE);
  if (note) await data.textInsert(space, doc, C.note, 0, note);
  await data.flush(space, doc);
  return doc;
}

async function setMeta(
  data: Documents,
  space: string,
  doc: string,
  key: string,
  value: ReturnType<typeof bool | typeof text | typeof int>,
) {
  if (!(await hasDoc(data, space, doc))) return false;
  await data.mapSet(space, doc, C.meta, key, value);
  await data.mapSet(space, doc, C.meta, 'edited', int(now()));
  await data.flush(space, doc);
  return true;
}
export const movePlace = (data: Documents, space: string, doc: string, pos: LatLon) =>
  setMeta(data, space, doc, 'pos', text(formatPos(pos)));
export const setPlaceColor = (data: Documents, space: string, doc: string, color: PinColor) =>
  setMeta(data, space, doc, 'color', text(color));
export const setStarred = (data: Documents, space: string, doc: string, starred: boolean) =>
  setMeta(data, space, doc, 'starred', bool(starred));

// Applies the user's edit from `before` to `after`. When another device
// changed the text since `before` was read, the local edit moves past the
// remote change instead of overwriting it. Returns the merged value.
// Positions are Unicode code points, as in the SDK. Does not flush.
export async function editText(
  data: Documents,
  space: string,
  doc: string,
  field: typeof C.title | typeof C.note,
  before: string,
  after: string,
) {
  const limit = field === C.title ? MAX_TITLE : MAX_NOTE;
  after = Array.from(after).slice(0, limit).join('');
  if (before === after) return data.textValue(space, doc, field);
  const current = await data.textValue(space, doc, field);
  const local = textEdit(before, after);
  const { start, remove } = current === before ? local : rebase(local, textEdit(before, current));
  const length = Array.from(current).length;
  const at = Math.min(start, length);
  const n = Math.min(remove, length - at);
  if (n > 0) await data.textDelete(space, doc, field, at, n);
  if (local.insert) await data.textInsert(space, doc, field, at, local.insert);
  await data.mapSet(space, doc, C.meta, 'edited', int(now()));
  return data.textValue(space, doc, field);
}

type Edit = { start: number; remove: number; insert: string };
// Maps a local edit's range through a concurrent remote edit, both in the
// coordinates of the common base text.
export function rebase(local: Edit, remote: Edit) {
  const added = Array.from(remote.insert).length;
  const rEnd = remote.start + remote.remove;
  const map = (p: number) =>
    p <= remote.start ? p : p >= rEnd ? p + added - remote.remove : remote.start + added;
  const start = map(local.start);
  const end = map(local.start + local.remove);
  return { start, remove: Math.max(0, end - start) };
}

// Replicated removal. A concurrent edit on another device can revive it.
export async function removeAnnotation(data: Documents, space: string, doc: string) {
  if (!(await hasDoc(data, space, doc))) return;
  await data.removeDoc(space, doc);
  await data.flush(space, doc).catch(() => {});
}

export type RouteDraft = {
  line: LatLon[];
  meters: number;
  mode: 'walk' | 'line';
  title?: string;
  color?: RouteColor;
  from?: string | null;
  to?: string | null;
  by?: string;
};
// Simplified lines keep a route well under the group snapshot limit.
export const MAX_ROUTE_POINTS = 1500;
export async function createRoute(data: Documents, space: string, draft: RouteDraft, id = newId()) {
  if (draft.line.length < 2) throw Error('A route needs two points');
  if (draft.line.length > MAX_ROUTE_POINTS) throw Error('Route too long');
  const doc = routeDoc(id);
  const t = now();
  await data.createDoc(space, doc);
  await data.mapSet(space, doc, C.meta, 'v', int(SCHEMA));
  await data.mapSet(space, doc, C.meta, 'line', text(encodeLine(draft.line)));
  await data.mapSet(space, doc, C.meta, 'meters', int(draft.meters));
  await data.mapSet(space, doc, C.meta, 'mode', text(draft.mode));
  await data.mapSet(space, doc, C.meta, 'color', text(draft.color ?? 'blue'));
  await data.mapSet(space, doc, C.meta, 'created', int(t));
  await data.mapSet(space, doc, C.meta, 'edited', int(t));
  if (draft.by) await data.mapSet(space, doc, C.meta, 'by', text(draft.by));
  if (draft.from) await data.mapSet(space, doc, C.meta, 'from', text(draft.from));
  if (draft.to) await data.mapSet(space, doc, C.meta, 'to', text(draft.to));
  const title = draft.title?.trim().slice(0, MAX_TITLE);
  if (title) await data.textInsert(space, doc, C.title, 0, title);
  await data.flush(space, doc);
  return doc;
}
export const setRouteColor = (data: Documents, space: string, doc: string, color: RouteColor) =>
  setMeta(data, space, doc, 'color', text(color));
