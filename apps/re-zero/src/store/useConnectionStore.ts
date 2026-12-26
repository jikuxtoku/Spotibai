import { create } from 'zustand';
import {
  DEFAULT_BRIDGE_URL,
  type AudioEngineStatus,
  type BridgeSettings,
  type DesktopPreferences,
  type HealthStatus,
  type PatchSettingsRequest,
  type RemoteStatus,
} from '@kaijin-re-zero/shared';
import { apiClient } from '@/lib/apiClient';
import { bakeCustomBackground } from '@/lib/backgroundBaker';
import { localAudioEngine } from '@/lib/localAudioEngine';
import { socketClient } from '@/lib/socketClient';
import { useLibraryStore } from './useLibraryStore';
import { usePlayerStore } from './usePlayerStore';
import { isDarkTheme, useUiStore } from './useUiStore';

export type ConnectionStatus = 'disconnected' | 'connecting' | 'connected' | 'unauthorized';

const LOCAL_PREFS_STORAGE_KEY = 're-zero-desktop-prefs';

export const DEFAULT_CUSTOM_BACKGROUND: DesktopPreferences['customBackground'] = {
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

export const DEFAULT_PREFS: DesktopPreferences = {
  bridgeUrl: DEFAULT_BRIDGE_URL,
  bridgeToken: '',
  theme: 'glass-dark',
  windowOpacity: 88,
  blurIntensity: 12,
  dynamicTintEnabled: true,
  dynamicTintIntensity: 65,
  texturePreset: 'none',
  textureIntensity: 35,
  customBackground: DEFAULT_CUSTOM_BACKGROUND,
  performanceMode: false,
  efficiencyMode: 'auto',
  minimizeToTray: false,
  startMinimized: false,
  keepBackendRunning: false,
  alwaysShowProfilePicker: false,
  crossfadeEnabled: false,
  crossfadeDurationSec: 4,
  audioOutputDeviceId: 'default',
  loudnessNormalization: false,
  loudnessMode: 'normal',
  autoplayEnabled: true,
  doubleClickAction: 'play',
  startupPlaybackContext: 'resume',
  pauseOnDeviceChange: false,
  autoGamingMode: true,
  maxCacheSizeGb: 3,
  showCachedInLibrary: false,
  speedFx: {
    speed: 1.0,
    pitchSemitones: 0,
    linkSpeedToPitch: false,
    keepAcrossTracks: true,
    reverbEnabled: false,
  },
  globalMediaKeysEnabled: true,
  hotkeys: {
    playPause: 'MediaPlayPause',
    next: 'MediaNextTrack',
    previous: 'MediaPreviousTrack',
    stop: 'MediaStop',
    miniPlayer: 'CommandOrControl+Shift+M',
  },
  discordRpcEnabled: false,
  discordRpcActivityType: 'listening',
  discordRpcShowTimestamps: true,
  discordRpcHideWhenPaused: false,
  discordRpcShowSourceButton: false,
  discordRpcClientId: null,
};

function mergePrefs(raw?: Partial<DesktopPreferences> | null): DesktopPreferences {
  if (!raw) {
    return {
      ...DEFAULT_PREFS,
      hotkeys: { ...DEFAULT_PREFS.hotkeys },
      speedFx: { ...DEFAULT_PREFS.speedFx },
      customBackground: { ...DEFAULT_CUSTOM_BACKGROUND },
    };
  }
  return {
    ...DEFAULT_PREFS,
    ...raw,
    hotkeys: {
      ...DEFAULT_PREFS.hotkeys,
      ...(raw.hotkeys ?? {}),
    },
    speedFx: {
      ...DEFAULT_PREFS.speedFx,
      ...(raw.speedFx ?? {}),
    },
    customBackground: {
      ...DEFAULT_CUSTOM_BACKGROUND,
      ...(raw.customBackground ?? {}),
      extractedPalette: raw.customBackground?.extractedPalette
        ? { ...raw.customBackground.extractedPalette }
        : DEFAULT_CUSTOM_BACKGROUND.extractedPalette,
    },
  };
}

function syncLocalAudioFromPrefs(
  prefs: DesktopPreferences,
  options: { applyOutputDevice?: boolean; smoothVolumeRamp?: boolean } = {},
): void {
  localAudioEngine.setCrossfade(prefs.crossfadeEnabled, prefs.crossfadeDurationSec);
  localAudioEngine.setLoudnessConfig(prefs.loudnessNormalization, prefs.loudnessMode);
  if (options.smoothVolumeRamp !== undefined) {
    localAudioEngine.setSmoothRamp(options.smoothVolumeRamp);
  }
  if (options.applyOutputDevice) {
    void localAudioEngine.setOutputDevice(prefs.audioOutputDeviceId);
  }
}

async function loadDesktopPreferences(): Promise<DesktopPreferences> {
  if (window.reZero?.preferences) {
    try {
      const loaded = await window.reZero.preferences.get();
      return mergePrefs(loaded);
    } catch {
      // fall through to localStorage
    }
  }
  try {
    const raw = window.localStorage.getItem(LOCAL_PREFS_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<DesktopPreferences>;
      return mergePrefs(parsed);
    }
  } catch {
    // ignore storage errors
  }
  return mergePrefs(null);
}

async function saveDesktopPreferences(
  patch: Partial<DesktopPreferences>,
  current: DesktopPreferences,
): Promise<DesktopPreferences> {
  if (window.reZero?.preferences) {
    try {
      const saved = await window.reZero.preferences.set(patch);
      return mergePrefs(saved);
    } catch {
      // fall through
    }
  }
  const merged = mergePrefs({ ...current, ...patch });
  try {
    window.localStorage.setItem(LOCAL_PREFS_STORAGE_KEY, JSON.stringify(merged));
  } catch {
    // ignore storage errors
  }
  return merged;
}

let deviceChangePauseHandler: (() => void) | null = null;

function syncDeviceChangePauseListener(
  enabled: boolean,
  getPrefs: () => DesktopPreferences,
): void {
  if (typeof navigator === 'undefined' || !navigator.mediaDevices?.addEventListener) return;
  if (enabled) {
    if (deviceChangePauseHandler) return;
    deviceChangePauseHandler = () => {
      if (!getPrefs().pauseOnDeviceChange) return;
      const ps = usePlayerStore.getState();
      if (ps.player.status === 'playing') {
        void ps.pausePlayback();
        useUiStore.getState().pushToast('info', 'Paused playback after audio device change');
      }
    };
    navigator.mediaDevices.addEventListener('devicechange', deviceChangePauseHandler);
  } else if (deviceChangePauseHandler) {
    navigator.mediaDevices.removeEventListener('devicechange', deviceChangePauseHandler);
    deviceChangePauseHandler = null;
  }
}

interface ConnectionState {
  initialized: boolean;
  preferences: DesktopPreferences;
  status: ConnectionStatus;
  lastError: string | null;
  health: HealthStatus | null;
  audioEngineStatus: AudioEngineStatus | null;
  bridgeSettings: BridgeSettings | null;
  remoteStatus: RemoteStatus | null;

  initialize: () => Promise<void>;
  connectBridge: (overrideUrl?: string, overrideToken?: string) => Promise<void>;
  disconnectBridge: () => void;
  checkHealth: () => Promise<HealthStatus | null>;
  refreshAudioEngineStatus: () => Promise<AudioEngineStatus | null>;
  setAudioEngineStatus: (status: AudioEngineStatus | null) => void;

  updatePreferences: (patch: Partial<DesktopPreferences>) => Promise<DesktopPreferences>;
  hydrateActiveProfilePreferences: (prefs: DesktopPreferences) => void;
  updateBridgeSettings: (patch: PatchSettingsRequest) => Promise<BridgeSettings | null>;
  setRemoteStatus: (status: RemoteStatus | null) => void;
}

let bgHydrateSeq = 0;

export async function hydrateCustomBackground(
  bg: DesktopPreferences['customBackground'],
  theme: DesktopPreferences['theme'],
): Promise<void> {
  const seq = ++bgHydrateSeq;
  const ui = useUiStore.getState();
  if (!bg.enabled || !bg.imageFileName) {
    ui.setCustomBackgroundDataUrl(null);
    ui.setCustomBackgroundBakedUrl(null);
    return;
  }

  const dark = isDarkTheme(theme);
  const bgApi = window.reZero?.backgrounds;
  if (!bgApi) return;

  try {
    const cachedBaked = await bgApi.readBakedDataUrl?.(
      bg.imageFileName,
      bg.blurPx,
      bg.dimPercent,
      dark,
    );
    if (seq !== bgHydrateSeq) return;
    if (cachedBaked) {
      ui.setCustomBackgroundBakedUrl(cachedBaked);
      return;
    }

    const raw = await bgApi.readDataUrl(bg.imageFileName);
    if (seq !== bgHydrateSeq) return;
    ui.setCustomBackgroundDataUrl(raw);
    if (!raw) {
      ui.setCustomBackgroundBakedUrl(null);
      return;
    }

    const baked = await bakeCustomBackground(raw, {
      blurPx: bg.blurPx,
      dimPercent: bg.dimPercent,
      dark,
    });
    if (seq !== bgHydrateSeq) return;
    if (baked?.dataUrl) {
      ui.setCustomBackgroundBakedUrl(baked.dataUrl);
      void bgApi
        .saveBaked?.(bg.imageFileName, baked.dataUrl, bg.blurPx, bg.dimPercent, dark)
        .catch(() => undefined);
    }
  } catch {
    if (seq === bgHydrateSeq) {
      useUiStore.getState().setCustomBackgroundBakedUrl(null);
    }
  }
}

export const useConnectionStore = create<ConnectionState>((set, get) => ({
  initialized: false,
  preferences: DEFAULT_PREFS,
  status: 'disconnected',
  lastError: null,
  health: null,
  audioEngineStatus: null,
  bridgeSettings: null,
  remoteStatus: null,

  initialize: async () => {
    if (get().initialized) return;

    let prefs = await loadDesktopPreferences();

    // Sync actual bound loopback runtime URL & token from in-process Electron EngineHost
    if (window.reZero?.audioSource?.getRuntimeUrl) {
      try {
        const runtime = await window.reZero.audioSource.getRuntimeUrl();
        if (runtime?.bridgeUrl) {
          prefs = {
            ...prefs,
            bridgeUrl: runtime.bridgeUrl,
            bridgeToken: runtime.bridgeToken || prefs.bridgeToken,
          };
        }
      } catch {
        // Fall back to saved preferences URL
      }
    }

    useUiStore.getState().applyVisualPrefs({
      theme: prefs.theme,
      windowOpacity: prefs.windowOpacity,
      blurIntensity: prefs.blurIntensity,
      dynamicTintEnabled: prefs.dynamicTintEnabled,
      dynamicTintIntensity: prefs.dynamicTintIntensity,
      texturePreset: prefs.texturePreset,
      textureIntensity: prefs.textureIntensity,
      customBackground: prefs.customBackground,
      performanceMode: prefs.performanceMode,
    });
    void hydrateCustomBackground(prefs.customBackground, prefs.theme);
    usePlayerStore.getState().setAutoplay(prefs.autoplayEnabled);
    usePlayerStore.getState().hydrateSpeedFx(prefs.speedFx);
    syncLocalAudioFromPrefs(prefs, { applyOutputDevice: true });
    apiClient.configure(prefs.bridgeUrl, prefs.bridgeToken);
    set({ preferences: prefs, initialized: true });

    // Pause playback when audio output device changes (only attach when enabled so Chromium stays lean at idle)
    syncDeviceChangePauseListener(prefs.pauseOnDeviceChange, () => get().preferences);

    if (window.reZero?.hotkeys?.register) {
      void window.reZero.hotkeys.register(prefs.hotkeys, prefs.globalMediaKeysEnabled);
    }

    void get().refreshAudioEngineStatus();
    await get().connectBridge(prefs.bridgeUrl, prefs.bridgeToken);
  },

  connectBridge: async (overrideUrl, overrideToken) => {
    let runtimeUrl = overrideUrl;
    let runtimeToken = overrideToken;
    if (!runtimeUrl && window.reZero?.audioSource?.getRuntimeUrl) {
      try {
        const runtime = await window.reZero.audioSource.getRuntimeUrl();
        if (runtime?.bridgeUrl) {
          runtimeUrl = runtime.bridgeUrl;
          if (!runtimeToken && runtime.bridgeToken) {
            runtimeToken = runtime.bridgeToken;
          }
          const curPrefs = get().preferences;
          if (curPrefs.bridgeUrl !== runtime.bridgeUrl) {
            set({
              preferences: {
                ...curPrefs,
                bridgeUrl: runtime.bridgeUrl,
                bridgeToken: runtimeToken ?? curPrefs.bridgeToken,
              },
            });
          }
        }
      } catch {
        // Keep configured preferences URL
      }
    }

    const prefs = get().preferences;
    const bridgeUrl = (runtimeUrl ?? prefs.bridgeUrl).trim() || DEFAULT_BRIDGE_URL;
    const bridgeToken = (runtimeToken ?? prefs.bridgeToken).trim();

    apiClient.configure(bridgeUrl, bridgeToken);
    set({ status: 'connecting', lastError: null });
    usePlayerStore.getState().setBridgeConnected(false);

    try {
      const health = await apiClient.getHealth();
      set({ health, audioEngineStatus: health.audioEngine });
      if (!health.authenticated && bridgeToken) {
        set({
          status: 'unauthorized',
          lastError: 'Bridge token rejected by local backend (401 Unauthorized)',
        });
      }
    } catch {
      // Socket reconnect loop will keep trying once backend comes online
    }

    socketClient.connect(bridgeUrl, bridgeToken, {
      onConnect: () => {
        set({ status: 'connected', lastError: null });
        usePlayerStore.getState().setBridgeConnected(true);
        void get().checkHealth();
        void (async () => {
          const { useProfileStore } = await import('./useProfileStore');
          const profileState = useProfileStore.getState();
          if (!profileState.initialized) {
            await profileState.initialize(Boolean(get().preferences.alwaysShowProfilePicker));
          }
          // Wait until user selects a profile if the post-launch picker is open
          if (useProfileStore.getState().pickerOpen) {
            return;
          }
          useLibraryStore.getState().resetForProfile(useProfileStore.getState().activeProfileId);
          void usePlayerStore.getState().fetchEqPresets();
          void useLibraryStore.getState().fetchAll();
          if (get().preferences.startupPlaybackContext !== 'empty') {
            void usePlayerStore.getState().restoreSavedSession();
          }
        })();
      },
      onDisconnect: (reason) => {
        if (get().status !== 'unauthorized') {
          set({
            status: reason === 'io client disconnect' ? 'disconnected' : 'connecting',
          });
        }
        usePlayerStore.getState().setBridgeConnected(false);
      },
      onConnectError: (err) => {
        const isUnauthorized =
          err.message.toUpperCase().includes('UNAUTHORIZED') || err.message.includes('401');
        set({
          status: isUnauthorized ? 'unauthorized' : 'disconnected',
          lastError: isUnauthorized
            ? 'Invalid bridge token — update it in Settings'
            : err.message || 'Cannot connect to local audio bridge',
        });
        usePlayerStore.getState().setBridgeConnected(false);
      },
      onStateSnapshot: (payload) => {
        syncLocalAudioFromPrefs(get().preferences, {
          smoothVolumeRamp: payload.settings.smoothVolumeRamp ?? true,
        });
        set({
          bridgeSettings: payload.settings,
          status: 'connected',
          lastError: null,
        });
        usePlayerStore.getState().syncBackendFilters(payload.player.filters);
      },
      onPlayerUpdate: (player) => {
        usePlayerStore.getState().syncBackendFilters(player.filters);
      },
      onQueueUpdate: () => {
        // Queue is owned locally by the single player state machine
      },
      onLibraryUpdate: (payload) => {
        void useLibraryStore.getState().handleLibraryUpdate(payload.kind);
      },
      onSettingsUpdate: (settings) => {
        syncLocalAudioFromPrefs(get().preferences, {
          smoothVolumeRamp: settings.smoothVolumeRamp ?? true,
        });
        set({ bridgeSettings: settings });
      },
      onToastNotify: (toast) => {
        useUiStore.getState().pushToast(toast.level, toast.message);
      },
      onRemoteStatus: (remoteStatus) => {
        set({ remoteStatus });
      },
      onRemoteCommand: (command) => {
        void usePlayerStore.getState().handleRemoteCommand(command);
      },
      onBackgroundReconcile: ({ player, queue }) => {
        usePlayerStore.getState().reconcileFromNativeEngine(player, queue);
      },
    });
  },

  disconnectBridge: () => {
    socketClient.disconnect();
    set({ status: 'disconnected' });
    usePlayerStore.getState().setBridgeConnected(false);
  },

  checkHealth: async () => {
    try {
      const health = await apiClient.getHealth();
      set({ health, audioEngineStatus: health.audioEngine });
      return health;
    } catch {
      set({ health: null });
      return null;
    }
  },

  refreshAudioEngineStatus: async () => {
    try {
      if (window.reZero?.audioSource?.getStatus) {
        const status = await window.reZero.audioSource.getStatus();
        set({ audioEngineStatus: status });
        return status;
      }
      const status = await apiClient.getSourcesStatus();
      set({ audioEngineStatus: status });
      return status;
    } catch {
      return get().audioEngineStatus;
    }
  },

  setAudioEngineStatus: (audioEngineStatus) => set({ audioEngineStatus }),

  updatePreferences: async (patch) => {
    const prev = get().preferences;
    const next = await saveDesktopPreferences(patch, prev);
    set({ preferences: next });

    useUiStore.getState().applyVisualPrefs({
      theme: next.theme,
      windowOpacity: next.windowOpacity,
      blurIntensity: next.blurIntensity,
      dynamicTintEnabled: next.dynamicTintEnabled,
      dynamicTintIntensity: next.dynamicTintIntensity,
      texturePreset: next.texturePreset,
      textureIntensity: next.textureIntensity,
      customBackground: next.customBackground,
      performanceMode: next.performanceMode,
    });

    const themePolarityChanged =
      patch.theme !== undefined && isDarkTheme(next.theme) !== isDarkTheme(prev.theme);
    if (themePolarityChanged && next.customBackground.enabled && next.customBackground.imageFileName) {
      void hydrateCustomBackground(next.customBackground, next.theme);
    }

    if (patch.autoplayEnabled !== undefined && patch.autoplayEnabled !== prev.autoplayEnabled) {
      usePlayerStore.getState().setAutoplay(next.autoplayEnabled);
    }

    if (patch.pauseOnDeviceChange !== undefined && patch.pauseOnDeviceChange !== prev.pauseOnDeviceChange) {
      syncDeviceChangePauseListener(next.pauseOnDeviceChange, () => get().preferences);
    }

    syncLocalAudioFromPrefs(next, {
      applyOutputDevice:
        patch.audioOutputDeviceId !== undefined &&
        patch.audioOutputDeviceId !== prev.audioOutputDeviceId,
    });

    const connectionChanged =
      (patch.bridgeUrl !== undefined && patch.bridgeUrl !== prev.bridgeUrl) ||
      (patch.bridgeToken !== undefined && patch.bridgeToken !== prev.bridgeToken);

    if (connectionChanged) {
      await get().connectBridge(next.bridgeUrl, next.bridgeToken);
    }

    return next;
  },

  hydrateActiveProfilePreferences: (rawPrefs) => {
    const next = mergePrefs(rawPrefs);
    set({ preferences: next });

    useUiStore.getState().applyVisualPrefs({
      theme: next.theme,
      windowOpacity: next.windowOpacity,
      blurIntensity: next.blurIntensity,
      dynamicTintEnabled: next.dynamicTintEnabled,
      dynamicTintIntensity: next.dynamicTintIntensity,
      texturePreset: next.texturePreset,
      textureIntensity: next.textureIntensity,
      customBackground: next.customBackground,
      performanceMode: next.performanceMode,
    });

    void hydrateCustomBackground(next.customBackground, next.theme);

    usePlayerStore.getState().setAutoplay(next.autoplayEnabled);
    usePlayerStore.getState().hydrateSpeedFx(next.speedFx);
    syncLocalAudioFromPrefs(next, { applyOutputDevice: false });
    syncDeviceChangePauseListener(next.pauseOnDeviceChange, () => get().preferences);
  },

  updateBridgeSettings: async (patch) => {
    try {
      const updated = await apiClient.patchSettings(patch);
      localAudioEngine.setSmoothRamp(updated.smoothVolumeRamp ?? true);
      set({ bridgeSettings: updated });
      useUiStore.getState().pushToast('success', 'Settings saved');
      return updated;
    } catch (err) {
      useUiStore
        .getState()
        .pushToast('error', err instanceof Error ? err.message : 'Failed to update settings');
      return null;
    }
  },

  setRemoteStatus: (remoteStatus) => set({ remoteStatus }),
}));
