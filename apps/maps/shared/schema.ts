import { documentId } from '@suite/contracts';
import { decodeLine, parsePos } from './geo';
import type { LatLon } from './pack';

// Annotations live in the personal space, separate from the base map, and
// use latitude and longitude so they do not depend on a region pack.
//
// maps.place.<id>, schema version 1 (a dropped pin or a saved place)
//   map  meta   v (int), pos (text "lat,lon", one value so a move is atomic),
//               color (text), starred (bool), created / edited (int ms),
//               by (text, device address that created it),
//               poi (text, region pack place it was saved from, optional)
//   text title  collaborative name
//   text note   collaborative note
//
// maps.route.<id>, schema version 1 (a route line)
//   map  meta   v (int), line (text, encoded polyline at 1e6, one value so a
//               recalculated route replaces the whole line), meters (int),
//               mode (text: walk | line), color (text), created / edited (int),
//               by (text), from / to (text, place document names, optional)
//   text title  collaborative name
//
// A collection name keeps one type for the life of a document.
export const SCHEMA = 1;
export const PLACE_PREFIX = 'maps.place.';
export const ROUTE_PREFIX = 'maps.route.';
export const C = { meta: 'meta', title: 'title', note: 'note' } as const;

export const pinColors = {
  teal: { name: 'Teal', fill: '#217c81' },
  red: { name: 'Red', fill: '#d0453b' },
  amber: { name: 'Amber', fill: '#c98306' },
  green: { name: 'Green', fill: '#3d8b37' },
  blue: { name: 'Blue', fill: '#2a64c6' },
  violet: { name: 'Violet', fill: '#7a4bc0' },
} as const;
export type PinColor = keyof typeof pinColors;
export const isPinColor = (v: unknown): v is PinColor => typeof v === 'string' && v in pinColors;

export const routeColors = { blue: '#2a64c6', violet: '#7a4bc0', red: '#d0453b', green: '#3d8b37' } as const;
export type RouteColor = keyof typeof routeColors;
export const isRouteColor = (v: unknown): v is RouteColor => typeof v === 'string' && v in routeColors;

export type Place = {
  id: string;
  doc: string;
  version: number;
  pos: LatLon;
  title: string;
  note: string;
  color: PinColor;
  starred: boolean;
  created: number;
  edited: number;
  by: string;
  poi: string | null;
};
export type RouteLine = {
  id: string;
  doc: string;
  version: number;
  title: string;
  line: LatLon[];
  meters: number;
  mode: 'walk' | 'line';
  color: RouteColor;
  created: number;
  edited: number;
  by: string;
  from: string | null;
  to: string | null;
};

export const placeDoc = (id: string) => documentId('maps', 'place', id);
export const routeDoc = (id: string) => documentId('maps', 'route', id);
const idOf = (doc: string, prefix: string) =>
  doc.startsWith(prefix) && doc.length > prefix.length ? doc.slice(prefix.length) : null;

// Hermes lacks crypto.randomUUID, so use time plus randomness.
export function newId() {
  const rand = Array.from({ length: 8 }, () => Math.floor(Math.random() * 36).toString(36));
  return Date.now().toString(36) + '-' + rand.join('');
}

type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {});
const num = (v: unknown, d = 0) => (typeof v === 'number' && Number.isFinite(v) ? v : d);
const str = (v: unknown, d = '') => (typeof v === 'string' ? v : d);
const docName = (v: unknown) =>
  typeof v === 'string' && /^[a-zA-Z0-9_.-]{1,128}$/.test(v) ? v : null;

// Reads `docJson` output. A place without a valid position is not shown (it
// is still replicating or was written by something else).
export function parsePlace(doc: string, json: unknown): Place | null {
  const id = idOf(doc, PLACE_PREFIX);
  if (!id) return null;
  const root = obj(json);
  const meta = obj(root[C.meta]);
  const pos = parsePos(meta.pos);
  if (!pos) return null;
  return {
    id,
    doc,
    version: num(meta.v, SCHEMA),
    pos,
    title: str(root[C.title]),
    note: str(root[C.note]),
    color: isPinColor(meta.color) ? meta.color : 'teal',
    starred: meta.starred === true,
    created: num(meta.created),
    edited: num(meta.edited),
    by: str(meta.by),
    poi: typeof meta.poi === 'string' && meta.poi ? meta.poi : null,
  };
}

export function parseRoute(doc: string, json: unknown): RouteLine | null {
  const id = idOf(doc, ROUTE_PREFIX);
  if (!id) return null;
  const root = obj(json);
  const meta = obj(root[C.meta]);
  const line = typeof meta.line === 'string' ? decodeLine(meta.line) : null;
  if (!line || line.length < 2) return null;
  return {
    id,
    doc,
    version: num(meta.v, SCHEMA),
    title: str(root[C.title]),
    line,
    meters: Math.max(0, Math.round(num(meta.meters))),
    mode: meta.mode === 'line' ? 'line' : 'walk',
    color: isRouteColor(meta.color) ? meta.color : 'blue',
    created: num(meta.created),
    edited: num(meta.edited),
    by: str(meta.by),
    from: docName(meta.from),
    to: docName(meta.to),
  };
}

export const placeTitle = (p: Place) => p.title.trim() || 'Dropped pin';
export const routeTitle = (r: RouteLine) => r.title.trim() || 'Route';

// Newest first, starred places ahead of the rest.
export const byRecent = (a: Place, b: Place) =>
  Number(b.starred) - Number(a.starred) || b.created - a.created || (a.id < b.id ? -1 : 1);
