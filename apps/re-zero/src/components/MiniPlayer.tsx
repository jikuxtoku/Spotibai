import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  MAX_VOLUME,
  sanitizeArtistName,
  sanitizeTrackTitle,
  type ThemeMode,
} from '@kaijin-re-zero/shared';
import {
  Loader2,
  Maximize2,
  Pause,
  Play,
  SkipBack,
  SkipForward,
  Volume1,
  Volume2,
  VolumeX,
} from 'lucide-react';
import { motion } from 'framer-motion';
import { usePlayerStore } from '@/store/usePlayerStore';
import { isDarkTheme, useUiStore } from '@/store/useUiStore';
import type { MiniPlayerStateSnapshot } from '@/types/electron';
import { ArtworkImage } from './ArtworkImage';

interface MiniPlayerProps {
  /**
   * When true, renders inside the dedicated transparent Electron miniWindow (?mode=mini)
   * and bridges state/commands via IPC to mainWindow's active LocalAudioEngine.
   */
  standalone?: boolean;
}

function applyMiniThemeToDom(theme: ThemeMode, performanceMode: boolean): void {
  const root = document.documentElement;
  root.setAttribute('data-theme', theme);
  if (isDarkTheme(theme)) {
    root.classList.add('dark');
  } else {
    root.classList.remove('dark');
  }
  root.classList.toggle('rz-perf-mode', performanceMode);
}

/**
 * Compact, draggable, always-on-top frosted-glass Mini-Player pill.
 * Floats cleanly in its own transparent Electron BrowserWindow with zero grey outer box
 * and an inset bottom progress bar that never clips against the rounded pill corners.
 */
