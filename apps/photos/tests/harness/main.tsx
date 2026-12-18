import { createRoot } from 'react-dom/client';
import { openClient } from '@suite/client-runtime';
import Photos from '../../web/index';
import '../../../../clients/web/style.css';

const profile = new URLSearchParams(location.search).get('profile') || 'photos-harness';
const runtime = await openClient(profile);
const w = runtime.workspace;
(window as unknown as { photosHarness: unknown }).photosHarness = { address: w.snapshot().address };
w.subscribe(() => {
  const s = w.snapshot();
  document.title = `devices=${s.devices.length} nearby=${s.nearby.length}`;
  if (s.problem) console.warn('workspace problem:', s.problem);
});
createRoot(document.getElementById('root')!).render(
  <main style={{ padding: 20 }}>
    <Photos workspace={w} appId="photos" onClose={() => {}} />
  </main>,
);
