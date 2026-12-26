import React, { useCallback, useEffect, useRef, useState } from 'react';
import { motion } from 'framer-motion';
import {
  ChevronLeft,
  ChevronRight,
  Clock,
  Compass,
  Flame,
  Heart,
  History,
  ListMusic,
  Play,
  Radio,
  RefreshCw,
  Search,
  Settings,
} from 'lucide-react';
import {
  sanitizeArtistName,
  sanitizeDailyMixSubtitle,
  sanitizeTrackTitle,
  stripEmojis,
  type PlaylistSummary,
  type Track,
} from '@kaijin-re-zero/shared';
import { ArtworkImage } from '@/components/ArtworkImage';
import { ListeningStatsSection } from '@/components/ListeningStatsSection';
import { useSmoothHorizontalScroll } from '@/hooks/useSmoothHorizontalScroll';
import {
  DEFAULT_PASTEL_THEME,
  extractPastelTheme,
  type PastelAccentTheme,
} from '@/lib/colorExtractor';
import {
  formatCompactNumber,
  formatDurationSummary,
  resolveArtworkUrl,
} from '@/lib/format';
import { useConnectionStore } from '@/store/useConnectionStore';
import { useLibraryStore } from '@/store/useLibraryStore';
import { usePlayerStore } from '@/store/usePlayerStore';
import { isDarkTheme, useUiStore } from '@/store/useUiStore';

interface CarouselSectionProps {
  title: string;
  subtitle?: string;
  icon: React.ReactNode;
  actionLabel?: string;
  onAction?: () => void;
  children: React.ReactNode;
}

function useCarouselScroll(ref: React.RefObject<HTMLDivElement | null>, depKey: number) {
  const [canScrollLeft, setCanScrollLeft] = useState(false);
  const [canScrollRight, setCanScrollRight] = useState(false);
  const { glideBy } = useSmoothHorizontalScroll(ref);

  const updateScrollState = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    setCanScrollLeft(el.scrollLeft > 8);
    setCanScrollRight(el.scrollLeft + el.clientWidth < el.scrollWidth - 8);
  }, [ref]);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    updateScrollState();

    const observer = new ResizeObserver(() => updateScrollState());
    observer.observe(el);
    return () => observer.disconnect();
  }, [ref, updateScrollState, depKey]);

  const scrollByAmount = useCallback(
    (delta: number) => {
      glideBy(delta);
    },
    [glideBy],
  );

  return { canScrollLeft, canScrollRight, updateScrollState, scrollByAmount };
}

const CarouselScrollArrows: React.FC<{
  canScrollLeft: boolean;
  canScrollRight: boolean;
  onScrollLeft: () => void;
  onScrollRight: () => void;
}> = ({ canScrollLeft, canScrollRight, onScrollLeft, onScrollRight }) => (
  <>
    {canScrollLeft && (
      <button
        type="button"
        onClick={onScrollLeft}
        aria-label="Scroll left"
        className="rz-pill pointer-events-none absolute left-2 top-[76px] z-20 flex h-9 w-9 -translate-y-1/2 items-center justify-center rounded-full text-[#111111] opacity-0 transition-all duration-200 hover:scale-105 active:scale-95 group-hover/carousel:pointer-events-auto group-hover/carousel:opacity-100 dark:text-[#F5F5F7]"
      >
        <ChevronLeft size={18} strokeWidth={2.2} />
      </button>
    )}
    {canScrollRight && (
      <button
        type="button"
        onClick={onScrollRight}
        aria-label="Scroll right"
        className="rz-pill pointer-events-none absolute right-2 top-[76px] z-20 flex h-9 w-9 -translate-y-1/2 items-center justify-center rounded-full text-[#111111] opacity-0 transition-all duration-200 hover:scale-105 active:scale-95 group-hover/carousel:pointer-events-auto group-hover/carousel:opacity-100 dark:text-[#F5F5F7]"
      >
        <ChevronRight size={18} strokeWidth={2.2} />
      </button>
    )}
  </>
);

