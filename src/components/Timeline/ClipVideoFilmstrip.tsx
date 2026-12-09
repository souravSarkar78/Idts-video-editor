import React, { useEffect, useState, useRef } from 'react';
import { Film } from 'lucide-react';
import { formatTimecode } from '../../utils/timecode';
import {
  getNearestCachedFrame,
  setCachedFrame,
  captureVideoFrame,
  getFilePoster,
  resolveLocalAssetSrc,
  subscribeFrameCache,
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
    return subscribeFrameCache(filePath, () => {
      setCacheRev((r) => r + 1);
    });
  }, [filePath]);

  // Background frame extractor: lightweight sample points with preload="metadata"
  useEffect(() => {
    isCancelledRef.current = false;
    if (!filePath || durationSeconds <= 0) return;

    // Distribute sample keyframes evenly while bounding decode cost
    const ratios = durationSeconds > 60 ? [0.02, 0.25, 0.5, 0.75, 0.96] : [0.05, 0.5, 0.95];
    const minT = inPointSeconds + 0.05;
    const maxT = Math.max(minT, inPointSeconds + durationSeconds - 0.1);
    const candidateTimes = ratios.map((r) =>
      Math.min(maxT, Math.max(minT, inPointSeconds + durationSeconds * r))
    );

    const missingTimes = candidateTimes.filter(
      (t) => !getNearestCachedFrame(filePath, t, 1.0)
    );

    if (missingTimes.length === 0) return;

    let cleanupVideo: (() => void) | null = null;

    const extractSamples = async () => {
      await acquireFilmstripSlot();
      if (isCancelledRef.current) {
        releaseFilmstripSlot();
        return;
      }
      try {
        const videoSrc = resolveLocalAssetSrc(filePath) || filePath;

        const video = document.createElement('video');
        video.crossOrigin = 'anonymous';
        video.muted = true;
        video.playsInline = true;
        video.preload = 'metadata'; // Never buffer entire file into memory!
        video.src = videoSrc;

        cleanupVideo = () => {
          try {
            video.removeAttribute('src');
            video.load();
          } catch {}
        };

        // Wait for video metadata + initial frame surface (up to 5s for large MP4s)
        const loadOk = await new Promise<boolean>((resolve) => {
          let resolved = false;
          let fallbackTimer: ReturnType<typeof setTimeout> | null = null;
          const finish = (ok: boolean) => {
            if (resolved) return;
            resolved = true;
            if (fallbackTimer) clearTimeout(fallbackTimer);
            video.removeEventListener('loadeddata', onData);
            video.removeEventListener('canplay', onData);
            video.removeEventListener('error', onError);
            resolve(ok);
          };
          const onData = () => finish(true);
          const onError = () => finish(false);

          if (video.readyState >= 2) {
            finish(true);
            return;
          }
          video.addEventListener('loadeddata', onData);
          video.addEventListener('canplay', onData);
          video.addEventListener('error', onError);
          fallbackTimer = setTimeout(() => finish(video.readyState >= 1 || video.videoWidth > 0), 5000);
        });

        if (isCancelledRef.current || !loadOk) {
          cleanupVideo();
          return;
        }

        // Capture initial loaded frame right away if useful as early fallback
        if (video.readyState >= 2 && video.videoWidth > 0 && !video.seeking) {
          const initialFrame = captureVideoFrame(video, 120, 68);
          if (initialFrame) {
            setCachedFrame(filePath, video.currentTime || inPointSeconds, initialFrame);
          }
        }

        // Decode each missing keyframe
        for (const targetTime of missingTimes) {
          if (isCancelledRef.current) break;

          const clampedTime = Math.min(
            Math.max(0.05, (video.duration || totalDurationSeconds) - 0.05),
            Math.max(0, targetTime)
          );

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
            const onSeeked = () => {
              if (video.readyState >= 2) {
                finishSeek();
              } else {
                const onPaint = () => {
                  video.removeEventListener('canplay', onPaint);
                  video.removeEventListener('loadeddata', onPaint);
                  finishSeek();
                };
                video.addEventListener('canplay', onPaint);
                video.addEventListener('loadeddata', onPaint);
                setTimeout(onPaint, 350);
              }
            };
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
            const dataUrl = captureVideoFrame(video, 120, 68);
            if (dataUrl) {
              setCachedFrame(filePath, clampedTime, dataUrl);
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

    extractSamples();

    return () => {
      isCancelledRef.current = true;
      if (cleanupVideo) cleanupVideo();
    };
  }, [filePath, inPointSeconds, durationSeconds, totalDurationSeconds]);

  const poster = getFilePoster(filePath);

  return (
    <div
      style={{ height: `${heightPx}px` }}
      className="absolute inset-0 overflow-hidden pointer-events-none select-none bg-[#0E1016]"
    >
      {visibleIndices.map((index) => {
        // Precise timestamp corresponding to the center of this tile on the timeline
        const frameTime = inPointSeconds + ((index + 0.5) * tileWidth) / pxPerSec;
        const tileLeft = index * tileWidth;

        // 1. Closest authentic frame within 2 seconds
        let imgUrl: string | undefined = getNearestCachedFrame(filePath, frameTime, 2.0) || undefined;

        // 2. Fallback to nearest cached frame across the entire clip if still extracting, or resolved FFmpeg poster
        if (!imgUrl) {
          imgUrl = getNearestCachedFrame(filePath, frameTime, Infinity) || poster || undefined;
        }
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
                className="h-full object-cover select-none pointer-events-none"
                style={{
                  width: isFrameLevel ? '100%' : `${aspectTileWidth}px`,
                  maxWidth: '100%',
                }}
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
