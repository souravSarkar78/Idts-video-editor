import React from 'react';
import {
  Sparkles,
  Type,
  CheckCircle2,
  Volume2,
  Mic,
  Compass,
  Eye,
  Loader2,
  FileCode,
  Film,
} from 'lucide-react';
import { Diamond } from '@/components/Icons';
import { Clip, MediaTrack } from '../../types/ipc';
import { ClipAudioWaveform } from './ClipAudioWaveform';
import { ClipVideoFilmstrip } from './ClipVideoFilmstrip';
import { formatTimecode } from '../../utils/timecode';
import { getNearestCachedFrame } from '../../utils/frameCacheService';
import { resolveClipVideoFadeParams, useTimelineStore } from '../../store/timelineStore';
import { evalAudioFadeGain } from '../../utils/audioMastering';
import {
  analyzeWaveformHeadroom,
  getClipFloatAudioInfo,
  subscribeRuntimeFloatDetection,
} from '../../utils/audioFloatUtils';

export interface TimelineClipProps {
  clip: Clip;
  track: MediaTrack;
  zoom: number;
  trackHeight: number;
  fps: number;
  color: string;
  isVideo: boolean;
  isText: boolean;
  isSelected: boolean;
  isDragging: boolean;
  isExternalDragging: boolean;
  edgeDragMode: 'trim' | 'stretch';
  cursorMode?: 'move' | 'select';
  isStabilizationAnalyzing?: number;
  visibleTimeRange?: { startSec: number; endSec: number };
  onSelectClip: (clipId: string, shiftKey?: boolean) => void;
  onContextMenu: (menuState: {
    x: number;
    y: number;
    clipId: string;
    trackId: string;
    clipName: string;
    isVideo: boolean;
    hasAttachedAudio: boolean;
  }) => void;
  onStartDragClip: (
    clipId: string,
    clientX: number,
    clientY: number,
    startSec: number,
    trackId: string,
    mediaType?: string
  ) => void;
  onStartTrimLeft: (clipId: string, clientX: number, isAlt: boolean) => void;
  onStartTrimRight: (clipId: string, clientX: number, isAlt: boolean) => void;
  onSeekToKeyframe?: (time: number) => void;
  onStartKeyframeDrag?: (clipId: string, time: number, clientX: number, durSec: number) => void;
  onRemoveKeyframe?: (clipId: string, time: number) => void;
}

