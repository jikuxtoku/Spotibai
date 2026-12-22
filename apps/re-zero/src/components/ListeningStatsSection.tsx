import React, { useEffect, useId, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import type { ListeningStats } from '@kaijin-re-zero/shared';
import { useLiquidMorph, usePrefersReducedMotion } from '@/components/LiquidMorph';
import { animationScheduler } from '@/lib/animationScheduler';
import { formatCompactNumber, formatDurationSummary } from '@/lib/format';
import { isDarkTheme, isGlassTheme, useUiStore } from '@/store/useUiStore';

interface ListeningStatsSectionProps {
  stats: ListeningStats;
}

function useCountUp(target: number, active: boolean, skip: boolean, durationMs = 620): number {
  const id = useId();
  const [val, setVal] = useState<number>(() => (skip ? target : 0));
  const currentRef = useRef<number>(skip ? target : 0);

  useEffect(() => {
    if (!active) return;

    if (skip || target <= 0) {
      currentRef.current = target;
      setVal(target);
      return;
    }

    const from = currentRef.current;
    if (from === target) {
      setVal(target);
      return;
    }

    const taskId = `count-up:${id}`;
    const start = performance.now();

    return animationScheduler.register(taskId, {
      onFrame: (now) => {
        const t = Math.min(1, (now - start) / durationMs);
        // easeOutCubic
        const eased = 1 - Math.pow(1 - t, 3);
        const next = Math.round(from + (target - from) * eased);
        currentRef.current = next;
        setVal(next);

        if (t >= 1) {
          currentRef.current = target;
          setVal(target);
          return false;
        }
        return true;
      },
    });
  }, [id, target, active, skip, durationMs]);

  return val;
}

const PlaysStatIcon: React.FC = () => (
  <svg
    width="16"
    height="16"
    viewBox="0 0 16 16"
    fill="none"
    aria-hidden="true"
    className="shrink-0"
  >
    <path
      d="M5.25 4.15C5.25 3.55 5.91 3.19 6.42 3.51L11.75 6.86C12.22 7.16 12.22 7.84 11.75 8.14L6.42 11.49C5.91 11.81 5.25 11.45 5.25 10.85V4.15Z"
      fill="currentColor"
      fillOpacity="0.2"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinejoin="round"
    />
    <path
      d="M2.5 5.5V10.5"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      opacity="0.65"
    />
  </svg>
);

const ActiveTimeStatIcon: React.FC = () => (
  <svg
    width="16"
    height="16"
    viewBox="0 0 16 16"
    fill="none"
    aria-hidden="true"
    className="shrink-0"
  >
    <circle
      cx="8"
      cy="8"
      r="5.75"
      fill="currentColor"
      fillOpacity="0.14"
      stroke="currentColor"
      strokeWidth="1.5"
    />
    <path
      d="M8 4.85V8.15L10.35 9.65"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  </svg>
);

const DiscoveredStatIcon: React.FC = () => (
  <svg
    width="16"
    height="16"
    viewBox="0 0 16 16"
    fill="none"
    aria-hidden="true"
    className="shrink-0"
  >
    <circle
      cx="8"
      cy="8"
      r="5.75"
      fill="currentColor"
      fillOpacity="0.14"
      stroke="currentColor"
      strokeWidth="1.5"
    />
    <circle cx="8" cy="8" r="1.75" stroke="currentColor" strokeWidth="1.4" />
    <path
      d="M5.1 5.65A3.8 3.8 0 0 1 8 4.2"
      stroke="currentColor"
      strokeWidth="1.35"
      strokeLinecap="round"
      opacity="0.7"
    />
  </svg>
);

const SavedLibraryStatIcon: React.FC = () => (
  <svg
    width="16"
    height="16"
    viewBox="0 0 16 16"
    fill="none"
    aria-hidden="true"
    className="shrink-0"
  >
    <path
      d="M8 13.15C8 13.15 2.75 9.85 2.75 6.05C2.75 4.42 4.02 3.15 5.58 3.15C6.55 3.15 7.42 3.64 8 4.4C8.58 3.64 9.45 3.15 10.42 3.15C11.98 3.15 13.25 4.42 13.25 6.05C13.25 9.85 8 13.15 8 13.15Z"
      fill="currentColor"
      fillOpacity="0.18"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinejoin="round"
    />
  </svg>
);

const InfoBadgeIcon: React.FC = () => (
  <svg
    width="13"
    height="13"
    viewBox="0 0 16 16"
    fill="none"
    aria-hidden="true"
    className="shrink-0"
  >
    <circle cx="8" cy="8" r="6.25" stroke="currentColor" strokeWidth="1.5" />
    <path d="M8 7.25V11" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    <circle cx="8" cy="4.85" r="0.85" fill="currentColor" />
  </svg>
);

interface StatCardConfig {
  id: string;
  label: string;
  value: string;
  caption: string;
  captionTitle?: string;
  accentLight: string;
  accentDark: string;
  barRatio: number;
  icon: React.ReactNode;
  hasPlayCountInfo?: boolean;
}

export const ListeningStatsSection: React.FC<ListeningStatsSectionProps> = ({ stats }) => {
  const sectionRef = useRef<HTMLElement | null>(null);
  const infoTriggerRef = useRef<HTMLDivElement | null>(null);
  const playRuleTooltipId = useId();

  const [revealed, setRevealed] = useState(false);
  const [infoHovered, setInfoHovered] = useState(false);
  const [infoFocused, setInfoFocused] = useState(false);
  const [infoPinned, setInfoPinned] = useState(false);

  const theme = useUiStore((s) => s.theme);
  const reduced = usePrefersReducedMotion();
  const morph = useLiquidMorph({ intensity: 'subtle', duration: 0.34 });

  const dark = isDarkTheme(theme);
  const glass = isGlassTheme(theme);
  const infoOpen = infoHovered || infoFocused || infoPinned;

  useEffect(() => {
    if (revealed) return;
    const el = sectionRef.current;
    if (!el || typeof IntersectionObserver === 'undefined') {
      setRevealed(true);
      return;
    }

    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          setRevealed(true);
          observer.disconnect();
        }
      },
      { threshold: 0.2, rootMargin: '0px 0px -16px 0px' },
    );

    observer.observe(el);
    return () => observer.disconnect();
  }, [revealed]);

  // Dismiss click-pinned info tooltip on Escape or outside click (zero listeners while unpinned)
  useEffect(() => {
    if (!infoPinned) return;

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setInfoPinned(false);
      }
    };
    const handlePointerDown = (e: PointerEvent) => {
      if (infoTriggerRef.current && !infoTriggerRef.current.contains(e.target as Node)) {
        setInfoPinned(false);
      }
    };

    document.addEventListener('keydown', handleKeyDown);
    document.addEventListener('pointerdown', handlePointerDown);
    return () => {
      document.removeEventListener('keydown', handleKeyDown);
      document.removeEventListener('pointerdown', handlePointerDown);
    };
  }, [infoPinned]);

  const savedTotal = stats.favoritesCount + stats.playlistsCount;

  const animPlays = useCountUp(stats.totalPlays, revealed, reduced);
  const animDurationMs = useCountUp(stats.totalDurationMs, revealed, reduced, 700);
  const animUnique = useCountUp(stats.uniqueTracks, revealed, reduced);
  const animSavedTotal = useCountUp(savedTotal, revealed, reduced);
  const animFavs = useCountUp(stats.favoritesCount, revealed, reduced);
  const animPlaylists = useCountUp(stats.playlistsCount, revealed, reduced);

  const playsBarRatio =
    stats.totalPlays <= 0
      ? 0.08
      : Math.min(1, Math.max(0.2, Math.log10(stats.totalPlays + 1) / 3));
  const durationBarRatio =
    stats.totalDurationMs <= 0
      ? 0.08
      : Math.min(1, Math.max(0.2, Math.log10(stats.totalDurationMs / 60000 + 1) / 3.2));
  const uniqueBarRatio =
    stats.uniqueTracks <= 0
      ? 0.08
      : stats.totalPlays > 0
        ? Math.min(1, Math.max(0.2, stats.uniqueTracks / stats.totalPlays))
        : Math.min(1, Math.max(0.2, Math.log10(stats.uniqueTracks + 1) / 2.5));
  const savedBarRatio =
    savedTotal <= 0
      ? 0.08
      : Math.min(1, Math.max(0.2, Math.log10(savedTotal + 1) / 2.2));

  const cards: StatCardConfig[] = [
    {
      id: 'total-plays',
      label: 'Total Plays',
      value: formatCompactNumber(animPlays),
      caption: 'Completed plays',
      accentLight: '#4F46E5',
      accentDark: '#818CF8',
      barRatio: playsBarRatio,
      icon: <PlaysStatIcon />,
      hasPlayCountInfo: true,
    },
    {
      id: 'time-listened',
      label: 'Time Listened',
      value: formatDurationSummary(animDurationMs),
      caption: 'Active listening',
      accentLight: '#0369A1',
      accentDark: '#38BDF8',
      barRatio: durationBarRatio,
      icon: <ActiveTimeStatIcon />,
    },
    {
      id: 'unique-tracks',
      label: 'Unique Tracks',
      value: formatCompactNumber(animUnique),
      caption: 'Songs discovered',
      accentLight: '#047857',
      accentDark: '#34D399',
      barRatio: uniqueBarRatio,
      icon: <DiscoveredStatIcon />,
    },
    {
      id: 'saved-library',
      label: 'Saved Library',
      value: formatCompactNumber(animSavedTotal),
      caption: `${formatCompactNumber(animFavs)} liked • ${formatCompactNumber(animPlaylists)} ${
        stats.playlistsCount === 1 ? 'playlist' : 'playlists'
      }`,
      captionTitle: 'Liked & playlists',
      accentLight: '#BE123C',
      accentDark: '#FB7185',
      barRatio: savedBarRatio,
      icon: <SavedLibraryStatIcon />,
    },
  ];

  const cardSurfaceClass = glass
    ? 'border-white/55 bg-white/72 dark:border-white/[0.13] dark:bg-white/[0.06]'
    : 'border-black/[0.075] bg-gradient-to-b from-white to-[#F7F7FA] dark:border-white/[0.09] dark:from-white/[0.055] dark:to-white/[0.022]';

  const cardElevationShadow = dark
    ? 'inset 0 1px 0 var(--rz-specular, rgba(255, 255, 255, 0.11)), 0 1px 2px rgba(0, 0, 0, 0.34), 0 12px 26px -14px rgba(0, 0, 0, 0.6)'
    : 'inset 0 1px 0 var(--rz-specular, rgba(255, 255, 255, 0.92)), 0 1px 2px rgba(0, 0, 0, 0.03), 0 8px 22px -14px rgba(0, 0, 0, 0.12)';

  return (
    <section ref={sectionRef} aria-label="Listening Statistics" className="pt-2">
      <div className="mb-3.5 flex items-baseline justify-between gap-2">
        <h2 className="text-[18px] font-bold tracking-tight text-[var(--rz-ink)]">
          Listening Stats
        </h2>
        <span className="text-[11.5px] font-medium text-[var(--rz-muted)]">
          All-time overview
        </span>
      </div>

      <div className="grid grid-cols-2 gap-3.5 lg:grid-cols-4">
        {cards.map((card, idx) => {
          const fallbackAccent = dark ? card.accentDark : card.accentLight;
          const accentExpr = `var(--rz-accent, ${fallbackAccent})`;

          const elevateCard = Boolean(card.hasPlayCountInfo && infoOpen);

          return (
            <motion.div
              key={card.id}
              initial={reduced ? { opacity: 0 } : { opacity: 0, y: 14, scale: 0.97 }}
              animate={
                revealed
                  ? { opacity: 1, y: 0, scale: 1 }
                  : reduced
                    ? { opacity: 0 }
                    : { opacity: 0, y: 14, scale: 0.97 }
              }
              transition={{
                ...morph.transition,
                delay: reduced ? 0 : idx * 0.07,
              }}
              className={`relative h-full ${elevateCard ? 'z-30' : 'z-0'}`}
            >
              <div
                className={`group relative flex h-full min-h-[128px] flex-col justify-between rounded-2xl border p-4 ${cardSurfaceClass} ${
                  reduced ? '' : 'transition-transform duration-200 ease-out hover:-translate-y-0.5'
                }`}
                style={{ boxShadow: cardElevationShadow }}
              >
                {/* Clipped decorative layers (radial accent glow, specular top hairline, hover sheen) */}
                <div
                  aria-hidden="true"
                  className="pointer-events-none absolute inset-0 overflow-hidden rounded-2xl"
                >
                  <div
                    className="absolute inset-0 opacity-80 transition-opacity duration-300 group-hover:opacity-100"
                    style={{
                      background: `radial-gradient(circle at 90% 10%, color-mix(in srgb, ${accentExpr} ${
                        dark ? '22%' : '14%'
                      }, transparent) 0%, transparent 66%)`,
                    }}
                  />
                  <div
                    className="absolute inset-x-0 top-0 h-px"
                    style={{
                      background: `linear-gradient(90deg, transparent 6%, var(--rz-specular, rgba(255, 255, 255, 0.85)) 48%, color-mix(in srgb, ${accentExpr} ${
                        dark ? '38%' : '26%'
                      }, transparent) 84%, transparent 98%)`,
                    }}
                  />
                  {!reduced && (
                    <div
                      className="absolute inset-0 opacity-0 transition-opacity duration-300 group-hover:opacity-100"
                      style={{
                        background: `linear-gradient(125deg, transparent 22%, rgba(255, 255, 255, ${
                          dark ? '0.045' : '0.38'
                        }) 48%, transparent 72%)`,
                      }}
                    />
                  )}
                </div>

                {/* Card Header: Label (+ optional accessible info tooltip) & Icon Badge */}
                <div className="relative z-10 flex items-start justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-1.5 pt-0.5">
                    <p className="truncate text-[10.5px] font-semibold uppercase tracking-[0.08em] text-[var(--rz-muted)]">
                      {card.label}
                    </p>

                    {card.hasPlayCountInfo && (
                      <div
                        ref={infoTriggerRef}
                        className="relative inline-flex shrink-0 items-center"
                        onMouseEnter={() => setInfoHovered(true)}
                        onMouseLeave={() => setInfoHovered(false)}
                      >
                        <button
                          type="button"
                          aria-label="How plays are counted"
                          aria-expanded={infoOpen}
                          aria-describedby={infoOpen ? playRuleTooltipId : undefined}
                          onClick={() => setInfoPinned((prev) => !prev)}
                          onFocus={() => setInfoFocused(true)}
                          onBlur={() => setInfoFocused(false)}
                          onKeyDown={(e) => {
                            if (e.key === 'Escape') {
                              setInfoPinned(false);
                              setInfoHovered(false);
                              setInfoFocused(false);
                            }
                          }}
                          className="inline-flex h-4 w-4 items-center justify-center rounded-full text-[var(--rz-muted)] opacity-75 transition-opacity hover:opacity-100 focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-black/30 dark:focus-visible:ring-white/40"
                        >
                          <InfoBadgeIcon />
                        </button>

                        <AnimatePresence>
                          {infoOpen && (
                            <motion.div
                              key="play-rule-tooltip"
                              initial={reduced ? { opacity: 0 } : { opacity: 0, y: 4, scale: 0.97 }}
                              animate={reduced ? { opacity: 1 } : { opacity: 1, y: 0, scale: 1 }}
                              exit={reduced ? { opacity: 0 } : { opacity: 0, y: 3, scale: 0.97 }}
                              transition={{ duration: reduced ? 0.1 : 0.16, ease: 'easeOut' }}
                              className="pointer-events-auto absolute bottom-full -left-2 z-30 pb-2"
                            >
                              <div
                                id={playRuleTooltipId}
                                role="tooltip"
                                className="w-56 rounded-xl border border-black/[0.09] bg-white/95 px-3 py-2.5 text-[11.5px] font-medium leading-relaxed text-[#111111] shadow-[0_14px_30px_-10px_rgba(0,0,0,0.22)] dark:border-white/[0.14] dark:bg-[#1C1C22]/95 dark:text-[#F5F5F7] dark:shadow-[0_16px_34px_-10px_rgba(0,0,0,0.7)]"
                              >
                                A play is counted once you&apos;ve listened to at least 50% of a track.
                              </div>
                            </motion.div>
                          )}
                        </AnimatePresence>
                      </div>
                    )}
                  </div>

                  <span
                    aria-hidden="true"
                    className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-xl border ${
                      reduced ? '' : 'transition-transform duration-200 ease-out group-hover:scale-[1.05]'
                    }`}
                    style={{
                      color: accentExpr,
                      backgroundColor: `color-mix(in srgb, ${accentExpr} ${dark ? '18%' : '11%'}, transparent)`,
                      borderColor: `color-mix(in srgb, ${accentExpr} ${dark ? '30%' : '20%'}, transparent)`,
                    }}
                  >
                    {card.icon}
                  </span>
                </div>

                {/* Hero Metric & Secondary Metadata */}
                <div className="relative z-10 mt-3 min-w-0">
                  <p className="truncate text-[24px] font-bold leading-tight tracking-tight tabular-nums text-[var(--rz-ink)]">
                    {card.value}
                  </p>
                  <p
                    title={card.captionTitle}
                    className="mt-1 truncate text-[11.5px] font-medium tabular-nums text-[var(--rz-muted)]"
                  >
                    {card.caption}
                  </p>
                </div>

                {/* Subtle Micro-Visual Accent Progress Bar (GPU scaleX only) */}
                <div
                  aria-hidden="true"
                  className="relative z-10 mt-3.5 h-[3px] w-full overflow-hidden rounded-full bg-black/[0.055] dark:bg-white/[0.08]"
                >
                  <motion.div
                    initial={reduced ? { scaleX: card.barRatio } : { scaleX: 0 }}
                    animate={{ scaleX: revealed ? card.barRatio : 0 }}
                    transition={{
                      duration: reduced ? 0 : 0.65,
                      delay: reduced ? 0 : 0.1 + idx * 0.07,
                      ease: [0.22, 1, 0.36, 1],
                    }}
                    className="h-full w-full origin-left rounded-full"
                    style={{
                      background: `linear-gradient(90deg, color-mix(in srgb, ${accentExpr} ${
                        dark ? '52%' : '42%'
                      }, transparent) 0%, ${accentExpr} 100%)`,
                    }}
                  />
                </div>
              </div>
            </motion.div>
          );
        })}
      </div>
    </section>
  );
};
