import React, { useEffect, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import { MAX_VOLUME, sanitizeArtistName, sanitizeTrackTitle } from '@kaijin-re-zero/shared';
import {
  Heart,
  Infinity as InfinityIcon,
  ListMusic,
  Loader2,
  Maximize2,
  Pause,
  Play,
  Repeat,
  Repeat1,
  Shuffle,
  SkipBack,
  SkipForward,
  SlidersHorizontal,
  Volume1,
  Volume2,
  VolumeX,
} from 'lucide-react';
import { animationScheduler } from '@/lib/animationScheduler';
import { volumeToDecibels } from '@/lib/audioDsp';
import { buildPlayerWashBackground } from '@/lib/colorExtractor';
import { formatSourceLabel, formatTime } from '@/lib/format';
import { localAudioEngine } from '@/lib/localAudioEngine';
import { computeSeekFromPointer } from '@/lib/seekMath';
import { useLibraryStore } from '@/store/useLibraryStore';
import { usePlayerStore } from '@/store/usePlayerStore';
import { isDarkTheme, useUiStore } from '@/store/useUiStore';
import { ArtworkImage } from './ArtworkImage';
import { EqFilterPopover } from './EqFilterPopover';
import { ProgressWaterWave } from './ProgressWaterWave';
import { VolumePopover } from './VolumePopover';

const UNITY_TICK_PERCENT = (100 / MAX_VOLUME) * 100;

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

export const PlayerDock: React.FC = () => {
  const player = usePlayerStore((s) => s.player);
  const speedFx = usePlayerStore((s) => s.speedFx);
  const upcomingCount = usePlayerStore((s) => s.queue.upcoming.length);
  const pastelTheme = usePlayerStore((s) => s.pastelTheme);

  const togglePlayback = usePlayerStore((s) => s.togglePlayback);
  const skipTrack = usePlayerStore((s) => s.skipTrack);
  const previousTrack = usePlayerStore((s) => s.previousTrack);
  const seekTo = usePlayerStore((s) => s.seekTo);
  const setVolume = usePlayerStore((s) => s.setVolume);
  const cycleLoop = usePlayerStore((s) => s.cycleLoop);
  const shuffleQueue = usePlayerStore((s) => s.shuffleQueue);
  const toggleAutoplay = usePlayerStore((s) => s.toggleAutoplay);

  const favoriteIds = useLibraryStore((s) => s.favoriteIds);
  const toggleFavorite = useLibraryStore((s) => s.toggleFavorite);

  const theme = useUiStore((s) => s.theme);
  const activePopover = useUiStore((s) => s.activePopover);
  const togglePopover = useUiStore((s) => s.togglePopover);
  const setActivePopover = useUiStore((s) => s.setActivePopover);
  const queueDrawerOpen = useUiStore((s) => s.queueDrawerOpen);
  const toggleQueueDrawer = useUiStore((s) => s.toggleQueueDrawer);
  const expandedOpen = useUiStore((s) => s.expandedNowPlayingOpen);
  const toggleExpandedNowPlaying = useUiStore((s) => s.toggleExpandedNowPlaying);
  const openTrackContextMenu = useUiStore((s) => s.openTrackContextMenu);
  const pushRoute = useUiStore((s) => s.pushRoute);

  const seekSurfaceRef = useRef<HTMLDivElement | null>(null);
  const washFillRef = useRef<HTMLDivElement | null>(null);
  const playheadWrapRef = useRef<HTMLDivElement | null>(null);
  const ghostRef = useRef<HTMLDivElement | null>(null);
  const tooltipRef = useRef<HTMLDivElement | null>(null);
  const tooltipTimeRef = useRef<HTMLSpanElement | null>(null);
  const tooltipDurRef = useRef<HTMLSpanElement | null>(null);
  const timeReadoutRef = useRef<HTMLSpanElement | null>(null);
  const externalProgressRef = useRef<number>(0);
  const seekBoundsRef = useRef<{ left: number; width: number } | null>(null);
  const pendingPointerXRef = useRef<number>(0);
  const dragTimeMsRef = useRef<number>(0);
  const seekFramePendingRef = useRef(false);
  const lastHoverFrameAtRef = useRef(0);
  const hoverVisibleRef = useRef(false);
  const lastHoverXPxRef = useRef(-1);
  const lastTooltipTimeRef = useRef('');
  const lastTooltipDurRef = useRef('');
  const lastReadoutTextRef = useRef('');

  const popoversRef = useRef<HTMLDivElement | null>(null);
  const volumeControlRef = useRef<HTMLDivElement | null>(null);
  const volumeTrackRef = useRef<HTMLDivElement | null>(null);
  const lastNonZeroVolumeRef = useRef<number>(player.volume > 0 ? player.volume : 80);
  const volumeRef = useRef<number>(player.volume);
  const draggingRef = useRef(false);
  const activePointerIdRef = useRef<number | null>(null);
  const volumeDraggingRef = useRef(false);
  const volumePointerIdRef = useRef<number | null>(null);

  const [heartBurstKey, setHeartBurstKey] = useState(0);
  const [isDraggingVolume, setIsDraggingVolume] = useState(false);
  const [showBufferingSpinner, setShowBufferingSpinner] = useState(false);
  const seekSnapTimerRef = useRef<number | null>(null);
  const bufferingSpinnerTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      seekFramePendingRef.current = false;
      animationScheduler.unregister('player-seek-drag');
      if (seekSnapTimerRef.current !== null) {
        window.clearTimeout(seekSnapTimerRef.current);
        seekSnapTimerRef.current = null;
      }
      if (bufferingSpinnerTimerRef.current !== null) {
        window.clearTimeout(bufferingSpinnerTimerRef.current);
        bufferingSpinnerTimerRef.current = null;
      }
    };
  }, []);

  volumeRef.current = player.volume;
  if (!volumeDraggingRef.current && player.volume > 0) {
    lastNonZeroVolumeRef.current = player.volume;
  }

  const track = player.currentTrack;
  const durationMs = player.durationMs || track?.durationMs || 0;
  const canSeek = Boolean(track && track.isSeekable && !track.isStream && durationMs > 0);
  const isBuffering = Boolean(
    track && (player.status === 'loading' || player.status === 'buffering' || player.buffering),
  );
  const isPlaying = player.status === 'playing' || (player.playing && !player.paused && player.status !== 'error');
  const isFavorited = Boolean(
    track && (favoriteIds[track.identifier] || player.isFavorited),
  );

  // Delay buffering spinner by 200ms so fast buffered seeks never flash
  useEffect(() => {
    if (bufferingSpinnerTimerRef.current !== null) {
      window.clearTimeout(bufferingSpinnerTimerRef.current);
      bufferingSpinnerTimerRef.current = null;
    }
    if (!isBuffering) {
      setShowBufferingSpinner(false);
      return;
    }
    bufferingSpinnerTimerRef.current = window.setTimeout(() => {
      bufferingSpinnerTimerRef.current = null;
      setShowBufferingSpinner(true);
    }, 200);
  }, [isBuffering]);

  const hasCustomAudio =
    player.filters.activePresets.length > 0 ||
    (player.filters.eqPreset && player.filters.eqPreset.toLowerCase() !== 'flat') ||
    Math.abs(speedFx.speed - 1.0) > 0.005 ||
    Math.abs(speedFx.pitchSemitones) > 0.05 ||
    speedFx.reverbEnabled;

  const initialPosMs = usePlayerStore.getState().displayPositionMs;
  const initialRatio =
    durationMs > 0 ? Math.max(0, Math.min(1, initialPosMs / durationMs)) : 0;
  externalProgressRef.current = track?.isStream ? 1 : initialRatio;

  const cleanTitle = track ? sanitizeTrackTitle(track.title, track.author) : '';
  const cleanArtist = track ? sanitizeArtistName(track.author) : '';

  const applyVisualProgress = (posMs: number, durMs: number, _instant = false) => {
    const safeDur = durMs > 0 ? durMs : durationMs;
    const isLive = Boolean(track?.isStream);
    const ratio = isLive ? 1 : safeDur > 0 ? Math.max(0, Math.min(1, posMs / safeDur)) : 0;
    externalProgressRef.current = ratio;
    const wash = washFillRef.current;
    if (wash) {
      wash.style.transform = `scaleX(${ratio})`;
    }
    const ph = playheadWrapRef.current;
    if (ph) {
      ph.style.transform = `translate3d(${ratio * 100}%, 0, 0)`;
      ph.style.opacity = !isLive && ratio > 0.002 && ratio < 0.998 ? '1' : '0';
    }
    const readout = timeReadoutRef.current;
    if (readout && !isLive && !isBuffering) {
      const nextReadout = `${formatTime(posMs)} / ${formatTime(safeDur)}`;
      if (nextReadout !== lastReadoutTextRef.current) {
        lastReadoutTextRef.current = nextReadout;
        readout.textContent = nextReadout;
      }
    }
  };

  const hideHoverRefs = () => {
    if (!draggingRef.current) {
      seekFramePendingRef.current = false;
      animationScheduler.unregister('player-seek-drag');
    }
    if (!hoverVisibleRef.current) return;
    hoverVisibleRef.current = false;
    lastHoverXPxRef.current = -1;
    if (ghostRef.current) {
      ghostRef.current.style.opacity = '0';
      ghostRef.current.style.willChange = 'auto';
    }
    if (tooltipRef.current) {
      tooltipRef.current.style.opacity = '0';
      tooltipRef.current.style.willChange = 'auto';
    }
  };

  const applyHoverRefs = (xPx: number, timeMs: number, barWidth: number) => {
    const rx = Math.round(xPx);
    const clampedX = Math.round(Math.max(46, Math.min(Math.max(46, barWidth - 46), xPx)));
    if (hoverVisibleRef.current && rx === lastHoverXPxRef.current) return;

    const ghost = ghostRef.current;
    const tip = tooltipRef.current;
    if (!hoverVisibleRef.current) {
      hoverVisibleRef.current = true;
      if (ghost) {
        ghost.style.willChange = 'transform, opacity';
        ghost.style.opacity = '1';
      }
      if (tip) {
        tip.style.willChange = 'transform, opacity';
        tip.style.opacity = '1';
      }
    }
    lastHoverXPxRef.current = rx;

    if (ghost) {
      ghost.style.transform = `translate3d(${rx}px, 0, 0)`;
    }
    if (tip) {
      tip.style.transform = `translate3d(${clampedX}px, 0, 0) translateX(-50%)`;
    }
    if (tooltipTimeRef.current) {
      const nextTimeText = formatTime(timeMs);
      if (nextTimeText !== lastTooltipTimeRef.current) {
        lastTooltipTimeRef.current = nextTimeText;
        tooltipTimeRef.current.textContent = nextTimeText;
      }
    }
    if (tooltipDurRef.current) {
      const nextDurText = `/ ${formatTime(durationMs)}`;
      if (nextDurText !== lastTooltipDurRef.current) {
        lastTooltipDurRef.current = nextDurText;
        tooltipDurRef.current.textContent = nextDurText;
      }
    }
  };

  // Measure dock bounds once on resize/pointerenter rather than every pointermove pixel
  useEffect(() => {
    const el = seekSurfaceRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => {
      seekBoundsRef.current = null;
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Drive progress wash, playhead & time readout directly via LocalAudioEngine refs (0 React re-renders!)
  useEffect(() => {
    lastTooltipTimeRef.current = '';
    lastTooltipDurRef.current = '';
    lastReadoutTextRef.current = '';
    const livePos = track ? localAudioEngine.getPositionMs() : 0;
    const liveDur = (track ? localAudioEngine.getDurationMs() : 0) || durationMs;
    applyVisualProgress(livePos > 0 ? livePos : usePlayerStore.getState().displayPositionMs, liveDur, true);

    return localAudioEngine.subscribePosition((posMs, durMs) => {
      if (draggingRef.current) return;
      applyVisualProgress(posMs, durMs || durationMs, false);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [track?.identifier, track?.isStream, durationMs, isBuffering]);

  const readBoundsOnce = () => {
    if (seekBoundsRef.current && seekBoundsRef.current.width > 0) {
      return seekBoundsRef.current;
    }
    const el = seekSurfaceRef.current;
    if (!el) return null;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0) return null;
    const bounds = { left: rect.left, width: rect.width };
    seekBoundsRef.current = bounds;
    return bounds;
  };

  const computeFromClientX = (clientX: number): { ratio: number; xPx: number; timeMs: number; width: number } | null => {
    if (!canSeek) return null;
    const bounds = readBoundsOnce();
    if (!bounds) return null;
    const res = computeSeekFromPointer(clientX, bounds.left, bounds.width, durationMs);
    return { ...res, width: bounds.width };
  };

  useEffect(() => {
    if (activePopover !== 'eq' && activePopover !== 'volume') return;
    const onPointerDown = (e: PointerEvent) => {
      if (popoversRef.current && !popoversRef.current.contains(e.target as Node)) {
        setActivePopover(null);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented) {
        e.preventDefault();
        e.stopPropagation();
        setActivePopover(null);
      }
    };
    window.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [activePopover, setActivePopover]);

  useEffect(() => {
    const el = volumeControlRef.current;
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
    return () => {
      el.removeEventListener('wheel', onWheel);
    };
  }, [setVolume]);

  const scheduleSeekVisualFrame = () => {
    if (seekFramePendingRef.current) return;
    seekFramePendingRef.current = true;
    animationScheduler.register('player-seek-drag', {
      maxFps: draggingRef.current ? 0 : 60,
      allowInLowPower: true,
      onFrame: (now) => {
        if (!draggingRef.current && lastHoverFrameAtRef.current > 0 && now - lastHoverFrameAtRef.current < 15.5) {
          return true;
        }
        lastHoverFrameAtRef.current = now;
        seekFramePendingRef.current = false;
        const computed = computeFromClientX(pendingPointerXRef.current);
        if (!computed) return false;
        applyHoverRefs(computed.xPx, computed.timeMs, computed.width);
        if (draggingRef.current) {
          dragTimeMsRef.current = computed.timeMs;
          applyVisualProgress(computed.timeMs, durationMs, true);
        }
        return false;
      },
    });
  };

  const handleSeekPointerEnter = () => {
    seekBoundsRef.current = null;
    readBoundsOnce();
  };

  const handleSeekPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || !canSeek) return;
    seekBoundsRef.current = null;
    const computed = computeFromClientX(e.clientX);
    if (!computed) return;
    draggingRef.current = true;
    activePointerIdRef.current = e.pointerId;
    pendingPointerXRef.current = e.clientX;
    dragTimeMsRef.current = computed.timeMs;
    if (washFillRef.current) washFillRef.current.style.willChange = 'transform';
    if (playheadWrapRef.current) playheadWrapRef.current.style.willChange = 'transform';
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // Ignore if pointer capture is unavailable
    }
    applyVisualProgress(computed.timeMs, durationMs, true);
    applyHoverRefs(computed.xPx, computed.timeMs, computed.width);
  };

  const handleSeekPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!canSeek) return;
    pendingPointerXRef.current = e.clientX;
    scheduleSeekVisualFrame();
  };

  const finishSeekDrag = (e: React.PointerEvent<HTMLDivElement>, commit: boolean) => {
    if (!draggingRef.current) return;
    draggingRef.current = false;
    seekFramePendingRef.current = false;
    animationScheduler.unregister('player-seek-drag');
    if (washFillRef.current) washFillRef.current.style.willChange = 'auto';
    if (playheadWrapRef.current) playheadWrapRef.current.style.willChange = 'auto';
    if (activePointerIdRef.current !== null) {
      try {
        if (e.currentTarget.hasPointerCapture(activePointerIdRef.current)) {
          e.currentTarget.releasePointerCapture(activePointerIdRef.current);
        }
      } catch {
        // Ignore release errors
      }
      activePointerIdRef.current = null;
    }
    if (commit) {
      const computed = computeFromClientX(e.clientX);
      const finalMs = computed ? computed.timeMs : dragTimeMsRef.current;
      applyVisualProgress(finalMs, durationMs, true);
      if (seekSnapTimerRef.current !== null) {
        window.clearTimeout(seekSnapTimerRef.current);
      }
      seekSnapTimerRef.current = window.setTimeout(() => {
        seekSnapTimerRef.current = null;
      }, 160);
      // Fire EXACTLY ONE real audio seek on pointer release
      void seekTo(finalMs);
    } else {
      applyVisualProgress(localAudioEngine.getPositionMs(), durationMs, true);
    }
    hideHoverRefs();
  };

  const handleSeekPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    finishSeekDrag(e, true);
  };

  const handleSeekPointerCancel = (e: React.PointerEvent<HTMLDivElement>) => {
    finishSeekDrag(e, false);
  };

  const handleSeekPointerLeave = () => {
    if (!draggingRef.current) {
      hideHoverRefs();
    }
  };

  const stopPointerDown = (e: React.PointerEvent) => {
    e.stopPropagation();
  };

  const handleFavoriteClick = () => {
    if (!track) return;
    if (!isFavorited) {
      setHeartBurstKey((k) => k + 1);
    }
    void toggleFavorite(track);
  };

  const handleToggleMute = () => {
    if (player.volume > 0) {
      lastNonZeroVolumeRef.current = player.volume;
      void setVolume(0);
    } else {
      void setVolume(lastNonZeroVolumeRef.current || 80);
    }
  };

  const updateVolumeFromClientX = (clientX: number) => {
    const el = volumeTrackRef.current;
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

  const handleVolumePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    e.stopPropagation();
    if (e.button !== 0) return;
    e.preventDefault();
    hideHoverRefs();
    volumeDraggingRef.current = true;
    volumePointerIdRef.current = e.pointerId;
    setIsDraggingVolume(true);
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // Ignore if pointer capture is unavailable
    }
    updateVolumeFromClientX(e.clientX);
  };

  const handleVolumePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    e.stopPropagation();
    if (!volumeDraggingRef.current) return;
    updateVolumeFromClientX(e.clientX);
  };

  const finishVolumeDrag = (e: React.PointerEvent<HTMLDivElement>) => {
    e.stopPropagation();
    if (!volumeDraggingRef.current) return;
    volumeDraggingRef.current = false;
    setIsDraggingVolume(false);
    if (volumePointerIdRef.current !== null) {
      try {
        if (e.currentTarget.hasPointerCapture(volumePointerIdRef.current)) {
          e.currentTarget.releasePointerCapture(volumePointerIdRef.current);
        }
      } catch {
        // Ignore release errors
      }
      volumePointerIdRef.current = null;
    }
    if (volumeRef.current > 0) {
      lastNonZeroVolumeRef.current = volumeRef.current;
    }
  };

  const handleVolumeKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const step = e.shiftKey ? 1 : 5;
    let next: number | null = null;
    if (e.key === 'ArrowRight' || e.key === 'ArrowUp') {
      next = Math.min(MAX_VOLUME, player.volume + step);
    } else if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') {
      next = Math.max(0, player.volume - step);
    } else if (e.key === 'PageUp') {
      next = Math.min(MAX_VOLUME, player.volume + 15);
    } else if (e.key === 'PageDown') {
      next = Math.max(0, player.volume - 15);
    } else if (e.key === 'Home') {
      next = 0;
    } else if (e.key === 'End') {
      next = MAX_VOLUME;
    }
    if (next !== null) {
      e.preventDefault();
      e.stopPropagation();
      if (next !== player.volume) {
        void setVolume(next);
      }
    }
  };

  const dark = isDarkTheme(theme);
  const washBackground = buildPlayerWashBackground(pastelTheme, dark);
  const edgeColor = dark ? '#22D3EE' : '#06B6D4';
  const waveAccentRgb = dark ? '34, 211, 238' : '6, 182, 212';
  const edgeGlow = '0 0 8px rgba(34, 211, 238, 0.55)';

  const volumeRatio = Math.max(0, Math.min(1, player.volume / MAX_VOLUME));
  const isVolumeBoosted = player.volume > 100;
  const volumeDb = volumeToDecibels(player.volume);
  const volumeDbLabel =
    player.volume === 0 ? 'Muted' : `${volumeDb > 0 ? '+' : ''}${volumeDb.toFixed(1)} dB`;
  const volumeReadout = `${player.volume}% (${volumeDbLabel})`;

  return (
    <footer className="relative z-30 shrink-0 select-none">
      {/* Main floating rounded dock: FULL-WIDTH clickable & draggable seek surface */}
      <div
        ref={seekSurfaceRef}
        onPointerEnter={handleSeekPointerEnter}
        onPointerDown={handleSeekPointerDown}
        onPointerMove={handleSeekPointerMove}
        onPointerUp={handleSeekPointerUp}
        onPointerCancel={handleSeekPointerCancel}
        onPointerLeave={handleSeekPointerLeave}
        className={`rz-dock-surface relative flex h-[84px] items-center justify-between gap-4 rounded-[22px] px-4 select-none ${
          canSeek ? 'cursor-ew-resize' : 'cursor-default'
        }`}
      >
        {/* Ref-driven Floating Timestamp Preview Tooltip (GPU transform only, 0 layouts/s on hover/drag) */}
        <div
          ref={tooltipRef}
          style={{
            opacity: 0,
            transform: 'translate3d(46px, 0, 0) translateX(-50%)',
            contain: 'layout style',
          }}
          className="pointer-events-none absolute left-0 -top-9 z-40 rounded-full bg-[#111111] px-2.5 py-1 text-[11px] font-semibold tabular-nums text-white shadow-md transition-opacity duration-100 dark:bg-[#F5F5F7] dark:text-[#111111]"
        >
          <span ref={tooltipTimeRef}>0:00</span>
          <span ref={tooltipDurRef} className="ml-1 opacity-55">
            / {formatTime(durationMs)}
          </span>
        </div>

        {/* Full-Width Clipped GPU-Composited Translucent Progress Wash & Playhead */}
        <div
          className="pointer-events-none absolute inset-0 z-0 isolate overflow-hidden rounded-[21px]"
          style={{ clipPath: 'inset(0 round 21px)' }}
        >
          {track && (
            <>
              <div
                ref={washFillRef}
                className="absolute inset-0 w-full origin-left"
                style={{
                  transform: `scaleX(${track.isStream ? 1 : initialRatio})`,
                  backgroundImage: washBackground,
                }}
              />
              <ProgressWaterWave
                progress={track.isStream ? 1 : initialRatio}
                externalProgressRef={externalProgressRef}
                isPlaying={isPlaying}
                accentRgb={waveAccentRgb}
                dark={dark}
              />
              <div
                ref={playheadWrapRef}
                className="absolute inset-0"
                style={{
                  transform: `translate3d(${initialRatio * 100}%, 0, 0)`,
                  opacity: !track.isStream && initialRatio > 0.002 && initialRatio < 0.998 ? 1 : 0,
                }}
              >
                <div
                  className="h-full w-[2px] -ml-[1px]"
                  style={{
                    backgroundColor: edgeColor,
                    boxShadow: edgeGlow,
                  }}
                />
              </div>
            </>
          )}

          {/* Buffering shimmer sweep (delayed 200ms so fast seeks never flash) */}
          {showBufferingSpinner && <div className="rz-buffer-sweep" />}

          {/* Subtle 1.5px hover ghost playhead */}
          <div
            ref={ghostRef}
            style={{ opacity: 0, transform: 'translate3d(0px, 0, 0)', contain: 'layout style' }}
            className="absolute inset-y-0 left-0 w-[1.5px] bg-black/25 dark:bg-white/30"
          />
        </div>

        {/* LEFT CLUSTER: Track Art + Sanitized Title/Artist (pointer-events-none) + Favorite Heart */}
        <div className="pointer-events-none relative z-10 flex h-full min-w-0 flex-1 items-center gap-3.5 pr-2">
          <AnimatePresence mode="wait">
            <motion.div
              key={track?.identifier ?? '__idle__'}
              initial={{ opacity: 0, y: 6 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -6 }}
              transition={{ duration: 0.2, ease: 'easeOut' }}
              className="pointer-events-none flex min-w-0 flex-1 items-center gap-3.5"
            >
              <motion.button
                type="button"
                onPointerDown={stopPointerDown}
                whileHover={track ? { scale: 1.04 } : undefined}
                whileTap={track ? { scale: 0.96 } : undefined}
                disabled={!track}
                onClick={(e) => {
                  e.stopPropagation();
                  toggleExpandedNowPlaying();
                }}
                onContextMenu={(e) => {
                  if (!track) return;
                  e.preventDefault();
                  e.stopPropagation();
                  openTrackContextMenu(track, e.clientX, e.clientY, { allowDismissFromHome: false });
                }}
                title={track ? 'Open Expanded Now Playing & Lyrics' : undefined}
                className="pointer-events-auto group relative h-[54px] w-[54px] shrink-0 cursor-pointer overflow-hidden rounded-xl shadow-xs disabled:pointer-events-none"
              >
                <ArtworkImage
                  src={track?.artworkUrl}
                  fallbackVideoId={track?.identifier}
                  eager
                  alt={cleanTitle || 'Nothing playing'}
                  className="h-full w-full"
                  iconSize={22}
                />
                {showBufferingSpinner && (
                  <span className="absolute inset-0 flex items-center justify-center bg-black/40 text-white">
                    <Loader2 size={20} className="animate-spin" />
                  </span>
                )}
                {track && !showBufferingSpinner && (
                  <span className="absolute inset-0 flex items-center justify-center bg-black/35 text-white opacity-0 transition-opacity group-hover:opacity-100">
                    <Maximize2 size={16} />
                  </span>
                )}
              </motion.button>

              <div className="rz-title-fade pointer-events-none min-w-0 flex-1 pr-2">
                {track ? (
                  <>
                    <p
                      title={cleanTitle}
                      className="block max-w-full truncate text-left text-[14px] font-semibold leading-snug text-[#111111] dark:text-[#F5F5F7]"
                    >
                      {cleanTitle}
                    </p>
                    <div className="mt-0.5 flex items-center gap-1.5 text-[12px] text-[#6E6E73] dark:text-[#98989F]">
                      {showBufferingSpinner && (
                        <span className="flex shrink-0 items-center gap-1 rounded-full bg-black/[0.06] px-2 py-[1px] text-[10.5px] font-semibold text-[#111111] dark:bg-white/[0.1] dark:text-[#F5F5F7]">
                          Buffering
                          <span className="flex items-end gap-[2px] pb-[1px]">
                            <span className="rz-buffer-dot" />
                            <span className="rz-buffer-dot" style={{ animationDelay: '0.15s' }} />
                            <span className="rz-buffer-dot" style={{ animationDelay: '0.3s' }} />
                          </span>
                        </span>
                      )}
                      <button
                        type="button"
                        onPointerDown={stopPointerDown}
                        onClick={(e) => {
                          e.stopPropagation();
                          pushRoute({ view: 'artist', artistName: cleanArtist });
                        }}
                        onContextMenu={(e) => {
                          e.preventDefault();
                          e.stopPropagation();
                          openTrackContextMenu(track, e.clientX, e.clientY, {
                            allowDismissFromHome: false,
                          });
                        }}
                        className="pointer-events-auto truncate text-left transition hover:text-[#111111] hover:underline dark:hover:text-[#F5F5F7]"
                      >
                        {cleanArtist}
                      </button>
                      <span className="opacity-45">•</span>
                      <span className="hidden xl:inline shrink-0 text-[11px]">
                        {formatSourceLabel(track.source)}
                      </span>
                    </div>
                  </>
                ) : (
                  <div>
                    <p className="text-[13.5px] font-semibold text-[#111111] dark:text-[#F5F5F7]">
                      Nothing Playing
                    </p>
                    <p className="mt-0.5 truncate text-[12px] text-[#6E6E73] dark:text-[#98989F]">
                      Pick any track to start listening
                    </p>
                  </div>
                )}
              </div>
            </motion.div>
          </AnimatePresence>

          {track && (
            <motion.button
              type="button"
              onPointerDown={stopPointerDown}
              whileTap={{ scale: 0.85 }}
              onClick={(e) => {
                e.stopPropagation();
                handleFavoriteClick();
              }}
              title={isFavorited ? 'Remove from Favorites' : 'Save to Favorites'}
              aria-label={isFavorited ? 'Remove from favorites' : 'Save to favorites'}
              className={`pointer-events-auto relative z-10 flex h-9 w-9 shrink-0 cursor-pointer items-center justify-center rounded-full transition ${
                isFavorited
                  ? 'text-rose-500 hover:bg-black/[0.06] dark:hover:bg-white/[0.08]'
                  : 'text-[#6E6E73] hover:bg-black/[0.06] hover:text-[#111111] dark:text-[#98989F] dark:hover:bg-white/[0.08] dark:hover:text-white'
              }`}
            >
              {heartBurstKey > 0 && isFavorited && (
                <motion.span
                  key={heartBurstKey}
                  initial={{ scale: 0.5, opacity: 0.9 }}
                  animate={{ scale: 1.9, opacity: 0 }}
                  transition={{ duration: 0.45, ease: 'easeOut' }}
                  className="pointer-events-none absolute inset-0 rounded-full border-2 border-rose-500"
                />
              )}
              <motion.span
                key={`${isFavorited ? 'fav' : 'unfav'}-${heartBurstKey}`}
                initial={isFavorited && heartBurstKey > 0 ? { scale: 0.6 } : false}
                animate={{ scale: 1 }}
                transition={{ type: 'spring', stiffness: 520, damping: 18 }}
              >
                <Heart size={17} fill={isFavorited ? 'currentColor' : 'none'} />
              </motion.span>
            </motion.button>
          )}
        </div>

        {/* CENTER CLUSTER: Previous, Solid Circular Play/Pause, Next */}
        <div
          onPointerDown={stopPointerDown}
          onPointerMove={(e) => {
            e.stopPropagation();
            hideHoverRefs();
          }}
          onClick={(e) => e.stopPropagation()}
          className="pointer-events-auto relative z-10 flex shrink-0 items-center gap-2.5 cursor-default"
        >
          <motion.button
            whileTap={{ scale: 0.9 }}
            type="button"
            disabled={!track}
            onClick={() => void previousTrack()}
            title="Previous Track"
            aria-label="Previous track"
            className="flex h-9 w-9 items-center justify-center rounded-full text-[#111111] transition hover:bg-black/[0.06] disabled:opacity-35 dark:text-[#F5F5F7] dark:hover:bg-white/[0.1]"
          >
            <SkipBack size={18} fill="currentColor" />
          </motion.button>

          <motion.button
            whileHover={track ? { scale: 1.06 } : undefined}
            whileTap={track ? { scale: 0.92 } : undefined}
            type="button"
            disabled={!track}
            onClick={() => void togglePlayback()}
            title={isBuffering ? 'Buffering… (click to start now)' : isPlaying ? 'Pause' : 'Play'}
            aria-label={isBuffering ? 'Buffering' : isPlaying ? 'Pause' : 'Play'}
            className="flex h-11 w-11 items-center justify-center rounded-full bg-[#111111] text-white shadow-sm disabled:opacity-35 dark:bg-[#F5F5F7] dark:text-[#111111]"
          >
            {showBufferingSpinner ? (
              <Loader2 size={18} className="animate-spin" />
            ) : isPlaying ? (
              <Pause size={18} fill="currentColor" />
            ) : (
              <Play size={18} fill="currentColor" className="translate-x-[1px]" />
            )}
          </motion.button>

          <motion.button
            whileTap={{ scale: 0.9 }}
            type="button"
            disabled={!track}
            onClick={() => void skipTrack()}
            title="Next Track"
            aria-label="Next track"
            className="flex h-9 w-9 items-center justify-center rounded-full text-[#111111] transition hover:bg-black/[0.06] disabled:opacity-35 dark:text-[#F5F5F7] dark:hover:bg-white/[0.1]"
          >
            <SkipForward size={18} fill="currentColor" />
          </motion.button>
        </div>

        {/* RIGHT CLUSTER: Compact rounded control pill + always-visible inline volume slider + spring popovers */}
        <div
          ref={popoversRef}
          className="pointer-events-none relative z-10 flex flex-1 items-center justify-end gap-2"
        >
          {track && (
            <span
              ref={timeReadoutRef}
              className="pointer-events-none hidden xl:inline-block text-[11px] font-medium tabular-nums text-[#6E6E73] dark:text-[#98989F] mr-1"
            >
              {showBufferingSpinner
                ? 'Buffering…'
                : track.isStream
                  ? 'LIVE'
                  : `${formatTime(initialPosMs)} / ${formatTime(durationMs)}`}
            </span>
          )}

          <div
            onPointerDown={stopPointerDown}
            onPointerMove={(e) => {
              e.stopPropagation();
              hideHoverRefs();
            }}
            onClick={(e) => e.stopPropagation()}
            className="pointer-events-auto relative flex cursor-default items-center gap-0.5 rounded-full bg-black/[0.045] p-1 dark:bg-white/[0.08]"
          >
            <button
              type="button"
              onClick={() => void shuffleQueue()}
              title="Shuffle Queue"
              aria-label="Shuffle queue"
              className="flex h-8 w-8 items-center justify-center rounded-full text-[#6E6E73] transition hover:bg-black/[0.07] hover:text-[#111111] dark:text-[#98989F] dark:hover:bg-white/[0.12] dark:hover:text-white"
            >
              <Shuffle size={15} />
            </button>

            <button
              type="button"
              onClick={() => void cycleLoop()}
              title={`Loop: ${player.loop === 'off' ? 'Off' : player.loop === 'queue' ? 'Queue' : 'Track'}`}
              aria-label="Cycle repeat mode"
              className={`flex h-8 w-8 items-center justify-center rounded-full transition ${
                player.loop !== 'off'
                  ? 'bg-[#111111] text-white dark:bg-[#F5F5F7] dark:text-[#111111]'
                  : 'text-[#6E6E73] hover:bg-black/[0.07] hover:text-[#111111] dark:text-[#98989F] dark:hover:bg-white/[0.12] dark:hover:text-white'
              }`}
            >
              {player.loop === 'track' ? <Repeat1 size={15} /> : <Repeat size={15} />}
            </button>

            <button
              type="button"
              onClick={() => togglePopover('eq')}
              title="Equalizer & Audio Filters"
              aria-label="Equalizer and audio filters"
              className={`relative flex h-8 w-8 items-center justify-center rounded-full transition ${
                activePopover === 'eq'
                  ? 'bg-[#111111] text-white dark:bg-[#F5F5F7] dark:text-[#111111]'
                  : 'text-[#6E6E73] hover:bg-black/[0.07] hover:text-[#111111] dark:text-[#98989F] dark:hover:bg-white/[0.12] dark:hover:text-white'
              }`}
            >
              <SlidersHorizontal size={15} />
              {hasCustomAudio && activePopover !== 'eq' && (
                <span className="absolute right-1.5 top-1.5 h-1.5 w-1.5 rounded-full bg-[#111111] dark:bg-[#F5F5F7]" />
              )}
            </button>

            <button
              type="button"
              onClick={() => void toggleAutoplay()}
              title={player.autoplay ? 'Autoplay: On' : 'Autoplay: Off'}
              aria-label="Toggle autoplay"
              className={`flex h-8 w-8 items-center justify-center rounded-full transition ${
                player.autoplay
                  ? 'bg-[#111111] text-white dark:bg-[#F5F5F7] dark:text-[#111111]'
                  : 'text-[#6E6E73] hover:bg-black/[0.07] hover:text-[#111111] dark:text-[#98989F] dark:hover:bg-white/[0.12] dark:hover:text-white'
              }`}
            >
              <InfinityIcon size={16} />
            </button>

            {/* Always-visible compact inline volume control (md+) + click-to-toggle popover fallback (< md) */}
            <div
              ref={volumeControlRef}
              className="flex h-8 shrink-0 items-center"
            >
              {/* Narrow-window (< md) fallback: strictly click-to-toggle VolumePopover (never hover) */}
              <button
                type="button"
                onClick={() => togglePopover('volume')}
                title={`Volume: ${volumeReadout} (click to adjust, scroll to change)`}
                aria-label={`Volume ${player.volume}%`}
                aria-expanded={activePopover === 'volume'}
                aria-haspopup="dialog"
                className={`flex md:hidden h-8 w-8 shrink-0 items-center justify-center rounded-full transition ${
                  activePopover === 'volume'
                    ? 'bg-[#111111] text-white dark:bg-[#F5F5F7] dark:text-[#111111]'
                    : isVolumeBoosted
                      ? 'text-amber-700 hover:bg-black/[0.07] dark:text-amber-400 dark:hover:bg-white/[0.12]'
                      : 'text-[#6E6E73] hover:bg-black/[0.07] hover:text-[#111111] dark:text-[#98989F] dark:hover:bg-white/[0.12] dark:hover:text-white'
                }`}
              >
                {player.volume === 0 ? (
                  <VolumeX size={15} />
                ) : player.volume < 50 ? (
                  <Volume1 size={15} />
                ) : (
                  <Volume2 size={15} />
                )}
              </button>

              {/* Standard width (md+): mute toggle + fixed-width always-visible inline slider */}
              <div className="hidden md:flex h-8 shrink-0 items-center gap-1">
                <span
                  aria-hidden="true"
                  className="mx-0.5 h-4 w-px shrink-0 bg-black/[0.08] dark:bg-white/[0.12]"
                />
                <button
                  type="button"
                  onClick={handleToggleMute}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    togglePopover('volume');
                  }}
                  title={`Volume: ${volumeReadout} (click to ${player.volume === 0 ? 'unmute' : 'mute'}, scroll to adjust, right-click for presets)`}
                  aria-label={player.volume === 0 ? 'Unmute' : 'Mute'}
                  className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-full transition ${
                    activePopover === 'volume'
                      ? 'bg-[#111111] text-white dark:bg-[#F5F5F7] dark:text-[#111111]'
                      : isVolumeBoosted
                        ? 'text-amber-700 hover:bg-black/[0.07] dark:text-amber-400 dark:hover:bg-white/[0.12]'
                        : 'text-[#6E6E73] hover:bg-black/[0.07] hover:text-[#111111] dark:text-[#98989F] dark:hover:bg-white/[0.12] dark:hover:text-white'
                  }`}
                >
                  {player.volume === 0 ? (
                    <VolumeX size={15} />
                  ) : player.volume < 50 ? (
                    <Volume1 size={15} />
                  ) : (
                    <Volume2 size={15} />
                  )}
                </button>

                <div
                  role="slider"
                  tabIndex={0}
                  aria-label="Volume"
                  aria-valuemin={0}
                  aria-valuemax={MAX_VOLUME}
                  aria-valuenow={player.volume}
                  aria-valuetext={volumeReadout}
                  title={`Volume: ${volumeReadout} (drag or scroll, double-click for 100%)`}
                  onPointerDown={handleVolumePointerDown}
                  onPointerMove={handleVolumePointerMove}
                  onPointerUp={finishVolumeDrag}
                  onPointerCancel={finishVolumeDrag}
                  onLostPointerCapture={finishVolumeDrag}
                  onDoubleClick={(e) => {
                    e.stopPropagation();
                    void setVolume(100);
                  }}
                  onKeyDown={handleVolumeKeyDown}
                  className="group/volslider relative flex h-8 w-[96px] shrink-0 cursor-pointer items-center px-[5px] outline-none focus-visible:rounded-full focus-visible:ring-2 focus-visible:ring-[#111111]/40 dark:focus-visible:ring-[#F5F5F7]/40"
                >
                  <div
                    ref={volumeTrackRef}
                    className="relative flex h-4 w-full items-center"
                  >
                    {/* Track rail + GPU-composited active fill */}
                    <div className="pointer-events-none absolute inset-x-0 h-[4px] overflow-hidden rounded-full bg-black/[0.14] transition-colors duration-150 group-hover/volslider:bg-black/[0.19] dark:bg-white/[0.18] dark:group-hover/volslider:bg-white/[0.25]">
                      <div
                        className={`h-full w-full origin-left rounded-full motion-reduce:transition-none ${
                          isDraggingVolume ? 'will-change-transform transition-none' : 'transition-transform duration-100 ease-out'
                        } ${
                          isVolumeBoosted
                            ? 'bg-amber-500'
                            : 'bg-[#111111] dark:bg-[#F5F5F7]'
                        }`}
                        style={{ transform: `scaleX(${volumeRatio})` }}
                      />
                    </div>

                    {/* 100% unity (0 dB) detent tick */}
                    <div
                      aria-hidden="true"
                      className={`pointer-events-none absolute top-1/2 h-2.5 w-[1.5px] -translate-x-1/2 -translate-y-1/2 rounded-full transition-colors duration-150 ${
                        player.volume === 100
                          ? 'bg-[#111111]/60 dark:bg-[#F5F5F7]/70'
                          : isVolumeBoosted
                            ? 'bg-amber-500/70 dark:bg-amber-400/75'
                            : 'bg-black/25 dark:bg-white/30'
                      }`}
                      style={{ left: `${UNITY_TICK_PERCENT}%` }}
                    />

                    {/* Subtle thumb: revealed ONLY on direct slider hover, focus-visible, or active drag */}
                    <div
                      aria-hidden="true"
                      className={`pointer-events-none absolute inset-0 flex items-center motion-reduce:transition-none ${
                        isDraggingVolume ? 'will-change-transform transition-none' : 'transition-transform duration-100 ease-out'
                      }`}
                      style={{ transform: `translate3d(${volumeRatio * 100}%, 0, 0)` }}
                    >
                      <span
                        className={`-ml-[5.5px] h-[11px] w-[11px] shrink-0 rounded-full border-[1.5px] shadow-xs transition-[opacity,transform] duration-150 ease-out motion-reduce:transition-none ${
                          isVolumeBoosted
                            ? 'border-white bg-amber-500 dark:border-[#18181B] dark:bg-amber-400'
                            : 'border-white bg-[#111111] dark:border-[#18181B] dark:bg-[#F5F5F7]'
                        } ${
                          isDraggingVolume
                            ? 'scale-110 opacity-100'
                            : 'scale-75 opacity-0 group-hover/volslider:scale-100 group-hover/volslider:opacity-100 group-focus-visible/volslider:scale-100 group-focus-visible/volslider:opacity-100'
                        }`}
                      />
                    </div>
                  </div>
                </div>

                <span
                  aria-hidden="true"
                  className="mx-0.5 h-4 w-px shrink-0 bg-black/[0.08] dark:bg-white/[0.12]"
                />
              </div>
            </div>

            <button
              type="button"
              onClick={toggleExpandedNowPlaying}
              title="Expanded Now Playing & Synced Lyrics"
              aria-label="Toggle expanded now playing"
              className={`flex h-8 w-8 items-center justify-center rounded-full transition ${
                expandedOpen
                  ? 'bg-[#111111] text-white dark:bg-[#F5F5F7] dark:text-[#111111]'
                  : 'text-[#6E6E73] hover:bg-black/[0.07] hover:text-[#111111] dark:text-[#98989F] dark:hover:bg-white/[0.12] dark:hover:text-white'
              }`}
            >
              <Maximize2 size={14} />
            </button>

            <button
              type="button"
              onClick={toggleQueueDrawer}
              title="Queue Drawer"
              aria-label="Toggle queue drawer"
              className={`relative flex h-8 items-center justify-center gap-1 rounded-full px-2 transition ${
                queueDrawerOpen
                  ? 'bg-[#111111] text-white dark:bg-[#F5F5F7] dark:text-[#111111]'
                  : 'text-[#6E6E73] hover:bg-black/[0.07] hover:text-[#111111] dark:text-[#98989F] dark:hover:bg-white/[0.12] dark:hover:text-white'
              }`}
            >
              <ListMusic size={15} />
              {upcomingCount > 0 && (
                <span className="text-[10.5px] font-semibold tabular-nums">
                  {upcomingCount > 99 ? '99+' : upcomingCount}
                </span>
              )}
            </button>

            <AnimatePresence>
              {activePopover === 'eq' && <EqFilterPopover key="eq-popover" />}
              {activePopover === 'volume' && <VolumePopover key="volume-popover" />}
            </AnimatePresence>
          </div>
        </div>
      </div>
    </footer>
  );
};
