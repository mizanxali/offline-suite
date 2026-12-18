import type { Pack, Point } from './pack';
import type { Place } from './schema';
import { placeTitle } from './schema';

// Local search over the region pack's named places and streets and this
// person's saved places. Nothing leaves the device.

export type Hit =
  | { type: 'place'; key: string; name: string; detail: string; at: Point; place: Place }
  | { type: 'poi'; key: string; name: string; detail: string; at: Point; poi: string }
  | { type: 'street'; key: string; name: string; detail: string; at: Point };

const fold = (s: string) =>
  s
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();

export const kindLabels: Record<string, string> = {
  transit: 'Transit',
  food: 'Restaurant',
  cafe: 'Café',
  bar: 'Bar',
  museum: 'Museum',
  sight: 'Sight',
  hotel: 'Hotel',
  park: 'Park',
  health: 'Health',
  civic: 'Public place',
  shop: 'Shop',
};

type Streets = { name: string; folded: string; at: Point }[];
const streetCache = new WeakMap<Pack, Streets>();
// One entry per street name, at the middle of its longest piece.
export function streets(pack: Pack): Streets {
  const hit = streetCache.get(pack);
  if (hit) return hit;
  const best = new Map<string, { len: number; at: Point }>();
  for (const road of pack.roads) {
    if (!road.name) continue;
    const p = road.pts;
    let len = 0;
    for (let i = 2; i < p.length; i += 2) len += Math.hypot(p[i] - p[i - 2], p[i + 1] - p[i - 1]);
    const cur = best.get(road.name);
    if (cur && cur.len >= len) continue;
    let half = len / 2,
      at = { x: p[0], y: p[1] };
    for (let i = 2; i < p.length; i += 2) {
      const seg = Math.hypot(p[i] - p[i - 2], p[i + 1] - p[i - 1]);
      if (seg >= half) {
        const t = seg ? half / seg : 0;
        at = { x: p[i - 2] + (p[i] - p[i - 2]) * t, y: p[i - 1] + (p[i + 1] - p[i - 1]) * t };
        break;
      }
      half -= seg;
    }
    best.set(road.name, { len, at });
  }
  const out = [...best].map(([name, v]) => ({ name, folded: fold(name), at: v.at }));
  streetCache.set(pack, out);
  return out;
}

// Ranks prefix matches of the whole name, then word prefixes, then substrings.
function rank(folded: string, q: string) {
  if (folded === q) return 0;
  if (folded.startsWith(q)) return 1;
  if (folded.includes(' ' + q)) return 2;
  if (folded.includes(q)) return 3;
  return -1;
}

export function search(pack: Pack, places: readonly Place[], query: string, limit = 12): Hit[] {
  const q = fold(query.trim());
  if (!q) return [];
  const scored: [number, Hit][] = [];
  for (const place of places) {
    const name = placeTitle(place);
    const r = rank(fold(name + ' ' + place.note), q);
    if (r >= 0)
      scored.push([r - 10, { type: 'place', key: place.doc, name, detail: place.starred ? 'Saved · starred' : 'Saved', at: pack.project(place.pos), place }]);
  }
  for (const poi of pack.pois) {
    const r = rank(fold(poi.name), q);
    if (r >= 0)
      scored.push([r, { type: 'poi', key: poi.id, name: poi.name, detail: kindLabels[poi.kind] ?? 'Place', at: { x: poi.x, y: poi.y }, poi: poi.id }]);
  }
  for (const s of streets(pack)) {
    const r = rank(s.folded, q);
    if (r >= 0) scored.push([r - 0.1, { type: 'street', key: 'street:' + s.name, name: s.name, detail: 'Street', at: s.at }]);
  }
  scored.sort((a, b) => a[0] - b[0] || a[1].name.length - b[1].name.length || (a[1].name < b[1].name ? -1 : 1));
  return scored.slice(0, limit).map(([, h]) => h);
}
