import { icons } from '@suite/ui/web';
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useRef,
  useState,
  type ComponentType,
  type CSSProperties,
  type ReactNode,
} from 'react';
import { createRoot } from 'react-dom/client';
import { QRCodeSVG } from 'qrcode.react';
import {
  Video,
  Search,
  ArrowUpRight,
  Smartphone,
  Laptop,
  Tablet,
  Globe,
  Plus,
  NotebookPen,
  ArrowLeft,
  X,
  ScanLine,
  Layers,
  Unlink,
  Check,
  ChevronRight,
  Phone,
} from 'lucide-react';
import { apps, type AppId } from '@suite/contracts';
import { Boundary, errorText, short, useWorkspace, usePad } from '@suite/ui';
import { deviceLabel, type DeviceInfo, type Workspace, type AppProps } from '@suite/workspace';
import type { BrowserRuntime } from './runtime';
import { openClient } from '@suite/client-runtime';
import type { MacRuntime } from '../macos/runtime';
import { Nearby } from '../macos/Nearby';
import { AssetPicker } from './AssetPicker';
import { notifications } from '@suite/notifications';
import { routeIntegration } from '../shared/handoffs';
import { useIncomingRing, type IncomingRing } from '../shared/rings';
import { Tone } from '../../apps/meet/web/tone';
type Runtime = BrowserRuntime | MacRuntime;
const desktop = import.meta.env.MODE === 'macos';
import './style.css';

