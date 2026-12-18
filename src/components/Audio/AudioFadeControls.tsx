import React from 'react';
import { RotateCcw } from 'lucide-react';
import { AudioProcessingSettings, Clip } from '../../types/ipc';
import {
  AUDIO_FADE_CURVES,
  AudioFadeCurve,
  evalAudioFadeGain,
  resolveClipFadeParams,
} from '../../utils/audioMastering';
import { resolveClipVideoFadeParams } from '../../store/timelineStore';

interface AudioFadeControlsProps {
  clip: Clip;
  domain?: 'audio' | 'video';
  compact?: boolean;
  onUpdateFades: (
    updates: Partial<
      Pick<AudioProcessingSettings, 'fadeInSeconds' | 'fadeOutSeconds' | 'fadeInCurve' | 'fadeOutCurve'>
    >,
    commitHistory?: boolean
  ) => void;
}

const CurveMiniGlyph: React.FC<{
  curve: AudioFadeCurve;
  side: 'in' | 'out';
  active: boolean;
  accentColor: string;
}> = ({
  curve,
  side,
  active,
  accentColor,
}) => {
  const steps = 12;
  const pts: string[] = [];
  for (let i = 0; i <= steps; i++) {
    const s = i / steps;
    const x = 2 + s * 16;
    const u = side === 'in' ? s : 1 - s;
    const y = 14 - evalAudioFadeGain(u, curve) * 11;
    pts.push(`${i === 0 ? 'M' : 'L'} ${x.toFixed(1)} ${y.toFixed(1)}`);
  }
  return (
    <svg viewBox="0 0 20 16" className="w-4 h-3.5 shrink-0">
      <path
        d={pts.join(' ')}
        fill="none"
        stroke={active ? accentColor : '#64748B'}
        strokeWidth="1.75"
        strokeLinecap="round"
      />
    </svg>
  );
};

