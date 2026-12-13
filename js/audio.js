// Suit audio, synthesised with Web Audio: muffled breathing, dull footsteps, a low suit hum.
export class SuitAudio {
  constructor() {
    this.ctx = null;
    this.started = false;
  }

  start() {
    if (this.started) { this.resume(); return; }
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    const ctx = this.ctx = new AC();
    this.started = true;

    // everything goes through a low-pass: we hear the world from inside a helmet
    this.master = ctx.createGain();
    this.master.gain.value = 0;
    this.muffle = ctx.createBiquadFilter();
    this.muffle.type = 'lowpass';
    this.muffle.frequency.value = 1500;
    this.muffle.Q.value = 0.4;
    this.muffle.connect(this.master).connect(ctx.destination);
    this.master.gain.setTargetAtTime(0.9, ctx.currentTime, 1.2);

    this.noise = this._noiseBuffer(3);

    // --- suit hum: two soft low tones + a breath of filtered noise (fan)
    const hum = ctx.createGain(); hum.gain.value = 0.035; hum.connect(this.muffle);
    const lp = ctx.createBiquadFilter(); lp.type = 'lowpass'; lp.frequency.value = 260; lp.connect(hum);
    for (const [f, type, g] of [[54, 'sawtooth', 0.35], [108.4, 'sine', 0.6], [162.9, 'sine', 0.12]]) {
      const o = ctx.createOscillator(); o.type = type; o.frequency.value = f;
      const og = ctx.createGain(); og.gain.value = g; o.connect(og).connect(lp); o.start();
    }
    const fan = ctx.createBufferSource(); fan.buffer = this.noise; fan.loop = true;
    const fbp = ctx.createBiquadFilter(); fbp.type = 'bandpass'; fbp.frequency.value = 420; fbp.Q.value = 0.7;
    const fg = ctx.createGain(); fg.gain.value = 0.012;
    fan.connect(fbp).connect(fg).connect(this.muffle); fan.start();

    // --- breathing bus: looping noise through a formant-ish band-pass, envelope driven per breath
    const br = ctx.createBufferSource(); br.buffer = this.noise; br.loop = true;
    this.breathFilter = ctx.createBiquadFilter(); this.breathFilter.type = 'bandpass';
    this.breathFilter.frequency.value = 900; this.breathFilter.Q.value = 0.9;
    this.breathGain = ctx.createGain(); this.breathGain.gain.value = 0;
    const near = ctx.createBiquadFilter(); near.type = 'lowpass'; near.frequency.value = 3200;
    br.connect(this.breathFilter).connect(this.breathGain).connect(near).connect(this.master); br.start();
  }

  _noiseBuffer(sec) {
    const ctx = this.ctx, n = Math.floor(ctx.sampleRate * sec);
    const buf = ctx.createBuffer(1, n, ctx.sampleRate), d = buf.getChannelData(0);
    let b0 = 0, b1 = 0, b2 = 0;
    for (let i = 0; i < n; i++) {               // soft pinkish noise
      const w = Math.random() * 2 - 1;
      b0 = 0.99765 * b0 + w * 0.099; b1 = 0.963 * b1 + w * 0.2965; b2 = 0.57 * b2 + w * 1.0526;
      d[i] = (b0 + b1 + b2 + w * 0.1848) * 0.18;
    }
    return buf;
  }

  pause() { if (this.ctx && this.ctx.state === 'running') this.ctx.suspend(); }
  resume() { if (this.ctx && this.ctx.state !== 'running') this.ctx.resume(); }

  // one breath, scheduled at the start of each cycle by the game (same rhythm as the visor vapour)
  // effort 0..1: walking/running makes it faster and heavier
  breathCycle(period, effort) {
    if (!this.ctx || this.ctx.state !== 'running') return;
    const t = this.ctx.currentTime, g = this.breathGain.gain, f = this.breathFilter.frequency;
    const amp = 0.26 + 0.16 * effort, inh = period * 0.36, exh = period * 0.42;
    g.cancelScheduledValues(t); f.cancelScheduledValues(t);
    // inhale: brighter, rising
    g.setValueAtTime(Math.max(g.value, 0.0001), t);
    g.linearRampToValueAtTime(amp * 0.8, t + inh * 0.55);
    g.linearRampToValueAtTime(0.004, t + inh);
    f.setValueAtTime(1150, t); f.linearRampToValueAtTime(1600, t + inh);
    // short pause, then a longer, darker exhale that fogs the visor
    const t2 = t + inh + period * 0.06;
    g.setValueAtTime(0.004, t2);
    g.linearRampToValueAtTime(amp, t2 + exh * 0.3);
    g.linearRampToValueAtTime(0.0, t2 + exh);
    f.setValueAtTime(820, t2); f.linearRampToValueAtTime(460, t2 + exh);
  }

  // a heavy, dull boot step
  step(intensity = 1) {
    if (!this.ctx || this.ctx.state !== 'running') return;
    const ctx = this.ctx, t = ctx.currentTime;
    const o = ctx.createOscillator(); o.type = 'sine';
    o.frequency.setValueAtTime(95, t); o.frequency.exponentialRampToValueAtTime(38, t + 0.16);
    const og = ctx.createGain();
    og.gain.setValueAtTime(0.0001, t);
    og.gain.exponentialRampToValueAtTime(0.32 * intensity, t + 0.012);
    og.gain.exponentialRampToValueAtTime(0.0001, t + 0.3);
    o.connect(og).connect(this.muffle); o.start(t); o.stop(t + 0.32);

    const n = ctx.createBufferSource(); n.buffer = this.noise;
    const lp = ctx.createBiquadFilter(); lp.type = 'lowpass'; lp.frequency.value = 520 + Math.random() * 160;
    const ng = ctx.createGain();
    ng.gain.setValueAtTime(0.0001, t);
    ng.gain.exponentialRampToValueAtTime(0.22 * intensity, t + 0.008);
    ng.gain.exponentialRampToValueAtTime(0.0001, t + 0.16);
    n.connect(lp).connect(ng).connect(this.muffle);
    n.start(t, Math.random() * 2); n.stop(t + 0.18);
  }
}