export const TimelineClip: React.FC<TimelineClipProps> = React.memo(
  ({
    clip,
    track,
    zoom,
    trackHeight,
    fps,
    color,
    isVideo,
    isText,
    isSelected,
    isDragging,
    isExternalDragging,
    edgeDragMode,
    cursorMode = 'move',
    isStabilizationAnalyzing,
    visibleTimeRange,
    onSelectClip,
    onContextMenu,
    onStartDragClip,
    onStartTrimLeft,
    onStartTrimRight,
    onSeekToKeyframe,
    onStartKeyframeDrag,
    onRemoveKeyframe,
  }) => {
    const startSec = clip.startPositionSeconds || 0;
    const durSec = clip.durationSeconds || 10;
    const widthPx = durSec * zoom;
    const leftPx = startSec * zoom;
    const hasAttachedAudio = isVideo && !clip.audioExtracted && clip.hasAudio !== false;
    const isAdjustment = Boolean(
      clip.isAdjustmentLayer ||
      clip.mediaType === 'adjustment' ||
      clip.filePath === 'adjustment_layer' ||
      (clip.name && clip.name.toLowerCase().includes('adjustment layer'))
    );

    const clipWaveformPeaks = useTimelineStore((state) => state.waveformData[clip.filePath]);
    const setIsAdvancedAudioModalOpen = useTimelineStore((state) => state.setIsAdvancedAudioModalOpen);
    const setClipAudioFades = useTimelineStore((state) => state.setClipAudioFades);
    const setClipVideoFades = useTimelineStore((state) => state.setClipVideoFades);
    const pushHistory = useTimelineStore((state) => state.pushHistory);
    const [, setFloatDetectRev] = React.useState(0);
    const [activeFadeDrag, setActiveFadeDrag] = React.useState<{
      domain: 'audio' | 'video';
      side: 'in' | 'out';
      seconds: number;
    } | null>(null);

    React.useEffect(() => {
      return subscribeRuntimeFloatDetection(() => setFloatDetectRev((r) => r + 1));
    }, []);

    const floatAudioInfo = getClipFloatAudioInfo(clip, null, clipWaveformPeaks);
    const ap = clip.audioProcessing;
    const clipVolDb = clip.volumeDb ?? ap?.gainDb ?? 0;
    const rawFadeInSec = Math.max(0, ap?.fadeInSeconds ?? 0);
    const rawFadeOutSec = Math.max(0, ap?.fadeOutSeconds ?? 0);
    const fadeSum = rawFadeInSec + rawFadeOutSec;
    const fadeInSeconds = fadeSum > durSec && fadeSum > 0 ? (rawFadeInSec * durSec) / fadeSum : rawFadeInSec;
    const fadeOutSeconds = fadeSum > durSec && fadeSum > 0 ? (rawFadeOutSec * durSec) / fadeSum : rawFadeOutSec;
    const fadeInCurve = ap?.fadeInCurve || 'linear';
    const fadeOutCurve = ap?.fadeOutCurve || 'linear';

    const videoFadeMeta = resolveClipVideoFadeParams(clip);
    const videoFadeInSeconds = videoFadeMeta.fadeInSeconds;
    const videoFadeOutSeconds = videoFadeMeta.fadeOutSeconds;
    const videoFadeInCurve = videoFadeMeta.fadeInCurve;
    const videoFadeOutCurve = videoFadeMeta.fadeOutCurve;

    const startFadeHandleDrag = (
      e: React.MouseEvent,
      domain: 'audio' | 'video',
      side: 'in' | 'out'
    ) => {
      if (track.locked || track.isLocked) return;
      e.stopPropagation();
      e.preventDefault();
      pushHistory();

      const startX = e.clientX;
      const curIn = domain === 'audio' ? fadeInSeconds : videoFadeInSeconds;
      const curOut = domain === 'audio' ? fadeOutSeconds : videoFadeOutSeconds;
      const initialSec = side === 'in' ? curIn : curOut;
      const oppositeSec = side === 'in' ? curOut : curIn;
      const maxAllowedSec = Math.max(0, durSec - oppositeSec);
      setActiveFadeDrag({ domain, side, seconds: initialSec });

      const onMove = (moveEvt: MouseEvent) => {
        const deltaPx = side === 'in' ? moveEvt.clientX - startX : startX - moveEvt.clientX;
        const deltaSec = deltaPx / Math.max(1, zoom);
        const step = moveEvt.shiftKey ? 0.01 : 0.05;
        const nextRaw = Math.max(0, Math.min(maxAllowedSec, initialSec + deltaSec));
        const snapped = nextRaw < 0.04 ? 0 : Math.min(maxAllowedSec, Math.round(nextRaw / step) * step);
        const finalSec = Number(snapped.toFixed(2));
        setActiveFadeDrag({ domain, side, seconds: finalSec });

        if (domain === 'audio') {
          setClipAudioFades(
            clip.id,
            side === 'in'
              ? { fadeInSeconds: finalSec, fadeInCurve }
              : { fadeOutSeconds: finalSec, fadeOutCurve }
          );
        } else {
          setClipVideoFades(
            clip.id,
            side === 'in'
              ? { videoFadeInSeconds: finalSec, videoFadeInCurve }
              : { videoFadeOutSeconds: finalSec, videoFadeOutCurve },
            false
          );
        }
      };

      const onUp = () => {
        setActiveFadeDrag(null);
        window.removeEventListener('mousemove', onMove);
        window.removeEventListener('mouseup', onUp);
      };

      window.addEventListener('mousemove', onMove);
      window.addEventListener('mouseup', onUp);
    };

    const resetCornerFade = (domain: 'audio' | 'video', side: 'in' | 'out') => {
      if (track.locked || track.isLocked) return;
      pushHistory();
      if (domain === 'audio') {
        setClipAudioFades(clip.id, side === 'in' ? { fadeInSeconds: 0 } : { fadeOutSeconds: 0 });
      } else {
        setClipVideoFades(
          clip.id,
          side === 'in' ? { videoFadeInSeconds: 0 } : { videoFadeOutSeconds: 0 },
          false
        );
      }
    };

    const renderFadeCornerHandles = (
      domain: 'audio' | 'video' = 'audio',
      drawCurveOverlay = false
    ) => {
      if (widthPx < 24) return null;
      const inSec = domain === 'audio' ? fadeInSeconds : videoFadeInSeconds;
      const outSec = domain === 'audio' ? fadeOutSeconds : videoFadeOutSeconds;
      const inCurve = domain === 'audio' ? fadeInCurve : videoFadeInCurve;
      const outCurve = domain === 'audio' ? fadeOutCurve : videoFadeOutCurve;
      const accentHex = domain === 'audio' ? '#F59E0B' : '#38BDF8';
      const labelPrefix = domain === 'audio' ? 'Fade' : 'Opacity';

      const fadeInPx = Math.max(0, Math.min(widthPx - 12, (inSec / Math.max(0.05, durSec)) * widthPx));
      const fadeOutPx = Math.max(0, Math.min(widthPx - 12, (outSec / Math.max(0.05, durSec)) * widthPx));
      const handleLeftPx = inSec > 0.01 ? Math.max(0, fadeInPx - 6) : 0;
      const handleRightPx = outSec > 0.01 ? Math.max(0, fadeOutPx - 6) : 0;
      const isDraggingIn = activeFadeDrag?.domain === domain && activeFadeDrag?.side === 'in';
      const isDraggingOut = activeFadeDrag?.domain === domain && activeFadeDrag?.side === 'out';

      // Optional normalized SVG fade curve overlay (used on video filmstrip panels)
      let svgInLine = '';
      let svgInWedge = '';
      let svgOutLine = '';
      let svgOutWedge = '';
      if (drawCurveOverlay) {
        const vbW = Math.max(1, widthPx);
        const vbH = 100;
        if (fadeInPx > 1.5) {
          const steps = inCurve === 'linear' ? 1 : 20;
          const pts: Array<{ x: number; y: number }> = [];
          for (let i = 0; i <= steps; i++) {
            const u = i / steps;
            pts.push({ x: u * fadeInPx, y: vbH * (1 - evalAudioFadeGain(u, inCurve)) });
          }
          svgInLine = pts.map((p, idx) => `${idx === 0 ? 'M' : 'L'} ${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join(' ');
          svgInWedge = `M 0 0 L ${fadeInPx.toFixed(1)} 0 ${pts.slice().reverse().map((p) => `L ${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join(' ')} Z`;
        }
        if (fadeOutPx > 1.5) {
          const xStart = Math.max(0, vbW - fadeOutPx);
          const steps = outCurve === 'linear' ? 1 : 20;
          const pts: Array<{ x: number; y: number }> = [];
          for (let i = 0; i <= steps; i++) {
            const s = i / steps;
            pts.push({ x: xStart + s * fadeOutPx, y: vbH * (1 - evalAudioFadeGain(1 - s, outCurve)) });
          }
          svgOutLine = pts.map((p, idx) => `${idx === 0 ? 'M' : 'L'} ${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join(' ');
          svgOutWedge = `M ${xStart.toFixed(1)} 0 L ${vbW.toFixed(1)} 0 ${pts.slice().reverse().map((p) => `L ${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join(' ')} Z`;
        }
      }

      return (
        <>
          {drawCurveOverlay && (svgInLine || svgOutLine) && (
            <svg
              viewBox={`0 0 ${Math.max(1, widthPx)} 100`}
              preserveAspectRatio="none"
              className="absolute inset-0 w-full h-full z-20 pointer-events-none"
            >
              {svgInWedge && <path d={svgInWedge} fill="rgba(7, 9, 14, 0.58)" />}
              {svgInLine && (
                <path
                  d={svgInLine}
                  fill="none"
                  stroke={accentHex}
                  strokeWidth="2"
                  vectorEffect="non-scaling-stroke"
                  strokeLinecap="round"
                />
              )}
              {svgOutWedge && <path d={svgOutWedge} fill="rgba(7, 9, 14, 0.58)" />}
              {svgOutLine && (
                <path
                  d={svgOutLine}
                  fill="none"
                  stroke={accentHex}
                  strokeWidth="2"
                  vectorEffect="non-scaling-stroke"
                  strokeLinecap="round"
                />
              )}
            </svg>
          )}

          {/* Top-Left Fade In Corner Handle */}
          <div
            onMouseDown={(e) => startFadeHandleDrag(e, domain, 'in')}
            onClick={(e) => e.stopPropagation()}
            onDoubleClick={(e) => {
              e.stopPropagation();
              resetCornerFade(domain, 'in');
            }}
            onContextMenu={(e) => {
              e.preventDefault();
              e.stopPropagation();
              resetCornerFade(domain, 'in');
            }}
            style={{ left: `${handleLeftPx}px` }}
            title={`Drag horizontally to set ${labelPrefix} In (${inSec.toFixed(2)}s · ${inCurve})\nDouble-click or Right-click to reset`}
            className={`absolute top-0 z-[60] w-4 h-4 p-0.5 flex items-start justify-start cursor-ew-resize pointer-events-auto transition-opacity ${
              inSec > 0.01 || isDraggingIn ? 'opacity-100' : 'opacity-55 group-hover:opacity-100'
            }`}
          >
            <svg viewBox="0 0 12 12" className="w-3 h-3 drop-shadow pointer-events-none">
              <polygon
                points="0,0 11,0 0,11"
                fill={inSec > 0.01 || isDraggingIn ? accentHex : '#94A3B8'}
                stroke="#0B0E14"
                strokeWidth="1"
              />
            </svg>
          </div>

          {/* Top-Right Fade Out Corner Handle */}
          <div
            onMouseDown={(e) => startFadeHandleDrag(e, domain, 'out')}
            onClick={(e) => e.stopPropagation()}
            onDoubleClick={(e) => {
              e.stopPropagation();
              resetCornerFade(domain, 'out');
            }}
            onContextMenu={(e) => {
              e.preventDefault();
              e.stopPropagation();
              resetCornerFade(domain, 'out');
            }}
            style={{ right: `${handleRightPx}px` }}
            title={`Drag horizontally to set ${labelPrefix} Out (${outSec.toFixed(2)}s · ${outCurve})\nDouble-click or Right-click to reset`}
            className={`absolute top-0 z-[60] w-4 h-4 p-0.5 flex items-start justify-end cursor-ew-resize pointer-events-auto transition-opacity ${
              outSec > 0.01 || isDraggingOut ? 'opacity-100' : 'opacity-55 group-hover:opacity-100'
            }`}
          >
            <svg viewBox="0 0 12 12" className="w-3 h-3 drop-shadow pointer-events-none">
              <polygon
                points="1,0 12,0 12,11"
                fill={outSec > 0.01 || isDraggingOut ? accentHex : '#94A3B8'}
                stroke="#0B0E14"
                strokeWidth="1"
              />
            </svg>
          </div>

          {/* Live Fade Drag Readout Pill */}
          {activeFadeDrag?.domain === domain && (
            <div
              style={
                activeFadeDrag.side === 'in'
                  ? {
                      left: `${Math.max(4, handleLeftPx + 14)}px`,
                      borderColor: `${accentHex}B3`,
                      color: accentHex,
                    }
                  : {
                      right: `${Math.max(4, handleRightPx + 14)}px`,
                      borderColor: `${accentHex}B3`,
                      color: accentHex,
                    }
              }
              className="absolute top-1 z-50 px-1.5 py-0.5 rounded bg-[#0B0E14]/95 border text-[9px] font-mono font-bold shadow-lg pointer-events-none whitespace-nowrap"
            >
              {labelPrefix} {activeFadeDrag.side === 'in' ? 'In' : 'Out'}:{' '}
              {activeFadeDrag.seconds.toFixed(2)}s
            </div>
          )}
        </>
      );
    };
    const headroomAnalysis = analyzeWaveformHeadroom(
      clipWaveformPeaks,
      clipVolDb,
      Boolean(ap?.dynamicsEnabled),
      ap?.ceilingDb ?? -1.0
    );
    const floatTooltipText = [
      `32-BIT FLOAT (${floatAudioInfo.codec || 'pcm_f32le'}${floatAudioInfo.sampleRate ? ` · ${(floatAudioInfo.sampleRate / 1000).toFixed(1)} kHz` : ''})`,
      '>0 dBFS headroom preserved in float decode & Gain attenuation.',
      !headroomAnalysis.isSafeForAac
        ? 'Warning: Peaks still exceed 0 dBFS and will clamp on final AAC export unless attenuated or limited.'
        : 'Output peaks sit safely <= 0 dBFS for AAC export.',
      ap?.noiseProfile?.noiseReductionEnabled && ap?.denoiseUseFloat32 === false
        ? 'Caution: 16-bit offline Spectral Denoise (pcm_s16le) can clamp >0 dBFS peaks.'
        : null,
      'Click to open Advanced Audio Mastering.',
    ]
      .filter(Boolean)
      .join('\n');

    // Off-screen culling: When zoomed in, skip mounting heavy filmstrips & canvas waveforms for clips far outside viewport
    const isOffscreen = visibleTimeRange
      ? (startSec + durSec < visibleTimeRange.startSec - 0.5) || (startSec > visibleTimeRange.endSec + 0.5)
      : false;

    if (isOffscreen) {
      return (
        <div
          data-clip-id={clip.id}
          style={{
            left: `${leftPx}px`,
            width: `${Math.max(20, widthPx)}px`,
            height: `${trackHeight - 4}px`,
            top: '2px',
          }}
          className={`absolute rounded-xs overflow-hidden select-none cursor-pointer border ${
            isSelected ? 'border-[#38BDF8] shadow-xs' : 'border-[#222630]'
          } bg-[#14161F]`}
          onClick={(e) => {
            e.stopPropagation();
            onSelectClip(clip.id, e.shiftKey);
          }}
        >
          <div className="absolute top-0 left-0 right-0 h-1 z-10" style={{ backgroundColor: color }} />
          <div className="absolute top-1 left-2 text-[10px] text-white/70 truncate pointer-events-none">
            {clip.name}
          </div>
        </div>
      );
    }

    return (
      <div
        data-clip-id={clip.id}
        onClick={(e) => {
          e.stopPropagation();
          onSelectClip(clip.id, e.shiftKey);
        }}
        onContextMenu={(e) => {
          e.preventDefault();
          e.stopPropagation();
          onSelectClip(clip.id, e.shiftKey);
          onContextMenu({
            x: e.clientX,
            y: e.clientY,
            clipId: clip.id,
            trackId: track.id,
            clipName: clip.name,
            isVideo,
            hasAttachedAudio,
          });
        }}
        onMouseDown={(e) => {
          // In Box-Select mode, let left-click bubble up to tracksContainerRef so marquee selection can start anywhere on clips
          if (cursorMode === 'select' && e.button === 0) {
            return;
          }
          e.stopPropagation();
          if (e.button === 0) {
            if (e.shiftKey) {
              onSelectClip(clip.id, e.shiftKey);
            }
            onStartDragClip(
              clip.id,
              e.clientX,
              e.clientY,
              startSec,
              track.id,
              clip.mediaType || track.trackType || (track as any).type
            );
          }
        }}
        style={{
          left: `${leftPx}px`,
          width: `${Math.max(widthPx, 24)}px`,
        }}
        className={`absolute top-1 bottom-1 rounded ${
          cursorMode === 'select' ? 'cursor-crosshair' : 'cursor-grab active:cursor-grabbing'
        } select-none border shadow-sm group transition-[border-color,box-shadow,opacity] duration-150 ${
          isExternalDragging ? 'pointer-events-none' : ''
        } ${
          isDragging
            ? 'ring-2 ring-sky-500 border-white z-30 shadow-md opacity-95'
            : isSelected
            ? isAdjustment
              ? 'border-white ring-1.5 ring-purple-500 z-20 shadow-xs'
              : 'border-white ring-1.5 ring-sky-500 z-20 shadow-xs'
            : isAdjustment
            ? 'border-purple-500/40 hover:border-purple-400 z-10'
            : 'border-[#1E222A] hover:border-sky-500/60 z-10'
        }`}
      >
        {/* Inner Clip Graphic Container */}
        <div className="absolute inset-0 rounded overflow-hidden">
          {isAdjustment ? (
            /* Dedicated Adjustment Layer / LUT Grade FX Clip */
            <div className="relative h-full w-full bg-gradient-to-r from-[#2E1065] via-[#3B0764] to-[#1E1B4B] overflow-hidden select-none border border-[#8B5CF6]/50 shadow-inner">
              {/* Top Color Accent Line */}
              <div className="absolute top-0 left-0 right-0 h-1 z-10 bg-[#8B5CF6]" />

              {/* Header Info */}
              <div className="absolute top-1.5 left-2 right-2 flex items-center justify-between text-[10px] font-semibold text-white drop-shadow-md truncate pointer-events-none z-10">
                <div className="flex items-center gap-1.5 truncate">
                  <Sparkles size={11} className="text-[#C4B5FD] shrink-0" />
                  <span className="truncate bg-black/60 px-1.5 py-0.5 rounded backdrop-blur-xs font-mono text-[#DDD6FE]">
                    {clip.name || 'Adjustment Layer'}
                  </span>
                </div>
                <div className="flex items-center gap-1 shrink-0">
                  <span className="text-[9px] font-mono font-bold bg-[#8B5CF6] text-white px-1.5 py-0.2 rounded shadow-xs">
                    LUT / GRADE FX
                  </span>
                </div>
              </div>

              {/* Center FX indicator */}
              <div className="absolute inset-0 flex items-center justify-center px-4 pointer-events-none opacity-40">
                <span className="text-[10px] font-mono font-semibold tracking-wider text-[#A78BFA] uppercase truncate">
                  Adjustment Layer - Grades All Tracks Below
                </span>
              </div>

              {/* Bottom Duration info */}
              <div className="absolute bottom-1 right-2 text-[9px] font-mono text-[#C4B5FD] font-bold bg-black/60 px-1 rounded pointer-events-none">
                {durSec.toFixed(2)}s
              </div>
            </div>
          ) : isText || clip.textContent !== undefined ? (
            /* Dedicated Text / Title Clip */
            <div className="relative h-full w-full bg-gradient-to-r from-[#211233] via-[#1A0E29] to-[#140C1F] overflow-hidden select-none border border-[#A855F7]/40 shadow-inner">
              {/* Top Color Accent Line */}
              <div className="absolute top-0 left-0 right-0 h-1 z-10 bg-[#A855F7]" />

              {/* Header Info */}
              <div className="absolute top-1.5 left-2 right-2 flex items-center justify-between text-[10px] font-semibold text-white drop-shadow-md truncate pointer-events-none z-10">
                <div className="flex items-center gap-1.5 truncate">
                  <Type size={11} className="text-[#A855F7] shrink-0" />
                  <span className="truncate bg-black/60 px-1.5 py-0.5 rounded backdrop-blur-xs font-mono">
                    {clip.name || clip.textContent || 'Text'}
                  </span>
                </div>
                <div className="flex items-center gap-1 shrink-0">
                  <span className="text-[9px] font-mono font-bold bg-[#A855F7]/80 text-white px-1.5 py-0.2 rounded shadow-xs">
                    {clip.textStyle?.presetStyle ? clip.textStyle.presetStyle.toUpperCase() : 'TEXT'}
                  </span>
                </div>
              </div>

              {/* Centered Preview of Text Content */}
              <div className="absolute inset-0 flex items-center justify-center px-4 pointer-events-none">
                <span
                  style={{
                    color: clip.textStyle?.fontColor || '#FFFFFF',
                    fontFamily: clip.textStyle?.fontFamily || 'Inter',
                    textShadow: clip.textStyle?.strokeWidth
                      ? `0 0 ${clip.textStyle.strokeWidth * 2}px ${clip.textStyle.strokeColor || '#000000'}`
                      : '0 2px 4px rgba(0,0,0,0.8)',
                  }}
                  className="text-xs font-bold truncate max-w-full drop-shadow-md"
                >
                  "{clip.textContent || clip.name}"
                </span>
              </div>

              {/* Bottom Duration info */}
              <div className="absolute bottom-1 right-2 text-[9px] font-mono text-[#A855F7] font-bold bg-black/60 px-1 rounded pointer-events-none">
                {durSec.toFixed(2)}s
              </div>
            </div>
          ) : isVideo ? (
            hasAttachedAudio ? (
              /* Video Clip with Attached Sub Audio Track */
              <div className="flex flex-col h-full w-full">
                {/* Video Lane: Filmstrip & Title */}
                <div className="relative flex-1 min-h-[22px] overflow-hidden bg-[#111319]">
                  <ClipVideoFilmstrip
                    filePath={clip.filePath}
                    widthPx={widthPx}
                    heightPx={Math.max(22, trackHeight - Math.min(32, Math.max(18, Math.round(trackHeight * 0.32))) - 8)}
                    inPointSeconds={clip.inPointSeconds ?? (clip.sourceOffsetMs ? clip.sourceOffsetMs / 1000 : 0)}
                    durationSeconds={durSec}
                    totalDurationSeconds={
                      clip.metadata?.durationSeconds ||
                      ((clip.inPointSeconds ?? (clip.sourceOffsetMs ? clip.sourceOffsetMs / 1000 : 0)) + durSec)
                    }
                    fps={fps}
                    visibleTimeRange={visibleTimeRange}
                    clipStartSec={startSec}
                  />

                  {/* Top Color Accent Line */}
                  <div className="absolute top-0 left-0 right-0 h-1 z-10" style={{ backgroundColor: color }} />

                  {/* Clip Info Header Overlay */}
                  <div className="absolute top-1.5 left-2 right-2 flex items-center justify-between text-[10px] font-semibold text-white drop-shadow-md truncate pointer-events-none z-10">
                    <span className="truncate bg-black/60 px-1.5 py-0.5 rounded backdrop-blur-xs">{clip.name}</span>
                    <div className="flex items-center gap-1 shrink-0">
                      {clip.speedProfile && clip.speedProfile.speedMultiplier !== 1.0 && (
                        <div
                          className="flex items-center px-1.5 py-0.2 rounded text-[9px] font-mono font-bold bg-[#F59E0B]/90 text-[#0D0E11] shadow-xs"
                          title={`Speed Ramping: ${clip.speedProfile.speedMultiplier}x`}
                        >
                          <span>[{clip.speedProfile.speedMultiplier}x]</span>
                        </div>
                      )}
                      {(clip.filterName || clip.filterId) && (
                        <div
                          className="flex items-center gap-0.5 px-1.5 py-0.2 rounded text-[9px] font-mono font-bold bg-[#38BDF8]/90 text-black shadow-xs shrink-0"
                          title={`Active Filter: ${clip.filterName || clip.filterId} (${Math.round((clip.filterIntensity ?? 1) * 100)}%)`}
                        >
                          <Sparkles size={8} />
                          <span className="truncate max-w-[65px]">{clip.filterName || 'FX'}</span>
                        </div>
                      )}
                      {(clip.hasProxy || clip.proxyPath) && (
                        <div
                          className="flex items-center px-1.5 py-0.2 rounded text-[9px] font-mono font-bold bg-[#10B981]/90 text-[#0D0E11] shadow-xs"
                          title="Low-res editing proxy active"
                        >
                          <span>PROX</span>
                        </div>
                      )}
                      {clip.synced && (
                        <div
                          className="flex items-center gap-1 px-1.5 py-0.2 rounded text-[9px] font-mono font-bold bg-[#10B981]/90 text-[#0D0E11] shadow-xs shrink-0"
                          title="Synced with earliest clip anchor"
                        >
                          <CheckCircle2 size={10} />
                          <span>SYNCED</span>
                        </div>
                      )}
                    </div>
                  </div>
                  {renderFadeCornerHandles('video', true)}
                </div>

                {/* Attached Audio Subtrack with White Oscillating Waveform */}
                <div
                  onContextMenu={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    onSelectClip(clip.id);
                    onContextMenu({
                      x: e.clientX,
                      y: e.clientY,
                      clipId: clip.id,
                      trackId: track.id,
                      clipName: clip.name,
                      isVideo: true,
                      hasAttachedAudio: true,
                    });
                  }}
                  style={{ height: `${Math.min(32, Math.max(18, Math.round(trackHeight * 0.32)))}px` }}
                  className="relative bg-[#0A0D14] border-t border-[#222630] overflow-hidden select-none"
                  title="Attached Audio Subtrack (Right-click to Extract Audio)"
                >
                  <div className="absolute left-1.5 top-0 bottom-0 flex items-center gap-1 z-20 pointer-events-none text-[8px] font-mono font-bold text-[#38BDF8]/80">
                    <Volume2 size={9} />
                    <span>{clip.audioProcessing?.noiseProfile?.noiseReductionEnabled ? 'Audio (Clean)' : 'Audio'}</span>
                    {floatAudioInfo.isFloat && (
                      <button
                        type="button"
                        onMouseDown={(e) => e.stopPropagation()}
                        onClick={(e) => {
                          e.stopPropagation();
                          onSelectClip(clip.id, false);
                          setIsAdvancedAudioModalOpen(true, clip.id);
                        }}
                        title={floatTooltipText}
                        className={`pointer-events-auto cursor-pointer px-1 py-0 rounded border text-[8px] font-mono font-bold leading-tight transition-colors ${
                          !headroomAnalysis.isSafeForAac
                            ? 'bg-amber-500/20 border-amber-400/60 text-amber-300'
                            : 'bg-[#38BDF8]/20 border-[#38BDF8]/50 text-[#38BDF8] hover:bg-[#38BDF8]/30'
                        }`}
                      >
                        32-BIT FLOAT
                      </button>
                    )}
                  </div>
                  <ClipAudioWaveform
                    filePath={
                      (clip.audioProcessing?.noiseProfile?.noiseReductionEnabled &&
                        clip.audioProcessing?.noiseProfile?.denoisedAudioPath)
                        ? clip.audioProcessing.noiseProfile.denoisedAudioPath
                        : clip.filePath
                    }
                    clipId={clip.id}
                    waveformStatus={clip.waveformStatus}
                    volumeDb={clip.volumeDb ?? 0}
                    volumeKeyframes={clip.volumeKeyframes}
                    strokeColor="#7B88EB"
                    baselineColor="#3A3D4D"
                    widthPx={widthPx}
                    heightPx={Math.max(16, Math.min(30, Math.round(trackHeight * 0.32) - 2))}
                    inPointSeconds={clip.inPointSeconds || 0}
                    durationSeconds={durSec}
                    totalDurationSeconds={clip.metadata?.durationSeconds || durSec}
                    noiseReductionEnabled={clip.audioProcessing?.noiseProfile?.noiseReductionEnabled}
                    reductionIntensityDb={clip.audioProcessing?.noiseProfile?.reductionIntensityDb}
                    sensitivity={clip.audioProcessing?.noiseProfile?.sensitivity}
                    visibleTimeRange={visibleTimeRange}
                    clipStartSec={startSec}
                    isFloatSource={floatAudioInfo.isFloat}
                    highPassEnabled={Boolean(ap?.highPassEnabled)}
                    highPassHz={ap?.highPassHz}
                    dynamicsEnabled={Boolean(ap?.dynamicsEnabled)}
                    ceilingDb={ap?.ceilingDb}
                    fadeInSeconds={fadeInSeconds}
                    fadeOutSeconds={fadeOutSeconds}
                    fadeInCurve={fadeInCurve}
                    fadeOutCurve={fadeOutCurve}
                    cursorMode={cursorMode}
                  />
                  {renderFadeCornerHandles()}
                </div>
              </div>
            ) : (
              /* Video Only (Audio has been extracted to a separate audio track) */
              <div className="relative h-full w-full overflow-hidden bg-[#111319]">
                <ClipVideoFilmstrip
                  filePath={clip.filePath}
                  widthPx={widthPx}
                  heightPx={Math.max(28, trackHeight - 8)}
                  inPointSeconds={clip.inPointSeconds ?? (clip.sourceOffsetMs ? clip.sourceOffsetMs / 1000 : 0)}
                  durationSeconds={durSec}
                  totalDurationSeconds={
                    clip.metadata?.durationSeconds ||
                    ((clip.inPointSeconds ?? (clip.sourceOffsetMs ? clip.sourceOffsetMs / 1000 : 0)) + durSec)
                  }
                  fps={fps}
                  visibleTimeRange={visibleTimeRange}
                  clipStartSec={startSec}
                />
                {/* Top Color Accent Line */}
                <div className="absolute top-0 left-0 right-0 h-1 z-10" style={{ backgroundColor: color }} />

                {/* Clip Info Header Overlay */}
                <div className="absolute top-1.5 left-2 right-2 flex items-center justify-between text-[10px] font-semibold text-white drop-shadow-md truncate pointer-events-none z-10">
                  <div className="flex items-center gap-1.5">
                    <span className="truncate bg-black/60 px-1.5 py-0.5 rounded backdrop-blur-xs">{clip.name}</span>
                    {clip.audioExtracted && (
                      <span className="text-[9px] font-mono text-[#38BDF8] bg-black/70 px-1 py-0.5 rounded border border-[#38BDF8]/30">
                        [Extracted Audio]
                      </span>
                    )}
                  </div>
                  <div className="flex items-center gap-1 shrink-0">
                    {clip.speedProfile && clip.speedProfile.speedMultiplier !== 1.0 && (
                      <div
                        className="flex items-center px-1.5 py-0.2 rounded text-[9px] font-mono font-bold bg-[#F59E0B]/90 text-[#0D0E11] shadow-xs"
                        title={`Speed Ramping: ${clip.speedProfile.speedMultiplier}x`}
                      >
                        <span>[{clip.speedProfile.speedMultiplier}x]</span>
                      </div>
                    )}
                    {(clip.filterName || clip.filterId) && (
                      <div
                        className="flex items-center gap-0.5 px-1.5 py-0.2 rounded text-[9px] font-mono font-bold bg-[#38BDF8]/90 text-black shadow-xs shrink-0"
                        title={`Active Filter: ${clip.filterName || clip.filterId} (${Math.round((clip.filterIntensity ?? 1) * 100)}%)`}
                      >
                        <Sparkles size={8} />
                        <span className="truncate max-w-[65px]">{clip.filterName || 'FX'}</span>
                      </div>
                    )}
                    {(clip.hasProxy || clip.proxyPath) && (
                      <div
                        className="flex items-center px-1.5 py-0.2 rounded text-[9px] font-mono font-bold bg-[#10B981]/90 text-[#0D0E11] shadow-xs"
                        title="Low-res editing proxy active"
                      >
                        <span>PROX</span>
                      </div>
                    )}
                    {clip.synced && (
                      <div
                        className="flex items-center gap-1 px-1.5 py-0.2 rounded text-[9px] font-mono font-bold bg-[#10B981]/90 text-[#0D0E11] shadow-xs shrink-0"
                        title="Synced with earliest clip anchor"
                      >
                        <CheckCircle2 size={10} />
                        <span>SYNCED</span>
                      </div>
                    )}
                  </div>
                </div>
                {renderFadeCornerHandles('video', true)}
              </div>
            )
          ) : (
            /* Pure Audio Track Clip */
            <div className="relative h-full w-full bg-[#090C12] overflow-hidden select-none">
              {/* Top Color Accent Line */}
              <div className="absolute top-0 left-0 right-0 h-1 z-10" style={{ backgroundColor: color }} />

              {/* Header Info */}
              <div className="absolute top-1.5 left-2 right-2 flex items-center justify-between text-[10px] font-semibold text-white drop-shadow-md truncate pointer-events-none z-10">
                <div className="flex items-center gap-1">
                  <Mic size={10} className="text-[#F59E0B]" />
                  <span className="truncate bg-black/60 px-1.5 py-0.5 rounded backdrop-blur-xs">{clip.name}</span>
                </div>
                <div className="flex items-center gap-1 shrink-0 pointer-events-auto">
                  {floatAudioInfo.isFloat && (
                    <button
                      type="button"
                      onMouseDown={(e) => e.stopPropagation()}
                      onClick={(e) => {
                        e.stopPropagation();
                        onSelectClip(clip.id, false);
                        setIsAdvancedAudioModalOpen(true, clip.id);
                      }}
                      title={floatTooltipText}
                      className={`px-1.5 py-0.2 rounded text-[9px] font-mono font-bold border shadow-xs cursor-pointer transition-colors ${
                        !headroomAnalysis.isSafeForAac
                          ? 'bg-amber-500/20 border-amber-400/60 text-amber-300 hover:bg-amber-500/30'
                          : 'bg-[#38BDF8]/20 border-[#38BDF8]/50 text-[#38BDF8] hover:bg-[#38BDF8]/30'
                      }`}
                    >
                      32-BIT FLOAT
                    </button>
                  )}
                  {clip.speedProfile && clip.speedProfile.speedMultiplier !== 1.0 && (
                    <div
                      className="flex items-center px-1.5 py-0.2 rounded text-[9px] font-mono font-bold bg-[#F59E0B]/90 text-[#0D0E11] shadow-xs"
                      title={`Speed Ramping: ${clip.speedProfile.speedMultiplier}x`}
                    >
                      <span>[{clip.speedProfile.speedMultiplier}x]</span>
                    </div>
                  )}
                  {clip.synced && (
                    <div
                      className="flex items-center gap-1 px-1.5 py-0.2 rounded text-[9px] font-mono font-bold bg-[#10B981]/90 text-[#0D0E11] shadow-xs shrink-0"
                      title="Synced with earliest clip anchor"
                    >
                      <CheckCircle2 size={10} />
                      <span>SYNCED</span>
                    </div>
                  )}
                </div>
              </div>

              {/* Continuous Line / Polyline Oscilloscope Waveform */}
              <div className="absolute inset-0 pt-3">
                <ClipAudioWaveform
                  filePath={
                    (clip.audioProcessing?.noiseProfile?.noiseReductionEnabled &&
                      clip.audioProcessing?.noiseProfile?.denoisedAudioPath)
                      ? clip.audioProcessing.noiseProfile.denoisedAudioPath
                      : clip.filePath
                  }
                  clipId={clip.id}
                  waveformStatus={clip.waveformStatus}
                  volumeDb={clip.volumeDb ?? 0}
                  volumeKeyframes={clip.volumeKeyframes}
                  strokeColor="#7B88EB"
                  baselineColor="#3A3D4D"
                  widthPx={widthPx}
                  heightPx={Math.max(24, trackHeight - 16)}
                  inPointSeconds={clip.inPointSeconds || 0}
                  durationSeconds={durSec}
                  totalDurationSeconds={clip.metadata?.durationSeconds || durSec}
                  noiseReductionEnabled={clip.audioProcessing?.noiseProfile?.noiseReductionEnabled}
                  reductionIntensityDb={clip.audioProcessing?.noiseProfile?.reductionIntensityDb}
                  sensitivity={clip.audioProcessing?.noiseProfile?.sensitivity}
                  visibleTimeRange={visibleTimeRange}
                  clipStartSec={startSec}
                  isFloatSource={floatAudioInfo.isFloat}
                  highPassEnabled={Boolean(ap?.highPassEnabled)}
                  highPassHz={ap?.highPassHz}
                  dynamicsEnabled={Boolean(ap?.dynamicsEnabled)}
                  ceilingDb={ap?.ceilingDb}
                  fadeInSeconds={fadeInSeconds}
                  fadeOutSeconds={fadeOutSeconds}
                  fadeInCurve={fadeInCurve}
                  fadeOutCurve={fadeOutCurve}
                  cursorMode={cursorMode}
                />
              </div>
              {renderFadeCornerHandles()}
            </div>
          )}

          {/* Top Color Accent Line */}
          <div className="absolute top-0 left-0 right-0 h-1" style={{ backgroundColor: color }} />

          {/* Motion Vector Analysis Striped Pattern & Progress Overlay */}
          {(isStabilizationAnalyzing !== undefined ||
            clip.stabilizationProfile?.status?.type === 'analyzing' ||
            clip.stabilizationProfile?.status?.type === 'trackingMotion' ||
            clip.stabilizationProfile?.status?.type === 'probing' ||
            clip.stabilization?.status?.type === 'analyzing') && (
            <div className="absolute inset-0 z-35 pointer-events-none flex flex-col justify-end overflow-hidden">
              <div className="absolute inset-0 opacity-40 bg-[repeating-linear-gradient(45deg,#38BDF8,#38BDF8_10px,transparent_10px,transparent_20px)] animate-pulse" />
              <div className="relative z-10 bg-[#0D0E11]/90 backdrop-blur-xs px-2 py-0.5 flex items-center justify-between text-[9px] font-mono font-bold text-[#38BDF8] border-t border-[#38BDF8]/40">
                <span className="flex items-center gap-1">
                  <Loader2 size={10} className="animate-spin text-[#38BDF8]" />
                  <span>
                    {clip.stabilizationProfile?.status?.type === 'probing' ? 'Probing IMU...' : 'Tracking Motion...'}{' '}
                    {Math.round(
                      isStabilizationAnalyzing ??
                        (clip.stabilizationProfile?.status?.type === 'analyzing' ||
                        clip.stabilizationProfile?.status?.type === 'trackingMotion'
                          ? clip.stabilizationProfile.status.progress
                          : (clip.stabilization?.status as any)?.progress ?? 0)
                    )}
                    %
                  </span>
                </span>
              </div>
              <div className="w-full bg-[#181B22] h-1">
                <div
                  className="bg-[#38BDF8] h-1 transition-all duration-150"
                  style={{
                    width: `${Math.max(
                      5,
                      isStabilizationAnalyzing ??
                        (clip.stabilizationProfile?.status?.type === 'analyzing' ||
                        clip.stabilizationProfile?.status?.type === 'trackingMotion'
                          ? clip.stabilizationProfile.status.progress
                          : (clip.stabilization?.status as any)?.progress ?? 0)
                    )}%`,
                  }}
                />
              </div>
            </div>
          )}

          {/* Bottom Offset delta info */}
          {clip.syncDeltaSeconds !== undefined && (
            <div className="absolute bottom-1 right-2 text-[9px] font-mono text-emerald-400 font-bold bg-black/60 px-1 rounded pointer-events-none">
              +{clip.syncDeltaSeconds.toFixed(2)}s
            </div>
          )}

          {/* Keyframe Sub-Lane Visualizer */}
          {clip.keyframeTracks && clip.keyframeTracks.some((t) => t.keyframes.length > 0) && (
            <div
              onClick={(e) => e.stopPropagation()}
              className="absolute bottom-0 left-0 right-0 h-4 bg-black/85 border-t border-[#38BDF8]/40 z-20 select-none overflow-hidden"
              title="Global Keyframe Sub-Lane: Click to seek playhead, drag diamond to adjust timing, double-click to delete"
            >
              {/* Floating KF indicator */}
              <div className="absolute left-1 top-0 bottom-0 flex items-center gap-0.5 text-[8px] font-mono font-bold text-[#38BDF8]/70 pointer-events-none z-10">
                <Diamond size={7} fill="currentColor" />
                <span>KF</span>
              </div>

              {/* Keyframe Diamond Points across full 100% width of clip */}
              <div className="absolute inset-0 pointer-events-none">
                {Array.from(
                  new Set(
                    clip.keyframeTracks.flatMap((track) =>
                      track.keyframes.map((k) => Number(k.time.toFixed(3)))
                    )
                  )
                )
                  .sort((a, b) => a - b)
                  .map((kfTime) => {
                    const kfPct = Math.min(100, Math.max(0, (kfTime / durSec) * 100));
                    const kfProps = clip.keyframeTracks
                      ?.filter((track) => track.keyframes.some((k) => Math.abs(k.time - kfTime) < 0.08))
                      .map((t) => {
                        switch (t.property) {
                          case 'position_x': return 'Pos X';
                          case 'position_y': return 'Pos Y';
                          case 'scale': return 'Scale';
                          case 'rotation': return 'Rotation';
                          case 'opacity': return 'Opacity';
                          default: return t.property;
                        }
                      }) || [];
                    const isMaster = kfProps.length >= 5;

                    return (
                      <div
                        key={`global-kf-${clip.id}-${kfTime}`}
                        style={{ left: `${kfPct}%` }}
                        onClick={(e) => {
                          e.stopPropagation();
                          onSeekToKeyframe?.(startSec + kfTime);
                        }}
                        onMouseDown={(e) => {
                          e.stopPropagation();
                          e.preventDefault();
                          onStartKeyframeDrag?.(clip.id, kfTime, e.clientX, durSec);
                        }}
                        onDoubleClick={(e) => {
                          e.stopPropagation();
                          onRemoveKeyframe?.(clip.id, kfTime);
                        }}
                        title={`Keyframe at ${kfTime.toFixed(2)}s [${isMaster ? 'Master (All Properties)' : kfProps.join(', ')}]\n• Click: Seek playhead here\n• Drag: Shift timing\n• Double-click: Delete`}
                        className="absolute top-1/2 -mt-1.5 -ml-1.5 w-3 h-3 rotate-45 bg-[#38BDF8] border border-black shadow-xs hover:scale-130 transition-transform cursor-ew-resize z-30 pointer-events-auto"
                      />
                    );
                  })}
              </div>
            </div>
          )}

          {/* Left Trim / Slow-Mo Stretch Handle */}
          <div
            onMouseDown={(e) => {
              e.stopPropagation();
              e.preventDefault();
              onStartTrimLeft(clip.id, e.clientX, e.altKey);
            }}
            className={`absolute left-0 top-0 bottom-0 w-3.5 transition-colors cursor-col-resize z-25 flex items-center justify-center shadow-xs ${
              edgeDragMode === 'stretch'
                ? 'bg-amber-950/40 hover:bg-[#F59E0B] group-hover:bg-[#F59E0B]/30'
                : 'bg-black/40 hover:bg-[#38BDF8] group-hover:bg-[#38BDF8]/30'
            }`}
            title={
              edgeDragMode === 'stretch'
                ? 'Rate Stretch: Drag right to speed-up, drag left to slow-motion (Hold Alt for Trim)'
                : 'Trim / Recover: Drag left to recover hidden video, drag right to trim (Hold Alt for Slow-Mo)'
            }
          >
            <div className={`w-[2px] h-4 rounded-full ${edgeDragMode === 'stretch' ? 'bg-[#F59E0B]' : 'bg-white/70'}`} />
          </div>

          {/* Right Trim / Slow-Mo Stretch Handle */}
          <div
            onMouseDown={(e) => {
              e.stopPropagation();
              e.preventDefault();
              onStartTrimRight(clip.id, e.clientX, e.altKey);
            }}
            className={`absolute right-0 top-0 bottom-0 w-3.5 transition-colors cursor-col-resize z-25 flex items-center justify-center shadow-xs ${
              edgeDragMode === 'stretch'
                ? 'bg-amber-950/40 hover:bg-[#F59E0B] group-hover:bg-[#F59E0B]/30'
                : 'bg-black/40 hover:bg-[#38BDF8] group-hover:bg-[#38BDF8]/30'
            }`}
            title={
              edgeDragMode === 'stretch'
                ? 'Rate Stretch: Drag right to stretch into Slow-Mo, drag left to speed-up (Hold Alt for Trim)'
                : 'Trim / Recover: Drag right to recover hidden video, drag left to trim (Hold Alt for Slow-Mo)'
            }
          >
            <div className={`w-[2px] h-4 rounded-full ${edgeDragMode === 'stretch' ? 'bg-[#F59E0B]' : 'bg-white/70'}`} />
          </div>
        </div>

        {/* FLOATING HOVER CARD: Displays Full Filename and Detailed Clip Metrics on Hover */}
        <div className="absolute bottom-full left-0 mb-2 flex opacity-0 invisible group-hover:opacity-100 group-hover:visible transition-all duration-75 delay-75 flex-col gap-1 w-64 p-2.5 rounded-lg bg-[#0B0E14]/95 backdrop-blur-md border border-[#38BDF8]/50 shadow-[0_8px_28px_rgba(0,0,0,0.88)] pointer-events-none z-50 text-[11px]">
          {/* Cached Frame Preview (0 CPU/GPU resource overhead) */}
          {isVideo && (
            <div className="w-full h-24 rounded bg-[#0A0C10] overflow-hidden border border-[#222630] mb-1 relative flex items-center justify-center">
              {getNearestCachedFrame(clip.filePath, clip.inPointSeconds || 0, 10.0) ? (
                <img
                  src={getNearestCachedFrame(clip.filePath, clip.inPointSeconds || 0, 10.0)!}
                  alt=""
                  className="w-full h-full object-cover"
                />
              ) : (
                <div className="flex items-center gap-1.5 text-[#64748B] text-[10px] font-mono">
                  <Film size={12} className="opacity-50" />
                  <span>Video Preview</span>
                </div>
              )}
            </div>
          )}

          <div className="flex items-center gap-1.5 text-[#38BDF8] font-bold">
            <FileCode size={13} className="shrink-0" />
            <span className="break-all leading-tight font-mono text-xs">{clip.name}</span>
          </div>
          <div className="text-[10px] text-[#8A92A6] font-mono break-all leading-tight">
            {clip.filePath}
          </div>
          <div className="flex items-center justify-between text-[10px] font-mono pt-1 border-t border-[#222630] text-[#64748B]">
            <span>Start: {formatTimecode(startSec, fps)}</span>
            <span>Dur: {durSec.toFixed(1)}s</span>
          </div>
          {clip.synced && (
            <div className="flex items-center justify-between text-[10px] font-mono text-[#10B981] font-semibold">
              <span>Sync Status:</span>
              <span>+{clip.syncDeltaSeconds?.toFixed(2) || '0.00'}s offset</span>
            </div>
          )}
        </div>
      </div>
    );
  },
  (prevProps, nextProps) => {
    // Custom comparator to prevent unnecessary re-renders when unaffected clips/tracks change
    return (
      prevProps.clip.id === nextProps.clip.id &&
      prevProps.clip.startPositionSeconds === nextProps.clip.startPositionSeconds &&
      prevProps.clip.durationSeconds === nextProps.clip.durationSeconds &&
      prevProps.clip.inPointSeconds === nextProps.clip.inPointSeconds &&
      prevProps.clip.outPointSeconds === nextProps.clip.outPointSeconds &&
      prevProps.clip.waveformStatus === nextProps.clip.waveformStatus &&
      prevProps.clip.synced === nextProps.clip.synced &&
      prevProps.clip.syncDeltaSeconds === nextProps.clip.syncDeltaSeconds &&
      prevProps.clip.audioExtracted === nextProps.clip.audioExtracted &&
      prevProps.clip.volumeDb === nextProps.clip.volumeDb &&
      prevProps.clip.volumeKeyframes === nextProps.clip.volumeKeyframes &&
      prevProps.clip.keyframeTracks === nextProps.clip.keyframeTracks &&
      prevProps.clip.filterName === nextProps.clip.filterName &&
      prevProps.clip.filterIntensity === nextProps.clip.filterIntensity &&
      prevProps.clip.speedProfile === nextProps.clip.speedProfile &&
      prevProps.clip.hasProxy === nextProps.clip.hasProxy &&
      prevProps.clip.stabilizationProfile === nextProps.clip.stabilizationProfile &&
      prevProps.clip.audioProcessing === nextProps.clip.audioProcessing &&
      prevProps.clip.videoFadeInSeconds === nextProps.clip.videoFadeInSeconds &&
      prevProps.clip.videoFadeOutSeconds === nextProps.clip.videoFadeOutSeconds &&
      prevProps.clip.videoFadeInCurve === nextProps.clip.videoFadeInCurve &&
      prevProps.clip.videoFadeOutCurve === nextProps.clip.videoFadeOutCurve &&
      prevProps.clip.metadata === nextProps.clip.metadata &&
      prevProps.isSelected === nextProps.isSelected &&
      prevProps.isDragging === nextProps.isDragging &&
      prevProps.isExternalDragging === nextProps.isExternalDragging &&
      prevProps.zoom === nextProps.zoom &&
      prevProps.trackHeight === nextProps.trackHeight &&
      prevProps.edgeDragMode === nextProps.edgeDragMode &&
      prevProps.cursorMode === nextProps.cursorMode &&
      prevProps.color === nextProps.color &&
      prevProps.isStabilizationAnalyzing === nextProps.isStabilizationAnalyzing &&
      prevProps.visibleTimeRange === nextProps.visibleTimeRange &&
      prevProps.fps === nextProps.fps
    );
  }
);
