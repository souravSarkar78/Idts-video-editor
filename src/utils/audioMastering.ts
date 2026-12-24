import { Clip } from '../types/ipc';
import { inspectWavHeaderIsFloat, registerRuntimeFloatDetection } from './audioFloatUtils';

export interface AudioMasteringOptions {
  volumeDb?: number;
  pan?: number;
  bassGain?: number;
  midGain?: number;
  trebleGain?: number;
  isMuted?: boolean;
  duckingDb?: number;
  noiseReductionEnabled?: boolean;
  reductionDb?: number;
  ambientRecoveryEnabled?: boolean;
  ambientIntensity?: number;
  highPassEnabled?: boolean;
  highPassHz?: number;
  dynamicsEnabled?: boolean;
  compressorRatio?: number;
  ceilingDb?: number;
}

export interface TrackDspStrip {
  rumbleFilter: BiquadFilterNode;
  rumbleFilter2: BiquadFilterNode;
  bassFilter: BiquadFilterNode;
  midFilter: BiquadFilterNode;
  trebleFilter: BiquadFilterNode;
  pannerNode: StereoPannerNode;
  gainNode: GainNode;
  compressorNode: DynamicsCompressorNode;
  limiterNode: DynamicsCompressorNode;
  activeSource: AudioBufferSourceNode | null;
  activeSourcePath: string | null;
  startedAtCtxTime: number;
  startedAtOffset: number;
}

let sharedAudioContext: AudioContext | null = null;
const trackDspMap = new Map<string, TrackDspStrip>();
const audioBufferCache = new Map<string, AudioBuffer>();
const pendingBufferLoads = new Map<string, Promise<AudioBuffer | null>>();
const failedBufferLoads = new Set<string>();
const bufferLoadedListeners = new Set<(filePath: string) => void>();

/**
 * Subscribes to decoded AudioBuffer completion events so preview players immediately engage Web Audio DSP.
 */
export function subscribeAudioBufferLoaded(listener: (filePath: string) => void): () => void {
  bufferLoadedListeners.add(listener);
  return () => {
    bufferLoadedListeners.delete(listener);
  };
}

/**
 * Returns true if decoding this path previously failed (e.g. silent video with no audio stream).
 */
export function hasAudioBufferLoadFailed(filePath: string): boolean {
  return Boolean(filePath && failedBufferLoads.has(filePath));
}

/**
 * Returns a shared browser AudioContext, resuming it if suspended.
 */
export function getSharedAudioContext(): AudioContext {
  if (!sharedAudioContext || sharedAudioContext.state === 'closed') {
    const AudioCtx = window.AudioContext || (window as any).webkitAudioContext;
    sharedAudioContext = new AudioCtx();
  }
  return sharedAudioContext;
}

/**
 * Resumes AudioContext synchronously during a user gesture (pointerdown/keydown/play).
 */
export function unlockAudioContext(): void {
  try {
    const ctx = getSharedAudioContext();
    if (ctx && ctx.state === 'suspended') {
      ctx.resume().catch(() => {});
    }
  } catch {}
}

export type AudioFadeCurve = 'linear' | 's_curve' | 'logarithmic' | 'exponential';

export const AUDIO_FADE_CURVES: ReadonlyArray<{
  id: AudioFadeCurve;
  label: string;
  shortLabel: string;
  isLinear: boolean;
  description: string;
}> = [
  {
    id: 'linear',
    label: 'Linear',
    shortLabel: 'Linear',
    isLinear: true,
    description: 'Constant straight-line gain ramp',
  },
  {
    id: 's_curve',
    label: 'S-Curve (Smooth)',
    shortLabel: 'S-Curve',
    isLinear: false,
    description: 'Smooth cosine ease-in & ease-out (non-linear)',
  },
  {
    id: 'logarithmic',
    label: 'Logarithmic (Fast)',
    shortLabel: 'Log',
    isLinear: false,
    description: 'Equal-power quarter-sine swell / gentle late drop (non-linear)',
  },
  {
    id: 'exponential',
    label: 'Exponential (Slow)',
    shortLabel: 'Exp',
    isLinear: false,
    description: 'Slow quiet tail with dramatic swell/drop (non-linear)',
  },
];

/**
 * Evaluates normalized fade gain [0..1] for progress u in [0..1] (0 = silent, 1 = full level).
 */
