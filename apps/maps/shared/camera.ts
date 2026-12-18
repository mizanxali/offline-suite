import type { Box, Pack, Point } from './pack';

// The view onto the map. `x`/`y` is the world point (metres) at the centre of
// the viewport and `scale` is screen pixels per metre. The map never rotates.
export type Camera = { x: number; y: number; scale: number };
export type Size = { width: number; height: number };

export const MAX_SCALE = 6;

export function minScale(pack: Pack, size: Size) {
  return Math.min(size.width / pack.width, size.height / pack.height) * 0.7;
}

export function fit(pack: Pack, size: Size): Camera {
  return {
    x: pack.width / 2,
    y: pack.height / 2,
    scale: Math.min(size.width / pack.width, size.height / pack.height),
  };
}

// Keeps the centre inside the region and the zoom within bounds.
export function clamp(cam: Camera, pack: Pack, size: Size): Camera {
  const scale = Math.max(minScale(pack, size), Math.min(MAX_SCALE, cam.scale));
  return {
    scale,
    x: Math.max(0, Math.min(pack.width, cam.x)),
    y: Math.max(0, Math.min(pack.height, cam.y)),
  };
}

export const toScreen = (cam: Camera, size: Size, p: Point): Point => ({
  x: (p.x - cam.x) * cam.scale + size.width / 2,
  y: (p.y - cam.y) * cam.scale + size.height / 2,
});
export const toWorld = (cam: Camera, size: Size, p: Point): Point => ({
  x: (p.x - size.width / 2) / cam.scale + cam.x,
  y: (p.y - size.height / 2) / cam.scale + cam.y,
});

// Zooms by `factor` keeping the world point under `at` (screen) fixed.
export function zoomAt(cam: Camera, size: Size, at: Point, factor: number): Camera {
  const before = toWorld(cam, size, at);
  const scale = cam.scale * factor;
  return {
    scale,
    x: before.x - (at.x - size.width / 2) / scale,
    y: before.y - (at.y - size.height / 2) / scale,
  };
}
export const panBy = (cam: Camera, dx: number, dy: number): Camera => ({
  ...cam,
  x: cam.x - dx / cam.scale,
  y: cam.y - dy / cam.scale,
});

// The world box visible in the viewport, grown by `margin` screen pixels.
export function viewBox(cam: Camera, size: Size, margin = 0): Box {
  const hw = (size.width / 2 + margin) / cam.scale,
    hh = (size.height / 2 + margin) / cam.scale;
  return { x0: cam.x - hw, y0: cam.y - hh, x1: cam.x + hw, y1: cam.y + hh };
}

// A camera showing every point with some padding, no closer than `maxScale`.
export function frame(points: Point[], size: Size, pad = 60, maxScale = 2): Camera | null {
  if (!points.length) return null;
  const xs = points.map((p) => p.x),
    ys = points.map((p) => p.y);
  const x0 = Math.min(...xs),
    x1 = Math.max(...xs),
    y0 = Math.min(...ys),
    y1 = Math.max(...ys);
  const w = Math.max(1, x1 - x0),
    h = Math.max(1, y1 - y0);
  const scale = Math.min(maxScale, (size.width - pad * 2) / w, (size.height - pad * 2) / h);
  return { x: (x0 + x1) / 2, y: (y0 + y1) / 2, scale: Math.max(scale, 0.01) };
}

// Ground distance for a scale bar about `target` pixels wide.
export function scaleBar(cam: Camera, target = 90) {
  const m = target / cam.scale;
  const steps = [5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000];
  const meters = steps.reduce((best, s) => (s <= m ? s : best), steps[0]);
  return { meters, px: meters * cam.scale, label: meters >= 1000 ? `${meters / 1000} km` : `${meters} m` };
}