const CarouselSection: React.FC<CarouselSectionProps> = ({
  title,
  subtitle,
  actionLabel,
  onAction,
  children,
}) => {
  const scrollerRef = useRef<HTMLDivElement | null>(null);
  const childCount = React.Children.count(children);
  const { canScrollLeft, canScrollRight, updateScrollState, scrollByAmount } =
    useCarouselScroll(scrollerRef, childCount);

  const maskClass =
    canScrollLeft && canScrollRight
      ? 'carousel-fade-both'
      : canScrollRight
        ? 'carousel-fade-right'
        : canScrollLeft
          ? 'carousel-fade-left'
          : '';

  return (
    <motion.section
      initial={{ opacity: 0, y: 12 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.28, ease: 'easeOut' }}
      className="flex flex-col gap-3.5"
    >
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <h2 className="truncate text-[19px] font-bold tracking-tight text-[#111111] dark:text-[#F5F5F7]">
            {stripEmojis(title) || title}
          </h2>
          {subtitle && (
            <p className="truncate text-[12px] text-[#6E6E73] dark:text-[#98989F]">
              {stripEmojis(subtitle) || subtitle}
            </p>
          )}
        </div>

        {actionLabel && onAction && (
          <div className="flex shrink-0 items-center">
            <button
              type="button"
              onClick={onAction}
              className="rounded-full px-2.5 py-1 text-[12px] font-semibold text-[#6E6E73] transition hover:bg-black/[0.05] hover:text-[#111111] dark:text-[#98989F] dark:hover:bg-white/[0.08] dark:hover:text-white"
            >
              {actionLabel}
            </button>
          </div>
        )}
      </div>

      <div className="group/carousel relative -mx-1">
        <div className={maskClass}>
          <div
            ref={scrollerRef}
            onScroll={updateScrollState}
            className="no-scrollbar flex gap-4 overflow-x-auto overscroll-x-contain px-1 pb-2 pr-14"
          >
            {children}
          </div>
        </div>
        <CarouselScrollArrows
          canScrollLeft={canScrollLeft}
          canScrollRight={canScrollRight}
          onScrollLeft={() => scrollByAmount(-560)}
          onScrollRight={() => scrollByAmount(560)}
        />
      </div>
    </motion.section>
  );
};

interface TrackCardProps {
  track: Track;
  badge?: string;
  index?: number;
  onPlay: () => void;
  onHover?: () => void;
}

const TrackCard: React.FC<TrackCardProps> = ({ track, badge, index = 0, onPlay, onHover }) => {
  const openTrackContextMenu = useUiStore((s) => s.openTrackContextMenu);
  const pushRoute = useUiStore((s) => s.pushRoute);
  const displayTitle = sanitizeTrackTitle(track.title, track.author);
  const displayAuthor = sanitizeArtistName(track.author);

  return (
    <motion.div
      role="button"
      tabIndex={0}
      initial={{ opacity: 0, y: 10 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.22, delay: Math.min(index * 0.03, 0.24) }}
      whileHover={{ y: -3 }}
      whileTap={{ scale: 0.97 }}
      onClick={onPlay}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onPlay();
        }
      }}
      onContextMenu={(e) => {
        e.preventDefault();
        openTrackContextMenu(track, e.clientX, e.clientY, { allowDismissFromHome: true });
      }}
      onMouseEnter={onHover}
      className="group flex w-[162px] shrink-0 cursor-pointer flex-col text-left focus:outline-none"
    >
      <div className="relative aspect-square w-full overflow-hidden rounded-2xl border border-black/[0.06] bg-[#F3F3F5] shadow-[0_6px_18px_-10px_rgba(0,0,0,0.18)] transition-shadow duration-200 group-hover:shadow-[0_18px_32px_-12px_rgba(0,0,0,0.32)] dark:border-white/[0.08] dark:bg-[#232327]">
        <ArtworkImage
          src={track.artworkUrl}
          alt={displayTitle}
          className="h-full w-full transition-transform duration-300 group-hover:scale-[1.05]"
          iconSize={34}
        />

        {badge && (
          <span className="absolute left-2.5 top-2.5 rounded-full bg-black/72 px-2 py-0.5 text-[10.5px] font-semibold text-white">
            {badge}
          </span>
        )}

        {/* Spring-feel Play overlay */}
        <span className="absolute bottom-2.5 right-2.5 flex h-10 w-10 translate-y-2 scale-90 items-center justify-center rounded-full bg-[#111111] text-white opacity-0 shadow-[0_8px_20px_rgba(0,0,0,0.32)] ring-1 ring-black/10 transition-all duration-200 ease-out group-hover:translate-y-0 group-hover:scale-100 group-hover:opacity-100 dark:bg-[#F5F5F7] dark:text-[#111111] dark:ring-white/20">
          <Play size={16} fill="currentColor" className="translate-x-[1px]" />
        </span>
      </div>

      <p className="mt-2.5 truncate text-[13.5px] font-semibold leading-snug text-[#111111] dark:text-[#F5F5F7]">
        {displayTitle}
      </p>
      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          pushRoute({ view: 'artist', artistName: displayAuthor });
        }}
        className="mt-0.5 truncate text-left text-[12px] text-[#6E6E73] transition hover:text-[#111111] hover:underline dark:text-[#98989F] dark:hover:text-[#F5F5F7]"
      >
        {displayAuthor}
      </button>
    </motion.div>
  );
};

