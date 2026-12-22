import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { BrowserWindow, dialog, ipcMain, nativeImage } from 'electron';
import {
  DEFAULT_PROFILE_ID,
  ProfilePreferencesSchema,
  createDefaultProfilePreferences,
  type CreateProfileRequest,
  type DesktopPreferences,
  type Profile,
  type ProfilePreferences,
  type UpdateProfileRequest,
} from '@kaijin-re-zero/shared';
import type { KaijinRuntime } from '../../kaijin/src/index';
import type { EngineHost } from './engineHost';
import { isValidProfileId, resolveProfilePaths, type AppPaths } from './paths';
import type { PreferencesStore } from './store';

const MAX_AVATAR_BYTES = 8 * 1024 * 1024; // 8 MB upload cap
const AVATAR_SIZE_PX = 256;

const PROFILE_PREF_KEYS: ReadonlyArray<keyof ProfilePreferences> = [
  'theme',
  'windowOpacity',
  'blurIntensity',
  'dynamicTintEnabled',
  'dynamicTintIntensity',
  'texturePreset',
  'textureIntensity',
  'customBackground',
  'crossfadeEnabled',
  'crossfadeDurationSec',
  'loudnessNormalization',
  'loudnessMode',
  'autoplayEnabled',
  'doubleClickAction',
  'startupPlaybackContext',
  'pauseOnDeviceChange',
  'speedFx',
];

const PROFILE_PREF_KEY_SET = new Set<string>(PROFILE_PREF_KEYS);

export function detectImageMagicBytes(buf: Buffer): { mime: string; ext: string } | null {
  if (buf.length < 12) return null;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return { mime: 'image/png', ext: 'png' };
  }
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { mime: 'image/jpeg', ext: 'jpg' };
  }
  if (
    buf[0] === 0x52 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x46 &&
    buf[8] === 0x57 &&
    buf[9] === 0x45 &&
    buf[10] === 0x42 &&
    buf[11] === 0x50
  ) {
    return { mime: 'image/webp', ext: 'webp' };
  }
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) {
    return { mime: 'image/gif', ext: 'gif' };
  }
  return null;
}

export function extractProfilePrefsFromDesktop(prefs: DesktopPreferences): ProfilePreferences {
  return ProfilePreferencesSchema.parse({
    theme: prefs.theme,
    windowOpacity: prefs.windowOpacity,
    blurIntensity: prefs.blurIntensity,
    dynamicTintEnabled: prefs.dynamicTintEnabled,
    dynamicTintIntensity: prefs.dynamicTintIntensity,
    texturePreset: prefs.texturePreset,
    textureIntensity: prefs.textureIntensity,
    customBackground: prefs.customBackground,
    crossfadeEnabled: prefs.crossfadeEnabled,
    crossfadeDurationSec: prefs.crossfadeDurationSec,
    loudnessNormalization: prefs.loudnessNormalization,
    loudnessMode: prefs.loudnessMode,
    autoplayEnabled: prefs.autoplayEnabled,
    doubleClickAction: prefs.doubleClickAction,
    startupPlaybackContext: prefs.startupPlaybackContext,
    pauseOnDeviceChange: prefs.pauseOnDeviceChange,
    speedFx: prefs.speedFx,
  });
}

