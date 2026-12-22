import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { AnimatePresence, motion } from 'framer-motion';
import { Check, Pencil, Plus, Users } from 'lucide-react';
import { useProfileStore } from '@/store/useProfileStore';
import { ProfileAvatar } from './ProfileAvatar';

interface ProfileQuickSwitcherProps {
  open: boolean;
  anchorRect: DOMRect | null;
  onClose: () => void;
}

const VIEWPORT_MARGIN = 12;

export const ProfileQuickSwitcher: React.FC<ProfileQuickSwitcherProps> = ({
  open,
  anchorRect,
  onClose,
}) => {
  const profiles = useProfileStore((s) => s.profiles);
  const activeProfileId = useProfileStore((s) => s.activeProfileId);
  const switching = useProfileStore((s) => s.switching);
  const switchProfile = useProfileStore((s) => s.switchProfile);
  const openCreateModal = useProfileStore((s) => s.openCreateModal);
  const openEditModal = useProfileStore((s) => s.openEditModal);
  const openPicker = useProfileStore((s) => s.openPicker);

  const menuRef = useRef<HTMLDivElement | null>(null);
  const [coords, setCoords] = useState<{ left: number; top: number }>({ left: 84, top: 16 });

  const activeProfile =
    profiles.find((p) => p.id === activeProfileId) ?? profiles[0] ?? null;
  const otherProfiles = profiles.filter((p) => p.id !== activeProfile?.id);

  // Clamp strictly within viewport bounds on open & resize
  useLayoutEffect(() => {
    if (!open || !anchorRect) return;
    const clamp = () => {
      const el = menuRef.current;
      const menuW = el?.offsetWidth || 268;
      const menuH = el?.offsetHeight || 280;
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const desiredLeft = anchorRect.right + 12;
      const desiredTop = anchorRect.top;
      const left = Math.max(
        VIEWPORT_MARGIN,
        Math.min(desiredLeft, vw - menuW - VIEWPORT_MARGIN),
      );
      const top = Math.max(
        VIEWPORT_MARGIN,
        Math.min(desiredTop, vh - menuH - VIEWPORT_MARGIN),
      );
      setCoords({ left, top });
    };
    clamp();
    window.addEventListener('resize', clamp);
    return () => window.removeEventListener('resize', clamp);
  }, [open, anchorRect, profiles.length]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        onClose();
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [open, onClose]);

  if (typeof document === 'undefined') return null;

  return createPortal(
    <AnimatePresence>
      {open && activeProfile && (
        <motion.div
          ref={menuRef}
          initial={{ opacity: 0, scale: 0.94, x: -6 }}
          animate={{ opacity: 1, scale: 1, x: 0 }}
          exit={{ opacity: 0, scale: 0.95, x: -4 }}
          transition={{ duration: 0.16, ease: [0.22, 1, 0.36, 1] }}
          style={{ left: `${coords.left}px`, top: `${coords.top}px` }}
          data-testid="profile-quick-switcher"
          role="menu"
          aria-label="Profile switcher"
          className="rz-popover fixed z-[115] w-[268px] overflow-hidden rounded-[20px] p-2 select-none"
        >
          {/* Active Profile Header */}
          <div className="flex items-center gap-3 rounded-xl bg-black/[0.035] px-2.5 py-2.5 dark:bg-white/[0.05]">
            <ProfileAvatar profile={activeProfile} size="sm" />
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1.5">
                <span className="truncate text-[13px] font-semibold text-[#111111] dark:text-[#F5F5F7]">
                  {activeProfile.name}
                </span>
                <Check size={12} className="shrink-0 text-sky-500" />
              </div>
              <p className="truncate text-[11px] text-[#6E6E73] dark:text-[#98989F]">
                Active profile
              </p>
            </div>
            <button
              type="button"
              onClick={() => {
                onClose();
                openEditModal(activeProfile);
              }}
              title="Edit Profile"
              aria-label="Edit active profile"
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-[#6E6E73] transition hover:bg-black/[0.07] hover:text-[#111111] dark:text-[#98989F] dark:hover:bg-white/[0.1] dark:hover:text-[#F5F5F7]"
            >
              <Pencil size={13} />
            </button>
          </div>

          {/* One-Click Other Profiles */}
          {otherProfiles.length > 0 && (
            <div className="mt-1.5 border-t border-black/[0.06] pt-1.5 dark:border-white/[0.08]">
              <p className="px-2.5 pb-1 text-[10px] font-semibold uppercase tracking-wider text-[#6E6E73] dark:text-[#98989F]">
                Switch to
              </p>
              <div className="rz-scroll max-h-[190px] overflow-y-auto">
                {otherProfiles.map((profile) => (
                  <button
                    key={profile.id}
                    type="button"
                    role="menuitem"
                    disabled={switching}
                    onClick={() => {
                      onClose();
                      void switchProfile(profile.id, { closePicker: true });
                    }}
                    data-testid={`quick-switch-${profile.id}`}
                    className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left transition hover:bg-black/[0.055] disabled:opacity-50 dark:hover:bg-white/[0.08]"
                  >
                    <ProfileAvatar profile={profile} size="xs" />
                    <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-[#111111] dark:text-[#F5F5F7]">
                      {profile.name}
                    </span>
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* Actions */}
          <div className="mt-1.5 border-t border-black/[0.06] pt-1.5 dark:border-white/[0.08]">
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                onClose();
                openCreateModal();
              }}
              data-testid="quick-switcher-add-btn"
              className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-[12.5px] font-medium text-[#111111] transition hover:bg-black/[0.055] dark:text-[#F5F5F7] dark:hover:bg-white/[0.08]"
            >
              <Plus size={15} className="text-[#6E6E73] dark:text-[#98989F]" />
              <span>Add Profile</span>
            </button>
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                onClose();
                openPicker(true);
              }}
              data-testid="quick-switcher-all-btn"
              className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-[12.5px] font-medium text-[#111111] transition hover:bg-black/[0.055] dark:text-[#F5F5F7] dark:hover:bg-white/[0.08]"
            >
              <Users size={15} className="text-[#6E6E73] dark:text-[#98989F]" />
              <span>Switch Profile (All Profiles)</span>
            </button>
          </div>
        </motion.div>
      )}
    </AnimatePresence>,
    document.body,
  );
};
