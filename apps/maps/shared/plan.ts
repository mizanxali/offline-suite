import { nearestStreet, type LatLon, type Pack, type Poi } from './pack';
import { walkRoute, routeFailureText, type Route } from './route';
import { placeTitle, type Place } from './schema';
import { kindLabels } from './search';
import { poiById } from './region';

// What the screens have selected, and route planning between two ends.
// Shared by the web and iPhone screens.

export type Selection =
  | { kind: 'place'; doc: string }
  | { kind: 'poi'; id: string }
  | { kind: 'point'; pos: LatLon }
  | { kind: 'route'; doc: string }
  | null;

export type End = { label: string; pos: LatLon; place?: string };
export type Plan = { from: End | null; to: End | null; picking: 'from' | 'to' | null };

export function describePoint(pack: Pack, pos: LatLon) {
  if (!pack.contains(pos)) return 'Outside this map';
  const street = nearestStreet(pack, pack.project(pos));
  return street ? `Near ${street}` : 'Dropped pin';
}

export function poiDetail(poi: Poi) {
  return kindLabels[poi.kind] ?? 'Place';
}

// The route end for whatever is selected, or null for routes and nothing.
export function endFor(pack: Pack, sel: Selection, place: (doc: string) => Place | null): End | null {
  if (!sel) return null;
  if (sel.kind === 'place') {
    const p = place(sel.doc);
    return p ? { label: placeTitle(p), pos: p.pos, place: p.doc } : null;
  }
  if (sel.kind === 'poi') {
    const poi = poiById(pack, sel.id);
    return poi ? { label: poi.name, pos: pack.unproject(poi) } : null;
  }
  if (sel.kind === 'point') return { label: describePoint(pack, sel.pos), pos: sel.pos };
  return null;
}

export type PlanResult = { route: Route } | { error: string } | null;
export function computePlan(pack: Pack, plan: Plan | null): PlanResult {
  if (!plan?.from || !plan.to) return null;
  if (!pack.contains(plan.from.pos) || !pack.contains(plan.to.pos))
    return { error: 'Both ends must be inside this map to find a walking route.' };
  const r = walkRoute(pack, pack.project(plan.from.pos), pack.project(plan.to.pos));
  return typeof r === 'string' ? { error: routeFailureText[r] } : { route: r };
}

// A shorter title for saving a route.
export const planTitle = (plan: Plan) =>
  plan.from && plan.to ? `${plan.from.label} → ${plan.to.label}`.slice(0, 120) : 'Route';

// The device that created a record, in plain words.
export const byLabel = (by: string, address: string) =>
  !by ? '' : by === address ? 'Added on this device' : 'Added on another device';