export function mergeGlobalAndProfilePrefs(
  globalPrefs: DesktopPreferences,
  profilePrefs: ProfilePreferences | null,
): DesktopPreferences {
  if (!profilePrefs) return globalPrefs;
  return {
    ...globalPrefs,
    theme: profilePrefs.theme,
    windowOpacity: profilePrefs.windowOpacity,
    blurIntensity: profilePrefs.blurIntensity,
    dynamicTintEnabled: profilePrefs.dynamicTintEnabled,
    dynamicTintIntensity: profilePrefs.dynamicTintIntensity,
    texturePreset: profilePrefs.texturePreset,
    textureIntensity: profilePrefs.textureIntensity,
    customBackground: {
      ...profilePrefs.customBackground,
      extractedPalette: profilePrefs.customBackground.extractedPalette
        ? { ...profilePrefs.customBackground.extractedPalette }
        : null,
    },
    crossfadeEnabled: profilePrefs.crossfadeEnabled,
    crossfadeDurationSec: profilePrefs.crossfadeDurationSec,
    loudnessNormalization: profilePrefs.loudnessNormalization,
    loudnessMode: profilePrefs.loudnessMode,
    autoplayEnabled: profilePrefs.autoplayEnabled,
    doubleClickAction: profilePrefs.doubleClickAction,
    startupPlaybackContext: profilePrefs.startupPlaybackContext,
    pauseOnDeviceChange: profilePrefs.pauseOnDeviceChange,
    speedFx: { ...profilePrefs.speedFx },
  };
}

export function splitGlobalAndProfilePatch(patch: Partial<DesktopPreferences>): {
  globalPatch: Partial<DesktopPreferences>;
  profilePatch: Partial<ProfilePreferences>;
  hasProfileKeys: boolean;
  hasGlobalKeys: boolean;
} {
  const globalPatch: Record<string, unknown> = {};
  const profilePatch: Record<string, unknown> = {};
  let hasProfileKeys = false;
  let hasGlobalKeys = false;

  for (const [key, value] of Object.entries(patch ?? {})) {
    if (value === undefined) continue;
    if (PROFILE_PREF_KEY_SET.has(key)) {
      profilePatch[key] = value;
      hasProfileKeys = true;
    } else {
      globalPatch[key] = value;
      hasGlobalKeys = true;
    }
  }

  return {
    globalPatch: globalPatch as Partial<DesktopPreferences>,
    profilePatch: profilePatch as Partial<ProfilePreferences>,
    hasProfileKeys,
    hasGlobalKeys,
  };
}

let defaultProfileSeeded = false;

/**
 * Ensures the initial 'default' profile inherits existing `re-zero-prefs.json` visual/audio
 * settings and legacy `<userData>/backgrounds/bg-*` files once after upgrading to Migration v3.
 */
export function ensureDefaultProfileMigrated(
  runtime: KaijinRuntime | null,
  appPaths: AppPaths,
  prefsStore: PreferencesStore,
): void {
  if (!runtime || defaultProfileSeeded) return;
  defaultProfileSeeded = true;

  try {
    const existingDefault = runtime.profileRepo.getById(DEFAULT_PROFILE_ID);
    if (!existingDefault) return;

    const savedProfilePrefs = runtime.profileRepo.getPreferences(DEFAULT_PROFILE_ID);
    if (!savedProfilePrefs) {
      const legacyPrefs = prefsStore.get();
      runtime.profileRepo.savePreferences(
        DEFAULT_PROFILE_ID,
        extractProfilePrefsFromDesktop(legacyPrefs),
      );
    }

    // Copy any legacy custom background files into `<profilesDir>/default/backgrounds/`
    if (fs.existsSync(appPaths.backgroundsDir)) {
      const destBgDir = resolveProfilePaths(appPaths, DEFAULT_PROFILE_ID).backgroundsDir;
      const entries = fs.readdirSync(appPaths.backgroundsDir);
      const bgFiles = entries.filter((name) => /^bg-[a-f0-9]{8,40}\.(png|jpg|webp|gif)$/i.test(name));
      if (bgFiles.length > 0) {
        fs.mkdirSync(destBgDir, { recursive: true });
        for (const name of bgFiles) {
          const src = path.join(appPaths.backgroundsDir, name);
          const dst = path.join(destBgDir, name);
          if (!fs.existsSync(dst)) {
            fs.copyFileSync(src, dst);
          }
        }
      }
    }
  } catch {
    // Non-fatal migration helper
  }
}

export function getActiveProfileIdSafe(runtime: KaijinRuntime | null): string {
  try {
    const id = runtime?.getActiveProfileId();
    if (id && isValidProfileId(id)) return id;
  } catch {
    // Fallback
  }
  return DEFAULT_PROFILE_ID;
}

