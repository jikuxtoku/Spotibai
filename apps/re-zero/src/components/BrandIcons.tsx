import React from 'react';
import type { SearchFilterSource, SearchSource } from '@kaijin-re-zero/shared';

interface IconProps {
  size?: number;
  className?: string;
}

/** Balanced 4-node grid mark representing all music sources */
export const AllSourcesMark: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="currentColor"
    aria-hidden="true"
    className={className}
  >
    <rect x="3" y="3" width="8" height="8" rx="2.2" />
    <rect x="13" y="3" width="8" height="8" rx="2.2" opacity="0.72" />
    <rect x="3" y="13" width="8" height="8" rx="2.2" opacity="0.72" />
    <rect x="13" y="13" width="8" height="8" rx="2.2" />
  </svg>
);

/** Authentic YouTube rounded play rectangle */
export const YouTubeMark: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="currentColor"
    aria-hidden="true"
    className={className}
  >
    <path d="M23.5 6.2a3.01 3.01 0 0 0-2.12-2.13C19.51 3.55 12 3.55 12 3.55s-7.51 0-9.38.52A3.01 3.01 0 0 0 .5 6.2 31.3 31.3 0 0 0 0 12a31.3 31.3 0 0 0 .5 5.8 3.01 3.01 0 0 0 2.12 2.13c1.87.52 9.38.52 9.38.52s7.51 0 9.38-.52a3.01 3.01 0 0 0 2.12-2.13A31.3 31.3 0 0 0 24 12a31.3 31.3 0 0 0-.5-5.8ZM9.6 15.6V8.4l6.27 3.6-6.27 3.6Z" />
  </svg>
);

/** Authentic YouTube Music circular ring + play triangle */
export const YouTubeMusicMark: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="currentColor"
    aria-hidden="true"
    className={className}
  >
    <path d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2Zm0 16.5A6.5 6.5 0 1 1 18.5 12 6.51 6.51 0 0 1 12 18.5Zm0-11.75A5.25 5.25 0 1 0 17.25 12 5.26 5.26 0 0 0 12 6.75ZM9.8 14.9V9.1l5 2.9-5 2.9Z" />
  </svg>
);

/** Authentic Spotify three-arc mark */
export const SpotifyMark: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="currentColor"
    aria-hidden="true"
    className={className}
  >
    <path d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2Zm4.59 14.42a.75.75 0 0 1-1.03.25c-2.82-1.72-6.37-2.11-10.55-1.15a.75.75 0 1 1-.33-1.46c4.58-1.05 8.5-.6 11.66 1.33.35.22.46.68.25 1.03Zm1.22-2.72a.94.94 0 0 1-1.29.31c-3.23-1.98-8.15-2.56-11.97-1.4a.94.94 0 1 1-.55-1.8c4.37-1.33 9.79-.68 13.5 1.6.44.27.58.85.31 1.29Zm.11-2.83C14.05 8.57 7.66 8.36 3.96 9.48a1.12 1.12 0 1 1-.65-2.15c4.25-1.29 11.31-1.04 15.76 1.6a1.12 1.12 0 1 1-1.15 1.94Z" />
  </svg>
);

/** Authentic SoundCloud waveform cloud mark */
export const SoundCloudMark: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="currentColor"
    aria-hidden="true"
    className={className}
  >
    <path d="M11.6 7.5c.4-.15.85-.23 1.32-.23 2.02 0 3.68 1.56 3.84 3.55.3-.1.63-.16.97-.16 1.8 0 3.27 1.46 3.27 3.27 0 1.8-1.46 3.27-3.27 3.27h-6.13a.6.6 0 0 1-.6-.6V8.06c0-.25.15-.48.6-.56ZM9.2 8.7c.33 0 .6.27.6.6v7.3a.6.6 0 0 1-1.2 0V9.3c0-.33.27-.6.6-.6Zm-2.1 1.5c.33 0 .6.27.6.6v5.8a.6.6 0 0 1-1.2 0v-5.8c0-.33.27-.6.6-.6Zm-2.1 1.6c.33 0 .6.27.6.6v4.2a.6.6 0 0 1-1.2 0v-4.2c0-.33.27-.6.6-.6Zm-2.1 1.4c.33 0 .6.27.6.6v2.8a.6.6 0 0 1-1.2 0v-2.8c0-.33.27-.6.6-.6Z" />
  </svg>
);

