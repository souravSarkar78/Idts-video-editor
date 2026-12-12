import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';

interface TooltipState {
  text: string;
  anchorRect: {
    left: number;
    top: number;
    right: number;
    bottom: number;
    width: number;
    height: number;
  };
}

const SHOW_DELAY_MS = 75;

function readRawTooltipText(el: HTMLElement): string {
  return (
    el.getAttribute('data-tooltip') ||
    el.getAttribute('title') ||
    el.dataset.studioSavedTitle ||
    ''
  ).trim();
}

function suppressNativeTitle(el: HTMLElement): void {
  const nativeTitle = el.getAttribute('title');
  if (nativeTitle) {
    el.dataset.studioSavedTitle = nativeTitle;
    el.removeAttribute('title');
  }
}

function restoreNativeTitle(el: HTMLElement | null): void {
  if (!el) return;
  const saved = el.dataset.studioSavedTitle;
  if (saved && !el.getAttribute('title')) {
    el.setAttribute('title', saved);
  }
  delete el.dataset.studioSavedTitle;
}

export const StudioTooltipOverlay: React.FC = () => {
  const [tooltip, setTooltip] = useState<TooltipState | null>(null);
  const [coords, setCoords] = useState<{ left: number; top: number }>({
    left: -9999,
    top: -9999,
  });

  const boxRef = useRef<HTMLDivElement | null>(null);
  const activeElRef = useRef<HTMLElement | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const observerRef = useRef<MutationObserver | null>(null);

  useEffect(() => {
    const clearPending = () => {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };

    const disconnectObserver = () => {
      if (observerRef.current) {
        observerRef.current.disconnect();
        observerRef.current = null;
      }
    };

    const hideTooltip = () => {
      clearPending();
      disconnectObserver();
      restoreNativeTitle(activeElRef.current);
      activeElRef.current = null;
      setTooltip(null);
    };

    const updateFromElement = (el: HTMLElement, immediate: boolean) => {
      const text = readRawTooltipText(el);
      if (!text) {
        hideTooltip();
        return;
      }
      suppressNativeTitle(el);

      const snapshotRect = () => {
        const r = el.getBoundingClientRect();
        return {
          left: r.left,
          top: r.top,
          right: r.right,
          bottom: r.bottom,
          width: r.width,
          height: r.height,
        };
      };

      clearPending();
      if (immediate) {
        setTooltip({ text, anchorRect: snapshotRect() });
      } else {
        timerRef.current = setTimeout(() => {
          if (activeElRef.current === el && document.contains(el)) {
            setTooltip({ text, anchorRect: snapshotRect() });
          }
        }, SHOW_DELAY_MS);
      }
    };

    const handleMouseOver = (e: MouseEvent) => {
      if (e.buttons !== 0) {
        hideTooltip();
        return;
      }
      const target = e.target as HTMLElement | null;
      const el = target?.closest?.('[data-tooltip], [title]') as HTMLElement | null;
      if (!el) {
        if (activeElRef.current) hideTooltip();
        return;
      }

      if (el === activeElRef.current) {
        return;
      }

      // Leaving previous tooltip target cleanly
      restoreNativeTitle(activeElRef.current);
      disconnectObserver();
      activeElRef.current = el;

      // Observe dynamic attribute changes while hovered (e.g. Mute <-> Unmute toggle)
      const observer = new MutationObserver(() => {
        if (activeElRef.current === el) {
          const nextTitle = el.getAttribute('title');
          if (nextTitle) {
            el.dataset.studioSavedTitle = nextTitle;
            el.removeAttribute('title');
          }
          const updatedText = readRawTooltipText(el);
          if (updatedText) {
            setTooltip((prev) =>
              prev
                ? { ...prev, text: updatedText }
                : null
            );
          } else {
            hideTooltip();
          }
        }
      });
      observer.observe(el, { attributes: true, attributeFilter: ['title', 'data-tooltip'] });
      observerRef.current = observer;

      updateFromElement(el, false);
    };

    const handleMouseOut = (e: MouseEvent) => {
      const active = activeElRef.current;
      if (!active) return;
      const nextTarget = e.relatedTarget as HTMLElement | null;
      if (nextTarget && active.contains(nextTarget)) return;
      const nextMatched = nextTarget?.closest?.('[data-tooltip], [title]') as HTMLElement | null;
      if (nextMatched === active) return;
      hideTooltip();
    };

    document.addEventListener('mouseover', handleMouseOver, true);
    document.addEventListener('mouseout', handleMouseOut, true);
    window.addEventListener('mousedown', hideTooltip, true);
    window.addEventListener('wheel', hideTooltip, true);
    window.addEventListener('scroll', hideTooltip, true);
    window.addEventListener('blur', hideTooltip);

    return () => {
      hideTooltip();
      document.removeEventListener('mouseover', handleMouseOver, true);
      document.removeEventListener('mouseout', handleMouseOut, true);
      window.removeEventListener('mousedown', hideTooltip, true);
      window.removeEventListener('wheel', hideTooltip, true);
      window.removeEventListener('scroll', hideTooltip, true);
      window.removeEventListener('blur', hideTooltip);
    };
  }, []);

  useLayoutEffect(() => {
    if (!tooltip || !boxRef.current) return;
    const box = boxRef.current.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const { anchorRect } = tooltip;
    const gap = 8;

    let top = anchorRect.top - box.height - gap;
    if (top < 8) {
      top = anchorRect.bottom + gap;
    }
    if (top + box.height > vh - 8) {
      top = Math.max(8, vh - box.height - 8);
    }

    const centeredLeft = anchorRect.left + anchorRect.width / 2 - box.width / 2;
    const left = Math.max(8, Math.min(vw - box.width - 8, centeredLeft));

    setCoords({ left, top });
  }, [tooltip]);

  if (!tooltip) return null;

  const lines = tooltip.text.split('\n').filter(Boolean);
  const firstLine = lines[0] || '';
  const extraLines = lines.slice(1);

  return (
    <div
      ref={boxRef}
      style={{
        left: `${coords.left}px`,
        top: `${coords.top}px`,
      }}
      className="fixed z-[99999] pointer-events-none max-w-[300px] px-2.5 py-1.5 rounded-lg bg-[#0B0E14]/95 backdrop-blur-md border border-[#38BDF8]/40 shadow-[0_8px_28px_rgba(0,0,0,0.88)] text-[#F0F3F8] animate-in fade-in duration-75"
    >
      <div className="text-[11px] font-semibold leading-snug text-[#F0F3F8]">
        {firstLine}
      </div>
      {extraLines.length > 0 && (
        <div className="mt-1 pt-1 border-t border-[#1E2433] space-y-0.5">
          {extraLines.map((line, i) => (
            <div key={i} className="text-[10px] font-mono leading-tight text-[#94A3B8] break-words">
              {line}
            </div>
          ))}
        </div>
      )}
    </div>
  );
};
