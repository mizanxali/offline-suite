import FS from 'react-native-fs';
import { pickedPaths, shareFile } from '@suite/ui/native';
import { errorCodes, isErrorWithCode, pick } from '@react-native-documents/picker';
import { errorCodes as viewerErrors, isErrorWithCode as isViewerError, viewDocument } from '@react-native-documents/viewer';

// The system Files picker and Quick Look for the iPhone screen. Both are
// local: the picker copies the chosen files into this app's tmp folder
// (import mode), and Quick Look renders PDFs and other documents on the device.

export type PickedFile = { name: string; path: string; size: number | null; mime: string | null };


/** Files chosen in the Files picker (On My iPhone, iCloud Drive, other providers), or [] on cancel. */
export async function pickFiles(multiple: boolean): Promise<PickedFile[]> {
  try {
    const picked = (await pick({ mode: 'import', allowMultiSelection: multiple })).filter(
      (f) => !f.error && f.uri,
    );
    const paths = await pickedPaths(picked);
    return picked.flatMap((f, i) => {
      const path = paths[i];
      return path ? [{ name: f.name ?? 'Untitled', path, size: f.size, mime: f.type }] : [];
    });
  } catch (e) {
    if (isErrorWithCode(e) && e.code === errorCodes.OPERATION_CANCELED) return [];
    throw e;
  }
}

/** The size on disk when the picker did not report one. */
export async function sizeOf(f: PickedFile) {
  return f.size ?? Number((await FS.stat(f.path)).size);
}

/** Drops the picker's temporary copy once the bytes are in the file cache. */
export const discard = (f: PickedFile) => void FS.unlink(f.path).catch(() => {});

/**
 * Shows a local file in Quick Look over the app (PDF pages, images, office
 * documents). Falls back to the share sheet for types Quick Look cannot open.
 */
export async function preview(path: string, title: string, mime?: string) {
  try {
    await viewDocument({ uri: 'file://' + path, headerTitle: title, mimeType: mime, presentationStyle: 'pageSheet' });
  } catch (e) {
    if (isViewerError(e) && e.code === viewerErrors.UNABLE_TO_OPEN_FILE_TYPE) await share(path, title);
    else throw e;
  }
}

/** The share sheet for a local file: other apps, AirDrop, Save to Files. */
export const share = (path: string, title: string) => shareFile(path, title);