export function evalAudioFadeGain(u: number, curve?: string): number {
  const t = Math.max(0, Math.min(1, Number.isFinite(u) ? u : 0));
  switch (curve) {
    case 's_curve':
    case 'ease_in_out':
    case 'hsin':
      return 0.5 * (1 - Math.cos(Math.PI * t));
    case 'logarithmic':
    case 'log':
    case 'qsin':
      return Math.sin((Math.PI / 2) * t);
    case 'exponential':
    case 'exp':
      return (Math.pow(10, 2 * t) - 1) / 99;
    case 'linear':
    case 'tri':
    default:
      return t;
  }
}

export function resolveClipFadeParams(
  clip?: Pick<Clip, 'durationSeconds' | 'durationMs' | 'audioProcessing'> | null
): {
  fadeInSeconds: number;
  fadeOutSeconds: number;
  fadeInCurve: AudioFadeCurve;
  fadeOutCurve: AudioFadeCurve;
  durationSeconds: number;
} {
  const dur = Math.max(
    0.05,
    clip?.durationSeconds ?? (clip?.durationMs ? clip.durationMs / 1000 : 10)
  );
  let fadeIn = Math.max(0, clip?.audioProcessing?.fadeInSeconds ?? 0);
  let fadeOut = Math.max(0, clip?.audioProcessing?.fadeOutSeconds ?? 0);
  if (fadeIn + fadeOut > dur && fadeIn + fadeOut > 0) {
    const ratio = dur / (fadeIn + fadeOut);
    fadeIn *= ratio;
    fadeOut *= ratio;
  }
  const normalizeCurve = (c?: string): AudioFadeCurve => {
    if (c === 's_curve' || c === 'logarithmic' || c === 'exponential' || c === 'linear') {
      return c;
    }
    return 'linear';
  };
  return {
    fadeInSeconds: fadeIn,
    fadeOutSeconds: fadeOut,
    fadeInCurve: normalizeCurve(clip?.audioProcessing?.fadeInCurve),
    fadeOutCurve: normalizeCurve(clip?.audioProcessing?.fadeOutCurve),
    durationSeconds: dur,
  };
}

/**
 * Computes combined linear fade multiplier [0..1] at clip-relative time `offsetSec`.
 */
export function getClipFadeMultiplier(
  clip?: Pick<Clip, 'durationSeconds' | 'durationMs' | 'audioProcessing'> | null,
  offsetSec: number = 0
): number {
  if (!clip?.audioProcessing) return 1;
  const { fadeInSeconds, fadeOutSeconds, fadeInCurve, fadeOutCurve, durationSeconds } =
    resolveClipFadeParams(clip);
  if (fadeInSeconds <= 0.001 && fadeOutSeconds <= 0.001) return 1;

  const t = Math.max(0, Math.min(durationSeconds, offsetSec));
  let mult = 1;
  if (fadeInSeconds > 0.001 && t < fadeInSeconds) {
    mult *= evalAudioFadeGain(t / fadeInSeconds, fadeInCurve);
  }
  if (fadeOutSeconds > 0.001 && t > durationSeconds - fadeOutSeconds) {
    mult *= evalAudioFadeGain((durationSeconds - t) / fadeOutSeconds, fadeOutCurve);
  }
  return Math.max(0, Math.min(1, mult));
}

/**
 * Computes interpolated volume (dB) at a given timeline offset for clips with volume keyframes and fades.
 */
export function getInterpolatedVolumeDb(clip?: Clip | null, offsetSec: number = 0): number {
  if (!clip) return 0;
  const baseDb = clip.volumeDb ?? clip.audioProcessing?.gainDb ?? 0;
  const kfs = clip.volumeKeyframes || clip.audioProcessing?.volumeKeyframes;

  let effectiveDb = baseDb;
  if (kfs && kfs.length > 0) {
    const sorted = [...kfs].sort((a, b) => a.time - b.time);
    if (offsetSec <= sorted[0].time) {
      effectiveDb = sorted[0].value;
    } else if (offsetSec >= sorted[sorted.length - 1].time) {
      effectiveDb = sorted[sorted.length - 1].value;
    } else {
      for (let i = 0; i < sorted.length - 1; i++) {
        const kfA = sorted[i];
        const kfB = sorted[i + 1];
        if (offsetSec >= kfA.time && offsetSec <= kfB.time) {
          const span = kfB.time - kfA.time;
          if (span <= 0) {
            effectiveDb = kfA.value;
          } else {
            const t = (offsetSec - kfA.time) / span;
            effectiveDb = kfA.value + (kfB.value - kfA.value) * t;
          }
          break;
        }
      }
    }
  }

  const fadeMult = getClipFadeMultiplier(clip, offsetSec);
  if (fadeMult <= 0.0005) return -60;
  if (fadeMult < 0.9999) {
    return Math.max(-60, effectiveDb + 20 * Math.log10(fadeMult));
  }
  return effectiveDb;
}

