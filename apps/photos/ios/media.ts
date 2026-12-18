import { Image } from 'react-native';
import { shareFile } from '@suite/ui/native';
import FS from 'react-native-fs';
import ImageResizer from '@bam.tech/react-native-image-resizer';
import { launchImageLibrary } from 'react-native-image-picker';
import { fromByteArray, toByteArray } from '@suite/workspace/files';
import type { Image as PhotoImage, MakeThumbnail } from '../shared/photos';
import { ORIGINAL_MAX, THUMB_EDGE, THUMB_MAX, formatBytes, isImageMime } from '../shared/schema';

// Native image helpers for the iPhone screen. Everything runs on the device:
// the resizer decodes with UIKit, and the library picker is the system
// PHPicker, which runs out of process and needs no photo library permission.

const workDir = FS.CachesDirectoryPath + '/photos-work';
const shareDir = FS.CachesDirectoryPath + '/photos-share';
const unique = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);

const EXT: Record<string, string> = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'image/heic': '.heic',
  'image/heif': '.heif',
};
const extFor = (mime: string) => EXT[mime.toLowerCase()] ?? '.img';
const plainPath = (uri: string) => decodeURIComponent(uri.replace(/^file:\/\//, ''));

function sizeOf(uri: string) {
  return new Promise<{ width: number; height: number } | null>((resolve) =>
    Image.getSize(
      uri,
      (width, height) => resolve({ width, height }),
      () => resolve(null),
    ),
  );
}

/**
 * Scales the longest edge to 320 px and encodes JPEG, lowering quality until
 * it fits 256 KiB, like the web screen's canvas maker. Returns null for bytes
 * UIKit cannot decode, so the shared fallback applies.
 */
export const makeThumbnail: MakeThumbnail = async (bytes, mime) => {
  if (!isImageMime(mime)) return null;
  await FS.mkdir(workDir);
  const source = `${workDir}/${unique()}${extFor(mime)}`;
  await FS.writeFile(source, fromByteArray(bytes), 'base64');
  try {
    const dims = await sizeOf('file://' + source);
    for (const quality of [80, 65, 50, 35]) {
      const out = await ImageResizer.createResizedImage(
        'file://' + source,
        THUMB_EDGE,
        THUMB_EDGE,
        'JPEG',
        quality,
        0,
        workDir,
        false,
        { mode: 'contain', onlyScaleDown: true },
      );
      try {
        if (out.size > 0 && out.size <= THUMB_MAX)
          return {
            bytes: toByteArray(await FS.readFile(out.path, 'base64')),
            mime: 'image/jpeg',
            width: Math.round(out.width),
            height: Math.round(out.height),
            sourceWidth: dims?.width ?? 0,
            sourceHeight: dims?.height ?? 0,
          };
      } finally {
        void FS.unlink(out.path).catch(() => {});
      }
    }
    return null;
  } finally {
    void FS.unlink(source).catch(() => {});
  }
};

export type Picked = { images: PhotoImage[]; skipped: string[] };

/**
 * Lets the person choose photos from the library with the system picker.
 * HEIC is converted to JPEG ("compatible") so every device can show it.
 * Photos over 8 MB are skipped before they are read.
 */
export async function pickFromLibrary(limit = 20): Promise<Picked | null> {
  const result = await launchImageLibrary({
    mediaType: 'photo',
    selectionLimit: limit,
    assetRepresentationMode: 'compatible',
    includeBase64: false,
    includeExtra: false,
  });
  if (result.didCancel) return null;
  if (result.errorCode) throw Error(result.errorMessage || result.errorCode);
  const images: PhotoImage[] = [];
  const skipped: string[] = [];
  for (const a of result.assets ?? []) {
    if (!a.uri) continue;
    const path = plainPath(a.uri);
    const name = a.fileName || `Photo ${new Date().toISOString().slice(0, 10)}${extFor(a.type ?? '')}`;
    try {
      const size = a.fileSize ?? Number((await FS.stat(path)).size);
      if (size > ORIGINAL_MAX) {
        skipped.push(`${name} (${formatBytes(size)})`);
        continue;
      }
      images.push({
        bytes: toByteArray(await FS.readFile(path, 'base64')),
        name,
        mime: a.type || 'image/jpeg',
        width: a.width,
        height: a.height,
        // The picker reports the capture date only with full library access,
        // which Import does not ask for, so the import time stands in.
        taken: Date.now(),
        source: 'import',
      });
    } finally {
      // The picker's copy in tmp; the shared file cache now owns the bytes.
      void FS.unlink(path).catch(() => {});
    }
  }
  return { images, skipped };
}

/**
 * Opens the share sheet for a cached image so the person can choose
 * Save Image (camera roll), AirDrop or Save to Files. The copy is named with
 * a real extension so iOS offers the image actions.
 */
export async function shareImage(bytes: Uint8Array, hash: string, mime: string, title: string) {
  await FS.mkdir(shareDir);
  const path = `${shareDir}/${hash.slice(0, 16)}${extFor(mime)}`;
  if (!(await FS.exists(path))) await FS.writeFile(path, fromByteArray(bytes), 'base64');
  await shareFile(path, title, mime);
}
