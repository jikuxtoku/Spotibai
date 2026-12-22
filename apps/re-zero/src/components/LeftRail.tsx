import React, { useRef, useState } from 'react';
import { motion } from 'framer-motion';
import { useProfileStore } from '@/store/useProfileStore';
import { useUiStore, type NavRoute } from '@/store/useUiStore';
import { BrandMark } from './BrandMark';
import { ProfileAvatar } from './ProfileAvatar';
import { ProfileQuickSwitcher } from './ProfileQuickSwitcher';
import {
  SolidHomeIcon,
  SolidLibraryIcon,
  SolidSearchIcon,
  SolidSettingsIcon,
} from './SolidIcons';

interface NavButtonProps {
  label: string;
  active: boolean;
  onClick: () => void;
  icon: React.ReactNode;
}

const NavButton: React.FC<NavButtonProps> = ({ label, active, onClick, icon }) => (
  <motion.button
    type="button"
    onClick={onClick}
    whileTap={{ scale: 0.93 }}
    title={label}
    aria-label={label}
    className={`group relative flex h-11 w-11 items-center justify-center rounded-2xl transition-colors duration-150 ${
      active
        ? 'text-white dark:text-[#111111]'
        : 'text-[#6E6E73] hover:bg-black/[0.05] hover:text-[#111111] dark:text-[#98989F] dark:hover:bg-white/[0.08] dark:hover:text-[#F5F5F7]'
    }`}
  >
    {active && (
      <motion.span
        layoutId="rz-nav-active-pill"
        transition={{ type: 'spring', stiffness: 460, damping: 34 }}
        className="absolute inset-0 rounded-2xl bg-[#111111] shadow-sm dark:bg-[#F5F5F7]"
      />
    )}
    <span className="relative z-10 flex items-center justify-center">{icon}</span>
    <span className="pointer-events-none absolute left-[calc(100%+12px)] z-40 whitespace-nowrap rounded-lg bg-[#111111] px-2.5 py-1 text-[11px] font-medium text-white opacity-0 shadow-md transition-opacity duration-150 group-hover:opacity-100 dark:bg-[#F5F5F7] dark:text-[#111111]">
      {label}
    </span>
  </motion.button>
);

export const LeftRail: React.FC = () => {
  const history = useUiStore((s) => s.history);
  const historyIndex = useUiStore((s) => s.historyIndex);
  const pushRoute = useUiStore((s) => s.pushRoute);
  const profiles = useProfileStore((s) => s.profiles);
  const activeProfileId = useProfileStore((s) => s.activeProfileId);

  const [switcherOpen, setSwitcherOpen] = useState(false);
  const [anchorRect, setAnchorRect] = useState<DOMRect | null>(null);
  const avatarBtnRef = useRef<HTMLButtonElement | null>(null);

  const activeProfile =
    profiles.find((p) => p.id === activeProfileId) ?? profiles[0] ?? null;
  const current: NavRoute = history[historyIndex] ?? { view: 'home' };

  const handleToggleSwitcher = () => {
    if (switcherOpen) {
      setSwitcherOpen(false);
      return;
    }
    if (avatarBtnRef.current) {
      setAnchorRect(avatarBtnRef.current.getBoundingClientRect());
    }
    setSwitcherOpen(true);
  };

  return (
    <aside className="rz-panel relative z-20 flex w-[68px] shrink-0 flex-col items-center justify-between rounded-[22px] py-4 select-none">
      {/* Top-Left Active Profile Avatar Quick Switcher */}
      <div className="flex flex-col items-center gap-6">
        <motion.button
          ref={avatarBtnRef}
          type="button"
          whileHover={{ scale: 1.05 }}
          whileTap={{ scale: 0.95 }}
          onClick={handleToggleSwitcher}
          data-testid="left-rail-profile-avatar"
          title={activeProfile ? `${activeProfile.name} — Switch profile` : 'Profiles'}
          aria-label={activeProfile ? `Profile: ${activeProfile.name}` : 'Switch profile'}
          aria-expanded={switcherOpen}
          aria-haspopup="menu"
          className="group relative rounded-xl p-0.5 outline-none focus-visible:ring-2 focus-visible:ring-sky-400/80"
        >
          {activeProfile ? (
            <ProfileAvatar
              profile={activeProfile}
              size="md"
              className="shadow-sm ring-1 ring-black/10 transition-shadow group-hover:shadow-md dark:ring-white/15"
            />
          ) : (
            <BrandMark size={40} />
          )}
          <span className="pointer-events-none absolute left-[calc(100%+12px)] top-1/2 z-40 -translate-y-1/2 whitespace-nowrap rounded-lg bg-[#111111] px-2.5 py-1 text-[11px] font-medium text-white opacity-0 shadow-md transition-opacity duration-150 group-hover:opacity-100 dark:bg-[#F5F5F7] dark:text-[#111111]">
            {activeProfile ? activeProfile.name : 'Spotibai'}
          </span>
        </motion.button>

        {/* Primary navigation */}
        <nav className="flex flex-col items-center gap-2" aria-label="Main navigation">
          <NavButton
            label="Home"
            active={current.view === 'home'}
            onClick={() => pushRoute({ view: 'home' })}
            icon={<SolidHomeIcon size={19} />}
          />
          <NavButton
            label="Search"
            active={current.view === 'search'}
            onClick={() => pushRoute({ view: 'search' })}
            icon={<SolidSearchIcon size={19} />}
          />
          <NavButton
            label="Library"
            active={current.view === 'library'}
            onClick={() => pushRoute({ view: 'library', tab: 'liked', playlistId: null })}
            icon={<SolidLibraryIcon size={19} />}
          />
        </nav>
      </div>

      {/* Bottom settings trigger */}
      <div className="flex flex-col items-center">
        <NavButton
          label="Settings"
          active={current.view === 'settings'}
          onClick={() => pushRoute({ view: 'settings' })}
          icon={<SolidSettingsIcon size={19} />}
        />
      </div>

      <ProfileQuickSwitcher
        open={switcherOpen}
        anchorRect={anchorRect}
        onClose={() => setSwitcherOpen(false)}
      />
    </aside>
  );
};