export const AudioFadeControls: React.FC<AudioFadeControlsProps> = ({
  clip,
  domain = 'audio',
  compact = false,
  onUpdateFades,
}) => {
  const { fadeInSeconds, fadeOutSeconds, fadeInCurve, fadeOutCurve, durationSeconds } =
    domain === 'video' ? resolveClipVideoFadeParams(clip) : resolveClipFadeParams(clip);
  const accentHex = domain === 'video' ? '#38BDF8' : '#F59E0B';
  const areaFill = domain === 'video' ? 'rgba(56, 189, 248, 0.14)' : 'rgba(245, 158, 11, 0.14)';

  const maxFadeIn = Math.max(0.1, Number((durationSeconds - fadeOutSeconds).toFixed(2)));
  const maxFadeOut = Math.max(0.1, Number((durationSeconds - fadeInSeconds).toFixed(2)));
  const sliderMaxIn = Math.min(Math.max(5, durationSeconds), durationSeconds);
  const sliderMaxOut = Math.min(Math.max(5, durationSeconds), durationSeconds);

  // Visual Preview Geometry (240 x 62 SVG)
  const svgW = 240;
  const svgH = 62;
  const padY = 8;
  const bodyH = svgH - padY * 2;
  const inW = Math.min(svgW * 0.48, (fadeInSeconds / Math.max(0.1, durationSeconds)) * svgW);
  const outW = Math.min(svgW * 0.48, (fadeOutSeconds / Math.max(0.1, durationSeconds)) * svgW);

  const buildEnvelopePath = (): { lineD: string; areaD: string } => {
    const pts: Array<{ x: number; y: number }> = [];
    const inSteps = inW > 1 ? 20 : 1;
    if (inW > 1) {
      for (let i = 0; i <= inSteps; i++) {
        const u = i / inSteps;
        const x = u * inW;
        const y = padY + bodyH * (1 - evalAudioFadeGain(u, fadeInCurve));
        pts.push({ x, y });
      }
    } else {
      pts.push({ x: 0, y: padY });
    }

    const outStart = svgW - outW;
    if (outW > 1) {
      pts.push({ x: outStart, y: padY });
      const outSteps = 20;
      for (let i = 1; i <= outSteps; i++) {
        const s = i / outSteps;
        const x = outStart + s * outW;
        const y = padY + bodyH * (1 - evalAudioFadeGain(1 - s, fadeOutCurve));
        pts.push({ x, y });
      }
    } else {
      pts.push({ x: svgW, y: padY });
    }

    const lineD = pts
      .map((p, idx) => `${idx === 0 ? 'M' : 'L'} ${p.x.toFixed(1)} ${p.y.toFixed(1)}`)
      .join(' ');
    const areaD = `${lineD} L ${svgW} ${svgH} L 0 ${svgH} Z`;
    return { lineD, areaD };
  };

  const { lineD, areaD } = buildEnvelopePath();
  const quickDurations = [0, 0.5, 1.0, 2.0, 3.0];

  const renderChannelSection = (side: 'in' | 'out') => {
    const isIn = side === 'in';
    const currentSec = isIn ? fadeInSeconds : fadeOutSeconds;
    const currentCurve = isIn ? fadeInCurve : fadeOutCurve;
    const clampedCap = isIn ? maxFadeIn : maxFadeOut;
    const sliderMax = isIn ? sliderMaxIn : sliderMaxOut;
    const curveMeta = AUDIO_FADE_CURVES.find((c) => c.id === currentCurve) || AUDIO_FADE_CURVES[0];

    const setSec = (nextVal: number, commit = false) => {
      const clamped = Math.max(0, Math.min(clampedCap, Number(nextVal.toFixed(2))));
      onUpdateFades(
        isIn ? { fadeInSeconds: clamped } : { fadeOutSeconds: clamped },
        commit
      );
    };

    const setCurve = (curve: AudioFadeCurve) => {
      onUpdateFades(
        isIn ? { fadeInCurve: curve } : { fadeOutCurve: curve },
        true
      );
    };

    return (
      <div className="rounded-lg bg-[#12151E] border border-[#222630] p-2.5 space-y-2">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 min-w-0">
            <span className="text-[11px] font-bold text-[#F0F3F8]">
              {domain === 'video' ? (isIn ? 'Opacity Fade In' : 'Opacity Fade Out') : isIn ? 'Fade In' : 'Fade Out'}
            </span>
            <span
              style={
                !curveMeta.isLinear
                  ? {
                      backgroundColor: `${accentHex}24`,
                      color: accentHex,
                      borderColor: `${accentHex}66`,
                    }
                  : undefined
              }
              className={`px-1.5 py-0.2 rounded text-[8px] font-mono font-bold border ${
                curveMeta.isLinear
                  ? 'bg-[#1C212E] text-[#94A3B8] border-[#2C3344]'
                  : ''
              }`}
            >
              {curveMeta.isLinear ? 'LINEAR' : `NON-LINEAR · ${curveMeta.shortLabel.toUpperCase()}`}
            </span>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <input
              type="number"
              min={0}
              max={Number(clampedCap.toFixed(2))}
              step={0.05}
              value={Number(currentSec.toFixed(2))}
              onChange={(e) => {
                const v = parseFloat(e.target.value);
                if (!Number.isNaN(v)) setSec(v, true);
              }}
              style={{ color: accentHex }}
              className="w-14 px-1.5 py-0.5 rounded bg-[#0A0C10] border border-[#2A3040] text-right font-mono text-[10px] font-bold focus:outline-none"
            />
            <span className="text-[10px] font-mono text-[#64748B]">s</span>
          </div>
        </div>

        {/* Duration Slider */}
        <input
          type="range"
          min={0}
          max={Number(sliderMax.toFixed(2))}
          step={0.05}
          value={Number(currentSec.toFixed(2))}
          onChange={(e) => setSec(parseFloat(e.target.value), false)}
          onMouseUp={(e) => setSec(parseFloat((e.target as HTMLInputElement).value), true)}
          style={{ accentColor: accentHex }}
          className="w-full h-1.5 bg-[#222630] rounded appearance-none cursor-pointer"
        />

        {/* Quick Duration Presets */}
        <div className="flex items-center justify-between gap-1">
          {quickDurations
            .filter((d) => d === 0 || d <= durationSeconds)
            .map((dur) => {
              const isChipActive = Math.abs(currentSec - dur) < 0.03;
              return (
                <button
                  key={dur}
                  type="button"
                  onClick={() => setSec(dur, true)}
                  style={
                    isChipActive
                      ? {
                          backgroundColor: `${accentHex}33`,
                          color: accentHex,
                          borderColor: `${accentHex}80`,
                        }
                      : undefined
                  }
                  className={`flex-1 py-0.5 rounded text-[9px] font-mono font-semibold border transition-colors cursor-pointer ${
                    isChipActive
                      ? 'font-bold'
                      : 'bg-[#181B24] text-[#8A92A6] hover:text-white border-[#222630]'
                  }`}
                >
                  {dur === 0 ? 'Off' : `${dur}s`}
                </button>
              );
            })}
        </div>

        {/* Linear vs Non-Linear Curve Picker */}
        <div className="space-y-1 pt-1 border-t border-[#1D212D]">
          <div className="flex items-center justify-between text-[9.5px] text-[#8A92A6]">
            <span>Fade Curve Shape</span>
            <span className="font-mono text-[#64748B]">{curveMeta.label}</span>
          </div>
          <div className="grid grid-cols-2 gap-1">
            {AUDIO_FADE_CURVES.map((c) => {
              const active = currentCurve === c.id;
              return (
                <button
                  key={c.id}
                  type="button"
                  onClick={() => setCurve(c.id)}
                  title={`${c.label} (${c.isLinear ? 'Linear' : 'Non-Linear'}): ${c.description}`}
                  style={
                    active
                      ? {
                          backgroundColor: `${accentHex}24`,
                          borderColor: `${accentHex}99`,
                        }
                      : undefined
                  }
                  className={`px-2 py-1 rounded border flex items-center gap-1.5 text-[10px] font-semibold transition-all cursor-pointer ${
                    active
                      ? 'text-[#F0F3F8] shadow-xs'
                      : 'bg-[#0E1017] border-[#222630] text-[#8A92A6] hover:text-white hover:border-[#343B4D]'
                  }`}
                >
                  <CurveMiniGlyph curve={c.id} side={side} active={active} accentColor={accentHex} />
                  <span className="truncate">{c.shortLabel}</span>
                </button>
              );
            })}
          </div>
        </div>
      </div>
    );
  };

  return (
    <div className="space-y-2.5">
      {/* Live Visual Envelope Graph */}
      <div className="rounded-lg bg-[#0A0C10] border border-[#222630] p-2 relative overflow-hidden">
        <div className="flex items-center justify-between text-[9px] font-mono text-[#64748B] mb-1">
          <span>IN: {fadeInSeconds.toFixed(2)}s</span>
          <span className="text-[#8A92A6] font-semibold">ENVELOPE SHAPE</span>
          <span>OUT: {fadeOutSeconds.toFixed(2)}s</span>
        </div>
        <svg viewBox={`0 0 ${svgW} ${svgH}`} className="w-full h-14 block rounded bg-[#07090D] border border-[#191D26]">
          {/* Subtle grid */}
          <line x1="0" y1={svgH / 2} x2={svgW} y2={svgH / 2} stroke="#1D2230" strokeWidth="1" strokeDasharray="3 3" />
          <line x1={svgW / 2} y1="0" x2={svgW / 2} y2={svgH} stroke="#161B26" strokeWidth="1" />
          {/* Filled envelope */}
          <path d={areaD} fill={areaFill} />
          {/* Envelope slope curve */}
          <path d={lineD} fill="none" stroke={accentHex} strokeWidth="2" strokeLinecap="round" />
          {/* Fade In apex node */}
          {inW > 1 && (
            <circle cx={inW} cy={padY} r="3.5" fill={accentHex} stroke="#07090D" strokeWidth="1.2" />
          )}
          {/* Fade Out start node */}
          {outW > 1 && (
            <circle cx={svgW - outW} cy={padY} r="3.5" fill={accentHex} stroke="#07090D" strokeWidth="1.2" />
          )}
        </svg>
        {(fadeInSeconds > 0.01 || fadeOutSeconds > 0.01) && (
          <div className="flex justify-end mt-1.5">
            <button
              type="button"
              onClick={() =>
                onUpdateFades(
                  {
                    fadeInSeconds: 0,
                    fadeOutSeconds: 0,
                  },
                  true
                )
              }
              className="px-2 py-0.5 rounded bg-[#181B22] hover:bg-[#222630] border border-[#2B3040] text-[9.5px] text-[#8A92A6] hover:text-white flex items-center gap-1 transition-colors cursor-pointer"
            >
              <RotateCcw size={10} />
              <span>Reset Both Fades</span>
            </button>
          </div>
        )}
      </div>

      {/* Fade In & Fade Out Controls Grid / Stack */}
      <div className={compact ? 'space-y-2' : 'grid grid-cols-1 md:grid-cols-2 gap-3'}>
        {renderChannelSection('in')}
        {renderChannelSection('out')}
      </div>
    </div>
  );
};