const Scanner = lazy(() => import('./Scanner'));
const entries = import.meta.glob<{ default: ComponentType<AppProps> }>(
  '../../apps/*/web/index.tsx',
);
const modules = new Map(
  Object.entries(entries).map(([path, loader]) => [path.split('/')[3], lazy(loader)]),
);
function Pad({ w, space }: { w: Workspace; space: string }) {
  const pad = usePad(w, space);
  return (
    <>
      <textarea
        aria-label="Shared pad"
        placeholder="Write a line, save it, then check your other device."
        maxLength={2000}
        disabled={pad.disabled}
        value={pad.draft}
        onChange={(e) => pad.edit(e.target.value)}
      />
      {pad.conflict && (
        <div>
          <p>Another edit arrived. Copy your draft before loading it.</p>
          <blockquote>{pad.remote}</blockquote>
          <button onClick={pad.reload}>Load other edit</button>
        </div>
      )}
      <div className="row">
        <small role="status">{pad.status}</small>
        <button className="primary" disabled={!pad.canSave} onClick={pad.save}>
          Save
        </button>
      </div>
    </>
  );
}
function DeviceIcon({ info }: { info?: DeviceInfo }) {
  switch (info?.kind) {
    case 'computer':
      return <Laptop />;
    case 'tablet':
      return <Tablet />;
    case 'browser':
      return <Globe />;
    default:
      return <Smartphone />;
  }
}
function Devices({ runtime }: { runtime: Runtime }) {
  const w = runtime.workspace,
    state = useWorkspace(w);
  const [link, setLink] = useState(''),
    [scan, setScan] = useState(false),
    [dialed, setDialed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const initial = useRef(state.devices.filter((d) => d !== state.address).join());
  const action = useCallback(
    async (fn: () => Promise<unknown>, message: string) => {
      w.clearError();
      setBusy(true);
      try {
        await fn();
      } catch {
        w.report(message);
      } finally {
        setBusy(false);
      }
    },
    [w],
  );
  const dial = useCallback(
    (code: string) => {
      setScan(false);
      void action(async () => {
        if ('dial' in runtime) await runtime.dial(code);
        setDialed(true);
      }, 'Could not connect. Open a fresh listener on the same Wi-Fi and try again.');
    },
    [runtime, action],
  );
  useEffect(() => {
    if (!link) return;
    const t = setTimeout(() => setLink(''), 120000);
    return () => clearTimeout(t);
  }, [link]);
  useEffect(() => {
    const others = state.devices.filter((d) => d !== state.address).join();
    if (initial.current !== others) {
      initial.current = others;
      setLink('');
      setCopied(false);
    }
  }, [state.devices, state.address]);
  useEffect(() => {
    if (!state.nearby.length) setDialed(false);
  }, [state.nearby.length]);
  return (
    <div className="manager">
      <h2>Devices</h2>
      <div className="device">
        <Laptop />
        <div>
          <strong>{'mac' in runtime ? 'This Mac' : 'This browser'}</strong>
          <small>
            {[deviceLabel(state.deviceInfo[state.address]), short(state.address)]
              .filter(Boolean)
              .join(' · ')}
          </small>
        </div>
      </div>
      {state.devices
        .filter((id) => id !== state.address)
        .map((id) => {
          const info = state.deviceInfo[id],
            name = deviceLabel(info);
          return (
            <div className="device" key={id}>
              <DeviceIcon info={info} />
              <div>
                <strong>{name ?? short(id)}</strong>
                <small>
                  {state.nearby.includes(id) ? 'Nearby' : 'Away'}
                  {name && ' · ' + short(id)}
                </small>
              </div>
              <button
                className="plain"
                aria-label={'Unlink ' + (name ?? short(id))}
                onClick={() => {
                  if (confirm('Remove this device from your workspace? It keeps existing copies.'))
                    void action(() => w.unlink(id), 'Could not remove the device.');
                }}
              >
                <Unlink size={16} />
              </button>
            </div>
          );
        })}
      {'mac' in runtime ? (
        <Nearby runtime={runtime} />
      ) : (
        <>
          <h3>1. Connect over Wi-Fi</h3>
          <p>
            On iPhone, open Devices and choose “Show dial code”. Scan that code here or paste it
            below.
          </p>
          <button disabled={busy} onClick={() => setScan(!scan)}>
            <ScanLine size={17} />
            {scan ? 'Stop scanning' : 'Scan iPhone code'}
          </button>
          {scan && (
            <Suspense fallback={<p>Opening camera…</p>}>
              <Scanner read={dial} />
            </Suspense>
          )}
          <form
            onSubmit={(e) => {
              e.preventDefault();
              const el = e.currentTarget.elements.namedItem('dial') as HTMLInputElement;
              dial(el.value);
              el.value = '';
            }}
          >
            <input
              name="dial"
              required
              aria-label="Dial code"
              placeholder="Paste dial code"
              autoComplete="off"
              type="password"
            />
            <button disabled={busy}>Connect</button>
          </form>
          {dialed && <p role="status">Direct connection opened.</p>}
          <h3>2. Link a new device</h3>
          <p>
            Scan this one-time code with the connected iPhone. Already linked devices only need step
            1.
          </p>
        </>
      )}
      {link ? (
        <div className="qr">
          <QRCodeSVG value={link} size={186} marginSize={3} />
          <small>Valid for two minutes. Keep this code private.</small>
          <button
            onClick={() =>
              void action(async () => {
                if ('mac' in runtime) await runtime.mac.copy(link);
                else await navigator.clipboard.writeText(link);
                setCopied(true);
              }, 'Clipboard unavailable. Scan the QR code instead.')
            }
          >
            {copied ? (
              <>
                <Check size={16} />
                Copied
              </>
            ) : (
              'Copy link code'
            )}
          </button>
        </div>
      ) : (
        <button
          className="primary"
          disabled={busy}
          onClick={() =>
            void action(async () => {
              setCopied(false);
              setLink(await w.issue());
            }, 'Could not issue a code.')
          }
        >
          <Plus size={16} />
          Create link code
        </button>
      )}
      {!state.space && (
        <details>
          <summary>Join an existing workspace</summary>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              const el = e.currentTarget.elements.namedItem('link') as HTMLInputElement;
              void action(() => w.join(el.value), 'Check your link code and try again.');
              el.value = '';
            }}
          >
            <input
              required
              type="password"
              name="link"
              autoComplete="off"
              placeholder="Paste link code"
              aria-label="Link code"
            />
            <button disabled={busy || state.joining}>{state.joining ? 'Waiting…' : 'Join'}</button>
          </form>
        </details>
      )}
    </div>
  );
}
/** An incoming call while Meet is closed. Meet takes the held ring from the inbox when it opens. */
function IncomingCall({
  ring,
  answer,
  ignore,
}: {
  ring: IncomingRing;
  answer: () => void;
  ignore: () => void;
}) {
  useEffect(() => {
    const tone = new Tone('ring');
    return () => tone.stop();
  }, [ring.call]);
  const Icon = ring.video ? Video : Phone;
  return (
    <section className="incoming" aria-live="assertive" aria-label="Incoming call">
      <span>
        <Icon size={20} />
      </span>
      <div>
        <strong>{ring.name}</strong>
        <small>{ring.video ? 'Incoming video call' : 'Incoming call'}</small>
      </div>
      <button onClick={ignore}>Ignore</button>
      <button className="primary" onClick={answer}>
        Open Meet
      </button>
    </section>
  );
}
// Drawn in place of an app, or the whole shell, after it throws while rendering.
function Crashed({ title, error, actions }: { title: string; error: unknown; actions: ReactNode }) {
  return (
    <div className="crashed" role="alert">
      <h1>{title}</h1>
      <p>
        Everything you saved before this is still on this device. Changes you had not saved may be
        lost.
      </p>
      <div className="crashed-actions">{actions}</div>
      <details>
        <summary>Details</summary>
        <pre>{errorText(error)}</pre>
      </details>
    </div>
  );
}
function Shell({ runtime }: { runtime: Runtime }) {
  const w = runtime.workspace,
    state = useWorkspace(w);
  const [filter, setFilter] = useState(''),
    [selected, setSelected] = useState<AppId | null>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const [open, setOpen] = useState(false);
  // Hand-offs to an app that is closed, such as Keep's "Send to AI": hold the payload and open it.
  const lastApp = useRef<AppId | null>(null);
  useEffect(() => {
    if (selected) {
      lastApp.current = selected;
      window.scrollTo(0, 0);
    } else if (lastApp.current) {
      const tile = document.querySelector<HTMLButtonElement>(`[data-app="${lastApp.current}"]`);
      (tile ?? document.querySelector<HTMLInputElement>('.search input'))?.focus();
    }
  }, [selected]);
  const current = useRef(selected);
  current.current = selected;
  useEffect(
    () =>
      w.onIntegration((e) => {
        const to = routeIntegration(e, current.current, (id) => modules.has(id));
        if (to) setSelected(to);
      }),
    [w],
  );
  // Rings while Meet is closed. Meet rings by itself while it is open.
  const incoming = useIncomingRing(w, selected === 'meet' || !modules.has('meet'), notifications);
  const manage = () => {
    setOpen(true);
    dialog.current?.showModal();
  };
  useEffect(() => {
    const show = () => {
      if (!dialog.current?.open) manage();
    };
    window.addEventListener('show-devices', show);
    return () => window.removeEventListener('show-devices', show);
  }, []);
  const active = state.devices.filter(
    (id) => id !== state.address && state.nearby.includes(id),
  ).length;
  const results = apps.filter((a) =>
    a.slice(1, 3).join(' ').toLowerCase().includes(filter.trim().toLowerCase()),
  );
  const Module = selected && modules.get(selected);
  const app = apps.find((a) => a[0] === selected);
  const alert = state.problem && (
    <div role="alert">
      {state.problem}
      <button className="plain" aria-label="Dismiss" onClick={w.clearError}>
        <X size={17} />
      </button>
    </div>
  );
  return (
    <>
      <header>
        <div className="bar">
          {selected ? (
            <button className="back-home" onClick={() => setSelected(null)}>
              <ArrowLeft size={17} /> All apps
            </button>
          ) : (
            <button className="brand" onClick={() => setSelected(null)}>
              <span>
                <Layers size={23} />
              </span>
              Offline Suite
            </button>
          )}
          <button onClick={manage} className="connection">
            <i className={active ? 'live' : ''} />
            {active ? active + ' connected' : 'Local only'}
            <span /> <Smartphone size={17} />
            Devices
          </button>
        </div>
      </header>
      <main className={selected ? 'app-content' : 'home-content'}>
        {incoming.ring && (
          <IncomingCall
            ring={incoming.ring}
            answer={() => setSelected('meet')}
            ignore={incoming.dismiss}
          />
        )}
        {!open && alert}
        {selected && app ? (
          <section className="module" style={{ '--app-color': app[3] } as CSSProperties}>
            {Module ? (
              <Boundary
                key={selected}
                fallback={(error, retry) => (
                  <Crashed
                    title={`${app[1]} stopped working`}
                    error={error}
                    actions={
                      <>
                        <button className="primary" onClick={retry}>
                          Reopen {app[1]}
                        </button>
                        <button onClick={() => setSelected(null)}>All apps</button>
                      </>
                    }
                  />
                )}
              >
                <Suspense fallback={<p>Opening…</p>}>
                  <Module workspace={w} appId={selected} onClose={() => setSelected(null)} />
                </Suspense>
              </Boundary>
            ) : (
              <>
                <h1>{app[1]}</h1>
                <p>{app[2]}. This app is planned.</p>
                <code>apps/{selected}/web/index.tsx</code>
              </>
            )}
          </section>
        ) : (
          <>
            <div className="heading">
              <h1>Workspace</h1>
              <label className="search">
                <Search size={19} />
                <input
                  aria-label="Find apps"
                  type="search"
                  placeholder="Find an app"
                  value={filter}
                  onKeyDown={(event) => {
                    if (event.nativeEvent.isComposing) return;
                    if (event.key === 'Enter' && filter.trim()) {
                      const match = results.find(
                        ([, name]) => name.toLowerCase() === filter.trim().toLowerCase(),
                      );
                      const target = match ?? (results.length === 1 ? results[0] : undefined);
                      if (target) setSelected(target[0]);
                    }
                  }}
                  onChange={(e) => setFilter(e.target.value)}
                />
              </label>
            </div>
            <div className="layout">
              <section>
                <div className="sectionTitle">
                  <h2>Apps</h2>
                  <small role="status">
                    {filter.trim() ? `${results.length} found` : `${modules.size} installed`}
                  </small>
                </div>
                <div className="grid">
                  {results.map(([id, name, description, color]) => {
                    const Icon = icons[id];
                    return (
                      <button
                        key={id}
                        className="tile"
                        data-app={id}
                        title={description}
                        style={{ '--accent': color } as CSSProperties}
                        onClick={() => setSelected(id)}
                      >
                        <span className="app-mark">
                          <Icon size={29} strokeWidth={1.8} />
                        </span>
                        {name}
                        {modules.has(id) && <ArrowUpRight size={14} />}
                      </button>
                    );
                  })}
                </div>
                {!results.length && (
                  <p>
                    No matching apps. <button onClick={() => setFilter('')}>Clear search</button>
                  </p>
                )}
              </section>
              <aside>
                <section className="deviceCard">
                  <div className="row">
                    <div className="pair">
                      <Laptop size={26} />
                      <span />
                      <Smartphone size={21} />
                    </div>
                    <ArrowUpRight size={19} />
                  </div>
                  <h2>
                    {active
                      ? 'Devices nearby'
                      : state.devices.length > 1
                        ? 'Reconnect your phone'
                        : 'Connect your phone'}
                  </h2>
                  <p>
                    {active
                      ? 'Your linked devices can exchange changes over the local network.'
                      : 'Share changes over local Wi-Fi, even without internet.'}
                  </p>
                  <button onClick={manage}>
                    {state.devices.length > 1 ? 'Manage devices' : 'Link a device'}
                    <ChevronRight size={16} />
                  </button>
                </section>
                <section className="pad">
                  <h2>
                    <NotebookPen size={19} />
                    Shared pad
                  </h2>
                  {state.space ? (
                    <Pad w={w} space={state.space} key={state.space} />
                  ) : (
                    <>
                      <p>Try text sync here. Create a local workspace or join one from Devices.</p>
                      <button
                        onClick={() =>
                          w.create().catch(() => w.report('Could not create a workspace.'))
                        }
                      >
                        Create workspace
                      </button>
                    </>
                  )}
                </section>
              </aside>
            </div>
          </>
        )}
      </main>
      {/* Answers `asset.pick` from the open app with Drive files and photos, over the app. */}
      <AssetPicker w={w} />
      <dialog aria-label="Devices" ref={dialog} onClose={() => setOpen(false)}>
        <button
          className="plain close"
          aria-label="Close devices"
          onClick={() => dialog.current?.close()}
        >
          <X size={19} />
        </button>
        {open && (
          <>
            {alert}
            <Devices runtime={runtime} />
          </>
        )}
      </dialog>
    </>
  );
}
const root = createRoot(document.getElementById('root')!);
root.render(<main>Opening local workspace…</main>);
const profile = new URLSearchParams(location.search).get('profile') || 'default';
openClient(profile)
  .then((runtime) =>
    root.render(
      <Boundary
        fallback={(error) => (
          <main>
            <Crashed
              title="Offline Suite stopped working"
              error={error}
              actions={
                <button className="primary" onClick={() => location.reload()}>
                  Reload
                </button>
              }
            />
          </main>
        )}
      >
        <Shell runtime={runtime} />
      </Boundary>,
    ),
  )
  .catch(() =>
    root.render(
      <main>
        <h1>Workspace unavailable</h1>
        <p>
          {desktop
            ? 'Quit and reopen Offline Suite. Check Keychain access and make sure another copy is not running.'
            : 'Use localhost or HTTPS, allow local storage and close any other tab using this profile.'}
        </p>
        <button onClick={() => location.reload()}>Try again</button>
      </main>,
    ),
  );
if (!desktop && import.meta.env.PROD && 'serviceWorker' in navigator)
  void navigator.serviceWorker
    .register('/sw.js')
    .catch(() => console.warn('Offline cache unavailable'));
