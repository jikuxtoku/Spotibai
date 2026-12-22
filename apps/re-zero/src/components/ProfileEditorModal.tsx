import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { AnimatePresence, motion } from 'framer-motion';
import { AlertTriangle, Camera, Trash2, X } from 'lucide-react';
import { PROFILE_AVATAR_COLORS } from '@kaijin-re-zero/shared';
import { useProfileStore } from '@/store/useProfileStore';
import { ProfileAvatar } from './ProfileAvatar';

export const ProfileEditorModal: React.FC = () => {
  const editorModal = useProfileStore((s) => s.editorModal);
  const deleteTarget = useProfileStore((s) => s.deleteTarget);
  const profiles = useProfileStore((s) => s.profiles);
  const closeEditorModal = useProfileStore((s) => s.closeEditorModal);
  const closeDeleteModal = useProfileStore((s) => s.closeDeleteModal);
  const createProfile = useProfileStore((s) => s.createProfile);
  const updateProfile = useProfileStore((s) => s.updateProfile);
  const deleteProfile = useProfileStore((s) => s.deleteProfile);

  const [name, setName] = useState('');
  const [avatarColor, setAvatarColor] = useState<string>(PROFILE_AVATAR_COLORS[0]);
  const [avatarDataUrl, setAvatarDataUrl] = useState<string | null>(null);
  const [removeAvatar, setRemoveAvatar] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!editorModal.open) return;
    if (editorModal.mode === 'edit' && editorModal.profile) {
      setName(editorModal.profile.name);
      setAvatarColor(editorModal.profile.avatarColor || PROFILE_AVATAR_COLORS[0]);
      setAvatarDataUrl(editorModal.profile.avatarDataUrl ?? null);
      setRemoveAvatar(false);
    } else {
      const nextColor =
        PROFILE_AVATAR_COLORS[profiles.length % PROFILE_AVATAR_COLORS.length] ??
        PROFILE_AVATAR_COLORS[0];
      setName('');
      setAvatarColor(nextColor);
      setAvatarDataUrl(null);
      setRemoveAvatar(false);
    }
    setError(null);
    setSubmitting(false);
    const t = window.setTimeout(() => inputRef.current?.focus(), 40);
    return () => window.clearTimeout(t);
  }, [editorModal.open, editorModal.mode, editorModal.profile, profiles.length]);

  useEffect(() => {
    if (!editorModal.open && !deleteTarget) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        if (deleteTarget) closeDeleteModal();
        else if (editorModal.open) closeEditorModal();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [editorModal.open, deleteTarget, closeEditorModal, closeDeleteModal]);

  const handlePickAvatar = async () => {
    if (!window.reZero?.profiles?.pickAvatar) return;
    setError(null);
    const res = await window.reZero.profiles.pickAvatar();
    if (res.canceled) return;
    if (!res.ok || !res.dataUrl) {
      setError(res.error || 'Could not load image.');
      return;
    }
    setAvatarDataUrl(res.dataUrl);
    setRemoveAvatar(false);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = name.trim().replace(/\s+/g, ' ');
    if (!trimmed) {
      setError('Please enter a profile name.');
      return;
    }
    if (trimmed.length > 32) {
      setError('Name must be 32 characters or fewer.');
      return;
    }

    setSubmitting(true);
    setError(null);
    try {
      if (editorModal.mode === 'create') {
        await createProfile({
          name: trimmed,
          avatarColor,
          avatarDataUrl: avatarDataUrl || null,
        });
      } else if (editorModal.profile) {
        const avatarChanged = avatarDataUrl !== (editorModal.profile.avatarDataUrl ?? null);
        await updateProfile(editorModal.profile.id, {
          name: trimmed,
          avatarColor,
          ...(removeAvatar
            ? { removeAvatar: true }
            : avatarChanged && avatarDataUrl
              ? { avatarDataUrl }
              : {}),
        });
      }
    } finally {
      setSubmitting(false);
    }
  };

  const handleConfirmDelete = async () => {
    if (!deleteTarget || profiles.length <= 1) return;
    setSubmitting(true);
    try {
      await deleteProfile(deleteTarget.id);
    } finally {
      setSubmitting(false);
    }
  };

  if (typeof document === 'undefined') return null;

  return createPortal(
    <>
      {/* Create / Edit Profile Modal */}
      <AnimatePresence>
        {editorModal.open && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.16 }}
            onClick={closeEditorModal}
            className="fixed inset-0 z-[135] flex items-center justify-center bg-black/55 p-4 backdrop-blur-sm"
          >
            <motion.form
              initial={{ opacity: 0, scale: 0.94, y: 8 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.96, y: 6 }}
              transition={{ duration: 0.18, ease: [0.22, 1, 0.36, 1] }}
              onClick={(e) => e.stopPropagation()}
              onSubmit={handleSubmit}
              data-testid="profile-editor-modal"
              className="rz-popover w-full max-w-[430px] overflow-hidden rounded-[24px] p-6"
            >
              <div className="flex items-center justify-between">
                <h2 className="text-[18px] font-bold text-[#111111] dark:text-[#F5F5F7]">
                  {editorModal.mode === 'create' ? 'Create Profile' : 'Edit Profile'}
                </h2>
                <button
                  type="button"
                  onClick={closeEditorModal}
                  aria-label="Close modal"
                  className="flex h-8 w-8 items-center justify-center rounded-full text-[#6E6E73] transition hover:bg-black/[0.06] hover:text-[#111111] dark:text-[#98989F] dark:hover:bg-white/[0.1] dark:hover:text-[#F5F5F7]"
                >
                  <X size={16} />
                </button>
              </div>

              {/* Avatar preview & upload actions */}
              <div className="mt-5 flex items-center gap-4">
                <ProfileAvatar
                  name={name || 'New'}
                  avatarColor={avatarColor}
                  avatarDataUrl={removeAvatar ? null : avatarDataUrl}
                  size="lg"
                  className="shadow-md"
                />
                <div className="flex flex-1 flex-col gap-2">
                  <button
                    type="button"
                    onClick={() => void handlePickAvatar()}
                    className="inline-flex items-center justify-center gap-2 rounded-xl border border-black/12 bg-black/[0.04] px-3.5 py-2 text-[12px] font-semibold text-[#111111] transition hover:bg-black/[0.08] dark:border-white/14 dark:bg-white/[0.07] dark:text-[#F5F5F7] dark:hover:bg-white/[0.13]"
                  >
                    <Camera size={14} />
                    {avatarDataUrl && !removeAvatar ? 'Change Photo' : 'Upload Photo'}
                  </button>
                  {avatarDataUrl && !removeAvatar && (
                    <button
                      type="button"
                      onClick={() => {
                        setAvatarDataUrl(null);
                        setRemoveAvatar(true);
                      }}
                      className="inline-flex items-center justify-center gap-1.5 rounded-xl px-3 py-1.5 text-[11px] font-medium text-rose-500 transition hover:bg-rose-500/10"
                    >
                      <Trash2 size={12} />
                      Remove Photo
                    </button>
                  )}
                </div>
              </div>

              {/* Name input */}
              <div className="mt-5">
                <div className="flex items-center justify-between">
                  <label
                    htmlFor="profile-name-input"
                    className="text-[12px] font-semibold text-[#111111] dark:text-[#F5F5F7]"
                  >
                    Display Name
                  </label>
                  <span className="text-[11px] tabular-nums text-[#6E6E73] dark:text-[#98989F]">
                    {name.trim().length}/32
                  </span>
                </div>
                <input
                  id="profile-name-input"
                  ref={inputRef}
                  type="text"
                  maxLength={32}
                  value={name}
                  onChange={(e) => {
                    setName(e.target.value);
                    if (error) setError(null);
                  }}
                  placeholder="e.g. Alex, Studio, Living Room"
                  className="mt-1.5 w-full rounded-xl border border-black/12 bg-black/[0.03] px-3.5 py-2.5 text-[13px] text-[#111111] outline-none transition focus:border-sky-400/70 dark:border-white/14 dark:bg-white/[0.06] dark:text-[#F5F5F7]"
                />
              </div>

              {/* Accent color swatches for monogram */}
              <div className="mt-4">
                <span className="text-[12px] font-semibold text-[#111111] dark:text-[#F5F5F7]">
                  Monogram Accent Color
                </span>
                <div className="mt-2 flex flex-wrap items-center gap-2">
                  {PROFILE_AVATAR_COLORS.map((hex) => {
                    const selected = avatarColor.toLowerCase() === hex.toLowerCase();
                    return (
                      <button
                        key={hex}
                        type="button"
                        onClick={() => setAvatarColor(hex)}
                        aria-label={`Select accent color ${hex}`}
                        className={`h-7 w-7 rounded-full transition-transform ${
                          selected
                            ? 'scale-110 ring-2 ring-[#111111] ring-offset-2 dark:ring-white dark:ring-offset-[#18181B]'
                            : 'hover:scale-105'
                        }`}
                        style={{ backgroundColor: hex }}
                      />
                    );
                  })}
                </div>
              </div>

              {error && (
                <p className="mt-3 text-[12px] font-medium text-rose-500" role="alert">
                  {error}
                </p>
              )}

              <div className="mt-6 flex items-center justify-end gap-2.5">
                <button
                  type="button"
                  onClick={closeEditorModal}
                  className="rounded-xl px-4 py-2 text-[13px] font-medium text-[#6E6E73] transition hover:bg-black/[0.05] hover:text-[#111111] dark:text-[#98989F] dark:hover:bg-white/[0.08] dark:hover:text-[#F5F5F7]"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={submitting || !name.trim()}
                  data-testid="profile-save-btn"
                  className="rounded-xl bg-[#111111] px-4 py-2 text-[13px] font-semibold text-white transition hover:opacity-90 disabled:opacity-45 dark:bg-[#F5F5F7] dark:text-[#111111]"
                >
                  {submitting
                    ? 'Saving…'
                    : editorModal.mode === 'create'
                      ? 'Create Profile'
                      : 'Save Changes'}
                </button>
              </div>
            </motion.form>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Delete Profile Confirmation Modal */}
      <AnimatePresence>
        {deleteTarget && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.16 }}
            onClick={closeDeleteModal}
            className="fixed inset-0 z-[140] flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm"
          >
            <motion.div
              initial={{ opacity: 0, scale: 0.94, y: 8 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.96, y: 6 }}
              transition={{ duration: 0.18, ease: [0.22, 1, 0.36, 1] }}
              onClick={(e) => e.stopPropagation()}
              data-testid="profile-delete-modal"
              className="rz-popover w-full max-w-[400px] overflow-hidden rounded-[24px] p-6"
            >
              <div className="flex items-start gap-3">
                <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-rose-500/15 text-rose-500">
                  <AlertTriangle size={20} />
                </div>
                <div className="min-w-0 flex-1">
                  <h2 className="text-[17px] font-bold text-[#111111] dark:text-[#F5F5F7]">
                    Delete "{deleteTarget.name}"?
                  </h2>
                  <p className="mt-1 text-[12px] leading-relaxed text-[#6E6E73] dark:text-[#98989F]">
                    This permanently deletes this profile&apos;s isolated data and custom theme files:
                  </p>
                </div>
              </div>

              <div className="mt-4 rounded-xl border border-black/[0.06] bg-black/[0.03] p-3.5 text-[12px] text-[#111111] dark:border-white/[0.08] dark:bg-white/[0.04] dark:text-[#F5F5F7]">
                <div className="flex items-center justify-between py-0.5">
                  <span className="text-[#6E6E73] dark:text-[#98989F]">Playlists</span>
                  <span className="font-semibold tabular-nums">
                    {deleteTarget.stats?.playlistsCount ?? 0}
                  </span>
                </div>
                <div className="flex items-center justify-between py-0.5">
                  <span className="text-[#6E6E73] dark:text-[#98989F]">Liked tracks</span>
                  <span className="font-semibold tabular-nums">
                    {deleteTarget.stats?.favoritesCount ?? 0}
                  </span>
                </div>
                <div className="flex items-center justify-between py-0.5">
                  <span className="text-[#6E6E73] dark:text-[#98989F]">Completed plays</span>
                  <span className="font-semibold tabular-nums">
                    {deleteTarget.stats?.totalPlays ?? 0}
                  </span>
                </div>
              </div>

              {profiles.length <= 1 && (
                <p className="mt-3 text-[12px] font-medium text-amber-500">
                  You can&apos;t delete the last remaining profile.
                </p>
              )}

              <div className="mt-5 flex items-center justify-end gap-2.5">
                <button
                  type="button"
                  onClick={closeDeleteModal}
                  className="rounded-xl px-4 py-2 text-[13px] font-medium text-[#6E6E73] transition hover:bg-black/[0.05] hover:text-[#111111] dark:text-[#98989F] dark:hover:bg-white/[0.08] dark:hover:text-[#F5F5F7]"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  disabled={submitting || profiles.length <= 1}
                  onClick={() => void handleConfirmDelete()}
                  data-testid="profile-confirm-delete-btn"
                  className="rounded-xl bg-rose-500 px-4 py-2 text-[13px] font-semibold text-white transition hover:bg-rose-600 disabled:cursor-not-allowed disabled:opacity-45"
                >
                  {submitting ? 'Deleting…' : 'Delete Profile'}
                </button>
              </div>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>
    </>,
    document.body,
  );
};
