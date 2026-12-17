import type { SoundChannelId } from '../types';

export interface SoundChannelMeta {
  id: SoundChannelId;
  name: string;
  subtitle: string;
}

export const SOUND_CHANNELS: SoundChannelMeta[] = [
  { id: 'rain', name: '细雨', subtitle: '屋檐微雨' },
  { id: 'forest', name: '松林', subtitle: '山风穿叶' },
  { id: 'ocean', name: '海浪', subtitle: '潮汐节律' },
  { id: 'hearth', name: '壁炉', subtitle: '木炭轻爆' },
  { id: 'cafe', name: '书房', subtitle: '暖调褐噪' },
];

export const SOUNDSCAPE_PRESETS: {
  id: string;
  label: string;
  mix: Record<SoundChannelId, number>;
}[] = [
  {
    id: 'study',
    label: '深夜书房',
    mix: { rain: 55, forest: 0, ocean: 0, hearth: 35, cafe: 28 },
  },
  {
    id: 'cabin',
    label: '雨夜木屋',
    mix: { rain: 72, forest: 24, ocean: 0, hearth: 48, cafe: 0 },
  },
  {
    id: 'coast',
    label: '晨雾海岸',
    mix: { rain: 15, forest: 30, ocean: 65, hearth: 0, cafe: 10 },
  },
  {
    id: 'silent',
    label: '全部静音',
    mix: { rain: 0, forest: 0, ocean: 0, hearth: 0, cafe: 0 },
  },
];

interface ChannelNode {
  source: AudioBufferSourceNode;
  gain: GainNode;
}

interface PendingStopEntry {
  timer: ReturnType<typeof setTimeout>;
  cleanup: () => void;
}

class ProceduralSoundscapeEngine {
  private ctx: AudioContext | null = null;
  private masterGain: GainNode | null = null;
  private analyser: AnalyserNode | null = null;
  private channels = new Map<SoundChannelId, ChannelNode>();
  private buffers = new Map<SoundChannelId, AudioBuffer>();
  private stopTimers = new Map<SoundChannelId, PendingStopEntry>();
  private releaseTimer: ReturnType<typeof setTimeout> | null = null;
  private masterVolume = 0.65;
  private activePreset = 'silent';
  private levels: Record<SoundChannelId, number> = {
    rain: 0,
    forest: 0,
    ocean: 0,
    hearth: 0,
    cafe: 0,
  };

