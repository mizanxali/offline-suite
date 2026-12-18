import { AppTitle } from '@suite/ui/web';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import {
  BookUser,
  Copy,
  Mic,
  MicOff,
  Phone,
  PhoneIncoming,
  PhoneMissed,
  PhoneOff,
  PhoneOutgoing,
  SwitchCamera,
  Video,
  VideoOff,
  X,
} from 'lucide-react';
import type { AppProps, Workspace } from '@suite/workspace';
import { useWorkspace } from '@suite/ui';
import ContactPicker from '../../contacts/web/ContactPicker';
import type { Call, CallManager } from '../shared/calls';
import { createRtcSession, unavailableSession, type MediaFactory } from '../shared/media';
import { isAddress } from '../shared/protocol';
import { duration, outcomeLabel, type CallRecord } from '../shared/schema';
import { nameOf, shortAddress, statusLine, useClock, useMeet, when } from '../shared/useMeet';
import { Tone } from './tone';
import './meet.css';

/** The browser's and WKWebView's own WebRTC. */
const webMedia: MediaFactory = () => {
  const devices = typeof navigator !== 'undefined' ? navigator.mediaDevices : undefined;
  if (!devices?.getUserMedia || typeof RTCPeerConnection === 'undefined')
    return unavailableSession(
      'This window has no camera or microphone access. Use a secure page, or the Mac app once media access is enabled.',
    );
  return createRtcSession({ RTCPeerConnection, MediaStream, mediaDevices: devices });
};
export default function MeetApp({ workspace }: AppProps) {
  const ws = useWorkspace(workspace);
  const meet = useMeet(workspace, webMedia);
  const { manager, call } = meet;
  useRinging(call);
  if (!manager || !meet.ready)
    return (
      <div className="meet-app">
        <AppTitle id="meet" />
        <p className="mt-muted">Opening Meet…</p>
      </div>
    );
  return (
    <div className="meet-app">
      <div className="mt-head">
        <AppTitle id="meet" />
        <small>
          {ws.nearby.length
            ? `${ws.nearby.length} ${ws.nearby.length === 1 ? 'device' : 'devices'} in reach`
            : 'No devices in reach'}
        </small>
      </div>
      {call ? (
        <CallScreen manager={manager} call={call} names={meet.names} media={meet.media} />
      ) : (
        <Home workspace={workspace} manager={manager} names={meet.names} log={meet.log} />
      )}
    </div>
  );
}