export const MiniPlayer: React.FC<MiniPlayerProps> = ({ standalone = false }) => {
  // Store fallback when rendered in non-Electron browser preview
  const storePlayer = usePlayerStore((s) => s.player);
  const storeDisplayPositionMs = usePlayerStore((s) => s.displayPositionMs);
  const storePastelTheme = usePlayerStore((s) => s.pastelTheme);
  const storeTogglePlayback = usePlayerStore((s) => s.togglePlayback);
  const storeSkipTrack = usePlayerStore((s) => s.skipTrack);
  const storePreviousTrack = usePlayerStore((s) => s.previousTrack);
  const storeSetVolume = usePlayerStore((s) => s.setVolume);
  const storeTheme = useUiStore((s) => s.theme);
  const setIsMiniMode = useUiStore((s) => s.setIsMiniMode);

  const [bridgeState, setBridgeState] = useState<MiniPlayerStateSnapshot | null>(null);
  const [interpolatedPosMs, setInterpolatedPosMs] = useState(0);
  const [optimisticVolume, setOptimisticVolume] = useState<number | null>(null);
  const lastNonZeroVolumeRef = useRef(80);
  const volumeClearTimerRef = useRef<number | null>(null);
  const volumeGroupRef = useRef<HTMLDivElement | null>(null);
  const effectiveVolumeRef = useRef(80);

  // Hydrate & subscribe to live state snapshots from mainWindow in standalone miniWindow mode
  useEffect(() => {
    if (!standalone) return;
    let active = true;
    const api = window.reZero?.miniPlayer;

    const applySnapshot = (snap: MiniPlayerStateSnapshot | null) => {
      if (!active || !snap) return;
      setBridgeState(snap);
      setInterpolatedPosMs(snap.positionMs);
      if (snap.volume > 0) {
        lastNonZeroVolumeRef.current = snap.volume;
      }
      applyMiniThemeToDom(snap.theme, snap.performanceMode);
    };

    if (api?.getState) {
      void api.getState().then(applySnapshot).catch(() => undefined);
    }

    const unsub = api?.onStateUpdate?.(applySnapshot);
    return () => {
      active = false;
      unsub?.();
    };
  }, [standalone]);

  // Smooth local 4 Hz progress interpolation while playing inside miniWindow
  useEffect(() => {
    if (!standalone || !bridgeState) return;
    const { track, playing, paused, buffering, positionMs, durationMs, playbackRate, updatedAt } =
      bridgeState;
    const isActivelyPlaying = Boolean(track && playing && !paused && !buffering && !track.isStream);
    if (!isActivelyPlaying) {
      setInterpolatedPosMs(positionMs);
      return;
    }

    const updateNow = () => {
      if (document.visibilityState === 'hidden') return;
      const elapsed = Math.max(0, Date.now() - updatedAt);
      const next = Math.min(durationMs > 0 ? durationMs : Infinity, positionMs + elapsed * (playbackRate || 1));
      setInterpolatedPosMs(next);
    };

    updateNow();
    const interval = window.setInterval(updateNow, 250);
    document.addEventListener('visibilitychange', updateNow);
    return () => {
      window.clearInterval(interval);
      document.removeEventListener('visibilitychange', updateNow);
    };
  }, [standalone, bridgeState]);

  useEffect(() => {
    return () => {
      if (volumeClearTimerRef.current !== null) {
        window.clearTimeout(volumeClearTimerRef.current);
      }
    };
  }, []);

  const useBridge = standalone && Boolean(window.reZero?.miniPlayer);
  const track = useBridge ? bridgeState?.track ?? null : storePlayer.currentTrack;
  const durationMs = useBridge
    ? bridgeState?.durationMs || track?.durationMs || 0
    : storePlayer.durationMs || track?.durationMs || 0;
  const displayPositionMs = useBridge ? interpolatedPosMs : storeDisplayPositionMs;
  const progressRatio =
    durationMs > 0 ? Math.max(0, Math.min(1, displayPositionMs / durationMs)) : 0;

  const isBuffering = useBridge
    ? Boolean(
        track &&
          (bridgeState?.status === 'loading' ||
            bridgeState?.status === 'buffering' ||
            bridgeState?.buffering),
      )
    : Boolean(
        track &&
          (storePlayer.status === 'loading' ||
            storePlayer.status === 'buffering' ||
            storePlayer.buffering),
      );

  const isPlaying = useBridge
    ? Boolean(
        bridgeState &&
          (bridgeState.status === 'playing' ||
            (bridgeState.playing && !bridgeState.paused && bridgeState.status !== 'error')),
      )
    : storePlayer.status === 'playing' ||
      (storePlayer.playing && !storePlayer.paused && storePlayer.status !== 'error');

  const activeTheme: ThemeMode = useBridge ? bridgeState?.theme ?? storeTheme : storeTheme;
  const dark = isDarkTheme(activeTheme);
  const accentLightEdge = useBridge
    ? bridgeState?.accentLightEdge || storePastelTheme.lightEdge
    : storePastelTheme.lightEdge;
  const accentDarkEdge = useBridge
    ? bridgeState?.accentDarkEdge || storePastelTheme.darkEdge
    : storePastelTheme.darkEdge;

  const rawVolume = useBridge ? bridgeState?.volume ?? 80 : storePlayer.volume;
  const effectiveVolume = optimisticVolume ?? rawVolume;
  effectiveVolumeRef.current = effectiveVolume;
  if (rawVolume > 0 && optimisticVolume === null) {
    lastNonZeroVolumeRef.current = rawVolume;
  }

  const cleanTitle = track ? sanitizeTrackTitle(track.title, track.author) : '';
  const cleanArtist = track ? sanitizeArtistName(track.author) : '';
  const volumePercent = Math.max(0, Math.min(100, (effectiveVolume / MAX_VOLUME) * 100));
  const isVolumeBoosted = effectiveVolume > 100;

  const dispatchVolume = useCallback(
    (nextVol: number) => {
      const clamped = Math.max(0, Math.min(MAX_VOLUME, Math.round(nextVol)));
      if (clamped > 0) {
        lastNonZeroVolumeRef.current = clamped;
      }
      if (useBridge) {
        setOptimisticVolume(clamped);
        if (volumeClearTimerRef.current !== null) {
          window.clearTimeout(volumeClearTimerRef.current);
        }
        volumeClearTimerRef.current = window.setTimeout(() => {
          setOptimisticVolume(null);
          volumeClearTimerRef.current = null;
        }, 350);
        void window.reZero?.miniPlayer?.sendCommand({ type: 'set-volume', volume: clamped });
      } else {
        void storeSetVolume(clamped);
      }
    },
    [useBridge, storeSetVolume],
  );

  const handleTogglePlayback = () => {
    if (useBridge) {
      void window.reZero?.miniPlayer?.sendCommand({ type: 'toggle' });
    } else {
      void storeTogglePlayback();
    }
  };

  const handleSkipTrack = () => {
    if (useBridge) {
      void window.reZero?.miniPlayer?.sendCommand({ type: 'next' });
    } else {
      void storeSkipTrack();
    }
  };

  const handlePreviousTrack = () => {
    if (useBridge) {
      void window.reZero?.miniPlayer?.sendCommand({ type: 'previous' });
    } else {
      void storePreviousTrack();
    }
  };

  const handleExpand = async () => {
    if (useBridge && window.reZero?.miniPlayer?.sendCommand) {
      await window.reZero.miniPlayer.sendCommand({ type: 'expand' });
      return;
    }
    if (window.reZero?.windowControls?.setMiniMode) {
      await window.reZero.windowControls.setMiniMode(false);
    } else {
      setIsMiniMode(false);
    }
  };

  // Native non-passive wheel listener for zero-warning volume adjustment
  useEffect(() => {
    const el = volumeGroupRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      e.stopPropagation();
      const step = e.deltaY < 0 ? 5 : -5;
      dispatchVolume(effectiveVolumeRef.current + step);
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [dispatchVolume]);

  return (
    <div className="app-drag relative flex h-screen w-screen items-center justify-center overflow-hidden bg-transparent p-2.5 select-none">
      <div className="rz-mini-pill relative flex h-full w-full items-center gap-2.5 overflow-hidden rounded-[20px] px-3 pb-1">
        {/* Inset GPU-composited progress pill cleared away from the rounded-[20px] corner curves */}
        {track && (
          <div className="pointer-events-none absolute inset-x-5 bottom-[5px] h-[3px] overflow-hidden rounded-full bg-black/[0.08] dark:bg-white/[0.11]">
            <div
              className="h-full w-full origin-left rounded-full transition-transform duration-200 ease-linear"
              style={{
                transform: `scaleX(${track.isStream ? 1 : progressRatio})`,
                background: dark ? accentDarkEdge : accentLightEdge,
              }}
            />
          </div>
        )}

        {/* Album art */}
        <div className="relative h-11 w-11 shrink-0 overflow-hidden rounded-xl shadow-xs">
          <ArtworkImage
            src={track?.artworkUrl}
            alt={cleanTitle || 'Nothing playing'}
            className="h-full w-full"
            iconSize={17}
            fallbackVideoId={track?.identifier}
            eager
          />
          {isBuffering && (
            <span className="absolute inset-0 flex items-center justify-center bg-black/45 text-white">
              <Loader2 size={15} className="animate-spin" />
            </span>
          )}
        </div>

        {/* Track info */}
        <div className="rz-title-fade min-w-0 flex-1 pr-0.5">
          <p className="truncate text-[12.5px] font-semibold leading-tight text-[#111111] dark:text-[#F5F5F7]">
            {track ? cleanTitle : 'Nothing Playing'}
          </p>
          <p className="mt-0.5 truncate text-[11px] text-[#6E6E73] dark:text-[#98989F]">
            {track ? cleanArtist : 'Spotibai Mini Player'}
          </p>
        </div>

        {/* Transport controls */}
        <div className="app-no-drag flex shrink-0 items-center gap-0.5">
          <motion.button
            whileTap={{ scale: 0.9 }}
            type="button"
            disabled={!track}
            onClick={handlePreviousTrack}
            aria-label="Previous track"
            className="flex h-7 w-7 items-center justify-center rounded-full text-[#111111] transition-colors hover:bg-black/[0.06] disabled:opacity-35 dark:text-[#F5F5F7] dark:hover:bg-white/[0.1]"
          >
            <SkipBack size={13} fill="currentColor" />
          </motion.button>

          <motion.button
            whileTap={{ scale: 0.9 }}
            type="button"
            disabled={!track}
            onClick={handleTogglePlayback}
            aria-label={isPlaying ? 'Pause' : 'Play'}
            className="flex h-8 w-8 items-center justify-center rounded-full bg-[#111111] text-white shadow-xs transition-opacity disabled:opacity-35 dark:bg-[#F5F5F7] dark:text-[#111111]"
          >
            {isBuffering ? (
              <Loader2 size={14} className="animate-spin" />
            ) : isPlaying ? (
              <Pause size={14} fill="currentColor" />
            ) : (
              <Play size={14} fill="currentColor" className="translate-x-[1px]" />
            )}
          </motion.button>

          <motion.button
            whileTap={{ scale: 0.9 }}
            type="button"
            disabled={!track}
            onClick={handleSkipTrack}
            aria-label="Next track"
            className="flex h-7 w-7 items-center justify-center rounded-full text-[#111111] transition-colors hover:bg-black/[0.06] disabled:opacity-35 dark:text-[#F5F5F7] dark:hover:bg-white/[0.1]"
          >
            <SkipForward size={13} fill="currentColor" />
          </motion.button>
        </div>

        {/* Compact Volume Slider (always visible inside 416px mini pill) */}
        <div
          ref={volumeGroupRef}
          className="app-no-drag flex w-[74px] shrink-0 items-center gap-1"
        >
          <button
            type="button"
            onClick={() =>
              dispatchVolume(effectiveVolume > 0 ? 0 : Math.max(20, lastNonZeroVolumeRef.current))
            }
            aria-label={effectiveVolume === 0 ? 'Unmute' : 'Mute'}
            title={`Volume ${effectiveVolume}%`}
            className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-[#6E6E73] transition-colors hover:bg-black/[0.06] hover:text-[#111111] dark:text-[#98989F] dark:hover:bg-white/[0.1] dark:hover:text-white"
          >
            {effectiveVolume === 0 ? (
              <VolumeX size={13} />
            ) : effectiveVolume < 50 ? (
              <Volume1 size={13} />
            ) : (
              <Volume2 size={13} />
            )}
          </button>
          <div className="relative flex flex-1 items-center">
            <div className="pointer-events-none absolute inset-x-0 h-1.5 overflow-hidden rounded-full bg-black/[0.12] dark:bg-white/[0.18]">
              <div
                className={`h-full w-full origin-left rounded-full ${
                  isVolumeBoosted
                    ? 'bg-amber-500'
                    : 'bg-[#111111] dark:bg-[#F5F5F7]'
                }`}
                style={{ transform: `scaleX(${volumePercent / 100})` }}
              />
            </div>
            <div
              className="pointer-events-none absolute top-1/2 h-2.5 w-[1.5px] -translate-y-1/2 bg-black/25 dark:bg-white/30"
              style={{ left: `${(100 / MAX_VOLUME) * 100}%` }}
            />
            <input
              type="range"
              min={0}
              max={MAX_VOLUME}
              value={effectiveVolume}
              onChange={(e) => dispatchVolume(Number(e.target.value))}
              aria-label="Volume"
              className="rz-range relative z-10 w-full"
            />
          </div>
        </div>

        {/* Expand back to full window */}
        <motion.button
          whileTap={{ scale: 0.9 }}
          type="button"
          onClick={() => void handleExpand()}
          title="Expand Spotibai"
          aria-label="Expand Spotibai"
          className="app-no-drag flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-black/[0.05] text-[#111111] transition-colors hover:bg-black/[0.1] dark:bg-white/[0.08] dark:text-[#F5F5F7] dark:hover:bg-white/[0.15]"
        >
          <Maximize2 size={12.5} />
        </motion.button>
      </div>
    </div>
  );
};
