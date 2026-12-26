import { z } from 'zod';
import { MAX_VOLUME, MIN_VOLUME } from '../constants.js';

export const AudioEngineStateSchema = z.enum([
  'ready',
  'fallback',
  'offline',
  'initializing',
]);
export type AudioEngineState = z.infer<typeof AudioEngineStateSchema>;

export const YtDlpSourceSchema = z.enum(['user', 'bundled', 'path', 'missing']);
export type YtDlpSource = z.infer<typeof YtDlpSourceSchema>;

export const SpotifyModeSchema = z.enum(['oauth', 'public']);
export type SpotifyMode = z.infer<typeof SpotifyModeSchema>;

export const AudioEngineStatusSchema = z.object({
  state: AudioEngineStateSchema,
  primaryEngine: z.literal('youtubei'),
  innertubeReady: z.boolean(),
  ytDlpReady: z.boolean(),
  ytDlpVersion: z.string().nullable(),
  ytDlpSource: YtDlpSourceSchema,
  ytDlpPath: z.string().nullable(),
  soundcloudReady: z.boolean(),
  spotifyMode: SpotifyModeSchema,
  proxyPort: z.number().int().positive().nullable(),
  activeYtDlpProcesses: z.number().int().nonnegative(),
});
export type AudioEngineStatus = z.infer<typeof AudioEngineStatusSchema>;

export const ThemeModeSchema = z.enum(['light', 'dark', 'glass-light', 'glass-dark']);
export type ThemeMode = z.infer<typeof ThemeModeSchema>;

export const EfficiencyModeSchema = z.enum(['off', 'on', 'auto']);
export type EfficiencyMode = z.infer<typeof EfficiencyModeSchema>;

export const TexturePresetSchema = z.enum([
  'none',
  'film-grain',
  'paper',
  'brushed-metal',
  'frosted-glass',
  'noise-gradient',
  'fabric',
  'topographic',
]);
export type TexturePreset = z.infer<typeof TexturePresetSchema>;

export const ExtractedPaletteSchema = z.object({
  accent: z.string(),
  accentStrong: z.string(),
  surfaceTint: z.string(),
  textPrimary: z.string(),
  textMuted: z.string(),
  contrastRatio: z.number().nonnegative(),
  isDark: z.boolean(),
});
export type ExtractedPalette = z.infer<typeof ExtractedPaletteSchema>;

export const CustomBackgroundConfigSchema = z.object({
  enabled: z.boolean().default(false),
  imageFileName: z.string().nullable().default(null),
  positionX: z.number().min(0).max(100).default(50),
  positionY: z.number().min(0).max(100).default(50),
  zoom: z.number().min(100).max(200).default(100),
  blurPx: z.number().min(0).max(32).default(0),
  dimPercent: z.number().min(0).max(85).default(35),
  autoColorSync: z.boolean().default(true),
  accentOverride: z.string().nullable().default(null),
  surfaceOverride: z.string().nullable().default(null),
  textOverride: z.string().nullable().default(null),
  extractedPalette: ExtractedPaletteSchema.nullable().default(null),
});
export type CustomBackgroundConfig = z.infer<typeof CustomBackgroundConfigSchema>;

export const LoudnessModeSchema = z.enum(['quiet', 'normal', 'loud']);
export type LoudnessMode = z.infer<typeof LoudnessModeSchema>;

export const DoubleClickTrackActionSchema = z.enum(['play', 'queue']);
export type DoubleClickTrackAction = z.infer<typeof DoubleClickTrackActionSchema>;

export const StartupPlaybackContextSchema = z.enum(['resume', 'empty']);
export type StartupPlaybackContext = z.infer<typeof StartupPlaybackContextSchema>;

export const CacheMaxSizeGbSchema = z.union([
  z.literal(1),
  z.literal(3),
  z.literal(10),
  z.null(),
]);
export type CacheMaxSizeGb = z.infer<typeof CacheMaxSizeGbSchema>;

export const SpeedFxPrefsSchema = z.object({
  speed: z.number().min(0.5).max(2.0).default(1.0),
  pitchSemitones: z.number().min(-12).max(12).default(0),
  linkSpeedToPitch: z.boolean().default(false),
  keepAcrossTracks: z.boolean().default(true),
  reverbEnabled: z.boolean().default(false),
});
export type SpeedFxPrefs = z.infer<typeof SpeedFxPrefsSchema>;