interface PlaylistCardProps {
  playlist: PlaylistSummary;
  index?: number;
  onOpen: () => void;
  onPlayAll: () => void;
}

const PlaylistCard: React.FC<PlaylistCardProps> = ({ playlist, index = 0, onOpen, onPlayAll }) => (
  <motion.div
    initial={{ opacity: 0, y: 10 }}
    animate={{ opacity: 1, y: 0 }}
    transition={{ duration: 0.22, delay: Math.min(index * 0.03, 0.24) }}
    whileHover={{ y: -3 }}
    className="group flex w-[162px] shrink-0 flex-col text-left"
  >
    <div
      onClick={onOpen}
      role="button"
      tabIndex={0}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onOpen();
        }
      }}
      className="relative aspect-square w-full cursor-pointer overflow-hidden rounded-2xl border border-black/[0.06] bg-[#F3F3F5] shadow-[0_6px_18px_-10px_rgba(0,0,0,0.18)] transition-shadow duration-200 group-hover:shadow-[0_18px_32px_-12px_rgba(0,0,0,0.32)] dark:border-white/[0.08] dark:bg-[#232327]"
    >
      <ArtworkImage
        src={playlist.coverUrl}
        alt={playlist.name}
        className="h-full w-full transition-transform duration-300 group-hover:scale-[1.05]"
        iconSize={34}
      />
      <motion.button
        type="button"
        whileHover={{ scale: 1.08 }}
        whileTap={{ scale: 0.92 }}
        onClick={(e) => {
          e.stopPropagation();
          onPlayAll();
        }}
        title={`Play ${playlist.name}`}
        aria-label={`Play ${playlist.name}`}
        className="absolute bottom-2.5 right-2.5 flex h-10 w-10 translate-y-2 scale-90 items-center justify-center rounded-full bg-[#111111] text-white opacity-0 shadow-[0_8px_20px_rgba(0,0,0,0.32)] ring-1 ring-black/10 transition-all duration-200 ease-out group-hover:translate-y-0 group-hover:scale-100 group-hover:opacity-100 dark:bg-[#F5F5F7] dark:text-[#111111] dark:ring-white/20"
      >
        <Play size={16} fill="currentColor" className="translate-x-[1px]" />
      </motion.button>
    </div>

    <button
      type="button"
      onClick={onOpen}
      className="mt-2.5 truncate text-left text-[13.5px] font-semibold leading-snug text-[#111111] hover:underline dark:text-[#F5F5F7]"
    >
      {stripEmojis(playlist.name) || playlist.name}
    </button>
    <p className="mt-0.5 truncate text-[12px] text-[#6E6E73] dark:text-[#98989F]">
      {playlist.trackCount} {playlist.trackCount === 1 ? 'track' : 'tracks'}
      {playlist.totalDurationMs > 0 ? ` • ${formatDurationSummary(playlist.totalDurationMs)}` : ''}
    </p>
  </motion.div>
);

