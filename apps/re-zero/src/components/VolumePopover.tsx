import React, { useEffect, useRef, useState } from 'react';
import { motion } from 'framer-motion';
import { MAX_VOLUME } from '@kaijin-re-zero/shared';
import { Volume1, Volume2, VolumeX } from 'lucide-react';
import { useLiquidMorph } from '@/components/LiquidMorph';
import { volumeToDecibels } from '@/lib/audioDsp';
import { usePlayerStore } from '@/store/usePlayerStore';
import { useUiStore } from '@/store/useUiStore';

const UNITY_TICK_PERCENT = (100 / MAX_VOLUME) * 100;
const VOLUME_PRESETS = [50, 80, 100, 125] as const;

function computeNextWheelVolume(
  current: number,
  deltaX: number,
  deltaY: number,
  deltaMode: number,
): number {
  const modeScale = deltaMode === 1 ? 16 : deltaMode === 2 ? 120 : 1;
  const dx = deltaX * modeScale;
  const dy = deltaY * modeScale;
  const primary = Math.abs(dy) >= Math.abs(dx) ? -dy : dx;
  if (primary === 0) return current;
  const step = Math.abs(primary) < 20 ? 2 : 5;
  if (step === 5) {
    return primary > 0
      ? Math.min(MAX_VOLUME, Math.floor(current / 5) * 5 + 5)
      : Math.max(0, Math.ceil(current / 5) * 5 - 5);
  }
  return Math.max(0, Math.min(MAX_VOLUME, current + (primary > 0 ? step : -step)));
}

