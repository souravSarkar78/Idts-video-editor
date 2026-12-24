import React, { useEffect } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { Header } from './components/Header/Header';
import { MediaPool } from './components/MediaPool/MediaPool';
import { ProgramMonitor } from './components/Preview/ProgramMonitor';
import { Inspector } from './components/Inspector/Inspector';
import { Timeline } from './components/Timeline/Timeline';
import { SyncModal } from './components/SyncModal/SyncModal';
import { ExportModal } from './components/ExportModal/ExportModal';
import { SettingsModal } from './components/SettingsModal/SettingsModal';
import { SilenceModal } from './components/SilenceModal/SilenceModal';
import { AutoCaptionModal } from './components/AutoCaption/AutoCaptionModal';
import { VoiceoverModal } from './components/Voiceover/VoiceoverModal';
import { NoiseProfileModal } from './components/Audio/NoiseProfileModal';
import { AdvancedAudioModal } from './components/Audio/AdvancedAudioModal';
import { ResolutionMismatchModal } from './components/ProjectResolution/ResolutionMismatchModal';
import { TimelineAudioPlayer } from './components/Audio/TimelineAudioPlayer';
import { StudioTooltipOverlay } from './components/StudioTooltipOverlay';
import { ErrorBoundary } from './components/ErrorBoundary/ErrorBoundary';
import { Film, Music, Video, Sparkles, ChevronLeft, ChevronRight, AlertCircle, CheckCircle2, Info, X, RefreshCw } from 'lucide-react';
import { useTimelineStore, updateAppTitle, isTauri } from './store/timelineStore';
import { useShortcutStore, normalizeKeyEvent } from './store/shortcutStore';
import { getFilePoster, getNearestCachedFrame, resolveLocalAssetSrc } from './utils/frameCacheService';
import { unlockAudioContext } from './utils/audioMastering';

