import { createRoot } from 'react-dom/client';
import { openClient } from '@suite/client-runtime';
import Slides from '../../web/index';
import '../../../../clients/web/style.css';

const profile = new URLSearchParams(location.search).get('profile') || 'slides-harness';
const runtime = await openClient(profile);
const w = runtime.workspace;
w.subscribe(() => {
  const s = w.snapshot();
  document.title = `devices=${s.devices.length} nearby=${s.nearby.length}`;
  if (s.problem) console.warn('workspace problem:', s.problem);
});
createRoot(document.getElementById('root')!).render(
  <main style={{ padding: 20 }}>
    <Slides workspace={w} appId="slides" onClose={() => {}} />
  </main>,
);
