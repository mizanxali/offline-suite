import sfNortheast from './packs/sf-northeast';
import { loadPack, type Pack, type Poi } from './pack';

// The region packs bundled with this build. Decoding takes a few tens of
// milliseconds, so it happens once, on first use.
export const packs = { 'sf-northeast': sfNortheast } as const;

let region: Pack | null = null;
let byId: Map<string, Poi> | null = null;
export function defaultPack(): Pack {
  region ??= loadPack(packs['sf-northeast']);
  return region;
}
export function poiById(pack: Pack, id: string | null) {
  if (!id) return null;
  if (!byId || region !== pack) byId = new Map(pack.pois.map((p) => [p.id, p]));
  return byId.get(id) ?? null;
}
