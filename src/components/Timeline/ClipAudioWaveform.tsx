import React, { useEffect, useRef, useState, useCallback } from 'react';
import { useTimelineStore } from '../../store/timelineStore';
import { VolumeKeyframePoint, WaveformStatus } from '../../types/ipc';
import { dbToLinearGain, subscribeRuntimeFloatDetection } from '../../utils/audioFloatUtils';
import { evalAudioFadeGain } from '../../utils/audioMastering';

interface ClipAudioWaveformProps {
  filePath: string;
  clipId?: string;
  waveformStatus?: WaveformStatus;
  volumeDb?: number;
  volumeKeyframes?: VolumeKeyframePoint[];
  color?: string;
  strokeColor?: string;
  baselineColor?: string;
  widthPx: number;
  heightPx?: number;
  inPointSeconds?: number;
  durationSeconds?: number;
  totalDurationSeconds?: number;
  noiseReductionEnabled?: boolean;
  reductionIntensityDb?: number;
  sensitivity?: number;
  visibleTimeRange?: { startSec: number; endSec: number };
  clipStartSec?: number;
  isFloatSource?: boolean;
  highPassEnabled?: boolean;
  highPassHz?: number;
  dynamicsEnabled?: boolean;
  ceilingDb?: number;
  fadeInSeconds?: number;
  fadeOutSeconds?: number;
  fadeInCurve?: string;
  fadeOutCurve?: string;
  cursorMode?: 'move' | 'select';
}

