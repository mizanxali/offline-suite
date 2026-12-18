// Byte helpers for Mail. The portable SHA-256, base64, text and size helpers
// are shared with Drive, Slides and Sites in `@suite/workspace/bytes`, which
// runs unchanged in browsers, the Mac's WKWebView, Hermes on iPhone and Node.
export {
  encodeText,
  formatSize,
  fromBase64,
  matches,
  sha256,
  sha256Sync,
  toBase64,
} from '@suite/workspace/bytes';

const byExt: Record<string, string> = {
  pdf: 'application/pdf',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  txt: 'text/plain',
  md: 'text/markdown',
  csv: 'text/csv',
  json: 'application/json',
};
/** A display MIME type from a file name. Display only. */
export function guessMime(name: string) {
  return byExt[name.toLowerCase().split('.').pop() ?? ''] ?? 'application/octet-stream';
}
