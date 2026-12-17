import { Workspace, type Adapter, type Documents, type EngineEvent } from './index';

// Deterministic local document fixture for app views. The browser integration
// tests use two real SDK nodes for conflict resolution and transport behavior.
export async function createTestWorkspace() {
  const space = 'group:fixture';
  const docs = new Map<string, Record<string, unknown>>();
  let emit = (event: EngineEvent) => {};
  const key = (s: string, id: string) => s + '/' + id;
  function doc(s: string, id: string) {
    const k = key(s, id);
    if (!docs.has(k)) docs.set(k, {});
    return docs.get(k)!;
  }
  const maps = new Map<string, Map<string, Awaited<ReturnType<Documents['mapGet']>>>>();
  function fields(s: string, id: string, c: string) {
    const k = key(s, id) + '/' + c;
    if (!maps.has(k)) maps.set(k, new Map());
    return maps.get(k)!;
  }
  const list = (s: string, id: string, c: string) => (doc(s, id)[c] ??= []) as unknown[];
  const unsupported = async (): Promise<never> => {
    throw Error('Use a real SDK node for transport or device tests');
  };
  const data: Documents = {
    async createDoc(s, id) {
      doc(s, id);
    },
    async removeDoc(s, id) {
      docs.delete(key(s, id));
      for (const k of maps.keys()) if (k.startsWith(key(s, id) + '/')) maps.delete(k);
      emit({ type: 'data_doc_removed', space_id: s, doc_id: id, by: 'local' });
    },
    async listDocs(s) {
      return [...docs.keys()]
        .filter((k) => k.startsWith(s + '/'))
        .map((k) => k.slice(s.length + 1));
    },
    async mapSet(s, id, c, k, v) {
      fields(s, id, c).set(k, v);
      const obj = (doc(s, id)[c] ??= Object.create(null)) as Record<string, unknown>;
      obj[k] = v.kind === 'attachment' ? v : v.kind === 'null' ? null : v.value;
    },
    async mapGet(s, id, c, k) {
      return fields(s, id, c).get(k) ?? null;
    },
    async mapDelete(s, id, c, k) {
      fields(s, id, c).delete(k);
      const obj = doc(s, id)[c] as Record<string, unknown> | undefined;
      if (obj) delete obj[k];
    },
    async textValue(s, id, c) {
      return String(doc(s, id)[c] ?? '');
    },
    async textInsert(s, id, c, pos, v) {
      const a = Array.from(await data.textValue(s, id, c));
      a.splice(pos, 0, v);
      doc(s, id)[c] = a.join('');
    },
    async textDelete(s, id, c, pos, n) {
      const a = Array.from(await data.textValue(s, id, c));
      a.splice(pos, n);
      doc(s, id)[c] = a.join('');
    },
    async listPush(s, id, c, v) {
      list(s, id, c).push(v.kind === 'attachment' ? v : v.kind === 'null' ? null : v.value);
    },
    async listDelete(s, id, c, pos, n) {
      list(s, id, c).splice(pos, n);
    },
    async listLength(s, id, c) {
      return list(s, id, c).length;
    },
    async counterValue(s, id, c) {
      return Number(doc(s, id)[c] ?? 0);
    },
    async counterIncrement(s, id, c, n) {
      doc(s, id)[c] = (await data.counterValue(s, id, c)) + n;
    },
    async docJson(s, id) {
      return JSON.parse(JSON.stringify(doc(s, id)));
    },
    async docSize(s, id) {
      return JSON.stringify(doc(s, id)).length;
    },
    async flush(s, id) {
      emit({ type: 'data_changed', space_id: s, doc_id: id });
    },
    async flushAll() {
      for (const name of docs.keys()) {
        const [s, id] = name.split('/');
        await data.flush(s, id);
      }
    },
    fetchAttachment: unsupported,
    fetchAttachmentFrom: unsupported,
    declineAttachment: unsupported,
  };
  const files = new Map<string, Uint8Array>();
  const adapter: Adapter = {
    storage: {
      async hash(b) {
        const raw = await crypto.subtle.digest('SHA-256', Uint8Array.from(b));
        return Array.from(new Uint8Array(raw), (v) => v.toString(16).padStart(2, '0')).join('');
      },
      read: async (key) => files.get(key)?.slice() ?? null,
      write: async (key, b) => {
        files.set(key, b.slice());
      },
      provide: unsupported,
    },
    address: 'test-device',
    data,
    personalSpaceId: async () => space,
    listLinkedDevices: async () => ['test-device'],
    createPersonalSpace: async () => space,
    issue: unsupported,
    join: unsupported,
    unlink: unsupported,
    send: unsupported,
    listen(fn) {
      emit = fn;
      return () => {
        emit = () => {};
      };
    },
    async stop() {},
  };
  return Workspace.open(adapter);
}
