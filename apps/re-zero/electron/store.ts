import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { app } from 'electron';
import type {
  CacheMaxSizeGb,
  CustomBackgroundConfig,
  DesktopPreferences,
  DoubleClickTrackAction,
  EfficiencyMode,
  ExtractedPalette,
  HotkeysConfig,
  LoudnessMode,
  SpeedFxPrefs,
  StartupPlaybackContext,
  TexturePreset,
  ThemeMode,
} from '@kaijin-re-zero/shared';

const DEFAULT_BRIDGE_PORT = 4789;
const PREFS_FILENAME = 're-zero-prefs.json';

const VALID_THEMES: ReadonlySet<ThemeMode> = new Set([
  'light',
  'dark',
  'glass-light',
  'glass-dark',
]);

const VALID_LOUDNESS_MODES: ReadonlySet<LoudnessMode> = new Set(['quiet', 'normal', 'loud']);
const VALID_EFFICIENCY_MODES: ReadonlySet<EfficiencyMode> = new Set(['off', 'on', 'auto']);

const VALID_TEXTURES: ReadonlySet<TexturePreset> = new Set([
  'none',
  'film-grain',
  'paper',
  'brushed-metal',
  'frosted-glass',
  'noise-gradient',
  'fabric',
  'topographic',
]);

export const DEFAULT_CUSTOM_BACKGROUND: CustomBackgroundConfig = {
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
};

export const DEFAULT_HOTKEYS: HotkeysConfig = {
  playPause: 'MediaPlayPause',
  next: 'MediaNextTrack',
  previous: 'MediaPreviousTrack',
  stop: 'MediaStop',
  miniPlayer: 'CommandOrControl+Shift+M',
};

interface LocalEnvHints {
  bridgePort?: number;
  bridgeToken?: string;
}

function parseSimpleEnv(content: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIndex = line.indexOf('=');
    if (eqIndex <= 0) continue;
    const key = line.slice(0, eqIndex).trim();
    let val = line.slice(eqIndex + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    if (key) {
      result[key] = val;
    }
  }
  return result;
}

function discoverLocalEnvHints(): LocalEnvHints {
  const exeDir = path.dirname(app.getPath('exe'));
  const candidates = Array.from(
    new Set([
      path.resolve(exeDir, '..', '..', '.env'),
      path.join(process.cwd(), '.env'),
      path.resolve(process.cwd(), '..', '.env'),
      path.resolve(process.cwd(), '..', '..', '.env'),
      path.resolve(__dirname, '..', '..', '..', '.env'),
    ]),
  );

  for (const candidate of candidates) {
    try {
      if (!fs.existsSync(candidate) || !fs.statSync(candidate).isFile()) {
        continue;
      }
      const parsed = parseSimpleEnv(fs.readFileSync(candidate, 'utf8'));
      const token = parsed.BRIDGE_TOKEN?.trim();
      const portNum = parsed.BRIDGE_PORT ? Number.parseInt(parsed.BRIDGE_PORT, 10) : NaN;
      if (token || (Number.isInteger(portNum) && portNum > 0 && portNum <= 65535)) {
        return {
          bridgeToken: token || undefined,
          bridgePort:
            Number.isInteger(portNum) && portNum > 0 && portNum <= 65535 ? portNum : undefined,
        };
      }
    } catch {
      // Ignore unreadable directories/files
    }
  }

  return {};
}

function normalizeBridgeUrl(raw: unknown, fallbackPort: number): string {
  if (typeof raw === 'string' && raw.trim().length > 0) {
    try {
      const url = new URL(raw.trim());
      if (url.protocol === 'http:' || url.protocol === 'https:') {
        return url.toString().replace(/\/+$/, '');
      }
    } catch {
      // fall through to default
    }
  }
  return `http://127.0.0.1:${fallbackPort}`;
}

function normalizeTheme(raw: unknown): ThemeMode {
  if (typeof raw === 'string' && VALID_THEMES.has(raw as ThemeMode)) {
    return raw as ThemeMode;
  }
  return 'glass-dark';
}

function normalizeLoudnessMode(raw: unknown): LoudnessMode {
  if (typeof raw === 'string' && VALID_LOUDNESS_MODES.has(raw as LoudnessMode)) {
    return raw as LoudnessMode;
  }
  return 'normal';
}

function normalizeEfficiencyMode(raw: unknown, legacyPerformanceMode = false): EfficiencyMode {
  if (typeof raw === 'string' && VALID_EFFICIENCY_MODES.has(raw as EfficiencyMode)) {
    return raw as EfficiencyMode;
  }
  return legacyPerformanceMode ? 'on' : 'auto';
}

