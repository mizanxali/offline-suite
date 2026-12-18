import type { MakeThumbnail } from '../shared/photos';
import { THUMB_EDGE, THUMB_MAX } from '../shared/schema';

// Browser and macOS WKWebView thumbnail maker: decode with createImageBitmap,
// scale on a canvas, encode JPEG, lowering quality until it fits THUMB_MAX.
// HEIC decodes in Safari/WKWebView but not in Chromium; there it returns null
// and the shared fallback applies.

const blobOf = (bytes: Uint8Array, type: string) => new Blob([Uint8Array.from(bytes)], { type });

function encode(canvas: HTMLCanvasElement, quality: number) {
  return new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', quality));
}

export const makeThumbnail: MakeThumbnail = async (bytes, mime) => {
  if (typeof createImageBitmap !== 'function' || typeof document === 'undefined') return null;
  const bitmap = await createImageBitmap(blobOf(bytes, mime));
  try {
    const { width: sw, height: sh } = bitmap;
    if (!sw || !sh) return null;
    const scale = Math.min(1, THUMB_EDGE / Math.max(sw, sh));
    const width = Math.max(1, Math.round(sw * scale));
    const height = Math.max(1, Math.round(sh * scale));
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    // JPEG has no alpha: paint a background for transparent PNGs.
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, width, height);
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(bitmap, 0, 0, width, height);
    for (const q of [0.8, 0.65, 0.5, 0.35]) {
      const blob = await encode(canvas, q);
      if (!blob) return null;
      if (blob.size <= THUMB_MAX)
        return {
          bytes: new Uint8Array(await blob.arrayBuffer()),
          mime: 'image/jpeg',
          width,
          height,
          sourceWidth: sw,
          sourceHeight: sh,
        };
    }
    return null;
  } finally {
    bitmap.close();
  }
};

/** A blob URL for local bytes. Release with `URL.revokeObjectURL`. */
export const blobUrl = (bytes: Uint8Array) => URL.createObjectURL(blobOf(bytes, ''));
export const revoke = (url: string) => URL.revokeObjectURL(url);
