import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  sanitizeArtistName,
  type ArtistProfile,
  type ArtistSortKey,
} from '@kaijin-re-zero/shared';
import { ArrowLeft, Disc3, Play, RefreshCw, Shuffle, UserRound } from 'lucide-react';
import { ArtworkImage } from '@/components/ArtworkImage';
import { LiquidMorphPill } from '@/components/LiquidMorph';
import { TrackRow } from '@/components/TrackRow';
import { VirtualTrackList } from '@/components/VirtualTrackList';
import { apiClient } from '@/lib/apiClient';
import {
  DEFAULT_PASTEL_THEME,
  extractPastelTheme,
  type PastelAccentTheme,
} from '@/lib/colorExtractor';
import { formatCompactNumber, resolveArtworkUrl } from '@/lib/format';
import { useConnectionStore } from '@/store/useConnectionStore';
import { usePlayerStore } from '@/store/usePlayerStore';
import { isDarkTheme, isGlassTheme, useUiStore } from '@/store/useUiStore';

interface ArtistViewProps {
  artistName: string;
}

const SORT_LABELS: Record<ArtistSortKey, string> = {
  popularity: 'Popularity',
  views: 'Total Plays',
  userPlays: 'Your Plays',
  releaseDate: 'Newest',
};

export const ArtistView: React.FC<ArtistViewProps> = ({ artistName }) => {
  const bridgeUrl = useConnectionStore((s) => s.preferences.bridgeUrl);
  const bridgeToken = useConnectionStore((s) => s.preferences.bridgeToken);

  const playTrack = usePlayerStore((s) => s.playTrack);
  const playTracks = usePlayerStore((s) => s.playTracks);
  const currentTrackId = usePlayerStore((s) => s.player.currentTrack?.identifier ?? null);

  const goBack = useUiStore((s) => s.goBack);
  const canGoBack = useUiStore((s) => s.canGoBack);
  const pushRoute = useUiStore((s) => s.pushRoute);
  const pushToast = useUiStore((s) => s.pushToast);
  const theme = useUiStore((s) => s.theme);
  const dynamicTintEnabled = useUiStore((s) => s.dynamicTintEnabled);
  const customBackground = useUiStore((s) => s.customBackground);
  const performanceMode = useUiStore((s) => s.performanceMode);

  const [profile, setProfile] = useState<ArtistProfile | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sortBy, setSortBy] = useState<ArtistSortKey>('popularity');
  const [heroTheme, setHeroTheme] = useState<PastelAccentTheme>(DEFAULT_PASTEL_THEME);

  const cleanName = sanitizeArtistName(artistName);
  const dark = isDarkTheme(theme);
  const glass = isGlassTheme(theme);
  const hasCustomAccent = Boolean(
    customBackground.enabled &&
      customBackground.autoColorSync &&
      (customBackground.accentOverride || customBackground.extractedPalette),
  );

  const loadProfile = useCallback(
    async (refresh = false) => {
      if (refresh) {
        setRefreshing(true);
      } else {
        setLoading(true);
      }
      setError(null);
      try {
        const res = await apiClient.getArtistProfile(cleanName, refresh);
        setProfile(res);
        setSortBy((prev) => (res.availableSorts.includes(prev) ? prev : 'popularity'));
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Could not load artist profile');
      } finally {
        setLoading(false);
        setRefreshing(false);
      }
    },
    [cleanName],
  );

  useEffect(() => {
    void loadProfile(false);
  }, [loadProfile]);

  const heroArtSource = profile?.imageUrl ?? profile?.tracks[0]?.track.artworkUrl ?? null;

  useEffect(() => {
    let cancelled = false;
    if (!dynamicTintEnabled) {
      setHeroTheme(DEFAULT_PASTEL_THEME);
      return;
    }
    const resolved = resolveArtworkUrl(heroArtSource, bridgeUrl, bridgeToken);
    if (!resolved) {
      setHeroTheme(DEFAULT_PASTEL_THEME);
      return;
    }
    void extractPastelTheme(resolved).then((extracted) => {
      if (!cancelled) {
        setHeroTheme(extracted);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [heroArtSource, bridgeUrl, bridgeToken, dynamicTintEnabled]);

  const sortedItems = useMemo(() => {
    if (!profile) return [];
    const copy = [...profile.tracks];
    switch (sortBy) {
      case 'views':
        copy.sort((a, b) => (b.viewCount ?? -1) - (a.viewCount ?? -1));
        break;
      case 'userPlays':
        copy.sort((a, b) => b.userPlays - a.userPlays || b.popularityScore - a.popularityScore);
        break;
      case 'releaseDate':
        copy.sort(
          (a, b) =>
            (a.publishedDaysAgo ?? Number.MAX_SAFE_INTEGER) -
            (b.publishedDaysAgo ?? Number.MAX_SAFE_INTEGER),
        );
        break;
      case 'popularity':
      default:
        copy.sort((a, b) => b.popularityScore - a.popularityScore);
        break;
    }
    return copy;
  }, [profile, sortBy]);

  const totalTrackViews = useMemo(() => {
    if (!profile) return 0;
    return profile.tracks.reduce(
      (sum, item) => sum + (item.viewCount !== null && item.viewCount > 0 ? item.viewCount : 0),
      0,
    );
  }, [profile]);

  const handlePlayAll = () => {
    if (sortedItems.length === 0) return;
    void playTracks(
      sortedItems.map((i) => i.track),
      'now',
    );
  };

  const handleShuffleAll = () => {
    if (sortedItems.length === 0) return;
    const shuffled = [...sortedItems.map((i) => i.track)];
    for (let i = shuffled.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
    }
    void playTracks(shuffled, 'now');
  };

  const handleBack = () => {
    if (canGoBack()) {
      goBack();
    } else {
      pushRoute({ view: 'home' });
    }
  };

  const heroOrbs = dark ? heroTheme.darkOrbs : heroTheme.lightOrbs;
  const heroAmbientBackdrop = hasCustomAccent
    ? `radial-gradient(ellipse 68% 95% at 12% 35%, color-mix(in srgb, var(--rz-accent) ${dark ? '24%' : '16%'}, transparent) 0%, transparent 72%), radial-gradient(ellipse 56% 85% at 92% 18%, color-mix(in srgb, var(--rz-accent-strong, var(--rz-accent)) ${dark ? '18%' : '12%'}, transparent) 0%, transparent 70%)`
    : `radial-gradient(ellipse 64% 95% at 12% 38%, ${heroOrbs[0]} 0%, transparent 72%), radial-gradient(ellipse 56% 85% at 88% 15%, ${heroOrbs[1]} 0%, transparent 70%), radial-gradient(ellipse 48% 75% at 62% 100%, ${heroOrbs[2]} 0%, transparent 70%)`;

  const displayName = profile?.sanitizedName || cleanName;

  return (
    <div className="rz-scroll flex h-full min-h-0 flex-col overflow-y-auto px-6 pt-6 pb-12 sm:px-7">
      {/* Top back + refresh bar */}
      <div className="mb-4 flex shrink-0 items-center justify-between gap-3">
        <button
          type="button"
          onClick={handleBack}
          className="inline-flex items-center gap-1.5 rounded-full bg-black/[0.05] px-3 py-1.5 text-[12px] font-semibold text-[var(--rz-ink)] transition hover:bg-black/[0.09] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-black/30 dark:bg-white/[0.08] dark:hover:bg-white/[0.14] dark:focus-visible:ring-white/40"
        >
          <ArrowLeft size={14} />
          Back
        </button>

        <button
          type="button"
          disabled={refreshing || loading}
          onClick={() => void loadProfile(true)}
          className="inline-flex items-center gap-1.5 rounded-full bg-black/[0.05] px-3 py-1.5 text-[12px] font-semibold text-[var(--rz-muted)] transition hover:bg-black/[0.09] hover:text-[var(--rz-ink)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-black/30 disabled:opacity-45 dark:bg-white/[0.08] dark:hover:bg-white/[0.14] dark:focus-visible:ring-white/40"
        >
          <RefreshCw size={12} className={refreshing ? 'animate-spin' : ''} />
          Refresh
        </button>
      </div>

      {/* Hero Header — shrink-0 prevents flexbox collapse under long track lists */}
      <section
        aria-label={`${displayName} profile`}
        className={`relative shrink-0 overflow-hidden rounded-3xl border px-5 py-5 transition-colors duration-300 sm:px-7 sm:py-6 ${
          glass
            ? 'border-white/55 bg-white/75 dark:border-white/[0.14] dark:bg-white/[0.06]'
            : 'border-black/[0.075] bg-white/85 dark:border-white/[0.1] dark:bg-white/[0.04]'
        }`}
        style={{
          boxShadow: dark
            ? 'inset 0 1px 0 var(--rz-specular, rgba(255, 255, 255, 0.11)), 0 14px 34px -18px rgba(0, 0, 0, 0.65)'
            : 'inset 0 1px 0 var(--rz-specular, rgba(255, 255, 255, 0.85)), 0 10px 28px -18px rgba(0, 0, 0, 0.12)',
        }}
      >
        {/* Subtle ambient theme / artwork wash */}
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 transition-opacity duration-500"
          style={{
            background: heroAmbientBackdrop,
            opacity: dark ? 0.88 : 0.72,
          }}
        />

        {/* Crisp top-edge specular highlight */}
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-x-0 top-0 h-px"
          style={{
            background:
              'linear-gradient(90deg, transparent 6%, var(--rz-specular, rgba(255, 255, 255, 0.7)) 50%, transparent 94%)',
          }}
        />

        <div className="relative z-10 flex flex-wrap items-center gap-5 sm:gap-6">
          {/* Circular Artist Avatar */}
          <div className="relative h-24 w-24 shrink-0 sm:h-28 sm:w-28">
            {!performanceMode && (
              <div
                aria-hidden="true"
                className="pointer-events-none absolute -inset-1.5 rounded-full opacity-55 blur-md"
                style={{
                  background: hasCustomAccent
                    ? 'radial-gradient(circle, color-mix(in srgb, var(--rz-accent) 45%, transparent) 0%, transparent 72%)'
                    : `radial-gradient(circle, ${heroOrbs[0]} 0%, transparent 72%)`,
                }}
              />
            )}
            <div className="relative h-full w-full overflow-hidden rounded-full border border-black/[0.09] bg-black/[0.05] shadow-[0_12px_28px_-12px_rgba(0,0,0,0.34)] dark:border-white/[0.16] dark:bg-white/[0.06]">
              {profile?.imageUrl ? (
                <ArtworkImage
                  src={profile.imageUrl}
                  alt={displayName}
                  className="h-full w-full"
                  iconSize={36}
                  eager
                />
              ) : (
                <div className="flex h-full w-full items-center justify-center text-[var(--rz-muted)]">
                  <UserRound size={40} />
                </div>
              )}
            </div>
          </div>

          {/* Artist Metadata & Actions */}
          <div className="min-w-[min(220px,100%)] flex-1">
            <p
              className="inline-flex items-center gap-1.5 text-[10.5px] font-bold uppercase tracking-[0.14em]"
              style={{
                color: hasCustomAccent ? 'var(--rz-accent)' : 'var(--rz-muted)',
              }}
            >
              <span
                aria-hidden="true"
                className="h-1.5 w-1.5 shrink-0 rounded-full"
                style={{
                  backgroundColor: hasCustomAccent
                    ? 'var(--rz-accent)'
                    : dark
                      ? 'rgba(245, 245, 247, 0.55)'
                      : 'rgba(17, 17, 17, 0.45)',
                }}
              />
              Artist Profile
            </p>

            <h1 className="mt-1.5 break-words text-[clamp(1.5rem,3vw,2.125rem)] font-bold leading-[1.15] tracking-tight text-[var(--rz-ink)]">
              {displayName}
            </h1>

            <div className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-[12.5px] font-medium tabular-nums text-[var(--rz-muted)]">
              {profile?.subscriberText && (
                <>
                  <span>{profile.subscriberText}</span>
                  <span aria-hidden="true" className="opacity-45">
                    •
                  </span>
                </>
              )}
              <span>
                {profile
                  ? `${profile.tracks.length} ${profile.tracks.length === 1 ? 'track' : 'tracks'}`
                  : 'Loading catalog…'}
              </span>
              {profile && totalTrackViews > 0 && (
                <>
                  <span aria-hidden="true" className="opacity-45">
                    •
                  </span>
                  <span>{formatCompactNumber(totalTrackViews)} total plays</span>
                </>
              )}
              {profile && profile.totalUserPlays > 0 && (
                <>
                  <span aria-hidden="true" className="opacity-45">
                    •
                  </span>
                  <span>
                    {formatCompactNumber(profile.totalUserPlays)}{' '}
                    {profile.totalUserPlays === 1 ? 'play' : 'plays'} by you
                  </span>
                </>
              )}
            </div>

            <div className="mt-4 flex flex-wrap items-center gap-2.5">
              <button
                type="button"
                disabled={sortedItems.length === 0}
                onClick={handlePlayAll}
                className="inline-flex items-center gap-2 rounded-full bg-[#111111] px-5 py-2 text-[13px] font-semibold text-white shadow-[0_6px_18px_-8px_rgba(0,0,0,0.45)] transition-[transform,opacity] duration-150 hover:-translate-y-[0.5px] hover:opacity-92 active:scale-[0.97] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#111111]/40 focus-visible:ring-offset-2 disabled:pointer-events-none disabled:opacity-40 dark:bg-[#F5F5F7] dark:text-[#111111] dark:focus-visible:ring-white/50"
              >
                <Play size={14} fill="currentColor" />
                Play All
              </button>
              <button
                type="button"
                disabled={sortedItems.length === 0}
                onClick={handleShuffleAll}
                className="inline-flex items-center gap-2 rounded-full border border-black/[0.08] bg-white/75 px-4 py-2 text-[13px] font-semibold text-[var(--rz-ink)] shadow-[0_1px_2px_rgba(0,0,0,0.04)] transition-[transform,background-color,opacity] duration-150 hover:-translate-y-[0.5px] hover:bg-white active:scale-[0.97] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-black/30 disabled:pointer-events-none disabled:opacity-40 dark:border-white/[0.12] dark:bg-white/[0.09] dark:hover:bg-white/[0.16] dark:focus-visible:ring-white/40"
              >
                <Shuffle size={14} />
                Shuffle
              </button>
            </div>
          </div>
        </div>
      </section>

      {/* Content */}
      {loading ? (
        <div className="mt-6 flex shrink-0 flex-col gap-2">
          {Array.from({ length: 6 }, (_, i) => (
            <div
              key={i}
              className="h-14 animate-pulse rounded-2xl bg-black/[0.04] dark:bg-white/[0.05]"
            />
          ))}
        </div>
      ) : error ? (
        <div className="mt-8 shrink-0 rounded-2xl border border-rose-500/20 bg-rose-500/8 p-5 text-[13px] text-rose-600 dark:text-rose-400">
          {error}
        </div>
      ) : !profile || sortedItems.length === 0 ? (
        <div className="mt-12 flex shrink-0 flex-col items-center justify-center gap-2 text-center text-[var(--rz-muted)]">
          <Disc3 size={28} className="opacity-45" />
          <p className="text-[14px] font-semibold text-[var(--rz-ink)]">
            No tracks found for {cleanName}
          </p>
          <p className="text-[12.5px]">Try refreshing or checking your network connection.</p>
        </div>
      ) : (
        <>
          {/* Sort bar — strictly shows only real available metrics */}
          <div className="mt-6 mb-3 flex shrink-0 flex-wrap items-center justify-between gap-3">
            <h2 className="text-[18px] font-bold tracking-tight text-[var(--rz-ink)]">
              Top Tracks
            </h2>

            {profile.availableSorts.length > 1 && (
              <div
                role="tablist"
                aria-label="Sort artist tracks"
                className="no-scrollbar inline-flex max-w-full items-center gap-1 overflow-x-auto rounded-full bg-black/[0.05] p-1 dark:bg-white/[0.07]"
              >
                {profile.availableSorts.map((key) => {
                  const active = sortBy === key;
                  return (
                    <button
                      key={key}
                      type="button"
                      role="tab"
                      aria-selected={active}
                      onClick={() => setSortBy(key)}
                      className={`relative shrink-0 rounded-full px-3 py-1 text-[12px] font-semibold transition-colors ${
                        active
                          ? 'text-white dark:text-[#111111]'
                          : 'text-[var(--rz-muted)] hover:text-[var(--rz-ink)]'
                      }`}
                    >
                      {active && (
                        <LiquidMorphPill
                          layoutId="artist-sort-pill"
                          intensity="subtle"
                          className="rounded-full bg-[#111111] dark:bg-[#F5F5F7]"
                        />
                      )}
                      <span className="relative z-10">{SORT_LABELS[key]}</span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          <VirtualTrackList
            items={sortedItems}
            itemHeight={62}
            overscan={8}
            className="flex shrink-0 flex-col gap-0.5"
            getKey={(item) => item.track.identifier}
            renderItem={(item, idx) => {
              const parts: string[] = [];
              if (item.viewCount !== null && item.viewCount > 0) {
                parts.push(`${formatCompactNumber(item.viewCount)} plays`);
              }
              if (item.userPlays > 0) {
                parts.push(`${item.userPlays} yours`);
              }
              if (item.publishedLabel) {
                parts.push(item.publishedLabel);
              }
              return (
                <TrackRow
                  track={item.track}
                  index={idx}
                  isCurrent={currentTrackId === item.track.identifier}
                  subtitleExtra={parts.length > 0 ? parts.join(' • ') : undefined}
                  onPlayNow={() => void playTrack(item.track, 'now')}
                />
              );
            }}
          />

          {/* Albums / Releases (only rendered when real releases exist) */}
          {profile.releases.length > 0 && (
            <section className="mt-8 shrink-0">
              <h2 className="mb-3.5 text-[18px] font-bold tracking-tight text-[var(--rz-ink)]">
                Albums & Releases
              </h2>
              <div
                className="grid grid-cols-2 gap-4 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5"
                style={{ contentVisibility: 'auto', containIntrinsicSize: 'auto 220px' }}
              >
                {profile.releases.map((rel) => (
                  <button
                    key={rel.id}
                    type="button"
                    onClick={() => {
                      if (rel.url) {
                        void usePlayerStore.getState().playQuery(rel.url, 'ytmusic', 'now');
                      } else {
                        pushToast('info', `Searching "${rel.title}"…`);
                        pushRoute({ view: 'search', initialQuery: `${cleanName} ${rel.title}` });
                      }
                    }}
                    className="group flex min-w-0 flex-col text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-black/30 rounded-2xl dark:focus-visible:ring-white/40"
                  >
                    <div className="relative aspect-square w-full overflow-hidden rounded-2xl border border-black/[0.06] bg-black/[0.04] dark:border-white/[0.08] dark:bg-white/[0.05]">
                      <ArtworkImage
                        src={rel.artworkUrl}
                        alt={rel.title}
                        className="h-full w-full transition-transform duration-300 group-hover:scale-105"
                        iconSize={28}
                      />
                      <span className="absolute bottom-2.5 right-2.5 flex h-9 w-9 translate-y-2 scale-90 items-center justify-center rounded-full bg-[#111111] text-white opacity-0 shadow-md transition-all group-hover:translate-y-0 group-hover:scale-100 group-hover:opacity-100 dark:bg-[#F5F5F7] dark:text-[#111111]">
                        <Play size={14} fill="currentColor" className="translate-x-[1px]" />
                      </span>
                    </div>
                    <p className="mt-2 w-full truncate text-[13px] font-semibold text-[var(--rz-ink)]">
                      {rel.title}
                    </p>
                    <p className="mt-0.5 w-full truncate text-[11.5px] text-[var(--rz-muted)]">
                      {rel.trackCount ? `${rel.trackCount} tracks` : rel.subtitle || 'Release'}
                    </p>
                  </button>
                ))}
              </div>
            </section>
          )}
        </>
      )}
    </div>
  );
};