function normalizeAudioOutputDeviceId(raw: unknown, fallback = 'default'): string {
  if (typeof raw === 'string' && raw.trim().length > 0) {
    return raw.trim();
  }
  return fallback;
}

function clampInt(raw: unknown, min: number, max: number, fallback: number): number {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    const rounded = Math.round(raw);
    return Math.min(max, Math.max(min, rounded));
  }
  return fallback;
}

function normalizeHotkeys(raw: unknown, base: HotkeysConfig = DEFAULT_HOTKEYS): HotkeysConfig {
  if (!raw || typeof raw !== 'object') {
    return { ...base };
  }
  const src = raw as Partial<Record<keyof HotkeysConfig, unknown>>;
  return {
    playPause: typeof src.playPause === 'string' ? src.playPause.trim() : base.playPause,
    next: typeof src.next === 'string' ? src.next.trim() : base.next,
    previous: typeof src.previous === 'string' ? src.previous.trim() : base.previous,
    stop: typeof src.stop === 'string' ? src.stop.trim() : base.stop,
    miniPlayer: typeof src.miniPlayer === 'string' ? src.miniPlayer.trim() : base.miniPlayer,
  };
}

const DEFAULT_SPEED_FX: SpeedFxPrefs = {
  speed: 1.0,
  pitchSemitones: 0,
  linkSpeedToPitch: false,
  keepAcrossTracks: true,
  reverbEnabled: false,
};

function normalizeDoubleClickAction(raw: unknown): DoubleClickTrackAction {
  return raw === 'queue' ? 'queue' : 'play';
}

function normalizeStartupContext(raw: unknown): StartupPlaybackContext {
  return raw === 'empty' ? 'empty' : 'resume';
}

function normalizeCacheMaxSizeGb(raw: unknown): CacheMaxSizeGb {
  if (raw === null) return null;
  if (raw === 1 || raw === 3 || raw === 10) return raw;
  return 3;
}

function normalizeSpeedFx(raw: unknown, base: SpeedFxPrefs = DEFAULT_SPEED_FX): SpeedFxPrefs {
  if (!raw || typeof raw !== 'object') return { ...base };
  const src = raw as Partial<Record<keyof SpeedFxPrefs, unknown>>;
  const rawSpeed =
    typeof src.speed === 'number' && Number.isFinite(src.speed) ? src.speed : base.speed;
  const rawPitch =
    typeof src.pitchSemitones === 'number' && Number.isFinite(src.pitchSemitones)
      ? src.pitchSemitones
      : base.pitchSemitones;
  return {
    speed: Math.round(Math.max(0.5, Math.min(2.0, rawSpeed)) * 100) / 100,
    pitchSemitones: Math.round(Math.max(-12, Math.min(12, rawPitch)) * 10) / 10,
    linkSpeedToPitch:
      typeof src.linkSpeedToPitch === 'boolean' ? src.linkSpeedToPitch : base.linkSpeedToPitch,
    keepAcrossTracks:
      typeof src.keepAcrossTracks === 'boolean' ? src.keepAcrossTracks : base.keepAcrossTracks,
    reverbEnabled:
      typeof src.reverbEnabled === 'boolean' ? src.reverbEnabled : base.reverbEnabled,
  };
}

function normalizeTexturePreset(raw: unknown): TexturePreset {
  if (typeof raw === 'string' && VALID_TEXTURES.has(raw as TexturePreset)) {
    return raw as TexturePreset;
  }
  return 'none';
}

function normalizeOptionalHex(raw: unknown, fallback: string | null): string | null {
  if (raw === null) return null;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (/^#[0-9a-fA-F]{6}$/.test(trimmed)) return trimmed;
    if (trimmed === '') return null;
  }
  return fallback;
}

function normalizeExtractedPalette(raw: unknown): ExtractedPalette | null {
  if (!raw || typeof raw !== 'object') return null;
  const src = raw as Partial<Record<keyof ExtractedPalette, unknown>>;
  if (
    typeof src.accent !== 'string' ||
    typeof src.accentStrong !== 'string' ||
    typeof src.surfaceTint !== 'string' ||
    typeof src.textPrimary !== 'string' ||
    typeof src.textMuted !== 'string' ||
    typeof src.contrastRatio !== 'number' ||
    !Number.isFinite(src.contrastRatio) ||
    typeof src.isDark !== 'boolean'
  ) {
    return null;
  }
  return {
    accent: src.accent,
    accentStrong: src.accentStrong,
    surfaceTint: src.surfaceTint,
    textPrimary: src.textPrimary,
    textMuted: src.textMuted,
    contrastRatio: Math.max(0, src.contrastRatio),
    isDark: src.isDark,
  };
}

