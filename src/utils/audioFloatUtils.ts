import { Clip, MediaAsset } from '../types/ipc';

export interface FloatAudioSourceInfo {
  isFloat: boolean;
  bitDepth?: number;
  codec?: string;
  sampleFormat?: string;
  sampleRate?: number;
  reason: string;
}

export interface WaveformHeadroomAnalysis {
  hasRealPeaks: boolean;
  rawMaxLinear: number;
  rawMaxDb: number;
  hasOverZeroRaw: boolean;
  overZeroPeakCount: number;
  postGainMaxLinear: number;
  postGainMaxDb: number;
  effectiveOutputMaxLinear: number;
  effectiveOutputMaxDb: number;
  isSafeForAac: boolean;
  wouldClipAfterGainWithoutLimiter: boolean;
  recommendedGainDbToMinusOne: number | null;
}

// Populated by `loadAudioBuffer` / WAV header inspection for already-saved clips lacking new metadata fields
const runtimeDetectedFloatMap = new Map<string, { isFloat: boolean; bitDepth?: number; codec?: string }>();
const runtimeListeners = new Set<() => void>();

export function registerRuntimeFloatDetection(
  filePath: string,
  info: { isFloat: boolean; bitDepth?: number; codec?: string }
): void {
  if (!filePath) return;
  const prev = runtimeDetectedFloatMap.get(filePath);
  if (prev && prev.isFloat === info.isFloat && prev.bitDepth === info.bitDepth && prev.codec === info.codec) {
    return;
  }
  runtimeDetectedFloatMap.set(filePath, info);
  runtimeListeners.forEach((cb) => {
    try {
      cb();
    } catch {}
  });
}

export function subscribeRuntimeFloatDetection(listener: () => void): () => void {
  runtimeListeners.add(listener);
  return () => {
    runtimeListeners.delete(listener);
  };
}

/**
 * Parses a RIFF/WAVE header in memory to detect IEEE 32-bit/64-bit floating-point PCM
 * (Format tag 3 or WAVE_FORMAT_EXTENSIBLE with IEEE Float SubFormat GUID).
 */
export function inspectWavHeaderIsFloat(buffer: ArrayBuffer): { isFloat: boolean; bitDepth?: number; codec?: string } | null {
  if (!buffer || buffer.byteLength < 44) return null;
  const view = new DataView(buffer);
  const readFourCC = (offset: number) =>
    String.fromCharCode(
      view.getUint8(offset),
      view.getUint8(offset + 1),
      view.getUint8(offset + 2),
      view.getUint8(offset + 3)
    );

  const riff = readFourCC(0);
  const wave = readFourCC(8);
  if ((riff !== 'RIFF' && riff !== 'RF64') || wave !== 'WAVE') {
    return null;
  }

  let offset = 12;
  while (offset + 8 <= view.byteLength) {
    const chunkId = readFourCC(offset);
    const chunkSize = view.getUint32(offset + 4, true);
    const dataOffset = offset + 8;
    if (chunkId === 'fmt ' && dataOffset + 16 <= view.byteLength) {
      const audioFormat = view.getUint16(dataOffset, true);
      const bitsPerSample = view.getUint16(dataOffset + 14, true);
      if (audioFormat === 3) {
        return {
          isFloat: true,
          bitDepth: bitsPerSample || 32,
          codec: bitsPerSample === 64 ? 'pcm_f64le' : 'pcm_f32le',
        };
      }
      // WAVE_FORMAT_EXTENSIBLE (0xFFFE): check SubFormat GUID first 4 bytes (3 = IEEE_FLOAT)
      if (audioFormat === 0xfffe && chunkSize >= 40 && dataOffset + 28 <= view.byteLength) {
        const subFormatTag = view.getUint32(dataOffset + 24, true);
        if (subFormatTag === 3) {
          return {
            isFloat: true,
            bitDepth: bitsPerSample || 32,
            codec: bitsPerSample === 64 ? 'pcm_f64le' : 'pcm_f32le',
          };
        }
      }
      return {
        isFloat: false,
        bitDepth: bitsPerSample || undefined,
        codec: bitsPerSample ? `pcm_s${bitsPerSample}le` : 'pcm',
      };
    }
    const paddedSize = chunkSize + (chunkSize % 2);
    if (paddedSize <= 0 && chunkSize === 0) {
      offset += 8;
    } else {
      offset = dataOffset + paddedSize;
    }
  }

  return null;
}

/**
 * Determines whether a clip (and optional matching MediaAsset or waveform peaks) comes from a 32-bit float audio source.
 */
