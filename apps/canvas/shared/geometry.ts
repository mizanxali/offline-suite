import type { Point } from './points';

// Board coordinates and the view onto them. A view maps world point w to
// screen point s = (w - origin) * zoom, where the origin is the world point
// at the top-left of the screen. Everything stored uses world coordinates,
// so a board looks the same on a phone and a large Mac window.

export type View = { x: number; y: number; zoom: number };
export type Bounds = { minX: number; minY: number; maxX: number; maxY: number };

export const MIN_ZOOM = 0.1;
export const MAX_ZOOM = 8;
export const HOME: View = { x: 0, y: 0, zoom: 1 };

const clampZoom = (z: number) => Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, z));

export const toWorld = (v: View, sx: number, sy: number): Point => ({
  x: v.x + sx / v.zoom,
  y: v.y + sy / v.zoom,
});
export const toScreen = (v: View, wx: number, wy: number): Point => ({
  x: (wx - v.x) * v.zoom,
  y: (wy - v.y) * v.zoom,
});

/** Zooms by `factor` keeping the world point under screen point (sx, sy) fixed. */
export function zoomAt(v: View, sx: number, sy: number, factor: number): View {
  const zoom = clampZoom(v.zoom * factor);
  const anchor = toWorld(v, sx, sy);
  return { x: anchor.x - sx / zoom, y: anchor.y - sy / zoom, zoom };
}

/** Moves the view by a screen-space drag of (dx, dy). */
export const panBy = (v: View, dx: number, dy: number): View => ({
  x: v.x - dx / v.zoom,
  y: v.y - dy / v.zoom,
  zoom: v.zoom,
});

/**
 * One step of a two-finger gesture: the world point under the previous
 * midpoint follows the fingers, and the zoom follows their spread.
 */
export function pinch(
  v: View,
  before: { mid: Point; spread: number },
  after: { mid: Point; spread: number },
): View {
  const factor = before.spread > 0 && after.spread > 0 ? after.spread / before.spread : 1;
  const zoom = clampZoom(v.zoom * factor);
  const anchor = toWorld(v, before.mid.x, before.mid.y);
  return { x: anchor.x - after.mid.x / zoom, y: anchor.y - after.mid.y / zoom, zoom };
}

/** A view that shows `b` inside a width x height screen with `pad` pixels around it. */
export function fitView(b: Bounds | null, width: number, height: number, pad = 40): View {
  if (!b || width <= 0 || height <= 0) return { ...HOME };
  const w = Math.max(1, b.maxX - b.minX),
    h = Math.max(1, b.maxY - b.minY);
  const zoom = clampZoom(Math.min((width - pad * 2) / w, (height - pad * 2) / h, 2));
  return {
    x: (b.minX + b.maxX) / 2 - width / 2 / zoom,
    y: (b.minY + b.maxY) / 2 - height / 2 / zoom,
    zoom,
  };
}

/** The world rectangle a view shows on a width x height screen. */
export const visibleBounds = (v: View, width: number, height: number): Bounds => ({
  minX: v.x,
  minY: v.y,
  maxX: v.x + width / v.zoom,
  maxY: v.y + height / v.zoom,
});

export function boundsOf(points: Point[], grow = 0): Bounds | null {
  if (!points.length) return null;
  let minX = Infinity,
    minY = Infinity,
    maxX = -Infinity,
    maxY = -Infinity;
  for (const p of points) {
    if (p.x < minX) minX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.x > maxX) maxX = p.x;
    if (p.y > maxY) maxY = p.y;
  }
  return { minX: minX - grow, minY: minY - grow, maxX: maxX + grow, maxY: maxY + grow };
}
export function union(a: Bounds | null, b: Bounds | null): Bounds | null {
  if (!a) return b;
  if (!b) return a;
  return {
    minX: Math.min(a.minX, b.minX),
    minY: Math.min(a.minY, b.minY),
    maxX: Math.max(a.maxX, b.maxX),
    maxY: Math.max(a.maxY, b.maxY),
  };
}
export const intersects = (a: Bounds, b: Bounds) =>
  a.minX <= b.maxX && b.minX <= a.maxX && a.minY <= b.maxY && b.minY <= a.maxY;

// ---- Shapes -------------------------------------------------------------------

export type Tool = 'pen' | 'rect' | 'ellipse' | 'line' | 'arrow';
export const TOOLS: readonly Tool[] = ['pen', 'rect', 'ellipse', 'line', 'arrow'];
export const isShape = (t: Tool) => t !== 'pen';

