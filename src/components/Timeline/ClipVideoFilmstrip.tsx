import React, { useEffect, useState, useRef } from 'react';
import { Film } from 'lucide-react';
import { isTauri, tauriInvoke } from '../../store/timelineStore';
import { FilmstripBatchReadyPayload } from '../../types/ipc';
import { formatTimecode } from '../../utils/timecode';
import {
  getNearestCachedFrame,
  setCachedFrame,
  setCachedFramesBatch,
  captureVideoFrame,
  getFilePoster,
  resolveLocalAssetSrc,
  subscribeFrameCache,
  ensureFilmstripEventListeners,
} from '../../utils/frameCacheService';

interface ClipVideoFilmstripProps {
  filePath: string;
  widthPx: number;
  heightPx?: number;
  inPointSeconds?: number;
  durationSeconds?: number;
  totalDurationSeconds?: number;
  fps?: number;
  visibleTimeRange?: { startSec: number; endSec: number };
  clipStartSec?: number;
}

// Throttle concurrent hidden <video> sample decoders across all timeline clips to prevent WebView2 OOM
const MAX_CONCURRENT_FILMSTRIP_DECODES = 2;
let activeFilmstripDecodes = 0;
const filmstripDecodeWaiters: Array<() => void> = [];

function acquireFilmstripSlot(): Promise<void> {
  if (activeFilmstripDecodes < MAX_CONCURRENT_FILMSTRIP_DECODES) {
    activeFilmstripDecodes++;
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    filmstripDecodeWaiters.push(() => {
      activeFilmstripDecodes++;
      resolve();
    });
  });
}

function releaseFilmstripSlot(): void {
  activeFilmstripDecodes = Math.max(0, activeFilmstripDecodes - 1);
  const next = filmstripDecodeWaiters.shift();
  if (next) next();
}