export function getClipFloatAudioInfo(
  clip?: Clip | null,
  asset?: MediaAsset | null,
  waveformPeaks?: number[] | null
): FloatAudioSourceInfo {
  const meta = clip?.metadata;
  const runtimeInfo = clip?.filePath ? runtimeDetectedFloatMap.get(clip.filePath) : undefined;

  const audioCodec =
    meta?.audioCodec ||
    asset?.audioCodec ||
    runtimeInfo?.codec ||
    ((meta?.codec && /pcm|aac|mp3|flac|opus|vorbis|fl32|fl64/i.test(meta.codec)) ? meta.codec : undefined) ||
    asset?.codec;

  const sampleFormat = meta?.audioSampleFormat || asset?.audioSampleFormat;
  const bitDepth = meta?.audioBitDepth || asset?.audioBitDepth || runtimeInfo?.bitDepth;
  const sampleRate = meta?.sampleRate || asset?.sampleRate;

  const codecLower = (audioCodec || '').toLowerCase();
  const fmtLower = (sampleFormat || '').toLowerCase();

  if (meta?.isFloatAudio === true || asset?.isFloatAudio === true || runtimeInfo?.isFloat === true) {
    return {
      isFloat: true,
      bitDepth: bitDepth || 32,
      codec: audioCodec || 'pcm_f32le',
      sampleFormat: sampleFormat || 'flt',
      sampleRate,
      reason: `Detected ${bitDepth || 32}-bit float source (${audioCodec || 'pcm_f32le'})`,
    };
  }

  if (
    codecLower.startsWith('pcm_f32') ||
    codecLower.startsWith('pcm_f64') ||
    codecLower === 'fl32' ||
    codecLower === 'fl64' ||
    (codecLower.includes('pcm') && (fmtLower === 'flt' || fmtLower === 'fltp' || fmtLower === 'dbl'))
  ) {
    return {
      isFloat: true,
      bitDepth: bitDepth || (codecLower.includes('64') ? 64 : 32),
      codec: audioCodec,
      sampleFormat,
      sampleRate,
      reason: `Probed floating-point PCM (${audioCodec})`,
    };
  }

  // Fallback for previously imported clips whose unclamped FFmpeg waveform stream exceeds 0 dBFS
  if (waveformPeaks && waveformPeaks.some((p) => p > 1.005)) {
    return {
      isFloat: true,
      bitDepth: 32,
      codec: audioCodec || 'pcm_f32le',
      sampleFormat: sampleFormat || 'flt',
      sampleRate,
      reason: 'Detected > 0 dBFS linear float headroom in audio peaks',
    };
  }

  return {
    isFloat: false,
    bitDepth,
    codec: audioCodec,
    sampleFormat,
    sampleRate,
    reason: audioCodec ? `Standard integer/compressed stream (${audioCodec})` : 'Standard audio stream',
  };
}

export function linearToDbfs(linear: number): number {
  if (!Number.isFinite(linear) || linear <= 0.00001) return -100;
  return 20 * Math.log10(linear);
}

export function dbToLinearGain(db: number): number {
  if (!Number.isFinite(db) || db <= -58) return 0;
  return Math.pow(10, db / 20);
}

export function applyCompressorTransfer(
  linearAmp: number,
  ratio: number = 1.0,
  thresholdDb: number = -16.0
): number {
  if (!Number.isFinite(linearAmp) || linearAmp <= 0 || ratio <= 1.01) {
    return Math.max(0, linearAmp);
  }
  const inDb = linearToDbfs(linearAmp);
  if (inDb <= thresholdDb) {
    return linearAmp;
  }
  const outDb = thresholdDb + (inDb - thresholdDb) / Math.max(1.0, ratio);
  return dbToLinearGain(outDb);
}

/**
 * Analyzes waveform peaks under live gain and limiter settings to separate recoverable
 * > 0 dBFS 32-bit float headroom from true post-export AAC/16-bit clipping.
 */
export function analyzeWaveformHeadroom(
  peaks: number[] | undefined | null,
  volumeDb: number = 0,
  dynamicsEnabled: boolean = false,
  ceilingDb: number = -1.0,
  compressorRatio: number = 1.0
): WaveformHeadroomAnalysis {
  if (!peaks || peaks.length === 0) {
    return {
      hasRealPeaks: false,
      rawMaxLinear: 0,
      rawMaxDb: -100,
      hasOverZeroRaw: false,
      overZeroPeakCount: 0,
      postGainMaxLinear: 0,
      postGainMaxDb: -100,
      effectiveOutputMaxLinear: 0,
      effectiveOutputMaxDb: -100,
      isSafeForAac: true,
      wouldClipAfterGainWithoutLimiter: false,
      recommendedGainDbToMinusOne: null,
    };
  }

  let rawMaxLinear = 0;
  let overZeroPeakCount = 0;
  for (let i = 0; i < peaks.length; i++) {
    const v = peaks[i];
    if (!Number.isFinite(v)) continue;
    if (v > rawMaxLinear) rawMaxLinear = v;
    if (v > 1.001) overZeroPeakCount++;
  }

  const gainLin = dbToLinearGain(volumeDb);
  const rawMaxDb = linearToDbfs(rawMaxLinear);
  const postGainMaxLinear = rawMaxLinear * gainLin;
  const postGainMaxDb = linearToDbfs(postGainMaxLinear);

  const ceilingLinear = dynamicsEnabled ? dbToLinearGain(ceilingDb) : 1.0;
  const compressedMaxLinear = dynamicsEnabled
    ? applyCompressorTransfer(postGainMaxLinear, compressorRatio, -16.0)
    : postGainMaxLinear;
  const effectiveOutputMaxLinear = dynamicsEnabled
    ? Math.min(compressedMaxLinear, ceilingLinear)
    : postGainMaxLinear;
  const effectiveOutputMaxDb = linearToDbfs(effectiveOutputMaxLinear);

  const wouldClipAfterGainWithoutLimiter = postGainMaxLinear > 0.999;
  const isSafeForAac = effectiveOutputMaxLinear <= 0.999;

  // Target -1.0 dBFS so AAC quantization & inter-sample peaks stay comfortably below 0 dBFS
  const recommendedGainDbToMinusOne =
    rawMaxLinear > 0.0001
      ? Number(Math.max(-60, Math.min(12, Math.floor((-1.0 - rawMaxDb) * 10) / 10)).toFixed(1))
      : null;

  return {
    hasRealPeaks: true,
    rawMaxLinear,
    rawMaxDb,
    hasOverZeroRaw: overZeroPeakCount > 0,
    overZeroPeakCount,
    postGainMaxLinear,
    postGainMaxDb,
    effectiveOutputMaxLinear,
    effectiveOutputMaxDb,
    isSafeForAac,
    wouldClipAfterGainWithoutLimiter,
    recommendedGainDbToMinusOne,
  };
}