export const HotkeysConfigSchema = z.object({
  playPause: z.string().default('MediaPlayPause'),
  next: z.string().default('MediaNextTrack'),
  previous: z.string().default('MediaPreviousTrack'),
  stop: z.string().default('MediaStop'),
  miniPlayer: z.string().default('CommandOrControl+Shift+M'),
});
export type HotkeysConfig = z.infer<typeof HotkeysConfigSchema>;

export const BridgeSettingsSchema = z.object({
  bridgePort: z.number().int().positive(),
  musicDir: z.string(),
  defaultVolume: z.number().int().min(MIN_VOLUME).max(MAX_VOLUME),
  audioEngineReady: z.boolean().default(true),
  spotifyConfigured: z.boolean().default(false),
  loudnessNormalization: z.boolean().default(false),
  loudnessMode: LoudnessModeSchema.default('normal'),
  smoothVolumeRamp: z.boolean().default(true),
  lanRemoteEnabled: z.boolean().default(false),
});
export type BridgeSettings = z.infer<typeof BridgeSettingsSchema>;

export const DiscordRpcActivityTypeSchema = z.enum(['listening', 'playing']);
export type DiscordRpcActivityType = z.infer<typeof DiscordRpcActivityTypeSchema>;

export const DiscordRpcStatusStateSchema = z.enum([
  'connected',
  'discord-not-running',
  'missing-client-id',
  'disabled',
  'error',
]);
export type DiscordRpcStatusState = z.infer<typeof DiscordRpcStatusStateSchema>;

export const DiscordRpcStatusSchema = z.object({
  state: DiscordRpcStatusStateSchema,
  clientIdConfigured: z.boolean(),
  pipeIndex: z.number().int().min(0).max(9).nullable(),
  lastError: z.string().nullable(),
  activeTrackTitle: z.string().nullable(),
});
export type DiscordRpcStatus = z.infer<typeof DiscordRpcStatusSchema>;

export const DesktopPreferencesSchema = z.object({
  bridgeUrl: z.url(),
  bridgeToken: z.string(),
  theme: ThemeModeSchema,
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
  performanceMode: z.boolean().default(false),
  efficiencyMode: EfficiencyModeSchema.default('auto'),
  minimizeToTray: z.boolean().default(false),
  startMinimized: z.boolean().default(false),
  keepBackendRunning: z.boolean().default(false),
  alwaysShowProfilePicker: z.boolean().default(false),
  crossfadeEnabled: z.boolean().default(false),
  crossfadeDurationSec: z.number().int().min(0).max(12).default(4),
  audioOutputDeviceId: z.string().default('default'),
  loudnessNormalization: z.boolean().default(false),
  loudnessMode: LoudnessModeSchema.default('normal'),
  autoplayEnabled: z.boolean().default(true),
  doubleClickAction: DoubleClickTrackActionSchema.default('play'),
  startupPlaybackContext: StartupPlaybackContextSchema.default('resume'),
  pauseOnDeviceChange: z.boolean().default(false),
  autoGamingMode: z.boolean().default(true),
  maxCacheSizeGb: CacheMaxSizeGbSchema.default(3),
  showCachedInLibrary: z.boolean().default(false),
  speedFx: SpeedFxPrefsSchema.default({
    speed: 1.0,
    pitchSemitones: 0,
    linkSpeedToPitch: false,
    keepAcrossTracks: true,
    reverbEnabled: false,
  }),
  globalMediaKeysEnabled: z.boolean().default(true),
  hotkeys: HotkeysConfigSchema.default({
    playPause: 'MediaPlayPause',
    next: 'MediaNextTrack',
    previous: 'MediaPreviousTrack',
    stop: 'MediaStop',
    miniPlayer: 'CommandOrControl+Shift+M',
  }),
  discordRpcEnabled: z.boolean().default(false),
  discordRpcActivityType: DiscordRpcActivityTypeSchema.default('listening'),
  discordRpcShowTimestamps: z.boolean().default(true),
  discordRpcHideWhenPaused: z.boolean().default(false),
  discordRpcShowSourceButton: z.boolean().default(false),
  discordRpcClientId: z.string().nullable().default(null),
});
export type DesktopPreferences = z.infer<typeof DesktopPreferencesSchema>;

export const HealthStatusSchema = z.object({
  ok: z.boolean(),
  service: z.literal('kaijin'),
  version: z.string(),
  engineReady: z.boolean(),
  audioEngine: AudioEngineStatusSchema,
  authenticated: z.boolean(),
});
export type HealthStatus = z.infer<typeof HealthStatusSchema>;