export function getActiveProfileBackgroundsDir(
  appPaths: AppPaths,
  runtime: KaijinRuntime | null,
): string {
  const pid = getActiveProfileIdSafe(runtime);
  return resolveProfilePaths(appPaths, pid).backgroundsDir;
}

export function getMergedActivePreferences(
  appPaths: AppPaths,
  prefsStore: PreferencesStore,
  engineHost: EngineHost | null,
): DesktopPreferences {
  const globalPrefs = prefsStore.get();
  const runtime = engineHost?.getRuntime() ?? null;
  if (runtime) {
    ensureDefaultProfileMigrated(runtime, appPaths, prefsStore);
    const activeId = getActiveProfileIdSafe(runtime);
    const profilePrefs = runtime.profileRepo.getPreferences(activeId);
    const merged = mergeGlobalAndProfilePrefs(globalPrefs, profilePrefs);
    const runtimeUrl = engineHost?.getRuntimeUrl();
    if (runtimeUrl?.port && runtimeUrl.bridgeUrl && runtimeUrl.bridgeUrl !== merged.bridgeUrl) {
      return {
        ...merged,
        bridgeUrl: runtimeUrl.bridgeUrl,
        bridgeToken: runtimeUrl.bridgeToken || merged.bridgeToken,
      };
    }
    return merged;
  }

  const runtimeUrl = engineHost?.getRuntimeUrl();
  if (runtimeUrl?.port && runtimeUrl.bridgeUrl && runtimeUrl.bridgeUrl !== globalPrefs.bridgeUrl) {
    return {
      ...globalPrefs,
      bridgeUrl: runtimeUrl.bridgeUrl,
      bridgeToken: runtimeUrl.bridgeToken || globalPrefs.bridgeToken,
    };
  }
  return globalPrefs;
}

export function saveSplitPreferences(
  patch: Partial<DesktopPreferences>,
  appPaths: AppPaths,
  prefsStore: PreferencesStore,
  engineHost: EngineHost | null,
): DesktopPreferences {
  const { globalPatch, profilePatch, hasGlobalKeys, hasProfileKeys } =
    splitGlobalAndProfilePatch(patch);
  const runtime = engineHost?.getRuntime() ?? null;

  if (runtime) {
    ensureDefaultProfileMigrated(runtime, appPaths, prefsStore);
  }

  if (hasGlobalKeys || !runtime) {
    prefsStore.set(runtime ? globalPatch : patch);
  }

  if (runtime && hasProfileKeys) {
    const activeId = getActiveProfileIdSafe(runtime);
    const current =
      runtime.profileRepo.getPreferences(activeId) ??
      extractProfilePrefsFromDesktop(prefsStore.get());
    const nextProfilePrefs = ProfilePreferencesSchema.parse({
      ...current,
      ...profilePatch,
      customBackground: profilePatch.customBackground
        ? {
            ...current.customBackground,
            ...profilePatch.customBackground,
          }
        : current.customBackground,
      speedFx: profilePatch.speedFx
        ? {
            ...current.speedFx,
            ...profilePatch.speedFx,
          }
        : current.speedFx,
    });
    runtime.profileRepo.savePreferences(activeId, nextProfilePrefs);
    // Keep global prefs file theme synced so startup splash uses last active profile's theme
    if (profilePatch.theme) {
      prefsStore.set({ theme: nextProfilePrefs.theme });
    }
  }

  return getMergedActivePreferences(appPaths, prefsStore, engineHost);
}