/** Normalized rectangle between two corners. */
export function rectOf(a: Point, b: Point) {
  return { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), w: Math.abs(b.x - a.x), h: Math.abs(b.y - a.y) };
}
export function ellipseOf(a: Point, b: Point) {
  return { cx: (a.x + b.x) / 2, cy: (a.y + b.y) / 2, rx: Math.abs(b.x - a.x) / 2, ry: Math.abs(b.y - a.y) / 2 };
}

/** The two barbs of an arrowhead at `tip`, sized for a stroke of `width`. */
export function arrowHead(from: Point, tip: Point, width: number): [Point, Point] {
  const angle = Math.atan2(tip.y - from.y, tip.x - from.x);
  const len = Math.min(Math.max(10, width * 4), Math.hypot(tip.x - from.x, tip.y - from.y) * 0.6 || 10);
  const spread = Math.PI / 7;
  return [
    { x: tip.x - len * Math.cos(angle - spread), y: tip.y - len * Math.sin(angle - spread) },
    { x: tip.x - len * Math.cos(angle + spread), y: tip.y - len * Math.sin(angle + spread) },
  ];
}

const r = (n: number) => Math.round(n * 100) / 100;
/**
 * SVG path data for a freehand stroke, smoothed with quadratic curves through
 * segment midpoints. Works for react-native-svg's Path as well as the DOM.
 */
export function smoothPath(points: Point[]) {
  if (!points.length) return '';
  const [first] = points;
  if (points.length === 1) return `M${r(first.x)} ${r(first.y)}l0.01 0`;
  if (points.length === 2)
    return `M${r(first.x)} ${r(first.y)}L${r(points[1].x)} ${r(points[1].y)}`;
  let d = `M${r(first.x)} ${r(first.y)}`;
  for (let i = 1; i < points.length - 1; i++) {
    const p = points[i],
      n = points[i + 1];
    d += `Q${r(p.x)} ${r(p.y)} ${r((p.x + n.x) / 2)} ${r((p.y + n.y) / 2)}`;
  }
  const last = points[points.length - 1];
  return d + `L${r(last.x)} ${r(last.y)}`;
}

/** Path data for any tool's points, so each screen needs one element type. */
export function shapePath(tool: Tool, points: Point[], width: number) {
  if (tool === 'pen' || points.length < 2) return smoothPath(points);
  const a = points[0],
    b = points[points.length - 1];
  if (tool === 'rect') {
    const { x, y, w, h } = rectOf(a, b);
    return `M${r(x)} ${r(y)}h${r(w)}v${r(h)}h${r(-w)}Z`;
  }
  if (tool === 'ellipse') {
    const { cx, cy, rx, ry } = ellipseOf(a, b);
    if (!rx || !ry) return `M${r(a.x)} ${r(a.y)}L${r(b.x)} ${r(b.y)}`;
    return `M${r(cx - rx)} ${r(cy)}a${r(rx)} ${r(ry)} 0 1 0 ${r(rx * 2)} 0a${r(rx)} ${r(ry)} 0 1 0 ${r(-rx * 2)} 0Z`;
  }
  const line = `M${r(a.x)} ${r(a.y)}L${r(b.x)} ${r(b.y)}`;
  if (tool === 'line') return line;
  const [l, rt] = arrowHead(a, b, width);
  return `${line}M${r(l.x)} ${r(l.y)}L${r(b.x)} ${r(b.y)}L${r(rt.x)} ${r(rt.y)}`;
}

/** The polyline the eraser tests against, in world units. */
export function outline(tool: Tool, points: Point[]): Point[] {
  if (tool === 'pen' || points.length < 2) return points;
  const a = points[0],
    b = points[points.length - 1];
  if (tool === 'rect') {
    const { x, y, w, h } = rectOf(a, b);
    return [
      { x, y },
      { x: x + w, y },
      { x: x + w, y: y + h },
      { x, y: y + h },
      { x, y },
    ];
  }
  if (tool === 'ellipse') {
    const { cx, cy, rx, ry } = ellipseOf(a, b);
    return Array.from({ length: 49 }, (_, i) => {
      const t = (i / 48) * Math.PI * 2;
      return { x: cx + rx * Math.cos(t), y: cy + ry * Math.sin(t) };
    });
  }
  return [a, b];
}

/** Distance from `p` to the polyline `line`. */
export function distanceTo(line: Point[], p: Point) {
  if (!line.length) return Infinity;
  if (line.length === 1) return Math.hypot(p.x - line[0].x, p.y - line[0].y);
  let best = Infinity;
  for (let i = 1; i < line.length; i++) {
    const a = line[i - 1],
      b = line[i];
    const dx = b.x - a.x,
      dy = b.y - a.y;
    const len = dx * dx + dy * dy;
    const t = len ? Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / len)) : 0;
    best = Math.min(best, Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy)));
  }
  return best;
}
