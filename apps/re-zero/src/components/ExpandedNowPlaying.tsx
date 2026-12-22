import React, { useEffect, useMemo, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import {
  ChevronDown,
  Heart,
  Infinity as InfinityIcon,
  Loader2,
  Mic2,
  Pause,
  Play,
  RefreshCw,
  Repeat,
  Repeat1,
  Shuffle,
  SkipBack,
  SkipForward,
} from 'lucide-react';
import {
  type Track,
  sanitizeArtistName,
  sanitizeTrackTitle,
} from '@kaijin-re-zero/shared';
import { formatSourceLabel, formatTime } from '@/lib/format';
import { localAudioEngine } from '@/lib/localAudioEngine';
import { useLibraryStore } from '@/store/useLibraryStore';
import { usePlayerStore } from '@/store/usePlayerStore';
import { isDarkTheme, useUiStore } from '@/store/useUiStore';
import { ArtworkImage } from './ArtworkImage';

interface ExpandedSeekBarProps {
  track: Track;
  durationMs: number;
  fallbackPosMs: number;
  onCommitSeek: (positionMs: number) => void;
}

const ExpandedSeekBar: React.FC<ExpandedSeekBarProps> = ({
  track,
  durationMs,
  fallbackPosMs,
  onCommitSeek,
}) => {
  const [livePosMs, setLivePosMs] = useState(fallbackPosMs);
  const [draftSeekMs, setDraftSeekMs] = useState<number | null>(null);
  const draftRef = useRef<number | null>(null);

  useEffect(() => {
    setLivePosMs(fallbackPosMs);
  }, [fallbackPosMs, track.identifier]);

  useEffect(() => {
    return localAudioEngine.subscribePosition((pos) => {
      if (draftRef.current === null) {
        setLivePosMs(pos);
      }
    });
  }, []);

  const shownMs = draftSeekMs !== null ? draftSeekMs : livePosMs;
  const ratio =
    track.isStream ? 1 : durationMs > 0 ? Math.max(0, Math.min(1, shownMs / durationMs)) : 0;

  const commitDraft = () => {
    const val = draftRef.current;
    if (val === null) return;
    draftRef.current = null;
    setDraftSeekMs(null);
    setLivePosMs(val);
    onCommitSeek(val);
  };

  return (
    <div className="mt-5">
      <div className="relative flex items-center">
        <div className="pointer-events-none absolute inset-x-0 h-1.5 overflow-hidden rounded-full bg-black/[0.1] dark:bg-white/[0.14]">
          <div
            className="h-full w-full origin-left rounded-full bg-[#111111] dark:bg-[#F5F5F7]"
            style={{ transform: `scaleX(${ratio})` }}
          />
        </div>
        <input
          type="range"
          min={0}
          max={Math.max(1, durationMs)}
          value={Math.min(shownMs, Math.max(1, durationMs))}
          disabled={track.isStream || !track.isSeekable}
          onChange={(e) => {
            const next = Number(e.target.value);
            draftRef.current = next;
            setDraftSeekMs(next);
          }}
          onPointerUp={commitDraft}
          onKeyUp={commitDraft}
          onBlur={commitDraft}
          aria-label="Seek track position"
          className="rz-range relative z-10 w-full"
        />
      </div>
      <div className="mt-1.5 flex items-center justify-between text-[11.5px] font-medium tabular-nums text-[#6E6E73] dark:text-[#98989F]">
        <span>{track.isStream ? 'LIVE' : formatTime(shownMs)}</span>
        <span>{track.isStream ? 'STREAM' : formatTime(durationMs)}</span>
      </div>
    </div>
  );
};

export const ExpandedNowPlaying: React.FC = () => {
  const open = useUiStore((s) => s.expandedNowPlayingOpen);
  const setOpen = useUiStore((s) => s.setExpandedNowPlayingOpen);
  const pushRoute = useUiStore((s) => s.pushRoute);
  const theme = useUiStore((s) => s.theme);
  const performanceMode = useUiStore((s) => s.performanceMode);

  const player = usePlayerStore((s) => s.player);
  const displayPositionMs = usePlayerStore((s) => s.displayPositionMs);
  const pastelTheme = usePlayerStore((s) => s.pastelTheme);
  const lyrics = usePlayerStore((s) => s.lyrics);
  const lyricsLoading = usePlayerStore((s) => s.lyricsLoading);
  const fetchLyricsForCurrent = usePlayerStore((s) => s.fetchLyricsForCurrent);

  const togglePlayback = usePlayerStore((s) => s.togglePlayback);
  const skipTrack = usePlayerStore((s) => s.skipTrack);
  const previousTrack = usePlayerStore((s) => s.previousTrack);
  const seekTo = usePlayerStore((s) => s.seekTo);
  const cycleLoop = usePlayerStore((s) => s.cycleLoop);
  const shuffleQueue = usePlayerStore((s) => s.shuffleQueue);
  const toggleAutoplay = usePlayerStore((s) => s.toggleAutoplay);

  const favoriteIds = useLibraryStore((s) => s.favoriteIds);
  const toggleFavorite = useLibraryStore((s) => s.toggleFavorite);

  const activeLineRef = useRef<HTMLButtonElement | null>(null);

  const track = player.currentTrack;
  const displayTitle = track ? sanitizeTrackTitle(track.title, track.author) : '';
  const displayAuthor = track ? sanitizeArtistName(track.author) : '';
  const durationMs = player.durationMs || track?.durationMs || 0;
  const isBuffering = Boolean(
    track && (player.status === 'loading' || player.status === 'buffering' || player.buffering),
  );
  const isPlaying = player.status === 'playing' || (player.playing && !player.paused && player.status !== 'error');
  const isFavorited = Boolean(track && (favoriteIds[track.identifier] || player.isFavorited));
  const dark = isDarkTheme(theme);

  useEffect(() => {
    if (open && track) {
      void fetchLyricsForCurrent(false);
    }
  }, [open, track, fetchLyricsForCurrent]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setOpen(false);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, setOpen]);

  const activeLineIndex = useMemo(() => {
    if (!lyrics?.synced || lyrics.lines.length === 0) return -1;
    const pos = displayPositionMs + 240;
    let idx = -1;
    for (let i = 0; i < lyrics.lines.length; i++) {
      if (lyrics.lines[i].timeMs <= pos) {
        idx = i;
      } else {
        break;
      }
    }
    return idx;
  }, [lyrics, displayPositionMs]);

  useEffect(() => {
    if (open && activeLineIndex >= 0 && activeLineRef.current) {
      activeLineRef.current.scrollIntoView({
        behavior: performanceMode ? 'auto' : 'smooth',
        block: 'center',
      });
    }
  }, [open, activeLineIndex, performanceMode]);

  return (
    <AnimatePresence>
      {open && (
        <motion.div
          initial={{ opacity: 0, y: 24, scale: 0.985 }}
          animate={{ opacity: 1, y: 0, scale: 1 }}
          exit={{ opacity: 0, y: 24, scale: 0.985 }}
          transition={{ type: 'spring', stiffness: 360, damping: 32 }}
          className="fixed inset-3 z-40 flex flex-col overflow-hidden rounded-[24px] rz-panel rz-popover select-none"
        >
          {/* Soft dynamic ambient pastel backdrop */}
          <div
            className="pointer-events-none absolute inset-0 opacity-90 transition-all duration-700"
            style={{
              background: dark ? pastelTheme.darkGlow : pastelTheme.lightGlow,
            }}
          />

          {/* Top overlay bar */}
          <div className="relative z-10 flex items-center justify-between px-7 pt-5 pb-3">
            <div className="flex items-center gap-2 text-[12px] font-semibold uppercase tracking-wider text-[#6E6E73] dark:text-[#98989F]">
              <Mic2 size={14} />
              <span>Now Playing</span>
            </div>

            <button
              type="button"
              onClick={() => setOpen(false)}
              className="flex h-9 items-center gap-1.5 rounded-full bg-black/[0.05] px-3.5 text-[12.5px] font-medium text-[#111111] transition hover:bg-black/[0.09] dark:bg-white/[0.09] dark:text-[#F5F5F7] dark:hover:bg-white/[0.14]"
            >
              <ChevronDown size={16} />
              Minimize
            </button>
          </div>

          {/* Main two-column body */}
          {!track ? (
            <div className="relative z-10 flex flex-1 flex-col items-center justify-center gap-2 text-center">
              <p className="text-[18px] font-semibold text-[#111111] dark:text-[#F5F5F7]">
                Nothing Playing Right Now
              </p>
              <p className="text-[13px] text-[#6E6E73] dark:text-[#98989F]">
                Start a song from Home, Search, or Library to see album art & synced lyrics.
              </p>
            </div>
          ) : (
            <div className="relative z-10 grid flex-1 min-h-0 grid-cols-1 lg:grid-cols-12 gap-8 px-8 pb-8 pt-2">
              {/* Left column: Fluid Focal Artwork + Transport Controls */}
              <div className="lg:col-span-5 flex flex-col items-center justify-center">
                <div className="w-full max-w-[360px]">
                  <motion.div
                    key={track.identifier}
                    initial={{ scale: 0.95, opacity: 0.7 }}
                    animate={{ scale: isPlaying ? 1 : 0.965, opacity: 1 }}
                    transition={{ type: 'spring', stiffness: 260, damping: 24 }}
                    className="aspect-square w-full overflow-hidden rounded-[24px] shadow-[0_24px_60px_-20px_rgba(0,0,0,0.32)] ring-1 ring-black/[0.06] dark:ring-white/[0.08]"
                  >
                    <ArtworkImage
                      src={track.artworkUrl}
                      alt={displayTitle}
                      className="h-full w-full"
                      iconSize={64}
                    />
                  </motion.div>

                  {/* Track metadata + favorite */}
                  <div className="mt-6 flex items-start justify-between gap-3">
                    <div className="min-w-0 flex-1">
                      <h2 className="truncate text-[21px] font-bold tracking-tight text-[#111111] dark:text-[#F5F5F7]">
                        {displayTitle}
                      </h2>
                      <button
                        type="button"
                        onClick={() => {
                          setOpen(false);
                          pushRoute({ view: 'artist', artistName: displayAuthor });
                        }}
                        className="mt-0.5 block max-w-full truncate text-left text-[14px] font-medium text-[#6E6E73] transition hover:text-[#111111] hover:underline dark:text-[#98989F] dark:hover:text-[#F5F5F7]"
                      >
                        {displayAuthor}
                      </button>
                      <div className="mt-1.5 flex items-center gap-2 text-[11.5px] text-[#6E6E73] dark:text-[#98989F]">
                        <span className="rounded-full bg-black/[0.05] px-2 py-0.5 font-medium dark:bg-white/[0.08]">
                          {formatSourceLabel(track.source)}
                        </span>
                        {player.streamCodec && (
                          <span className="rounded-full bg-black/[0.05] px-2 py-0.5 font-medium dark:bg-white/[0.08]">
                            {player.streamCodec}
                          </span>
                        )}
                        {track.requester && (
                          <span className="truncate">
                            Requested by {track.requester.displayName}
                          </span>
                        )}
                      </div>
                    </div>

                    <motion.button
                      whileTap={{ scale: 0.85 }}
                      type="button"
                      onClick={() => void toggleFavorite(track)}
                      aria-label={isFavorited ? 'Remove from favorites' : 'Save to favorites'}
                      className={`mt-1 flex h-10 w-10 shrink-0 items-center justify-center rounded-full transition ${
                        isFavorited
                          ? 'bg-rose-500/10 text-rose-500'
                          : 'bg-black/[0.045] text-[#6E6E73] hover:text-[#111111] dark:bg-white/[0.08] dark:text-[#98989F] dark:hover:text-white'
                      }`}
                    >
                      <Heart size={18} fill={isFavorited ? 'currentColor' : 'none'} />
                    </motion.button>
                  </div>

                  {/* Interactive seek bar (draft-only during drag; commits 1 seek on release) */}
                  <ExpandedSeekBar
                    track={track}
                    durationMs={durationMs}
                    fallbackPosMs={displayPositionMs}
                    onCommitSeek={(ms) => void seekTo(ms)}
                  />

                  {/* Primary transport controls */}
                  <div className="mt-4 flex items-center justify-between">
                    <button
                      type="button"
                      onClick={() => void shuffleQueue()}
                      title="Shuffle queue"
                      className="flex h-9 w-9 items-center justify-center rounded-full text-[#6E6E73] hover:bg-black/[0.06] hover:text-[#111111] dark:text-[#98989F] dark:hover:bg-white/[0.09] dark:hover:text-white transition"
                    >
                      <Shuffle size={16} />
                    </button>

                    <div className="flex items-center gap-3">
                      <motion.button
                        whileTap={{ scale: 0.9 }}
                        type="button"
                        onClick={() => void previousTrack()}
                        aria-label="Previous track"
                        className="flex h-10 w-10 items-center justify-center rounded-full text-[#111111] hover:bg-black/[0.06] dark:text-[#F5F5F7] dark:hover:bg-white/[0.1] transition"
                      >
                        <SkipBack size={20} fill="currentColor" />
                      </motion.button>

                      <motion.button
                        whileHover={{ scale: 1.05 }}
                        whileTap={{ scale: 0.93 }}
                        type="button"
                        onClick={() => void togglePlayback()}
                        aria-label={isBuffering ? 'Buffering' : isPlaying ? 'Pause' : 'Play'}
                        title={isBuffering ? 'Buffering… (click to start now)' : undefined}
                        className="flex h-14 w-14 items-center justify-center rounded-full bg-[#111111] text-white shadow-md dark:bg-[#F5F5F7] dark:text-[#111111]"
                      >
                        {isBuffering ? (
                          <Loader2 size={22} className="animate-spin" />
                        ) : isPlaying ? (
                          <Pause size={22} fill="currentColor" />
                        ) : (
                          <Play size={22} fill="currentColor" className="translate-x-[1px]" />
                        )}
                      </motion.button>

                      <motion.button
                        whileTap={{ scale: 0.9 }}
                        type="button"
                        onClick={() => void skipTrack()}
                        aria-label="Next track"
                        className="flex h-10 w-10 items-center justify-center rounded-full text-[#111111] hover:bg-black/[0.06] dark:text-[#F5F5F7] dark:hover:bg-white/[0.1] transition"
                      >
                        <SkipForward size={20} fill="currentColor" />
                      </motion.button>
                    </div>

                    <div className="flex items-center gap-1">
                      <button
                        type="button"
                        onClick={() => void cycleLoop()}
                        title={`Loop: ${player.loop}`}
                        className={`flex h-9 w-9 items-center justify-center rounded-full transition ${
                          player.loop !== 'off'
                            ? 'bg-[#111111] text-white dark:bg-[#F5F5F7] dark:text-[#111111]'
                            : 'text-[#6E6E73] hover:bg-black/[0.06] hover:text-[#111111] dark:text-[#98989F] dark:hover:bg-white/[0.09] dark:hover:text-white'
                        }`}
                      >
                        {player.loop === 'track' ? <Repeat1 size={16} /> : <Repeat size={16} />}
                      </button>
                      <button
                        type="button"
                        onClick={() => void toggleAutoplay()}
                        title={`Autoplay: ${player.autoplay ? 'On' : 'Off'}`}
                        className={`flex h-9 w-9 items-center justify-center rounded-full transition ${
                          player.autoplay
                            ? 'bg-[#111111] text-white dark:bg-[#F5F5F7] dark:text-[#111111]'
                            : 'text-[#6E6E73] hover:bg-black/[0.06] hover:text-[#111111] dark:text-[#98989F] dark:hover:bg-white/[0.09] dark:hover:text-white'
                        }`}
                      >
                        <InfinityIcon size={16} />
                      </button>
                    </div>
                  </div>
                </div>
              </div>

              {/* Right column: Synced Karaoke-Style Lyrics (LRCLIB) */}
              <div className="lg:col-span-7 flex min-h-0 flex-col overflow-hidden rounded-[22px] border border-black/[0.06] bg-white/75 p-6 dark:border-white/[0.08] dark:bg-white/[0.045]">
                <div className="flex items-center justify-between pb-4 border-b border-black/[0.06] dark:border-white/[0.08]">
                  <div className="flex items-center gap-2">
                    <h3 className="text-[14px] font-semibold text-[#111111] dark:text-[#F5F5F7]">
                      Lyrics
                    </h3>
                    {lyrics && (
                      <span className="rounded-full bg-black/[0.05] px-2 py-0.5 text-[10.5px] font-semibold text-[#6E6E73] dark:bg-white/[0.08] dark:text-[#98989F]">
                        {lyrics.synced ? 'Synced Karaoke • LRCLIB' : 'Plain • LRCLIB'}
                      </span>
                    )}
                  </div>

                  <button
                    type="button"
                    onClick={() => void fetchLyricsForCurrent(true)}
                    disabled={lyricsLoading}
                    className="flex items-center gap-1 rounded-full bg-black/[0.045] px-2.5 py-1 text-[11.5px] font-medium text-[#6E6E73] hover:text-[#111111] disabled:opacity-50 dark:bg-white/[0.07] dark:text-[#98989F] dark:hover:text-white transition"
                  >
                    <RefreshCw size={11} className={lyricsLoading ? 'animate-spin' : ''} />
                    Refresh
                  </button>
                </div>

                <div className="rz-scroll mt-4 flex-1 overflow-y-auto pr-2">
                  {lyricsLoading ? (
                    <div className="flex h-full flex-col items-center justify-center gap-2.5 text-[#6E6E73] dark:text-[#98989F]">
                      <Loader2 size={22} className="animate-spin" />
                      <p className="text-[13px] font-medium">Searching LRCLIB lyrics…</p>
                    </div>
                  ) : lyrics?.synced && lyrics.lines.length > 0 ? (
                    <div className="flex flex-col gap-3.5 py-14">
                      {lyrics.lines.map((line, idx) => {
                        const isActive = idx === activeLineIndex;
                        const dist = activeLineIndex >= 0 ? Math.abs(idx - activeLineIndex) : 0;
                        const blurClass =
                          !performanceMode && !isActive && dist >= 2
                            ? 'blur-[0.7px] hover:blur-none'
                            : '';
                        return (
                          <button
                            key={`${line.timeMs}-${idx}`}
                            ref={isActive ? activeLineRef : undefined}
                            type="button"
                            onClick={() => {
                              if (track.isSeekable && !track.isStream) {
                                void seekTo(line.timeMs);
                              }
                            }}
                            style={
                              isActive
                                ? {
                                    textShadow: dark
                                      ? `0 0 22px ${pastelTheme.darkEdge}`
                                      : `0 0 18px ${pastelTheme.lightEdge}`,
                                  }
                                : undefined
                            }
                            className={`block w-full rounded-xl px-3 py-1.5 text-left transition-all duration-300 ${blurClass} ${
                              isActive
                                ? 'text-[24px] font-bold leading-snug text-[#111111] dark:text-white scale-[1.015] origin-left'
                                : dist === 1
                                  ? 'text-[18px] font-semibold leading-snug text-[#111111]/55 hover:text-[#111111]/90 dark:text-white/55 dark:hover:text-white/90'
                                  : 'text-[17px] font-semibold leading-snug text-[#111111]/35 hover:text-[#111111]/80 dark:text-white/30 dark:hover:text-white/80'
                            }`}
                          >
                            {line.text || '♪'}
                          </button>
                        );
                      })}
                    </div>
                  ) : lyrics?.plainLyrics ? (
                    <pre className="whitespace-pre-wrap font-sans text-[15.5px] font-medium leading-relaxed text-[#111111]/85 dark:text-[#F5F5F7]/85 py-2">
                      {lyrics.plainLyrics}
                    </pre>
                  ) : (
                    <div className="flex h-full flex-col items-center justify-center gap-2 text-center py-12">
                      <Mic2 size={30} className="text-[#6E6E73]/35 dark:text-[#98989F]/35" />
                      <p className="text-[14px] font-semibold text-[#111111] dark:text-[#F5F5F7]">
                        No lyrics found for this track
                      </p>
                      <p className="max-w-[280px] text-[12.5px] text-[#6E6E73] dark:text-[#98989F]">
                        Instrumental track or no LRCLIB match available for “{displayTitle}”.
                      </p>
                    </div>
                  )}
                </div>
              </div>
            </div>
          )}
        </motion.div>
      )}
    </AnimatePresence>
  );
};
