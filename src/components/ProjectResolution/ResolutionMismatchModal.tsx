import React, { useState } from 'react';
import { Maximize2, Film, Tv, X } from 'lucide-react';
import { useTimelineStore } from '../../store/timelineStore';

export const ResolutionMismatchModal: React.FC = () => {
  const prompt = useTimelineStore((s) => s.resolutionMismatchPrompt);
  const project = useTimelineStore((s) => s.project);
  const dismissResolutionMismatchPrompt = useTimelineStore(
    (s) => s.dismissResolutionMismatchPrompt
  );
  const acceptResolutionMismatchSwitch = useTimelineStore(
    (s) => s.acceptResolutionMismatchSwitch
  );

  const [dontAskAgain, setDontAskAgain] = useState(false);

  if (!prompt) return null;

  const projW = project.width || 1920;
  const projH = project.height || 1080;
  const orientationWord = prompt.clipIsVertical ? 'vertical' : 'landscape';

  const handleKeep = () => {
    const suppress = dontAskAgain;
    setDontAskAgain(false);
    dismissResolutionMismatchPrompt(suppress);
  };

  const handleSwitch = async () => {
    setDontAskAgain(false);
    await acceptResolutionMismatchSwitch();
  };

  return (
    <div
      className="fixed bottom-12 right-5 z-50 w-[400px] max-w-[calc(100vw-2rem)] bg-[#14161B]/98 border border-[#38BDF8]/40 rounded-xl shadow-[0_14px_38px_rgba(0,0,0,0.65)] backdrop-blur-md text-[#F0F3F8] p-4 animate-in fade-in slide-in-from-bottom-3 duration-150 select-none"
      role="dialog"
      aria-label="Video Resolution Mismatch"
    >
      <div className="flex items-start justify-between gap-2.5">
        <div className="flex items-center gap-2">
          <div className="p-1.5 rounded-lg bg-[#38BDF8]/15 border border-[#38BDF8]/30 text-[#38BDF8] shrink-0">
            {prompt.clipIsVertical ? <Film size={16} /> : <Tv size={16} />}
          </div>
          <div>
            <h3 className="text-xs font-bold tracking-wide text-[#F0F3F8]">
              Video Resolution Mismatch
            </h3>
            <p className="text-[10px] font-mono text-[#64748B] truncate max-w-[275px]" title={prompt.clipName}>
              {prompt.clipName}
            </p>
          </div>
        </div>
        <button
          type="button"
          onClick={handleKeep}
          className="p-1 rounded text-[#64748B] hover:text-[#F0F3F8] hover:bg-[#222630] transition-colors cursor-pointer"
          title="Dismiss"
        >
          <X size={14} />
        </button>
      </div>

      <p className="mt-2.5 text-[11px] leading-relaxed text-[#CBD5E1]">
        This clip is {orientationWord} (
        <span className="font-mono font-semibold text-[#38BDF8]">
          {prompt.clipWidth}×{prompt.clipHeight}
        </span>
        ), while your project is set to{' '}
        <span className="font-mono font-semibold text-[#F0F3F8]">
          {projW}×{projH}
        </span>
        . Would you like to change your project settings to match this video?
      </p>

      <label className="mt-3 flex items-center gap-2 text-[11px] text-[#94A3B8] hover:text-[#CBD5E1] cursor-pointer">
        <input
          type="checkbox"
          checked={dontAskAgain}
          onChange={(e) => setDontAskAgain(e.target.checked)}
          className="rounded border-[#2A2E3B] bg-[#0D0E11] text-[#38BDF8] focus:ring-0 focus:ring-offset-0 cursor-pointer"
        />
        <span>Don't ask again for this project</span>
      </label>

      <div className="mt-3.5 flex items-center justify-end gap-2">
        <button
          type="button"
          onClick={handleKeep}
          className="px-3 py-1.5 rounded-md bg-[#1A1D24] hover:bg-[#222630] border border-[#2A2E3B] text-[11px] font-medium text-[#CBD5E1] transition-colors cursor-pointer"
        >
          Keep Current Settings
        </button>
        <button
          type="button"
          onClick={handleSwitch}
          className="px-3 py-1.5 rounded-md bg-[#38BDF8] hover:bg-[#3bf1ff] text-[#0D0E11] text-[11px] font-bold transition-colors flex items-center gap-1.5 shadow-[0_0_10px_rgba(56,189,248,0.25)] cursor-pointer"
        >
          <Maximize2 size={12} />
          <span>Switch to {prompt.clipWidth}×{prompt.clipHeight}</span>
        </button>
      </div>
    </div>
  );
};
