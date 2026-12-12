import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  X,
  SlidersHorizontal,
  Volume2,
  AlertCircle,
  ShieldCheck,
  Sparkles,
  RotateCcw,
  Play,
  Pause,
  Waves,
  CheckCircle2,
} from 'lucide-react';
import { AlertTriangle } from '@/components/Icons';
import { useShallow } from 'zustand/react/shallow';
import { useTimelineStore } from '../../store/timelineStore';
import { Clip } from '../../types/ipc';
import {
  analyzeWaveformHeadroom,
  dbToLinearGain,
  getClipFloatAudioInfo,
  subscribeRuntimeFloatDetection,
} from '../../utils/audioFloatUtils';
import {
  getCachedAudioBuffer,
  getSharedAudioContext,
  loadAudioBuffer,
  unlockAudioContext,
} from '../../utils/audioMastering';
import { resolveLocalAssetSrc } from '../../utils/frameCacheService';

interface AuditionRig {
  kind: 'webaudio';
  source: AudioBufferSourceNode;
  hpf: BiquadFilterNode;
  bass: BiquadFilterNode;
  mid: BiquadFilterNode;
  treble: BiquadFilterNode;
  pan: StereoPannerNode;
  gain: GainNode;
  comp: DynamicsCompressorNode;
  lim: DynamicsCompressorNode;
  startedAtCtxTime: number;
  startedAtRelSec: number;
}

interface MediaElementAuditionRig {
  kind: 'element';
  element: HTMLAudioElement;
}

type ActiveAudition = AuditionRig | MediaElementAuditionRig | null;

function formatMmSsMs(sec: number): string {
  const clamped = Math.max(0, Number.isFinite(sec) ? sec : 0);
  const mins = Math.floor(clamped / 60);
  const secs = Math.floor(clamped % 60);
  const cs = Math.floor((clamped % 1) * 100);
  return `${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}.${cs
    .toString()
    .padStart(2, '0')}`;
}

