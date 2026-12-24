import React, { useEffect, useState, useRef } from 'react';
import {
  X,
  Settings as SettingsIcon,
  Keyboard,
  RotateCcw,
  Check,
  Search,
  Sparkles,
  Command,
  Info,
  Film,
  Zap,
  Mic,
  Volume2,
  RefreshCw,
  Tv,
  Lock,
  Unlock,
  Maximize2,
} from 'lucide-react';
import {
  useShortcutStore,
  SHORTCUT_DEFINITIONS,
  normalizeKeyEvent,
} from '../../store/shortcutStore';
import { useTimelineStore } from '../../store/timelineStore';
import { ScalingMode } from '../../types/ipc';
import {
  RESOLUTION_PRESET_OPTIONS,
  RESOLUTION_PRESET_GROUPS,
  SCALING_MODE_OPTIONS,
  normalizeEvenDimension,
  findPresetOptionId,
  formatAspectRatioLabel,
} from '../../utils/resolutionPresets';

const CATEGORIES = ['All', 'Playback', 'Timeline', 'Project', 'Multicam'] as const;
type CategoryType = (typeof CATEGORIES)[number];

export const SettingsModal: React.FC = () => {
  const {
    isSettingsModalOpen,
    settingsActiveTab,
    setSettingsActiveTab,
    closeSettingsModal,
    shortcuts,
    setShortcut,
    resetDefaults,
    recordingActionId,
    startRecording,
    stopRecording,
    autoGenerateProxies,
    setAutoGenerateProxies,
    proxyResolution,
    setProxyResolution,
    proxyCodec,
    setProxyCodec,
  } = useShortcutStore();

  const {
    project,
    updateProjectResolution,
    availableAudioDevices,
    fetchAudioInputDevices,
    voiceoverSelectedDeviceId,
    setVoiceoverSelectedDeviceId,
    voiceoverMuteTimeline,
    setVoiceoverMuteTimeline,
    voiceoverUseCountdown,
    setVoiceoverUseCountdown,
  } = useTimelineStore();

  const activeTab = settingsActiveTab;
  const setActiveTab = setSettingsActiveTab;
  const [widthDraft, setWidthDraft] = useState<string>(String(project.width || 1920));
  const [heightDraft, setHeightDraft] = useState<string>(String(project.height || 1080));
  const [isCustomPresetSelected, setIsCustomPresetSelected] = useState<boolean>(
    project.preset === 'custom'
  );

  useEffect(() => {
    setWidthDraft(String(project.width || 1920));
    setHeightDraft(String(project.height || 1080));
    if (project.preset === 'custom') {
      setIsCustomPresetSelected(true);
    } else if (findPresetOptionId(project.width || 1920, project.height || 1080, project.preset) !== 'custom') {
      setIsCustomPresetSelected(false);
    }
  }, [project.width, project.height, project.preset, isSettingsModalOpen]);
  const [selectedCat, setSelectedCat] = useState<CategoryType>('All');
  const [searchQuery, setSearchQuery] = useState('');
  const [recordedNotice, setRecordedNotice] = useState<string | null>(null);

  const [testLevel, setTestLevel] = useState<number>(0);
  const testStreamRef = useRef<MediaStream | null>(null);
  const testAnimRef = useRef<number | null>(null);

  // Live mic test when Audio tab is open
  useEffect(() => {
    if (isSettingsModalOpen && activeTab === 'audio') {
      fetchAudioInputDevices();

      let isMounted = true;
      async function startTest() {
        try {
          if (!navigator.mediaDevices?.getUserMedia) return;
          const constraints: MediaStreamConstraints = {
            audio:
              voiceoverSelectedDeviceId && voiceoverSelectedDeviceId !== 'default'
                ? { deviceId: { exact: voiceoverSelectedDeviceId } }
                : true,
          };
          const stream = await navigator.mediaDevices.getUserMedia(constraints);
          if (!isMounted) {
            stream.getTracks().forEach((t) => t.stop());
            return;
          }
          testStreamRef.current = stream;
          const AudioContextClass = window.AudioContext || (window as any).webkitAudioContext;
          const ctx = new AudioContextClass();
          const source = ctx.createMediaStreamSource(stream);
          const analyser = ctx.createAnalyser();
          analyser.fftSize = 256;
          source.connect(analyser);
          const data = new Uint8Array(analyser.frequencyBinCount);

          const loop = () => {
            if (!isMounted) return;
            analyser.getByteFrequencyData(data);
            let sum = 0;
            for (let i = 0; i < data.length; i++) sum += data[i];
            const avg = sum / data.length;
            setTestLevel(Math.min(1.0, avg / 128));
            testAnimRef.current = requestAnimationFrame(loop);
          };
          loop();
        } catch (e) {
          console.warn('Mic test error:', e);
        }
      }

      startTest();

      return () => {
        isMounted = false;
        if (testAnimRef.current) cancelAnimationFrame(testAnimRef.current);
        if (testStreamRef.current) {
          testStreamRef.current.getTracks().forEach((t) => t.stop());
          testStreamRef.current = null;
        }
      };
    } else {
      if (testStreamRef.current) {
        testStreamRef.current.getTracks().forEach((t) => t.stop());
        testStreamRef.current = null;
      }
      setTestLevel(0);
    }
  }, [isSettingsModalOpen, activeTab, voiceoverSelectedDeviceId, fetchAudioInputDevices]);

  // Key recording listener
  useEffect(() => {
    if (!recordingActionId) return;

    const handleKeyDown = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();

      if (e.key === 'Escape') {
        stopRecording();
        return;
      }

      const combo = normalizeKeyEvent(e);
      if (combo && combo !== 'Ctrl' && combo !== 'Shift' && combo !== 'Alt') {
        setShortcut(recordingActionId, combo);
        const actionDef = SHORTCUT_DEFINITIONS.find((d) => d.id === recordingActionId);
        setRecordedNotice(`Updated "${actionDef?.label}" to "${combo}"`);
        setTimeout(() => setRecordedNotice(null), 3000);
      }
    };

    window.addEventListener('keydown', handleKeyDown, true);
    return () => window.removeEventListener('keydown', handleKeyDown, true);
  }, [recordingActionId, setShortcut, stopRecording]);

  if (!isSettingsModalOpen) return null;

  const filteredShortcuts = SHORTCUT_DEFINITIONS.filter((item) => {
    const matchesCat = selectedCat === 'All' || item.category === selectedCat;
    const matchesSearch =
      item.label.toLowerCase().includes(searchQuery.toLowerCase()) ||
      item.description.toLowerCase().includes(searchQuery.toLowerCase()) ||
      (shortcuts[item.id] || '').toLowerCase().includes(searchQuery.toLowerCase());
    return matchesCat && matchesSearch;
  });

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 backdrop-blur-xs p-4 animate-in fade-in duration-150 select-none">
      <div className="w-full max-w-3xl h-[620px] max-h-[90vh] bg-[#14161B] border border-[#222630] rounded-xl shadow-2xl overflow-hidden flex flex-col text-[#F0F3F8]">
        {/* Header */}
        <div className="flex items-center justify-between px-5 py-3.5 border-b border-[#222630] bg-[#101217] shrink-0">
          <div className="flex items-center gap-2.5">
            <div className="p-1.5 rounded-lg bg-[#38BDF8]/15 text-[#38BDF8] border border-[#38BDF8]/30">
              <SettingsIcon size={18} />
            </div>
            <div>
              <h2 className="text-sm font-bold tracking-wide text-[#F0F3F8]">
                Preferences & Settings
              </h2>
              <p className="text-[11px] text-[#64748B]">
                Customize keyboard shortcuts, layout, and editing behavior
              </p>
            </div>
          </div>

          <button
            onClick={closeSettingsModal}
            className="p-1.5 rounded-lg text-[#8A92A6] hover:text-[#F0F3F8] hover:bg-[#222630] transition-colors cursor-pointer"
          >
            <X size={18} />
          </button>
        </div>

        {/* Modal Navigation Tabs */}
        <div className="flex items-end border-b border-[#222630] bg-[#0E1015] px-5 pt-2.5 gap-2 shrink-0 h-11 overflow-x-auto">
          <button
            onClick={() => setActiveTab('video')}
            className={`flex items-center gap-2 px-3.5 py-2 text-xs font-semibold rounded-t border-t border-x transition-all cursor-pointer shrink-0 ${
              activeTab === 'video'
                ? 'bg-[#14161B] text-[#38BDF8] border-[#222630] border-b-[#14161B] -mb-[1px]'
                : 'text-[#8A92A6] border-transparent hover:text-[#F0F3F8]'
            }`}
          >
            <Tv size={14} />
            <span>Video / Canvas</span>
          </button>
          <button
            onClick={() => setActiveTab('shortcuts')}
            className={`flex items-center gap-2 px-3.5 py-2 text-xs font-semibold rounded-t border-t border-x transition-all cursor-pointer shrink-0 ${
              activeTab === 'shortcuts'
                ? 'bg-[#14161B] text-[#38BDF8] border-[#222630] border-b-[#14161B] -mb-[1px]'
                : 'text-[#8A92A6] border-transparent hover:text-[#F0F3F8]'
            }`}
          >
            <Keyboard size={14} />
            <span>Keyboard Shortcuts</span>
          </button>
          <button
            onClick={() => setActiveTab('audio')}
            className={`flex items-center gap-2 px-3.5 py-2 text-xs font-semibold rounded-t border-t border-x transition-all cursor-pointer ${
              activeTab === 'audio'
                ? 'bg-[#14161B] text-[#38BDF8] border-[#222630] border-b-[#14161B] -mb-[1px]'
                : 'text-[#8A92A6] border-transparent hover:text-[#F0F3F8]'
            }`}
          >
            <Mic size={14} />
            <span>Audio & Recording</span>
          </button>
          <button
            onClick={() => setActiveTab('general')}
            className={`flex items-center gap-2 px-3.5 py-2 text-xs font-semibold rounded-t border-t border-x transition-all cursor-pointer ${
              activeTab === 'general'
                ? 'bg-[#14161B] text-[#38BDF8] border-[#222630] border-b-[#14161B] -mb-[1px]'
                : 'text-[#8A92A6] border-transparent hover:text-[#F0F3F8]'
            }`}
          >
            <Command size={14} />
            <span>General & Persistence</span>
          </button>
          <button
            onClick={() => setActiveTab('media')}
            className={`flex items-center gap-2 px-3.5 py-2 text-xs font-semibold rounded-t border-t border-x transition-all cursor-pointer ${
              activeTab === 'media'
                ? 'bg-[#14161B] text-[#38BDF8] border-[#222630] border-b-[#14161B] -mb-[1px]'
                : 'text-[#8A92A6] border-transparent hover:text-[#F0F3F8]'
            }`}
          >
            <Film size={14} />
            <span>Media / Performance</span>
          </button>
        </div>

        {/* Modal Body */}
        {activeTab === 'video' ? (() => {
          const curW = project.width || 1920;
          const curH = project.height || 1080;
          const selectedPresetId = isCustomPresetSelected
            ? 'custom'
            : findPresetOptionId(curW, curH, project.preset);
          const isLocked = project.aspectRatioLocked ?? true;
          const curScaling = project.scalingMode || 'fit_letterbox';
          const aspectLabel = formatAspectRatioLabel(curW, curH);

          const commitDimensions = (rawW: number, rawH: number, overridePreset?: 'custom') => {
            const clampedW = normalizeEvenDimension(rawW, 256);
            const clampedH = normalizeEvenDimension(rawH, 256);
            setWidthDraft(String(clampedW));
            setHeightDraft(String(clampedH));
            void updateProjectResolution({
              width: clampedW,
              height: clampedH,
              preset: overridePreset,
            });
          };

          const handleBlurWidth = () => {
            const parsed = Number(widthDraft);
            const nextW = normalizeEvenDimension(Number.isFinite(parsed) && parsed > 0 ? parsed : curW, 256);
            let nextH = curH;
            if (isLocked && curW > 0 && curH > 0) {
              nextH = normalizeEvenDimension(Math.round(nextW * (curH / curW)), 256);
            }
            setIsCustomPresetSelected(true);
            commitDimensions(nextW, nextH, 'custom');
          };

          const handleBlurHeight = () => {
            const parsed = Number(heightDraft);
            const nextH = normalizeEvenDimension(Number.isFinite(parsed) && parsed > 0 ? parsed : curH, 256);
            let nextW = curW;
            if (isLocked && curW > 0 && curH > 0) {
              nextW = normalizeEvenDimension(Math.round(nextH * (curW / curH)), 256);
            }
            setIsCustomPresetSelected(true);
            commitDimensions(nextW, nextH, 'custom');
          };

          const handleSwapOrientation = () => {
            const nextW = curH;
            const nextH = curW;
            const isMatched = RESOLUTION_PRESET_OPTIONS.some(
              (o) => o.width === nextW && o.height === nextH
            );
            setIsCustomPresetSelected(!isMatched);
            void updateProjectResolution({
              width: nextW,
              height: nextH,
            });
          };

          return (
            <div className="flex-1 p-5 space-y-4 overflow-y-auto text-xs min-h-0">
              {/* Project Resolution Preset & Visual Preview */}
              <div className="p-4 rounded-lg bg-[#0D0E11] border border-[#222630] space-y-4">
                <div className="flex items-start justify-between gap-4">
                  <div className="space-y-1">
                    <h3 className="font-bold text-[#F0F3F8] flex items-center gap-1.5">
                      <Maximize2 size={14} className="text-[#38BDF8]" />
                      <span>Project Canvas & Aspect Ratio</span>
                    </h3>
                    <p className="text-[11px] text-[#64748B] leading-relaxed">
                      Configure timeline resolution, mobile & social aspect ratios (9:16 Reels / Shorts / TikTok, 4:5, 3:4, 2:3, phone screens), or custom even-aligned dimensions.
                    </p>
                  </div>

                  {/* Mini Aspect Preview Box */}
                  <div className="shrink-0 flex flex-col items-center gap-1 px-3 py-2 rounded-lg bg-[#14161B] border border-[#222630]">
                    <div className="w-12 h-12 flex items-center justify-center">
                      <div
                        style={{
                          aspectRatio: `${curW} / ${curH}`,
                          width: curW >= curH ? '44px' : undefined,
                          height: curH > curW ? '44px' : undefined,
                        }}
                        className={`max-w-full max-h-full rounded-[3px] border border-[#38BDF8]/70 bg-[#38BDF8]/15 flex items-center justify-center font-mono font-bold text-[#38BDF8] leading-none whitespace-nowrap ${
                          aspectLabel.length > 4 ? 'text-[6.5px] tracking-tighter' : 'text-[8px]'
                        }`}
                      >
                        {aspectLabel}
                      </div>
                    </div>
                    <span className="text-[10px] font-mono text-[#94A3B8]">
                      {curW}×{curH}
                    </span>
                  </div>
                </div>

                {/* Preset Dropdown */}
                <div className="space-y-1.5">
                  <label className="block text-[11px] text-[#8A92A6] font-medium">
                    Resolution Preset
                  </label>
                  <select
                    value={selectedPresetId}
                    onChange={(e) => {
                      const val = e.target.value;
                      if (val === 'custom') {
                        setIsCustomPresetSelected(true);
                        void updateProjectResolution({
                          width: curW,
                          height: curH,
                          preset: 'custom',
                        });
                        return;
                      }
                      const chosen = RESOLUTION_PRESET_OPTIONS.find((o) => o.id === val);
                      if (chosen) {
                        setIsCustomPresetSelected(false);
                        void updateProjectResolution({
                          width: chosen.width,
                          height: chosen.height,
                          preset: chosen.preset,
                        });
                      }
                    }}
                    className="w-full px-3 py-2 bg-[#14161B] border border-[#222630] rounded-md text-xs font-mono text-[#F0F3F8] focus:outline-none focus:border-[#38BDF8]/50 cursor-pointer"
                  >
                    {RESOLUTION_PRESET_GROUPS.map((group) => (
                      <optgroup key={group.category} label={group.label} className="bg-[#0D0E11] text-[#94A3B8]">
                        {RESOLUTION_PRESET_OPTIONS.filter((opt) => opt.category === group.category).map((opt) => (
                          <option key={opt.id} value={opt.id} className="bg-[#14161B] text-[#F0F3F8]">
                            {opt.label}
                          </option>
                        ))}
                      </optgroup>
                    ))}
                    <option value="custom" className="bg-[#14161B] text-[#F0F3F8]">
                      Custom (Manual Width × Height)...
                    </option>
                  </select>
                </div>

                {/* Width / Swap / Height / Lock Row */}
                <div className="grid grid-cols-[1fr_auto_1fr_auto] items-end gap-2.5">
                  <div>
                    <label className="block text-[10px] text-[#8A92A6] font-medium mb-1">
                      Width (px, even ≥ 256)
                    </label>
                    <input
                      type="number"
                      min={256}
                      max={8192}
                      step={2}
                      value={widthDraft}
                      disabled={selectedPresetId !== 'custom'}
                      onChange={(e) => setWidthDraft(e.target.value)}
                      onBlur={handleBlurWidth}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          (e.target as HTMLInputElement).blur();
                        }
                      }}
                      className={`w-full px-3 py-2 rounded-md text-xs font-mono border outline-none transition-colors ${
                        selectedPresetId === 'custom'
                          ? 'bg-[#14161B] border-[#222630] focus:border-[#38BDF8] text-[#F0F3F8]'
                          : 'bg-[#101217] border-[#1D212B] text-[#64748B] cursor-not-allowed'
                      }`}
                    />
                  </div>

                  <button
                    type="button"
                    onClick={handleSwapOrientation}
                    className="px-2.5 py-2 rounded-md bg-[#181B22] hover:bg-[#222630] text-[#CBD5E1] hover:text-[#38BDF8] border border-[#2A2E3B] transition-colors flex items-center gap-1 cursor-pointer"
                    title="Swap Orientation (⇄)"
                  >
                    <RefreshCw size={14} />
                  </button>

                  <div>
                    <label className="block text-[10px] text-[#8A92A6] font-medium mb-1">
                      Height (px, even ≥ 256)
                    </label>
                    <input
                      type="number"
                      min={256}
                      max={8192}
                      step={2}
                      value={heightDraft}
                      disabled={selectedPresetId !== 'custom'}
                      onChange={(e) => setHeightDraft(e.target.value)}
                      onBlur={handleBlurHeight}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          (e.target as HTMLInputElement).blur();
                        }
                      }}
                      className={`w-full px-3 py-2 rounded-md text-xs font-mono border outline-none transition-colors ${
                        selectedPresetId === 'custom'
                          ? 'bg-[#14161B] border-[#222630] focus:border-[#38BDF8] text-[#F0F3F8]'
                          : 'bg-[#101217] border-[#1D212B] text-[#64748B] cursor-not-allowed'
                      }`}
                    />
                  </div>

                  <button
                    type="button"
                    onClick={() =>
                      void updateProjectResolution({
                        width: curW,
                        height: curH,
                        aspectRatioLocked: !isLocked,
                      })
                    }
                    className={`px-2.5 py-2 rounded-md border transition-colors cursor-pointer flex items-center gap-1 ${
                      isLocked
                        ? 'bg-[#38BDF8]/15 text-[#38BDF8] border-[#38BDF8]/40'
                        : 'bg-[#181B22] text-[#64748B] border-[#2A2E3B] hover:text-[#F0F3F8]'
                    }`}
                    title={isLocked ? 'Proportional aspect lock enabled' : 'Proportional aspect lock disabled'}
                  >
                    {isLocked ? <Lock size={14} /> : <Unlock size={14} />}
                  </button>
                </div>

                {selectedPresetId !== 'custom' && (
                  <p className="text-[10px] text-[#64748B]">
                    Select <span className="text-[#CBD5E1] font-medium">Custom</span> in the preset list to edit width and height manually, or click{' '}
                    <span className="text-[#38BDF8] font-medium">⇄</span> to swap Landscape ↔ Vertical.
                  </p>
                )}
              </div>

              {/* Clip Scaling Mode */}
              <div className="p-4 rounded-lg bg-[#0D0E11] border border-[#222630] space-y-2.5">
                <label className="block text-xs font-bold text-[#F0F3F8]">
                  Clip Scaling
                </label>
                <select
                  value={curScaling}
                  onChange={(e) =>
                    void updateProjectResolution({
                      width: curW,
                      height: curH,
                      scalingMode: e.target.value as ScalingMode,
                    })
                  }
                  className="w-full px-3 py-2 bg-[#14161B] border border-[#222630] rounded-md text-xs text-[#F0F3F8] focus:outline-none focus:border-[#38BDF8]/50 cursor-pointer"
                >
                  {SCALING_MODE_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
                <p className="text-[11px] text-[#64748B]">
                  {SCALING_MODE_OPTIONS.find((o) => o.value === curScaling)?.description}
                </p>
              </div>
            </div>
          );
        })() : activeTab === 'shortcuts' ? (
          <div className="flex-1 flex flex-col overflow-hidden p-5 gap-3.5 min-h-0">
            {/* Search and Category Filter Toolbar */}
            <div className="flex items-center justify-between gap-3 shrink-0">
              <div className="relative flex-1">
                <Search
                  size={14}
                  className="absolute left-3 top-1/2 -translate-y-1/2 text-[#64748B]"
                />
                <input
                  type="text"
                  placeholder="Search actions or keys..."
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  className="w-full bg-[#0D0E11] border border-[#222630] rounded-lg pl-9 pr-3 py-1.5 text-xs text-[#F0F3F8] placeholder-[#525D73] outline-none focus:border-[#38BDF8]/60"
                />
              </div>

              {/* Category Pills */}
              <div className="flex items-center gap-1 bg-[#0D0E11] p-1 rounded-lg border border-[#222630] shrink-0">
                {CATEGORIES.map((cat) => (
                  <button
                    key={cat}
                    onClick={() => setSelectedCat(cat)}
                    className={`px-2.5 py-1 rounded text-[11px] font-medium transition-colors cursor-pointer ${
                      selectedCat === cat
                        ? 'bg-[#1E222D] text-[#38BDF8] font-bold shadow-xs'
                        : 'text-[#8A92A6] hover:text-[#F0F3F8]'
                    }`}
                  >
                    {cat}
                  </button>
                ))}
              </div>

              {/* Reset to Defaults Button */}
              <button
                onClick={resetDefaults}
                className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-[#222630] bg-[#0D0E11] text-[11px] font-mono text-[#8A92A6] hover:text-[#38BDF8] hover:border-[#38BDF8]/40 cursor-pointer transition-colors shrink-0"
                title="Restore default shortcut keys"
              >
                <RotateCcw size={12} />
                <span>Reset to Defaults</span>
              </button>
            </div>

            {/* Notification Banner */}
            {recordedNotice && (
              <div className="flex items-center gap-2 p-2 rounded-lg bg-[#10B981]/15 text-[#10B981] border border-[#10B981]/30 text-xs font-mono animate-in fade-in">
                <Check size={14} />
                <span>{recordedNotice}</span>
              </div>
            )}

            {/* Shortcuts Table */}
            <div className="flex-1 overflow-y-auto border border-[#222630] rounded-lg bg-[#0C0E12] divide-y divide-[#1C202B]">
              {filteredShortcuts.map((action) => {
                const currentKey = shortcuts[action.id] || action.defaultKey;
                const isRecordingThis = recordingActionId === action.id;

                return (
                  <div
                    key={action.id}
                    className="flex items-center justify-between px-4 py-2.5 hover:bg-[#141720]/60 transition-colors"
                  >
                    <div className="flex flex-col gap-0.5 max-w-[60%]">
                      <div className="flex items-center gap-2">
                        <span className="text-xs font-bold text-[#F0F3F8]">{action.label}</span>
                        <span className="text-[10px] font-mono px-1.5 py-0.2 rounded bg-[#181B22] text-[#64748B] border border-[#222630]">
                          {action.category}
                        </span>
                      </div>
                      <span className="text-[11px] text-[#64748B] truncate">
                        {action.description}
                      </span>
                    </div>

                    <div className="flex items-center gap-2">
                      {isRecordingThis ? (
                        <div className="flex items-center gap-1.5 px-3 py-1 rounded-md bg-[#EF4444]/20 border border-red-500 text-red-400 text-xs font-mono font-bold animate-pulse">
                          <span>Press key combo...</span>
                          <button
                            onClick={stopRecording}
                            className="text-white hover:text-red-200 ml-1 text-[10px]"
                          >
                            (Esc)
                          </button>
                        </div>
                      ) : (
                        <div className="flex items-center gap-2">
                          <kbd className="px-2.5 py-1 rounded-md bg-[#1B1E27] border border-[#2B3040] text-[#38BDF8] font-mono text-xs font-bold shadow-xs">
                            {currentKey}
                          </kbd>
                          <button
                            onClick={() => startRecording(action.id)}
                            className="px-2.5 py-1 rounded-md bg-[#181B22] hover:bg-[#222630] border border-[#222630] text-[11px] text-[#8A92A6] hover:text-[#F0F3F8] transition-colors cursor-pointer"
                          >
                            Record Key
                          </button>
                        </div>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        ) : activeTab === 'audio' ? (
          <div className="flex-1 p-5 space-y-4 overflow-y-auto text-xs min-h-0">
            {/* Microphone Input Device Configuration */}
            <div className="p-4 rounded-lg bg-[#0D0E11] border border-[#222630] space-y-3">
              <div className="flex items-center justify-between">
                <div>
                  <h3 className="font-bold text-[#F0F3F8] flex items-center gap-2">
                    <Mic size={14} className="text-[#38BDF8]" />
                    <span>Microphone Input Device</span>
                  </h3>
                  <p className="text-[11px] text-[#8A92A6] mt-0.5 leading-relaxed">
                    Select the audio input source for direct voiceover and live mic recording.
                  </p>
                </div>
                <button
                  onClick={() => fetchAudioInputDevices()}
                  className="p-1.5 rounded bg-[#181B22] hover:bg-[#222630] text-[#8A92A6] hover:text-[#38BDF8] transition-colors cursor-pointer"
                  title="Refresh Audio Device List"
                >
                  <RefreshCw size={13} />
                </button>
              </div>

              <div className="space-y-1.5 pt-1">
                <select
                  value={voiceoverSelectedDeviceId || 'default'}
                  onChange={(e) => setVoiceoverSelectedDeviceId(e.target.value)}
                  className="w-full px-3 py-2 bg-[#14161B] border border-[#222630] rounded-md text-xs text-[#F0F3F8] focus:outline-none focus:border-[#38BDF8]/50"
                >
                  <option value="default">Default System Microphone</option>
                  {(availableAudioDevices || [])
                    .filter((d) => d.id !== 'default')
                    .map((d) => (
                      <option key={d.id} value={d.id}>
                        {d.name} ({d.channels || 2} ch)
                      </option>
                    ))}
                </select>
              </div>

              {/* Live Input Level Test Meter */}
              <div className="p-3 rounded bg-[#14161B] border border-[#222630] space-y-1.5">
                <div className="flex items-center justify-between text-[11px]">
                  <span className="text-[#8A92A6] flex items-center gap-1.5">
                    <Volume2 size={12} className="text-[#10B981]" />
                    <span>Live Input Level Test</span>
                  </span>
                  <span className="font-mono text-[10px] text-[#10B981]">
                    {testLevel > 0.01 ? `${(20 * Math.log10(testLevel)).toFixed(1)} dBFS` : '-∞ dBFS'}
                  </span>
                </div>
                <div className="w-full h-2 bg-[#0D0E11] rounded overflow-hidden relative">
                  <div
                    style={{ width: `${Math.min(100, Math.max(0, testLevel * 100))}%` }}
                    className={`h-full transition-all duration-75 ${
                      testLevel > 0.8 ? 'bg-red-500' : testLevel > 0.5 ? 'bg-amber-400' : 'bg-[#10B981]'
                    }`}
                  />
                </div>
                <span className="text-[10px] text-[#525D73]">
                  Speak into your microphone to verify hardware input sensitivity.
                </span>
              </div>
            </div>

            {/* Recording Behavior Preferences */}
            <div className="p-4 rounded-lg bg-[#0D0E11] border border-[#222630] space-y-3">
              <h3 className="font-bold text-[#F0F3F8]">Recording Options</h3>

              <div className="flex items-center justify-between py-1 border-b border-[#1C202B]">
                <div>
                  <span className="font-semibold text-[#F0F3F8] block">Mute Timeline Audio During Recording</span>
                  <span className="text-[10px] text-[#64748B]">
                    Prevents feedback, acoustic bleed, and echo when recording without studio headphones.
                  </span>
                </div>
                <label className="relative inline-flex items-center cursor-pointer shrink-0">
                  <input
                    type="checkbox"
                    checked={voiceoverMuteTimeline}
                    onChange={(e) => setVoiceoverMuteTimeline(e.target.checked)}
                    className="sr-only peer"
                  />
                  <div className="w-8 h-4 bg-[#222630] peer-focus:outline-none rounded-full peer peer-checked:after:translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:border-gray-300 after:border after:rounded-full after:h-3 after:w-3.5 after:transition-all peer-checked:bg-[#38BDF8]"></div>
                </label>
              </div>

              <div className="flex items-center justify-between py-1">
                <div>
                  <span className="font-semibold text-[#F0F3F8] block">3-Second Countdown Before Recording</span>
                  <span className="text-[10px] text-[#64748B]">
                    Provide a visual 3-2-1 cue before arming recording track.
                  </span>
                </div>
                <label className="relative inline-flex items-center cursor-pointer shrink-0">
                  <input
                    type="checkbox"
                    checked={voiceoverUseCountdown}
                    onChange={(e) => setVoiceoverUseCountdown(e.target.checked)}
                    className="sr-only peer"
                  />
                  <div className="w-8 h-4 bg-[#222630] peer-focus:outline-none rounded-full peer peer-checked:after:translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:border-gray-300 after:border after:rounded-full after:h-3 after:w-3.5 after:transition-all peer-checked:bg-[#38BDF8]"></div>
                </label>
              </div>
            </div>

            {/* Storage and Format Specifications */}
            <div className="p-3.5 rounded-lg bg-[#0D0E11] border border-[#222630] space-y-1.5">
              <span className="font-bold text-[#F0F3F8]">Audio Capture Specifications</span>
              <p className="text-[11px] text-[#64748B] leading-relaxed">
                Recordings are captured in uncompressed 48.0 kHz 16-bit PCM RIFF WAV format and saved to{' '}
                <code className="text-white bg-[#1A1D24] px-1 py-0.5 rounded font-mono">
                  %LOCALAPPDATA%/idts-video-editor/recordings/
                </code>.
              </p>
            </div>
          </div>
        ) : activeTab === 'media' ? (
          <div className="flex-1 p-5 space-y-4 overflow-y-auto text-xs min-h-0">
            {/* Auto Proxy Generation */}
            <div className="p-4 rounded-lg bg-[#0D0E11] border border-[#222630] space-y-3">
              <div className="flex items-start justify-between gap-4">
                <div>
                  <h3 className="font-bold text-[#F0F3F8] flex items-center gap-2">
                    <Zap size={14} className="text-[#38BDF8]" />
                    <span>Automatic Proxy Generation</span>
                  </h3>
                  <p className="text-[11px] text-[#8A92A6] mt-1 leading-relaxed">
                    Automatically transcode 4K, 5.7K, and high-bitrate media files into fast-decoding lightweight editing proxies immediately upon import.
                  </p>
                </div>
                <label className="relative inline-flex items-center cursor-pointer shrink-0">
                  <input
                    type="checkbox"
                    checked={autoGenerateProxies}
                    onChange={(e) => setAutoGenerateProxies(e.target.checked)}
                    className="sr-only peer"
                  />
                  <div className="w-9 h-5 bg-[#222630] peer-focus:outline-none rounded-full peer peer-checked:after:translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:border-gray-300 after:border after:rounded-full after:h-4 after:w-4 after:transition-all peer-checked:bg-[#38BDF8]"></div>
                </label>
              </div>
            </div>

            {/* Proxy Resolution & Codec Configuration */}
            <div className="p-4 rounded-lg bg-[#0D0E11] border border-[#222630] space-y-4">
              <h3 className="font-bold text-[#F0F3F8]">Transcoding Specifications</h3>

              <div className="grid grid-cols-2 gap-4">
                {/* Resolution */}
                <div>
                  <label className="block text-[11px] text-[#8A92A6] font-medium mb-1.5">
                    Proxy Resolution
                  </label>
                  <select
                    value={proxyResolution}
                    onChange={(e) => setProxyResolution(e.target.value)}
                    className="w-full px-3 py-2 bg-[#14161B] border border-[#222630] rounded-md text-xs text-[#F0F3F8] focus:outline-none focus:border-[#38BDF8]/50"
                  >
                    <option value="720p">720p (1280x720) - Standard (Recommended)</option>
                    <option value="540p">540p (960x540) - Low Bitrate</option>
                    <option value="360p">360p (640x360) - Lightweight Multi-Cam</option>
                  </select>
                  <span className="text-[10px] text-[#64748B] block mt-1">
                    Lower resolutions optimize seek performance for 4+ simultaneous camera angles.
                  </span>
                </div>

                {/* Codec */}
                <div>
                  <label className="block text-[11px] text-[#8A92A6] font-medium mb-1.5">
                    Video Transcoding Codec
                  </label>
                  <select
                    value={proxyCodec}
                    onChange={(e) => setProxyCodec(e.target.value)}
                    className="w-full px-3 py-2 bg-[#14161B] border border-[#222630] rounded-md text-xs text-[#F0F3F8] focus:outline-none focus:border-[#38BDF8]/50"
                  >
                    <option value="h264_nvenc">NVIDIA NVENC (GPU Hardware Accelerated)</option>
                    <option value="libx264">libx264 (CPU Ultrafast Fallback)</option>
                  </select>
                  <span className="text-[10px] text-[#64748B] block mt-1">
                    GPU acceleration renders proxies up to 10x faster than real-time.
                  </span>
                </div>
              </div>
            </div>

            {/* Cache Location Notice */}
            <div className="p-3.5 rounded-lg bg-[#0D0E11] border border-[#222630] space-y-1.5">
              <span className="font-bold text-[#F0F3F8]">Proxy Storage Cache</span>
              <p className="text-[11px] text-[#64748B] leading-relaxed">
                Generated proxy MP4 files are cached locally in{' '}
                <code className="text-white bg-[#1A1D24] px-1 py-0.5 rounded font-mono">
                  %LOCALAPPDATA%/idts-video-editor/proxies/
                </code>.
                You can delete individual proxies anytime from the Media Pool context menu.
              </p>
            </div>
          </div>
        ) : (
          <div className="flex-1 p-5 space-y-4 overflow-y-auto text-xs min-h-0">
            <div className="p-3.5 rounded-lg bg-[#0D0E11] border border-[#222630] space-y-2">
              <span className="font-bold text-[#F0F3F8] flex items-center gap-1.5">
                <Sparkles size={14} className="text-[#38BDF8]" />
                <span>idts Project File Association</span>
              </span>
              <p className="text-[11px] text-[#64748B] leading-relaxed">
                Projects are saved in native <code className="text-[#38BDF8]">.idts</code> format, storing timeline tracks, synchronized camera offsets, clip trim boundaries, color adjustments, and media pool bins.
              </p>
            </div>

            <div className="p-3.5 rounded-lg bg-[#0D0E11] border border-[#222630] space-y-2">
              <span className="font-bold text-[#F0F3F8]">Preferences Storage</span>
              <p className="text-[11px] text-[#64748B] leading-relaxed">
                Keyboard shortcuts and settings are persisted locally in{' '}
                <code className="text-white bg-[#1A1D24] px-1 py-0.5 rounded font-mono">
                  %APPDATA%/idts-video-editor/preferences.json
                </code>.
              </p>
            </div>
          </div>
        )}

        {/* Footer */}
        <div className="px-5 py-3 border-t border-[#222630] bg-[#101217] flex items-center justify-between text-xs text-[#64748B] shrink-0">
          <span className="flex items-center gap-1 font-mono text-[11px]">
            <Info size={13} className="text-[#38BDF8]" />
            Changes are automatically saved to disk
          </span>
          <button
            onClick={closeSettingsModal}
            className="px-4 py-1.5 rounded-md bg-[#38BDF8] hover:bg-[#3bf1ff] text-[#0D0E11] font-bold transition-all cursor-pointer shadow-[0_0_10px_rgba(56, 189, 248,0.3)]"
          >
            Done
          </button>
        </div>
      </div>
    </div>
  );
};
