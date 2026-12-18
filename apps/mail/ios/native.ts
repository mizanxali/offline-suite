import { Share } from 'react-native';
import FS from 'react-native-fs';
import { errorCodes, isErrorWithCode, pick } from '@react-native-documents/picker';
import { errorCodes as viewerErrors, isErrorWithCode as isViewerError, viewDocument } from '@react-native-documents/viewer';
import { fromByteArray, toByteArray } from '@suite/workspace/files';
import { cleanFileName, MAX_SHARED_BYTES } from '../shared/schema';
import { formatSize, guessMime } from '../shared/bytes';

// The system Files picker for attachments and Quick Look for opening them,
// both on the device. The picker copies the chosen file into this app's tmp
// folder (import mode); Mail removes that copy once the bytes are stored.

const OPEN_DIR = FS.CachesDirectoryPath + '/MailOpen';
const plainPath = (uri: string) => decodeURIComponent(uri.replace(/^file:\/\//, ''));

export type Chosen = { bytes: Uint8Array; name: string; mime: string } | { problem: string } | null;

/** One file from the Files picker, read after its size is checked, or null on cancel. */
export async function chooseFile(): Promise<Chosen> {
  let picked;
  try {
    [picked] = await pick({ mode: 'import' });
  } catch (e) {
    if (isErrorWithCode(e) && e.code === errorCodes.OPERATION_CANCELED) return null;
    throw e;
  }
  if (!picked || picked.error || !picked.uri) return { problem: 'Could not read that file.' };
  const path = plainPath(picked.uri);
  const name = picked.name ?? 'File';
  try {
    const size = picked.size ?? Number((await FS.stat(path)).size);
    if (size > MAX_SHARED_BYTES) return { problem: `“${name}” is ${formatSize(size)}. Files can be up to 8 MB.` };
    if (size < 1) return { problem: `“${name}” is empty.` };
    const bytes = toByteArray(await FS.readFile(path, 'base64'));
    return { bytes, name, mime: picked.type || guessMime(name) };
  } finally {
    void FS.unlink(path).catch(() => {});
  }
}

/**
 * Opens verified attachment bytes in Quick Look, from a copy in Caches under
 * the attachment's name. Types Quick Look cannot show go to the share sheet.
 */
export async function openInQuickLook(bytes: Uint8Array, hash: string, name: string, mime: string) {
  const dir = `${OPEN_DIR}/${hash.slice(0, 16)}`;
  await FS.mkdir(dir);
  const path = `${dir}/${cleanFileName(name)}`;
  if (!(await FS.exists(path))) await FS.writeFile(path, fromByteArray(bytes), 'base64');
  try {
    await viewDocument({ uri: 'file://' + path, headerTitle: name, mimeType: mime, presentationStyle: 'pageSheet' });
  } catch (e) {
    if (isViewerError(e) && e.code === viewerErrors.UNABLE_TO_OPEN_FILE_TYPE)
      await Share.share({ url: 'file://' + path, title: name });
    else throw e;
  }
}