export const App: React.FC = () => {
  const {
    togglePlayPause,
    stepFrames,
    splitClipAtPlayhead,
    trimLeftAtPlayhead,
    trimRightAtPlayhead,
    deleteClip,
    deleteSelectedClips,
    rippleDeleteClip,
    toggleSnapping,
    toggleRippleMode,
    toggleTimelineCursorMode,
    initProxyEventListener,
    initStabilizationEventListener,
    initIngestEventListener,
    initWaveformEventListener,
    undo,
    redo,
    saveProject,
    switchMulticamAngle,
    isPlaying,
    selectedClipId,
    selectedClipIds,
    project,
    activeDragAsset,
    activeDragTransition,
    isDirty,
    currentProjectPath,
    timelineHeightPct,
    mediaPoolWidthPx,
    inspectorWidthPx,
    isMediaPoolCollapsed,
    isInspectorCollapsed,
    setTimelineHeightPct,
    setMediaPoolWidthPx,
    setInspectorWidthPx,
    toggleMediaPoolCollapsed,
    toggleInspectorCollapsed,
    recoverySnapshot,
    checkCrashRecovery,
    restoreCrashSnapshot,
    discardCrashSnapshot,
    initAutoSaveWorker,
    appToast,
    dismissToast,
  } = useTimelineStore(
    useShallow((state) => ({
      togglePlayPause: state.togglePlayPause,
      stepFrames: state.stepFrames,
      splitClipAtPlayhead: state.splitClipAtPlayhead,
      trimLeftAtPlayhead: state.trimLeftAtPlayhead,
      trimRightAtPlayhead: state.trimRightAtPlayhead,
      deleteClip: state.deleteClip,
      deleteSelectedClips: state.deleteSelectedClips,
      rippleDeleteClip: state.rippleDeleteClip,
      toggleSnapping: state.toggleSnapping,
      toggleRippleMode: state.toggleRippleMode,
      toggleTimelineCursorMode: state.toggleTimelineCursorMode,
      initProxyEventListener: state.initProxyEventListener,
      initStabilizationEventListener: state.initStabilizationEventListener,
      initIngestEventListener: state.initIngestEventListener,
      initWaveformEventListener: state.initWaveformEventListener,
      undo: state.undo,
      redo: state.redo,
      saveProject: state.saveProject,
      switchMulticamAngle: state.switchMulticamAngle,
      isPlaying: state.isPlaying,
      selectedClipId: state.selectedClipId,
      selectedClipIds: state.selectedClipIds,
      project: state.project,
      activeDragAsset: state.activeDragAsset,
      activeDragTransition: state.activeDragTransition,
      isDirty: state.isDirty,
      currentProjectPath: state.currentProjectPath,
      timelineHeightPct: state.timelineHeightPct,
      mediaPoolWidthPx: state.mediaPoolWidthPx,
      inspectorWidthPx: state.inspectorWidthPx,
      isMediaPoolCollapsed: state.isMediaPoolCollapsed,
      isInspectorCollapsed: state.isInspectorCollapsed,
      setTimelineHeightPct: state.setTimelineHeightPct,
      setMediaPoolWidthPx: state.setMediaPoolWidthPx,
      setInspectorWidthPx: state.setInspectorWidthPx,
      toggleMediaPoolCollapsed: state.toggleMediaPoolCollapsed,
      toggleInspectorCollapsed: state.toggleInspectorCollapsed,
      recoverySnapshot: state.recoverySnapshot,
      checkCrashRecovery: state.checkCrashRecovery,
      restoreCrashSnapshot: state.restoreCrashSnapshot,
      discardCrashSnapshot: state.discardCrashSnapshot,
      initAutoSaveWorker: state.initAutoSaveWorker,
      appToast: state.appToast,
      dismissToast: state.dismissToast,
    }))
  );

  const mainContainerRef = React.useRef<HTMLElement>(null);

  // Splitter Handlers: Vertical Workspace Resizing (Upper Stage vs Timeline)
  const handleTimelineResizeStart = (e: React.MouseEvent) => {
    e.preventDefault();
    const startY = e.clientY;
    const startPct = timelineHeightPct;
    const mainHeight = mainContainerRef.current?.clientHeight || window.innerHeight;

    const onMouseMove = (moveEvent: MouseEvent) => {
      const deltaY = moveEvent.clientY - startY;
      const deltaPct = (deltaY / mainHeight) * 100;
      // Dragging down decreases timeline height; dragging up increases timeline height
      const newPct = Math.max(15, Math.min(80, startPct - deltaPct));
      setTimelineHeightPct(newPct);
    };

    const onMouseUp = () => {
      window.removeEventListener('mousemove', onMouseMove);
      window.removeEventListener('mouseup', onMouseUp);
    };

    window.addEventListener('mousemove', onMouseMove);
    window.addEventListener('mouseup', onMouseUp);
  };

  // Splitter Handlers: Media Pool Width Resizing
  const handleMediaPoolResizeStart = (e: React.MouseEvent) => {
    e.preventDefault();
    const startX = e.clientX;
    const startWidth = mediaPoolWidthPx;

    const onMouseMove = (moveEvent: MouseEvent) => {
      const deltaX = moveEvent.clientX - startX;
      const newWidth = Math.max(200, Math.min(850, startWidth + deltaX));
      setMediaPoolWidthPx(newWidth);
    };

    const onMouseUp = () => {
      window.removeEventListener('mousemove', onMouseMove);
      window.removeEventListener('mouseup', onMouseUp);
    };

    window.addEventListener('mousemove', onMouseMove);
    window.addEventListener('mouseup', onMouseUp);
  };

  // Splitter Handlers: Inspector Width Resizing
  const handleInspectorResizeStart = (e: React.MouseEvent) => {
    e.preventDefault();
    const startX = e.clientX;
    const startWidth = inspectorWidthPx;

    const onMouseMove = (moveEvent: MouseEvent) => {
      // Dragging left increases inspector width; dragging right decreases inspector width
      const deltaX = startX - moveEvent.clientX;
      const newWidth = Math.max(220, Math.min(650, startWidth + deltaX));
      setInspectorWidthPx(newWidth);
    };

    const onMouseUp = () => {
      window.removeEventListener('mousemove', onMouseMove);
      window.removeEventListener('mouseup', onMouseUp);
    };

    window.addEventListener('mousemove', onMouseMove);
    window.addEventListener('mouseup', onMouseUp);
  };

  const { loadPreferences } = useShortcutStore();

  // Load preferences, initialize crash recovery, proxy listener and autosave background worker
  useEffect(() => {
    loadPreferences();
    initProxyEventListener();
    initStabilizationEventListener();
    initIngestEventListener();
    initWaveformEventListener();
    checkCrashRecovery();
    const cleanupAutosave = initAutoSaveWorker();

    const handleBeforeUnload = () => {
      if (isTauri) {
        import('@tauri-apps/api/core').then(({ invoke }) => {
          invoke('mark_clean_exit').catch(() => {});
          invoke('kill_all_sidecar_processes').catch(() => {});
        }).catch(() => {});
      }
    };
    window.addEventListener('beforeunload', handleBeforeUnload);

    let unlistenDragDrop: (() => void) | null = null;
    let isDisposed = false;
    if (isTauri) {
      import('@tauri-apps/api/webview')
        .then(({ getCurrentWebview }) =>
          getCurrentWebview().onDragDropEvent((event) => {
            if (event.payload.type === 'drop' && event.payload.paths?.length) {
              const supportedExts = /\.(mp4|mov|mkv|avi|webm|m4v|wav|mp3|aac|m4a|flac|ogg)$/i;
              const mediaPaths = event.payload.paths.filter((p) => supportedExts.test(p));
              if (mediaPaths.length > 0) {
                useTimelineStore.getState().importMediaBatch(mediaPaths);
              }
            }
          })
        )
        .then((unlisten) => {
          if (isDisposed) {
            unlisten();
          } else {
            unlistenDragDrop = unlisten;
          }
        })
        .catch(() => {});
    }

    return () => {
      isDisposed = true;
      if (unlistenDragDrop) unlistenDragDrop();
      cleanupAutosave();
      window.removeEventListener('beforeunload', handleBeforeUnload);
    };
  }, []);

  // Keep native window title and document title dynamically synced with project name, path, and dirty state
  useEffect(() => {
    updateAppTitle(project.name || 'Untitled Project', isDirty, currentProjectPath);
  }, [project.name, isDirty, currentProjectPath]);

  // Ensure Web Audio context is seamlessly unlocked on first user gesture
  useEffect(() => {
    const unlock = () => {
      unlockAudioContext();
    };
    window.addEventListener('pointerdown', unlock);
    window.addEventListener('keydown', unlock);
    return () => {
      window.removeEventListener('pointerdown', unlock);
      window.removeEventListener('keydown', unlock);
    };
  }, []);

  // Centralized Global Keyboard Shortcuts Engine
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      // Ignore key repeats
      if (e.repeat) return;

      // Ignore if user is currently recording a new shortcut key in Settings
      if (useShortcutStore.getState().recordingActionId) {
        return;
      }

      // Global Spacebar Play/Pause Hotkey Sanitization
      if (e.code === 'Space' || e.key === ' ') {
        const active = (document.activeElement || e.target) as HTMLElement | null;
        const isEditable = Boolean(
          active &&
          (['INPUT', 'TEXTAREA', 'SELECT'].includes(active.tagName) || active.isContentEditable)
        );

        // If the user is actively typing in a text/input field, allow default spacebar behavior
        if (isEditable) {
          return;
        }

        // For all other UI elements (settings modals, scrollable panels, sliders, buttons, dropdown menus, container divs):
        // Stop unwanted page/container scrolling or accidental button activation
        e.preventDefault();
        e.stopPropagation();

        if (active && active.tagName === 'BUTTON') {
          active.blur();
        }

        if (useTimelineStore.getState().isRecordingVoiceover) {
          useTimelineStore.getState().stopVoiceoverRecording();
          return;
        }

        if (useTimelineStore.getState().isAdvancedAudioModalOpen) {
          return;
        }

        togglePlayPause();
        return;
      }

      // Voiceover recording stop via Escape
      if (e.key === 'Escape' && useTimelineStore.getState().isRecordingVoiceover) {
        e.preventDefault();
        e.stopPropagation();
        useTimelineStore.getState().stopVoiceoverRecording();
        return;
      }

      // Ignore if user is currently typing in a text field (allow sliders/ranges/buttons)
      const target = (document.activeElement || e.target) as HTMLElement | null;
      const isTextInput = Boolean(
        target &&
        ((target.tagName === 'INPUT' && !['range', 'color', 'checkbox', 'radio', 'button'].includes((target as HTMLInputElement).type?.toLowerCase())) ||
          ['TEXTAREA', 'SELECT'].includes(target.tagName) ||
          target.isContentEditable)
      );
      if (isTextInput) {
        return;
      }

      // Fast path: If a transition is currently selected on timeline, Delete or Backspace removes it immediately
      if (e.key === 'Delete' || e.key === 'Backspace') {
        const { selectedTransitionId, removeTransition } = useTimelineStore.getState();
        if (selectedTransitionId) {
          e.preventDefault();
          e.stopPropagation();
          removeTransition(selectedTransitionId);
          return;
        }
      }

      // Ignore global timeline shortcuts if modal dialogs (like Noise Profile, Advanced Audio, or Sync Modal) are open
      const timelineState = useTimelineStore.getState();
      if (
        timelineState.isNoiseModalOpen ||
        timelineState.isSyncModalOpen ||
        timelineState.isAdvancedAudioModalOpen
      ) {
        return;
      }

      // Hotkey Reference & Shortcuts Modal (? or F1)
      if (e.key === '?' || (e.shiftKey && e.code === 'Slash') || e.key === 'F1') {
        e.preventDefault();
        useShortcutStore.getState().openSettingsModal();
        return;
      }

      const combo = normalizeKeyEvent(e);
      const shortcuts = useShortcutStore.getState().shortcuts;

      // Find if this combo matches an action in our shortcut map
      const matchedAction = Object.entries(shortcuts).find(
        ([_, key]) => key.toLowerCase() === combo.toLowerCase()
      )?.[0];

      if (matchedAction) {
        switch (matchedAction) {
          case 'play_pause':
            e.preventDefault();
            e.stopPropagation();
            if (target && target.tagName === 'BUTTON') target.blur();
            if (useTimelineStore.getState().isRecordingVoiceover) {
              useTimelineStore.getState().stopVoiceoverRecording();
              return;
            }
            togglePlayPause();
            return;
          case 'shuttle_reverse':
            e.preventDefault();
            stepFrames(-Math.round(project.fps || 30));
            return;
          case 'shuttle_pause':
            e.preventDefault();
            if (useTimelineStore.getState().isRecordingVoiceover) {
              useTimelineStore.getState().stopVoiceoverRecording();
              return;
            }
            if (isPlaying) togglePlayPause();
            return;
          case 'shuttle_forward':
            e.preventDefault();
            stepFrames(Math.round(project.fps || 30));
            return;
          case 'split_clip':
            e.preventDefault();
            splitClipAtPlayhead();
            return;
          case 'trim_left':
            e.preventDefault();
            trimLeftAtPlayhead();
            return;
          case 'trim_right':
            e.preventDefault();
            trimRightAtPlayhead();
            return;
          case 'delete_clip': {
            const {
              selectedTransitionId,
              removeTransition,
              selectedClipId: activeClipId,
              selectedClipIds: activeClipIds,
            } = useTimelineStore.getState();
            if (selectedTransitionId) {
              e.preventDefault();
              removeTransition(selectedTransitionId);
              return;
            }
            if (activeClipId || activeClipIds.length > 0) {
              e.preventDefault();
              deleteSelectedClips();
            }
            return;
          }
          case 'ripple_delete': {
            const { selectedClipId: activeClipId, selectedClipIds: activeClipIds } =
              useTimelineStore.getState();
            if (activeClipId || activeClipIds.length > 0) {
              e.preventDefault();
              rippleDeleteClip();
            }
            return;
          }
          case 'toggle_snapping':
            e.preventDefault();
            toggleSnapping();
            return;
          case 'ripple_mode':
            e.preventDefault();
            toggleRippleMode();
            return;
          case 'toggle_cursor_mode':
            e.preventDefault();
            toggleTimelineCursorMode();
            return;
          case 'undo':
            e.preventDefault();
            undo();
            return;
          case 'redo':
            e.preventDefault();
            redo();
            return;
          case 'save_project':
            e.preventDefault();
            saveProject();
            return;
          case 'multicam_angle_1':
            e.preventDefault();
            switchMulticamAngle(0);
            return;
          case 'multicam_angle_2':
            e.preventDefault();
            switchMulticamAngle(1);
            return;
          case 'multicam_angle_3':
            e.preventDefault();
            switchMulticamAngle(2);
            return;
          case 'multicam_angle_4':
            e.preventDefault();
            switchMulticamAngle(3);
            return;
          default:
            break;
        }
      }

      // Backspace fallback for selected timeline clips when not overridden by another shortcut
      if (e.key === 'Backspace' && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey) {
        const { selectedClipId: activeClipId, selectedClipIds: activeClipIds } =
          useTimelineStore.getState();
        if (activeClipId || activeClipIds.length > 0) {
          e.preventDefault();
          deleteSelectedClips();
          return;
        }
      }

      // Standard arrow navigation fallbacks
      if (e.code === 'ArrowLeft') {
        e.preventDefault();
        stepFrames(e.shiftKey ? -Math.round(project.fps || 30) : -1);
      } else if (e.code === 'ArrowRight') {
        e.preventDefault();
        stepFrames(e.shiftKey ? Math.round(project.fps || 30) : 1);
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [
    togglePlayPause,
    stepFrames,
    splitClipAtPlayhead,
    trimLeftAtPlayhead,
    trimRightAtPlayhead,
    deleteClip,
    deleteSelectedClips,
    rippleDeleteClip,
    toggleSnapping,
    toggleRippleMode,
    toggleTimelineCursorMode,
    undo,
    redo,
    saveProject,
    switchMulticamAngle,
    isPlaying,
    selectedClipId,
    selectedClipIds,
    project.fps,
  ]);

  return (
    <div className="flex flex-col h-screen w-screen overflow-hidden bg-[#0D0E11] text-[#F0F3F8]">
      {/* Top CapCut / Premiere Navigation Bar */}
      <Header />

      {/* Dirty-Exit Crash Recovery Alert Banner */}
      {recoverySnapshot && (
        <div className="bg-[#EF4444]/15 border-b border-[#EF4444]/40 px-4 py-2 flex items-center justify-between text-xs animate-in slide-in-from-top select-none z-40 shrink-0">
          <div className="flex items-center gap-2.5 text-[#FCA5A5]">
            <div className="p-1 rounded-full bg-red-500/20 text-red-400">
              <AlertCircle size={15} />
            </div>
            <div>
              <span className="font-bold text-white">Unsaved Session Recovered: </span>
              <span>
                Project &quot;{recoverySnapshot.projectName}&quot; was restored from an unexpected shutdown (
                {new Date(recoverySnapshot.timestamp).toLocaleTimeString()}).
              </span>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <button
              onClick={() => restoreCrashSnapshot()}
              className="px-3 py-1 rounded bg-[#38BDF8] hover:bg-[#3bf1ff] text-[#0D0E11] font-bold text-xs cursor-pointer transition-all shadow-[0_0_8px_rgba(56, 189, 248,0.3)] flex items-center gap-1.5"
            >
              <RefreshCw size={12} />
              <span>Restore Snapshot</span>
            </button>
            <button
              onClick={() => discardCrashSnapshot()}
              className="px-2.5 py-1 rounded bg-[#1C202B] hover:bg-[#282E3E] text-[#8A92A6] hover:text-[#F0F3F8] text-xs cursor-pointer transition-colors border border-[#2B3245]"
            >
              Discard
            </button>
          </div>
        </div>
      )}

      {/* Main Studio Body */}
      <main ref={mainContainerRef} className="flex-1 flex flex-col min-h-0 overflow-hidden">
        {/* Upper Studio Stage: Media Pool (Left), Program Monitor (Center), Inspector (Right) */}
        <section
          style={{ height: `${100 - timelineHeightPct}%`, minHeight: '180px' }}
          className="flex overflow-hidden"
        >
          {/* 1. Media Library / Assets & Bins Panel */}
          {isMediaPoolCollapsed ? (
            <div
              onClick={toggleMediaPoolCollapsed}
              className="w-8 shrink-0 bg-[#12141A] border-r border-[#222630] flex flex-col items-center py-2.5 select-none cursor-pointer hover:bg-[#181B22] transition-colors group z-10"
              title="Expand Media Pool (Click to show)"
            >
              <button
                onClick={(e) => {
                  e.stopPropagation();
                  toggleMediaPoolCollapsed();
                }}
                className="p-1 rounded bg-[#1C202B] hover:bg-[#38BDF8] text-[#8A92A6] hover:text-[#0D0E11] transition-all cursor-pointer"
                title="Expand Media Pool"
              >
                <ChevronRight size={13} />
              </button>
              <div className="mt-6 flex flex-col items-center gap-4 text-[#64748B] group-hover:text-[#F0F3F8] transition-colors">
                <span className="text-[10px] font-bold tracking-widest uppercase [writing-mode:vertical-lr] rotate-180">
                  Media Pool
                </span>
                <Film size={13} className="text-[#8A92A6] group-hover:text-[#38BDF8] transition-colors" />
              </div>
            </div>
          ) : (
            <>
              <div
                style={{ width: `${mediaPoolWidthPx}px` }}
                className="flex overflow-hidden shrink-0 relative"
              >
                <ErrorBoundary scoped sectionTitle="Media Pool">
                  <MediaPool />
                </ErrorBoundary>
              </div>

              {/* Splitter 1: Media Pool <-> Program Monitor */}
              <div
                onMouseDown={handleMediaPoolResizeStart}
                onDoubleClick={() => setMediaPoolWidthPx(400)}
                className="w-1.5 hover:w-2 bg-[#12141A] hover:bg-[#38BDF8]/40 active:bg-[#38BDF8] cursor-col-resize relative flex flex-col items-center justify-center transition-all group z-20 border-x border-[#222630] select-none shrink-0"
                title="Hold and drag to resize Media Pool (Double-click to reset)"
              >
                <button
                  onClick={(e) => {
                    e.stopPropagation();
                    toggleMediaPoolCollapsed();
                  }}
                  className="absolute top-2 -left-2 w-4 h-6 bg-[#181B22] hover:bg-[#38BDF8] text-[#8A92A6] hover:text-[#0D0E11] rounded border border-[#222630] flex items-center justify-center opacity-0 group-hover:opacity-100 transition-opacity shadow-md z-30 cursor-pointer"
                  title="Hide Media Pool (Maximize Monitor Space)"
                >
                  <ChevronLeft size={11} />
                </button>
                <div className="h-8 w-1 bg-[#374151] group-hover:bg-[#38BDF8] rounded-full transition-colors" />
              </div>
            </>
          )}

          {/* 2. Center Program Monitor Canvas (Single Player - Expands into all available space) */}
          <div className="flex-1 flex min-w-0 overflow-hidden">
            <ErrorBoundary scoped sectionTitle="Program Monitor">
              <ProgramMonitor />
            </ErrorBoundary>
          </div>

          {/* Splitter 2: Program Monitor <-> Inspector (Shown only when Inspector is expanded) */}
          {!isInspectorCollapsed && (
            <div
              onMouseDown={handleInspectorResizeStart}
              onDoubleClick={() => setInspectorWidthPx(300)}
              className="w-1.5 hover:w-2 bg-[#12141A] hover:bg-[#38BDF8]/40 active:bg-[#38BDF8] cursor-col-resize relative flex flex-col items-center justify-center transition-all group z-20 border-x border-[#222630] select-none shrink-0"
              title="Hold and drag to resize Inspector (Double-click to reset)"
            >
              <button
                onClick={(e) => {
                  e.stopPropagation();
                  toggleInspectorCollapsed();
                }}
                className="absolute top-2 -right-2 w-4 h-6 bg-[#181B22] hover:bg-[#38BDF8] text-[#8A92A6] hover:text-[#0D0E11] rounded border border-[#222630] flex items-center justify-center opacity-0 group-hover:opacity-100 transition-opacity shadow-md z-30 cursor-pointer"
                title="Hide Inspector (Maximize Monitor Space)"
              >
                <ChevronRight size={11} />
              </button>
              <div className="h-8 w-1 bg-[#374151] group-hover:bg-[#38BDF8] rounded-full transition-colors" />
            </div>
          )}

          {/* 3. Right Clip Inspector / Properties Panel */}
          <div
            style={isInspectorCollapsed ? undefined : { width: `${inspectorWidthPx}px` }}
            className={`flex overflow-hidden shrink-0 ${isInspectorCollapsed ? 'w-10' : ''}`}
          >
            <ErrorBoundary scoped sectionTitle="Inspector">
              <Inspector />
            </ErrorBoundary>
          </div>
        </section>

        {/* Horizontal Workspace Splitter (Upper Stage vs Timeline) */}
        <div
          onMouseDown={handleTimelineResizeStart}
          onDoubleClick={() => setTimelineHeightPct(50)}
          className="h-2 bg-[#12141A] hover:bg-[#38BDF8]/40 active:bg-[#38BDF8] cursor-row-resize relative flex items-center justify-center transition-colors group z-20 border-y border-[#222630] select-none shrink-0"
          title="Hold and drag to resize Timeline height (Double-click to reset to 50%)"
        >
          <div className="w-14 h-1 bg-[#374151] group-hover:bg-[#38BDF8] rounded-full transition-colors flex items-center justify-center gap-1">
            <span className="w-1 h-0.5 bg-black/40 rounded-full" />
            <span className="w-1 h-0.5 bg-black/40 rounded-full" />
            <span className="w-1 h-0.5 bg-black/40 rounded-full" />
          </div>
        </div>

        {/* Lower Studio Stage: Dynamic Multi-Track Timeline */}
        <section
          style={{ height: `${timelineHeightPct}%`, minHeight: '160px' }}
          className="flex flex-col overflow-hidden"
        >
          <ErrorBoundary scoped sectionTitle="Timeline">
            <Timeline />
          </ErrorBoundary>
        </section>
      </main>

      {/* Multicam Synchronization Configuration Dialog */}
      <SyncModal />

      {/* Hardware Export & Render Configuration Dialog */}
      <ExportModal />

      {/* Preferences & Keyboard Shortcuts Configuration Dialog */}
      <SettingsModal />

      {/* Smart Vertical / Orientation Video Resolution Match Prompt */}
      <ResolutionMismatchModal />

      {/* Audio Silence Auto-Cut Configuration Dialog */}
      <SilenceModal />

      {/* Local AI Auto-Captions Configuration Dialog */}
      <AutoCaptionModal />

      {/* Live Audio / Voiceover Recording Dialog */}
      <VoiceoverModal />

      {/* Spectral Noise Profile & Room Tone Capture Dialog */}
      <NoiseProfileModal />

      {/* Advanced 32-Bit Float Audio Mastering Modal */}
      <AdvancedAudioModal />

      {/* Multi-Track Synchronous Audio Player */}
      <TimelineAudioPlayer />

      {/* Fast Dark-Studio Hover Tooltip Overlay */}
      <StudioTooltipOverlay />

      {/* Floating Ghost Card during Media Drag */}
      {activeDragAsset && (() => {
        const thumb =
          resolveLocalAssetSrc(activeDragAsset.asset.thumbnailUrl) ||
          getFilePoster(activeDragAsset.asset.filePath) ||
          getNearestCachedFrame(activeDragAsset.asset.filePath, 0, 100);

        const durSec = activeDragAsset.asset.durationSeconds || 0;
        const durStr = `${Math.floor(durSec / 60)}:${Math.floor(durSec % 60).toString().padStart(2, '0')}`;

        return (
          <div
            style={{
              left: `${activeDragAsset.mouseX + 16}px`,
              top: `${activeDragAsset.mouseY + 16}px`,
            }}
            className="fixed pointer-events-none z-[99999] flex items-center gap-2.5 px-3 py-2 rounded-lg bg-[#0F1117]/95 border-2 border-[#38BDF8] shadow-[0_8px_32px_rgba(56, 189, 248,0.45)] text-white text-xs font-semibold backdrop-blur-md select-none ring-1 ring-white/20"
          >
            {thumb ? (
              <img
                src={thumb}
                alt=""
                className="w-10 h-7 rounded object-cover border border-[#222630] shrink-0"
              />
            ) : activeDragAsset.asset.mediaType === 'audio' ? (
              <div className="w-10 h-7 rounded bg-[#1A1D24] flex items-center justify-center text-[#F59E0B] shrink-0">
                <Music size={16} />
              </div>
            ) : (
              <div className="w-10 h-7 rounded bg-[#1A1D24] flex items-center justify-center text-[#38BDF8] shrink-0">
                <Video size={16} />
              </div>
            )}
            <div className="flex flex-col pr-1">
              <span className="truncate max-w-[180px] text-xs text-white font-mono font-bold leading-tight">
                {activeDragAsset.asset.name}
              </span>
              <span className="text-[10px] text-[#38BDF8] font-mono leading-tight mt-0.5">
                Drop to place on track ({durStr})
              </span>
            </div>
          </div>
        );
      })()}

      {/* Floating Ghost Chip during Transition Drag */}
      {activeDragTransition && (
        <div
          style={{
            left: `${activeDragTransition.mouseX + 16}px`,
            top: `${activeDragTransition.mouseY + 16}px`,
          }}
          className="fixed pointer-events-none z-[99999] flex items-center gap-2 px-3 py-1.5 rounded-lg bg-[#0F1117]/95 border-2 border-[#A855F7] shadow-[0_8px_32px_rgba(168,85,247,0.45)] text-white text-xs font-semibold backdrop-blur-md select-none ring-1 ring-white/20"
        >
          <div className="w-5 h-5 rounded bg-[#A855F7]/20 flex items-center justify-center text-[#A855F7]">
            <Sparkles size={12} />
          </div>
          <div className="flex flex-col">
            <span className="font-mono font-bold text-xs text-white">
              {activeDragTransition.label}
            </span>
            <span className="text-[10px] text-[#A855F7] font-mono">
              Drop on cut joint between clips
            </span>
          </div>
        </div>
      )}
      {/* Global Sleek Desktop Notification Toast */}
      {appToast && (
        <div className="fixed top-14 right-6 z-[999999] max-w-sm w-full bg-[#14161F]/95 border border-[#2B3040] shadow-2xl rounded-xl p-3.5 backdrop-blur-md animate-in slide-in-from-top-2 duration-200 select-none ring-1 ring-white/10">
          <div className="flex items-start gap-3">
            <div
              className={`p-1.5 rounded-lg shrink-0 ${
                appToast.type === 'warning'
                  ? 'bg-amber-500/15 text-amber-400 border border-amber-500/30'
                  : appToast.type === 'error'
                  ? 'bg-red-500/15 text-red-400 border border-red-500/30'
                  : appToast.type === 'success'
                  ? 'bg-emerald-500/15 text-emerald-400 border border-emerald-500/30'
                  : 'bg-[#38BDF8]/15 text-[#38BDF8] border border-[#38BDF8]/30'
              }`}
            >
              {appToast.type === 'warning' || appToast.type === 'error' ? (
                <AlertCircle size={16} />
              ) : appToast.type === 'success' ? (
                <CheckCircle2 size={16} />
              ) : (
                <Info size={16} />
              )}
            </div>

            <div className="flex-1 min-w-0 pt-0.5">
              {appToast.title && (
                <div className="text-xs font-bold text-[#F0F3F8] leading-tight mb-1">
                  {appToast.title}
                </div>
              )}
              <div className="text-[11px] text-[#A0AEC0] leading-relaxed break-words">
                {appToast.message}
              </div>
              {appToast.details && appToast.details.length > 0 && (
                <div className="mt-1.5 max-h-24 overflow-y-auto space-y-0.5 text-[10px] font-mono text-[#8A92A6] bg-[#0D0E13] p-1.5 rounded border border-[#222630]">
                  {appToast.details.map((item, idx) => (
                    <div key={idx} className="truncate">
                      • {item}
                    </div>
                  ))}
                </div>
              )}
            </div>

            <button
              onClick={dismissToast}
              className="text-[#64748B] hover:text-white p-1 rounded-md hover:bg-white/10 transition-colors shrink-0 cursor-pointer"
              title="Dismiss"
            >
              <X size={13} />
            </button>
          </div>
        </div>
      )}
    </div>
  );
};

export default App;
