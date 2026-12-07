/**
 * @file audio.ts
 * @description Game mode sound: a quiet generative tune (one for the whole map,
 * and one per town style that fades in when the camera closes in on a town),
 * plus the beacon chime and the coin sound. All synthesized with Web Audio; no audio files.
 * @author Alex Krause
 */

import type { MusicParams } from "./styles";

const hz = (midi: number): number => 440 * 2 ** ((midi - 69) / 12);

const degree = (m: MusicParams, i: number): number => {
  const n = m.scale.length;
  return m.root + (m.scale[((i % n) + n) % n] ?? 0) + 12 * Math.floor(i / n);
};

const VOLUME = 0.32;
const FADE_OUT_S = 1.4;
const FADE_IN_S = 2.2;

/** The tune of the whole map, heard until the camera closes in on a town. */
export const OVERVIEW_MUSIC: MusicParams = {
  root: 48,
  scale: [0, 2, 4, 7, 9],
  bpm: 64,
  wave: "sine",
  bright: 1500,
  dens: 0.32,
};

export class GameAudio {
  private ac: AudioContext | null = null;
  private master: GainNode | null = null;
  /** Music only, so a tune can fade without touching chimes and coins. */
  private bus: GainNode | null = null;
  private pending: MusicParams | null = null;
  private swap: ReturnType<typeof setTimeout> | undefined;
  private delay: DelayNode | null = null;
  private timer: ReturnType<typeof setInterval> | undefined;
  private nextT = 0;
  private step = 0;
  private deg = 0;
  private music: MusicParams | null = null;
  muted = false;

  get started(): boolean {
    return !!this.ac;
  }

  /** Must be called from a user gesture (browsers block audio otherwise). */
  start(): void {
    if (this.ac) return;
    const Ctor =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctor) return;
    const ac = new Ctor();
    const master = ac.createGain();
    master.gain.value = this.muted ? 0 : VOLUME;
    const comp = ac.createDynamicsCompressor();
    master.connect(comp).connect(ac.destination);
    const delay = ac.createDelay();
    delay.delayTime.value = 0.38;
    const fb = ac.createGain();
    fb.gain.value = 0.38;
    const wet = ac.createGain();
    wet.gain.value = 0.35;
    delay.connect(fb).connect(delay);
    delay.connect(wet).connect(master);
    const bus = ac.createGain();
    bus.connect(master);
    this.ac = ac;
    this.master = master;
    this.bus = bus;
    this.delay = delay;
    this.nextT = ac.currentTime + 0.1;
    this.timer = setInterval(this.schedule, 50);
  }

  /** Switch tune with a soft cross-fade: the old one fades out, the new one in. */
  setMusic(params: MusicParams): void {
    const { ac, bus } = this;
    if (!ac || !bus || !this.music) {
      this.music = params;
      return;
    }
    if (this.swap === undefined) {
      if (params === this.music) return;
      const t = ac.currentTime;
      bus.gain.cancelScheduledValues(t);
      bus.gain.setValueAtTime(bus.gain.value, t);
      bus.gain.linearRampToValueAtTime(0, t + FADE_OUT_S);
      this.swap = setTimeout(() => {
        this.swap = undefined;
        if (this.pending) this.music = this.pending;
        this.pending = null;
        if (!this.ac || !this.bus) return;
        const now = this.ac.currentTime;
        this.bus.gain.cancelScheduledValues(now);
        this.bus.gain.setValueAtTime(0, now);
        this.bus.gain.linearRampToValueAtTime(1, now + FADE_IN_S);
      }, FADE_OUT_S * 1000);
    }
    // Mid-fade: whatever was asked for last is what fades in.
    this.pending = params;
  }

  setMuted(muted: boolean): void {
    this.muted = muted;
    if (this.master) this.master.gain.value = muted ? 0 : VOLUME;
  }

  chime(): void {
    if (!this.ac || this.muted) return;
    const t0 = this.ac.currentTime;
    this.note(t0, hz(84), 1.2, "sine", 0.09, 0.005, 4000);
    this.note(t0 + 0.14, hz(88), 1.4, "sine", 0.08, 0.005, 4000);
  }

  coin(): void {
    if (!this.ac || this.muted) return;
    const t0 = this.ac.currentTime;
    this.note(t0, hz(88), 0.3, "square", 0.04, 0.003, 3000, false);
    this.note(t0 + 0.07, hz(93), 0.5, "square", 0.04, 0.003, 3000, false);
  }

  destroy(): void {
    clearInterval(this.timer);
    clearTimeout(this.swap);
    this.swap = undefined;
    void this.ac?.close().catch(() => {});
    this.ac = null;
    this.master = null;
    this.bus = null;
    this.delay = null;
  }

  private note(
    time: number,
    f: number,
    dur: number,
    type: OscillatorType,
    vol: number,
    att: number,
    bright: number,
    send = true,
    out: GainNode | null = this.master
  ): void {
    const { ac, delay } = this;
    if (!ac || !out || !delay) return;
    const o = ac.createOscillator();
    const v = ac.createGain();
    const lp = ac.createBiquadFilter();
    o.type = type;
    o.frequency.value = f;
    lp.type = "lowpass";
    lp.frequency.value = bright;
    v.gain.setValueAtTime(0, time);
    v.gain.linearRampToValueAtTime(vol, time + att);
    v.gain.exponentialRampToValueAtTime(0.0001, time + dur);
    o.connect(lp).connect(v).connect(out);
    if (send) {
      // Music echoes follow the music fade; chime echoes do not.
      if (out === this.bus) {
        const s = ac.createGain();
        s.gain.value = out.gain.value;
        v.connect(s).connect(delay);
      } else v.connect(delay);
    }
    o.start(time);
    o.stop(time + dur + 0.05);
  }

  private schedule = (): void => {
    const { ac, music: m } = this;
    // A hidden tab throttles timers; skipping avoids a burst of notes on return.
    if (!ac || !m || this.muted || document.hidden) {
      if (ac) this.nextT = Math.max(this.nextT, ac.currentTime + 0.1);
      return;
    }
    const e = 60 / m.bpm / 2;
    while (this.nextT < ac.currentTime + 0.2) {
      const bar = Math.floor(this.step / 8);
      const beat = this.step % 8;
      const prog = ([0, 5, 3, 4][bar % 4] ?? 0) % m.scale.length;
      if (beat === 0) {
        for (const k of [0, 2, 4]) {
          this.note(
            this.nextT,
            hz(degree(m, prog + k)),
            e * 8.5,
            "sine",
            0.045,
            0.9,
            900,
            false,
            this.bus
          );
        }
        this.note(
          this.nextT,
          hz(degree(m, prog) - 12),
          e * 6,
          "sine",
          0.09,
          0.05,
          500,
          false,
          this.bus
        );
      }
      if (Math.random() < m.dens && beat % (m.bpm < 62 ? 2 : 1) === 0) {
        this.deg += [-2, -1, 1, 1, 2][Math.floor(Math.random() * 5)] ?? 1;
        this.deg = Math.max(-2, Math.min(9, this.deg));
        this.note(
          this.nextT,
          hz(degree(m, this.deg + prog) + 12),
          e * 2.2,
          m.wave,
          m.wave === "square" ? 0.035 : 0.07,
          0.008,
          m.bright,
          true,
          this.bus
        );
      }
      this.nextT += e;
      this.step++;
    }
  };
}
