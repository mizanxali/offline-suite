import { Workspace, parseDevice, type Documents, type EngineEvent } from '@suite/workspace';
import { fromByteArray, toByteArray } from '@suite/workspace/files';
import { startWorker, type Model, type ModelStatus } from '../../apps/ai/shared/worker';

export type MacStatus = { address: string; nearby: string[]; lan: boolean; bluetooth: boolean };
declare global {
  interface Window {
    webkit?: {
      messageHandlers: {
        suite: { postMessage(request: { method: string; args: unknown[] }): Promise<unknown> };
      };
    };
  }
}
function call<T>(method: string, ...args: unknown[]): Promise<T> {
  return window.webkit!.messageHandlers.suite.postMessage({ method, args }) as Promise<T>;
}
const documents: Documents = {
  listDocs: (...a) => call('listDocs', ...a),
  listSpaces: () => call('listSpaces'),
  createDoc: (...a) => call('createDoc', ...a),
  removeDoc: (...a) => call('removeDoc', ...a),
  deleteDoc: (...a) => call('deleteDoc', ...a),
  mapSet: (...a) => call('mapSet', ...a),
  mapGet: (...a) => call('mapGet', ...a),
  mapDelete: (...a) => call('mapDelete', ...a),
  listPush: (...a) => call('listPush', ...a),
  listDelete: (...a) => call('listDelete', ...a),
  listLength: (...a) => call('listLength', ...a),
  textInsert: (...a) => call('textInsert', ...a),
  textDelete: (...a) => call('textDelete', ...a),
  textValue: (...a) => call('textValue', ...a),
  counterIncrement: (...a) => call('counterIncrement', ...a),
  counterValue: (...a) => call('counterValue', ...a),
  docJson: (...a) => call('docJson', ...a),
  docSize: (...a) => call('docSize', ...a),
  flush: (...a) => call('flush', ...a),
  flushAll: () => call('flushAll'),
  fetchAttachment: (...a) => call('fetchAttachment', ...a),
  fetchAttachmentFrom: (...a) => call('fetchAttachmentFrom', ...a),
  declineAttachment: (...a) => call('declineAttachment', ...a),
};

export async function openMac() {
  const initial = await call<MacStatus>('status');
  const workspace = await Workspace.open({
    address: initial.address,
    data: documents,
    storage: {
      hash: (b) => call('hash', fromByteArray(b)),
      provide: (s, p, h, b) => call('provideAttachment', s, p, h, fromByteArray(b)),
      write: (key, b) => call('write', key, fromByteArray(b)),
      async read(key) {
        const value = await call<string | null>('read', key);
        return value ? toByteArray(value) : null;
      },
      has: (key) => call('has', key),
      remove: (key) => call('remove', key),
    },
    groups: {
      create: (name) => call('createGroup', name),
      invite: (space, peer) => call('inviteToGroup', space, peer),
      remove: (space, peer) => call('removeFromGroup', space, peer),
      info: (space) => call('groupInfo', space),
      list: () => call('listGroups'),
      connect: (peer) => call('connect', peer),
    },
    personalSpaceId: () => call('personalSpaceId'),
    listLinkedDevices: () => call('listLinkedDevices'),
    createPersonalSpace: () => call('createPersonalSpace'),
    issue: () => call('issue', 120),
    join: (code) => call('join', code),
    unlink: (id) => call('unlink', id),
    send: (peer, content, ephemeral) => call('send', peer, content, ephemeral),
    listen(fn) {
      const handle = (e: Event) => fn((e as CustomEvent<EngineEvent>).detail);
      window.addEventListener('sdk-event', handle);
      for (const peer_id of initial.nearby) fn({ type: 'neighbor_discovered', peer_id });
      return () => window.removeEventListener('sdk-event', handle);
    },
    async stop() {
      /* The native host owns the engine across window closures. */
    },
  });
  // Model name from the engine (system_profiler); an older engine has no `device` call.
  void call<unknown>('device')
    .then(parseDevice, () => null)
    .then((info) => workspace.describe(info ?? { brand: 'Apple', model: 'Mac', kind: 'computer' }));
  // Answers AI requests from every linked device with Apple's on-device model
  // (Host.swift). It lives as long as the app, not the AI screen, so the phone
  // gets answers while the window is closed or another app is open.
  const ai: Model = {
    label: 'Apple on-device model',
    status: () => call<ModelStatus>('aiStatus'),
    generate: (instructions, prompt) => call<string>('aiGenerate', instructions, prompt),
  };
  startWorker(workspace, ai, { log: (message, error) => console.warn(message, error) });
  if (!initial.lan)
    workspace.report(
      'Wi-Fi discovery is unavailable. Check Local Network access in Settings, then retry in Devices.',
    );
  return {
    workspace,
    mac: {
      status: () => call<MacStatus>('status'),
      retry: () => call<MacStatus>('discover'),
      bluetooth: (enabled: boolean) => call<MacStatus>('bluetooth', enabled),
      copy: (text: string) => call<void>('copy', text),
    },
  };
}
export type MacRuntime = Awaited<ReturnType<typeof openMac>>;

export const openClient = openMac;
