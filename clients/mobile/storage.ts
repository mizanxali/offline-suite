import type { DataStore } from '@offline-protocol/mesh-sdk';
import { fromByteArray, toByteArray, type Storage } from '@suite/workspace/files';
import FS from 'react-native-fs';
import { appSupportDir } from '@suite/ui/native';
export function phoneStorage(data: DataStore): Storage {
  const base = appSupportDir + '/SuiteAssets/';
  return {
    hash: (bytes) => data.attachmentHash(fromByteArray(bytes)),
    provide: (s, p, h, bytes) => data.provideAttachment(s, p, h, fromByteArray(bytes)),
    async write(key, bytes) {
      await FS.mkdir(base, { NSURLIsExcludedFromBackupKey: true });
      await FS.writeFile(base + key, fromByteArray(bytes), 'base64');
    },
    has: (key) => FS.exists(base + key),
    async remove(key) {
      if (await FS.exists(base + key)) await FS.unlink(base + key);
    },
    async read(key) {
      return (await FS.exists(base + key))
        ? toByteArray(await FS.readFile(base + key, 'base64'))
        : null;
    },
  };
}
