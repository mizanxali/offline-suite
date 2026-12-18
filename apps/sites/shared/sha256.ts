// SHA-256 of a string's UTF-8 bytes. Published page snapshots are named by
// this hash, so a reader can check that what it holds is exactly what was
// published. Synchronous and dependency-free because Hermes on iPhone has no
// `crypto.subtle`. The implementation is shared in `@suite/workspace/bytes`.
import { encodeText, sha256Sync, sha256Text } from '@suite/workspace/bytes';

/** UTF-8 bytes of `text`. Lone surrogates become U+FFFD, as TextEncoder does. */
export const utf8 = encodeText;
export const sha256Bytes = sha256Sync;
export const sha256 = sha256Text;
