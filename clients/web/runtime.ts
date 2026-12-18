import { browserStorage } from './storage';
import { OfflineNode, WebRtcCarrier, type EngineEvent } from '@offline-protocol/web';
import workerUrl from '@offline-protocol/web/worker.js?worker&url';
import { Workspace } from '@suite/workspace';
import { APP_LABEL } from '@suite/contracts';
import { browserDevice } from './device';

export async function openBrowser(profile = 'default') {
  const node = await OfflineNode.start({
    appLabel: APP_LABEL,
    profile,
    storage: 'durable',
    workerUrl,
  });
  const carrier = new WebRtcCarrier(node);
  const workspace = await Workspace.open({
    storage: browserStorage(node.data, node.address),
    address: node.address,
    data: node.data,
    groups: {
      create: async (name) => (await node.createGroup(name)).group_id,
      invite: (space, peer) => node.inviteToGroup(space, peer),
      remove: (space, peer) => node.removeFromGroup(space, peer),
      async info(space) {
        const g = await node.groupInfo(space);
        return g && { id: g.group_id, name: g.name ?? null, members: g.members };
      },
      // The web binding has no group listing: the workspace checks every data space.
      list: async () => [],
      connect: async (peer) => {
        await node.establishSecureSession(peer);
      },
    },
    personalSpaceId: () => node.personalSpaceId(),
    listLinkedDevices: () => node.listLinkedDevices(),
    createPersonalSpace: () => node.createPersonalSpace(),
    issue: () => node.createDeviceLinkCode({ ttlSecs: 120 }),
    join: (code) => node.linkDeviceWithCode(code),
    unlink: (address) => node.unlinkDevice(address),
    send: (peer, content, ephemeral) => node.sendMessage(peer, content, { ephemeral }),
    listen(fn) {
      const handler = (e: Event) => fn((e as CustomEvent<EngineEvent>).detail);
      const failed = () => fn({ type: 'fatal' });
      node.addEventListener('event', handler);
      node.addEventListener('fatal', failed);
      return () => {
        node.removeEventListener('event', handler);
        node.removeEventListener('fatal', failed);
      };
    },
    async stop() {
      carrier.close();
      await node.stop();
    },
  });
  workspace.describe(browserDevice());
  const flush = () => {
    if (document.hidden)
      void workspace.data.flushAll().catch(() => workspace.report('Could not save local changes.'));
  };
  document.addEventListener('visibilitychange', flush);
  return {
    workspace,
    dial: (code: string) => carrier.dial(code.trim()),
    async close() {
      document.removeEventListener('visibilitychange', flush);
      await workspace.close();
    },
  };
}
export type BrowserRuntime = Awaited<ReturnType<typeof openBrowser>>;

export const openClient = openBrowser;
