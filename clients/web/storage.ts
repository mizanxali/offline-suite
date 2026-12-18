import type { DataStore } from '@offline-protocol/web';
import type { Storage } from '@suite/workspace/files';
export function browserStorage(data: DataStore, address: string): Storage {
  const dir = async () =>
    (await navigator.storage.getDirectory()).getDirectoryHandle('suite-assets-' + address, {
      create: true,
    });
  return {
    hash: (b) => data.attachmentHash(Uint8Array.from(b)),
    provide: (s, p, h, b) => data.provideAttachment(s, p, h, Uint8Array.from(b)),
    async write(key, bytes) {
      const file = await (await dir()).getFileHandle(key, { create: true });
      const stream = await file.createWritable();
      try {
        await stream.write(Uint8Array.from(bytes));
        await stream.close();
      } catch (e) {
        await stream.abort().catch(() => {});
        throw e;
      }
    },
    async has(key) {
      try {
        await (await dir()).getFileHandle(key);
        return true;
      } catch (e) {
        if (e instanceof DOMException && e.name === 'NotFoundError') return false;
        throw e;
      }
    },
    async remove(key) {
      try {
        await (await dir()).removeEntry(key);
      } catch (e) {
        if (!(e instanceof DOMException && e.name === 'NotFoundError')) throw e;
      }
    },
    async read(key) {
      try {
        const file = await (await dir()).getFileHandle(key);
        return new Uint8Array(await (await file.getFile()).arrayBuffer());
      } catch (e) {
        if (e instanceof DOMException && e.name === 'NotFoundError') return null;
        throw e;
      }
    },
  };
}