  private ensureContext(): AudioContext | null {
    if (typeof window === 'undefined') return null;
    const Ctor =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctor) return null;
    if (!this.ctx || this.ctx.state === 'closed') {
      this.ctx = new Ctor();
      this.buffers.clear();
      this.masterGain = this.ctx.createGain();
      this.masterGain.gain.value = this.masterVolume;
      this.analyser = this.ctx.createAnalyser();
      this.analyser.fftSize = 64;
      this.analyser.smoothingTimeConstant = 0.82;
      this.masterGain.connect(this.analyser);
      this.analyser.connect(this.ctx.destination);
    }
    if (this.ctx.state === 'suspended') {
      void this.ctx.resume();
    }
    return this.ctx;
  }

  private getBuffer(ctx: AudioContext, id: SoundChannelId): AudioBuffer {
    const existing = this.buffers.get(id);
    if (existing) return existing;

    const rate = ctx.sampleRate;
    const durationSec = 10;
    const buf = ctx.createBuffer(2, rate * durationSec, rate);

    for (let ch = 0; ch < 2; ch++) {
      const data = buf.getChannelData(ch);
      let low = 0;
      let brown = 0;
      let burst = 0;
      let phaseOffset = ch * 1.3;

      for (let i = 0; i < data.length; i++) {
        const t = i / rate;
        const white = Math.random() * 2 - 1;
        low = 0.968 * low + 0.032 * white;
        brown = Math.max(-1, Math.min(1, 0.992 * brown + 0.018 * white));

        if (id === 'rain') {
          const drop = Math.random() < 0.00035 ? (Math.random() * 0.45 - 0.22) : 0;
          data[i] = white * 0.065 + low * 0.42 + drop;
        } else if (id === 'forest') {
          const breeze = 0.55 + 0.42 * Math.sin((t + phaseOffset) * 0.55);
          const u = (t + ch * 0.7) % 4.2;
          const bird =
            u < 0.16
              ? 0.028 * Math.sin(9800 * u + 2800 * u * u) * Math.sin((u / 0.16) * Math.PI)
              : 0;
          data[i] = low * 0.44 * breeze + bird;
        } else if (id === 'ocean') {
          const swell = 0.52 + 0.46 * Math.sin(((t + phaseOffset) * Math.PI) / 4.8);
          data[i] = (brown * 0.52 + low * 0.22 + white * 0.025) * swell;
        } else if (id === 'hearth') {
          if (Math.random() < 0.00018) burst = 0.4 + Math.random() * 0.55;
          burst *= 0.986;
          data[i] = brown * 0.58 + white * burst * 0.75;
        } else {
          // Warm café / study brown noise with gentle room resonance
          const hum = 0.012 * Math.sin(2 * Math.PI * 110 * t);
          data[i] = brown * 0.55 + low * 0.12 + hum;
        }
      }
    }
    this.buffers.set(id, buf);
    return buf;
  }

  private clearReleaseTimer(): void {
    if (this.releaseTimer !== null) {
      clearTimeout(this.releaseTimer);
      this.releaseTimer = null;
    }
  }

  private closeContext(): void {
    this.buffers.clear();
    if (this.masterGain) {
      try {
        this.masterGain.disconnect();
      } catch {
        // ignore
      }
      this.masterGain = null;
    }
    if (this.analyser) {
      try {
        this.analyser.disconnect();
      } catch {
        // ignore
      }
      this.analyser = null;
    }
    if (this.ctx) {
      const ctx = this.ctx;
      this.ctx = null;
      if (ctx.state !== 'closed' && typeof ctx.close === 'function') {
        void ctx.close().catch(() => {});
      }
    }
  }

  private scheduleReleaseIfIdle(): void {
    this.clearReleaseTimer();
    const hasActive = Object.values(this.levels).some((v) => v > 0);
    if (hasActive || !this.ctx || this.ctx.state === 'closed') return;
    const delay = this.stopTimers.size > 0 ? 300 : 0;
    const doRelease = () => {
      this.releaseTimer = null;
      if (Object.values(this.levels).some((v) => v > 0)) return;
      for (const entry of this.stopTimers.values()) {
        clearTimeout(entry.timer);
        entry.cleanup();
      }
      this.stopTimers.clear();
      this.closeContext();
    };
    if (delay === 0) {
      doRelease();
    } else {
      this.releaseTimer = setTimeout(doRelease, delay);
    }
  }

  public setChannelLevel(id: SoundChannelId, value0to100: number): void {
    const clamped = Math.max(0, Math.min(100, Math.round(value0to100)));
    this.levels[id] = clamped;

    const pendingStop = this.stopTimers.get(id);
    if (pendingStop !== undefined) {
      clearTimeout(pendingStop.timer);
      this.stopTimers.delete(id);
      pendingStop.cleanup();
    }

    if (clamped === 0) {
      const node = this.channels.get(id);
      if (node && this.ctx) {
        const now = this.ctx.currentTime;
        node.gain.gain.setTargetAtTime(0.0001, now, 0.06);
        const src = node.source;
        const gain = node.gain;
        const cleanup = () => {
          try {
            src.stop();
            src.disconnect();
            gain.disconnect();
          } catch {
            // already stopped
          }
        };
        const timer = setTimeout(() => {
          this.stopTimers.delete(id);
          cleanup();
        }, 260);
        this.stopTimers.set(id, { timer, cleanup });
        this.channels.delete(id);
      }
      this.scheduleReleaseIfIdle();
      return;
    }

    this.clearReleaseTimer();
    const ctx = this.ensureContext();
    if (!ctx || !this.masterGain) return;

    let node = this.channels.get(id);
    if (!node) {
      const source = ctx.createBufferSource();
      source.buffer = this.getBuffer(ctx, id);
      source.loop = true;
      const gain = ctx.createGain();
      gain.gain.value = 0.0001;
      source.connect(gain);
      gain.connect(this.masterGain);
      source.start();
      node = { source, gain };
      this.channels.set(id, node);
    }

    const target = (clamped / 100) * 0.72;
    node.gain.gain.setTargetAtTime(target, ctx.currentTime, 0.08);
  }

  public applyMix(mix: Record<SoundChannelId, number>, presetId = 'custom'): void {
    this.activePreset = presetId;
    for (const id of Object.keys(mix) as SoundChannelId[]) {
      this.setChannelLevel(id, mix[id]);
    }
  }

  public setActivePreset(presetId: string): void {
    this.activePreset = presetId;
  }

  public getState(): {
    levels: Record<SoundChannelId, number>;
    masterVolume: number;
    activePreset: string;
  } {
    return {
      levels: { ...this.levels },
      masterVolume: Math.round(this.masterVolume * 100),
      activePreset: this.activePreset,
    };
  }

  public setMasterVolume(value0to100: number): void {
    this.masterVolume = Math.max(0, Math.min(1, value0to100 / 100));
    if (this.masterGain && this.ctx) {
      this.masterGain.gain.setTargetAtTime(this.masterVolume, this.ctx.currentTime, 0.04);
    }
  }

  public getSpectrumBars(barCount = 24): number[] {
    const activeTotal = Object.values(this.levels).reduce((acc, v) => acc + v, 0);
    if (activeTotal === 0) {
      return Array.from({ length: barCount }, () => 0.06);
    }
    if (!this.analyser) {
      return Array.from({ length: barCount }, (_, i) => {
        const wave = Math.sin(Date.now() / 320 + i * 0.55) * 0.22 + 0.35;
        return Math.min(0.95, wave * (activeTotal / 140));
      });
    }
    const bins = new Uint8Array(this.analyser.frequencyBinCount);
    this.analyser.getByteFrequencyData(bins);
    const out: number[] = [];
    for (let i = 0; i < barCount; i++) {
      const binIdx = Math.min(bins.length - 1, Math.floor((i / barCount) * bins.length * 0.75));
      const normalized = bins[binIdx] / 255;
      out.push(Math.max(0.08, Math.min(1, normalized * 1.45)));
    }
    return out;
  }

  public stopAll(): void {
    this.activePreset = 'silent';
    for (const id of Object.keys(this.levels) as SoundChannelId[]) {
      this.setChannelLevel(id, 0);
    }
    this.scheduleReleaseIfIdle();
  }

  public dispose(): void {
    this.activePreset = 'silent';
    this.clearReleaseTimer();
    for (const entry of this.stopTimers.values()) {
      clearTimeout(entry.timer);
      entry.cleanup();
    }
    this.stopTimers.clear();
    for (const id of Object.keys(this.levels) as SoundChannelId[]) {
      this.levels[id] = 0;
    }
    for (const node of this.channels.values()) {
      try {
        node.source.stop();
        node.source.disconnect();
        node.gain.disconnect();
      } catch {
        // already stopped
      }
    }
    this.channels.clear();
    this.closeContext();
  }
}

export const soundscapeEngine = new ProceduralSoundscapeEngine();
