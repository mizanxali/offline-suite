import { createRoot } from 'react-dom/client';
import { openClient } from '@suite/client-runtime';
import Contacts from '../../web/index';
import '../../../../clients/web/style.css';

// Test-only mount of the Contacts web view on the shell's runtime and real SDK node.
const profile = new URLSearchParams(location.search).get('profile') || 'contacts-harness';
const runtime = await openClient(profile);
const w = runtime.workspace;
w.subscribe(() => {
  const s = w.snapshot();
  document.title = `devices=${s.devices.length} nearby=${s.nearby.length}`;
  if (s.problem) console.warn('workspace problem:', s.problem);
});
createRoot(document.getElementById('root')!).render(
  <main style={{ padding: 20 }}>
    <Contacts workspace={w} appId="contacts" onClose={() => {}} />
  </main>,
);