export const HomeView: React.FC = () => {
  const status = useConnectionStore((s) => s.status);
  const bridgeUrl = useConnectionStore((s) => s.preferences.bridgeUrl);
  const bridgeToken = useConnectionStore((s) => s.preferences.bridgeToken);

  const history = useLibraryStore((s) => s.history);
  const favorites = useLibraryStore((s) => s.favorites);
  const playlists = useLibraryStore((s) => s.playlists);
  const stats = useLibraryStore((s) => s.stats);
  const discovery = useLibraryStore((s) => s.discovery);
  const refreshingDailyMix = useLibraryStore((s) => s.refreshingDailyMix);
  const fetchDiscovery = useLibraryStore((s) => s.fetchDiscovery);
  const refreshDailyMix = useLibraryStore((s) => s.refreshDailyMix);

  const playTrack = usePlayerStore((s) => s.playTrack);
  const prefetchTrack = usePlayerStore((s) => s.prefetchTrack);
  const playPlaylist = usePlayerStore((s) => s.playPlaylist);
  const playDailyMix = usePlayerStore((s) => s.playDailyMix);
  const pushRoute = useUiStore((s) => s.pushRoute);
  const theme = useUiStore((s) => s.theme);

  const dark = isDarkTheme(theme);
  const dailyMixScrollerRef = useRef<HTMLDivElement | null>(null);
  const [dailyMixTheme, setDailyMixTheme] = useState<PastelAccentTheme>(DEFAULT_PASTEL_THEME);

  const dailyMix = discovery?.dailyMix ?? null;
  const becauseYouListened = discovery?.becauseYouListened ?? null;
  const rediscover = discovery?.rediscover ?? [];

  const dailyMixFirstArtwork = dailyMix?.tracks[0]?.artworkUrl ?? null;

  useEffect(() => {
    let cancelled = false;
    const resolved = resolveArtworkUrl(dailyMixFirstArtwork, bridgeUrl, bridgeToken);
    if (!resolved) {
      setDailyMixTheme(DEFAULT_PASTEL_THEME);
      return;
    }
    void extractPastelTheme(resolved).then((extracted) => {
      if (!cancelled) {
        setDailyMixTheme(extracted);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [dailyMixFirstArtwork, bridgeUrl, bridgeToken]);

  const {
    canScrollLeft: dailyMixCanScrollLeft,
    canScrollRight: dailyMixCanScrollRight,
    updateScrollState: updateDailyMixScrollState,
    scrollByAmount: scrollDailyMixBy,
  } = useCarouselScroll(dailyMixScrollerRef, dailyMix?.tracks.length ?? 0);

  useEffect(() => {
    if (status === 'connected' && !discovery) {
      void fetchDiscovery();
    }
  }, [status, discovery, fetchDiscovery]);

  const dailyMixMaskClass =
    dailyMixCanScrollLeft && dailyMixCanScrollRight
      ? 'carousel-fade-both'
      : dailyMixCanScrollRight
        ? 'carousel-fade-right'
        : dailyMixCanScrollLeft
          ? 'carousel-fade-left'
          : '';

  const dailyMixGradient = dark
    ? `linear-gradient(135deg, ${dailyMixTheme.darkOrbs[0]} 0%, ${dailyMixTheme.darkOrbs[1]} 52%, ${dailyMixTheme.darkOrbs[2]} 100%)`
    : `linear-gradient(135deg, ${dailyMixTheme.lightOrbs[0]} 0%, ${dailyMixTheme.lightOrbs[1]} 52%, ${dailyMixTheme.lightOrbs[2]} 100%)`;

  const isEmptyEverything =
    history.length === 0 &&
    favorites.length === 0 &&
    playlists.length === 0 &&
    (!stats || stats.topTracks.length === 0) &&
    (!dailyMix || dailyMix.tracks.length === 0);

  return (
    <div className="rz-scroll h-full overflow-y-auto px-8 py-7">
      <div className="mx-auto flex max-w-[1280px] flex-col gap-9 pb-10">
        {/* Offline / Auth notice banner when local bridge isn't connected */}
        {status === 'unauthorized' && (
          <div className="flex flex-wrap items-center justify-between gap-4 rounded-2xl border border-black/[0.06] bg-black/[0.03] px-5 py-4 dark:border-white/[0.08] dark:bg-white/[0.04]">
            <div>
              <p className="text-[14px] font-semibold text-[#111111] dark:text-[#F5F5F7]">
                Local audio bridge token required
              </p>
              <p className="mt-0.5 text-[12.5px] text-[#6E6E73] dark:text-[#98989F]">
                Review your local bridge URL and token in Settings.
              </p>
            </div>
            <button
              type="button"
              onClick={() => pushRoute({ view: 'settings' })}
              className="flex items-center gap-1.5 rounded-full bg-[#111111] px-4 py-2 text-[12.5px] font-semibold text-white transition hover:opacity-90 dark:bg-[#F5F5F7] dark:text-[#111111]"
            >
              <Settings size={14} />
              Open Settings
            </button>
          </div>
        )}

        {/* DISCOVERY 1: Daily Mix Featured Glass Hero Card + Carousel */}
        {dailyMix && dailyMix.tracks.length > 0 && (
          <motion.section
            initial={{ opacity: 0, y: 12 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.3 }}
            className="flex flex-col gap-4"
          >
            <div
              className="relative overflow-hidden rounded-[24px] border border-black/[0.07] p-6 transition-all duration-500 dark:border-white/[0.1]"
              style={{
                background: dailyMixGradient,
              }}
            >
              <div className="relative z-10 flex flex-wrap items-center justify-between gap-5">
                <div className="flex items-center gap-4 min-w-0">
                  {/* 2x2 Mosaic Artwork */}
                  <div className="grid h-20 w-20 shrink-0 grid-cols-2 grid-rows-2 overflow-hidden rounded-2xl shadow-md ring-1 ring-black/[0.08] dark:ring-white/[0.12]">
                    {dailyMix.tracks.slice(0, 4).map((t, i) => (
                      <ArtworkImage
                        key={`${t.identifier}-${i}`}
                        src={t.artworkUrl}
                        alt={sanitizeTrackTitle(t.title, t.author)}
                        className="h-full w-full"
                        iconSize={14}
                      />
                    ))}
                  </div>

                  <div className="min-w-0">
                    <p className="text-[11px] font-bold uppercase tracking-wider text-[#6E6E73] dark:text-[#D4D4DC]">
                      Made For You • {dailyMix.dateKey}
                    </p>
                    <h2 className="mt-0.5 text-[24px] font-bold tracking-tight text-[#111111] dark:text-white">
                      Daily Mix
                    </h2>
                    <p className="mt-0.5 truncate text-[13px] text-[#4B4B52] dark:text-[#C5C5CE]">
                      {sanitizeDailyMixSubtitle(dailyMix.subtitle, dailyMix.seedArtists) ||
                        `${dailyMix.tracks.length} personalized tracks`}
                    </p>
                  </div>
                </div>

                <div className="flex shrink-0 items-center gap-2">
                  <motion.button
                    whileHover={{ scale: 1.03 }}
                    whileTap={{ scale: 0.96 }}
                    type="button"
                    onClick={() => void playDailyMix()}
                    className="flex items-center gap-2 rounded-full bg-[#111111] px-5 py-2.5 text-[13px] font-semibold text-white shadow-md transition hover:opacity-95 dark:bg-[#F5F5F7] dark:text-[#111111]"
                  >
                    <Play size={15} fill="currentColor" />
                    Play Mix
                  </motion.button>
                  <motion.button
                    whileTap={{ scale: 0.94 }}
                    type="button"
                    disabled={refreshingDailyMix}
                    onClick={() => void refreshDailyMix()}
                    title="Refresh Daily Mix"
                    className="flex h-10 w-10 items-center justify-center rounded-full bg-white/75 text-[#111111] shadow-xs transition hover:bg-white disabled:opacity-50 dark:bg-black/30 dark:text-white dark:hover:bg-black/45"
                  >
                    <RefreshCw size={15} className={refreshingDailyMix ? 'animate-spin' : ''} />
                  </motion.button>
                </div>
              </div>
            </div>

            <div className="group/carousel relative -mx-1">
              <div className={dailyMixMaskClass}>
                <div
                  ref={dailyMixScrollerRef}
                  onScroll={updateDailyMixScrollState}
                  className="no-scrollbar flex gap-4 overflow-x-auto overscroll-x-contain px-1 pb-2 pr-14"
                >
                  {dailyMix.tracks.slice(0, 14).map((track, idx) => (
                    <TrackCard
                      key={`dm-${track.identifier}-${idx}`}
                      track={track}
                      index={idx}
                      onPlay={() => void playTrack(track, 'now')}
                      onHover={() => prefetchTrack(track)}
                    />
                  ))}
                </div>
              </div>
              <CarouselScrollArrows
                canScrollLeft={dailyMixCanScrollLeft}
                canScrollRight={dailyMixCanScrollRight}
                onScrollLeft={() => scrollDailyMixBy(-560)}
                onScrollRight={() => scrollDailyMixBy(560)}
              />
            </div>
          </motion.section>
        )}

        {/* 1. Jump back in — Primary Flagship Horizontal Carousel */}
        <CarouselSection
          title="Jump back in"
          icon={<Clock size={15} strokeWidth={2.2} />}
        >
          {history.length > 0 ? (
            history.map((entry, idx) => (
              <TrackCard
                key={`${entry.historyId}-${entry.identifier}`}
                track={entry}
                index={idx}
                onPlay={() => void playTrack(entry, 'now')}
              />
            ))
          ) : (
            <div className="flex w-full items-center justify-between gap-6 rounded-2xl border border-dashed border-black/[0.1] bg-black/[0.02] px-6 py-7 dark:border-white/[0.1] dark:bg-white/[0.025]">
              <div>
                <p className="text-[15px] font-semibold text-[#111111] dark:text-[#F5F5F7]">
                  Your recent listening will appear here
                </p>
                <p className="mt-1 max-w-[460px] text-[13px] text-[#6E6E73] dark:text-[#98989F]">
                  Play any song from YouTube, YT Music, Spotify, SoundCloud, or your local PC folder.
                </p>
              </div>
              <div className="flex shrink-0 items-center gap-2">
                <button
                  type="button"
                  onClick={() => pushRoute({ view: 'search' })}
                  className="flex items-center gap-1.5 rounded-full bg-[#111111] px-4 py-2 text-[12.5px] font-semibold text-white transition hover:opacity-90 dark:bg-[#F5F5F7] dark:text-[#111111]"
                >
                  <Search size={14} />
                  Find Music
                </button>
              </div>
            </div>
          )}
        </CarouselSection>

        {/* DISCOVERY 2: Because you listened to [Seed] */}
        {becauseYouListened && becauseYouListened.tracks.length > 0 && (
          <CarouselSection
            title={`Because you listened to ${sanitizeTrackTitle(becauseYouListened.seedTitle, becauseYouListened.seedAuthor)}`}
            subtitle={sanitizeArtistName(becauseYouListened.seedAuthor)}
            icon={<Compass size={15} strokeWidth={2.2} />}
          >
            {becauseYouListened.tracks.map((track, idx) => (
              <TrackCard
                key={`byl-${track.identifier}-${idx}`}
                track={track}
                index={idx}
                onPlay={() => void playTrack(track, 'now')}
              />
            ))}
          </CarouselSection>
        )}

        {/* DISCOVERY 3: Rediscover (Favorites not played in 14+ days) */}
        {rediscover.length > 0 && (
          <CarouselSection
            title="Rediscover"
            subtitle="Favorites you haven't played in a while"
            icon={<History size={15} strokeWidth={2.2} />}
          >
            {rediscover.map((track, idx) => (
              <TrackCard
                key={`rediscover-${track.identifier}-${idx}`}
                track={track}
                index={idx}
                onPlay={() => void playTrack(track, 'now')}
              />
            ))}
          </CarouselSection>
        )}

        {/* 2. Favorites */}
        {favorites.length > 0 && (
          <CarouselSection
            title="Favorites"
            icon={<Heart size={15} strokeWidth={2.2} />}
            actionLabel="See all"
            onAction={() => pushRoute({ view: 'library', tab: 'liked', playlistId: null })}
          >
            {favorites.slice(0, 20).map((fav, idx) => (
              <TrackCard
                key={fav.identifier}
                track={fav}
                index={idx}
                onPlay={() => void playTrack(fav, 'now')}
              />
            ))}
          </CarouselSection>
        )}

        {/* 3. Your Playlists */}
        {playlists.length > 0 && (
          <CarouselSection
            title="Your Playlists"
            icon={<ListMusic size={15} strokeWidth={2.2} />}
            actionLabel="Manage"
            onAction={() =>
              pushRoute({
                view: 'library',
                tab: 'playlist',
                playlistId: playlists[0]?.id ?? null,
              })
            }
          >
            {playlists.map((pl, idx) => (
              <PlaylistCard
                key={pl.id}
                playlist={pl}
                index={idx}
                onOpen={() =>
                  pushRoute({ view: 'library', tab: 'playlist', playlistId: pl.id })
                }
                onPlayAll={() => void playPlaylist(pl.id, { mode: 'replace' })}
              />
            ))}
          </CarouselSection>
        )}

        {/* 4. Top Played + Compact Listening Stats */}
        {stats && stats.topTracks.length > 0 && (
          <CarouselSection
            title="Top Played"
            icon={<Flame size={15} strokeWidth={2.2} />}
          >
            {stats.topTracks.map((item, idx) => (
              <TrackCard
                key={item.track.identifier}
                track={item.track}
                index={idx}
                badge={`${formatCompactNumber(item.playCount)} ${item.playCount === 1 ? 'play' : 'plays'}`}
                onPlay={() => void playTrack(item.track, 'now')}
              />
            ))}
          </CarouselSection>
        )}

        {/* Listening Stats (IntersectionObserver staggered scroll-reveal) */}
        {stats && !isEmptyEverything && <ListeningStatsSection stats={stats} />}

        {/* Helpful quick-start cards on totally empty fresh setup */}
        {isEmptyEverything && status === 'connected' && (
          <div
            className="grid grid-cols-1 md:grid-cols-3 gap-3.5"
            style={{ contentVisibility: 'auto', containIntrinsicSize: 'auto 220px' }}
          >
            <button
              type="button"
              onClick={() => pushRoute({ view: 'search' })}
              className="rounded-2xl border border-black/[0.06] bg-black/[0.025] p-5 text-left transition hover:bg-black/[0.05] dark:border-white/[0.08] dark:bg-white/[0.03] dark:hover:bg-white/[0.06]"
            >
              <Search size={18} className="text-[#111111] dark:text-[#F5F5F7]" />
              <p className="mt-3 text-[14px] font-semibold text-[#111111] dark:text-[#F5F5F7]">
                Multi-Source Search
              </p>
              <p className="mt-1 text-[12px] text-[#6E6E73] dark:text-[#98989F]">
                Search YouTube, YT Music, Spotify, SoundCloud, or your local PC folder.
              </p>
            </button>
            <button
              type="button"
              onClick={() => pushRoute({ view: 'library', tab: 'liked', playlistId: null })}
              className="rounded-2xl border border-black/[0.06] bg-black/[0.025] p-5 text-left transition hover:bg-black/[0.05] dark:border-white/[0.08] dark:bg-white/[0.03] dark:hover:bg-white/[0.06]"
            >
              <ListMusic size={18} className="text-[#111111] dark:text-[#F5F5F7]" />
              <p className="mt-3 text-[14px] font-semibold text-[#111111] dark:text-[#F5F5F7]">
                Local Playlists
              </p>
              <p className="mt-1 text-[12px] text-[#6E6E73] dark:text-[#98989F]">
                Create playlists or import from YouTube & Spotify links.
              </p>
            </button>
            <button
              type="button"
              onClick={() => pushRoute({ view: 'settings' })}
              className="rounded-2xl border border-black/[0.06] bg-black/[0.025] p-5 text-left transition hover:bg-black/[0.05] dark:border-white/[0.08] dark:bg-white/[0.03] dark:hover:bg-white/[0.06]"
            >
              <Radio size={18} className="text-[#111111] dark:text-[#F5F5F7]" />
              <p className="mt-3 text-[14px] font-semibold text-[#111111] dark:text-[#F5F5F7]">
                Studio Audio Engine
              </p>
              <p className="mt-1 text-[12px] text-[#6E6E73] dark:text-[#98989F]">
                48 kHz Web Audio with 15-band EQ, equal-power crossfade, and local disk caching.
              </p>
            </button>
          </div>
        )}
      </div>
    </div>
  );
};