export const ClipVideoFilmstrip: React.FC<ClipVideoFilmstripProps> = React.memo(({
  filePath,
  widthPx,
  heightPx = 46,
  inPointSeconds = 0,
  durationSeconds = 10,
  totalDurationSeconds = 60,
  fps = 30,
  visibleTimeRange,
  clipStartSec = 0,
}) => {
  const pxPerSec = durationSeconds > 0 ? widthPx / durationSeconds : 35;
  const effectiveFps = Math.max(1, fps);
  const pxPerFrame = pxPerSec / effectiveFps;

  // Approximate 16:9 thumbnail width on the timeline
  const aspectTileWidth = Math.round(heightPx * (16 / 9));

  // Determine individual tile width:
  // If zoomed in to single-frame level (pxPerFrame >= 24), each tile represents exactly 1 frame!
  // Otherwise, each tile is roughly 16:9 thumbnail size (~80px).
  const isFrameLevel = pxPerFrame >= 24;
  const tileWidth = isFrameLevel ? pxPerFrame : Math.max(48, Math.min(aspectTileWidth, 84));

  // Viewport windowing: only compute tiles that overlap the screen
  let windowStartPx = 0;
  let windowEndPx = widthPx;

  if (visibleTimeRange) {
    const vStartSec = visibleTimeRange.startSec - clipStartSec;
    const vEndSec = visibleTimeRange.endSec - clipStartSec;
    windowStartPx = Math.max(0, (vStartSec - 0.2) * pxPerSec);
    windowEndPx = Math.min(widthPx, (vEndSec + 0.2) * pxPerSec);
  }

  const startTileIdx = Math.max(0, Math.floor(windowStartPx / tileWidth));
  const endTileIdx = Math.min(Math.ceil(widthPx / tileWidth), Math.ceil(windowEndPx / tileWidth));
  const visibleIndices: number[] = [];
  for (let i = startTileIdx; i < endTileIdx; i++) {
    visibleIndices.push(i);
  }

  // Revision state triggered when new frames or posters are added to global cache
  const [, setCacheRev] = useState(0);
  const [failedSrcs, setFailedSrcs] = useState<Record<string, boolean>>({});
  const isCancelledRef = useRef(false);

  // Sync automatically whenever another clip, track, or MediaPool thumbnail updates frames/posters for this file
  useEffect(() => {
    setFailedSrcs({});
    ensureFilmstripEventListeners();
    return subscribeFrameCache(filePath, () => {
      setCacheRev((r) => r + 1);
    });
  }, [filePath]);

  // Ensure temp 5-second filmstrip frames exist for this source file (cache-first in Rust, multiprocessing FFmpeg)
  useEffect(() => {
    isCancelledRef.current = false;
    if (!filePath || durationSeconds <= 0) return;

    let cleanupVideo: (() => void) | null = null;
    const sourceTotalDur = Math.max(durationSeconds, totalDurationSeconds);

    const extractSamplesFallbackWeb = async () => {
      const minT = 0;
      const missingTimes: number[] = [];
      for (let t = minT; t < sourceTotalDur; t += 5) {
        if (!getNearestCachedFrame(filePath, t, 2.5)) {
          missingTimes.push(t);
        }
        if (missingTimes.length >= 24) break;
      }
      if (missingTimes.length === 0) return;

      await acquireFilmstripSlot();
      if (isCancelledRef.current) {
        releaseFilmstripSlot();
        return;
      }
      try {
        const videoSrc = resolveLocalAssetSrc(filePath) || filePath;
        const video = document.createElement('video');
        video.muted = true;
        video.playsInline = true;
        video.preload = 'metadata';
        video.src = videoSrc;

        cleanupVideo = () => {
          try {
            video.removeAttribute('src');
            video.load();
          } catch {}
        };

        const loadOk = await new Promise<boolean>((resolve) => {
          let resolved = false;
          let fallbackTimer: ReturnType<typeof setTimeout> | null = null;
          const finish = (ok: boolean) => {
            if (resolved) return;
            resolved = true;
            if (fallbackTimer) clearTimeout(fallbackTimer);
            video.removeEventListener('loadedmetadata', onData);
            video.removeEventListener('loadeddata', onData);
            video.removeEventListener('canplay', onData);
            video.removeEventListener('error', onError);
            resolve(ok);
          };
          const onData = () => finish(true);
          const onError = () => finish(false);
          if (video.readyState >= 1) {
            finish(true);
            return;
          }
          video.addEventListener('loadedmetadata', onData);
          video.addEventListener('loadeddata', onData);
          video.addEventListener('canplay', onData);
          video.addEventListener('error', onError);
          fallbackTimer = setTimeout(() => finish(video.readyState >= 1 || video.videoWidth > 0), 4000);
        });

        if (isCancelledRef.current || !loadOk) {
          cleanupVideo();
          return;
        }

        for (const targetTime of missingTimes) {
          if (isCancelledRef.current) break;
          const clampedTime = Math.min(Math.max(0, (video.duration || sourceTotalDur) - 0.05), targetTime);
          await new Promise<void>((resolve) => {
            let seekDone = false;
            let timer: ReturnType<typeof setTimeout> | null = null;
            const finishSeek = () => {
              if (seekDone) return;
              seekDone = true;
              if (timer) clearTimeout(timer);
              video.removeEventListener('seeked', onSeeked);
              video.removeEventListener('error', finishSeek);
              resolve();
            };
            const onSeeked = () => finishSeek();
            video.addEventListener('seeked', onSeeked);
            video.addEventListener('error', finishSeek);
            timer = setTimeout(finishSeek, 2000);
            try {
              video.currentTime = clampedTime;
            } catch {
              finishSeek();
            }
          });
          if (isCancelledRef.current) break;
          if (video.videoWidth > 0 && !video.seeking) {
            const dataUrl = captureVideoFrame(video, 144, 81);
            if (dataUrl) {
              setCachedFrame(filePath, targetTime, dataUrl);
            }
          }
        }
        cleanupVideo();
      } catch {
        if (cleanupVideo) cleanupVideo();
      } finally {
        releaseFilmstripSlot();
      }
    };

    if (isTauri) {
      ensureFilmstripEventListeners();
      tauriInvoke<FilmstripBatchReadyPayload[]>('ensure_project_filmstrips', {
        clips: [{ filePath, durationSeconds: sourceTotalDur }],
      })
        .then((batches) => {
          if (!Array.isArray(batches)) return;
          for (const b of batches) {
            if (b?.filePath && b.frames?.length) {
              setCachedFramesBatch(
                b.filePath,
                b.frames.map((f) => ({ timestampSec: f.timestampSec, imagePathOrUrl: f.imagePath }))
              );
            }
          }
        })
        .catch(() => {
          if (!isCancelledRef.current) {
            extractSamplesFallbackWeb();
          }
        });
    } else {
      extractSamplesFallbackWeb();
    }

    return () => {
      isCancelledRef.current = true;
      if (cleanupVideo) cleanupVideo();
    };
  }, [filePath, totalDurationSeconds]);

  const poster = getFilePoster(filePath);

  return (
    <div
      style={{ height: `${heightPx}px` }}
      className="absolute inset-0 overflow-hidden pointer-events-none select-none bg-[#0E1016]"
    >
      {visibleIndices.map((index) => {
        // Precise source timestamp for this tile (inPointSeconds ensures split/cut parts show exact sub-ranges)
        const frameTime = inPointSeconds + ((index + 0.5) * tileWidth) / pxPerSec;
        const tileLeft = index * tileWidth;

        // Match nearest cached 5-second source frame, falling back to poster only before first 5s batch arrives
        let imgUrl: string | undefined =
          getNearestCachedFrame(filePath, frameTime, Infinity) || poster || undefined;
        if (imgUrl && failedSrcs[imgUrl]) {
          imgUrl = undefined;
        }

        return (
          <div
            key={index}
            style={{
              position: 'absolute',
              left: `${tileLeft}px`,
              width: `${tileWidth}px`,
              height: `${heightPx}px`,
            }}
            className="border-r border-black/50 overflow-hidden bg-[#12151E] flex items-center justify-center group"
          >
            {imgUrl ? (
              <img
                src={imgUrl}
                alt=""
                onError={() => {
                  if (imgUrl) {
                    setFailedSrcs((prev) => (prev[imgUrl!] ? prev : { ...prev, [imgUrl!]: true }));
                  }
                }}
                className="w-full h-full object-cover select-none pointer-events-none"
              />
            ) : (
              <div className="w-full h-full flex flex-col items-center justify-center bg-gradient-to-b from-[#181C26] to-[#0E1017] text-[#475569]">
                <Film size={12} className="opacity-40 animate-pulse" />
                <span className="text-[8px] font-mono opacity-50 mt-0.5">
                  {formatTimecode(frameTime, effectiveFps).slice(3, 8)}
                </span>
              </div>
            )}

            {/* Film Perforation Sprocket Holes Overlay */}
            <div className="absolute top-0.5 left-0 right-0 flex justify-between px-1 pointer-events-none opacity-30">
              <div className="w-1 h-0.5 bg-black/80 rounded-xs" />
              <div className="w-1 h-0.5 bg-black/80 rounded-xs" />
            </div>
            <div className="absolute bottom-0.5 left-0 right-0 flex justify-between px-1 pointer-events-none opacity-30">
              <div className="w-1 h-0.5 bg-black/80 rounded-xs" />
              <div className="w-1 h-0.5 bg-black/80 rounded-xs" />
            </div>
          </div>
        );
      })}
    </div>
  );
});
ClipVideoFilmstrip.displayName = 'ClipVideoFilmstrip';
