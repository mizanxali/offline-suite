// Byte helpers that run unchanged in browsers, the Mac's WKWebView, Hermes on
// iPhone and Node: SHA-256 for verifying cached and received bytes, and
// content sniffing so a preview never trusts a replicated name or MIME type.
// The portable hashing and text helpers live in `@suite/workspace/bytes`.
export {
  decodeText,
  encodeText,
  formatSize,
  matches,
  sha256,
  sha256Sync,
} from '@suite/workspace/bytes';

export type Kind = 'pdf' | 'image' | 'text' | 'other';
export type Sniffed = { kind: Kind; mime: string };

const starts = (b: Uint8Array, sig: number[], at = 0) => sig.every((v, i) => b[at + i] === v);

function utf8Text(b: Uint8Array) {
  const n = Math.min(b.length, 64 * 1024);
  for (let i = 0; i < n;) {
    const c = b[i];
    if (c === 0) return false;
    if (c < 0x80) {
      i++;
      continue;
    }
    const len =
      c >= 0xc2 && c <= 0xdf ? 2 : c >= 0xe0 && c <= 0xef ? 3 : c >= 0xf0 && c <= 0xf4 ? 4 : 0;
    if (!len) return false;
    // A sequence cut off by the sample limit still counts as text.
    for (let j = 1; j < len; j++) if (i + j < n && (b[i + j] & 0xc0) !== 0x80) return false;
    i += len;
  }
  return true;
}

/**
 * The preview type of some bytes, from their content only. A replicated name
 * or MIME type is chosen by whoever wrote it, so an `.pdf` holding HTML is
 * still shown as text, never rendered as a page.
 */
export function sniff(bytes: Uint8Array): Sniffed {
  const b = bytes;
  if (starts(b, [0x25, 0x50, 0x44, 0x46, 0x2d])) return { kind: 'pdf', mime: 'application/pdf' };
  if (starts(b, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
    return { kind: 'image', mime: 'image/png' };
  if (starts(b, [0xff, 0xd8, 0xff])) return { kind: 'image', mime: 'image/jpeg' };
  if (starts(b, [0x47, 0x49, 0x46, 0x38])) return { kind: 'image', mime: 'image/gif' };
  if (starts(b, [0x52, 0x49, 0x46, 0x46]) && starts(b, [0x57, 0x45, 0x42, 0x50], 8))
    return { kind: 'image', mime: 'image/webp' };
  if (b.length && utf8Text(b)) return { kind: 'text', mime: 'text/plain;charset=utf-8' };
  return { kind: 'other', mime: 'application/octet-stream' };
}

const byExt: Record<string, string> = {
  pdf: 'application/pdf',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  heic: 'image/heic',
  txt: 'text/plain',
  md: 'text/markdown',
  csv: 'text/csv',
  json: 'application/json',
  zip: 'application/zip',
  mp4: 'video/mp4',
  mov: 'video/quicktime',
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};
/** A display MIME type from a file name, for icons only. Previews use `sniff`. */
export function guessMime(name: string) {
  const ext = name.toLowerCase().split('.').pop() ?? '';
  return byExt[ext] ?? 'application/octet-stream';
}
