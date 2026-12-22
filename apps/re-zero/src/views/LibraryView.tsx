import React, { useEffect, useMemo, useState } from 'react';
import {
  DndContext,
  KeyboardSensor,
  PointerSensor,
  closestCenter,
  useSensor,
  useSensors,
  type DragEndEvent,
} from '@dnd-kit/core';
import {
  SortableContext,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import {
  Check,
  Download,
  GripVertical,
  Heart,
  ListEnd,
  ListMusic,
  Loader2,
  Pencil,
  Play,
  Plus,
  Search,
  Shuffle,
  Trash2,
  X,
} from 'lucide-react';
import { stripEmojis, type PlaylistTrack } from '@kaijin-re-zero/shared';
import cachedCoverImg from '@/assets/cached-cover.png';
import likedCoverImg from '@/assets/liked-cover.png';
import { ArtworkImage } from '@/components/ArtworkImage';
import { SolidDatabaseIcon } from '@/components/SolidIcons';
import { TrackRow } from '@/components/TrackRow';
import { VirtualTrackList } from '@/components/VirtualTrackList';
import { formatDurationSummary, formatFileSize } from '@/lib/format';
import { useConnectionStore } from '@/store/useConnectionStore';
import { useLibraryStore } from '@/store/useLibraryStore';
import { usePlayerStore } from '@/store/usePlayerStore';
import { useUiStore } from '@/store/useUiStore';

interface SortablePlaylistTrackRowProps {
  track: PlaylistTrack;
  index: number;
  isCurrent: boolean;
  onPlay: () => void;
  onRemove: () => void;
}

const SortablePlaylistTrackRow: React.FC<SortablePlaylistTrackRowProps> = ({
  track,
  index,
  isCurrent,
  onPlay,
  onRemove,
}) => {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: track.entryId,
  });

  const style: React.CSSProperties = {
    transform: CSS.Transform.toString(transform),
    transition,
    zIndex: isDragging ? 20 : undefined,
  };

  return (
    <div
      ref={setNodeRef}
      style={style}
      className={isDragging ? 'rounded-2xl bg-white shadow-lg dark:bg-[#232327]' : ''}
    >
      <TrackRow
        track={track}
        index={index}
        isCurrent={isCurrent}
        onPlayNow={onPlay}
        onRemove={onRemove}
        removeLabel="Remove from playlist"
        leadingSlot={
          <button
            type="button"
            {...attributes}
            {...listeners}
            aria-label="Drag to reorder track"
            className="flex h-7 w-5 shrink-0 cursor-grab items-center justify-center text-[#6E6E73]/50 hover:text-[#111111] active:cursor-grabbing dark:text-[#98989F]/50 dark:hover:text-white"
          >
            <GripVertical size={14} />
          </button>
        }
      />
    </div>
  );
};

interface LibraryViewProps {
  initialTab?: 'liked' | 'cached' | 'playlist';
  initialPlaylistId?: string | null;
}

