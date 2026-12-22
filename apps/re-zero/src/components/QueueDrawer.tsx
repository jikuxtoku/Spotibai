import React, { useMemo, useState } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import {
  DndContext,
  PointerSensor,
  KeyboardSensor,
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
import { GripVertical, History, ListMusic, Play, Shuffle, Trash2, X } from 'lucide-react';
import {
  sanitizeArtistName,
  sanitizeTrackTitle,
  type Track,
} from '@kaijin-re-zero/shared';
import { formatDurationSummary, formatTime } from '@/lib/format';
import { usePlayerStore } from '@/store/usePlayerStore';
import { useUiStore } from '@/store/useUiStore';
import { ArtworkImage } from './ArtworkImage';
import { VirtualTrackList } from './VirtualTrackList';

interface SortableQueueRowProps {
  id: string;
  track: Track;
  index: number;
  onJump: () => void;
  onRemove: () => void;
}

const SortableQueueRow: React.FC<SortableQueueRowProps> = ({
  id,
  track,
  index,
  onJump,
  onRemove,
}) => {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id,
  });

  const style: React.CSSProperties = {
    transform: CSS.Transform.toString(transform),
    transition,
    zIndex: isDragging ? 30 : undefined,
  };

  const openTrackContextMenu = useUiStore((s) => s.openTrackContextMenu);
  const displayTitle = sanitizeTrackTitle(track.title, track.author);
  const displayAuthor = sanitizeArtistName(track.author);

  return (
    <div
      ref={setNodeRef}
      style={style}
      onContextMenu={(e) => {
        e.preventDefault();
        openTrackContextMenu(track, e.clientX, e.clientY, { allowDismissFromHome: false });
      }}
      className={`group flex items-center gap-2 rounded-xl px-2 py-1.5 transition-colors ${
        isDragging
          ? 'bg-white shadow-lg ring-1 ring-black/10 dark:bg-[#232327] dark:ring-white/15'
          : 'hover:bg-black/[0.04] dark:hover:bg-white/[0.06]'
      }`}
    >
      <button
        type="button"
        {...attributes}
        {...listeners}
        aria-label="Drag to reorder"
        className="flex h-7 w-5 shrink-0 cursor-grab items-center justify-center text-[#6E6E73]/60 hover:text-[#111111] active:cursor-grabbing dark:text-[#98989F]/60 dark:hover:text-white"
      >
        <GripVertical size={14} />
      </button>

      <button
        type="button"
        onClick={onJump}
        className="relative h-10 w-10 shrink-0 overflow-hidden rounded-lg"
      >
        <ArtworkImage src={track.artworkUrl} alt={displayTitle} className="h-full w-full" iconSize={16} sizeHint="thumb" />
        <span className="absolute inset-0 flex items-center justify-center bg-black/40 text-white opacity-0 transition-opacity group-hover:opacity-100">
          <Play size={14} fill="currentColor" className="translate-x-[1px]" />
        </span>
      </button>

      <button
        type="button"
        onClick={onJump}
        className="min-w-0 flex-1 text-left"
      >
        <p className="truncate text-[13px] font-semibold text-[#111111] dark:text-[#F5F5F7]">
          <span className="mr-1.5 text-[11px] font-medium text-[#6E6E73] dark:text-[#98989F]">
            {index + 1}.
          </span>
          {displayTitle}
        </p>
        <p className="truncate text-[11.5px] text-[#6E6E73] dark:text-[#98989F]">
          {displayAuthor}
        </p>
      </button>

      <span className="shrink-0 text-[11px] font-medium tabular-nums text-[#6E6E73] group-hover:hidden dark:text-[#98989F]">
        {track.isStream ? 'LIVE' : formatTime(track.durationMs)}
      </span>

      <button
        type="button"
        onClick={onRemove}
        title="Remove from queue"
        aria-label="Remove from queue"
        className="hidden h-7 w-7 shrink-0 items-center justify-center rounded-full text-[#6E6E73] hover:bg-rose-500/10 hover:text-rose-600 group-hover:flex dark:text-[#98989F] dark:hover:text-rose-400"
      >
        <X size={14} />
      </button>
    </div>
  );
};