function normalizeCustomBackground(
  raw: unknown,
  base: CustomBackgroundConfig = DEFAULT_CUSTOM_BACKGROUND,
): CustomBackgroundConfig {
  if (!raw || typeof raw !== 'object') {
    return {
      ...base,
      extractedPalette: base.extractedPalette ? { ...base.extractedPalette } : null,
    };
  }
  const src = raw as Partial<Record<keyof CustomBackgroundConfig, unknown>>;
  const fileName =
    src.imageFileName === null
      ? null
      : typeof src.imageFileName === 'string' && src.imageFileName.trim().length > 0
        ? path.basename(src.imageFileName.trim())
        : base.imageFileName;

  return {
    enabled: typeof src.enabled === 'boolean' ? src.enabled : base.enabled,
    imageFileName: fileName,
    positionX: clampInt(src.positionX, 0, 100, base.positionX),
    positionY: clampInt(src.positionY, 0, 100, base.positionY),
    zoom: clampInt(src.zoom, 100, 200, base.zoom),
    blurPx: clampInt(src.blurPx, 0, 32, base.blurPx),
    dimPercent: clampInt(src.dimPercent, 0, 85, base.dimPercent),
    autoColorSync:
      typeof src.autoColorSync === 'boolean' ? src.autoColorSync : base.autoColorSync,
    accentOverride:
      src.accentOverride !== undefined
        ? normalizeOptionalHex(src.accentOverride, base.accentOverride)
        : base.accentOverride,
    surfaceOverride:
      src.surfaceOverride !== undefined
        ? normalizeOptionalHex(src.surfaceOverride, base.surfaceOverride)
        : base.surfaceOverride,
    textOverride:
      src.textOverride !== undefined
        ? normalizeOptionalHex(src.textOverride, base.textOverride)
        : base.textOverride,
    extractedPalette:
      src.extractedPalette !== undefined
        ? normalizeExtractedPalette(src.extractedPalette)
        : base.extractedPalette
          ? { ...base.extractedPalette }
          : null,
  };
}

function clonePrefs(prefs: DesktopPreferences): DesktopPreferences {
  return {
    ...prefs,
    hotkeys: { ...prefs.hotkeys },
    speedFx: { ...prefs.speedFx },
    customBackground: {
      ...prefs.customBackground,
      extractedPalette: prefs.customBackground.extractedPalette
        ? { ...prefs.customBackground.extractedPalette }
        : null,
    },
  };
}

export class PreferencesStore {
  private readonly filePath: string;
  private cache: DesktopPreferences | null = null;

  constructor(filePath?: string) {
    this.filePath = filePath || path.join(app.getPath('userData'), PREFS_FILENAME);
  }

