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
  Check,
} from 'lucide-react';
import { AlertTriangle } from '@/components/Icons';
import { useShallow } from 'zustand/react/shallow';
import { useTimelineStore } from '../../store/timelineStore';
import { Clip } from '../../types/ipc';
import {
  analyzeWaveformHeadroom,
  applyCompressorTransfer,
  dbToLinearGain,
  getClipFloatAudioInfo,
  subscribeRuntimeFloatDetection,
} from '../../utils/audioFloatUtils';
import {
  evalAudioFadeGain,
  getCachedAudioBuffer,
  getClipFadeMultiplier,
  getSharedAudioContext,
  loadAudioBuffer,
  resolveClipFadeParams,
  unlockAudioContext,
} from '../../utils/audioMastering';
import { resolveLocalAssetSrc } from '../../utils/frameCacheService';

interface AudioMasteringDraft {
  volumeDb: number;
  pan: number;
  bassGain: number;
  midGain: number;
  trebleGain: number;
  highPassEnabled: boolean;
  highPassHz: number;
  dynamicsEnabled: boolean;
  compressorRatio: number;
  ceilingDb: number;
  denoiseUseFloat32: boolean;
}

interface AuditionRig {
  kind: 'webaudio';
  source: AudioBufferSourceNode;
  hpf: BiquadFilterNode;
  hpf2: BiquadFilterNode;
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
  const [isApplying, setIsApplying] = useState(false);
  const [draft, setDraft] = useState<AudioMasteringDraft | null>(null);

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

  const savedVolumeDb = targetClip?.volumeDb ?? targetClip?.audioProcessing?.gainDb ?? 0;
  const savedPan = targetClip?.audioProcessing?.pan ?? targetClip?.pan ?? 0;
  const savedBassGain = targetClip?.audioProcessing?.bassGain ?? targetClip?.bassGain ?? 0;
  const savedMidGain = targetClip?.audioProcessing?.midGain ?? targetClip?.midGain ?? 0;
  const savedTrebleGain = targetClip?.audioProcessing?.trebleGain ?? targetClip?.trebleGain ?? 0;
  const savedHighPassEnabled = Boolean(targetClip?.audioProcessing?.highPassEnabled);
  const savedHighPassHz = targetClip?.audioProcessing?.highPassHz ?? 80;
  const savedDynamicsEnabled = Boolean(targetClip?.audioProcessing?.dynamicsEnabled);
  const savedCompressorRatio = targetClip?.audioProcessing?.compressorRatio ?? 3.0;
  const savedCeilingDb = targetClip?.audioProcessing?.ceilingDb ?? -1.0;

  const volumeDb = draft?.volumeDb ?? savedVolumeDb;
  const pan = draft?.pan ?? savedPan;
  const bassGain = draft?.bassGain ?? savedBassGain;
  const midGain = draft?.midGain ?? savedMidGain;
  const trebleGain = draft?.trebleGain ?? savedTrebleGain;
  const highPassEnabled = draft?.highPassEnabled ?? savedHighPassEnabled;
  const highPassHz = draft?.highPassHz ?? savedHighPassHz;
  const dynamicsEnabled = draft?.dynamicsEnabled ?? savedDynamicsEnabled;
  const compressorRatio = draft?.compressorRatio ?? savedCompressorRatio;
  const ceilingDb = draft?.ceilingDb ?? savedCeilingDb;
  const { fadeInSeconds, fadeOutSeconds, fadeInCurve, fadeOutCurve } =
    resolveClipFadeParams(targetClip);
  const targetClipRef = useRef<Clip | null>(null);
  targetClipRef.current = targetClip;
  const volumeDbRef = useRef(volumeDb);
  volumeDbRef.current = volumeDb;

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
        if (ctx.state === 'suspended') {
          await ctx.resume().catch(() => {});
        }
        const source = ctx.createBufferSource();
        source.buffer = buf;

        // Cascaded 4th-order (-24 dB/oct) Linkwitz-Riley high-pass filter
        const hpfFreq = highPassEnabled ? Math.max(20, Math.min(500, highPassHz)) : 10;
        const hpf = ctx.createBiquadFilter();
        hpf.type = 'highpass';
        hpf.frequency.value = hpfFreq;
        hpf.Q.value = 0.707;

        const hpf2 = ctx.createBiquadFilter();
        hpf2.type = 'highpass';
        hpf2.frequency.value = hpfFreq;
        hpf2.Q.value = 0.707;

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
          .connect(hpf2)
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
          hpf2,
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
          const fadeMult = getClipFadeMultiplier(targetClipRef.current, curRel);
          rig.gain.gain.setTargetAtTime(
            dbToLinearGain(volumeDbRef.current) * fadeMult,
            ctx.currentTime,
            0.01
          );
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
        const fadeMult = getClipFadeMultiplier(targetClipRef.current, curRel);
        audioEl.volume = Math.max(0, Math.min(1, dbToLinearGain(volumeDbRef.current) * fadeMult));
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