export const AdvancedAudioModal: React.FC = () => {
  const {
    isAdvancedAudioModalOpen,
    advancedAudioClipId,
    setIsAdvancedAudioModalOpen,
    tracks,
    assets,
    waveformData,
    fetchWaveformData,
    updateClipAdjustments,
    updateClipAudioProcessing,
    setIsNoiseModalOpen,
    applyClipSpectralDenoise,
  } = useTimelineStore(
    useShallow((state) => ({
      isAdvancedAudioModalOpen: state.isAdvancedAudioModalOpen,
      advancedAudioClipId: state.advancedAudioClipId,
      setIsAdvancedAudioModalOpen: state.setIsAdvancedAudioModalOpen,
      tracks: state.tracks,
      assets: state.assets,
      waveformData: state.waveformData,
      fetchWaveformData: state.fetchWaveformData,
      updateClipAdjustments: state.updateClipAdjustments,
      updateClipAudioProcessing: state.updateClipAudioProcessing,
      setIsNoiseModalOpen: state.setIsNoiseModalOpen,
      applyClipSpectralDenoise: state.applyClipSpectralDenoise,
    }))
  );

  const [, setRuntimeRev] = useState(0);
  const [isAuditioning, setIsAuditioning] = useState(false);
  const [isDraggingPlaybar, setIsDraggingPlaybar] = useState(false);
  const [modalPlayRelSec, setModalPlayRelSec] = useState(0);
  const [isRebakingDenoise, setIsRebakingDenoise] = useState(false);

  const canvasRef = useRef<HTMLCanvasElement>(null);
  const waveformBoxRef = useRef<HTMLDivElement>(null);
  const fallbackAudioRef = useRef<HTMLAudioElement | null>(null);
  const auditionRef = useRef<ActiveAudition>(null);
  const modalPlayRelSecRef = useRef(0);
  const isAuditioningRef = useRef(false);
  const rafRef = useRef<number | null>(null);
  const startAuditionAtRef = useRef<(relSec: number) => void>(() => {});
  const stopAuditionRef = useRef<() => void>(() => {});

  isAuditioningRef.current = isAuditioning;

  let targetClip: Clip | null = null;
  if (isAdvancedAudioModalOpen && advancedAudioClipId) {
    for (const t of tracks) {
      const found = t.clips.find((c) => c.id === advancedAudioClipId);
      if (found) {
        targetClip = found;
        break;
      }
    }
  }

  const inPointSec = targetClip?.inPointSeconds || 0;
  const clipDurationSec = Math.max(
    0.1,
    targetClip?.durationSeconds || targetClip?.metadata?.durationSeconds || 10
  );

  const matchingAsset = useMemo(() => {
    if (!targetClip) return null;
    return (
      assets.find(
        (a) => a.id === targetClip!.mediaId || a.filePath === targetClip!.filePath
      ) || null
    );
  }, [assets, targetClip]);

  const activeWaveformPath =
    targetClip?.audioProcessing?.noiseProfile?.noiseReductionEnabled &&
    targetClip.audioProcessing?.noiseProfile?.denoisedAudioPath
      ? targetClip.audioProcessing.noiseProfile.denoisedAudioPath
      : targetClip?.filePath || '';

  const peaks = activeWaveformPath ? waveformData[activeWaveformPath] || [] : [];
  const rawSourcePeaks = targetClip?.filePath
    ? waveformData[targetClip.filePath] || []
    : [];

  const volumeDb = targetClip?.volumeDb ?? targetClip?.audioProcessing?.gainDb ?? 0;
  const pan = targetClip?.audioProcessing?.pan ?? targetClip?.pan ?? 0;
  const bassGain = targetClip?.audioProcessing?.bassGain ?? targetClip?.bassGain ?? 0;
  const midGain = targetClip?.audioProcessing?.midGain ?? targetClip?.midGain ?? 0;
  const trebleGain = targetClip?.audioProcessing?.trebleGain ?? targetClip?.trebleGain ?? 0;
  const highPassEnabled = Boolean(targetClip?.audioProcessing?.highPassEnabled);
  const highPassHz = targetClip?.audioProcessing?.highPassHz ?? 80;
  const dynamicsEnabled = Boolean(targetClip?.audioProcessing?.dynamicsEnabled);
  const compressorRatio = targetClip?.audioProcessing?.compressorRatio ?? 3.0;
  const ceilingDb = targetClip?.audioProcessing?.ceilingDb ?? -1.0;

  const setPlayheadRel = useCallback(
    (nextSec: number) => {
      const clamped = Math.max(0, Math.min(clipDurationSec, nextSec));
      modalPlayRelSecRef.current = clamped;
      setModalPlayRelSec(clamped);
    },
    [clipDurationSec]
  );

  const stopAudition = useCallback(() => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }

    const active = auditionRef.current;
    if (active) {
      if (active.kind === 'webaudio') {
        const ctx = getSharedAudioContext();
        const elapsed = Math.max(0, ctx.currentTime - active.startedAtCtxTime);
        const stoppedAt = Math.min(clipDurationSec, active.startedAtRelSec + elapsed);
        modalPlayRelSecRef.current = stoppedAt;
        setModalPlayRelSec(stoppedAt);
        try {
          active.source.onended = null;
          active.source.stop();
          active.source.disconnect();
        } catch {}
      } else if (active.kind === 'element') {
        const stoppedAt = Math.max(
          0,
          Math.min(clipDurationSec, (active.element.currentTime || inPointSec) - inPointSec)
        );
        modalPlayRelSecRef.current = stoppedAt;
        setModalPlayRelSec(stoppedAt);
        try {
          active.element.pause();
        } catch {}
      }
      auditionRef.current = null;
    }
    setIsAuditioning(false);
  }, [clipDurationSec, inPointSec]);

  stopAuditionRef.current = stopAudition;

  const startAuditionAt = useCallback(
    async (relSec: number) => {
      if (!targetClip?.filePath) return;

      // Keep background timeline paused while auditioning inside modal
      const storeState = useTimelineStore.getState();
      if (storeState.isPlaying) {
        storeState.setIsPlaying(false);
      }

      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
      if (auditionRef.current) {
        if (auditionRef.current.kind === 'webaudio') {
          try {
            auditionRef.current.source.onended = null;
            auditionRef.current.source.stop();
            auditionRef.current.source.disconnect();
          } catch {}
        } else {
          try {
            auditionRef.current.element.pause();
          } catch {}
        }
        auditionRef.current = null;
      }

      const startRel = Math.max(0, Math.min(clipDurationSec - 0.02, relSec));
      setPlayheadRel(startRel);
      unlockAudioContext();

      const sourcePath = activeWaveformPath || targetClip.filePath;
      let buf = getCachedAudioBuffer(sourcePath) || getCachedAudioBuffer(targetClip.filePath);
      if (!buf) {
        buf = (await loadAudioBuffer(sourcePath)) || (await loadAudioBuffer(targetClip.filePath));
      }

      // Guard if modal closed while awaiting buffer load
      if (!useTimelineStore.getState().isAdvancedAudioModalOpen) return;

      if (buf) {
        const ctx = getSharedAudioContext();
        const source = ctx.createBufferSource();
        source.buffer = buf;

        const hpf = ctx.createBiquadFilter();
        hpf.type = 'highpass';
        hpf.frequency.value = highPassEnabled ? highPassHz : 20;
        hpf.Q.value = 0.7;

        const bass = ctx.createBiquadFilter();
        bass.type = 'lowshelf';
        bass.frequency.value = 100;
        bass.gain.value = bassGain;

        const mid = ctx.createBiquadFilter();
        mid.type = 'peaking';
        mid.frequency.value = 1000;
        mid.Q.value = 1.0;
        mid.gain.value = midGain;

        const treble = ctx.createBiquadFilter();
        treble.type = 'highshelf';
        treble.frequency.value = 8000;
        treble.gain.value = trebleGain;

        const panNode = ctx.createStereoPanner();
        panNode.pan.value = Math.max(-1, Math.min(1, pan));

        const gain = ctx.createGain();
        gain.gain.value = dbToLinearGain(volumeDb);

        const comp = ctx.createDynamicsCompressor();
        comp.threshold.value = dynamicsEnabled ? -16 : 0;
        comp.ratio.value = dynamicsEnabled ? compressorRatio : 1;
        comp.knee.value = 6;
        comp.attack.value = 0.005;
        comp.release.value = 0.08;

        const lim = ctx.createDynamicsCompressor();
        lim.threshold.value = dynamicsEnabled ? ceilingDb : 0;
        lim.ratio.value = dynamicsEnabled ? 20 : 1;
        lim.knee.value = 0;
        lim.attack.value = 0.001;
        lim.release.value = 0.04;

        source
          .connect(hpf)
          .connect(bass)
          .connect(mid)
          .connect(treble)
          .connect(panNode)
          .connect(gain)
          .connect(comp)
          .connect(lim)
          .connect(ctx.destination);

        const startOffset = Math.max(0, Math.min(buf.duration - 0.05, inPointSec + startRel));
        const maxPlayDur = Math.max(0.05, Math.min(buf.duration - startOffset, clipDurationSec - startRel));
        const startedAtCtxTime = ctx.currentTime;

        const rig: AuditionRig = {
          kind: 'webaudio',
          source,
          hpf,
          bass,
          mid,
          treble,
          pan: panNode,
          gain,
          comp,
          lim,
          startedAtCtxTime,
          startedAtRelSec: startRel,
        };

        source.onended = () => {
          if (auditionRef.current === rig) {
            auditionRef.current = null;
            if (rafRef.current !== null) {
              cancelAnimationFrame(rafRef.current);
              rafRef.current = null;
            }
            setIsAuditioning(false);
          }
        };

        source.start(0, startOffset, maxPlayDur);
        auditionRef.current = rig;
        setIsAuditioning(true);

        const tick = () => {
          if (auditionRef.current !== rig) return;
          const elapsed = Math.max(0, ctx.currentTime - rig.startedAtCtxTime);
          const curRel = rig.startedAtRelSec + elapsed;
          if (curRel >= clipDurationSec) {
            setPlayheadRel(clipDurationSec);
            stopAuditionRef.current();
            return;
          }
          setPlayheadRel(curRel);
          rafRef.current = requestAnimationFrame(tick);
        };
        rafRef.current = requestAnimationFrame(tick);
        return;
      }

      // Fallback HTML5 Audio / Video container audio element (e.g. .mp4 / .mov)
      const audioEl = fallbackAudioRef.current;
      const srcUrl = resolveLocalAssetSrc(sourcePath) || resolveLocalAssetSrc(targetClip.filePath);
      if (!audioEl || !srcUrl) return;

      if (audioEl.src !== srcUrl) {
        audioEl.src = srcUrl;
      }
      audioEl.volume = Math.max(0, Math.min(1, dbToLinearGain(volumeDb)));
      audioEl.currentTime = inPointSec + startRel;
      audioEl.play().catch(() => {});

      const elRig: MediaElementAuditionRig = { kind: 'element', element: audioEl };
      auditionRef.current = elRig;
      setIsAuditioning(true);

      const tickElement = () => {
        if (auditionRef.current !== elRig || audioEl.paused) return;
        const curRel = Math.max(0, (audioEl.currentTime || inPointSec) - inPointSec);
        if (curRel >= clipDurationSec) {
          stopAuditionRef.current();
          setPlayheadRel(clipDurationSec);
          return;
        }
        setPlayheadRel(curRel);
        rafRef.current = requestAnimationFrame(tickElement);
      };
      rafRef.current = requestAnimationFrame(tickElement);
    },
    [
      targetClip?.filePath,
      activeWaveformPath,
      clipDurationSec,
      inPointSec,
      highPassEnabled,
      highPassHz,
      bassGain,
      midGain,
      trebleGain,
      pan,
      volumeDb,
      dynamicsEnabled,
      compressorRatio,
      ceilingDb,
      setPlayheadRel,
    ]
  );

  startAuditionAtRef.current = startAuditionAt;

  // Pause background timeline playback immediately when modal opens & reset playbar on clip switch
  useEffect(() => {
    if (isAdvancedAudioModalOpen) {
      const store = useTimelineStore.getState();
      if (store.isPlaying) {
        store.setIsPlaying(false);
      }
      setPlayheadRel(0);
    } else {
      stopAudition();
    }
  }, [isAdvancedAudioModalOpen, advancedAudioClipId, setPlayheadRel, stopAudition]);

  // Subscribe to WAV header / AudioBuffer float detection updates
  useEffect(() => {
    if (!isAdvancedAudioModalOpen) return;
    return subscribeRuntimeFloatDetection(() => setRuntimeRev((r) => r + 1));
  }, [isAdvancedAudioModalOpen]);

  // Ensure real unclamped waveform peaks & audio buffer are loaded when modal opens
  useEffect(() => {
    if (!isAdvancedAudioModalOpen || !targetClip?.filePath) return;
    if (!waveformData[targetClip.filePath] || waveformData[targetClip.filePath].length === 0) {
      fetchWaveformData(targetClip.filePath);
    }
    loadAudioBuffer(targetClip.filePath).then(() => setRuntimeRev((r) => r + 1));
  }, [isAdvancedAudioModalOpen, targetClip?.filePath, waveformData, fetchWaveformData]);

  // Modal keyboard controls: Space plays/pauses from modal playbar time; Escape closes modal
  useEffect(() => {
    if (!isAdvancedAudioModalOpen) return;

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setIsAdvancedAudioModalOpen(false);
        return;
      }

      if (e.code === 'Space' || e.key === ' ') {
        const active = (document.activeElement || e.target) as HTMLElement | null;
        const isTextEntry = Boolean(
          active &&
            ((active.tagName === 'INPUT' &&
              !['range', 'checkbox', 'radio', 'button'].includes(
                (active as HTMLInputElement).type?.toLowerCase()
              )) ||
              ['TEXTAREA', 'SELECT'].includes(active.tagName) ||
              active.isContentEditable)
        );
        if (isTextEntry) return;

        e.preventDefault();
        e.stopPropagation();
        if (active && (active.tagName === 'BUTTON' || active.tagName === 'INPUT')) {
          active.blur();
        }

        if (isAuditioningRef.current) {
          stopAuditionRef.current();
        } else {
          const cur =
            modalPlayRelSecRef.current >= clipDurationSec - 0.05
              ? 0
              : modalPlayRelSecRef.current;
          startAuditionAtRef.current(cur);
        }
      }
    };

    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [isAdvancedAudioModalOpen, clipDurationSec, setIsAdvancedAudioModalOpen]);

  const floatInfo = useMemo(
    () => getClipFloatAudioInfo(targetClip, matchingAsset, rawSourcePeaks),
    [targetClip, matchingAsset, rawSourcePeaks]
  );

  const denoiseEnabled = Boolean(
    targetClip?.audioProcessing?.noiseProfile?.noiseReductionEnabled
  );
  const denoiseUseFloat32 =
    targetClip?.audioProcessing?.denoiseUseFloat32 ?? floatInfo.isFloat;

  const analysisPeaks = rawSourcePeaks.length > 0 ? rawSourcePeaks : peaks;
  const headroom = useMemo(
    () =>
      analyzeWaveformHeadroom(
        analysisPeaks,
        volumeDb,
        dynamicsEnabled,
        ceilingDb
      ),
    [analysisPeaks, volumeDb, dynamicsEnabled, ceilingDb]
  );

  // Sync live audition DSP parameters whenever controls change while auditioning
  useEffect(() => {
    const active = auditionRef.current;
    if (!active || !isAuditioning) return;
    if (active.kind === 'webaudio') {
      const ctx = getSharedAudioContext();
      const now = ctx.currentTime;
      active.hpf.frequency.setTargetAtTime(highPassEnabled ? highPassHz : 20, now, 0.015);
      active.bass.gain.setTargetAtTime(bassGain, now, 0.01);
      active.mid.gain.setTargetAtTime(midGain, now, 0.01);
      active.treble.gain.setTargetAtTime(trebleGain, now, 0.01);
      active.pan.pan.setTargetAtTime(Math.max(-1, Math.min(1, pan)), now, 0.01);
      active.gain.gain.setTargetAtTime(dbToLinearGain(volumeDb), now, 0.015);
      active.comp.threshold.setTargetAtTime(dynamicsEnabled ? -16 : 0, now, 0.015);
      active.comp.ratio.setTargetAtTime(dynamicsEnabled ? compressorRatio : 1, now, 0.015);
      active.lim.threshold.setTargetAtTime(dynamicsEnabled ? ceilingDb : 0, now, 0.01);
      active.lim.ratio.setTargetAtTime(dynamicsEnabled ? 20 : 1, now, 0.01);
    } else if (active.kind === 'element') {
      active.element.volume = Math.max(0, Math.min(1, dbToLinearGain(volumeDb)));
    }
  }, [
    isAuditioning,
    volumeDb,
    pan,
    bassGain,
    midGain,
    trebleGain,
    highPassEnabled,
    highPassHz,
    dynamicsEnabled,
    compressorRatio,
    ceilingDb,
  ]);

  // Draw waveform using the exact Continuous Bipolar Polyline Oscillogram style from ClipAudioWaveform
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !targetClip) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const dpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
    const cssW = canvas.clientWidth || 720;
    const cssH = canvas.clientHeight || 160;
    const bufW = Math.round(cssW * dpr);
    const bufH = Math.round(cssH * dpr);
    if (canvas.width !== bufW || canvas.height !== bufH) {
      canvas.width = bufW;
      canvas.height = bufH;
    }

    ctx.save();
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, cssW, cssH);

    // Match main timeline audio clip canvas backdrop (#090C12)
    ctx.fillStyle = '#090C12';
    ctx.fillRect(0, 0, cssW, cssH);

    const midY = cssH / 2;
    const usableH = Math.max(4, midY - 6);
    const gainLinear = dbToLinearGain(volumeDb);
    const limitLinear = dynamicsEnabled ? dbToLinearGain(ceilingDb) : 1.0;

    const showHeadroomBand = Boolean(
      floatInfo.isFloat || headroom.hasOverZeroRaw || dynamicsEnabled || volumeDb > 0.05
    );
    const zeroDbfsHeight = showHeadroomBand ? usableH * 0.8 : usableH;
    const maxDisplayLinear = showHeadroomBand ? 1.25 : 1.0;

    // 1. Center Zero-Crossing Baseline matching timeline (`#3A3D4D`)
    ctx.strokeStyle = '#3A3D4D';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, midY);
    ctx.lineTo(cssW, midY);
    ctx.stroke();

    if (showHeadroomBand) {
      // Dashed 0 dBFS boundary guidelines
      ctx.strokeStyle = 'rgba(245, 158, 11, 0.4)';
      ctx.lineWidth = 0.85;
      ctx.setLineDash([4, 3]);
      ctx.beginPath();
      ctx.moveTo(0, midY - zeroDbfsHeight);
      ctx.lineTo(cssW, midY - zeroDbfsHeight);
      ctx.moveTo(0, midY + zeroDbfsHeight);
      ctx.lineTo(cssW, midY + zeroDbfsHeight);
      ctx.stroke();

      // Active Export Limiter Ceiling line
      if (dynamicsEnabled) {
        const ceilYOffset = Math.min(usableH, limitLinear * zeroDbfsHeight);
        ctx.strokeStyle = 'rgba(16, 185, 129, 0.7)';
        ctx.beginPath();
        ctx.moveTo(0, midY - ceilYOffset);
        ctx.lineTo(cssW, midY - ceilYOffset);
        ctx.moveTo(0, midY + ceilYOffset);
        ctx.lineTo(cssW, midY + ceilYOffset);
        ctx.stroke();
      }
      ctx.setLineDash([]);
    }

    const totalSec = targetClip.metadata?.durationSeconds || targetClip.durationSeconds || 10;
    const inSec = targetClip.inPointSeconds || 0;
    const durSec = targetClip.durationSeconds || totalSec;
    const displayPeaks = analysisPeaks.length > 0 ? analysisPeaks : [];

    const getMicroNoise = (xCoord: number, seed: number) => {
      const s = Math.sin(xCoord * 12.9898 + (seed % 100) * 78.233) * 43758.5453;
      return s - Math.floor(s);
    };

    if (displayPeaks.length > 0) {
      const startIdx = Math.max(0, Math.floor((inSec / Math.max(0.1, totalSec)) * displayPeaks.length));
      const count = Math.max(8, Math.floor((durSec / Math.max(0.1, totalSec)) * displayPeaks.length));
      const slice = displayPeaks.slice(startIdx, Math.min(displayPeaks.length, startIdx + count));

      const clippedColumns: Array<{ x: number; outOff: number }> = [];
      const recoveredColumns: Array<{ x: number; rawOff: number }> = [];

      const renderContinuousLine = (
        lineColor: string,
        isCleanLayer: boolean,
        collectOverlays: boolean
      ) => {
        ctx.strokeStyle = lineColor;
        ctx.lineWidth = 1.0;
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        ctx.beginPath();

        let isFirst = true;
        const stepX = 2;

        for (let x = 0; x < cssW; x += stepX) {
          const idx0 = Math.floor((x / cssW) * slice.length);
          const idx1 = Math.max(idx0 + 1, Math.floor(((x + 1) / cssW) * slice.length));

          let peakVal = 0;
          for (let k = idx0; k < idx1 && k < slice.length; k++) {
            if (slice[k] > peakVal) peakVal = slice[k];
          }

          let envelope = peakVal;
          if (isCleanLayer && denoiseEnabled) {
            const nrDb = targetClip?.audioProcessing?.noiseProfile?.reductionIntensityDb ?? 12.0;
            const sens = targetClip?.audioProcessing?.noiseProfile?.sensitivity ?? 6.0;
            const reductionFactor = Math.pow(10, -nrDb / 20);
            const noiseGateThreshold = Math.min(0.45, 0.12 + (sens / 12.0) * 0.28);
            if (envelope < noiseGateThreshold) {
              const ratio = Math.max(0, envelope / noiseGateThreshold);
              envelope = envelope * (reductionFactor + (1 - reductionFactor) * Math.pow(ratio, 2.0));
            }
          }

          const noise = getMicroNoise(x, 57);
          const spikeFactor = 0.85 + 0.15 * noise;
          const hpVisualFactor = highPassEnabled ? 0.96 : 1.0;

          const scaledLinear = envelope * gainLinear * hpVisualFactor;
          const effectiveLinear = dynamicsEnabled
            ? Math.min(scaledLinear, limitLinear)
            : scaledLinear;

          if (collectOverlays) {
            if (effectiveLinear > 1.001) {
              clippedColumns.push({
                x,
                outOff: Math.min(maxDisplayLinear, effectiveLinear * spikeFactor) * zeroDbfsHeight,
              });
            } else if (envelope > 1.001) {
              recoveredColumns.push({
                x,
                rawOff: Math.min(maxDisplayLinear, envelope) * zeroDbfsHeight,
              });
            }
          }

          if (effectiveLinear <= 0.015) {
            if (isFirst) {
              ctx.moveTo(x, midY);
              isFirst = false;
            } else {
              ctx.lineTo(x, midY);
            }
            continue;
          }

          const amp = Math.min(maxDisplayLinear, effectiveLinear * spikeFactor);
          const yMin = midY - amp * zeroDbfsHeight;
          const yMax = midY + amp * zeroDbfsHeight;

          if (isFirst) {
            ctx.moveTo(x, yMin);
            ctx.lineTo(x, yMax);
            isFirst = false;
          } else {
            ctx.lineTo(x, yMin);
            ctx.lineTo(x, yMax);
          }
        }
        ctx.stroke();
      };

      if (denoiseEnabled) {
        renderContinuousLine('rgba(123, 136, 235, 0.25)', false, false);
        renderContinuousLine('#10B981', true, true);
      } else {
        renderContinuousLine('#7B88EB', false, true);
      }

      // Recoverable >0 dBFS 32-bit float headroom ticks
      if (recoveredColumns.length > 0) {
        ctx.strokeStyle = 'rgba(56, 189, 248, 0.5)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        for (const col of recoveredColumns) {
          const extra = Math.max(1.5, col.rawOff - zeroDbfsHeight);
          ctx.moveTo(col.x, midY - zeroDbfsHeight - extra);
          ctx.lineTo(col.x, midY - zeroDbfsHeight);
          ctx.moveTo(col.x, midY + zeroDbfsHeight);
          ctx.lineTo(col.x, midY + zeroDbfsHeight + extra);
        }
        ctx.stroke();
      }

      // Post-gain clipping indicators (> 0 dBFS un-attenuated / un-limited)
      if (clippedColumns.length > 0) {
        ctx.strokeStyle = '#EF4444';
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        for (const col of clippedColumns) {
          const outOff = Math.max(zeroDbfsHeight + 1.5, col.outOff);
          ctx.moveTo(col.x, midY - outOff);
          ctx.lineTo(col.x, midY - zeroDbfsHeight);
          ctx.moveTo(col.x, midY + zeroDbfsHeight);
          ctx.lineTo(col.x, midY + outOff);
        }
        ctx.stroke();
      }
    } else {
      ctx.fillStyle = '#64748B';
      ctx.font = '11px monospace';
      ctx.fillText('Loading waveform peaks...', 16, midY - 6);
    }

    if (showHeadroomBand) {
      ctx.font = 'bold 9px monospace';
      ctx.fillStyle = 'rgba(245, 158, 11, 0.85)';
      ctx.fillText('0 dBFS', 8, Math.max(11, midY - zeroDbfsHeight - 3));
      if (dynamicsEnabled) {
        const ceilYOffset = Math.min(usableH, limitLinear * zeroDbfsHeight);
        ctx.fillStyle = '#10B981';
        ctx.fillText(`CEILING ${ceilingDb.toFixed(1)} dB`, cssW - 102, Math.max(11, midY - ceilYOffset + 10));
      }
    }

    ctx.restore();
  }, [
    targetClip,
    analysisPeaks,
    volumeDb,
    highPassEnabled,
    highPassHz,
    dynamicsEnabled,
    compressorRatio,
    ceilingDb,
    floatInfo.isFloat,
    headroom.hasOverZeroRaw,
    denoiseEnabled,
  ]);

  if (!isAdvancedAudioModalOpen || !targetClip) return null;

  const clientXToRelSec = (clientX: number): number => {
    const box = waveformBoxRef.current;
    if (!box) return 0;
    const rect = box.getBoundingClientRect();
    const frac = Math.max(0, Math.min(1, (clientX - rect.left) / Math.max(1, rect.width)));
    return frac * clipDurationSec;
  };

  const handleWaveformMouseDown = (e: React.MouseEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();

    const initialSec = clientXToRelSec(e.clientX);
    let moved = false;
    const startX = e.clientX;
    setIsDraggingPlaybar(true);
    setPlayheadRel(initialSec);

    const onMouseMove = (moveEvt: MouseEvent) => {
      if (Math.abs(moveEvt.clientX - startX) > 2) {
        moved = true;
      }
      const nextSec = clientXToRelSec(moveEvt.clientX);
      setPlayheadRel(nextSec);
    };

    const onMouseUp = (upEvt: MouseEvent) => {
      window.removeEventListener('mousemove', onMouseMove);
      window.removeEventListener('mouseup', onMouseUp);
      setIsDraggingPlaybar(false);

      const finalSec = clientXToRelSec(upEvt.clientX);
      setPlayheadRel(finalSec);
      // Clicking a point on waveform starts playing from that exact time; dragging resumes/plays from drop time
      if (!moved || isAuditioningRef.current) {
        startAuditionAtRef.current(finalSec);
      } else {
        startAuditionAtRef.current(finalSec);
      }
    };

    window.addEventListener('mousemove', onMouseMove);
    window.addEventListener('mouseup', onMouseUp);
  };

  const handleGainChange = (nextDb: number) => {
    const clamped = Math.max(-60, Math.min(12, Number(nextDb.toFixed(1))));
    updateClipAdjustments(targetClip!.id, { volumeDb: clamped });
  };

  const patchProcessing = (patch: Partial<NonNullable<Clip['audioProcessing']>>) => {
    updateClipAudioProcessing(targetClip!.id, patch);
  };

  const handleApplyEqPreset = (bass: number, mid: number, treble: number) => {
    patchProcessing({ bassGain: bass, midGain: mid, trebleGain: treble });
  };

  const handleToggleAudition = () => {
    if (isAuditioning) {
      stopAudition();
    } else {
      const cur =
        modalPlayRelSecRef.current >= clipDurationSec - 0.05 ? 0 : modalPlayRelSecRef.current;
      startAuditionAt(cur);
    }
  };

  const handleResetAdvanced = () => {
    updateClipAdjustments(targetClip!.id, { volumeDb: 0 });
    patchProcessing({
      gainDb: 0,
      pan: 0,
      bassGain: 0,
      midGain: 0,
      trebleGain: 0,
      highPassEnabled: false,
      highPassHz: 80,
      dynamicsEnabled: false,
      compressorRatio: 3.0,
      ceilingDb: -1.0,
      denoiseUseFloat32: floatInfo.isFloat,
    });
  };

  const handleRebakeDenoiseWithMode = async (nextFloat32: boolean) => {
    patchProcessing({ denoiseUseFloat32: nextFloat32 });
    if (!denoiseEnabled) return;
    setIsRebakingDenoise(true);
    try {
      await applyClipSpectralDenoise(targetClip!.id);
    } finally {
      setIsRebakingDenoise(false);
    }
  };

  const isDenoiseFloatRisk =
    denoiseEnabled && !denoiseUseFloat32 && headroom.hasOverZeroRaw;
  const playbarPct = Math.max(0, Math.min(100, (modalPlayRelSec / clipDurationSec) * 100));

  return (
    <div
      onClick={() => setIsAdvancedAudioModalOpen(false)}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 backdrop-blur-sm p-4 select-none"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-3xl max-h-[92vh] bg-[#12151C] border border-[#252A38] rounded-xl shadow-2xl overflow-hidden flex flex-col"
      >
        <audio ref={fallbackAudioRef} className="hidden" preload="auto" />

        {/* Header */}
        <div className="px-5 py-3.5 bg-[#0D0F14] border-b border-[#222630] flex items-center justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <div className="p-2 rounded-lg bg-[#38BDF8]/15 border border-[#38BDF8]/30 text-[#38BDF8]">
              <SlidersHorizontal size={18} />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2 flex-wrap">
                <h2 className="text-sm font-bold text-[#F0F3F8]">Advanced Audio Mastering</h2>
                {floatInfo.isFloat ? (
                  <span className="px-2 py-0.5 rounded text-[10px] font-mono font-bold bg-[#38BDF8]/15 text-[#38BDF8] border border-[#38BDF8]/40">
                    {floatInfo.bitDepth || 32}-BIT FLOAT
                  </span>
                ) : (
                  <span className="px-2 py-0.5 rounded text-[10px] font-mono font-semibold bg-[#1E222D] text-[#8A92A6] border border-[#2B3140]">
                    {floatInfo.codec || 'PCM / AAC'}
                  </span>
                )}
              </div>
              <p className="text-[11px] text-[#64748B] truncate max-w-[460px]">
                {targetClip.name}
                {floatInfo.sampleRate ? ` · ${(floatInfo.sampleRate / 1000).toFixed(1)} kHz` : ''}
                {floatInfo.codec ? ` · ${floatInfo.codec}` : ''}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <span className="px-2 py-1 rounded bg-[#161922] border border-[#232836] text-[11px] font-mono text-[#CBD5E1]">
              {formatMmSsMs(modalPlayRelSec)} / {formatMmSsMs(clipDurationSec)}
            </span>

            <button
              onClick={handleToggleAudition}
              className={`px-2.5 py-1.5 rounded-lg text-xs font-semibold flex items-center gap-1.5 border transition-colors cursor-pointer ${
                isAuditioning
                  ? 'bg-red-500/20 border-red-500/40 text-red-300'
                  : 'bg-[#10B981]/15 hover:bg-[#10B981]/25 border-[#10B981]/40 text-[#10B981]'
              }`}
              title="Play/Pause modal audition (Spacebar)"
            >
              {isAuditioning ? <Pause size={12} /> : <Play size={12} />}
              <span>{isAuditioning ? 'Pause' : 'Play'}</span>
            </button>

            <button
              onClick={handleResetAdvanced}
              className="p-1.5 rounded-lg text-[#64748B] hover:text-[#F0F3F8] hover:bg-[#1E222D] transition-colors cursor-pointer"
              title="Reset Gain, EQ, Pan, High-Pass & Dynamics"
            >
              <RotateCcw size={15} />
            </button>

            <button
              onClick={() => setIsAdvancedAudioModalOpen(false)}
              className="p-1.5 rounded-lg text-[#64748B] hover:text-[#F0F3F8] hover:bg-[#1E222D] transition-colors cursor-pointer"
            >
              <X size={16} />
            </button>
          </div>
        </div>

        {/* Scrollable Content */}
        <div className="p-5 space-y-4 overflow-y-auto">
          {/* Interactive Waveform + Playbar Scrub + Headroom Telemetry */}
          <div className="rounded-xl bg-[#090C12] border border-[#222630] p-3 space-y-2.5">
            <div className="flex items-center justify-between flex-wrap gap-2">
              <div className="flex items-center gap-2 text-[11px] font-mono">
                <Waves size={13} className="text-[#7B88EB]" />
                <span className="text-[#8A92A6]">Raw Peak:</span>
                <span
                  className={`font-bold ${
                    headroom.hasOverZeroRaw ? 'text-[#38BDF8]' : 'text-[#F0F3F8]'
                  }`}
                >
                  {headroom.hasRealPeaks ? `${headroom.rawMaxDb >= 0 ? '+' : ''}${headroom.rawMaxDb.toFixed(1)} dBFS` : '—'}
                </span>
                <span className="text-[#475569]">|</span>
                <span className="text-[#8A92A6]">Output Peak:</span>
                <span
                  className={`font-bold ${
                    headroom.isSafeForAac ? 'text-[#10B981]' : 'text-red-400'
                  }`}
                >
                  {headroom.hasRealPeaks
                    ? `${headroom.effectiveOutputMaxDb >= 0 ? '+' : ''}${headroom.effectiveOutputMaxDb.toFixed(1)} dBFS`
                    : '—'}
                </span>
              </div>

              {/* Active DSP markers reflected on waveform */}
              <div className="flex items-center gap-1.5 text-[10px] font-mono flex-wrap">
                <span className="px-1.5 py-0.5 rounded bg-[#181C26] text-[#F0F3F8] border border-[#262C3B]">
                  GAIN {volumeDb > 0 ? `+${volumeDb.toFixed(1)}` : volumeDb.toFixed(1)} dB
                </span>
                {(bassGain !== 0 || midGain !== 0 || trebleGain !== 0) && (
                  <span className="px-1.5 py-0.5 rounded bg-[#7B88EB]/15 text-[#A5B4FC] border border-[#7B88EB]/30">
                    EQ {bassGain >= 0 ? `+${bassGain}` : bassGain}/{midGain >= 0 ? `+${midGain}` : midGain}/
                    {trebleGain >= 0 ? `+${trebleGain}` : trebleGain}
                  </span>
                )}
                {highPassEnabled && (
                  <span className="px-1.5 py-0.5 rounded bg-[#38BDF8]/15 text-[#38BDF8] border border-[#38BDF8]/30">
                    HPF {Math.round(highPassHz)} Hz
                  </span>
                )}
                {dynamicsEnabled && (
                  <span className="px-1.5 py-0.5 rounded bg-[#10B981]/15 text-[#10B981] border border-[#10B981]/30">
                    CEIL {ceilingDb.toFixed(1)} dB
                  </span>
                )}
              </div>
            </div>

            {/* Interactive Waveform Scrub Surface */}
            <div
              ref={waveformBoxRef}
              onMouseDown={handleWaveformMouseDown}
              title="Click anywhere to play from that time, or drag playbar to scrub (Space = Play/Pause)"
              className={`relative w-full h-40 rounded-lg border border-[#1B202C] overflow-hidden ${
                isDraggingPlaybar ? 'cursor-ew-resize' : 'cursor-pointer'
              }`}
            >
              <canvas ref={canvasRef} className="w-full h-full block pointer-events-none" />

              {/* Played Tint Overlay */}
              <div
                style={{ width: `${playbarPct}%` }}
                className="absolute top-0 bottom-0 left-0 bg-[#38BDF8]/[0.04] pointer-events-none"
              />

              {/* Draggable Playbar & Scrubber Head */}
              <div
                style={{ left: `${playbarPct}%` }}
                className="absolute top-0 bottom-0 -translate-x-1/2 z-20 pointer-events-none flex flex-col items-center"
              >
                <div className="w-3 h-2.5 bg-[#38BDF8] rounded-b-sm shadow-[0_0_8px_rgba(56,189,248,0.85)] border border-white/60" />
                <div className="w-[1.5px] flex-1 bg-[#38BDF8] shadow-[0_0_6px_rgba(56,189,248,0.7)]" />
              </div>
            </div>

            {/* Legend & Scrub Hint */}
            <div className="flex items-center justify-between flex-wrap gap-2 text-[10px] text-[#8A92A6]">
              <div className="flex items-center gap-3 flex-wrap">
                <span className="flex items-center gap-1">
                  <span className="w-2.5 h-2.5 rounded-xs bg-[#38BDF8]/60 border border-[#38BDF8]/80 inline-block" />
                  Recoverable &gt;0 dBFS Float
                </span>
                <span className="flex items-center gap-1">
                  <span className="w-2.5 h-2.5 rounded-xs bg-[#EF4444] inline-block" />
                  Post-Export Clipping
                </span>
                <span className="flex items-center gap-1">
                  <span className="w-3 h-0.5 border-t border-dashed border-[#10B981] inline-block" />
                  Ceiling
                </span>
              </div>
              <span className="text-[#64748B]">Click or drag waveform to play from time · Space = Play/Pause</span>
            </div>
          </div>

          {/* Controls Grid */}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3.5">
            {/* 1. Gain & Headroom Recovery */}
            <div className="rounded-xl bg-[#0D0E12] border border-[#222630] p-3.5 space-y-3 md:col-span-2">
              <div className="flex items-center justify-between gap-2 flex-wrap">
                <div className="flex items-center gap-2">
                  <Volume2 size={14} className="text-[#10B981]" />
                  <span className="text-xs font-bold text-[#F0F3F8]">
                    1. Gain &amp; Headroom Recovery (dB)
                  </span>
                </div>

                <div className="flex items-center gap-2">
                  {headroom.recommendedGainDbToMinusOne !== null && (
                    <button
                      onClick={() => handleGainChange(headroom.recommendedGainDbToMinusOne!)}
                      className="px-2.5 py-1 rounded-md text-[11px] font-semibold bg-[#38BDF8]/15 hover:bg-[#38BDF8]/25 text-[#38BDF8] border border-[#38BDF8]/40 transition-colors cursor-pointer"
                      title={`Set gain to ${headroom.recommendedGainDbToMinusOne} dB so highest peak lands at -1.0 dBFS`}
                    >
                      Auto-Attenuate Peaks to -1 dBFS ({headroom.recommendedGainDbToMinusOne >= 0 ? '+' : ''}
                      {headroom.recommendedGainDbToMinusOne.toFixed(1)} dB)
                    </button>
                  )}
                </div>
              </div>

              <div className="flex items-center gap-3">
                <input
                  type="range"
                  min={-60}
                  max={12}
                  step={0.1}
                  value={volumeDb}
                  onChange={(e) => handleGainChange(Number(e.target.value))}
                  className="flex-1 h-1.5 bg-[#222630] rounded appearance-none cursor-pointer accent-[#10B981]"
                />
                <div className="flex items-center gap-1 shrink-0">
                  <input
                    type="number"
                    min={-60}
                    max={12}
                    step={0.5}
                    value={Number(volumeDb.toFixed(1))}
                    onChange={(e) => {
                      const val = parseFloat(e.target.value);
                      if (!Number.isNaN(val)) handleGainChange(val);
                    }}
                    className="w-16 bg-[#171A23] border border-[#262C3A] rounded px-2 py-1 text-xs font-mono text-[#F0F3F8] text-right outline-none focus:border-[#10B981]"
                  />
                  <span className="text-[11px] font-mono text-[#8A92A6]">dB</span>
                </div>
              </div>

              <div className="flex items-center justify-between text-[10px] text-[#64748B]">
                <span>Quick trim:</span>
                <div className="flex items-center gap-1.5">
                  {[-18, -12, -6, 0, 6].map((preset) => (
                    <button
                      key={preset}
                      onClick={() => handleGainChange(preset)}
                      className={`px-2 py-0.5 rounded font-mono border cursor-pointer transition-colors ${
                        Math.abs(volumeDb - preset) < 0.05
                          ? 'bg-[#10B981]/20 border-[#10B981]/40 text-[#10B981]'
                          : 'bg-[#171A23] border-[#252A38] text-[#8A92A6] hover:text-white'
                      }`}
                    >
                      {preset > 0 ? `+${preset}` : preset} dB
                    </button>
                  ))}
                </div>
              </div>
            </div>

            {/* 2. High-Pass / Low-Cut Filter */}
            <div className="rounded-xl bg-[#0D0E12] border border-[#222630] p-3.5 space-y-3">
              <div className="flex items-center justify-between">
                <span className="text-xs font-bold text-[#F0F3F8]">
                  2. High-Pass / Low-Cut Filter
                </span>
                <label className="relative inline-flex items-center cursor-pointer">
                  <input
                    type="checkbox"
                    checked={highPassEnabled}
                    onChange={(e) =>
                      patchProcessing({
                        highPassEnabled: e.target.checked,
                        highPassHz,
                      })
                    }
                    className="sr-only peer"
                  />
                  <div className="w-8 h-4 bg-[#222630] rounded-full peer peer-checked:after:translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:rounded-full after:h-3 after:w-3.5 after:transition-all peer-checked:bg-[#38BDF8]" />
                </label>
              </div>

              <div className="space-y-1.5">
                <div className="flex items-center justify-between text-[11px]">
                  <span className="text-[#8A92A6]">Cutoff Frequency</span>
                  <span className="font-mono font-bold text-[#38BDF8]">
                    {Math.round(highPassHz)} Hz
                  </span>
                </div>
                <input
                  type="range"
                  min={60}
                  max={200}
                  step={5}
                  disabled={!highPassEnabled}
                  value={highPassHz}
                  onChange={(e) =>
                    patchProcessing({
                      highPassEnabled: true,
                      highPassHz: Number(e.target.value),
                    })
                  }
                  className="w-full h-1.5 bg-[#222630] rounded appearance-none cursor-pointer accent-[#38BDF8] disabled:opacity-40"
                />
                <div className="flex items-center gap-1.5 pt-1">
                  {[60, 80, 120, 180].map((hz) => (
                    <button
                      key={hz}
                      onClick={() =>
                        patchProcessing({ highPassEnabled: true, highPassHz: hz })
                      }
                      className={`flex-1 py-0.5 rounded text-[10px] font-mono border cursor-pointer transition-colors ${
                        highPassEnabled && Math.round(highPassHz) === hz
                          ? 'bg-[#38BDF8]/15 border-[#38BDF8]/40 text-[#38BDF8]'
                          : 'bg-[#171A23] border-[#252A38] text-[#8A92A6] hover:text-white'
                      }`}
                    >
                      {hz} Hz
                    </button>
                  ))}
                </div>
              </div>
            </div>

            {/* 3. Dynamics & Output Ceiling */}
            <div className="rounded-xl bg-[#0D0E12] border border-[#222630] p-3.5 space-y-3">
              <div className="flex items-center justify-between">
                <span className="text-xs font-bold text-[#F0F3F8]">
                  3. Dynamics &amp; Output Ceiling
                </span>
                <label className="relative inline-flex items-center cursor-pointer">
                  <input
                    type="checkbox"
                    checked={dynamicsEnabled}
                    onChange={(e) =>
                      patchProcessing({
                        dynamicsEnabled: e.target.checked,
                        compressorRatio,
                        ceilingDb,
                      })
                    }
                    className="sr-only peer"
                  />
                  <div className="w-8 h-4 bg-[#222630] rounded-full peer peer-checked:after:translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:rounded-full after:h-3 after:w-3.5 after:transition-all peer-checked:bg-[#10B981]" />
                </label>
              </div>

              <div className="space-y-1.5">
                <div className="flex items-center justify-between text-[11px]">
                  <span className="text-[#8A92A6]">Compression Ratio</span>
                  <span className="font-mono font-bold text-[#F0F3F8]">
                    {compressorRatio.toFixed(1)}:1
                  </span>
                </div>
                <input
                  type="range"
                  min={1.5}
                  max={12}
                  step={0.5}
                  disabled={!dynamicsEnabled}
                  value={compressorRatio}
                  onChange={(e) =>
                    patchProcessing({
                      dynamicsEnabled: true,
                      compressorRatio: Number(e.target.value),
                    })
                  }
                  className="w-full h-1.5 bg-[#222630] rounded appearance-none cursor-pointer accent-[#10B981] disabled:opacity-40"
                />
              </div>

              <div className="space-y-1.5">
                <div className="flex items-center justify-between text-[11px]">
                  <span className="text-[#8A92A6]">Limiter Ceiling (Export Guard)</span>
                  <span className="font-mono font-bold text-[#10B981]">
                    {ceilingDb.toFixed(1)} dBFS
                  </span>
                </div>
                <input
                  type="range"
                  min={-3.0}
                  max={-0.5}
                  step={0.1}
                  disabled={!dynamicsEnabled}
                  value={ceilingDb}
                  onChange={(e) =>
                    patchProcessing({
                      dynamicsEnabled: true,
                      ceilingDb: Number(e.target.value),
                    })
                  }
                  className="w-full h-1.5 bg-[#222630] rounded appearance-none cursor-pointer accent-[#10B981] disabled:opacity-40"
                />
                <div className="flex items-center gap-1.5">
                  {[-3.0, -2.0, -1.0].map((ceil) => (
                    <button
                      key={ceil}
                      onClick={() =>
                        patchProcessing({ dynamicsEnabled: true, ceilingDb: ceil })
                      }
                      className={`flex-1 py-0.5 rounded text-[10px] font-mono border cursor-pointer transition-colors ${
                        dynamicsEnabled && Math.abs(ceilingDb - ceil) < 0.05
                          ? 'bg-[#10B981]/15 border-[#10B981]/40 text-[#10B981]'
                          : 'bg-[#171A23] border-[#252A38] text-[#8A92A6] hover:text-white'
                      }`}
                    >
                      {ceil.toFixed(1)} dB
                    </button>
                  ))}
                </div>
              </div>
            </div>

            {/* 4. 3-Band EQ (Bass / Mid / Treble) & Stereo Pan */}
            <div className="rounded-xl bg-[#0D0E12] border border-[#222630] p-3.5 space-y-3 md:col-span-2">
              <div className="flex items-center justify-between gap-2 flex-wrap">
                <span className="text-xs font-bold text-[#F0F3F8]">
                  4. 3-Band Tone EQ (Bass / Mid / Treble) &amp; Stereo Pan
                </span>
                <div className="flex items-center gap-1.5">
                  <button
                    onClick={() => handleApplyEqPreset(0, 0, 0)}
                    className={`px-2 py-0.5 rounded text-[10px] font-semibold border cursor-pointer ${
                      bassGain === 0 && midGain === 0 && trebleGain === 0
                        ? 'bg-[#38BDF8]/15 border-[#38BDF8]/40 text-[#38BDF8]'
                        : 'bg-[#171A23] border-[#252A38] text-[#8A92A6] hover:text-white'
                    }`}
                  >
                    Flat
                  </button>
                  <button
                    onClick={() => handleApplyEqPreset(-2.0, 2.5, 3.5)}
                    className="px-2 py-0.5 rounded text-[10px] font-semibold bg-[#171A23] border border-[#252A38] text-[#8A92A6] hover:text-[#38BDF8] cursor-pointer"
                  >
                    Vocal
                  </button>
                  <button
                    onClick={() => handleApplyEqPreset(4.5, 0, -1.0)}
                    className="px-2 py-0.5 rounded text-[10px] font-semibold bg-[#171A23] border border-[#252A38] text-[#8A92A6] hover:text-[#38BDF8] cursor-pointer"
                  >
                    Bass+
                  </button>
                  <button
                    onClick={() => handleApplyEqPreset(2.0, 3.0, -3.0)}
                    className="px-2 py-0.5 rounded text-[10px] font-semibold bg-[#171A23] border border-[#252A38] text-[#8A92A6] hover:text-[#38BDF8] cursor-pointer"
                  >
                    Warm Radio
                  </button>
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
                {/* Bass 100Hz */}
                <div className="space-y-1">
                  <div className="flex items-center justify-between text-[11px]">
                    <span className="text-[#8A92A6]">Bass (100 Hz)</span>
                    <span className="font-mono font-bold text-[#F0F3F8]">
                      {bassGain > 0 ? `+${bassGain.toFixed(1)}` : bassGain.toFixed(1)} dB
                    </span>
                  </div>
                  <input
                    type="range"
                    min={-15}
                    max={15}
                    step={0.5}
                    value={bassGain}
                    onChange={(e) => patchProcessing({ bassGain: Number(e.target.value) })}
                    className="w-full h-1.5 bg-[#222630] rounded appearance-none cursor-pointer accent-[#7B88EB]"
                  />
                </div>

                {/* Mid 1kHz */}
                <div className="space-y-1">
                  <div className="flex items-center justify-between text-[11px]">
                    <span className="text-[#8A92A6]">Mid (1.0 kHz)</span>
                    <span className="font-mono font-bold text-[#F0F3F8]">
                      {midGain > 0 ? `+${midGain.toFixed(1)}` : midGain.toFixed(1)} dB
                    </span>
                  </div>
                  <input
                    type="range"
                    min={-15}
                    max={15}
                    step={0.5}
                    value={midGain}
                    onChange={(e) => patchProcessing({ midGain: Number(e.target.value) })}
                    className="w-full h-1.5 bg-[#222630] rounded appearance-none cursor-pointer accent-[#7B88EB]"
                  />
                </div>

                {/* Treble 8kHz */}
                <div className="space-y-1">
                  <div className="flex items-center justify-between text-[11px]">
                    <span className="text-[#8A92A6]">Treble (8.0 kHz)</span>
                    <span className="font-mono font-bold text-[#F0F3F8]">
                      {trebleGain > 0 ? `+${trebleGain.toFixed(1)}` : trebleGain.toFixed(1)} dB
                    </span>
                  </div>
                  <input
                    type="range"
                    min={-15}
                    max={15}
                    step={0.5}
                    value={trebleGain}
                    onChange={(e) => patchProcessing({ trebleGain: Number(e.target.value) })}
                    className="w-full h-1.5 bg-[#222630] rounded appearance-none cursor-pointer accent-[#7B88EB]"
                  />
                </div>

                {/* Stereo Pan */}
                <div className="space-y-1">
                  <div className="flex items-center justify-between text-[11px]">
                    <span className="text-[#8A92A6]">Stereo Pan</span>
                    <button
                      onClick={() => patchProcessing({ pan: 0 })}
                      className="font-mono font-bold text-[#38BDF8] cursor-pointer"
                      title="Click to reset pan to Center"
                    >
                      {pan === 0
                        ? 'Center'
                        : pan < 0
                        ? `${Math.round(Math.abs(pan) * 100)}% L`
                        : `${Math.round(pan * 100)}% R`}
                    </button>
                  </div>
                  <input
                    type="range"
                    min={-1}
                    max={1}
                    step={0.05}
                    value={pan}
                    onChange={(e) => patchProcessing({ pan: Number(e.target.value) })}
                    className="w-full h-1.5 bg-[#222630] rounded appearance-none cursor-pointer accent-[#38BDF8]"
                  />
                </div>
              </div>
            </div>
          </div>

          {/* 5. 32-Bit Float Pipeline Guardrails */}
          <div className="rounded-xl bg-[#0D0E12] border border-[#222630] p-3.5 space-y-2.5">
            <div className="flex items-center justify-between">
              <span className="text-xs font-bold text-[#F0F3F8] flex items-center gap-1.5">
                <Sparkles size={13} className="text-[#38BDF8]" />
                <span>5. 32-Bit Float Pipeline Guardrails</span>
              </span>
              <button
                onClick={() => {
                  setIsAdvancedAudioModalOpen(false);
                  setIsNoiseModalOpen(true, targetClip!.id);
                }}
                className="text-[11px] font-semibold text-[#38BDF8] hover:underline cursor-pointer"
              >
                Open Spectral Denoise Studio
              </button>
            </div>

            {/* Spectral Denoise Intermediate WAV Mode */}
            <div
              className={`rounded-lg border p-2.5 flex items-start justify-between gap-3 ${
                isDenoiseFloatRisk
                  ? 'bg-amber-500/10 border-amber-500/40'
                  : 'bg-[#141720] border-[#242936]'
              }`}
            >
              <div className="space-y-1">
                <div className="flex items-center gap-1.5 text-[11px] font-semibold text-[#F0F3F8]">
                  {isDenoiseFloatRisk ? (
                    <AlertTriangle size={13} className="text-amber-400 shrink-0" />
                  ) : (
                    <CheckCircle2 size={13} className="text-[#38BDF8] shrink-0" />
                  )}
                  <span>
                    Spectral Denoise WAV Precision ({denoiseUseFloat32 ? 'pcm_f32le' : 'pcm_s16le'})
                  </span>
                </div>
                <p className="text-[10px] text-[#94A3B8] leading-relaxed">
                  {denoiseUseFloat32
                    ? 'Baked Spectral Denoise writes 32-bit IEEE float WAV (pcm_f32le), preserving >0 dBFS peaks during denoising. Still attenuate Gain below 0 dBFS before final export.'
                    : 'Fallback 16-bit integer WAV (pcm_s16le) clamps any un-attenuated >0 dBFS peaks during offline denoise. Enable 32-bit float denoise or lower Gain below 0 dBFS first.'}
                  {isRebakingDenoise ? ' Updating denoised cache...' : ''}
                </p>
              </div>

              <label className="relative inline-flex items-center cursor-pointer shrink-0 mt-0.5">
                <input
                  type="checkbox"
                  checked={denoiseUseFloat32}
                  disabled={isRebakingDenoise}
                  onChange={(e) => handleRebakeDenoiseWithMode(e.target.checked)}
                  className="sr-only peer"
                />
                <div className="w-8 h-4 bg-[#222630] rounded-full peer peer-checked:after:translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:rounded-full after:h-3 after:w-3.5 after:transition-all peer-checked:bg-[#38BDF8]" />
              </label>
            </div>

            {/* Final Export AAC Reminder */}
            <div
              className={`rounded-lg border p-2.5 flex items-center justify-between gap-3 ${
                headroom.isSafeForAac
                  ? 'bg-[#10B981]/10 border-[#10B981]/35'
                  : 'bg-red-500/10 border-red-500/40'
              }`}
            >
              <div className="flex items-start gap-2">
                {headroom.isSafeForAac ? (
                  <ShieldCheck size={15} className="text-[#10B981] shrink-0 mt-0.5" />
                ) : (
                  <AlertCircle size={15} className="text-red-400 shrink-0 mt-0.5" />
                )}
                <div className="space-y-0.5">
                  <div className="text-[11px] font-semibold text-[#F0F3F8]">
                    {headroom.isSafeForAac
                      ? 'AAC Export Headroom Safe (<= 0 dBFS)'
                      : 'AAC Export Clipping Warning (> 0 dBFS)'}
                  </div>
                  <p className="text-[10px] text-[#94A3B8]">
                    Timeline exports encode audio to AAC (`-c:a aac`). Any peaks remaining above `0 dBFS` after Gain &amp; Limiter will clip on export.
                  </p>
                </div>
              </div>

              {!headroom.isSafeForAac && headroom.recommendedGainDbToMinusOne !== null && (
                <button
                  onClick={() => handleGainChange(headroom.recommendedGainDbToMinusOne!)}
                  className="px-2.5 py-1 rounded text-[10px] font-bold bg-red-500/20 hover:bg-red-500/30 border border-red-500/40 text-red-200 shrink-0 cursor-pointer"
                >
                  Fix for Export
                </button>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