function Home({
  workspace,
  manager,
  names,
  log,
}: {
  workspace: Workspace;
  manager: CallManager;
  names: Record<string, string>;
  log: CallRecord[];
}) {
  const ws = useWorkspace(workspace);
  const [picking, setPicking] = useState(false);
  const [address, setAddress] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const devices = ws.devices.filter((d) => d !== ws.address);
  const start = async (peer: string, video: boolean) => {
    setError(null);
    try {
      await manager.call(peer, { video });
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not start the call.');
    }
  };
  const submit = (e: FormEvent, video: boolean) => {
    e.preventDefault();
    const a = address.trim();
    if (!isAddress(a)) return setError('Enter a device address starting with off1.');
    void start(a, video);
  };
  return (
    <div className="mt-home">
      <section className="mt-card">
        <h2>Start a call</h2>
        {!ws.space && (
          <p className="mt-note">No personal workspace yet. You can still call an address.</p>
        )}
        {devices.length > 0 && (
          <>
            <h3>My devices</h3>
            <ul className="mt-list">
              {devices.map((d) => (
                <li key={d}>
                  <span
                    className={'mt-dot' + (ws.nearby.includes(d) ? ' on' : '')}
                    title={ws.nearby.includes(d) ? 'In reach' : 'Not in reach'}
                  />
                  <span className="mt-grow">
                    {nameOf(names, d)} <code>{shortAddress(d)}</code>
                  </span>
                  <CallButtons onCall={(video) => start(d, video)} label={nameOf(names, d)} />
                </li>
              ))}
            </ul>
          </>
        )}
        <div className="mt-row">
          <button onClick={() => setPicking(true)} disabled={!ws.space}>
            <BookUser size={16} /> Choose from Contacts
          </button>
        </div>
        <form className="mt-row" onSubmit={(e) => submit(e, false)}>
          <input
            aria-label="Device address"
            placeholder="Call an address (off1…)"
            value={address}
            onChange={(e) => setAddress(e.target.value)}
            spellCheck={false}
          />
          <button type="submit" disabled={!address.trim()} aria-label="Audio call this address">
            <Phone size={16} />
          </button>
          <button
            type="button"
            disabled={!address.trim()}
            aria-label="Video call this address"
            onClick={(e) => submit(e, true)}
          >
            <Video size={16} />
          </button>
        </form>
        {error && <p className="mt-error">{error}</p>}
        <div className="mt-mine">
          <span className="mt-muted">Your call address</span>
          <code>{shortAddress(ws.address)}</code>
          <button
            className="plain"
            aria-label="Copy your call address"
            onClick={() => {
              void navigator.clipboard?.writeText(ws.address).then(() => {
                setCopied(true);
                setTimeout(() => setCopied(false), 1500);
              });
            }}
          >
            <Copy size={14} /> {copied ? 'Copied' : 'Copy'}
          </button>
        </div>
      </section>
      <section className="mt-card">
        <h2>Recent calls</h2>
        {!log.length && <p className="mt-muted">No calls yet. Calls stay on this device.</p>}
        <ul className="mt-list mt-log">
          {log.map((r) => (
            <li key={r.id}>
              <LogIcon r={r} />
              <span className="mt-grow">
                <strong
                  className={
                    r.outcome === 'missed' || (r.dir === 'in' && r.outcome === 'busy')
                      ? 'mt-missed'
                      : ''
                  }
                >
                  {nameOf(names, r.peer)}
                </strong>
                <small>
                  {outcomeLabel(r)}
                  {r.video ? ' video' : ''}
                  {r.connected ? ' · ' + duration(r.ended - r.connected) : ''} · {when(r.at)}
                </small>
              </span>
              <CallButtons onCall={(video) => start(r.peer, video)} label={nameOf(names, r.peer)} />
            </li>
          ))}
        </ul>
      </section>
      {picking && (
        <div className="mt-modal" role="dialog" aria-label="Call a contact">
          <ContactPicker
            workspace={workspace}
            title="Call a contact"
            requireAddress
            publish={false}
            onCancel={() => setPicking(false)}
            onPick={(e) => {
              setPicking(false);
              if (e.address === ws.address) return setError('That is this device.');
              void start(e.address, false);
            }}
          />
        </div>
      )}
    </div>
  );
}

function CallButtons({ onCall, label }: { onCall: (video: boolean) => void; label: string }) {
  return (
    <span className="mt-actions">
      <button
        className="plain"
        aria-label={`Audio call ${label}`}
        title="Audio call"
        onClick={() => onCall(false)}
      >
        <Phone size={16} />
      </button>
      <button
        className="plain"
        aria-label={`Video call ${label}`}
        title="Video call"
        onClick={() => onCall(true)}
      >
        <Video size={16} />
      </button>
    </span>
  );
}

function LogIcon({ r }: { r: CallRecord }) {
  if (r.dir === 'out') return <PhoneOutgoing size={16} className="mt-icon" />;
  if (r.outcome === 'completed') return <PhoneIncoming size={16} className="mt-icon" />;
  return <PhoneMissed size={16} className="mt-icon mt-missed" />;
}

