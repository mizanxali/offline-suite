import { ROAD_CLASSES, ROAD_TUNNEL, type Pack, type Point, type RoadClass, type Shape } from '../shared/pack';
import type { Camera, Size } from '../shared/camera';
import { BUILDINGS_FROM, mapColors, placeLabels, roadStyle, roadWidth, showRoad, type Label } from '../shared/style';

// Canvas renderer for macOS and web. Every layer is one Path2D in world
// metres, built once per pack; a frame only sets the transform and fills or
// strokes them, so panning stays smooth without tiles.

type Layers = {
  water: Path2D;
  land: Path2D;
  green: Path2D;
  buildings: Path2D;
  rail: Path2D;
  roads: Record<RoadClass, Path2D>;
  tunnels: Path2D;
};

const cache = new WeakMap<Pack, Layers>();
function addShapes(path: Path2D, shapes: readonly Shape[], closed: boolean) {
  for (const { pts } of shapes) {
    path.moveTo(pts[0], pts[1]);
    for (let i = 2; i < pts.length; i += 2) path.lineTo(pts[i], pts[i + 1]);
    if (closed) path.closePath();
  }
}
function layers(pack: Pack): Layers {
  const hit = cache.get(pack);
  if (hit) return hit;
  const make = (shapes: readonly Shape[], closed: boolean) => {
    const p = new Path2D();
    addShapes(p, shapes, closed);
    return p;
  };
  const roads = Object.fromEntries(
    ROAD_CLASSES.map((c) => [c, make(pack.roads.filter((r) => r.cls === c && !(r.flags & ROAD_TUNNEL)), false)]),
  ) as Record<RoadClass, Path2D>;
  const out: Layers = {
    water: make(pack.water, true),
    land: make(pack.land, true),
    green: make(pack.green, true),
    buildings: make(pack.buildings, true),
    rail: make(pack.rail, false),
    roads,
    tunnels: make(pack.roads.filter((r) => r.flags & ROAD_TUNNEL && r.cls !== 'path'), false),
  };
  cache.set(pack, out);
  return out;
}

export type Overlay = {
  routes: { points: Point[]; color: string; selected: boolean; draft?: boolean }[];
};

export function draw(
  ctx: CanvasRenderingContext2D,
  pack: Pack,
  cam: Camera,
  size: Size,
  dpr: number,
  overlay: Overlay,
): Label[] {
  const L = layers(pack);
  const s = cam.scale;
  const tx = size.width / 2 - cam.x * s,
    ty = size.height / 2 - cam.y * s;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.fillStyle = mapColors.land;
  ctx.fillRect(0, 0, size.width, size.height);
  ctx.setTransform(dpr * s, 0, 0, dpr * s, dpr * tx, dpr * ty);
  const px = 1 / s; // one screen pixel in metres
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';

  ctx.fillStyle = mapColors.water;
  ctx.fill(L.water);
  ctx.fillStyle = mapColors.pier;
  ctx.fill(L.land);
  ctx.fillStyle = mapColors.green;
  ctx.fill(L.green);
  if (s >= BUILDINGS_FROM) {
    ctx.globalAlpha = Math.min(1, (s - BUILDINGS_FROM) / 0.4);
    ctx.fillStyle = mapColors.building;
    ctx.fill(L.buildings);
    if (s > 1.4) {
      ctx.strokeStyle = mapColors.buildingEdge;
      ctx.lineWidth = px;
      ctx.stroke(L.buildings);
    }
    ctx.globalAlpha = 1;
  }

  // Tunnels faintly, under everything else.
  ctx.setLineDash([4 * px, 4 * px]);
  ctx.strokeStyle = '#c6c0b4';
  ctx.lineWidth = Math.max(1, 6 * s) * px;
  ctx.stroke(L.tunnels);
  ctx.setLineDash([]);

  ctx.strokeStyle = mapColors.rail;
  ctx.lineWidth = 1.5 * px;
  ctx.setLineDash([6 * px, 3 * px]);
  ctx.stroke(L.rail);
  ctx.setLineDash([]);

  const visible = ROAD_CLASSES.filter((c) => showRoad(c, s));
  // Casings, then fills, from minor to major so major roads sit on top.
  for (const c of visible) {
    if (c === 'path') continue;
    const w = roadWidth(c, s);
    if (w < 2.5) continue;
    ctx.strokeStyle = mapColors.casing;
    ctx.lineWidth = (w + 1.6) * px;
    ctx.stroke(L.roads[c]);
  }
  for (const c of visible) {
    ctx.strokeStyle = roadStyle[c].color;
    ctx.lineWidth = roadWidth(c, s) * px;
    if (c === 'path') ctx.setLineDash([3 * px, 2.5 * px]);
    ctx.stroke(L.roads[c]);
    ctx.setLineDash([]);
  }

  // Route lines in world space.
  for (const r of overlay.routes) {
    if (r.points.length < 2) continue;
    const path = new Path2D();
    path.moveTo(r.points[0].x, r.points[0].y);
    for (const p of r.points.slice(1)) path.lineTo(p.x, p.y);
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = (r.selected ? 9 : 7) * px;
    ctx.stroke(path);
    ctx.strokeStyle = r.color;
    ctx.globalAlpha = r.selected || r.draft ? 1 : 0.75;
    ctx.lineWidth = (r.selected ? 6 : 4.5) * px;
    if (r.draft) ctx.setLineDash([8 * px, 5 * px]);
    ctx.stroke(path);
    ctx.setLineDash([]);
    ctx.globalAlpha = 1;
  }

  // Shade everything outside the region the pack covers.
  const outside = new Path2D();
  outside.rect(-1e6, -1e6, 2e6 + pack.width, 2e6 + pack.height);
  outside.rect(0, pack.height, pack.width, -pack.height);
  ctx.fillStyle = 'rgba(120, 118, 110, 0.16)';
  ctx.fill(outside, 'evenodd');
  ctx.strokeStyle = 'rgba(90, 88, 80, 0.35)';
  ctx.lineWidth = px;
  ctx.strokeRect(0, 0, pack.width, pack.height);

  // Labels in screen pixels.
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  const labels = placeLabels(pack, cam, size);
  ctx.textBaseline = 'middle';
  ctx.lineJoin = 'round';
  for (const l of labels) {
    ctx.save();
    ctx.translate(l.x, l.y);
    if (l.kind === 'street') {
      ctx.rotate((l.angle * Math.PI) / 180);
      ctx.font = '500 11px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
      ctx.textAlign = 'center';
      ctx.strokeStyle = mapColors.halo;
      ctx.lineWidth = 3;
      ctx.strokeText(l.text, 0, 0);
      ctx.fillStyle = l.color;
      ctx.fillText(l.text, 0, 0);
    } else {
      ctx.fillStyle = l.color;
      ctx.beginPath();
      ctx.arc(0, 0, 3.5, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = '#fff';
      ctx.lineWidth = 1.2;
      ctx.stroke();
      ctx.font = '600 11px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
      ctx.textAlign = 'left';
      ctx.strokeStyle = mapColors.halo;
      ctx.lineWidth = 3;
      ctx.strokeText(l.text, 7, 0);
      ctx.fillText(l.text, 7, 0);
    }
    ctx.restore();
  }
  return labels;
}
