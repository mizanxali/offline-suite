import { phoneStorage } from './storage';
import { AppState } from 'react-native';
import { DataStore, OfflineProtocol } from '@offline-protocol/mesh-sdk';
import { Workspace } from '@suite/workspace';
import { APP_LABEL } from '@suite/contracts';

export async function openPhone(profile = 'default') {
  const sdk = new OfflineProtocol({
    appLabel: APP_LABEL,
    profile,
    transports: {
      wifiDirect: { enabled: true },
      ble: { enabled: false },
      internet: { enabled: false },
    },
  });
  // Capture initial discovery and delivery events while identity storage opens.
  type NativeEvent = import('@offline-protocol/mesh-sdk').ProtocolEvent;
  const early: NativeEvent[] = [];
  const queue = (e: NativeEvent) => {
    early.push(e);
  };
  sdk.on('all', queue);
  await sdk.start();
  const address = await sdk.localAddress();
  if (!address) {
    await sdk.destroy();
    throw Error('Missing local identity');
  }
  const data = new DataStore();
  const workspace = await Workspace.open({
    storage: phoneStorage(data),
    address,
    data,
    groups: {
      create: async (name) => (await sdk.meshCreateGroup(name)).groupId,
      invite: (space, peer) => sdk.meshInviteToGroup(space, peer),
      remove: (space, peer) => sdk.meshRemoveFromGroup(space, peer),
      async info(space) {
        const g = await sdk.meshGetGroupInfo(space);
        return g && { id: g.groupId, name: g.groupName || null, members: g.memberIds };
      },
      list: () => sdk.meshListGroups(),
      connect: async (peer) => {
        await sdk.establishSecureSession(peer);
      },
    },
    personalSpaceId: () => sdk.personalSpaceId(),
    listLinkedDevices: () => sdk.listLinkedDevices(),
    createPersonalSpace: () => sdk.createPersonalSpace(),
    issue: () => sdk.createDeviceLinkCode(120),
    join: (code) => sdk.linkDeviceWithCode(code),
    unlink: (peer) => sdk.unlinkDevice(peer),
    send: (recipient, content, ephemeral) => sdk.sendMessage({ recipient, content, ephemeral }),
    listen(fn) {
      const handler = (event: NativeEvent) => fn({ ...event });
      sdk.off('all', queue);
      sdk.on('all', handler);
      for (const event of early.splice(0)) handler(event);
      return () => {
        sdk.off('all', handler);
      };
    },
    async stop() {
      await sdk.stop();
      await sdk.destroy();
    },
  });
  const sub = AppState.addEventListener('change', (next) => {
    if (next !== 'active')
      void data.flushAll().catch(() => workspace.report('Could not save local changes.'));
  });
  return {
    workspace,
    listen: () => sdk.openWebrtcDirect(),
    stopListening: () => sdk.closeWebrtcDirect(),
    async close() {
      sub.remove();
      await workspace.close();
    },
  };
}
export type PhoneRuntime = Awaited<ReturnType<typeof openPhone>>;
