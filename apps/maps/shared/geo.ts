import type { LatLon } from './pack';

// Latitude and longitude helpers shared by annotations, routes and live
// location. Everything stored or sent uses degrees, never pack coordinates.

const R = 6371008.8;
const rad = (d: number) => (d * Math.PI) / 180;

export function distance(a: LatLon, b: LatLon) {
  const dLat = rad(b.lat - a.lat),
    dLon = rad(b.lon - a.lon);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

export const validLatLon = (lat: unknown, lon: unknown): boolean =>
  typeof lat === 'number' &&
  typeof lon === 'number' &&
  Number.isFinite(lat) &&
  Number.isFinite(lon) &&
  Math.abs(lat) <= 90 &&
  Math.abs(lon) <= 180;

// One map value holds the whole position, so a move made on another device
// never mixes its latitude with this device's longitude.
export const formatPos = ({ lat, lon }: LatLon) => `${lat.toFixed(6)},${lon.toFixed(6)}`;
export function parsePos(v: unknown): LatLon | null {
  if (typeof v !== 'string') return null;
  const m = /^(-?\d{1,2}(?:\.\d+)?),(-?\d{1,3}(?:\.\d+)?)$/.exec(v);
  if (!m) return null;
  const lat = Number(m[1]),
    lon = Number(m[2]);
  return validLatLon(lat, lon) ? { lat, lon } : null;
}

// Google's encoded polyline at 1e6 precision, for route lines.
export function encodeLine(points: readonly LatLon[]) {
  let out = '',
    plat = 0,
    plon = 0;
  const num = (v: number) => {
    let n = v < 0 ? ~(v * 2) : v * 2;
    // Values exceed 32 bits at 1e6 precision, so avoid bitwise shifts.
    while (n >= 0x20) {
      out += String.fromCharCode((0x20 | n % 0x20) + 63);
      n = Math.floor(n / 32);
    }
    out += String.fromCharCode(n + 63);
  };
  for (const p of points) {
    const lat = Math.round(p.lat * 1e6),
      lon = Math.round(p.lon * 1e6);
    num(lat - plat);
    num(lon - plon);
    plat = lat;
    plon = lon;
  }
  return out;
}
export function decodeLine(s: string): LatLon[] | null {
  const nums: number[] = [];
  let i = 0;
  while (i < s.length) {
    let mult = 1,
      result = 0,
      b: number;
    do {
      b = s.charCodeAt(i++) - 63;
      if (b < 0 || b > 63) return null;
      result += (b % 0x20) * mult;
      mult *= 32;
    } while (b >= 0x20 && i < s.length);
    if (b >= 0x20) return null;
    nums.push(result % 2 ? -(result + 1) / 2 : result / 2);
  }
  if (nums.length % 2) return null;
  const out: LatLon[] = [];
  let lat = 0,
    lon = 0;
  for (let j = 0; j < nums.length; j += 2) {
    lat += nums[j];
    lon += nums[j + 1];
    const p = { lat: lat / 1e6, lon: lon / 1e6 };
    if (!validLatLon(p.lat, p.lon)) return null;
    out.push(p);
  }
  return out;
}

export function formatDistance(m: number) {
  if (m < 950) return `${Math.max(10, Math.round(m / 10) * 10)} m`;
  return `${(m / 1000).toFixed(m < 9500 ? 1 : 0)} km`;
}
// About 4.8 km/h.
export const WALK_M_PER_MIN = 80;
export function formatWalk(m: number) {
  const min = Math.max(1, Math.round(m / WALK_M_PER_MIN));
  return min < 60 ? `${min} min` : `${Math.floor(min / 60)} h ${min % 60} min`;
}
export function formatLatLon({ lat, lon }: LatLon) {
  const f = (v: number, pos: string, neg: string) => `${Math.abs(v).toFixed(5)}° ${v >= 0 ? pos : neg}`;
  return `${f(lat, 'N', 'S')}, ${f(lon, 'E', 'W')}`;
}
export function formatAge(ms: number) {
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 5 ? 'just now' : s < 60 ? `${s} s ago` : `${Math.round(s / 60)} min ago`;
}