  get(): DesktopPreferences {
    if (this.cache) {
      return clonePrefs(this.cache);
    }

    const envHints = discoverLocalEnvHints();
    const defaultPort = envHints.bridgePort ?? DEFAULT_BRIDGE_PORT;
    let stored: Partial<DesktopPreferences> = {};

    try {
      if (fs.existsSync(this.filePath)) {
        const raw = JSON.parse(fs.readFileSync(this.filePath, 'utf8')) as unknown;
        if (raw && typeof raw === 'object') {
          stored = raw as Partial<DesktopPreferences>;
        }
      }
    } catch {
      stored = {};
    }

    const storedToken = typeof stored.bridgeToken === 'string' ? stored.bridgeToken.trim() : '';
    const resolvedToken =
      storedToken || envHints.bridgeToken || crypto.randomBytes(32).toString('hex');
    const resolvedUrl = normalizeBridgeUrl(stored.bridgeUrl, defaultPort);

    const prefs: DesktopPreferences = {
      bridgeUrl: resolvedUrl,
      bridgeToken: resolvedToken,
      theme: normalizeTheme(stored.theme),
      windowOpacity: clampInt(stored.windowOpacity, 55, 100, 88),
      blurIntensity: clampInt(stored.blurIntensity, 8, 16, 12),
      dynamicTintEnabled:
        typeof stored.dynamicTintEnabled === 'boolean' ? stored.dynamicTintEnabled : true,
      dynamicTintIntensity: clampInt(stored.dynamicTintIntensity, 0, 100, 65),
      texturePreset: normalizeTexturePreset(stored.texturePreset),
      textureIntensity: clampInt(stored.textureIntensity, 0, 100, 35),
      customBackground: normalizeCustomBackground(stored.customBackground, DEFAULT_CUSTOM_BACKGROUND),
      performanceMode:
        typeof stored.performanceMode === 'boolean' ? stored.performanceMode : false,
      efficiencyMode: normalizeEfficiencyMode(
        stored.efficiencyMode,
        typeof stored.performanceMode === 'boolean' ? stored.performanceMode : false,
      ),
      minimizeToTray: typeof stored.minimizeToTray === 'boolean' ? stored.minimizeToTray : false,
      startMinimized: typeof stored.startMinimized === 'boolean' ? stored.startMinimized : false,
      keepBackendRunning:
        typeof stored.keepBackendRunning === 'boolean' ? stored.keepBackendRunning : false,
      alwaysShowProfilePicker:
        typeof stored.alwaysShowProfilePicker === 'boolean'
          ? stored.alwaysShowProfilePicker
          : false,
      crossfadeEnabled:
        typeof stored.crossfadeEnabled === 'boolean' ? stored.crossfadeEnabled : false,
      crossfadeDurationSec: clampInt(stored.crossfadeDurationSec, 0, 12, 4),
      audioOutputDeviceId: normalizeAudioOutputDeviceId(stored.audioOutputDeviceId, 'default'),
      loudnessNormalization:
        typeof stored.loudnessNormalization === 'boolean' ? stored.loudnessNormalization : false,
      loudnessMode: normalizeLoudnessMode(stored.loudnessMode),
      autoplayEnabled:
        typeof stored.autoplayEnabled === 'boolean' ? stored.autoplayEnabled : true,
      doubleClickAction: normalizeDoubleClickAction(stored.doubleClickAction),
      startupPlaybackContext: normalizeStartupContext(stored.startupPlaybackContext),
      pauseOnDeviceChange:
        typeof stored.pauseOnDeviceChange === 'boolean' ? stored.pauseOnDeviceChange : false,
      autoGamingMode:
        typeof stored.autoGamingMode === 'boolean' ? stored.autoGamingMode : true,
      maxCacheSizeGb:
        stored.maxCacheSizeGb !== undefined
          ? normalizeCacheMaxSizeGb(stored.maxCacheSizeGb)
          : 3,
      showCachedInLibrary:
        typeof stored.showCachedInLibrary === 'boolean' ? stored.showCachedInLibrary : false,
      speedFx: normalizeSpeedFx(stored.speedFx, DEFAULT_SPEED_FX),
      globalMediaKeysEnabled:
        typeof stored.globalMediaKeysEnabled === 'boolean' ? stored.globalMediaKeysEnabled : true,
      hotkeys: normalizeHotkeys(stored.hotkeys, DEFAULT_HOTKEYS),
    };

    this.cache = prefs;

    if (!fs.existsSync(this.filePath) || (!storedToken && Boolean(resolvedToken))) {
      this.writeToDisk(prefs);
    }

    return clonePrefs(prefs);
  }

