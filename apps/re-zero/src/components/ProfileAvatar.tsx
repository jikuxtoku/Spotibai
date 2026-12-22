import React from 'react';
import { PROFILE_AVATAR_COLORS, type Profile } from '@kaijin-re-zero/shared';

export type ProfileAvatarSize = 'xs' | 'sm' | 'md' | 'lg' | 'xl';

const SIZE_MAP: Record<ProfileAvatarSize, { box: string; text: string; radius: string }> = {
  xs: { box: 'h-7 w-7', text: 'text-[11px]', radius: 'rounded-lg' },
  sm: { box: 'h-9 w-9', text: 'text-[13px]', radius: 'rounded-xl' },
  md: { box: 'h-10 w-10', text: 'text-[14px]', radius: 'rounded-xl' },
  lg: { box: 'h-20 w-20', text: 'text-[26px]', radius: 'rounded-[22px]' },
  xl: { box: 'h-[104px] w-[104px]', text: 'text-[34px]', radius: 'rounded-[26px]' },
};

export function getProfileInitials(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return 'U';
  if (words.length === 1) return words[0]!.slice(0, 2).toUpperCase();
  return `${words[0]![0] ?? ''}${words[1]![0] ?? ''}`.toUpperCase();
}

function getRelativeLuminance(hex: string): number {
  const clean = hex.replace('#', '');
  if (clean.length !== 6) return 0.5;
  const r = Number.parseInt(clean.slice(0, 2), 16) / 255;
  const g = Number.parseInt(clean.slice(2, 4), 16) / 255;
  const b = Number.parseInt(clean.slice(4, 6), 16) / 255;
  const lin = (c: number) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

interface ProfileAvatarProps {
  profile?: Pick<Profile, 'name' | 'avatarColor' | 'avatarDataUrl'> | null;
  name?: string;
  avatarColor?: string;
  avatarDataUrl?: string | null;
  size?: ProfileAvatarSize;
  className?: string;
}

export const ProfileAvatar: React.FC<ProfileAvatarProps> = ({
  profile,
  name,
  avatarColor,
  avatarDataUrl,
  size = 'md',
  className = '',
}) => {
  const displayName = name ?? profile?.name ?? 'Default';
  const color = avatarColor ?? profile?.avatarColor ?? PROFILE_AVATAR_COLORS[0];
  const src = avatarDataUrl !== undefined ? avatarDataUrl : (profile?.avatarDataUrl ?? null);
  const spec = SIZE_MAP[size];
  const darkText = getRelativeLuminance(color) > 0.45;
  const initials = getProfileInitials(displayName);

  return (
    <div
      className={`relative shrink-0 overflow-hidden select-none ${spec.box} ${spec.radius} ${className}`}
      style={
        src
          ? undefined
          : {
              background: `linear-gradient(145deg, ${color} 0%, color-mix(in srgb, ${color} 68%, #09090b) 100%)`,
            }
      }
    >
      {src ? (
        <img
          src={src}
          alt={displayName}
          draggable={false}
          className="h-full w-full object-cover"
        />
      ) : (
        <div
          className={`flex h-full w-full items-center justify-center font-bold tracking-tight ${spec.text} ${
            darkText ? 'text-[#0B0B0E]' : 'text-white'
          }`}
        >
          {initials}
        </div>
      )}
      <span
        aria-hidden="true"
        className={`pointer-events-none absolute inset-0 ring-1 ring-inset ring-white/20 ${spec.radius}`}
      />
    </div>
  );
};
