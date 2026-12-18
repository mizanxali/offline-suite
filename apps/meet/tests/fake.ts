// A stand-in for the WebRTC media session in Node, where there is no
// RTCPeerConnection, camera or microphone. It goes through the same offer,
// answer and candidate steps as a real session and reports `connected` once it
// holds both descriptions and a remote candidate. It records whether its
// "microphone" and "camera" are still held, so tests can check release.
import { MediaError, type MediaSession, type MediaState } from '../shared/media';
import type { IceCandidate } from '../shared/protocol';

export type FakeOptions = { deny?: 'mic' | 'camera'; cameras?: number };

export class FakeMedia implements MediaSession {
  static all: FakeMedia[] = [];
  local = { fake: 'local' };
  remote = { fake: 'remote' };
  micHeld = false;
  camHeld = false;
  micOn = true;
  closed = false;
  localSdp = '';
  remoteSdp = '';
  gotCandidate = false;
  state: MediaState = 'new';
  facing = 0;
  onCandidate?: (c: IceCandidate | null) => void;
  onState?: (s: MediaState) => void;
  onStreams?: () => void;
  constructor(private options: FakeOptions = {}) {
    FakeMedia.all.push(this);
  }
  async open({ video }: { video: boolean }) {
    await tick();
    if (this.options.deny === 'mic')
      throw new MediaError('Access to the microphone was denied.', 'denied');
    this.micHeld = true;
    this.camHeld = video && this.options.deny !== 'camera';
    const out: { mic: boolean; cam: boolean; camError?: MediaError } = {
      mic: true,
      cam: this.camHeld,
    };
    if (video && !this.camHeld)
      out.camError = new MediaError('Access to the camera was denied.', 'denied');
    return out;
  }
  private gather() {
    setTimeout(() => {
      if (this.closed) return;
      this.onCandidate?.({
        candidate: 'candidate:1 1 udp 2122260223 192.168.1.20 50000 typ host',
        sdpMid: '0',
        sdpMLineIndex: 0,
      });
      this.onCandidate?.(null);
    }, 5);
  }
  private check() {
    if (
      !this.closed &&
      this.localSdp &&
      this.remoteSdp &&
      this.gotCandidate &&
      this.state !== 'connected'
    )
      this.set('connected');
  }
  set(s: MediaState) {
    this.state = s;
    this.onState?.(s);
  }
  async createOffer() {
    this.localSdp = 'v=0\r\no=- fake-offer\r\n';
    this.gather();
    return this.localSdp;
  }
  async answer(offer: string) {
    if (!offer.includes('fake-offer')) throw new Error('bad offer');
    this.remoteSdp = offer;
    this.localSdp = 'v=0\r\no=- fake-answer\r\n';
    this.gather();
    this.check();
    return this.localSdp;
  }
  async acceptAnswer(answer: string) {
    if (!answer.includes('fake-answer')) throw new Error('bad answer');
    this.remoteSdp = answer;
    this.check();
  }
  async addCandidates(c: IceCandidate[]) {
    if (c.length) this.gotCandidate = true;
    this.check();
  }
  setMic(on: boolean) {
    this.micOn = on;
  }
  async setCamera(on: boolean) {
    if (on && this.options.deny === 'camera')
      throw new MediaError('Access to the camera was denied.', 'denied');
    this.camHeld = on;
    return on;
  }
  async switchCamera() {
    if ((this.options.cameras ?? 1) < 2) return false;
    this.facing = (this.facing + 1) % (this.options.cameras ?? 1);
    return true;
  }
  async cameras() {
    return this.options.cameras ?? 1;
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    this.micHeld = this.camHeld = false;
    this.state = 'closed';
  }
}

const tick = () => new Promise((r) => setTimeout(r, 1));