export const LibraryView: React.FC<LibraryViewProps> = ({
  initialTab = 'liked',
  initialPlaylistId = null,
}) => {
  const favorites = useLibraryStore((s) => s.favorites);
  const cachedTracks = useLibraryStore((s) => s.cachedTracks);
  const loadingCachedTracks = useLibraryStore((s) => s.loadingCachedTracks);
  const fetchCachedTracks = useLibraryStore((s) => s.fetchCachedTracks);
  const playlists = useLibraryStore((s) => s.playlists);
  const selectedPlaylist = useLibraryStore((s) => s.selectedPlaylist);
  const loadingSelectedPlaylist = useLibraryStore((s) => s.loadingSelectedPlaylist);
  const fetchPlaylistDetail = useLibraryStore((s) => s.fetchPlaylistDetail);
  const createPlaylist = useLibraryStore((s) => s.createPlaylist);
  const updatePlaylist = useLibraryStore((s) => s.updatePlaylist);
  const deletePlaylist = useLibraryStore((s) => s.deletePlaylist);
  const removeTrackFromPlaylist = useLibraryStore((s) => s.removeTrackFromPlaylist);
  const reorderPlaylistTracks = useLibraryStore((s) => s.reorderPlaylistTracks);
  const importPlaylist = useLibraryStore((s) => s.importPlaylist);

  const showCachedInLibrary = useConnectionStore((s) => s.preferences.showCachedInLibrary ?? false);
  const currentTrackId = usePlayerStore((s) => s.player.currentTrack?.identifier ?? null);
  const playTrack = usePlayerStore((s) => s.playTrack);
  const playTracks = usePlayerStore((s) => s.playTracks);
  const playPlaylist = usePlayerStore((s) => s.playPlaylist);

  const pushRoute = useUiStore((s) => s.pushRoute);

  const [activeTab, setActiveTab] = useState<'liked' | 'cached' | 'playlist'>(
    initialPlaylistId ? 'playlist' : initialTab,
  );
  const [selectedId, setSelectedId] = useState<string | null>(initialPlaylistId);
  const [filterText, setFilterText] = useState('');

  // Create / Import Modals
  const [createOpen, setCreateOpen] = useState(false);
  const [newPlName, setNewPlName] = useState('');
  const [newPlDesc, setNewPlDesc] = useState('');
  const [submittingCreate, setSubmittingCreate] = useState(false);

  const [importOpen, setImportOpen] = useState(false);
  const [importUrl, setImportUrl] = useState('');
  const [importName, setImportName] = useState('');
  const [submittingImport, setSubmittingImport] = useState(false);

  // Inline rename state
  const [editingMeta, setEditingMeta] = useState(false);
  const [editName, setEditName] = useState('');
  const [editDesc, setEditDesc] = useState('');
  const [confirmDelete, setConfirmDelete] = useState(false);

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 5 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );

  // Sync with route prop changes (e.g. clicking a playlist from Home)
  useEffect(() => {
    if (initialPlaylistId) {
      setActiveTab('playlist');
      setSelectedId(initialPlaylistId);
    } else if (initialTab === 'cached') {
      setActiveTab('cached');
      setSelectedId(null);
    } else if (initialTab === 'liked') {
      setActiveTab('liked');
      setSelectedId(null);
    }
  }, [initialTab, initialPlaylistId]);

  useEffect(() => {
    if (showCachedInLibrary || activeTab === 'cached') {
      void fetchCachedTracks();
    }
  }, [showCachedInLibrary, activeTab, fetchCachedTracks]);

  // Fetch playlist details when selectedId changes
  useEffect(() => {
    setEditingMeta(false);
    setConfirmDelete(false);
    if (activeTab === 'playlist' && selectedId) {
      void fetchPlaylistDetail(selectedId);
    }
  }, [activeTab, selectedId, fetchPlaylistDetail]);

  const filteredFavorites = useMemo(() => {
    const q = filterText.trim().toLowerCase();
    if (!q) return favorites;
    return favorites.filter(
      (t) =>
        t.title.toLowerCase().includes(q) || t.author.toLowerCase().includes(q),
    );
  }, [favorites, filterText]);

  const totalLikedDuration = useMemo(
    () => favorites.reduce((sum, t) => sum + (t.durationMs || 0), 0),
    [favorites],
  );

  const handleSelectLiked = () => {
    setActiveTab('liked');
    setSelectedId(null);
    setFilterText('');
    pushRoute({ view: 'library', tab: 'liked', playlistId: null });
  };

  const handleSelectCached = () => {
    setActiveTab('cached');
    setSelectedId(null);
    setFilterText('');
    pushRoute({ view: 'library', tab: 'cached', playlistId: null });
  };

  const handleSelectPlaylist = (id: string) => {
    setActiveTab('playlist');
    setSelectedId(id);
    setFilterText('');
    pushRoute({ view: 'library', tab: 'playlist', playlistId: id });
  };

  const handleCreatePlaylist = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newPlName.trim()) return;
    setSubmittingCreate(true);
    try {
      const created = await createPlaylist(newPlName, newPlDesc || null);
      if (created) {
        setCreateOpen(false);
        setNewPlName('');
        setNewPlDesc('');
        handleSelectPlaylist(created.id);
      }
    } finally {
      setSubmittingCreate(false);
    }
  };

  const handleImportPlaylist = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!importUrl.trim()) return;
    setSubmittingImport(true);
    try {
      const imported = await importPlaylist(importUrl, importName || undefined);
      if (imported) {
        setImportOpen(false);
        setImportUrl('');
        setImportName('');
        handleSelectPlaylist(imported.id);
      }
    } finally {
      setSubmittingImport(false);
    }
  };

  const handleSaveEdit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedPlaylist || !editName.trim()) return;
    const updated = await updatePlaylist(selectedPlaylist.id, {
      name: editName.trim(),
      description: editDesc.trim() || null,
    });
    if (updated) {
      setEditingMeta(false);
    }
  };

  const handleDeleteCurrent = async () => {
    if (!selectedPlaylist) return;
    const ok = await deletePlaylist(selectedPlaylist.id);
    if (ok) {
      setConfirmDelete(false);
      handleSelectLiked();
    }
  };

  const handlePlaylistDragEnd = (event: DragEndEvent) => {
    if (!selectedPlaylist) return;
    const { active, over } = event;
    if (!over || active.id === over.id) return;
    const oldIndex = selectedPlaylist.tracks.findIndex((t) => t.entryId === String(active.id));
    const newIndex = selectedPlaylist.tracks.findIndex((t) => t.entryId === String(over.id));
    if (oldIndex !== -1 && newIndex !== -1) {
      void reorderPlaylistTracks(selectedPlaylist.id, oldIndex, newIndex);
    }
  };

  const handlePlayLiked = (shuffle: boolean) => {
    if (favorites.length === 0) return;
    const list = shuffle
      ? [...favorites].sort(() => Math.random() - 0.5)
      : favorites;
    void playTracks(list, 'now');
  };

  return (
    <div className="flex h-full min-h-0 overflow-hidden">
      {/* Left Library Sidebar */}
      <aside className="flex w-[256px] shrink-0 flex-col border-r border-black/[0.06] bg-[#FAFAFB]/70 dark:border-white/[0.08] dark:bg-white/[0.015]">
        <div className="p-4 pb-2">
          <h2 className="px-2 text-[17px] font-bold tracking-tight text-[#111111] dark:text-[#F5F5F7]">
            Library
          </h2>

          {/* Liked Songs item */}
          <button
            type="button"
            onClick={handleSelectLiked}
            className={`mt-3 flex w-full items-center gap-3 rounded-2xl px-3 py-2.5 text-left transition ${
              activeTab === 'liked'
                ? 'bg-[#111111] text-white shadow-xs dark:bg-[#F5F5F7] dark:text-[#111111]'
                : 'text-[#111111] hover:bg-black/[0.045] dark:text-[#F5F5F7] dark:hover:bg-white/[0.06]'
            }`}
          >
            <span
              className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-xl ${
                activeTab === 'liked'
                  ? 'bg-white/15 text-white dark:bg-black/10 dark:text-[#111111]'
                  : 'bg-rose-500/12 text-rose-500'
              }`}
            >
              <Heart size={16} fill="currentColor" />
            </span>
            <div className="min-w-0 flex-1">
              <p className="truncate text-[13.5px] font-semibold leading-tight">Liked Songs</p>
              <p
                className={`mt-0.5 text-[11.5px] ${
                  activeTab === 'liked'
                    ? 'opacity-70'
                    : 'text-[#6E6E73] dark:text-[#98989F]'
                }`}
              >
                {favorites.length} {favorites.length === 1 ? 'track' : 'tracks'}
              </p>
            </div>
          </button>

          {showCachedInLibrary && (
            <button
              type="button"
              onClick={handleSelectCached}
              className={`mt-1 flex w-full items-center gap-3 rounded-xl px-3 py-2.5 text-left transition ${
                activeTab === 'cached'
                  ? 'bg-[#111111] text-white shadow-xs dark:bg-[#F5F5F7] dark:text-[#111111]'
                  : 'text-[#111111] hover:bg-black/[0.045] dark:text-[#F5F5F7] dark:hover:bg-white/[0.06]'
              }`}
            >
              <span
                className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-xl ${
                  activeTab === 'cached'
                    ? 'bg-white/15 text-white dark:bg-black/10 dark:text-[#111111]'
                    : 'bg-sky-500/12 text-sky-600 dark:text-sky-400'
                }`}
              >
                <SolidDatabaseIcon size={15} />
              </span>
              <div className="min-w-0 flex-1">
                <p className="truncate text-[13.5px] font-semibold leading-tight">Cached Songs</p>
                <p
                  className={`mt-0.5 text-[11.5px] ${
                    activeTab === 'cached'
                      ? 'opacity-70'
                      : 'text-[#6E6E73] dark:text-[#98989F]'
                  }`}
                >
                  {cachedTracks.length} {cachedTracks.length === 1 ? 'track' : 'tracks'}
                </p>
              </div>
            </button>
          )}
        </div>

        {/* Playlists section header */}
        <div className="mt-2 flex items-center justify-between px-5 py-2">
          <span className="text-[11px] font-semibold uppercase tracking-wider text-[#6E6E73] dark:text-[#98989F]">
            Playlists ({playlists.length})
          </span>
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => setImportOpen(true)}
              title="Import from Spotify / YouTube URL"
              className="flex h-7 w-7 items-center justify-center rounded-full text-[#6E6E73] transition hover:bg-black/[0.06] hover:text-[#111111] dark:text-[#98989F] dark:hover:bg-white/[0.1] dark:hover:text-white"
            >
              <Download size={14} />
            </button>
            <button
              type="button"
              onClick={() => setCreateOpen(true)}
              title="New Playlist"
              className="flex h-7 w-7 items-center justify-center rounded-full text-[#6E6E73] transition hover:bg-black/[0.06] hover:text-[#111111] dark:text-[#98989F] dark:hover:bg-white/[0.1] dark:hover:text-white"
            >
              <Plus size={15} />
            </button>
          </div>
        </div>

        {/* Playlists list */}
        <div className="rz-scroll flex-1 overflow-y-auto px-3 pb-4">
          {playlists.length === 0 ? (
            <div className="px-3 py-6 text-center">
              <p className="text-[12.5px] text-[#6E6E73] dark:text-[#98989F]">
                No custom playlists yet.
              </p>
              <button
                type="button"
                onClick={() => setCreateOpen(true)}
                className="mt-2.5 rounded-full bg-black/[0.05] px-3 py-1 text-[12px] font-semibold text-[#111111] hover:bg-black/[0.09] dark:bg-white/[0.08] dark:text-[#F5F5F7] dark:hover:bg-white/[0.14]"
              >
                Create Playlist
              </button>
            </div>
          ) : (
            <div className="flex flex-col gap-1">
              {playlists.map((pl) => {
                const isSelected = activeTab === 'playlist' && selectedId === pl.id;
                return (
                  <button
                    key={pl.id}
                    type="button"
                    onClick={() => handleSelectPlaylist(pl.id)}
                    className={`flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left transition ${
                      isSelected
                        ? 'bg-[#111111] text-white shadow-xs dark:bg-[#F5F5F7] dark:text-[#111111]'
                        : 'text-[#111111] hover:bg-black/[0.045] dark:text-[#F5F5F7] dark:hover:bg-white/[0.06]'
                    }`}
                  >
                    <ArtworkImage
                      src={pl.coverUrl}
                      alt={pl.name}
                      className="h-9 w-9 shrink-0 rounded-lg"
                      iconSize={15}
                    />
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-[13px] font-semibold leading-tight">
                        {stripEmojis(pl.name) || pl.name}
                      </p>
                      <p
                        className={`mt-0.5 truncate text-[11px] ${
                          isSelected
                            ? 'opacity-70'
                            : 'text-[#6E6E73] dark:text-[#98989F]'
                        }`}
                      >
                        {pl.trackCount} {pl.trackCount === 1 ? 'track' : 'tracks'}
                      </p>
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        </div>
      </aside>

      {/* Right Detail Pane */}
      <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
        {activeTab === 'liked' ? (
          <>
            {/* Liked Songs Header */}
            <div className="shrink-0 border-b border-black/[0.06] px-7 py-6 dark:border-white/[0.08]">
              <div className="flex flex-wrap items-end justify-between gap-4">
                <div className="flex items-center gap-4">
                  <div className="h-20 w-20 shrink-0 overflow-hidden rounded-2xl shadow-md ring-1 ring-black/[0.08] dark:ring-white/[0.12]">
                    <img
                      src={likedCoverImg}
                      alt="Liked Songs"
                      className="h-full w-full object-cover"
                    />
                  </div>
                  <div>
                    <p className="text-[11px] font-semibold uppercase tracking-wider text-[#6E6E73] dark:text-[#98989F]">
                      Collection • Synced with ;fav
                    </p>
                    <h1 className="mt-0.5 text-[26px] font-bold tracking-tight text-[#111111] dark:text-[#F5F5F7]">
                      Liked Songs
                    </h1>
                    <p className="mt-0.5 text-[12.5px] text-[#6E6E73] dark:text-[#98989F]">
                      {favorites.length} {favorites.length === 1 ? 'track' : 'tracks'}
                      {totalLikedDuration > 0 ? ` • ${formatDurationSummary(totalLikedDuration)}` : ''}
                    </p>
                  </div>
                </div>

                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={favorites.length === 0}
                    onClick={() => handlePlayLiked(false)}
                    className="flex items-center gap-1.5 rounded-full bg-[#111111] px-4 py-2 text-[13px] font-semibold text-white transition hover:opacity-90 disabled:opacity-40 dark:bg-[#F5F5F7] dark:text-[#111111]"
                  >
                    <Play size={14} fill="currentColor" />
                    Play All
                  </button>
                  <button
                    type="button"
                    disabled={favorites.length === 0}
                    onClick={() => handlePlayLiked(true)}
                    className="flex items-center gap-1.5 rounded-full bg-black/[0.055] px-4 py-2 text-[13px] font-semibold text-[#111111] transition hover:bg-black/[0.1] disabled:opacity-40 dark:bg-white/[0.08] dark:text-[#F5F5F7] dark:hover:bg-white/[0.14]"
                  >
                    <Shuffle size={14} />
                    Shuffle
                  </button>
                </div>
              </div>

              {favorites.length > 0 && (
                <div className="relative mt-4 max-w-[300px]">
                  <Search
                    size={14}
                    className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-[#6E6E73] dark:text-[#98989F]"
                  />
                  <input
                    type="text"
                    value={filterText}
                    onChange={(e) => setFilterText(e.target.value)}
                    placeholder="Filter liked songs…"
                    className="h-9 w-full rounded-full border border-black/[0.07] bg-[#F5F5F7] pl-8 pr-3 text-[12.5px] outline-none focus:border-black/25 focus:bg-white dark:border-white/[0.09] dark:bg-white/[0.06] dark:focus:border-white/25 dark:focus:bg-[#202024]"
                  />
                </div>
              )}
            </div>

            <div className="rz-scroll flex-1 overflow-y-auto px-5 py-3">
              {filteredFavorites.length === 0 ? (
                <div className="flex h-full flex-col items-center justify-center gap-2 py-16 text-center">
                  <Heart size={30} className="text-[#6E6E73]/35 dark:text-[#98989F]/35" />
                  <p className="text-[14px] font-semibold text-[#111111] dark:text-[#F5F5F7]">
                    {favorites.length === 0 ? 'No liked songs yet' : 'No matching tracks'}
                  </p>
                  <p className="max-w-[300px] text-[12.5px] text-[#6E6E73] dark:text-[#98989F]">
                    Tap the heart on any track in Spotibai to save it to your Liked Songs library.
                  </p>
                </div>
              ) : (
                <VirtualTrackList
                  items={filteredFavorites}
                  itemHeight={62}
                  overscan={8}
                  className="flex flex-col gap-0.5 pb-6"
                  getKey={(track) => track.identifier}
                  renderItem={(track, idx) => (
                    <TrackRow
                      track={track}
                      index={idx}
                      isCurrent={currentTrackId === track.identifier}
                      onPlayNow={() => void playTrack(track, 'now')}
                    />
                  )}
                />
              )}
            </div>
          </>
        ) : activeTab === 'cached' ? (
          <>
            <div className="shrink-0 border-b border-black/[0.06] px-7 py-6 dark:border-white/[0.08]">
              <div className="flex flex-wrap items-end justify-between gap-4">
                <div className="flex items-center gap-4">
                  <div className="h-20 w-20 shrink-0 overflow-hidden rounded-2xl shadow-md ring-1 ring-black/[0.08] dark:ring-white/[0.12]">
                    <img
                      src={cachedCoverImg}
                      alt="Cached Songs"
                      className="h-full w-full object-cover"
                    />
                  </div>
                  <div>
                    <p className="text-[11px] font-semibold uppercase tracking-wider text-[#6E6E73] dark:text-[#98989F]">
                      Local Disk Cache • Instant Replay
                    </p>
                    <h1 className="mt-0.5 text-[26px] font-bold tracking-tight text-[#111111] dark:text-[#F5F5F7]">
                      Cached Songs
                    </h1>
                    <p className="mt-0.5 text-[12.5px] text-[#6E6E73] dark:text-[#98989F]">
                      {cachedTracks.length} {cachedTracks.length === 1 ? 'track' : 'tracks'}
                    </p>
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={cachedTracks.length === 0}
                    onClick={() => void playTracks(cachedTracks, 'now')}
                    className="flex items-center gap-1.5 rounded-full bg-[#111111] px-4 py-2 text-[13px] font-semibold text-white transition hover:opacity-90 disabled:opacity-40 dark:bg-[#F5F5F7] dark:text-[#111111]"
                  >
                    <Play size={14} fill="currentColor" />
                    Play All
                  </button>
                </div>
              </div>
            </div>

            <div className="rz-scroll flex-1 overflow-y-auto px-5 py-3">
              {loadingCachedTracks ? (
                <div className="flex h-full items-center justify-center gap-2 text-[13px] text-[#6E6E73] dark:text-[#98989F]">
                  <Loader2 size={18} className="animate-spin" />
                  Loading cached songs…
                </div>
              ) : cachedTracks.length === 0 ? (
                <div className="flex h-full flex-col items-center justify-center gap-2 py-16 text-center">
                  <SolidDatabaseIcon size={28} className="text-[#6E6E73]/35 dark:text-[#98989F]/35" />
                  <p className="text-[14px] font-semibold text-[#111111] dark:text-[#F5F5F7]">
                    No cached songs yet
                  </p>
                  <p className="max-w-[300px] text-[12.5px] text-[#6E6E73] dark:text-[#98989F]">
                    Songs you play on This PC are automatically cached for instant replay.
                  </p>
                </div>
              ) : (
                <VirtualTrackList
                  items={cachedTracks}
                  itemHeight={62}
                  overscan={8}
                  className="flex flex-col gap-0.5 pb-6"
                  getKey={(track) => track.cacheKey}
                  renderItem={(track, idx) => (
                    <TrackRow
                      track={track}
                      index={idx}
                      isCurrent={currentTrackId === track.identifier}
                      subtitleExtra={formatFileSize(track.sizeBytes)}
                      onPlayNow={() => void playTrack(track, 'now')}
                    />
                  )}
                />
              )}
            </div>
          </>
        ) : loadingSelectedPlaylist ? (
          <div className="flex flex-1 items-center justify-center gap-2 text-[13px] text-[#6E6E73] dark:text-[#98989F]">
            <Loader2 size={18} className="animate-spin" />
            Loading playlist…
          </div>
        ) : !selectedPlaylist ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-2 text-center p-8">
            <ListMusic size={32} className="text-[#6E6E73]/35 dark:text-[#98989F]/35" />
            <p className="text-[14.5px] font-semibold text-[#111111] dark:text-[#F5F5F7]">
              Select a playlist or create a new one
            </p>
          </div>
        ) : (
          <>
            {/* Playlist Header */}
            <div className="shrink-0 border-b border-black/[0.06] px-7 py-6 dark:border-white/[0.08]">
              <div className="flex flex-wrap items-end justify-between gap-4">
                <div className="flex min-w-0 flex-1 items-center gap-4">
                  <ArtworkImage
                    src={selectedPlaylist.coverUrl ?? selectedPlaylist.tracks[0]?.artworkUrl}
                    alt={selectedPlaylist.name}
                    className="h-20 w-20 shrink-0 rounded-2xl shadow-md"
                    iconSize={30}
                  />

                  {editingMeta ? (
                    <form
                      onSubmit={(e) => void handleSaveEdit(e)}
                      className="flex min-w-0 flex-1 flex-col gap-1.5"
                    >
                      <input
                        type="text"
                        value={editName}
                        onChange={(e) => setEditName(e.target.value)}
                        maxLength={100}
                        autoFocus
                        className="rounded-xl border border-black/15 bg-white px-3 py-1.5 text-[16px] font-bold outline-none dark:border-white/20 dark:bg-[#232327]"
                      />
                      <div className="flex items-center gap-2">
                        <input
                          type="text"
                          value={editDesc}
                          onChange={(e) => setEditDesc(e.target.value)}
                          placeholder="Optional description…"
                          maxLength={500}
                          className="min-w-0 flex-1 rounded-xl border border-black/10 bg-white px-3 py-1 text-[12.5px] outline-none dark:border-white/15 dark:bg-[#232327]"
                        />
                        <button
                          type="submit"
                          className="flex h-8 w-8 items-center justify-center rounded-full bg-[#111111] text-white dark:bg-[#F5F5F7] dark:text-[#111111]"
                          title="Save"
                        >
                          <Check size={14} />
                        </button>
                        <button
                          type="button"
                          onClick={() => setEditingMeta(false)}
                          className="flex h-8 w-8 items-center justify-center rounded-full bg-black/[0.06] text-[#6E6E73] dark:bg-white/[0.1] dark:text-[#98989F]"
                          title="Cancel"
                        >
                          <X size={14} />
                        </button>
                      </div>
                    </form>
                  ) : (
                    <div className="min-w-0 flex-1">
                      <p className="text-[11px] font-semibold uppercase tracking-wider text-[#6E6E73] dark:text-[#98989F]">
                        Playlist • Synced with ;pl
                      </p>
                      <h1 className="mt-0.5 truncate text-[25px] font-bold tracking-tight text-[#111111] dark:text-[#F5F5F7]">
                        {selectedPlaylist.name}
                      </h1>
                      {selectedPlaylist.description && (
                        <p className="mt-0.5 truncate text-[12.5px] text-[#6E6E73] dark:text-[#98989F]">
                          {selectedPlaylist.description}
                        </p>
                      )}
                      <p className="mt-1 text-[12px] text-[#6E6E73] dark:text-[#98989F]">
                        {selectedPlaylist.trackCount}{' '}
                        {selectedPlaylist.trackCount === 1 ? 'track' : 'tracks'}
                        {selectedPlaylist.totalDurationMs > 0
                          ? ` • ${formatDurationSummary(selectedPlaylist.totalDurationMs)}`
                          : ''}
                      </p>
                    </div>
                  )}
                </div>

                {/* Playlist actions */}
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    disabled={selectedPlaylist.tracks.length === 0}
                    onClick={() =>
                      void playPlaylist(selectedPlaylist.id, { mode: 'replace', shuffle: false })
                    }
                    className="flex items-center gap-1.5 rounded-full bg-[#111111] px-4 py-2 text-[12.5px] font-semibold text-white transition hover:opacity-90 disabled:opacity-40 dark:bg-[#F5F5F7] dark:text-[#111111]"
                  >
                    <Play size={14} fill="currentColor" />
                    Play All
                  </button>
                  <button
                    type="button"
                    disabled={selectedPlaylist.tracks.length === 0}
                    onClick={() =>
                      void playPlaylist(selectedPlaylist.id, { mode: 'replace', shuffle: true })
                    }
                    className="flex items-center gap-1.5 rounded-full bg-black/[0.055] px-3.5 py-2 text-[12.5px] font-semibold text-[#111111] transition hover:bg-black/[0.1] disabled:opacity-40 dark:bg-white/[0.08] dark:text-[#F5F5F7] dark:hover:bg-white/[0.14]"
                  >
                    <Shuffle size={14} />
                    Shuffle
                  </button>
                  <button
                    type="button"
                    disabled={selectedPlaylist.tracks.length === 0}
                    onClick={() =>
                      void playPlaylist(selectedPlaylist.id, { mode: 'append', shuffle: false })
                    }
                    title="Append all tracks to queue"
                    className="flex h-9 w-9 items-center justify-center rounded-full bg-black/[0.055] text-[#111111] transition hover:bg-black/[0.1] disabled:opacity-40 dark:bg-white/[0.08] dark:text-[#F5F5F7] dark:hover:bg-white/[0.14]"
                  >
                    <ListEnd size={15} />
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setEditName(selectedPlaylist.name);
                      setEditDesc(selectedPlaylist.description ?? '');
                      setEditingMeta(true);
                    }}
                    title="Rename / edit playlist"
                    className="flex h-9 w-9 items-center justify-center rounded-full bg-black/[0.055] text-[#6E6E73] transition hover:bg-black/[0.1] hover:text-[#111111] dark:bg-white/[0.08] dark:text-[#98989F] dark:hover:text-white"
                  >
                    <Pencil size={14} />
                  </button>

                  {confirmDelete ? (
                    <div className="flex items-center gap-1 rounded-full bg-rose-500/12 px-2.5 py-1">
                      <button
                        type="button"
                        onClick={() => void handleDeleteCurrent()}
                        className="text-[11.5px] font-semibold text-rose-600 hover:underline dark:text-rose-400"
                      >
                        Confirm Delete
                      </button>
                      <button
                        type="button"
                        onClick={() => setConfirmDelete(false)}
                        className="ml-1 text-[#6E6E73] hover:text-[#111111] dark:text-[#98989F] dark:hover:text-white"
                      >
                        <X size={13} />
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      onClick={() => setConfirmDelete(true)}
                      title="Delete playlist"
                      className="flex h-9 w-9 items-center justify-center rounded-full bg-black/[0.055] text-[#6E6E73] transition hover:bg-rose-500/12 hover:text-rose-600 dark:bg-white/[0.08] dark:text-[#98989F] dark:hover:text-rose-400"
                    >
                      <Trash2 size={14} />
                    </button>
                  )}
                </div>
              </div>
            </div>

            {/* Playlist Track List (Drag Reorderable) */}
            <div className="rz-scroll flex-1 overflow-y-auto px-5 py-3">
              {selectedPlaylist.tracks.length === 0 ? (
                <div className="flex h-full flex-col items-center justify-center gap-2 py-16 text-center">
                  <ListMusic size={30} className="text-[#6E6E73]/35 dark:text-[#98989F]/35" />
                  <p className="text-[14px] font-semibold text-[#111111] dark:text-[#F5F5F7]">
                    This playlist is empty
                  </p>
                  <p className="max-w-[320px] text-[12.5px] text-[#6E6E73] dark:text-[#98989F]">
                    Add tracks from Search using the + button on any song row.
                  </p>
                </div>
              ) : (
                <DndContext
                  sensors={sensors}
                  collisionDetection={closestCenter}
                  onDragEnd={handlePlaylistDragEnd}
                >
                  <SortableContext
                    items={selectedPlaylist.tracks.map((t) => t.entryId)}
                    strategy={verticalListSortingStrategy}
                  >
                    <VirtualTrackList
                      items={selectedPlaylist.tracks}
                      itemHeight={62}
                      overscan={8}
                      className="flex flex-col gap-0.5 pb-6"
                      getKey={(track) => track.entryId}
                      renderItem={(track, idx) => (
                        <SortablePlaylistTrackRow
                          track={track}
                          index={idx}
                          isCurrent={currentTrackId === track.identifier}
                          onPlay={() => void playTrack(track, 'now')}
                          onRemove={() =>
                            void removeTrackFromPlaylist(selectedPlaylist.id, track.entryId)
                          }
                        />
                      )}
                    />
                  </SortableContext>
                </DndContext>
              )}
            </div>
          </>
        )}
      </div>

      {/* Create Playlist Modal */}
      {createOpen && (
        <div
          onClick={() => setCreateOpen(false)}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/35 backdrop-blur-xs p-4"
        >
          <form
            onClick={(e) => e.stopPropagation()}
            onSubmit={(e) => void handleCreatePlaylist(e)}
            className="rz-panel w-full max-w-[400px] rounded-[22px] p-5"
          >
            <div className="flex items-center justify-between mb-4">
              <h3 className="text-[16px] font-bold text-[#111111] dark:text-[#F5F5F7]">
                New Playlist
              </h3>
              <button
                type="button"
                onClick={() => setCreateOpen(false)}
                className="rounded-full p-1 text-[#6E6E73] hover:bg-black/[0.06] dark:text-[#98989F] dark:hover:bg-white/[0.1]"
              >
                <X size={16} />
              </button>
            </div>

            <div className="flex flex-col gap-3">
              <div>
                <label className="block text-[12px] font-semibold text-[#6E6E73] dark:text-[#98989F] mb-1">
                  Name
                </label>
                <input
                  type="text"
                  required
                  maxLength={100}
                  autoFocus
                  value={newPlName}
                  onChange={(e) => setNewPlName(e.target.value)}
                  placeholder="Late Night Focus"
                  className="h-10 w-full rounded-xl border border-black/[0.1] bg-[#F5F5F7] px-3 text-[13.5px] outline-none focus:border-black/30 focus:bg-white dark:border-white/[0.12] dark:bg-white/[0.06] dark:focus:border-white/30 dark:focus:bg-[#232327]"
                />
              </div>
              <div>
                <label className="block text-[12px] font-semibold text-[#6E6E73] dark:text-[#98989F] mb-1">
                  Description (optional)
                </label>
                <textarea
                  rows={2}
                  maxLength={500}
                  value={newPlDesc}
                  onChange={(e) => setNewPlDesc(e.target.value)}
                  placeholder="Ambient & lo-fi tracks"
                  className="w-full resize-none rounded-xl border border-black/[0.1] bg-[#F5F5F7] px-3 py-2 text-[13px] outline-none focus:border-black/30 focus:bg-white dark:border-white/[0.12] dark:bg-white/[0.06] dark:focus:border-white/30 dark:focus:bg-[#232327]"
                />
              </div>
            </div>

            <div className="mt-5 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setCreateOpen(false)}
                className="rounded-full px-4 py-2 text-[12.5px] font-semibold text-[#6E6E73] hover:bg-black/[0.05] dark:text-[#98989F] dark:hover:bg-white/[0.08]"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={submittingCreate || !newPlName.trim()}
                className="flex items-center gap-1.5 rounded-full bg-[#111111] px-5 py-2 text-[12.5px] font-semibold text-white disabled:opacity-40 dark:bg-[#F5F5F7] dark:text-[#111111]"
              >
                {submittingCreate && <Loader2 size={13} className="animate-spin" />}
                Create
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Import Playlist from URL Modal */}
      {importOpen && (
        <div
          onClick={() => setImportOpen(false)}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/35 backdrop-blur-xs p-4"
        >
          <form
            onClick={(e) => e.stopPropagation()}
            onSubmit={(e) => void handleImportPlaylist(e)}
            className="rz-panel w-full max-w-[440px] rounded-[22px] p-5"
          >
            <div className="flex items-center justify-between mb-3">
              <div>
                <h3 className="text-[16px] font-bold text-[#111111] dark:text-[#F5F5F7]">
                  Import Playlist
                </h3>
                <p className="text-[12px] text-[#6E6E73] dark:text-[#98989F]">
                  Import from a public Spotify or YouTube playlist URL
                </p>
              </div>
              <button
                type="button"
                onClick={() => setImportOpen(false)}
                className="rounded-full p-1 text-[#6E6E73] hover:bg-black/[0.06] dark:text-[#98989F] dark:hover:bg-white/[0.1]"
              >
                <X size={16} />
              </button>
            </div>

            <div className="flex flex-col gap-3">
              <div>
                <label className="block text-[12px] font-semibold text-[#6E6E73] dark:text-[#98989F] mb-1">
                  Playlist URL
                </label>
                <input
                  type="url"
                  required
                  autoFocus
                  value={importUrl}
                  onChange={(e) => setImportUrl(e.target.value)}
                  placeholder="https://open.spotify.com/playlist/… or YouTube list URL"
                  className="h-10 w-full rounded-xl border border-black/[0.1] bg-[#F5F5F7] px-3 text-[13px] outline-none focus:border-black/30 focus:bg-white dark:border-white/[0.12] dark:bg-white/[0.06] dark:focus:border-white/30 dark:focus:bg-[#232327]"
                />
              </div>
              <div>
                <label className="block text-[12px] font-semibold text-[#6E6E73] dark:text-[#98989F] mb-1">
                  Custom Name (optional)
                </label>
                <input
                  type="text"
                  maxLength={100}
                  value={importName}
                  onChange={(e) => setImportName(e.target.value)}
                  placeholder="Leave blank to use original title"
                  className="h-10 w-full rounded-xl border border-black/[0.1] bg-[#F5F5F7] px-3 text-[13px] outline-none focus:border-black/30 focus:bg-white dark:border-white/[0.12] dark:bg-white/[0.06] dark:focus:border-white/30 dark:focus:bg-[#232327]"
                />
              </div>
            </div>

            <div className="mt-5 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setImportOpen(false)}
                className="rounded-full px-4 py-2 text-[12.5px] font-semibold text-[#6E6E73] hover:bg-black/[0.05] dark:text-[#98989F] dark:hover:bg-white/[0.08]"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={submittingImport || !importUrl.trim()}
                className="flex items-center gap-1.5 rounded-full bg-[#111111] px-5 py-2 text-[12.5px] font-semibold text-white disabled:opacity-40 dark:bg-[#F5F5F7] dark:text-[#111111]"
              >
                {submittingImport ? (
                  <Loader2 size={13} className="animate-spin" />
                ) : (
                  <Download size={13} />
                )}
                Import
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
};
