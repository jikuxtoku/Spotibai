import React, { useEffect, useRef, useState } from 'react';
import {
  Heart,
  ListEnd,
  ListPlus,
  Play,
  Plus,
  Trash2,
} from 'lucide-react';
import {
  sanitizeArtistName,
  sanitizeTrackTitle,
  type Track,
} from '@kaijin-re-zero/shared';
import { formatSourceLabel, formatTime } from '@/lib/format';
import { useConnectionStore } from '@/store/useConnectionStore';
import { useLibraryStore } from '@/store/useLibraryStore';
import { usePlayerStore } from '@/store/usePlayerStore';
import { useUiStore } from '@/store/useUiStore';
import { ArtworkImage } from './ArtworkImage';
import { SourceBrandMark } from './BrandIcons';

interface TrackRowProps {
  track: Track;
  index?: number;
  isCurrent?: boolean;
  onPlayNow?: () => void;
  onRemove?: () => void;
  removeLabel?: string;
  trailingSlot?: React.ReactNode;
  leadingSlot?: React.ReactNode;
  subtitleExtra?: string;
}

const AddToPlaylistMenu: React.FC<{
  track: Track;
  onClose: () => void;
}> = ({ track, onClose }) => {
  const playlists = useLibraryStore((s) => s.playlists);
  const addTrackToPlaylist = useLibraryStore((s) => s.addTrackToPlaylist);

  return (
    <div className="rz-panel absolute right-0 top-[calc(100%+4px)] z-40 w-52 rounded-2xl p-1.5 text-[12.5px]">
      <p className="px-2.5 py-1 text-[10.5px] font-semibold uppercase tracking-wider text-[#6E6E73] dark:text-[#98989F]">
        Add to Playlist
      </p>
      {playlists.length === 0 ? (
        <p className="px-2.5 py-2 text-[12px] text-[#6E6E73] dark:text-[#98989F]">
          No playlists yet — create one in Library.
        </p>
      ) : (
        <div className="rz-scroll max-h-48 overflow-y-auto">
          {playlists.map((pl) => (
            <button
              key={pl.id}
              type="button"
              onClick={() => {
                onClose();
                void addTrackToPlaylist(pl.id, track);
              }}
              className="flex w-full items-center justify-between gap-2 rounded-xl px-2.5 py-1.5 text-left text-[#111111] transition hover:bg-black/[0.05] dark:text-[#F5F5F7] dark:hover:bg-white/[0.08]"
            >
              <span className="truncate font-medium">{pl.name}</span>
              <span className="shrink-0 text-[11px] text-[#6E6E73] dark:text-[#98989F]">
                {pl.trackCount}
              </span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
};

const TrackRowInner: React.FC<TrackRowProps> = ({
  track,
  index,
  isCurrent = false,
  onPlayNow,
  onRemove,
  removeLabel = 'Remove',
  trailingSlot,
  leadingSlot,
  subtitleExtra,
}) => {
  const playTrack = usePlayerStore((s) => s.playTrack);
  const currentPlaying = usePlayerStore((s) => s.player.playing && !s.player.paused);
  const doubleClickAction = useConnectionStore((s) => s.preferences.doubleClickAction ?? 'play');

  const isFavorited = useLibraryStore((s) => Boolean(s.favoriteIds[track.identifier]));
  const toggleFavorite = useLibraryStore((s) => s.toggleFavorite);
  const openTrackContextMenu = useUiStore((s) => s.openTrackContextMenu);
  const pushRoute = useUiStore((s) => s.pushRoute);

  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!menuOpen) return;
    const handleOutside = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setMenuOpen(false);
      }
    };
    window.addEventListener('mousedown', handleOutside);
    return () => window.removeEventListener('mousedown', handleOutside);
  }, [menuOpen]);

  const handlePlayNow = () => {
    if (onPlayNow) {
      onPlayNow();
    } else {
      void playTrack(track, 'now');
    }
  };

  const handleDoubleClick = () => {
    if (doubleClickAction === 'queue') {
      void playTrack(track, 'end');
    } else {
      handlePlayNow();
    }
  };

  const displayTitle = sanitizeTrackTitle(track.title, track.author);
  const displayAuthor = sanitizeArtistName(track.author);

  return (
    <div
      onContextMenu={(e) => {
        e.preventDefault();
        openTrackContextMenu(track, e.clientX, e.clientY);
      }}
      className={`group flex items-center gap-3 rounded-2xl px-2.5 py-2 transition-colors ${
        isCurrent
          ? 'bg-black/[0.045] dark:bg-white/[0.07]'
          : 'hover:bg-black/[0.035] dark:hover:bg-white/[0.05]'
      }`}
    >
      {leadingSlot}

      {typeof index === 'number' && (
        <div className="flex w-6 shrink-0 items-center justify-center text-[12px] font-medium tabular-nums text-[#6E6E73] dark:text-[#98989F]">
          {isCurrent && currentPlaying ? (
            <span className="flex h-3 items-end gap-[2px]">
              <span className="h-full w-[2px] origin-bottom rounded-full bg-[#111111] dark:bg-[#F5F5F7] animate-eq-1" />
              <span className="h-full w-[2px] origin-bottom rounded-full bg-[#111111] dark:bg-[#F5F5F7] animate-eq-2" />
              <span className="h-full w-[2px] origin-bottom rounded-full bg-[#111111] dark:bg-[#F5F5F7] animate-eq-3" />
            </span>
          ) : (
            <>
              <span className="group-hover:hidden">{index + 1}</span>
              <button
                type="button"
                onClick={handlePlayNow}
                aria-label={`Play ${displayTitle}`}
                className="hidden text-[#111111] dark:text-[#F5F5F7] group-hover:flex"
              >
                <Play size={14} fill="currentColor" />
              </button>
            </>
          )}
        </div>
      )}

      {/* Artwork with hover play trigger */}
      <button
        type="button"
        onClick={handlePlayNow}
        className="relative h-11 w-11 shrink-0 overflow-hidden rounded-xl focus:outline-none"
      >
        <ArtworkImage
          src={track.artworkUrl}
          alt={displayTitle}
          className="h-full w-full"
          iconSize={18}
          sizeHint="thumb"
        />
        <span className="absolute inset-0 flex items-center justify-center bg-black/40 text-white opacity-0 transition-opacity group-hover:opacity-100">
          <Play size={16} fill="currentColor" className="translate-x-[1px]" />
        </span>
      </button>

      {/* Title & Artist */}
      <div className="min-w-0 flex-1" onDoubleClick={handleDoubleClick}>
        <div className="flex items-center gap-2">
          <p
            className={`truncate text-[13.5px] font-semibold leading-tight ${
              isCurrent
                ? 'text-[#111111] dark:text-white'
                : 'text-[#111111] dark:text-[#F5F5F7]'
            }`}
          >
            {displayTitle}
          </p>
        </div>
        <div className="mt-0.5 flex items-center gap-1.5 text-[12px] text-[#6E6E73] dark:text-[#98989F]">
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              pushRoute({ view: 'artist', artistName: displayAuthor });
            }}
            className="truncate text-left transition hover:text-[#111111] hover:underline dark:hover:text-[#F5F5F7]"
          >
            {displayAuthor}
          </button>
          <span className="opacity-40">•</span>
          <span className="inline-flex shrink-0 items-center gap-1 rounded-md bg-black/[0.045] px-1.5 py-[1px] text-[10.5px] font-medium dark:bg-white/[0.08]">
            <SourceBrandMark source={track.source} size={10} className="opacity-80" />
            {formatSourceLabel(track.source)}
          </span>
          {subtitleExtra && (
            <>
              <span className="opacity-40">•</span>
              <span className="shrink-0 text-[11px]">{subtitleExtra}</span>
            </>
          )}
        </div>
      </div>

      {/* Hover action buttons */}
      <div className="flex shrink-0 items-center gap-1">
        <button
          type="button"
          onClick={() => void playTrack(track, 'next')}
          title="Play Next"
          aria-label="Play next"
          className="flex h-8 w-8 items-center justify-center rounded-full text-[#6E6E73] opacity-0 transition hover:bg-black/[0.06] hover:text-[#111111] group-hover:opacity-100 focus:opacity-100 dark:text-[#98989F] dark:hover:bg-white/[0.1] dark:hover:text-white"
        >
          <ListPlus size={15} />
        </button>

        <button
          type="button"
          onClick={() => void playTrack(track, 'end')}
          title="Add to Queue"
          aria-label="Add to queue"
          className="flex h-8 w-8 items-center justify-center rounded-full text-[#6E6E73] opacity-0 transition hover:bg-black/[0.06] hover:text-[#111111] group-hover:opacity-100 focus:opacity-100 dark:text-[#98989F] dark:hover:bg-white/[0.1] dark:hover:text-white"
        >
          <ListEnd size={15} />
        </button>

        {/* Add to Playlist menu */}
        <div ref={menuRef} className="relative">
          <button
            type="button"
            onClick={() => setMenuOpen((o) => !o)}
            title="Add to Playlist"
            aria-label="Add to playlist"
            className={`flex h-8 w-8 items-center justify-center rounded-full text-[#6E6E73] transition hover:bg-black/[0.06] hover:text-[#111111] dark:text-[#98989F] dark:hover:bg-white/[0.1] dark:hover:text-white ${
              menuOpen ? 'opacity-100 bg-black/[0.06] dark:bg-white/[0.1]' : 'opacity-0 group-hover:opacity-100 focus:opacity-100'
            }`}
          >
            <Plus size={15} />
          </button>

          {menuOpen && (
            <AddToPlaylistMenu track={track} onClose={() => setMenuOpen(false)} />
          )}
        </div>

        {/* Favorite Heart */}
        <button
          type="button"
          onClick={() => void toggleFavorite(track)}
          title={isFavorited ? 'Remove from Favorites' : 'Save to Favorites'}
          aria-label={isFavorited ? 'Remove from favorites' : 'Save to favorites'}
          className={`flex h-8 w-8 items-center justify-center rounded-full transition ${
            isFavorited
              ? 'text-rose-500 hover:bg-rose-500/10'
              : 'text-[#6E6E73] opacity-0 hover:bg-black/[0.06] hover:text-[#111111] group-hover:opacity-100 focus:opacity-100 dark:text-[#98989F] dark:hover:bg-white/[0.1] dark:hover:text-white'
          }`}
        >
          <Heart size={15} fill={isFavorited ? 'currentColor' : 'none'} />
        </button>

        {onRemove && (
          <button
            type="button"
            onClick={onRemove}
            title={removeLabel}
            aria-label={removeLabel}
            className="flex h-8 w-8 items-center justify-center rounded-full text-[#6E6E73] opacity-0 transition hover:bg-rose-500/10 hover:text-rose-600 group-hover:opacity-100 focus:opacity-100 dark:text-[#98989F] dark:hover:text-rose-400"
          >
            <Trash2 size={14} />
          </button>
        )}

        {trailingSlot}

        {/* Duration */}
        <span className="w-11 text-right text-[12px] font-medium tabular-nums text-[#6E6E73] dark:text-[#98989F]">
          {track.isStream ? 'LIVE' : formatTime(track.durationMs)}
        </span>
      </div>
    </div>
  );
};

export const TrackRow = React.memo(TrackRowInner);
