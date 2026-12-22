import { z } from 'zod';
import { DEFAULT_VOLUME, MAX_VOLUME, MIN_VOLUME } from '../constants.js';
import {
  CustomBackgroundConfigSchema,
  DoubleClickTrackActionSchema,
  LoudnessModeSchema,
  SpeedFxPrefsSchema,
  StartupPlaybackContextSchema,
  TexturePresetSchema,
  ThemeModeSchema,
} from './settings.js';

export const DEFAULT_PROFILE_ID = 'default';

export const PROFILE_AVATAR_COLORS = [
  '#38BDF8',
  '#818CF8',
  '#F472B6',
  '#34D399',
  '#FBBF24',
  '#FB7185',
  '#A78BFA',
  '#2DD4BF',
] as const;

export const ProfileSummaryCountsSchema = z.object({
  playlistsCount: z.number().int().nonnegative().default(0),
  favoritesCount: z.number().int().nonnegative().default(0),
  totalPlays: z.number().int().nonnegative().default(0),
  totalDurationMs: z.number().int().nonnegative().default(0),
});
export type ProfileSummaryCounts = z.infer<typeof ProfileSummaryCountsSchema>;

export const ProfileSchema = z.object({
  id: z.string().min(1).max(64),
  name: z.string().trim().min(1).max(32),
  avatarPath: z.string().nullable().default(null),
  avatarColor: z.string().regex(/^#[0-9a-fA-F]{6}$/).default(PROFILE_AVATAR_COLORS[0]),
  avatarDataUrl: z.string().nullable().optional(),
  createdAt: z.string(),
  lastUsedAt: z.string(),
  stats: ProfileSummaryCountsSchema.optional(),
});
export type Profile = z.infer<typeof ProfileSchema>;

export const CreateProfileRequestSchema = z.object({
  name: z.string().trim().min(1, 'Profile name is required').max(32, 'Name must be 32 characters or fewer'),
  avatarColor: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/)
    .optional(),
  avatarDataUrl: z.string().nullable().optional(),
});
export type CreateProfileRequest = z.infer<typeof CreateProfileRequestSchema>;

export const UpdateProfileRequestSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1, 'Profile name is required')
    .max(32, 'Name must be 32 characters or fewer')
    .optional(),
  avatarColor: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/)
    .optional(),
  avatarDataUrl: z.string().nullable().optional(),
  removeAvatar: z.boolean().optional(),
});
export type UpdateProfileRequest = z.infer<typeof UpdateProfileRequestSchema>;

export const ProfilePreferencesSchema = z.object({
  theme: ThemeModeSchema.default('glass-dark'),
  windowOpacity: z.number().int().min(55).max(100).default(88),
  blurIntensity: z.number().int().min(8).max(32).default(12),
  dynamicTintEnabled: z.boolean().default(true),
  dynamicTintIntensity: z.number().int().min(0).max(100).default(65),
  texturePreset: TexturePresetSchema.default('none'),
  textureIntensity: z.number().int().min(0).max(100).default(35),
  customBackground: CustomBackgroundConfigSchema.default({
    enabled: false,
    imageFileName: null,
    positionX: 50,
    positionY: 50,
    zoom: 100,
    blurPx: 0,
    dimPercent: 35,
    autoColorSync: true,
    accentOverride: null,
    surfaceOverride: null,
    textOverride: null,
    extractedPalette: null,
  }),
  crossfadeEnabled: z.boolean().default(false),
  crossfadeDurationSec: z.number().int().min(0).max(12).default(4),
  loudnessNormalization: z.boolean().default(false),
  loudnessMode: LoudnessModeSchema.default('normal'),
  autoplayEnabled: z.boolean().default(true),
  doubleClickAction: DoubleClickTrackActionSchema.default('play'),
  startupPlaybackContext: StartupPlaybackContextSchema.default('resume'),
  pauseOnDeviceChange: z.boolean().default(false),
  speedFx: SpeedFxPrefsSchema.default({
    speed: 1.0,
    pitchSemitones: 0,
    linkSpeedToPitch: false,
    keepAcrossTracks: true,
    reverbEnabled: false,
  }),
  defaultVolume: z.number().int().min(MIN_VOLUME).max(MAX_VOLUME).default(DEFAULT_VOLUME),
  smoothVolumeRamp: z.boolean().default(true),
});
export type ProfilePreferences = z.infer<typeof ProfilePreferencesSchema>;

export function createDefaultProfilePreferences(): ProfilePreferences {
  return ProfilePreferencesSchema.parse({});
}

export const SearchHistoryItemSchema = z.object({
  id: z.number().int().positive(),
  query: z.string().min(1),
  source: z.string().default('all'),
  searchedAt: z.string(),
});
export type SearchHistoryItem = z.infer<typeof SearchHistoryItemSchema>;

export const ProfilesListResponseSchema = z.object({
  profiles: z.array(ProfileSchema),
  activeProfileId: z.string().min(1),
});
export type ProfilesListResponse = z.infer<typeof ProfilesListResponseSchema>;
