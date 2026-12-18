import type { IceCandidate } from './protocol';

// The media side of a call: microphone and camera capture plus one WebRTC peer
// connection carrying them between the two devices. Signaling (offer, answer,
// candidates) goes through the SDK; the call manager moves it between the two.
//
// `createRtcSession` works with any implementation of the standard WebRTC API:
// the browser's and WKWebView's globals, and `react-native-webrtc` on iPhone.
// Tests use a fake session with the same interface.

export type MediaState = 'new' | 'connecting' | 'connected' | 'disconnected' | 'failed' | 'closed';
export type Facing = 'user' | 'environment';

export class MediaError extends Error {
  constructor(
    message: string,
    readonly kind: 'denied' | 'missing' | 'busy' | 'other',
  ) {
    super(message);
  }
}

export interface MediaSession {
  /** Starts the microphone and, when asked, the camera. Throws MediaError without a microphone. */
  open(options: { video: boolean }): Promise<{ mic: boolean; cam: boolean; camError?: MediaError }>;
  createOffer(): Promise<string>;
  /** Applies the caller's offer and returns this side's answer. */
  answer(offer: string): Promise<string>;
  acceptAnswer(answer: string): Promise<void>;
  /** Remote candidates. Ones that arrive before the offer or answer are held until it is applied. */
  addCandidates(candidates: IceCandidate[]): Promise<void>;
  setMic(on: boolean): void;
  /** Turns the camera on (starting capture) or off (releasing it). Resolves to the new state. */
  setCamera(on: boolean): Promise<boolean>;
  /** Moves to the next camera. Resolves to false when there is only one. */
  switchCamera(): Promise<boolean>;
  /** Number of cameras seen, for showing a switch button. */
  cameras(): Promise<number>;
  /** Platform stream objects for the screens. Null when absent. */
  readonly local: unknown;
  readonly remote: unknown;
  /** Which way the current camera faces, when known. The back camera is not mirrored. */
  readonly facing?: Facing;
  /** Stops every track and closes the connection. Safe to call twice. */
  close(): void;
  onCandidate?: (candidate: IceCandidate | null) => void;
  onState?: (state: MediaState) => void;
  /** Local or remote tracks changed. */
  onStreams?: () => void;
}
export type MediaFactory = () => MediaSession;

/** The parts of the standard WebRTC API a session uses. */
export type RtcApi = {
  RTCPeerConnection: new (config: RTCConfiguration) => RTCPeerConnection;
  MediaStream: new (tracks?: MediaStreamTrack[]) => MediaStream;
  mediaDevices: {
    getUserMedia(constraints: MediaStreamConstraints): Promise<MediaStream>;
    enumerateDevices?(): Promise<MediaDeviceInfo[]>;
  };
};

/**
 * No STUN or TURN servers: the call is between devices on the same network,
 * which reach each other through their host candidates. Nothing is asked of
 * the internet.
 */
export const RTC_CONFIG: RTCConfiguration = { iceServers: [], bundlePolicy: 'max-bundle' };

const AUDIO: MediaTrackConstraints = {
  echoCancellation: true,
  noiseSuppression: true,
  autoGainControl: true,
};
const videoFor = (facing: Facing, deviceId?: string): MediaTrackConstraints => ({
  ...(deviceId ? { deviceId: { exact: deviceId } } : { facingMode: facing }),
  width: { ideal: 1280 },
  height: { ideal: 720 },
  frameRate: { ideal: 30, max: 30 },
});

export function mediaError(e: unknown, what: 'microphone' | 'camera'): MediaError {
  const name = (e as { name?: string })?.name ?? '';
  if (name === 'NotAllowedError' || name === 'SecurityError' || name === 'PermissionDeniedError')
    return new MediaError(
      `Access to the ${what} was denied. Allow it in system settings and try again.`,
      'denied',
    );
  if (
    name === 'NotFoundError' ||
    name === 'DevicesNotFoundError' ||
    name === 'OverconstrainedError'
  )
    return new MediaError(`No ${what} was found on this device.`, 'missing');
  if (name === 'NotReadableError' || name === 'TrackStartError' || name === 'AbortError')
    return new MediaError(`The ${what} is in use by another app.`, 'busy');
  if (name === 'TypeError' || name === 'NotSupportedError')
    return new MediaError(`This window cannot use the ${what}.`, 'other');
  return new MediaError(`Could not start the ${what}.`, 'other');
}