/**
 * Registers an in-memory AudioBuffer directly (e.g. for recorded voiceovers).
 */
export function registerAudioBuffer(filePath: string, buffer: AudioBuffer): void {
  if (filePath && buffer) {
    failedBufferLoads.delete(filePath);
    audioBufferCache.set(filePath, buffer);
    bufferLoadedListeners.forEach((listener) => listener(filePath));
  }
}

/**
 * Returns a cached AudioBuffer if available.
 */
export function getCachedAudioBuffer(filePath: string): AudioBuffer | null {
  return audioBufferCache.get(filePath) || null;
}

/**
 * Purges cached AudioBuffer entries for a specific file or all files
 */
export function purgeAudioBufferCache(filePath?: string): void {
  if (filePath) {
    audioBufferCache.delete(filePath);
    failedBufferLoads.delete(filePath);
  } else {
    audioBufferCache.clear();
    failedBufferLoads.clear();
  }
}

/**
 * Loads and decodes an audio file into an AudioBuffer using Tauri raw file read IPC or fetch.
 * This completely avoids CORS and MediaElementAudioSource cross-origin zeroing.
 */
export async function loadAudioBuffer(filePath: string): Promise<AudioBuffer | null> {
  if (!filePath) return null;
  if (failedBufferLoads.has(filePath)) return null;
  const isVideoContainer = /\.(mp4|mov|mkv|avi|m4v|webm|mts|m2ts|ts|flv|wmv|3gp|mpg|mpeg|ogv)$/i.test(filePath);
  const hasTauri = typeof window !== 'undefined' && Boolean((window as any).__TAURI_INTERNALS__);
  // In browser-only mode without Tauri backend, skip video container decodeAudioData
  if (isVideoContainer && !hasTauri) {
    return null;
  }
  if (audioBufferCache.has(filePath)) {
    return audioBufferCache.get(filePath)!;
  }
  if (pendingBufferLoads.has(filePath)) {
    return pendingBufferLoads.get(filePath)!;
  }

  const loadPromise = (async () => {
    const ctx = getSharedAudioContext();
    try {
      let arrayBuffer: ArrayBuffer | null = null;
      let targetPath = filePath;

      const readTauriAudioBuffer = async (p: string): Promise<ArrayBuffer | null> => {
        const { invoke } = await import('@tauri-apps/api/core');
        const res = await invoke<ArrayBuffer | Uint8Array | number[]>('read_audio_file', { path: p });
        if (res instanceof ArrayBuffer && res.byteLength > 0) {
          return res;
        } else if (ArrayBuffer.isView(res) && res.byteLength > 0) {
          return res.buffer.slice(res.byteOffset, res.byteOffset + res.byteLength) as ArrayBuffer;
        } else if (Array.isArray(res) && res.length > 0) {
          return new Uint8Array(res).buffer;
        }
        return null;
      };

      // 1. If in Tauri desktop, extract lightweight WAV for video containers or read audio bytes via binary IPC
      if (hasTauri) {
        try {
          const { invoke } = await import('@tauri-apps/api/core');
          if (isVideoContainer) {
            targetPath = await invoke<string>('extract_dsp_preview_audio', { path: filePath });
          }

          try {
            arrayBuffer = await readTauriAudioBuffer(targetPath);
          } catch (readErr) {
            // If direct WAV exceeds memory cap (>512MB) or cannot be read directly, downsample via cached FFmpeg preview
            if (!isVideoContainer) {
              targetPath = await invoke<string>('extract_dsp_preview_audio', { path: filePath });
              arrayBuffer = await readTauriAudioBuffer(targetPath);
            } else {
              throw readErr;
            }
          }
        } catch (ipcErr) {
          console.warn('Tauri audio DSP buffer load fallback:', ipcErr);
          if (isVideoContainer) return null;
        }
      }

      // 2. Fallback to fetch for web mode or blob URLs
      if (!arrayBuffer) {
        let src = filePath;
        if (
          !src.startsWith('blob:') &&
          !src.startsWith('http:') &&
          !src.startsWith('https:') &&
          !src.startsWith('data:') &&
          typeof window !== 'undefined'
        ) {
          const internals = (window as any).__TAURI_INTERNALS__;
          if (internals?.convertFileSrc) {
            src = internals.convertFileSrc(filePath, 'asset');
          }
        }
        const res = await fetch(src);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        arrayBuffer = await res.arrayBuffer();
      }

      if (!arrayBuffer) return null;

      // Inspect WAV header for IEEE 32-bit / 64-bit floating point format prior to AudioBuffer decode
      const headerInfo = inspectWavHeaderIsFloat(arrayBuffer);
      if (headerInfo) {
        registerRuntimeFloatDetection(filePath, headerInfo);
      }

      // Decode PCM data into AudioBuffer; if native WebView2 decode fails (e.g. WAVE_FORMAT_EXTENSIBLE
      // 32-bit float WAV or unsupported container/codec), transcode to standard float32 WAV via FFmpeg.
      let decoded: AudioBuffer;
      try {
        decoded = await ctx.decodeAudioData(arrayBuffer.slice(0));
      } catch (decodeErr) {
        if (hasTauri && !isVideoContainer) {
          const { invoke } = await import('@tauri-apps/api/core');
          const previewWavPath = await invoke<string>('extract_dsp_preview_audio', { path: filePath });
          const previewBuf = await readTauriAudioBuffer(previewWavPath);
          if (!previewBuf) throw decodeErr;
          decoded = await ctx.decodeAudioData(previewBuf.slice(0));
        } else {
          throw decodeErr;
        }
      }

      // Secondary runtime check: any sample > 1.001 confirms unclamped float headroom
      if (!headerInfo?.isFloat) {
        for (let ch = 0; ch < decoded.numberOfChannels; ch++) {
          const data = decoded.getChannelData(ch);
          for (let i = 0; i < data.length; i += 64) {
            if (Math.abs(data[i]) > 1.001) {
              registerRuntimeFloatDetection(filePath, {
                isFloat: true,
                bitDepth: 32,
                codec: 'pcm_f32le',
              });
              break;
            }
          }
        }
      }

      failedBufferLoads.delete(filePath);
      audioBufferCache.set(filePath, decoded);
      bufferLoadedListeners.forEach((listener) => listener(filePath));
      return decoded;
    } catch (err) {
      failedBufferLoads.add(filePath);
      console.warn('Failed to load audio buffer for:', filePath, err);
      return null;
    } finally {
      pendingBufferLoads.delete(filePath);
    }
  })();

  pendingBufferLoads.set(filePath, loadPromise);
  return loadPromise;
}