  set(patch: Partial<DesktopPreferences>): DesktopPreferences {
    const current = this.get();
    const next: DesktopPreferences = {
      bridgeUrl:
        patch.bridgeUrl !== undefined
          ? normalizeBridgeUrl(patch.bridgeUrl, DEFAULT_BRIDGE_PORT)
          : current.bridgeUrl,
      bridgeToken:
        typeof patch.bridgeToken === 'string' ? patch.bridgeToken.trim() : current.bridgeToken,
      theme: patch.theme !== undefined ? normalizeTheme(patch.theme) : current.theme,
      windowOpacity:
        patch.windowOpacity !== undefined
          ? clampInt(patch.windowOpacity, 55, 100, current.windowOpacity)
          : current.windowOpacity,
      blurIntensity:
        patch.blurIntensity !== undefined
          ? clampInt(patch.blurIntensity, 8, 16, current.blurIntensity)
          : current.blurIntensity,
      dynamicTintEnabled:
        typeof patch.dynamicTintEnabled === 'boolean'
          ? patch.dynamicTintEnabled
          : current.dynamicTintEnabled,
      dynamicTintIntensity:
        patch.dynamicTintIntensity !== undefined
          ? clampInt(patch.dynamicTintIntensity, 0, 100, current.dynamicTintIntensity)
          : current.dynamicTintIntensity,
      texturePreset:
        patch.texturePreset !== undefined
          ? normalizeTexturePreset(patch.texturePreset)
          : current.texturePreset,
      textureIntensity:
        patch.textureIntensity !== undefined
          ? clampInt(patch.textureIntensity, 0, 100, current.textureIntensity)
          : current.textureIntensity,
      customBackground:
        patch.customBackground !== undefined
          ? normalizeCustomBackground(patch.customBackground, current.customBackground)
          : {
              ...current.customBackground,
              extractedPalette: current.customBackground.extractedPalette
                ? { ...current.customBackground.extractedPalette }
                : null,
            },
      performanceMode:
        patch.performanceMode !== undefined
          ? Boolean(patch.performanceMode)
          : patch.efficiencyMode !== undefined
            ? normalizeEfficiencyMode(patch.efficiencyMode) === 'on'
            : current.performanceMode,
      efficiencyMode:
        patch.efficiencyMode !== undefined
          ? normalizeEfficiencyMode(patch.efficiencyMode)
          : patch.performanceMode !== undefined
            ? patch.performanceMode
              ? 'on'
              : current.efficiencyMode === 'on'
                ? 'off'
                : current.efficiencyMode
            : current.efficiencyMode,
      minimizeToTray:
        typeof patch.minimizeToTray === 'boolean'
          ? patch.minimizeToTray
          : current.minimizeToTray,
      startMinimized:
        typeof patch.startMinimized === 'boolean'
          ? patch.startMinimized
          : current.startMinimized,
      keepBackendRunning:
        typeof patch.keepBackendRunning === 'boolean'
          ? patch.keepBackendRunning
          : current.keepBackendRunning,
      alwaysShowProfilePicker:
        typeof patch.alwaysShowProfilePicker === 'boolean'
          ? patch.alwaysShowProfilePicker
          : current.alwaysShowProfilePicker,
      crossfadeEnabled:
        typeof patch.crossfadeEnabled === 'boolean'
          ? patch.crossfadeEnabled
          : current.crossfadeEnabled,
      crossfadeDurationSec:
        patch.crossfadeDurationSec !== undefined
          ? clampInt(patch.crossfadeDurationSec, 0, 12, current.crossfadeDurationSec)
          : current.crossfadeDurationSec,
      audioOutputDeviceId:
        patch.audioOutputDeviceId !== undefined
          ? normalizeAudioOutputDeviceId(patch.audioOutputDeviceId, 'default')
          : current.audioOutputDeviceId,
      loudnessNormalization:
        typeof patch.loudnessNormalization === 'boolean'
          ? patch.loudnessNormalization
          : current.loudnessNormalization,
      loudnessMode:
        patch.loudnessMode !== undefined
          ? normalizeLoudnessMode(patch.loudnessMode)
          : current.loudnessMode,
      autoplayEnabled:
        typeof patch.autoplayEnabled === 'boolean'
          ? patch.autoplayEnabled
          : current.autoplayEnabled,
      doubleClickAction:
        patch.doubleClickAction !== undefined
          ? normalizeDoubleClickAction(patch.doubleClickAction)
          : current.doubleClickAction,
      startupPlaybackContext:
        patch.startupPlaybackContext !== undefined
          ? normalizeStartupContext(patch.startupPlaybackContext)
          : current.startupPlaybackContext,
      pauseOnDeviceChange:
        typeof patch.pauseOnDeviceChange === 'boolean'
          ? patch.pauseOnDeviceChange
          : current.pauseOnDeviceChange,
      autoGamingMode:
        typeof patch.autoGamingMode === 'boolean'
          ? patch.autoGamingMode
          : current.autoGamingMode,
      maxCacheSizeGb:
        patch.maxCacheSizeGb !== undefined
          ? normalizeCacheMaxSizeGb(patch.maxCacheSizeGb)
          : current.maxCacheSizeGb,
      showCachedInLibrary:
        typeof patch.showCachedInLibrary === 'boolean'
          ? patch.showCachedInLibrary
          : current.showCachedInLibrary,
      speedFx:
        patch.speedFx !== undefined
          ? normalizeSpeedFx(patch.speedFx, current.speedFx)
          : { ...current.speedFx },
      globalMediaKeysEnabled:
        typeof patch.globalMediaKeysEnabled === 'boolean'
          ? patch.globalMediaKeysEnabled
          : current.globalMediaKeysEnabled,
      hotkeys:
        patch.hotkeys !== undefined
          ? normalizeHotkeys(patch.hotkeys, current.hotkeys)
          : { ...current.hotkeys },
    };

    this.cache = next;
    this.writeToDisk(next);
    return clonePrefs(next);
  }

  private writeToDisk(prefs: DesktopPreferences): void {
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      fs.writeFileSync(this.filePath, `${JSON.stringify(prefs, null, 2)}\n`, 'utf8');
    } catch {
      // Ignore write failures in restricted environments
    }
  }
}