function processAvatarBuffer(rawBuffer: Buffer): {
  buffer: Buffer;
  ext: string;
  mime: string;
  dataUrl: string;
} | null {
  if (rawBuffer.length === 0 || rawBuffer.length > MAX_AVATAR_BYTES) return null;
  const magic = detectImageMagicBytes(rawBuffer);
  if (!magic) return null;

  let finalBuffer: Buffer = rawBuffer;
  let finalMime = magic.mime;
  let finalExt = magic.ext;

  if (magic.ext !== 'gif') {
    try {
      const img = nativeImage.createFromBuffer(rawBuffer);
      if (!img.isEmpty()) {
        const { width, height } = img.getSize();
        if (width > 0 && height > 0) {
          const side = Math.min(width, height);
          const x = Math.max(0, Math.floor((width - side) / 2));
          const y = Math.max(0, Math.floor((height - side) / 2));
          const cropped = img.crop({ x, y, width: side, height: side });
          const resized =
            side > AVATAR_SIZE_PX
              ? cropped.resize({ width: AVATAR_SIZE_PX, height: AVATAR_SIZE_PX, quality: 'good' })
              : cropped;
          if (!resized.isEmpty()) {
            if (magic.ext === 'png') {
              finalBuffer = resized.toPNG();
              finalMime = 'image/png';
              finalExt = 'png';
            } else {
              finalBuffer = resized.toJPEG(88);
              finalMime = 'image/jpeg';
              finalExt = 'jpg';
            }
          }
        }
      }
    } catch {
      // Fall back to validated raw bytes if nativeImage cannot decode WebP
    }
  }

  const dataUrl = `data:${finalMime};base64,${finalBuffer.toString('base64')}`;
  return { buffer: finalBuffer, ext: finalExt, mime: finalMime, dataUrl };
}

function decodeAvatarDataUrl(dataUrl: string): Buffer | null {
  const match = /^data:image\/(png|jpeg|jpg|webp|gif);base64,([A-Za-z0-9+/=]+)$/i.exec(
    dataUrl.trim(),
  );
  if (!match?.[2]) return null;
  try {
    const buf = Buffer.from(match[2], 'base64');
    if (buf.length === 0 || buf.length > MAX_AVATAR_BYTES) return null;
    return buf;
  } catch {
    return null;
  }
}

async function writeProfileAvatarFromDataUrl(
  appPaths: AppPaths,
  profileId: string,
  avatarDataUrl: string,
): Promise<string | null> {
  const raw = decodeAvatarDataUrl(avatarDataUrl);
  if (!raw) return null;
  const processed = processAvatarBuffer(raw);
  if (!processed) return null;

  const { rootDir } = resolveProfilePaths(appPaths, profileId);
  await fs.promises.mkdir(rootDir, { recursive: true });
  const hash = crypto.createHash('sha1').update(processed.buffer).digest('hex').slice(0, 12);
  const fileName = `avatar-${hash}.${processed.ext}`;
  await fs.promises.writeFile(path.join(rootDir, fileName), processed.buffer);

  // Clean up old avatar files in this profile folder
  try {
    const existing = await fs.promises.readdir(rootDir);
    for (const name of existing) {
      if (name !== fileName && name.startsWith('avatar-')) {
        await fs.promises.unlink(path.join(rootDir, name)).catch(() => {});
      }
    }
  } catch {
    // Non-critical cleanup
  }

  return fileName;
}

async function removeProfileAvatarFiles(appPaths: AppPaths, profileId: string): Promise<void> {
  try {
    const { rootDir } = resolveProfilePaths(appPaths, profileId);
    const existing = await fs.promises.readdir(rootDir).catch(() => [] as string[]);
    for (const name of existing) {
      if (name.startsWith('avatar-')) {
        await fs.promises.unlink(path.join(rootDir, name)).catch(() => {});
      }
    }
  } catch {
    // Ignore
  }
}

async function readProfileAvatarDataUrl(
  appPaths: AppPaths,
  profile: Profile,
): Promise<string | null> {
  if (!profile.avatarPath) return null;
  const safeName = path.basename(profile.avatarPath.trim());
  if (!/^avatar-[a-f0-9]{8,40}\.(png|jpg|webp|gif)$/i.test(safeName)) return null;
  try {
    const { rootDir } = resolveProfilePaths(appPaths, profile.id);
    const fullPath = path.join(rootDir, safeName);
    const stat = await fs.promises.stat(fullPath);
    if (!stat.isFile() || stat.size === 0 || stat.size > MAX_AVATAR_BYTES) return null;
    const buf = await fs.promises.readFile(fullPath);
    const magic = detectImageMagicBytes(buf);
    if (!magic) return null;
    return `data:${magic.mime};base64,${buf.toString('base64')}`;
  } catch {
    return null;
  }
}