/**
 * Gets or creates the persistent Web Audio DSP filter strip for a track.
 */
export function getOrCreateTrackDsp(trackId: string): TrackDspStrip {
  if (trackDspMap.has(trackId)) {
    return trackDspMap.get(trackId)!;
  }

  const ctx = getSharedAudioContext();

  // 0. Cascaded 4th-order (-24 dB/oct) High-Pass / Low-Cut Filter
  const rumbleFilter = ctx.createBiquadFilter();
  rumbleFilter.type = 'highpass';
  rumbleFilter.frequency.value = 10;
  rumbleFilter.Q.value = 0.707;

  const rumbleFilter2 = ctx.createBiquadFilter();
  rumbleFilter2.type = 'highpass';
  rumbleFilter2.frequency.value = 10;
  rumbleFilter2.Q.value = 0.707;

  // 1. Bass Lowshelf Filter (100 Hz, ±15 dB)
  const bassFilter = ctx.createBiquadFilter();
  bassFilter.type = 'lowshelf';
  bassFilter.frequency.value = 100;
  bassFilter.gain.value = 0;

  // 2. Mid Peaking Filter (1000 Hz, Q = 1.0, ±15 dB)
  const midFilter = ctx.createBiquadFilter();
  midFilter.type = 'peaking';
  midFilter.frequency.value = 1000;
  midFilter.Q.value = 1.0;
  midFilter.gain.value = 0;

  // 3. Treble Highshelf Filter (8000 Hz, ±15 dB)
  const trebleFilter = ctx.createBiquadFilter();
  trebleFilter.type = 'highshelf';
  trebleFilter.frequency.value = 8000;
  trebleFilter.gain.value = 0;

  // 4. Stereo Panner (-1.0 Left to +1.0 Right)
  const pannerNode = ctx.createStereoPanner();
  pannerNode.pan.value = 0;

  // 5. Track Output Gain Node (Volume dB + Dynamic Ducking)
  const gainNode = ctx.createGain();
  gainNode.gain.value = 1.0;

  // 6. Dynamics Compressor + Export Ceiling Safety Limiter (transparent bypass by default)
  const compressorNode = ctx.createDynamicsCompressor();
  compressorNode.threshold.value = 0;
  compressorNode.ratio.value = 1;
  compressorNode.knee.value = 6;
  compressorNode.attack.value = 0.005;
  compressorNode.release.value = 0.08;

  const limiterNode = ctx.createDynamicsCompressor();
  limiterNode.threshold.value = 0;
  limiterNode.ratio.value = 1;
  limiterNode.knee.value = 0;
  limiterNode.attack.value = 0.001;
  limiterNode.release.value = 0.04;

  // Connect chain: hpf1 -> hpf2 -> bass -> mid -> treble -> panner -> gain -> compressor -> limiter -> destination
  rumbleFilter
    .connect(rumbleFilter2)
    .connect(bassFilter)
    .connect(midFilter)
    .connect(trebleFilter)
    .connect(pannerNode)
    .connect(gainNode)
    .connect(compressorNode)
    .connect(limiterNode)
    .connect(ctx.destination);

  const strip: TrackDspStrip = {
    rumbleFilter,
    rumbleFilter2,
    bassFilter,
    midFilter,
    trebleFilter,
    pannerNode,
    gainNode,
    compressorNode,
    limiterNode,
    activeSource: null,
    activeSourcePath: null,
    startedAtCtxTime: 0,
    startedAtOffset: 0,
  };

  trackDspMap.set(trackId, strip);
  return strip;
}