function CallScreen({
  manager,
  call,
  names,
  media,
}: {
  manager: CallManager;
  call: Call;
  names: Record<string, string>;
  media: number;
}) {
  const now = useClock(call.phase === 'connected');
  const [cameras, setCameras] = useState(0);
  useEffect(() => {
    if (call.live) void manager.cameras().then(setCameras);
  }, [manager, call.live, call.cam]);
  const name = nameOf(names, call.peer);
  const ended = call.phase === 'ended';
  const showRemote =
    call.remoteCam && (call.phase === 'connected' || call.phase === 'reconnecting');
  return (
    <div className={'mt-call' + (ended ? ' ended' : '')} data-phase={call.phase}>
      <div className="mt-stage">
        <StreamVideo
          stream={manager.remoteStream}
          version={media}
          hidden={!showRemote}
          label="Remote video"
        />
        {!showRemote && (
          <div className="mt-who">
            <div className="mt-avatar">{initial(name)}</div>
            <h2>{name}</h2>
            <code>{shortAddress(call.peer)}</code>
          </div>
        )}
        <StreamVideo
          stream={manager.localStream}
          version={media}
          hidden={!call.cam || !call.live}
          muted
          mirror={manager.mirrored}
          className="mt-self"
          label="Your camera"
        />
        <div className="mt-status" role="status">
          {showRemote && <strong>{name} · </strong>}
          {statusLine(call, now)}
          {!call.remoteMic && call.phase === 'connected' && (
            <span className="mt-tag">
              <MicOff size={12} /> muted
            </span>
          )}
        </div>
        {call.note && !ended && <div className="mt-notice">{call.note}</div>}
      </div>
      <div className="mt-controls">
        {call.phase === 'incoming' ? (
          <>
            <button
              className="mt-round decline"
              aria-label="Decline"
              onClick={() => void manager.decline()}
            >
              <PhoneOff size={22} />
            </button>
            <button
              className="mt-round accept"
              aria-label="Accept audio"
              onClick={() => void manager.accept({ video: false })}
            >
              <Phone size={22} />
            </button>
            <button
              className="mt-round accept"
              aria-label="Accept with video"
              onClick={() => void manager.accept({ video: true })}
            >
              <Video size={22} />
            </button>
          </>
        ) : ended ? (
          <button className="mt-round" aria-label="Close" onClick={() => manager.dismiss()}>
            <X size={22} />
          </button>
        ) : (
          <>
            <button
              className={'mt-round' + (call.mic ? '' : ' off')}
              aria-label={call.mic ? 'Mute' : 'Unmute'}
              aria-pressed={!call.mic}
              disabled={!call.live}
              onClick={() => manager.setMic(!call.mic)}
            >
              {call.mic ? <Mic size={22} /> : <MicOff size={22} />}
            </button>
            <button
              className={'mt-round' + (call.cam ? '' : ' off')}
              aria-label={call.cam ? 'Turn camera off' : 'Turn camera on'}
              aria-pressed={!call.cam}
              disabled={!call.live}
              onClick={() => void manager.setCamera(!call.cam)}
            >
              {call.cam ? <Video size={22} /> : <VideoOff size={22} />}
            </button>
            {cameras > 1 && (
              <button
                className="mt-round"
                aria-label="Switch camera"
                disabled={!call.cam}
                onClick={() => void manager.switchCamera()}
              >
                <SwitchCamera size={22} />
              </button>
            )}
            <button
              className="mt-round decline"
              aria-label="Hang up"
              onClick={() => void manager.hangup()}
            >
              <PhoneOff size={22} />
            </button>
          </>
        )}
      </div>
    </div>
  );
}

function StreamVideo({
  stream,
  version,
  hidden,
  muted,
  mirror,
  className = 'mt-remote',
  label,
}: {
  stream: unknown;
  version: number;
  hidden: boolean;
  muted?: boolean;
  mirror?: boolean;
  className?: string;
  label: string;
}) {
  const ref = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    const v = ref.current;
    if (!v) return;
    const s = (stream as MediaStream | null) ?? null;
    if (v.srcObject !== s) v.srcObject = s;
    if (s) void v.play().catch(() => {});
  }, [stream, version]);
  // The remote element also plays the other side's audio, so it stays mounted when its picture is hidden.
  return (
    <video
      ref={ref}
      className={className + (mirror ? ' mirror' : '') + (hidden ? ' hidden' : '')}
      autoPlay
      playsInline
      muted={muted}
      aria-label={label}
    />
  );
}

const initial = (name: string) => (name.trim()[0] ?? '?').toUpperCase();

/** A ring tone for an incoming call and a ringback while calling out. */
function useRinging(call: Call | null) {
  const kind = call?.phase === 'incoming' ? 'ring' : call?.phase === 'outgoing' ? 'back' : null;
  useEffect(() => {
    if (!kind) return;
    const tone = new Tone(kind);
    return () => tone.stop();
  }, [kind]);
}