  const floatInfo = useMemo(
    () => getClipFloatAudioInfo(targetClip, matchingAsset, rawSourcePeaks),
    [targetClip, matchingAsset, rawSourcePeaks]
  );

  const denoiseEnabled = Boolean(
    targetClip?.audioProcessing?.noiseProfile?.noiseReductionEnabled
  );
  const savedDenoiseUseFloat32 =
    targetClip?.audioProcessing?.denoiseUseFloat32 ?? floatInfo.isFloat;
  const denoiseUseFloat32 = draft?.denoiseUseFloat32 ?? savedDenoiseUseFloat32;

  // Pause background timeline playback immediately when modal opens & seed draft snapshot from targetClip
  useEffect(() => {
    if (isAdvancedAudioModalOpen && targetClip) {
      const store = useTimelineStore.getState();
      if (store.isPlaying) {
        store.setIsPlaying(false);
      }
      setPlayheadRel(0);
      setDraft({
        volumeDb: targetClip.volumeDb ?? targetClip.audioProcessing?.gainDb ?? 0,
        pan: targetClip.audioProcessing?.pan ?? targetClip.pan ?? 0,
        bassGain: targetClip.audioProcessing?.bassGain ?? targetClip.bassGain ?? 0,
        midGain: targetClip.audioProcessing?.midGain ?? targetClip.midGain ?? 0,
        trebleGain: targetClip.audioProcessing?.trebleGain ?? targetClip.trebleGain ?? 0,
        highPassEnabled: Boolean(targetClip.audioProcessing?.highPassEnabled),
        highPassHz: targetClip.audioProcessing?.highPassHz ?? 80,
        dynamicsEnabled: Boolean(targetClip.audioProcessing?.dynamicsEnabled),
        compressorRatio: targetClip.audioProcessing?.compressorRatio ?? 3.0,
        ceilingDb: targetClip.audioProcessing?.ceilingDb ?? -1.0,
        denoiseUseFloat32: targetClip.audioProcessing?.denoiseUseFloat32 ?? floatInfo.isFloat,
      });
    } else if (!isAdvancedAudioModalOpen) {
      stopAudition();
      setDraft(null);
    }
    // Re-seed only on open/close or clip switch so live edits are never overwritten
    // eslint-disable-next-line react-hooks/exhaustive-deps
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

  const analysisPeaks = rawSourcePeaks.length > 0 ? rawSourcePeaks : peaks;
  const headroom = useMemo(
    () =>
      analyzeWaveformHeadroom(
        analysisPeaks,
        volumeDb,
        dynamicsEnabled,
        ceilingDb,
        compressorRatio
      ),
    [analysisPeaks, volumeDb, dynamicsEnabled, ceilingDb, compressorRatio]
  );

  // Sync live audition DSP parameters whenever controls change while auditioning
  useEffect(() => {
    const active = auditionRef.current;
    if (!active || !isAuditioning) return;
    if (active.kind === 'webaudio') {
      const ctx = getSharedAudioContext();
      const now = ctx.currentTime;
      const hpfFreq = highPassEnabled ? Math.max(20, Math.min(500, highPassHz)) : 10;
      active.hpf.frequency.setTargetAtTime(hpfFreq, now, 0.015);
      active.hpf2.frequency.setTargetAtTime(hpfFreq, now, 0.015);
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
          // Visual low-cut & 3-band EQ attenuation/boost preview
          const hpVisualFactor = highPassEnabled
            ? Math.max(0.66, 1.0 - Math.min(1, Math.max(0.06, (highPassHz - 20) / 480)) * 0.34)
            : 1.0;
          const eqVisualDb = bassGain * 0.25 + midGain * 0.35 + trebleGain * 0.2;
          const eqVisualFactor = Math.abs(eqVisualDb) > 0.01 ? dbToLinearGain(eqVisualDb) : 1.0;

          const relSecAtX = (x / Math.max(1, cssW)) * durSec;
          let fadeMult = 1.0;
          if (fadeInSeconds > 0.005 && relSecAtX < fadeInSeconds) {
            fadeMult *= evalAudioFadeGain(relSecAtX / fadeInSeconds, fadeInCurve);
          }
          if (fadeOutSeconds > 0.005 && relSecAtX > durSec - fadeOutSeconds) {
            fadeMult *= evalAudioFadeGain((durSec - relSecAtX) / fadeOutSeconds, fadeOutCurve);
          }

          const scaledLinear = envelope * gainLinear * hpVisualFactor * eqVisualFactor * fadeMult;
          const compressedLinear = dynamicsEnabled
            ? applyCompressorTransfer(scaledLinear, compressorRatio, -16.0)
            : scaledLinear;
          const effectiveLinear = dynamicsEnabled
            ? Math.min(compressedLinear, limitLinear)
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

    // Draw Fade In & Fade Out Envelopes on the modal waveform
    if (fadeInSeconds > 0.005) {
      const fadeInW = Math.min(cssW, (fadeInSeconds / Math.max(0.05, durSec)) * cssW);
      const steps = fadeInCurve === 'linear' ? 1 : 28;
      ctx.fillStyle = 'rgba(7, 9, 14, 0.52)';
      ctx.beginPath();
      ctx.moveTo(0, 0);
      ctx.lineTo(fadeInW, 0);
      for (let i = steps; i >= 0; i--) {
        const u = i / steps;
        const fx = u * fadeInW;
        const fy = cssH * (1 - evalAudioFadeGain(u, fadeInCurve));
        ctx.lineTo(fx, fy);
      }
      ctx.closePath();
      ctx.fill();

      ctx.strokeStyle = '#F59E0B';
      ctx.lineWidth = 2;
      ctx.beginPath();
      for (let i = 0; i <= steps; i++) {
        const u = i / steps;
        const fx = u * fadeInW;
        const fy = cssH * (1 - evalAudioFadeGain(u, fadeInCurve));
        if (i === 0) ctx.moveTo(fx, fy);
        else ctx.lineTo(fx, fy);
      }
      ctx.stroke();
    }

    if (fadeOutSeconds > 0.005) {
      const fadeOutW = Math.min(cssW, (fadeOutSeconds / Math.max(0.05, durSec)) * cssW);
      const xStart = Math.max(0, cssW - fadeOutW);
      const steps = fadeOutCurve === 'linear' ? 1 : 28;
      ctx.fillStyle = 'rgba(7, 9, 14, 0.52)';
      ctx.beginPath();
      ctx.moveTo(xStart, 0);
      ctx.lineTo(cssW, 0);
      for (let i = steps; i >= 0; i--) {
        const s = i / steps;
        const fx = xStart + s * fadeOutW;
        const fy = cssH * (1 - evalAudioFadeGain(1 - s, fadeOutCurve));
        ctx.lineTo(fx, fy);
      }
      ctx.closePath();
      ctx.fill();

      ctx.strokeStyle = '#F59E0B';
      ctx.lineWidth = 2;
      ctx.beginPath();
      for (let i = 0; i <= steps; i++) {
        const s = i / steps;
        const fx = xStart + s * fadeOutW;
        const fy = cssH * (1 - evalAudioFadeGain(1 - s, fadeOutCurve));
        if (i === 0) ctx.moveTo(fx, fy);
        else ctx.lineTo(fx, fy);
      }
      ctx.stroke();
    }

    ctx.restore();
  }, [
    targetClip,
    analysisPeaks,
    volumeDb,
    bassGain,
    midGain,
    trebleGain,
    pan,
    highPassEnabled,
    highPassHz,
    dynamicsEnabled,
    compressorRatio,
    ceilingDb,
    fadeInSeconds,
    fadeOutSeconds,
    fadeInCurve,
    fadeOutCurve,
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
    setDraft((prev) => (prev ? { ...prev, volumeDb: clamped } : prev));
  };

  const patchProcessing = (patch: Partial<AudioMasteringDraft>) => {
    setDraft((prev) => (prev ? { ...prev, ...patch } : prev));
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
    setDraft({
      volumeDb: 0,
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

  const hasPendingChanges = Boolean(
    draft &&
      (Math.abs(draft.volumeDb - savedVolumeDb) > 0.01 ||
        Math.abs(draft.pan - savedPan) > 0.005 ||
        Math.abs(draft.bassGain - savedBassGain) > 0.01 ||
        Math.abs(draft.midGain - savedMidGain) > 0.01 ||
        Math.abs(draft.trebleGain - savedTrebleGain) > 0.01 ||
        draft.highPassEnabled !== savedHighPassEnabled ||
        Math.round(draft.highPassHz) !== Math.round(savedHighPassHz) ||
        draft.dynamicsEnabled !== savedDynamicsEnabled ||
        Math.abs(draft.compressorRatio - savedCompressorRatio) > 0.01 ||
        Math.abs(draft.ceilingDb - savedCeilingDb) > 0.01 ||
        draft.denoiseUseFloat32 !== savedDenoiseUseFloat32)
  );

  const handleCancelModal = () => {
    stopAudition();
    setDraft(null);
    setIsAdvancedAudioModalOpen(false);
  };

  const handleApplyChanges = async () => {
    if (!targetClip || !draft || isApplying) return;
    setIsApplying(true);
    try {
      stopAudition();
      updateClipAdjustments(targetClip.id, { volumeDb: draft.volumeDb });
      updateClipAudioProcessing(targetClip.id, {
        gainDb: draft.volumeDb,
        pan: draft.pan,
        bassGain: draft.bassGain,
        midGain: draft.midGain,
        trebleGain: draft.trebleGain,
        highPassEnabled: draft.highPassEnabled,
        highPassHz: draft.highPassHz,
        dynamicsEnabled: draft.dynamicsEnabled,
        compressorRatio: draft.compressorRatio,
        ceilingDb: draft.ceilingDb,
        denoiseUseFloat32: draft.denoiseUseFloat32,
      });
      if (denoiseEnabled && draft.denoiseUseFloat32 !== savedDenoiseUseFloat32) {
        await applyClipSpectralDenoise(targetClip.id);
      }
      setDraft(null);
      setIsAdvancedAudioModalOpen(false);
    } finally {
      setIsApplying(false);
    }
  };

  const isDenoiseFloatRisk =
    denoiseEnabled && !denoiseUseFloat32 && headroom.hasOverZeroRaw;
  const playbarPct = Math.max(0, Math.min(100, (modalPlayRelSec / clipDurationSec) * 100));

  return (
    <div
      onClick={handleCancelModal}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 backdrop-blur-sm p-3 select-none"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-2xl max-h-[88vh] bg-[#12151C] border border-[#252A38] rounded-xl shadow-2xl overflow-hidden flex flex-col"
      >
        <audio ref={fallbackAudioRef} className="hidden" preload="auto" />

        {/* Compact Header */}
        <div className="px-4 py-2.5 bg-[#0D0F14] border-b border-[#222630] flex items-center justify-between gap-2 shrink-0">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="p-1.5 rounded-lg bg-[#38BDF8]/15 border border-[#38BDF8]/30 text-[#38BDF8]">
              <SlidersHorizontal size={15} />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2 flex-wrap">
                <h2 className="text-xs font-bold text-[#F0F3F8]">Advanced Audio Mastering</h2>
                {floatInfo.isFloat ? (
                  <span className="px-1.5 py-0.2 rounded text-[9px] font-mono font-bold bg-[#38BDF8]/15 text-[#38BDF8] border border-[#38BDF8]/40">
                    {floatInfo.bitDepth || 32}-BIT FLOAT
                  </span>
                ) : (
                  <span className="px-1.5 py-0.2 rounded text-[9px] font-mono font-semibold bg-[#1E222D] text-[#8A92A6] border border-[#2B3140]">
                    {floatInfo.codec || 'PCM / AAC'}
                  </span>
                )}
              </div>
              <p className="text-[10px] text-[#64748B] truncate max-w-[340px]">
                {targetClip.name}
                {floatInfo.sampleRate ? ` · ${(floatInfo.sampleRate / 1000).toFixed(1)} kHz` : ''}
                {floatInfo.codec ? ` · ${floatInfo.codec}` : ''}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            <span className="px-2 py-0.5 rounded bg-[#161922] border border-[#232836] text-[10px] font-mono text-[#CBD5E1]">
              {formatMmSsMs(modalPlayRelSec)} / {formatMmSsMs(clipDurationSec)}
            </span>

            <button
              onClick={handleToggleAudition}
              className={`px-2 py-1 rounded-md text-[11px] font-semibold flex items-center gap-1 border transition-colors cursor-pointer ${
                isAuditioning
                  ? 'bg-red-500/20 border-red-500/40 text-red-300'
                  : 'bg-[#10B981]/15 hover:bg-[#10B981]/25 border-[#10B981]/40 text-[#10B981]'
              }`}
              title="Play/Pause modal preview (Spacebar)"
            >
              {isAuditioning ? <Pause size={11} /> : <Play size={11} />}
              <span>{isAuditioning ? 'Pause' : 'Play'}</span>
            </button>

            <button
              onClick={handleResetAdvanced}
              className="p-1 rounded-md text-[#64748B] hover:text-[#F0F3F8] hover:bg-[#1E222D] transition-colors cursor-pointer"
              title="Reset draft controls to flat"
            >
              <RotateCcw size={14} />
            </button>

            <button
              onClick={handleCancelModal}
              className="p-1 rounded-md text-[#64748B] hover:text-[#F0F3F8] hover:bg-[#1E222D] transition-colors cursor-pointer"
              title="Close without saving"
            >
              <X size={15} />
            </button>
          </div>
        </div>

        {/* Scrollable Compact Content */}
        <div className="p-3.5 space-y-2.5 overflow-y-auto">
          {/* Interactive Waveform + Playbar Scrub + Headroom Telemetry */}
          <div className="rounded-lg bg-[#090C12] border border-[#222630] p-2.5 space-y-1.5">
            <div className="flex items-center justify-between flex-wrap gap-1.5">
              <div className="flex items-center gap-1.5 text-[10px] font-mono">
                <Waves size={12} className="text-[#7B88EB]" />
                <span className="text-[#8A92A6]">Raw:</span>
                <span
                  className={`font-bold ${
                    headroom.hasOverZeroRaw ? 'text-[#38BDF8]' : 'text-[#F0F3F8]'
                  }`}
                >
                  {headroom.hasRealPeaks ? `${headroom.rawMaxDb >= 0 ? '+' : ''}${headroom.rawMaxDb.toFixed(1)} dB` : '—'}
                </span>
                <span className="text-[#475569]">|</span>
                <span className="text-[#8A92A6]">Out:</span>
                <span
                  className={`font-bold ${
                    headroom.isSafeForAac ? 'text-[#10B981]' : 'text-red-400'
                  }`}
                >
                  {headroom.hasRealPeaks
                    ? `${headroom.effectiveOutputMaxDb >= 0 ? '+' : ''}${headroom.effectiveOutputMaxDb.toFixed(1)} dB`
                    : '—'}
                </span>
              </div>

              {/* Active DSP markers reflected on waveform */}
              <div className="flex items-center gap-1 text-[9px] font-mono flex-wrap">
                <span className="px-1.5 py-0.2 rounded bg-[#181C26] text-[#F0F3F8] border border-[#262C3B]">
                  GAIN {volumeDb > 0 ? `+${volumeDb.toFixed(1)}` : volumeDb.toFixed(1)} dB
                </span>
                {(bassGain !== 0 || midGain !== 0 || trebleGain !== 0) && (
                  <span className="px-1.5 py-0.2 rounded bg-[#7B88EB]/15 text-[#A5B4FC] border border-[#7B88EB]/30">
                    EQ {bassGain >= 0 ? `+${bassGain}` : bassGain}/{midGain >= 0 ? `+${midGain}` : midGain}/
                    {trebleGain >= 0 ? `+${trebleGain}` : trebleGain}
                  </span>
                )}
                {highPassEnabled && (
                  <span className="px-1.5 py-0.2 rounded bg-[#38BDF8]/15 text-[#38BDF8] border border-[#38BDF8]/30">
                    HPF {Math.round(highPassHz)} Hz
                  </span>
                )}
                {dynamicsEnabled && (
                  <span className="px-1.5 py-0.2 rounded bg-[#10B981]/15 text-[#10B981] border border-[#10B981]/30">
                    CEIL {ceilingDb.toFixed(1)} dB
                  </span>
                )}
                {Math.abs(pan) > 0.02 && (
                  <span className="px-1.5 py-0.2 rounded bg-[#38BDF8]/15 text-[#38BDF8] border border-[#38BDF8]/30">
                    PAN {pan < 0 ? `${Math.round(Math.abs(pan) * 100)}% L` : `${Math.round(pan * 100)}% R`}
                  </span>
                )}
              </div>
            </div>

            {/* Interactive Waveform Scrub Surface */}
            <div
              ref={waveformBoxRef}
              onMouseDown={handleWaveformMouseDown}
              title="Click anywhere to play from that time, or drag playbar to scrub (Space = Play/Pause)"
              className={`relative w-full h-24 rounded-md border border-[#1B202C] overflow-hidden ${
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
                <div className="w-2.5 h-2 bg-[#38BDF8] rounded-b-sm shadow-[0_0_8px_rgba(56,189,248,0.85)] border border-white/60" />
                <div className="w-[1.5px] flex-1 bg-[#38BDF8] shadow-[0_0_6px_rgba(56,189,248,0.7)]" />
              </div>
            </div>

            {/* Legend & Scrub Hint */}
            <div className="flex items-center justify-between flex-wrap gap-1.5 text-[9px] text-[#8A92A6]">
              <div className="flex items-center gap-2.5 flex-wrap">
                <span className="flex items-center gap-1">
                  <span className="w-2 h-2 rounded-xs bg-[#38BDF8]/60 border border-[#38BDF8]/80 inline-block" />
                  &gt;0 dBFS Float
                </span>
                <span className="flex items-center gap-1">
                  <span className="w-2 h-2 rounded-xs bg-[#EF4444] inline-block" />
                  Clipping
                </span>
                <span className="flex items-center gap-1">
                  <span className="w-2.5 h-0.5 border-t border-dashed border-[#10B981] inline-block" />
                  Ceiling
                </span>
              </div>
              <span className="text-[#64748B]">Click/drag to audition · Space = Play/Pause</span>
            </div>
          </div>

          {/* Controls Grid */}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
            {/* 1. Gain & Headroom Recovery */}
            <div className="rounded-lg bg-[#0D0E12] border border-[#222630] p-2.5 space-y-2 md:col-span-2">
              <div className="flex items-center justify-between gap-2 flex-wrap">
                <div className="flex items-center gap-1.5">
                  <Volume2 size={13} className="text-[#10B981]" />
                  <span className="text-[11px] font-bold text-[#F0F3F8]">
                    1. Gain &amp; Headroom Recovery (dB)
                  </span>
                </div>

                <div className="flex items-center gap-1.5 flex-wrap">
                  {headroom.recommendedGainDbToMinusOne !== null && (
                    <button
                      onClick={() => handleGainChange(headroom.recommendedGainDbToMinusOne!)}
                      className="px-2 py-0.5 rounded text-[10px] font-semibold bg-[#38BDF8]/15 hover:bg-[#38BDF8]/25 text-[#38BDF8] border border-[#38BDF8]/40 transition-colors cursor-pointer"
                      title={`Set gain to ${headroom.recommendedGainDbToMinusOne} dB so highest peak lands at -1.0 dBFS`}
                    >
                      Auto-Attenuate to -1 dBFS ({headroom.recommendedGainDbToMinusOne >= 0 ? '+' : ''}
                      {headroom.recommendedGainDbToMinusOne.toFixed(1)} dB)
                    </button>
                  )}
                  <div className="flex items-center gap-1">
                    {[-18, -12, -6, 0, 6].map((preset) => (
                      <button
                        key={preset}
                        onClick={() => handleGainChange(preset)}
                        className={`px-1.5 py-0.5 rounded text-[9px] font-mono border cursor-pointer transition-colors ${
                          Math.abs(volumeDb - preset) < 0.05
                            ? 'bg-[#10B981]/20 border-[#10B981]/40 text-[#10B981]'
                            : 'bg-[#171A23] border-[#252A38] text-[#8A92A6] hover:text-white'
                        }`}
                      >
                        {preset > 0 ? `+${preset}` : preset}
                      </button>
                    ))}
                  </div>
                </div>
              </div>

              <div className="flex items-center gap-2.5">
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
                    className="w-14 bg-[#171A23] border border-[#262C3A] rounded px-1.5 py-0.5 text-[11px] font-mono text-[#F0F3F8] text-right outline-none focus:border-[#10B981]"
                  />
                  <span className="text-[10px] font-mono text-[#8A92A6]">dB</span>
                </div>
              </div>
            </div>

            {/* 2. High-Pass / Low-Cut Filter */}
            <div className="rounded-lg bg-[#0D0E12] border border-[#222630] p-2.5 space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-[11px] font-bold text-[#F0F3F8]">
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

              <div className="space-y-1">
                <div className="flex items-center justify-between text-[10px]">
                  <span className="text-[#8A92A6]">Cutoff Frequency</span>
                  <span className="font-mono font-bold text-[#38BDF8]">
                    {Math.round(highPassHz)} Hz
                  </span>
                </div>
                <input
                  type="range"
                  min={40}
                  max={500}
                  step={5}
                  value={highPassHz}
                  onChange={(e) =>
                    patchProcessing({
                      highPassEnabled: true,
                      highPassHz: Number(e.target.value),
                    })
                  }
                  className={`w-full h-1.5 bg-[#222630] rounded appearance-none cursor-pointer accent-[#38BDF8] transition-opacity ${
                    highPassEnabled ? 'opacity-100' : 'opacity-45 hover:opacity-85'
                  }`}
                />
                <div className="flex items-center gap-1 pt-0.5">
                  {[60, 80, 120, 180, 300].map((hz) => (
                    <button
                      key={hz}
                      onClick={() =>
                        patchProcessing({ highPassEnabled: true, highPassHz: hz })
                      }
                      className={`flex-1 py-0.5 rounded text-[9px] font-mono border cursor-pointer transition-colors ${
                        highPassEnabled && Math.round(highPassHz) === hz
                          ? 'bg-[#38BDF8]/15 border-[#38BDF8]/40 text-[#38BDF8]'
                          : 'bg-[#171A23] border-[#252A38] text-[#8A92A6] hover:text-white'
                      }`}
                    >
                      {hz}
                    </button>
                  ))}
                </div>
              </div>
            </div>

            {/* 3. Dynamics & Output Ceiling */}
            <div className="rounded-lg bg-[#0D0E12] border border-[#222630] p-2.5 space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-[11px] font-bold text-[#F0F3F8]">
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

              <div className="space-y-1">
                <div className="flex items-center justify-between text-[10px]">
                  <span className="text-[#8A92A6]">Ratio</span>
                  <span className="font-mono font-bold text-[#F0F3F8]">
                    {compressorRatio.toFixed(1)}:1
                  </span>
                </div>
                <input
                  type="range"
                  min={1.5}
                  max={12}
                  step={0.5}
                  value={compressorRatio}
                  onChange={(e) =>
                    patchProcessing({
                      dynamicsEnabled: true,
                      compressorRatio: Number(e.target.value),
                    })
                  }
                  className={`w-full h-1.5 bg-[#222630] rounded appearance-none cursor-pointer accent-[#10B981] transition-opacity ${
                    dynamicsEnabled ? 'opacity-100' : 'opacity-45 hover:opacity-85'
                  }`}
                />
              </div>

              <div className="space-y-1">
                <div className="flex items-center justify-between text-[10px]">
                  <span className="text-[#8A92A6]">Limiter Ceiling</span>
                  <span className="font-mono font-bold text-[#10B981]">
                    {ceilingDb.toFixed(1)} dBFS
                  </span>
                </div>
                <div className="flex items-center gap-2">
                  <input
                    type="range"
                    min={-3.0}
                    max={-0.5}
                    step={0.1}
                    value={ceilingDb}
                    onChange={(e) =>
                      patchProcessing({
                        dynamicsEnabled: true,
                        ceilingDb: Number(e.target.value),
                      })
                    }
                    className={`flex-1 h-1.5 bg-[#222630] rounded appearance-none cursor-pointer accent-[#10B981] transition-opacity ${
                      dynamicsEnabled ? 'opacity-100' : 'opacity-45 hover:opacity-85'
                    }`}
                  />
                  <div className="flex items-center gap-1 shrink-0">
                    {[-3.0, -2.0, -1.0].map((ceil) => (
                      <button
                        key={ceil}
                        onClick={() =>
                          patchProcessing({ dynamicsEnabled: true, ceilingDb: ceil })
                        }
                        className={`px-1.5 py-0.5 rounded text-[9px] font-mono border cursor-pointer transition-colors ${
                          dynamicsEnabled && Math.abs(ceilingDb - ceil) < 0.05
                            ? 'bg-[#10B981]/15 border-[#10B981]/40 text-[#10B981]'
                            : 'bg-[#171A23] border-[#252A38] text-[#8A92A6] hover:text-white'
                        }`}
                      >
                        {ceil.toFixed(0)}
                      </button>
                    ))}
                  </div>
                </div>
              </div>
            </div>

            {/* 4. 3-Band EQ (Bass / Mid / Treble) & Stereo Pan */}
            <div className="rounded-lg bg-[#0D0E12] border border-[#222630] p-2.5 space-y-2 md:col-span-2">
              <div className="flex items-center justify-between gap-2 flex-wrap">
                <span className="text-[11px] font-bold text-[#F0F3F8]">
                  4. 3-Band Tone EQ &amp; Stereo Pan
                </span>
                <div className="flex items-center gap-1">
                  {[
                    { label: 'Flat', b: 0, m: 0, t: 0 },
                    { label: 'Vocal', b: -2.0, m: 2.5, t: 3.5 },
                    { label: 'Bass+', b: 4.5, m: 0, t: -1.0 },
                    { label: 'Warm Radio', b: 2.0, m: 3.0, t: -3.0 },
                  ].map((eqPreset) => {
                    const isMatch =
                      Math.abs(bassGain - eqPreset.b) < 0.05 &&
                      Math.abs(midGain - eqPreset.m) < 0.05 &&
                      Math.abs(trebleGain - eqPreset.t) < 0.05;
                    return (
                      <button
                        key={eqPreset.label}
                        type="button"
                        onClick={() => handleApplyEqPreset(eqPreset.b, eqPreset.m, eqPreset.t)}
                        className={`px-1.5 py-0.5 rounded text-[9px] font-semibold border cursor-pointer transition-colors ${
                          isMatch
                            ? 'bg-[#38BDF8]/15 border-[#38BDF8]/40 text-[#38BDF8]'
                            : 'bg-[#171A23] border-[#252A38] text-[#8A92A6] hover:text-[#38BDF8]'
                        }`}
                      >
                        {eqPreset.label}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="grid grid-cols-2 lg:grid-cols-4 gap-2.5">
                {/* Bass 100Hz */}
                <div className="space-y-1">
                  <div className="flex items-center justify-between text-[10px]">
                    <span className="text-[#8A92A6]">Bass (100Hz)</span>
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
                  <div className="flex items-center justify-between text-[10px]">
                    <span className="text-[#8A92A6]">Mid (1kHz)</span>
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
                  <div className="flex items-center justify-between text-[10px]">
                    <span className="text-[#8A92A6]">Treble (8kHz)</span>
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
                  <div className="flex items-center justify-between text-[10px]">
                    <span className="text-[#8A92A6]">Pan</span>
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
          <div className="rounded-lg bg-[#0D0E12] border border-[#222630] p-2.5 space-y-2">
            <div className="flex items-center justify-between">
              <span className="text-[11px] font-bold text-[#F0F3F8] flex items-center gap-1.5">
                <Sparkles size={12} className="text-[#38BDF8]" />
                <span>5. 32-Bit Float Pipeline Guardrails</span>
              </span>
              <button
                onClick={() => {
                  handleCancelModal();
                  setIsNoiseModalOpen(true, targetClip!.id);
                }}
                className="text-[10px] font-semibold text-[#38BDF8] hover:underline cursor-pointer"
              >
                Open Spectral Denoise Studio
              </button>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
              {/* Spectral Denoise Intermediate WAV Mode */}
              <div
                className={`rounded-md border p-2 flex items-start justify-between gap-2 ${
                  isDenoiseFloatRisk
                    ? 'bg-amber-500/10 border-amber-500/40'
                    : 'bg-[#141720] border-[#242936]'
                }`}
              >
                <div className="space-y-0.5 min-w-0">
                  <div className="flex items-center gap-1 text-[10px] font-semibold text-[#F0F3F8]">
                    {isDenoiseFloatRisk ? (
                      <AlertTriangle size={11} className="text-amber-400 shrink-0" />
                    ) : (
                      <CheckCircle2 size={11} className="text-[#38BDF8] shrink-0" />
                    )}
                    <span className="truncate">
                      Denoise WAV ({denoiseUseFloat32 ? 'pcm_f32le' : 'pcm_s16le'})
                    </span>
                  </div>
                  <p className="text-[9px] text-[#94A3B8] leading-snug">
                    {denoiseUseFloat32
                      ? 'Preserves >0 dBFS float peaks during offline denoise.'
                      : '16-bit WAV clamps >0 dBFS peaks during offline denoise.'}
                  </p>
                </div>

                <label className="relative inline-flex items-center cursor-pointer shrink-0 mt-0.5">
                  <input
                    type="checkbox"
                    checked={denoiseUseFloat32}
                    disabled={isApplying}
                    onChange={(e) => patchProcessing({ denoiseUseFloat32: e.target.checked })}
                    className="sr-only peer"
                  />
                  <div className="w-7 h-3.5 bg-[#222630] rounded-full peer peer-checked:after:translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:rounded-full after:h-2.5 after:w-3 after:transition-all peer-checked:bg-[#38BDF8]" />
                </label>
              </div>

              {/* Final Export AAC Reminder */}
              <div
                className={`rounded-md border p-2 flex items-center justify-between gap-2 ${
                  headroom.isSafeForAac
                    ? 'bg-[#10B981]/10 border-[#10B981]/35'
                    : 'bg-red-500/10 border-red-500/40'
                }`}
              >
                <div className="flex items-start gap-1.5 min-w-0">
                  {headroom.isSafeForAac ? (
                    <ShieldCheck size={13} className="text-[#10B981] shrink-0 mt-0.5" />
                  ) : (
                    <AlertCircle size={13} className="text-red-400 shrink-0 mt-0.5" />
                  )}
                  <div className="space-y-0.5 min-w-0">
                    <div className="text-[10px] font-semibold text-[#F0F3F8] truncate">
                      {headroom.isSafeForAac
                        ? 'AAC Export Safe (<= 0 dBFS)'
                        : 'AAC Clipping Warning (> 0 dBFS)'}
                    </div>
                    <p className="text-[9px] text-[#94A3B8] leading-snug">
                      Final export encodes to AAC; peaks must stay &lt;= 0 dBFS.
                    </p>
                  </div>
                </div>

                {!headroom.isSafeForAac && headroom.recommendedGainDbToMinusOne !== null && (
                  <button
                    onClick={() => handleGainChange(headroom.recommendedGainDbToMinusOne!)}
                    className="px-2 py-0.5 rounded text-[9px] font-bold bg-red-500/20 hover:bg-red-500/30 border border-red-500/40 text-red-200 shrink-0 cursor-pointer"
                  >
                    Fix
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>

        {/* Compact Footer with Cancel & Apply */}
        <div className="px-4 py-2.5 bg-[#0D0F14] border-t border-[#222630] flex items-center justify-between gap-2 shrink-0">
          <span className="text-[10px] font-mono text-[#8A92A6]">
            {hasPendingChanges
              ? 'Previewing draft changes — click Apply to update clip'
              : 'Matches original clip'}
          </span>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={handleResetAdvanced}
              className="px-2.5 py-1 rounded-md text-[11px] font-medium bg-[#181B23] hover:bg-[#222632] text-[#94A3B8] hover:text-white border border-[#262B38] transition-colors cursor-pointer"
            >
              Reset
            </button>
            <button
              type="button"
              onClick={handleCancelModal}
              className="px-3 py-1 rounded-md text-[11px] font-medium bg-[#181B23] hover:bg-[#222632] text-[#CBD5E1] border border-[#262B38] transition-colors cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={isApplying || !hasPendingChanges}
              onClick={handleApplyChanges}
              className={`px-3.5 py-1 rounded-md text-[11px] font-bold flex items-center gap-1.5 border transition-colors ${
                hasPendingChanges && !isApplying
                  ? 'bg-[#10B981] hover:bg-[#059669] border-[#10B981] text-[#090D12] cursor-pointer shadow-xs'
                  : 'bg-[#181D26] border-[#252B38] text-[#64748B] cursor-not-allowed'
              }`}
              title="Apply changes to audio clip"
            >
              <Check size={12} />
              <span>{isApplying ? 'Applying...' : 'Apply'}</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