export const ClipAudioWaveform: React.FC<ClipAudioWaveformProps> = React.memo(({
  filePath,
  clipId,
  waveformStatus,
  volumeDb = 0,
  volumeKeyframes = [],
  color = '#7B88EB',
  strokeColor,
  baselineColor = '#3A3D4D',
  widthPx,
  heightPx = 28,
  inPointSeconds = 0,
  durationSeconds = 10,
  totalDurationSeconds = 60,
  noiseReductionEnabled = false,
  reductionIntensityDb = 12.0,
  sensitivity = 6.0,
  visibleTimeRange,
  clipStartSec = 0,
  isFloatSource = false,
  highPassEnabled = false,
  highPassHz = 80,
  dynamicsEnabled = false,
  ceilingDb = -1.0,
  fadeInSeconds = 0,
  fadeOutSeconds = 0,
  fadeInCurve = 'linear',
  fadeOutCurve = 'linear',
  cursorMode = 'move',
}) => {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const rawPeaks = useTimelineStore((state) => state.waveformData[filePath]);
  const peaks = rawPeaks || [];
  const fetchWaveformData = useTimelineStore((state) => state.fetchWaveformData);
  const addOrUpdateVolumeKeyframe = useTimelineStore((state) => state.addOrUpdateVolumeKeyframe);
  const removeVolumeKeyframe = useTimelineStore((state) => state.removeVolumeKeyframe);

  const [runtimeRev, setRuntimeRev] = useState(0);
  const [activeDragIndex, setActiveDragIndex] = useState<number | null>(null);
  const dragStartRef = useRef<{ clientX: number; clientY: number; origTime: number; origValue: number } | null>(null);

  useEffect(() => {
    return subscribeRuntimeFloatDetection(() => setRuntimeRev((r) => r + 1));
  }, []);

  useEffect(() => {
    if (filePath && (!rawPeaks || rawPeaks.length === 0)) {
      fetchWaveformData(filePath);
    }
  }, [filePath, rawPeaks, fetchWaveformData]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || widthPx <= 0) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const pxPerSec = durationSeconds > 0 ? widthPx / durationSeconds : 35;

    // Viewport windowing: compute visible sub-segment of this clip to avoid huge off-screen canvas buffers
    let segmentInPoint = inPointSeconds;
    let segmentDur = durationSeconds;
    let canvasLeftPx = 0;
    let canvasWidthPx = widthPx;

    if (visibleTimeRange) {
      const clipStart = clipStartSec;
      const clipEnd = clipStart + durationSeconds;

      // Add a 100px buffer on left and right for smooth continuous scrubbing
      const bufferSec = 100 / Math.max(1, pxPerSec);
      const vStart = Math.max(clipStart, visibleTimeRange.startSec - bufferSec);
      const vEnd = Math.min(clipEnd, visibleTimeRange.endSec + bufferSec);

      if (vEnd > vStart) {
        const offsetSec = vStart - clipStart;
        segmentInPoint = inPointSeconds + offsetSec;
        segmentDur = vEnd - vStart;
        canvasLeftPx = offsetSec * pxPerSec;
        canvasWidthPx = segmentDur * pxPerSec;
      }
    }

    // Position canvas exactly over visible portion of clip with 1:1 pixel match (no CSS stretching)
    const targetW = Math.max(24, Math.round(canvasWidthPx));
    const targetH = heightPx;
    const dpr = typeof window !== 'undefined' ? (window.devicePixelRatio || 1) : 1;
    const bufferW = Math.round(targetW * dpr);
    const bufferH = Math.round(targetH * dpr);

    canvas.style.left = `${Math.round(canvasLeftPx)}px`;
    canvas.style.width = `${targetW}px`;
    canvas.style.height = `${targetH}px`;

    if (canvas.width !== bufferW || canvas.height !== bufferH) {
      canvas.width = bufferW;
      canvas.height = bufferH;
    }

    ctx.save();
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, targetW, targetH);

    const w = targetW;
    const h = targetH;
    const midY = h / 2;
    const usableH = Math.max(2, midY - 2);

    // 1. Zero-Crossing Baseline at exactly 50% track height (0 dB silence)
    ctx.strokeStyle = baselineColor;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, midY);
    ctx.lineTo(w, midY);
    ctx.stroke();

    // If waveform is pending background generation, draw a subtle pulsing midline shimmer
    if (waveformStatus?.type === 'pending' && (!peaks || peaks.length === 0)) {
      ctx.strokeStyle = 'rgba(123, 136, 235, 0.55)';
      ctx.setLineDash([6, 4]);
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(0, midY);
      ctx.lineTo(w, midY);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.restore();
      return;
    }

    // Active peak array: use real peaks if loaded, or generate immediate realistic procedural peaks
    let activePeaks = peaks || [];
    if (activePeaks.length === 0 && filePath) {
      const generated: number[] = [];
      let hash = 0;
      for (let i = 0; i < filePath.length; i++) {
        hash = (hash << 5) - hash + filePath.charCodeAt(i);
        hash |= 0;
      }

      // Generate realistic natural speech/audio profile matching oscillogram reference
      const totalPoints = 360;
      for (let i = 0; i < totalPoints; i++) {
        const prog = i / (totalPoints - 1);

        // Soft ramp up at start, soft decay at end
        let edgeEnvelope = 1.0;
        if (prog < 0.08) {
          edgeEnvelope = prog / 0.08;
        } else if (prog > 0.92) {
          edgeEnvelope = (1.0 - prog) / 0.08;
        }

        // Multi-frequency audio dynamics
        const macroWave =
          Math.abs(Math.sin(i * 0.04 + hash * 0.02) * 0.5 +
          Math.cos(i * 0.12 + hash * 0.04) * 0.35);

        const microJitter =
          Math.sin(i * 0.85) * 0.08 +
          Math.cos(i * 1.7) * 0.05;

        const val = Math.min(1.0, Math.max(0.01, (macroWave + microJitter) * edgeEnvelope));
        generated.push(val);
      }
      activePeaks = generated;
    }

    if (!activePeaks || activePeaks.length === 0) {
      ctx.restore();
      return;
    }

    // Calculate slice of peaks corresponding to visible clip segment
    const totalSec = totalDurationSeconds > 0 ? totalDurationSeconds : 60;
    const startRatio = segmentInPoint / totalSec;
    const durRatio = segmentDur / totalSec;
    const startIdx = Math.max(0, Math.floor(startRatio * activePeaks.length));
    const count = Math.max(8, Math.floor(durRatio * activePeaks.length));
    const slice = activePeaks.slice(startIdx, Math.min(activePeaks.length, startIdx + count));

    if (slice.length === 0) {
      ctx.restore();
      return;
    }

    // Soft lavender/blue accent stroke color (#7B88EB) matching reference image
    const activeStrokeColor = strokeColor || (color && color !== '#FFFFFF' ? color : '#7B88EB');

    // High-frequency deterministic noise generator for natural acoustic needle dynamics
    const getMicroNoise = (xCoord: number, seed: number) => {
      const s = Math.sin(xCoord * 12.9898 + (seed % 100) * 78.233) * 43758.5453;
      return s - Math.floor(s);
    };

    const gainLinear = dbToLinearGain(volumeDb);
    const limitLinear = dynamicsEnabled ? dbToLinearGain(ceilingDb) : 1.0;
    const safeDur = Math.max(0.05, durationSeconds);
    let effFadeIn = Math.max(0, fadeInSeconds || 0);
    let effFadeOut = Math.max(0, fadeOutSeconds || 0);
    if (effFadeIn + effFadeOut > safeDur && effFadeIn + effFadeOut > 0) {
      const ratio = safeDur / (effFadeIn + effFadeOut);
      effFadeIn *= ratio;
      effFadeOut *= ratio;
    }
    const hasFades = effFadeIn > 0.005 || effFadeOut > 0.005;
    const hasOverZeroRaw = peaks.some((p) => p > 1.001);
    const showHeadroomBand = Boolean(
      isFloatSource || hasOverZeroRaw || dynamicsEnabled || volumeDb > 0.05
    );
    const zeroDbfsHeight = showHeadroomBand ? usableH * 0.8 : usableH;
    const maxDisplayLinear = showHeadroomBand ? 1.25 : 1.0;

    if (showHeadroomBand) {
      // 0 dBFS ceiling marker lines
      ctx.strokeStyle = 'rgba(245, 158, 11, 0.35)';
      ctx.lineWidth = 0.75;
      ctx.setLineDash([4, 3]);
      ctx.beginPath();
      ctx.moveTo(0, midY - zeroDbfsHeight);
      ctx.lineTo(w, midY - zeroDbfsHeight);
      ctx.moveTo(0, midY + zeroDbfsHeight);
      ctx.lineTo(w, midY + zeroDbfsHeight);
      ctx.stroke();

      // Active limiter ceiling guideline
      if (dynamicsEnabled) {
        const ceilYOffset = Math.min(usableH, limitLinear * zeroDbfsHeight);
        ctx.strokeStyle = 'rgba(16, 185, 129, 0.55)';
        ctx.beginPath();
        ctx.moveTo(0, midY - ceilYOffset);
        ctx.lineTo(w, midY - ceilYOffset);
        ctx.moveTo(0, midY + ceilYOffset);
        ctx.lineTo(w, midY + ceilYOffset);
        ctx.stroke();
      }
      ctx.setLineDash([]);
    }

    const clippedColumns: Array<{ x: number; outOff: number }> = [];
    const recoveredColumns: Array<{ x: number; rawOff: number }> = [];

    /**
     * Draw Continuous Line / Polyline Oscillogram (True Bipolar Min-Max Peak-to-Peak)
     * Connects alternating min and max sample points continuously across every horizontal pixel column.
     * ZERO fill (completely transparent between peaks and zero axis).
     */
    const renderContinuousLine = (lineColor: string, isCleanLayer: boolean, collectOverlays: boolean) => {
      ctx.strokeStyle = lineColor;
      ctx.lineWidth = 1.0;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.beginPath();

      let isFirst = true;

      // Distinct needle spacing: 2px step gives 1px needle strokes with 1px gaps so individual spikes stand out clearly
      const stepX = 2;
      for (let x = 0; x < w; x += stepX) {
        const bucketStartRatio = x / w;
        const bucketEndRatio = (x + 1) / w;

        const idx0 = Math.floor(bucketStartRatio * slice.length);
        const idx1 = Math.max(idx0 + 1, Math.floor(bucketEndRatio * slice.length));

        let peakVal = 0;
        for (let k = idx0; k < idx1 && k < slice.length; k++) {
          if (slice[k] > peakVal) peakVal = slice[k];
        }

        let envelope = peakVal;

        if (isCleanLayer && noiseReductionEnabled) {
          const nrDb = reductionIntensityDb ?? 12.0;
          const sens = sensitivity ?? 6.0;
          const reductionFactor = Math.pow(10, -nrDb / 20);
          const noiseGateThreshold = Math.min(0.45, 0.12 + (sens / 12.0) * 0.28);
          if (envelope < noiseGateThreshold) {
            const ratio = Math.max(0, envelope / noiseGateThreshold);
            envelope = envelope * (reductionFactor + (1 - reductionFactor) * Math.pow(ratio, 2.0));
          }
        }

        // Dynamic acoustic needle jitter
        const noise = getMicroNoise(x, 57);
        const spikeFactor = 0.85 + 0.15 * noise;

        let fadeMult = 1.0;
        if (hasFades) {
          const clipRelSec = Math.max(0, (canvasLeftPx + x) / Math.max(1, pxPerSec));
          if (effFadeIn > 0.005 && clipRelSec < effFadeIn) {
            fadeMult *= evalAudioFadeGain(clipRelSec / effFadeIn, fadeInCurve);
          }
          if (effFadeOut > 0.005 && clipRelSec > safeDur - effFadeOut) {
            fadeMult *= evalAudioFadeGain((safeDur - clipRelSec) / effFadeOut, fadeOutCurve);
          }
        }

        const hpVisualFactor = highPassEnabled
          ? Math.max(0.66, 1.0 - Math.min(1, Math.max(0.06, (highPassHz - 20) / 480)) * 0.34)
          : 1.0;

        const scaledLinear = envelope * gainLinear * hpVisualFactor * fadeMult;
        const effectiveLinear = dynamicsEnabled ? Math.min(scaledLinear, limitLinear) : scaledLinear;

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

        // Silence clamp threshold: smooth handling for quiet regions down to center baseline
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

        // True Bipolar sample values: symmetrical crests above (+amp) and below (-amp) the center baseline
        const yMin = midY - amp * zeroDbfsHeight; // positive peak (upwards)
        const yMax = midY + amp * zeroDbfsHeight; // negative peak (downwards)

        if (isFirst) {
          ctx.moveTo(x, yMin);
          ctx.lineTo(x, yMax);
          isFirst = false;
        } else {
          // Connect alternating min and max points in a continuous unbroken polyline
          ctx.lineTo(x, yMin);
          ctx.lineTo(x, yMax);
        }
      }

      ctx.stroke();
    };

    if (noiseReductionEnabled) {
      // Background: Original raw audio oscillogram with subtle translucent opacity
      renderContinuousLine('rgba(123, 136, 235, 0.25)', false, false);
      // Foreground: Clean denoised audio oscillogram in luminous emerald accent
      renderContinuousLine('#10B981', true, true);
    } else {
      // Single continuous polyline oscillogram in clean soft blue/lavender accent
      renderContinuousLine(activeStrokeColor, false, true);
    }

    // Recoverable >0 dBFS 32-bit float headroom ticks (cyan markers above 0 dBFS ceiling)
    if (recoveredColumns.length > 0) {
      ctx.strokeStyle = 'rgba(56, 189, 248, 0.45)';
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

    ctx.restore();
  }, [peaks, runtimeRev, waveformStatus, volumeDb, widthPx, heightPx, color, strokeColor, baselineColor, inPointSeconds, durationSeconds, totalDurationSeconds, noiseReductionEnabled, reductionIntensityDb, sensitivity, visibleTimeRange, clipStartSec, isFloatSource, highPassEnabled, highPassHz, dynamicsEnabled, ceilingDb, fadeInSeconds, fadeOutSeconds, fadeInCurve, fadeOutCurve]);

  // Volume Rubber-Banding Coordinate Helpers
  // Map dB (-60 to +12) to Y pixel coordinate: +12dB is at 4px, 0dB is ~middle-high, -60dB is at (heightPx - 4px)
  const dbToY = useCallback((db: number): number => {
    const clamped = Math.max(-60, Math.min(12, db));
    const usableH = Math.max(12, heightPx - 8);
    const fraction = (12 - clamped) / 72; // 0 at +12dB, 1 at -60dB
    return 4 + fraction * usableH;
  }, [heightPx]);

  const yToDb = useCallback((y: number): number => {
    const usableH = Math.max(12, heightPx - 8);
    const fraction = Math.max(0, Math.min(1, (y - 4) / usableH));
    const db = 12 - fraction * 72;
    return Number(db.toFixed(1));
  }, [heightPx]);

  const timeToX = useCallback((t: number): number => {
    const dur = Math.max(0.1, durationSeconds);
    const frac = Math.max(0, Math.min(1, t / dur));
    return frac * widthPx;
  }, [durationSeconds, widthPx]);

  const xToTime = useCallback((x: number): number => {
    const dur = Math.max(0.1, durationSeconds);
    const frac = Math.max(0, Math.min(1, x / Math.max(1, widthPx)));
    return Number((frac * dur).toFixed(2));
  }, [durationSeconds, widthPx]);

  // Handle double clicking on waveform to insert a volume keyframe
  const handleEnvelopeDoubleClick = (e: React.MouseEvent<SVGSVGElement>) => {
    if (!clipId) return;
    e.stopPropagation();
    e.preventDefault();

    const rect = e.currentTarget.getBoundingClientRect();
    const clickX = e.clientX - rect.left;
    const clickY = e.clientY - rect.top;

    const newTime = xToTime(clickX);
    const newDb = yToDb(clickY);

    addOrUpdateVolumeKeyframe(clipId, newTime, newDb);
  };

  // Start dragging a keyframe point
  const handleStartDragKeyframe = (e: React.MouseEvent, index: number, point: VolumeKeyframePoint) => {
    if (!clipId) return;
    e.stopPropagation();
    e.preventDefault();

    // Alt+Click removes keyframe
    if (e.altKey) {
      removeVolumeKeyframe(clipId, point.time);
      return;
    }

    setActiveDragIndex(index);
    dragStartRef.current = {
      clientX: e.clientX,
      clientY: e.clientY,
      origTime: point.time,
      origValue: point.value,
    };

    const handlePointerMove = (moveEvt: MouseEvent) => {
      if (!dragStartRef.current || !clipId) return;
      const deltaX = moveEvt.clientX - dragStartRef.current.clientX;
      const deltaY = moveEvt.clientY - dragStartRef.current.clientY;

      const deltaTime = (deltaX / Math.max(1, widthPx)) * durationSeconds;
      const usableH = Math.max(12, heightPx - 8);
      const deltaDb = -(deltaY / usableH) * 72;

      const newTime = Math.max(0, Math.min(durationSeconds, dragStartRef.current.origTime + deltaTime));
      const newDb = Math.max(-60, Math.min(12, dragStartRef.current.origValue + deltaDb));

      addOrUpdateVolumeKeyframe(clipId, Number(newTime.toFixed(2)), Number(newDb.toFixed(1)));
    };

    const handlePointerUp = () => {
      setActiveDragIndex(null);
      dragStartRef.current = null;
      window.removeEventListener('mousemove', handlePointerMove);
      window.removeEventListener('mouseup', handlePointerUp);
    };

    window.addEventListener('mousemove', handlePointerMove);
    window.addEventListener('mouseup', handlePointerUp);
  };

  // Generate SVG Path for Rubber-Band Envelope
  const sortedPoints = [...volumeKeyframes].sort((a, b) => a.time - b.time);
  let pathD = '';
  let fillD = '';

  if (sortedPoints.length === 0) {
    const flatY = dbToY(volumeDb);
    pathD = `M 0 ${flatY} L ${widthPx} ${flatY}`;
    fillD = `M 0 ${heightPx} L 0 ${flatY} L ${widthPx} ${flatY} L ${widthPx} ${heightPx} Z`;
  } else {
    const coords: { x: number; y: number }[] = [];

    // Left edge
    if (sortedPoints[0].time > 0) {
      coords.push({ x: 0, y: dbToY(sortedPoints[0].value) });
    }

    for (const pt of sortedPoints) {
      coords.push({ x: timeToX(pt.time), y: dbToY(pt.value) });
    }

    // Right edge
    const last = sortedPoints[sortedPoints.length - 1];
    if (last.time < durationSeconds) {
      coords.push({ x: widthPx, y: dbToY(last.value) });
    }

    // Build SVG Path
    pathD = `M ${coords[0].x} ${coords[0].y}`;
    for (let i = 1; i < coords.length; i++) {
      pathD += ` L ${coords[i].x} ${coords[i].y}`;
    }

    fillD = `${pathD} L ${widthPx} ${heightPx} L 0 ${heightPx} Z`;
  }

  // Build Fade In & Fade Out SVG Envelope Curves + Dark Shaded Wedges
  const safeDurForOverlay = Math.max(0.05, durationSeconds);
  let clampedFadeInSec = Math.max(0, fadeInSeconds || 0);
  let clampedFadeOutSec = Math.max(0, fadeOutSeconds || 0);
  if (clampedFadeInSec + clampedFadeOutSec > safeDurForOverlay && clampedFadeInSec + clampedFadeOutSec > 0) {
    const ratio = safeDurForOverlay / (clampedFadeInSec + clampedFadeOutSec);
    clampedFadeInSec *= ratio;
    clampedFadeOutSec *= ratio;
  }

  let fadeInLineD = '';
  let fadeInWedgeD = '';
  const fadeInPx = (clampedFadeInSec / safeDurForOverlay) * widthPx;
  if (fadeInPx > 1.5) {
    const steps = fadeInCurve === 'linear' ? 1 : 20;
    const pts: Array<{ x: number; y: number }> = [];
    for (let i = 0; i <= steps; i++) {
      const u = i / steps;
      const gx = u * fadeInPx;
      const gy = heightPx * (1 - evalAudioFadeGain(u, fadeInCurve));
      pts.push({ x: gx, y: gy });
    }
    fadeInLineD = pts.map((p, idx) => `${idx === 0 ? 'M' : 'L'} ${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join(' ');
    fadeInWedgeD = `M 0 0 L ${fadeInPx.toFixed(1)} 0 ${pts
      .slice()
      .reverse()
      .map((p) => `L ${p.x.toFixed(1)} ${p.y.toFixed(1)}`)
      .join(' ')} Z`;
  }

  let fadeOutLineD = '';
  let fadeOutWedgeD = '';
  const fadeOutPx = (clampedFadeOutSec / safeDurForOverlay) * widthPx;
  if (fadeOutPx > 1.5) {
    const xStart = Math.max(0, widthPx - fadeOutPx);
    const steps = fadeOutCurve === 'linear' ? 1 : 20;
    const pts: Array<{ x: number; y: number }> = [];
    for (let i = 0; i <= steps; i++) {
      const s = i / steps;
      const gx = xStart + s * fadeOutPx;
      const gy = heightPx * (1 - evalAudioFadeGain(1 - s, fadeOutCurve));
      pts.push({ x: gx, y: gy });
    }
    fadeOutLineD = pts.map((p, idx) => `${idx === 0 ? 'M' : 'L'} ${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join(' ');
    fadeOutWedgeD = `M ${xStart.toFixed(1)} 0 L ${widthPx.toFixed(1)} 0 ${pts
      .slice()
      .reverse()
      .map((p) => `L ${p.x.toFixed(1)} ${p.y.toFixed(1)}`)
      .join(' ')} Z`;
  }

  return (
    <div className="absolute inset-0 w-full h-full select-none">
      {/* Audio Waveform Canvas */}
      <canvas
        ref={canvasRef}
        height={heightPx}
        className="absolute top-0 bottom-0 pointer-events-none opacity-95"
      />

      {/* Active Filter / Ceiling Badges reflected on timeline waveform */}
      {(highPassEnabled || dynamicsEnabled) && heightPx >= 20 && (
        <div className="absolute bottom-0.5 left-1.5 z-10 flex items-center gap-1 pointer-events-none">
          {highPassEnabled && (
            <span className="px-1 py-0 rounded text-[8px] font-mono font-bold bg-[#0D0E11]/85 text-[#38BDF8] border border-[#38BDF8]/30">
              HPF {Math.round(highPassHz)}Hz
            </span>
          )}
          {dynamicsEnabled && (
            <span className="px-1 py-0 rounded text-[8px] font-mono font-bold bg-[#0D0E11]/85 text-[#10B981] border border-[#10B981]/30">
              LIM {ceilingDb.toFixed(1)}dB
            </span>
          )}
        </div>
      )}

      {/* Interactive Rubber-Band Volume Envelope SVG Overlay */}
      {clipId && (
        <svg
          width={widthPx}
          height={heightPx}
          onDoubleClick={handleEnvelopeDoubleClick}
          className={`absolute inset-0 w-full h-full z-20 overflow-visible group/envelope ${
            cursorMode === 'select' ? 'cursor-crosshair' : ''
          }`}
        >
          {/* Subtle translucent fill below envelope line */}
          <path d={fillD} fill="rgba(16, 185, 129, 0.08)" pointerEvents="none" />

          {/* Fade In Shaded Wedge & Curve Line */}
          {fadeInWedgeD && (
            <path d={fadeInWedgeD} fill="rgba(7, 9, 14, 0.56)" pointerEvents="none" />
          )}
          {fadeInLineD && (
            <path
              d={fadeInLineD}
              fill="none"
              stroke="#F59E0B"
              strokeWidth={1.75}
              strokeLinecap="round"
              pointerEvents="none"
            />
          )}

          {/* Fade Out Shaded Wedge & Curve Line */}
          {fadeOutWedgeD && (
            <path d={fadeOutWedgeD} fill="rgba(7, 9, 14, 0.56)" pointerEvents="none" />
          )}
          {fadeOutLineD && (
            <path
              d={fadeOutLineD}
              fill="none"
              stroke="#F59E0B"
              strokeWidth={1.75}
              strokeLinecap="round"
              pointerEvents="none"
            />
          )}

          {/* Envelope Rubber-Band Line */}
          <path
            d={pathD}
            fill="none"
            stroke="#10B981"
            strokeWidth={1.5}
            strokeDasharray={sortedPoints.length === 0 ? '4 2' : undefined}
            className="transition-colors hover:stroke-[#38BDF8] hover:stroke-[2]"
            pointerEvents="stroke"
          />

          {/* Keyframe Point Dots */}
          {sortedPoints.map((pt, idx) => {
            const cx = timeToX(pt.time);
            const cy = dbToY(pt.value);
            const isDragging = activeDragIndex === idx;

            return (
              <g key={`${pt.time}-${idx}`} className="cursor-grab active:cursor-grabbing">
                <title>{`Volume Keyframe: ${pt.value > 0 ? `+${pt.value}` : pt.value} dB at ${pt.time.toFixed(2)}s\n(Drag to adjust, Alt+Click or Right-Click to delete)`}</title>
                {/* Large transparent hit area */}
                <circle
                  cx={cx}
                  cy={cy}
                  r={8}
                  fill="transparent"
                  onMouseDown={(e) => handleStartDragKeyframe(e, idx, pt)}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    removeVolumeKeyframe(clipId, pt.time);
                  }}
                />
                {/* Visual Dot */}
                <circle
                  cx={cx}
                  cy={cy}
                  r={isDragging ? 5 : 3.5}
                  fill={isDragging ? '#38BDF8' : '#10B981'}
                  stroke="#FFFFFF"
                  strokeWidth={1.5}
                  className="transition-all hover:scale-125 pointer-events-none shadow-sm"
                />
              </g>
            );
          })}
        </svg>
      )}
    </div>
  );
});
ClipAudioWaveform.displayName = 'ClipAudioWaveform';