export const VolumePopover: React.FC = () => {
  const volume = usePlayerStore((s) => s.player.volume);
  const setVolume = usePlayerStore((s) => s.setVolume);
  const setActivePopover = useUiStore((s) => s.setActivePopover);
  const morph = useLiquidMorph({ intensity: 'subtle' });

  const popoverRef = useRef<HTMLDivElement | null>(null);
  const trackRef = useRef<HTMLDivElement | null>(null);
  const lastNonZeroRef = useRef<number>(volume > 0 ? volume : 80);
  const volumeRef = useRef<number>(volume);
  const draggingRef = useRef(false);
  const pointerIdRef = useRef<number | null>(null);
  const [isDragging, setIsDragging] = useState(false);

  volumeRef.current = volume;
  if (!draggingRef.current && volume > 0) {
    lastNonZeroRef.current = volume;
  }

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented) {
        e.preventDefault();
        e.stopPropagation();
        setActivePopover(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [setActivePopover]);

  useEffect(() => {
    const el = popoverRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      e.stopPropagation();
      const next = computeNextWheelVolume(volumeRef.current, e.deltaX, e.deltaY, e.deltaMode);
      if (next !== volumeRef.current) {
        void setVolume(next);
      }
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [setVolume]);

  const handleToggleMute = () => {
    if (volume > 0) {
      lastNonZeroRef.current = volume;
      void setVolume(0);
    } else {
      void setVolume(lastNonZeroRef.current || 80);
    }
  };

  const updateFromClientX = (clientX: number) => {
    const el = trackRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0) return;
    const nextRatio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    const raw = nextRatio * MAX_VOLUME;
    const next = Math.abs(raw - 100) <= 1.5 ? 100 : Math.round(raw);
    if (next !== volumeRef.current) {
      void setVolume(next);
    }
  };

  const handleSliderPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    e.stopPropagation();
    if (e.button !== 0) return;
    e.preventDefault();
    draggingRef.current = true;
    pointerIdRef.current = e.pointerId;
    setIsDragging(true);
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // Ignore if pointer capture is unavailable
    }
    updateFromClientX(e.clientX);
  };

  const handleSliderPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    e.stopPropagation();
    if (!draggingRef.current) return;
    updateFromClientX(e.clientX);
  };

  const finishSliderDrag = (e: React.PointerEvent<HTMLDivElement>) => {
    e.stopPropagation();
    if (!draggingRef.current) return;
    draggingRef.current = false;
    setIsDragging(false);
    if (pointerIdRef.current !== null) {
      try {
        if (e.currentTarget.hasPointerCapture(pointerIdRef.current)) {
          e.currentTarget.releasePointerCapture(pointerIdRef.current);
        }
      } catch {
        // Ignore release errors
      }
      pointerIdRef.current = null;
    }
    if (volumeRef.current > 0) {
      lastNonZeroRef.current = volumeRef.current;
    }
  };

  const handleSliderKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const step = e.shiftKey ? 1 : 5;
    let next: number | null = null;
    if (e.key === 'ArrowRight' || e.key === 'ArrowUp') {
      next = Math.min(MAX_VOLUME, volume + step);
    } else if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') {
      next = Math.max(0, volume - step);
    } else if (e.key === 'PageUp') {
      next = Math.min(MAX_VOLUME, volume + 15);
    } else if (e.key === 'PageDown') {
      next = Math.max(0, volume - 15);
    } else if (e.key === 'Home') {
      next = 0;
    } else if (e.key === 'End') {
      next = MAX_VOLUME;
    }
    if (next !== null) {
      e.preventDefault();
      e.stopPropagation();
      if (next !== volume) {
        void setVolume(next);
      }
    }
  };

  const ratio = Math.max(0, Math.min(1, volume / MAX_VOLUME));
  const isBoosted = volume > 100;
  const db = volumeToDecibels(volume);
  const dbLabel = volume === 0 ? 'Muted' : `${db > 0 ? '+' : ''}${db.toFixed(1)} dB`;

  return (
    <motion.div
      ref={popoverRef}
      role="dialog"
      aria-label="Output Volume"
      initial={morph.initial}
      animate={morph.animate}
      exit={morph.exit}
      transition={morph.spring}
      onPointerDown={(e) => e.stopPropagation()}
      onPointerMove={(e) => e.stopPropagation()}
      onMouseDown={(e) => e.stopPropagation()}
      onClick={(e) => e.stopPropagation()}
      className="rz-panel rz-popover pointer-events-auto absolute bottom-[calc(100%+30px)] right-0 z-50 w-[256px] origin-bottom-right rounded-2xl p-3.5 text-[#111111] dark:text-[#F5F5F7]"
    >
      <div className="mb-2.5 flex items-center justify-between gap-2">
        <span className="text-[12px] font-semibold">Output Volume</span>
        <span
          className={`text-[11.5px] font-semibold tabular-nums ${
            isBoosted
              ? 'text-amber-700 dark:text-amber-400'
              : 'text-[#6E6E73] dark:text-[#98989F]'
          }`}
        >
          {volume}% · {dbLabel}
        </span>
      </div>

      <div className="flex items-center gap-2.5">
        <button
          type="button"
          onClick={handleToggleMute}
          title={volume === 0 ? 'Unmute' : 'Mute'}
          aria-label={volume === 0 ? 'Unmute' : 'Mute'}
          className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-black/[0.045] transition hover:bg-black/[0.09] dark:bg-white/[0.08] dark:hover:bg-white/[0.14] ${
            isBoosted
              ? 'text-amber-700 dark:text-amber-400'
              : 'text-[#111111] dark:text-[#F5F5F7]'
          }`}
        >
          {volume === 0 ? (
            <VolumeX size={15} />
          ) : volume < 50 ? (
            <Volume1 size={15} />
          ) : (
            <Volume2 size={15} />
          )}
        </button>

        <div
          role="slider"
          tabIndex={0}
          aria-label="Output Volume"
          aria-valuemin={0}
          aria-valuemax={MAX_VOLUME}
          aria-valuenow={volume}
          aria-valuetext={`${volume}% (${dbLabel})`}
          title={`Volume: ${volume}% (${dbLabel}) — double-click for 100%`}
          onPointerDown={handleSliderPointerDown}
          onPointerMove={handleSliderPointerMove}
          onPointerUp={finishSliderDrag}
          onPointerCancel={finishSliderDrag}
          onLostPointerCapture={finishSliderDrag}
          onDoubleClick={(e) => {
            e.stopPropagation();
            void setVolume(100);
          }}
          onKeyDown={handleSliderKeyDown}
          className="group/popslider relative flex h-7 flex-1 cursor-pointer items-center px-[6px] outline-none focus-visible:rounded-full focus-visible:ring-2 focus-visible:ring-[#111111]/40 dark:focus-visible:ring-[#F5F5F7]/40"
        >
          <div ref={trackRef} className="relative flex h-4 w-full items-center">
            <div className="pointer-events-none absolute inset-x-0 h-1.5 overflow-hidden rounded-full bg-black/[0.11] transition-colors duration-150 group-hover/popslider:bg-black/[0.16] dark:bg-white/[0.15] dark:group-hover/popslider:bg-white/[0.22]">
              <div
                className={`h-full w-full origin-left rounded-full motion-reduce:transition-none ${
                  isDragging ? 'will-change-transform transition-none' : 'transition-transform duration-75 ease-out'
                } ${
                  isBoosted
                    ? 'bg-amber-500'
                    : 'bg-[#111111] dark:bg-[#F5F5F7]'
                }`}
                style={{ transform: `scaleX(${ratio})` }}
              />
            </div>

            {/* 100% nominal (0 dB) unity detent tick */}
            <div
              aria-hidden="true"
              className={`pointer-events-none absolute top-1/2 h-3 w-[1.5px] -translate-x-1/2 -translate-y-1/2 rounded-full transition-colors duration-150 ${
                volume === 100
                  ? 'bg-[#111111]/60 dark:bg-[#F5F5F7]/70'
                  : isBoosted
                    ? 'bg-amber-500/70 dark:bg-amber-400/75'
                    : 'bg-black/25 dark:bg-white/30'
              }`}
              style={{ left: `${UNITY_TICK_PERCENT}%` }}
            />

            {/* Tactile GPU-composited thumb */}
            <div
              aria-hidden="true"
              className={`pointer-events-none absolute inset-0 flex items-center motion-reduce:transition-none ${
                isDragging ? 'will-change-transform transition-none' : 'transition-transform duration-75 ease-out'
              }`}
              style={{ transform: `translate3d(${ratio * 100}%, 0, 0)` }}
            >
              <span
                className={`-ml-[6px] h-3 w-3 shrink-0 rounded-full border-[1.5px] shadow-xs transition-transform duration-150 ease-out motion-reduce:transition-none ${
                  isBoosted
                    ? 'border-white bg-amber-500 dark:border-[#18181B] dark:bg-amber-400'
                    : 'border-white bg-[#111111] dark:border-[#18181B] dark:bg-[#F5F5F7]'
                } ${
                  isDragging ? 'scale-120' : 'scale-100 group-hover/popslider:scale-110'
                }`}
              />
            </div>
          </div>
        </div>
      </div>

      {/* Quick preset chips */}
      <div className="mt-3 flex items-center justify-between gap-1.5">
        {VOLUME_PRESETS.map((preset) => (
          <button
            key={preset}
            type="button"
            onClick={() => void setVolume(preset)}
            className={`flex-1 rounded-lg py-1 text-[11px] font-medium tabular-nums transition ${
              volume === preset
                ? 'bg-[#111111] text-white dark:bg-[#F5F5F7] dark:text-[#111111]'
                : 'bg-black/[0.045] text-[#6E6E73] hover:bg-black/[0.08] hover:text-[#111111] dark:bg-white/[0.07] dark:text-[#98989F] dark:hover:bg-white/[0.12] dark:hover:text-white'
            }`}
          >
            {preset}%
          </button>
        ))}
      </div>
    </motion.div>
  );
};