async function hydrateProfilesWithAvatars(
  appPaths: AppPaths,
  profiles: Profile[],
): Promise<Profile[]> {
  return Promise.all(
    profiles.map(async (p) => ({
      ...p,
      avatarDataUrl: await readProfileAvatarDataUrl(appPaths, p),
    })),
  );
}

export interface RegisterProfileIpcDeps {
  appPaths: AppPaths;
  prefsStore: PreferencesStore;
  getEngineHost: () => EngineHost | null;
  getMainWindow: () => BrowserWindow | null;
  applyWindowMaterial: (win: BrowserWindow, prefs: DesktopPreferences) => void;
}

export function registerProfileIpcHandlers(deps: RegisterProfileIpcDeps): void {
  const { appPaths, prefsStore, getEngineHost, getMainWindow, applyWindowMaterial } = deps;

  ipcMain.handle('profiles:list', async () => {
    const runtime = getEngineHost()?.getRuntime() ?? null;
    if (!runtime) {
      return { profiles: [], activeProfileId: DEFAULT_PROFILE_ID };
    }
    ensureDefaultProfileMigrated(runtime, appPaths, prefsStore);
    const profiles = await hydrateProfilesWithAvatars(appPaths, runtime.profileRepo.list());
    return {
      profiles,
      activeProfileId: runtime.getActiveProfileId(),
    };
  });

  ipcMain.handle('profiles:pick-avatar', async () => {
    const win = getMainWindow();
    const targetWindow = win && !win.isDestroyed() ? win : undefined;
    const options: Electron.OpenDialogOptions = {
      title: 'Choose Profile Avatar',
      properties: ['openFile'],
      filters: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif'] }],
    };
    const result = targetWindow
      ? await dialog.showOpenDialog(targetWindow, options)
      : await dialog.showOpenDialog(options);

    if (result.canceled || result.filePaths.length === 0) {
      return { ok: false, canceled: true };
    }

    const sourcePath = result.filePaths[0];
    try {
      const stat = await fs.promises.stat(sourcePath);
      if (!stat.isFile()) {
        return { ok: false, error: 'Selected path is not a file.' };
      }
      if (stat.size === 0 || stat.size > MAX_AVATAR_BYTES) {
        return { ok: false, error: 'Avatar image must be between 1 byte and 8 MB.' };
      }
      const rawBuffer = await fs.promises.readFile(sourcePath);
      const processed = processAvatarBuffer(rawBuffer);
      if (!processed) {
        return {
          ok: false,
          error: 'Unsupported or invalid image file (PNG, JPEG, WebP, or GIF required).',
        };
      }
      return { ok: true, dataUrl: processed.dataUrl };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : 'Failed to load avatar image.',
      };
    }
  });

  ipcMain.handle('profiles:create', async (_event, input: CreateProfileRequest) => {
    const runtime = getEngineHost()?.getRuntime() ?? null;
    if (!runtime) {
      throw new Error('Audio engine runtime is not ready.');
    }
    ensureDefaultProfileMigrated(runtime, appPaths, prefsStore);

    const created = runtime.profileRepo.create({
      name: input.name,
      avatarColor: input.avatarColor,
      avatarPath: null,
      initialPreferences: createDefaultProfilePreferences(),
    });

    let finalProfile = created;
    if (input.avatarDataUrl) {
      const fileName = await writeProfileAvatarFromDataUrl(
        appPaths,
        created.id,
        input.avatarDataUrl,
      );
      if (fileName) {
        finalProfile = runtime.profileRepo.update(created.id, { avatarPath: fileName }) ?? created;
      }
    }

    const profiles = await hydrateProfilesWithAvatars(appPaths, runtime.profileRepo.list());
    const hydrated = profiles.find((p) => p.id === finalProfile.id) ?? finalProfile;
    return {
      profile: hydrated,
      profiles,
      activeProfileId: runtime.getActiveProfileId(),
    };
  });

  ipcMain.handle(
    'profiles:update',
    async (_event, id: string, patch: UpdateProfileRequest) => {
      const runtime = getEngineHost()?.getRuntime() ?? null;
      if (!runtime) {
        throw new Error('Audio engine runtime is not ready.');
      }
      ensureDefaultProfileMigrated(runtime, appPaths, prefsStore);

      let nextAvatarPath: string | null | undefined = undefined;
      if (patch.removeAvatar) {
        await removeProfileAvatarFiles(appPaths, id);
        nextAvatarPath = null;
      } else if (patch.avatarDataUrl) {
        const fileName = await writeProfileAvatarFromDataUrl(appPaths, id, patch.avatarDataUrl);
        if (fileName) {
          nextAvatarPath = fileName;
        }
      }

      const updated = runtime.profileRepo.update(id, {
        name: patch.name,
        avatarColor: patch.avatarColor,
        ...(nextAvatarPath !== undefined ? { avatarPath: nextAvatarPath } : {}),
      });
      if (!updated) {
        throw new Error(`Profile "${id}" not found.`);
      }

      const profiles = await hydrateProfilesWithAvatars(appPaths, runtime.profileRepo.list());
      const hydrated = profiles.find((p) => p.id === updated.id) ?? updated;
      return {
        profile: hydrated,
        profiles,
        activeProfileId: runtime.getActiveProfileId(),
      };
    },
  );

  ipcMain.handle('profiles:delete', async (_event, id: string) => {
    const runtime = getEngineHost()?.getRuntime() ?? null;
    if (!runtime) {
      throw new Error('Audio engine runtime is not ready.');
    }
    ensureDefaultProfileMigrated(runtime, appPaths, prefsStore);

    const res = runtime.profileRepo.delete(id);

    // Delete `<userData>/profiles/<profileId>/` from disk cleanly
    try {
      const { rootDir } = resolveProfilePaths(appPaths, id);
      await fs.promises.rm(rootDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors
    }

    if (res.deletedWasActive && res.nextActiveProfileId) {
      runtime.setActiveProfile(res.nextActiveProfileId);
    }

    const preferences = getMergedActivePreferences(appPaths, prefsStore, getEngineHost());
    const win = getMainWindow();
    if (win && !win.isDestroyed()) {
      applyWindowMaterial(win, preferences);
    }

    const profiles = await hydrateProfilesWithAvatars(appPaths, runtime.profileRepo.list());
    return {
      deleted: res.deleted,
      deletedWasActive: res.deletedWasActive,
      activeProfileId: runtime.getActiveProfileId(),
      profiles,
      preferences,
    };
  });

  ipcMain.handle('profiles:switch', async (_event, targetId: string) => {
    const runtime = getEngineHost()?.getRuntime() ?? null;
    if (!runtime) {
      throw new Error('Audio engine runtime is not ready.');
    }
    ensureDefaultProfileMigrated(runtime, appPaths, prefsStore);

    const { profile, activeProfileId } = runtime.setActiveProfile(targetId);
    const preferences = getMergedActivePreferences(appPaths, prefsStore, getEngineHost());
    // Sync active theme to global prefs so next cold launch splash matches last active profile
    prefsStore.set({ theme: preferences.theme });

    const win = getMainWindow();
    if (win && !win.isDestroyed()) {
      applyWindowMaterial(win, preferences);
    }

    const profiles = await hydrateProfilesWithAvatars(appPaths, runtime.profileRepo.list());
    const hydrated = profiles.find((p) => p.id === activeProfileId) ?? profile;
    return {
      profile: hydrated,
      profiles,
      activeProfileId,
      preferences,
    };
  });
}
