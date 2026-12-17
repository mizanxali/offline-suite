import { useEffect, useState } from 'react';
import { Bluetooth, RefreshCw, Wifi } from 'lucide-react';
import type { MacRuntime, MacStatus } from './runtime';
import { short, useWorkspace } from '@suite/ui';

export function Nearby({ runtime }: { runtime: MacRuntime }) {
  const { workspace: w, mac } = runtime;
  const state = useWorkspace(w);
  const [net, setNet] = useState<MacStatus>();
  const [busy, setBusy] = useState(false);
  const others = state.nearby.filter((peer) => !state.devices.includes(peer));
  useEffect(() => {
    void mac
      .status()
      .then(setNet)
      .catch(() => w.report('Could not reach the Mac service.'));
    return w.onEvent((e) => {
      if (e.type === 'mac_network')
        void mac
          .status()
          .then(setNet)
          .catch(() => {});
    });
  }, [w, mac]);
  async function change(bluetooth: boolean) {
    setBusy(true);
    w.clearError();
    try {
      const next = await (bluetooth ? mac.bluetooth(!net?.bluetooth) : mac.retry());
      setNet(next);
      if (!next.lan)
        w.report('Check Wi-Fi and allow Offline Suite under Privacy & Security → Local Network.');
    } catch {
      w.report(
        bluetooth ? 'Check Bluetooth access in System Settings.' : 'Could not restart discovery.',
      );
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <h3>Nearby devices</h3>
      <p>
        Open Offline Suite on iPhone and join the same Wi-Fi. Your Mac connects automatically. Allow
        Local Network access on both devices.
      </p>
      <div className="device">
        <Wifi size={19} />
        <div>
          <strong>{net?.lan ? 'Wi-Fi discovery on' : 'Wi-Fi discovery unavailable'}</strong>
          <small>{others.length ? others.map(short).join(', ') : 'No new devices nearby'}</small>
        </div>
        <button
          title="Restart discovery"
          aria-label="Restart discovery"
          disabled={busy}
          onClick={() => change(false)}
        >
          <RefreshCw size={16} />
        </button>
      </div>
      <div className="device">
        <Bluetooth size={19} />
        <div>
          <strong>Bluetooth LE</strong>
          <small>For BLE-enabled peers</small>
        </div>
        <button disabled={!net || busy} onClick={() => change(true)}>
          {net?.bluetooth ? 'Turn off' : 'Turn on'}
        </button>
      </div>
      <h3>Link a new device</h3>
      <p>
        On iPhone, open Devices and select “Scan Mac code”. Only share this code with your own
        devices.
      </p>
    </>
  );
}