/** Authentic Discord Clyde mark */
export const DiscordMark: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="currentColor"
    aria-hidden="true"
    className={className}
  >
    <path d="M20.317 4.37a19.79 19.79 0 0 0-4.885-1.515.074.074 0 0 0-.079.037c-.21.375-.444.865-.608 1.25a18.27 18.27 0 0 0-5.487 0 12.64 12.64 0 0 0-.617-1.25.077.077 0 0 0-.079-.037A19.736 19.736 0 0 0 3.677 4.37a.07.07 0 0 0-.032.027C.533 9.046-.32 13.58.099 18.057a.082.082 0 0 0 .031.057 19.9 19.9 0 0 0 5.993 3.03.078.078 0 0 0 .084-.028c.462-.63.874-1.295 1.226-1.994a.076.076 0 0 0-.041-.106 13.107 13.107 0 0 1-1.872-.892.077.077 0 0 1-.008-.128c.126-.094.252-.192.372-.291a.074.074 0 0 1 .077-.01c3.928 1.793 8.18 1.793 12.062 0a.074.074 0 0 1 .078.01c.12.098.246.198.373.292a.077.077 0 0 1-.006.127 12.299 12.299 0 0 1-1.873.892.077.077 0 0 0-.041.107c.36.698.772 1.362 1.225 1.993a.076.076 0 0 0 .084.028 19.839 19.839 0 0 0 6.002-3.03.077.077 0 0 0 .032-.054c.5-5.177-.838-9.674-3.549-13.66a.061.061 0 0 0-.031-.028ZM8.02 15.33c-1.183 0-2.157-1.085-2.157-2.419 0-1.333.956-2.419 2.157-2.419 1.21 0 2.176 1.096 2.157 2.42 0 1.333-.956 2.418-2.157 2.418Zm7.975 0c-1.183 0-2.157-1.085-2.157-2.419 0-1.333.955-2.419 2.157-2.419 1.21 0 2.176 1.096 2.157 2.42 0 1.333-.946 2.418-2.157 2.418Z" />
  </svg>
);

/** Clean desktop / headphones mark for This PC local audio */
export const LocalPcMark: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="currentColor"
    aria-hidden="true"
    className={className}
  >
    <path d="M12 3a9 9 0 0 0-9 9v5a3 3 0 0 0 3 3h1a2 2 0 0 0 2-2v-4a2 2 0 0 0-2-2H5.07A7.002 7.002 0 0 1 18.93 12H17a2 2 0 0 0-2 2v4a2 2 0 0 0 2 2h1a3 3 0 0 0 3-3v-5a9 9 0 0 0-9-9Z" />
  </svg>
);

/** Subtle hue-tinted brand badge classes meeting WCAG AA contrast in Light & Dark modes */
export function getSourceBadgeClass(source: SearchSource): string {
  switch (source) {
    case 'spotify':
      return 'bg-emerald-500/12 text-emerald-700 dark:bg-emerald-400/14 dark:text-emerald-300';
    case 'soundcloud':
      return 'bg-orange-500/12 text-orange-700 dark:bg-orange-400/14 dark:text-orange-300';
    case 'ytmusic':
    case 'youtube':
      return 'bg-rose-500/10 text-rose-700 dark:bg-rose-400/14 dark:text-rose-300';
    case 'local':
      return 'bg-sky-500/10 text-sky-700 dark:bg-sky-400/14 dark:text-sky-300';
    default:
      return 'bg-black/[0.05] text-[#4B4B52] dark:bg-white/[0.09] dark:text-[#C4C4CC]';
  }
}

export const SourceBrandMark: React.FC<{
  source: SearchFilterSource;
  size?: number;
  className?: string;
}> = ({ source, size = 13, className }) => {
  switch (source) {
    case 'all':
      return <AllSourcesMark size={size} className={className} />;
    case 'ytmusic':
      return <YouTubeMusicMark size={size} className={className} />;
    case 'youtube':
      return <YouTubeMark size={size} className={className} />;
    case 'spotify':
      return <SpotifyMark size={size} className={className} />;
    case 'soundcloud':
      return <SoundCloudMark size={size} className={className} />;
    case 'local':
      return <LocalPcMark size={size} className={className} />;
    default:
      return <YouTubeMusicMark size={size} className={className} />;
  }
};