/**
 * Updates 3-Band Parametric EQ, Stereo Pan, Volume and Auto-Ducking in real time on a track strip.
 */
export function updateTrackDspParameters(
  trackId: string,
  options: AudioMasteringOptions
): void {
  const strip = getOrCreateTrackDsp(trackId);
  const ctx = getSharedAudioContext();
  const now = ctx.currentTime;

  const isMuted = Boolean(options.isMuted);
  const baseDb = options.volumeDb ?? 0;
  const duckDb = options.duckingDb ?? 0;
  const totalDb = baseDb + duckDb;

  const linearGain = isMuted || totalDb <= -58 ? 0 : Math.pow(10, totalDb / 20);
  const bass = Number.isFinite(options.bassGain) ? Math.max(-15, Math.min(15, options.bassGain!)) : 0;
  const mid = Number.isFinite(options.midGain) ? Math.max(-15, Math.min(15, options.midGain!)) : 0;
  const treble = Number.isFinite(options.trebleGain) ? Math.max(-15, Math.min(15, options.trebleGain!)) : 0;
  const pan = Number.isFinite(options.pan) ? Math.max(-1.0, Math.min(1.0, options.pan!)) : 0;
  const noiseReduction = Boolean(options.noiseReductionEnabled);
  const cutoffHz = options.highPassEnabled
    ? Math.max(20, Math.min(500, options.highPassHz ?? 80))
    : noiseReduction
    ? 85
    : 10;

  const dynEnabled = Boolean(options.dynamicsEnabled);
  const compRatio = dynEnabled ? Math.max(1.0, Math.min(12.0, options.compressorRatio ?? 3.0)) : 1.0;
  const compThreshold = dynEnabled ? -16 : 0;
  const limiterRatio = dynEnabled ? 20 : 1;
  const limiterThreshold = dynEnabled ? Math.max(-12, Math.min(-0.1, options.ceilingDb ?? -1.0)) : 0;

  const applyDirect = () => {
    strip.rumbleFilter.frequency.value = cutoffHz;
    strip.rumbleFilter2.frequency.value = cutoffHz;
    strip.bassFilter.gain.value = bass;
    strip.midFilter.gain.value = mid;
    strip.trebleFilter.gain.value = treble;
    strip.pannerNode.pan.value = pan;
    strip.gainNode.gain.value = linearGain;
    strip.compressorNode.threshold.value = compThreshold;
    strip.compressorNode.ratio.value = compRatio;
    strip.limiterNode.threshold.value = limiterThreshold;
    strip.limiterNode.ratio.value = limiterRatio;
  };

  if (ctx.state !== 'running') {
    applyDirect();
  }

  try {
    strip.rumbleFilter.frequency.setTargetAtTime(cutoffHz, now, 0.015);
    strip.rumbleFilter2.frequency.setTargetAtTime(cutoffHz, now, 0.015);
    strip.bassFilter.gain.setTargetAtTime(bass, now, 0.01);
    strip.midFilter.gain.setTargetAtTime(mid, now, 0.01);
    strip.trebleFilter.gain.setTargetAtTime(treble, now, 0.01);
    strip.pannerNode.pan.setTargetAtTime(pan, now, 0.01);
    strip.gainNode.gain.setTargetAtTime(linearGain, now, 0.01);
    strip.compressorNode.threshold.setTargetAtTime(compThreshold, now, 0.015);
    strip.compressorNode.ratio.setTargetAtTime(compRatio, now, 0.015);
    strip.limiterNode.threshold.setTargetAtTime(limiterThreshold, now, 0.01);
    strip.limiterNode.ratio.setTargetAtTime(limiterRatio, now, 0.01);
  } catch {
    applyDirect();
  }
}