export const QueueDrawer: React.FC = () => {
  const open = useUiStore((s) => s.queueDrawerOpen);
  const setOpen = useUiStore((s) => s.setQueueDrawerOpen);

  const queue = usePlayerStore((s) => s.queue);
  const player = usePlayerStore((s) => s.player);
  const jumpToQueueItem = usePlayerStore((s) => s.jumpToQueueItem);
  const moveQueueItem = usePlayerStore((s) => s.moveQueueItem);
  const removeQueueItem = usePlayerStore((s) => s.removeQueueItem);
  const clearQueue = usePlayerStore((s) => s.clearQueue);
  const shuffleQueue = usePlayerStore((s) => s.shuffleQueue);
  const playTrack = usePlayerStore((s) => s.playTrack);

  const [tab, setTab] = useState<'upcoming' | 'previous'>('upcoming');

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 5 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );

  const itemIds = useMemo(
    () =>
      queue.upcoming.map(
        (track, idx) => track.queueItemId ?? `${track.identifier}-${idx}`,
      ),
    [queue.upcoming],
  );

  const currentTrack = queue.current ?? player.currentTrack;
  const isActivelyPlaying = player.playing && !player.paused && !player.buffering;

  const handleDragEnd = (event: DragEndEvent) => {
    const { active, over } = event;
    if (!over || active.id === over.id) return;
    const oldIndex = itemIds.indexOf(String(active.id));
    const newIndex = itemIds.indexOf(String(over.id));
    if (oldIndex !== -1 && newIndex !== -1) {
      void moveQueueItem(oldIndex, newIndex);
    }
  };

  return (
    <AnimatePresence>
      {open && (
        <motion.aside
          initial={{ opacity: 0, x: 36, width: 0 }}
          animate={{ opacity: 1, x: 0, width: 350 }}
          exit={{ opacity: 0, x: 36, width: 0 }}
          transition={{ type: 'spring', stiffness: 360, damping: 34 }}
          className="rz-panel flex shrink-0 flex-col overflow-hidden rounded-[22px] select-none"
        >
          <div className="flex h-full w-[350px] flex-col">
            {/* Header */}
            <div className="flex items-center justify-between gap-2 px-4 pt-4 pb-3 border-b border-black/[0.06] dark:border-white/[0.08]">
              <div className="flex items-center gap-1 rounded-full bg-black/[0.045] p-0.5 dark:bg-white/[0.07]">
                <button
                  type="button"
                  onClick={() => setTab('upcoming')}
                  className={`flex items-center gap-1.5 rounded-full px-3 py-1 text-[12px] font-semibold transition ${
                    tab === 'upcoming'
                      ? 'bg-white text-[#111111] shadow-xs dark:bg-[#27272A] dark:text-[#F5F5F7]'
                      : 'text-[#6E6E73] hover:text-[#111111] dark:text-[#98989F] dark:hover:text-white'
                  }`}
                >
                  <ListMusic size={13} />
                  Up Next ({queue.upcoming.length})
                </button>
                <button
                  type="button"
                  onClick={() => setTab('previous')}
                  className={`flex items-center gap-1.5 rounded-full px-3 py-1 text-[12px] font-semibold transition ${
                    tab === 'previous'
                      ? 'bg-white text-[#111111] shadow-xs dark:bg-[#27272A] dark:text-[#F5F5F7]'
                      : 'text-[#6E6E73] hover:text-[#111111] dark:text-[#98989F] dark:hover:text-white'
                  }`}
                >
                  <History size={13} />
                  Previous
                </button>
              </div>

              <button
                type="button"
                onClick={() => setOpen(false)}
                aria-label="Close queue drawer"
                className="flex h-8 w-8 items-center justify-center rounded-full text-[#6E6E73] hover:bg-black/[0.06] hover:text-[#111111] dark:text-[#98989F] dark:hover:bg-white/[0.08] dark:hover:text-white transition"
              >
                <X size={16} />
              </button>
            </div>

            {/* Now Playing section with live reactive mini equalizer bars */}
            {currentTrack && (
              <div className="px-4 pt-3 pb-2.5 border-b border-black/[0.06] dark:border-white/[0.08]">
                <p className="mb-2 text-[10.5px] font-semibold uppercase tracking-wider text-[#6E6E73] dark:text-[#98989F]">
                  Now Playing
                </p>
                <div className="flex items-center gap-3 rounded-xl bg-black/[0.035] p-2 dark:bg-white/[0.06]">
                  <ArtworkImage
                    src={currentTrack.artworkUrl}
                    alt={sanitizeTrackTitle(currentTrack.title, currentTrack.author)}
                    className="h-11 w-11 shrink-0 rounded-lg"
                    iconSize={18}
                  />
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-[13px] font-semibold text-[#111111] dark:text-[#F5F5F7]">
                      {sanitizeTrackTitle(currentTrack.title, currentTrack.author)}
                    </p>
                    <p className="truncate text-[11.5px] text-[#6E6E73] dark:text-[#98989F]">
                      {sanitizeArtistName(currentTrack.author)}
                    </p>
                  </div>

                  {/* Live reactive mini equalizer bars */}
                  <div
                    className="flex h-4 items-end gap-[2.5px] pr-1"
                    title={isActivelyPlaying ? 'Playing' : 'Paused'}
                  >
                    <span
                      className={`h-full w-[2.5px] origin-bottom rounded-full bg-[#111111] dark:bg-[#F5F5F7] animate-eq-1 ${
                        isActivelyPlaying ? '' : 'eq-paused'
                      }`}
                    />
                    <span
                      className={`h-full w-[2.5px] origin-bottom rounded-full bg-[#111111] dark:bg-[#F5F5F7] animate-eq-2 ${
                        isActivelyPlaying ? '' : 'eq-paused'
                      }`}
                    />
                    <span
                      className={`h-full w-[2.5px] origin-bottom rounded-full bg-[#111111] dark:bg-[#F5F5F7] animate-eq-3 ${
                        isActivelyPlaying ? '' : 'eq-paused'
                      }`}
                    />
                  </div>
                </div>
              </div>
            )}

            {/* Content */}
            {tab === 'upcoming' ? (
              <>
                <div className="flex items-center justify-between px-4 py-2.5">
                  <span className="text-[11.5px] font-medium text-[#6E6E73] dark:text-[#98989F]">
                    {queue.upcoming.length > 0
                      ? `${queue.upcoming.length} upcoming • ${formatDurationSummary(queue.totalDurationMs)}`
                      : 'Drag tracks to reorder'}
                  </span>
                  {queue.upcoming.length > 0 && (
                    <div className="flex items-center gap-1">
                      <button
                        type="button"
                        onClick={() => void shuffleQueue()}
                        title="Shuffle upcoming"
                        className="flex items-center gap-1 rounded-full bg-black/[0.045] px-2.5 py-1 text-[11px] font-medium text-[#111111] hover:bg-black/[0.09] dark:bg-white/[0.08] dark:text-[#F5F5F7] dark:hover:bg-white/[0.14] transition"
                      >
                        <Shuffle size={11} />
                        Shuffle
                      </button>
                      <button
                        type="button"
                        onClick={() => void clearQueue()}
                        title="Clear queue"
                        className="flex items-center gap-1 rounded-full bg-rose-500/10 px-2.5 py-1 text-[11px] font-medium text-rose-600 hover:bg-rose-500/20 dark:text-rose-400 transition"
                      >
                        <Trash2 size={11} />
                        Clear
                      </button>
                    </div>
                  )}
                </div>

                <div className="rz-scroll mb-1 flex-1 overflow-y-auto px-2.5 pb-3">
                  {queue.upcoming.length === 0 ? (
                    <div className="flex h-full flex-col items-center justify-center gap-2 py-12 text-center">
                      <ListMusic size={28} className="text-[#6E6E73]/40 dark:text-[#98989F]/40" />
                      <p className="text-[13px] font-medium text-[#6E6E73] dark:text-[#98989F]">
                        Your queue is empty
                      </p>
                      <p className="max-w-[220px] text-[11.5px] text-[#6E6E73]/75 dark:text-[#98989F]/75">
                        Search or click any track to queue music on Kaijin.
                      </p>
                    </div>
                  ) : (
                    <DndContext
                      sensors={sensors}
                      collisionDetection={closestCenter}
                      onDragEnd={handleDragEnd}
                    >
                      <SortableContext items={itemIds} strategy={verticalListSortingStrategy}>
                        <VirtualTrackList
                          items={queue.upcoming}
                          itemHeight={54}
                          overscan={8}
                          getKey={(_track, idx) => itemIds[idx] ?? String(idx)}
                          renderItem={(track, idx) => {
                            const id = itemIds[idx] ?? String(idx);
                            return (
                              <SortableQueueRow
                                id={id}
                                track={track}
                                index={idx}
                                onJump={() => {
                                  if (track.queueItemId) {
                                    void jumpToQueueItem(track.queueItemId);
                                  } else {
                                    void playTrack(track, 'now');
                                  }
                                }}
                                onRemove={() => {
                                  if (track.queueItemId) {
                                    void removeQueueItem(track.queueItemId);
                                  }
                                }}
                              />
                            );
                          }}
                        />
                      </SortableContext>
                    </DndContext>
                  )}
                </div>
              </>
            ) : (
              <div className="rz-scroll flex-1 overflow-y-auto px-2.5 py-3">
                {queue.previous.length === 0 ? (
                  <div className="flex h-full flex-col items-center justify-center gap-2 py-12 text-center">
                    <History size={28} className="text-[#6E6E73]/40 dark:text-[#98989F]/40" />
                    <p className="text-[13px] font-medium text-[#6E6E73] dark:text-[#98989F]">
                      No previous tracks in this session
                    </p>
                  </div>
                ) : (
                  <VirtualTrackList
                    items={queue.previous}
                    itemHeight={56}
                    overscan={8}
                    getKey={(track, idx) => `${track.identifier}-${idx}`}
                    renderItem={(track) => {
                      const prevTitle = sanitizeTrackTitle(track.title, track.author);
                      const prevAuthor = sanitizeArtistName(track.author);
                      return (
                        <button
                          type="button"
                          onClick={() => void playTrack(track, 'now')}
                          className="group flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left transition hover:bg-black/[0.04] dark:hover:bg-white/[0.06]"
                        >
                          <div className="relative h-10 w-10 shrink-0 overflow-hidden rounded-lg">
                            <ArtworkImage
                              src={track.artworkUrl}
                              alt={prevTitle}
                              className="h-full w-full"
                              iconSize={16}
                              sizeHint="thumb"
                            />
                            <span className="absolute inset-0 flex items-center justify-center bg-black/40 text-white opacity-0 transition-opacity group-hover:opacity-100">
                              <Play size={14} fill="currentColor" />
                            </span>
                          </div>
                          <div className="min-w-0 flex-1">
                            <p className="truncate text-[13px] font-semibold text-[#111111] dark:text-[#F5F5F7]">
                              {prevTitle}
                            </p>
                            <p className="truncate text-[11.5px] text-[#6E6E73] dark:text-[#98989F]">
                              {prevAuthor}
                            </p>
                          </div>
                          <span className="text-[11px] tabular-nums text-[#6E6E73] dark:text-[#98989F]">
                            {formatTime(track.durationMs)}
                          </span>
                        </button>
                      );
                    }}
                  />
                )}
              </div>
            )}
          </div>
        </motion.aside>
      )}
    </AnimatePresence>
  );
};
