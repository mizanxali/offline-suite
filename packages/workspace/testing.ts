import { Workspace, type Adapter, type Documents, type EngineEvent } from './index';

// Deterministic single-device document fixture for app views. It has no
// networking, conflict resolution, secure storage or persistence. For merges,
// offline edits, reconnection and restarts, use `createReplicas` from
// `@suite/workspace/replicas`, which runs the real SDK engine in Node.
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
  // Like the SDK: a flush reports a change only when there were edits to flush.
  const dirty = new Set<string>();
  const touch = (s: string, id: string) => dirty.add(key(s, id));
  // Like the SDK: positions past the end are refused rather than clamped.
  const range = (pos: number, n: number, length: number) => {
    if (!Number.isInteger(pos) || !Number.isInteger(n) || pos < 0 || n < 0)
      throw new TypeError('position and count must be nonnegative integers');
    if (pos + n > length) throw Error(`position ${pos + n} is out of range for length ${length}`);
  };
  const unsupported = async (): Promise<never> => {
    throw Error('Use a real SDK node for transport or device tests');
  };
  const data: Documents = {
    async createDoc(s, id) {
      doc(s, id);
    },
    async removeDoc(s, id) {
      docs.delete(key(s, id));
      dirty.delete(key(s, id));
      for (const k of maps.keys()) if (k.startsWith(key(s, id) + '/')) maps.delete(k);
      emit({ type: 'data_doc_removed', space_id: s, doc_id: id, by: 'local' });
    },
    // Drops the local copy only. With no peers in the fixture, nothing refills it.
    async deleteDoc(s, id) {
      docs.delete(key(s, id));
      dirty.delete(key(s, id));
      for (const k of maps.keys()) if (k.startsWith(key(s, id) + '/')) maps.delete(k);
    },
    async listSpaces() {
      return [...new Set([space, ...[...docs.keys()].map((k) => k.split('/')[0])])];
    },
    async listDocs(s) {
      return [...docs.keys()]
        .filter((k) => k.startsWith(s + '/'))
        .map((k) => k.slice(s.length + 1));
    },
    async mapSet(s, id, c, k, v) {
      fields(s, id, c).set(k, v);
      touch(s, id);
      const obj = (doc(s, id)[c] ??= Object.create(null)) as Record<string, unknown>;
      obj[k] = v.kind === 'attachment' ? v : v.kind === 'null' ? null : v.value;
    },
    async mapGet(s, id, c, k) {
      return fields(s, id, c).get(k) ?? null;
    },
    async mapDelete(s, id, c, k) {
      fields(s, id, c).delete(k);
      touch(s, id);
      const obj = doc(s, id)[c] as Record<string, unknown> | undefined;
      if (obj) delete obj[k];
    },
    async textValue(s, id, c) {
      return String(doc(s, id)[c] ?? '');
    },
    async textInsert(s, id, c, pos, v) {
      const a = Array.from(await data.textValue(s, id, c));
      range(pos, 0, a.length);
      a.splice(pos, 0, v);
      doc(s, id)[c] = a.join('');
      touch(s, id);
    },
    async textDelete(s, id, c, pos, n) {
      const a = Array.from(await data.textValue(s, id, c));
      range(pos, n, a.length);
      a.splice(pos, n);
      doc(s, id)[c] = a.join('');
      touch(s, id);
    },
    async listPush(s, id, c, v) {
      list(s, id, c).push(v.kind === 'attachment' ? v : v.kind === 'null' ? null : v.value);
      touch(s, id);
    },
    async listDelete(s, id, c, pos, n) {
      const items = list(s, id, c);
      range(pos, n, items.length);
      items.splice(pos, n);
      touch(s, id);
    },
    async listLength(s, id, c) {
      return ((doc(s, id)[c] as unknown[] | undefined) ?? []).length;
    },
    async counterValue(s, id, c) {
      return Number(doc(s, id)[c] ?? 0);
    },
    async counterIncrement(s, id, c, n) {
      doc(s, id)[c] = (await data.counterValue(s, id, c)) + n;
      touch(s, id);
    },
    async docJson(s, id) {
      return JSON.parse(JSON.stringify(doc(s, id)));
    },
    async docSize(s, id) {
      return JSON.stringify(doc(s, id)).length;
    },
    async flush(s, id) {
      if (dirty.delete(key(s, id))) emit({ type: 'data_changed', space_id: s, doc_id: id });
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
      has: async (key) => files.has(key),
      remove: async (key) => {
        files.delete(key);
      },
      provide: unsupported,
    },
    // No peers: a group needs a real SDK node (`createReplicas`).
    groups: {
      create: unsupported,
      invite: unsupported,
      remove: unsupported,
      info: async () => null,
      list: async () => [],
      connect: unsupported,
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