/**
 * Starts playing an AudioBuffer through the track's DSP chain at the exact offset.
 */
export function startTrackBufferPlayback(
  trackId: string,
  audioBuffer: AudioBuffer,
  offsetSec: number,
  sourcePath?: string
): void {
  const strip = getOrCreateTrackDsp(trackId);
  const ctx = getSharedAudioContext();

  if (ctx.state === 'suspended') {
    ctx.resume().catch(() => {});
  }

  // Stop previous source if already playing
  if (strip.activeSource) {
    try {
      strip.activeSource.stop();
      strip.activeSource.disconnect();
    } catch {}
    strip.activeSource = null;
    strip.activeSourcePath = null;
  }

  if (offsetSec >= audioBuffer.duration - 0.02) {
    return;
  }

  const source = ctx.createBufferSource();
  source.buffer = audioBuffer;
  source.connect(strip.rumbleFilter);

  const safeOffset = Math.max(0, Math.min(audioBuffer.duration - 0.02, offsetSec));
  source.start(0, safeOffset);

  strip.activeSource = source;
  strip.activeSourcePath = sourcePath ?? null;
  strip.startedAtCtxTime = ctx.currentTime;
  strip.startedAtOffset = safeOffset;

  source.onended = () => {
    if (strip.activeSource === source) {
      strip.activeSource = null;
      strip.activeSourcePath = null;
    }
  };
}

/**
 * Stops buffer playback on a track.
 */
export function stopTrackBufferPlayback(trackId: string): void {
  const strip = trackDspMap.get(trackId);
  if (!strip || !strip.activeSource) return;

  try {
    strip.activeSource.stop();
    strip.activeSource.disconnect();
  } catch {}
  strip.activeSource = null;
  strip.activeSourcePath = null;
}

/**
 * Returns whether an AudioBuffer is actively playing through the track's DSP chain.
 */
export function isTrackBufferActive(trackId: string, expectedSourcePath?: string): boolean {
  const strip = trackDspMap.get(trackId);
  if (!strip || !strip.activeSource) return false;
  if (expectedSourcePath !== undefined && strip.activeSourcePath !== expectedSourcePath) {
    return false;
  }
  return true;
}

/**
 * Returns current accurate audio clock from an active track DSP buffer.
 */
export function getTrackDspClock(trackId: string): number | null {
  const strip = trackDspMap.get(trackId);
  if (!strip || !strip.activeSource) return null;
  const ctx = getSharedAudioContext();
  const elapsed = ctx.currentTime - strip.startedAtCtxTime;
  return strip.startedAtOffset + Math.max(0, elapsed);
}
