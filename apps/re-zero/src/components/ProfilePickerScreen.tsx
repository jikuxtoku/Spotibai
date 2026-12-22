import React, { useEffect, useRef, useState } from 'react';
import { motion } from 'framer-motion';
import { Pencil, Plus, Settings2, Trash2, X } from 'lucide-react';
import type { Profile } from '@kaijin-re-zero/shared';
import { useProfileStore } from '@/store/useProfileStore';
import { BrandMark } from './BrandMark';
import { ProfileAvatar } from './ProfileAvatar';

function formatProfileSubtitle(profile: Profile): string {
  const pl = profile.stats?.playlistsCount ?? 0;
  const fav = profile.stats?.favoritesCount ?? 0;
  if (pl === 0 && fav === 0) return 'Fresh library';
  const parts: string[] = [];
  if (pl > 0) parts.push(`${pl} ${pl === 1 ? 'playlist' : 'playlists'}`);
  if (fav > 0) parts.push(`${fav} liked`);
  return parts.join(' · ');
}

export const ProfilePickerScreen: React.FC = () => {
  const profiles = useProfileStore((s) => s.profiles);
  const activeProfileId = useProfileStore((s) => s.activeProfileId);
  const pickerDismissible = useProfileStore((s) => s.pickerDismissible);
  const switching = useProfileStore((s) => s.switching);
  const editorOpen = useProfileStore((s) => s.editorModal.open);
  const deleteOpen = useProfileStore((s) => s.deleteTarget !== null);

  const switchProfile = useProfileStore((s) => s.switchProfile);
  const closePicker = useProfileStore((s) => s.closePicker);
  const openCreateModal = useProfileStore((s) => s.openCreateModal);
  const openEditModal = useProfileStore((s) => s.openEditModal);
  const openDeleteModal = useProfileStore((s) => s.openDeleteModal);

  const [manageMode, setManageMode] = useState(false);
  const cardRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const canDelete = profiles.length > 1;

  // Focus first profile card on mount for immediate keyboard selection
  useEffect(() => {
    const activeIdx = Math.max(
      0,
      profiles.findIndex((p) => p.id === activeProfileId),
    );
    cardRefs.current[activeIdx]?.focus();
  }, [profiles.length]);

  // Keyboard navigation: Arrow keys across cards, Esc exits Manage mode or closes dismissible picker
  useEffect(() => {
    if (editorOpen || deleteOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        if (manageMode) {
          setManageMode(false);
        } else if (pickerDismissible) {
          closePicker();
        }
        return;
      }

      const totalCards = profiles.length + 1; // profiles + Add Profile card
      if (totalCards <= 1) return;

      const currentIdx = cardRefs.current.findIndex((el) => el === document.activeElement);
      if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
        e.preventDefault();
        const next = currentIdx < 0 ? 0 : (currentIdx + 1) % totalCards;
        cardRefs.current[next]?.focus();
      } else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
        e.preventDefault();
        const prev = currentIdx < 0 ? totalCards - 1 : (currentIdx - 1 + totalCards) % totalCards;
        cardRefs.current[prev]?.focus();
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [profiles.length, manageMode, pickerDismissible, closePicker, editorOpen, deleteOpen]);

  const handleSelectCard = (profile: Profile) => {
    if (switching) return;
    if (manageMode) {
      openEditModal(profile);
      return;
    }
    void switchProfile(profile.id, { closePicker: true });
  };

  return (
    <div
      data-testid="profile-picker-screen"
      className="relative z-20 flex h-full w-full flex-col items-center justify-center overflow-y-auto px-6 py-10 select-none"
    >
      {/* Top-right cancel button when opened from Quick Switcher */}
      {pickerDismissible && (
        <button
          type="button"
          onClick={closePicker}
          aria-label="Back to player"
          title="Back to player (Esc)"
          className="rz-pill absolute right-5 top-5 flex h-9 w-9 items-center justify-center rounded-full text-[#6E6E73] transition hover:text-[#111111] dark:text-[#98989F] dark:hover:text-[#F5F5F7]"
        >
          <X size={16} />
        </button>
      )}

      <div className="rz-panel flex w-full max-w-[780px] flex-col items-center rounded-[28px] px-8 py-10 sm:px-12 sm:py-12">
        <div className="mb-5 flex items-center gap-2.5 opacity-90">
          <BrandMark size={28} />
          <span className="text-[13px] font-semibold tracking-wide text-[#6E6E73] dark:text-[#98989F]">
            SPOTIBAI
          </span>
        </div>

        <h1 className="text-center text-[30px] font-bold tracking-tight text-[#111111] sm:text-[34px] dark:text-[#F5F5F7]">
          {manageMode ? 'Manage Profiles' : "Who's listening?"}
        </h1>
        <p className="mt-1.5 text-center text-[13px] text-[#6E6E73] dark:text-[#98989F]">
          {manageMode
            ? 'Select a profile to edit its name and avatar, or remove unused profiles.'
            : 'Each profile keeps its own library, stats, theme, EQ, and recommendations.'}
        </p>

        {/* Responsive Profile Grid */}
        <div
          role="list"
          aria-label="Listener profiles"
          className="mt-8 flex w-full flex-wrap items-start justify-center gap-5 sm:gap-7"
        >
          {profiles.map((profile, idx) => {
            const isCurrent = profile.id === activeProfileId;
            return (
              <div
                key={profile.id}
                role="listitem"
                className="group relative flex w-[132px] flex-col items-center"
              >
                <motion.button
                  ref={(el) => {
                    cardRefs.current[idx] = el;
                  }}
                  type="button"
                  disabled={switching}
                  whileHover={{ y: -4 }}
                  whileTap={{ scale: 0.96 }}
                  onClick={() => handleSelectCard(profile)}
                  data-testid={`profile-card-${profile.id}`}
                  aria-label={
                    manageMode ? `Edit profile ${profile.name}` : `Switch to profile ${profile.name}`
                  }
                  className="flex w-full flex-col items-center rounded-2xl p-2 text-center outline-none transition focus-visible:ring-2 focus-visible:ring-sky-400/80 disabled:opacity-60"
                >
                  <div className="relative">
                    <ProfileAvatar
                      profile={profile}
                      size="xl"
                      className={`shadow-lg transition-shadow duration-200 group-hover:shadow-xl ${
                        isCurrent && pickerDismissible
                          ? 'ring-2 ring-sky-400/80 ring-offset-2 ring-offset-transparent'
                          : 'group-hover:ring-2 group-hover:ring-black/25 dark:group-hover:ring-white/40'
                      }`}
                    />
                    {manageMode && (
                      <span
                        aria-hidden="true"
                        className="absolute inset-0 flex items-center justify-center rounded-[26px] bg-black/45 text-white backdrop-blur-[2px] transition"
                      >
                        <Pencil size={22} />
                      </span>
                    )}
                  </div>

                  <span className="mt-3 w-full truncate text-[14px] font-semibold text-[#111111] dark:text-[#F5F5F7]">
                    {profile.name}
                  </span>
                  <span className="mt-0.5 w-full truncate text-[11px] text-[#6E6E73] dark:text-[#98989F]">
                    {formatProfileSubtitle(profile)}
                  </span>
                </motion.button>

                {/* Manage mode Edit & Delete quick overlays */}
                {manageMode && (
                  <div className="mt-1.5 flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => openEditModal(profile)}
                      title={`Edit ${profile.name}`}
                      aria-label={`Edit ${profile.name}`}
                      className="flex h-7 w-7 items-center justify-center rounded-full bg-black/[0.06] text-[#111111] transition hover:bg-black/[0.12] dark:bg-white/[0.1] dark:text-[#F5F5F7] dark:hover:bg-white/[0.2]"
                    >
                      <Pencil size={13} />
                    </button>
                    <button
                      type="button"
                      disabled={!canDelete}
                      onClick={() => openDeleteModal(profile)}
                      title={
                        canDelete
                          ? `Delete ${profile.name}`
                          : 'Cannot delete the last remaining profile'
                      }
                      aria-label={`Delete ${profile.name}`}
                      className="flex h-7 w-7 items-center justify-center rounded-full bg-rose-500/12 text-rose-500 transition hover:bg-rose-500/22 disabled:cursor-not-allowed disabled:opacity-35"
                    >
                      <Trash2 size={13} />
                    </button>
                  </div>
                )}
              </div>
            );
          })}

          {/* + Add Profile Card */}
          <div role="listitem" className="flex w-[132px] flex-col items-center">
            <motion.button
              ref={(el) => {
                cardRefs.current[profiles.length] = el;
              }}
              type="button"
              disabled={switching}
              whileHover={{ y: -4 }}
              whileTap={{ scale: 0.96 }}
              onClick={openCreateModal}
              data-testid="add-profile-card"
              aria-label="Add Profile"
              className="group flex w-full flex-col items-center rounded-2xl p-2 text-center outline-none transition focus-visible:ring-2 focus-visible:ring-sky-400/80 disabled:opacity-60"
            >
              <div className="flex h-[104px] w-[104px] items-center justify-center rounded-[26px] border border-dashed border-black/20 bg-black/[0.03] text-[#6E6E73] transition group-hover:border-black/40 group-hover:bg-black/[0.06] group-hover:text-[#111111] dark:border-white/20 dark:bg-white/[0.04] dark:text-[#98989F] dark:group-hover:border-white/40 dark:group-hover:bg-white/[0.08] dark:group-hover:text-[#F5F5F7]">
                <Plus size={30} strokeWidth={1.8} />
              </div>
              <span className="mt-3 text-[14px] font-semibold text-[#6E6E73] transition group-hover:text-[#111111] dark:text-[#98989F] dark:group-hover:text-[#F5F5F7]">
                Add Profile
              </span>
              <span className="mt-0.5 text-[11px] text-[#6E6E73]/80 dark:text-[#98989F]/80">
                New listener
              </span>
            </motion.button>
          </div>
        </div>

        {/* Footer Actions */}
        <div className="mt-8 flex items-center gap-3">
          <button
            type="button"
            onClick={() => setManageMode((v) => !v)}
            data-testid="manage-profiles-btn"
            className={`inline-flex items-center gap-2 rounded-full px-5 py-2 text-[13px] font-semibold transition ${
              manageMode
                ? 'bg-[#111111] text-white dark:bg-[#F5F5F7] dark:text-[#111111]'
                : 'border border-black/12 bg-black/[0.04] text-[#111111] hover:bg-black/[0.08] dark:border-white/14 dark:bg-white/[0.06] dark:text-[#F5F5F7] dark:hover:bg-white/[0.12]'
            }`}
          >
            <Settings2 size={14} />
            {manageMode ? 'Done' : 'Manage Profiles'}
          </button>
        </div>
      </div>
    </div>
  );
};
