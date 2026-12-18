// Ring and ringback tones made with Web Audio, so no sound file is bundled or
// fetched. A browser that blocks audio before a click stays silent; the call
// screen still shows the call.

type Kind = 'ring' | 'back';
const PATTERN: Record<Kind, { freqs: number[]; on: number; every: number; gain: number }> = {
  // A short two-tone burst every two seconds.
  ring: { freqs: [880, 660], on: 0.35, every: 2, gain: 0.08 },
  // A soft ringback while calling out.
  back: { freqs: [440, 480], on: 1.2, every: 4, gain: 0.04 },
};

export class Tone {
  private ctx: AudioContext | null = null;
  private timer?: ReturnType<typeof setInterval>;
  constructor(kind: Kind) {
    const Ctx = (globalThis as { AudioContext?: typeof AudioContext }).AudioContext;
    if (!Ctx) return;
    try {
      this.ctx = new Ctx();
    } catch {
      return;
    }
    const p = PATTERN[kind];
    const burst = () => {
      const ctx = this.ctx;
      if (!ctx || ctx.state === 'closed') return;
      const t = ctx.currentTime + 0.02;
      const out = ctx.createGain();
      out.gain.setValueAtTime(0, t);
      out.gain.linearRampToValueAtTime(p.gain, t + 0.02);
      out.gain.setValueAtTime(p.gain, t + p.on - 0.03);
      out.gain.linearRampToValueAtTime(0, t + p.on);
      out.connect(ctx.destination);
      for (const f of p.freqs) {
        const o = ctx.createOscillator();
        o.frequency.value = f;
        o.connect(out);
        o.start(t);
        o.stop(t + p.on);
      }
    };
    burst();
    this.timer = setInterval(burst, p.every * 1000);
  }
  stop() {
    clearInterval(this.timer);
    void this.ctx?.close().catch(() => {});
    this.ctx = null;
  }
}