export function createRtcSession(api: RtcApi): MediaSession {
  let pc: RTCPeerConnection | null = null;
  let mic: MediaStreamTrack | null = null;
  let cam: MediaStreamTrack | null = null;
  let facing: Facing = 'user';
  let camDevice: string | undefined;
  let closed = false;
  let remoteSet = false;
  const pending: IceCandidate[] = [];
  const local = new api.MediaStream();
  const remote = new api.MediaStream();

  const changed = () => session.onStreams?.();
  const videoSender = () =>
    pc?.getTransceivers().find((t) => kindOf(t) === 'video')?.sender ?? null;
  const kindOf = (t: RTCRtpTransceiver) =>
    t.receiver?.track?.kind ?? (t.sender.track?.kind as string | undefined);

  const report = () => {
    if (!pc) return;
    const ice = pc.iceConnectionState;
    const conn = (pc as { connectionState?: RTCPeerConnectionState }).connectionState;
    let s: MediaState;
    if (conn === 'failed' || ice === 'failed') s = 'failed';
    else if (conn === 'closed' || ice === 'closed') s = 'closed';
    else if (conn === 'connected' || ice === 'connected' || ice === 'completed') s = 'connected';
    else if (conn === 'disconnected' || ice === 'disconnected') s = 'disconnected';
    else if (conn === 'connecting' || ice === 'checking') s = 'connecting';
    else s = 'new';
    session.onState?.(s);
  };

  const peer = () => {
    if (pc) return pc;
    if (closed) throw new Error('closed');
    const c = new api.RTCPeerConnection(RTC_CONFIG);
    c.addEventListener('icecandidate', (e) => {
      const cand = (e as RTCPeerConnectionIceEvent).candidate;
      if (!cand) return session.onCandidate?.(null);
      if (!cand.candidate) return;
      session.onCandidate?.({
        candidate: cand.candidate,
        sdpMid: cand.sdpMid ?? null,
        sdpMLineIndex: cand.sdpMLineIndex ?? null,
      });
    });
    c.addEventListener('track', (e) => {
      const track = (e as RTCTrackEvent).track;
      if (!remote.getTracks().includes(track)) remote.addTrack(track);
      changed();
    });
    c.addEventListener('iceconnectionstatechange', report);
    c.addEventListener('connectionstatechange', report);
    pc = c;
    return c;
  };

  const startCamera = async (deviceId?: string) => {
    const s = await api.mediaDevices.getUserMedia({
      audio: false,
      video: videoFor(facing, deviceId),
    });
    const t = s.getVideoTracks()[0];
    if (!t) throw new MediaError('No camera was found on this device.', 'missing');
    camDevice = t.getSettings?.().deviceId ?? deviceId;
    const f = t.getSettings?.().facingMode;
    if (f === 'user' || f === 'environment') facing = f;
    return t;
  };
  const putCamera = async (t: MediaStreamTrack | null) => {
    const old = cam;
    cam = t;
    if (old) {
      local.removeTrack(old);
      old.stop();
    }
    if (t) local.addTrack(t);
    await videoSender()?.replaceTrack(t);
    changed();
  };
  const flushCandidates = async () => {
    remoteSet = true;
    for (const c of pending.splice(0)) await pc!.addIceCandidate(c).catch(() => {});
  };

  const session: MediaSession = {
    local,
    remote,
    get facing() {
      return facing;
    },
    async open({ video }) {
      let stream: MediaStream | null = null;
      let camError: unknown = null;
      if (video) {
        try {
          stream = await api.mediaDevices.getUserMedia({ audio: AUDIO, video: videoFor(facing) });
        } catch (e) {
          camError = e;
        }
      }
      if (!stream) {
        try {
          stream = await api.mediaDevices.getUserMedia({ audio: AUDIO, video: false });
        } catch (e) {
          throw mediaError(e, 'microphone');
        }
      }
      if (closed) {
        stream.getTracks().forEach((t) => t.stop());
        throw new Error('closed');
      }
      mic = stream.getAudioTracks()[0] ?? null;
      if (!mic) throw new MediaError('No microphone was found on this device.', 'missing');
      local.addTrack(mic);
      const v = stream.getVideoTracks()[0] ?? null;
      if (v) {
        cam = v;
        camDevice = v.getSettings?.().deviceId;
        local.addTrack(v);
      }
      changed();
      return {
        mic: true,
        cam: !!cam,
        ...(video && !cam ? { camError: mediaError(camError, 'camera') } : {}),
      };
    },
    async createOffer() {
      const c = peer();
      c.addTransceiver(mic ?? 'audio', { direction: 'sendrecv' });
      c.addTransceiver(cam ?? 'video', { direction: 'sendrecv' });
      const offer = await c.createOffer();
      await c.setLocalDescription(offer);
      return c.localDescription?.sdp ?? offer.sdp ?? '';
    },
    async answer(sdp) {
      const c = peer();
      await c.setRemoteDescription({ type: 'offer', sdp });
      // Fill the caller's audio and video slots, sending even with the camera
      // off so turning it on later needs no renegotiation.
      for (const t of c.getTransceivers()) {
        const kind = kindOf(t);
        if (kind === 'audio') await t.sender.replaceTrack(mic);
        else if (kind === 'video') await t.sender.replaceTrack(cam);
        else continue;
        try {
          t.direction = 'sendrecv';
        } catch {
          // Older bindings fix the direction from the offer, which is already sendrecv.
        }
      }
      await flushCandidates();
      const answer = await c.createAnswer();
      await c.setLocalDescription(answer);
      return c.localDescription?.sdp ?? answer.sdp ?? '';
    },
    async acceptAnswer(sdp) {
      await peer().setRemoteDescription({ type: 'answer', sdp });
      await flushCandidates();
    },
    async addCandidates(list) {
      for (const c of list) {
        if (!remoteSet || !pc) pending.push(c);
        else await pc.addIceCandidate(c).catch(() => {});
      }
    },
    setMic(on) {
      if (mic) mic.enabled = on;
    },
    async setCamera(on) {
      if (!on) {
        await putCamera(null);
        return false;
      }
      if (cam) return true;
      try {
        await putCamera(await startCamera(camDevice));
      } catch (e) {
        if (camDevice) {
          // The remembered camera went away. Take any.
          camDevice = undefined;
          await putCamera(
            await startCamera().catch((x) => Promise.reject(mediaError(x, 'camera'))),
          );
        } else throw e instanceof MediaError ? e : mediaError(e, 'camera');
      }
      return true;
    },
    async switchCamera() {
      if (!cam) return false;
      const devices = ((await api.mediaDevices.enumerateDevices?.().catch(() => [])) ?? []).filter(
        (d) => d.kind === 'videoinput' && d.deviceId,
      );
      let next: MediaStreamTrack;
      if (devices.length > 1) {
        const i = devices.findIndex((d) => d.deviceId === camDevice);
        const target = devices[(i + 1) % devices.length].deviceId;
        // Release the current camera first: phones cannot run two at once.
        await putCamera(null);
        next = await startCamera(target).catch((e) => Promise.reject(mediaError(e, 'camera')));
      } else {
        const want: Facing = facing === 'user' ? 'environment' : 'user';
        const before = facing;
        await putCamera(null);
        facing = want;
        next = await startCamera().catch(async (e) => {
          facing = before;
          await putCamera(await startCamera().catch(() => null));
          return Promise.reject(mediaError(e, 'camera'));
        });
        if (facing === before) {
          await putCamera(next);
          return false;
        }
      }
      await putCamera(next);
      return true;
    },
    async cameras() {
      const devices = (await api.mediaDevices.enumerateDevices?.().catch(() => [])) ?? [];
      return devices.filter((d) => d.kind === 'videoinput').length;
    },
    close() {
      if (closed) return;
      closed = true;
      for (const t of [...local.getTracks(), mic, cam]) t?.stop();
      mic = cam = null;
      for (const t of remote.getTracks()) t.stop();
      // react-native-webrtc keeps native stream objects until released.
      for (const st of [local, remote])
        (st as { release?: (tracks?: boolean) => void }).release?.(false);
      try {
        pc?.close();
      } catch {
        // Already closed.
      }
      pc = null;
      changed();
    },
  };
  return session;
}

/** A session for a client without WebRTC or media access. Every call fails with `message`. */
export function unavailableSession(message: string): MediaSession {
  const no = () => Promise.reject(new MediaError(message, 'other'));
  return {
    open: no,
    createOffer: no,
    answer: no,
    acceptAnswer: no,
    addCandidates: async () => {},
    setMic: () => {},
    setCamera: no,
    switchCamera: no,
    cameras: async () => 0,
    local: null,
    remote: null,
    close: () => {},
  };
}
