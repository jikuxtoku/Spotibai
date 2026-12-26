import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';
import type { PastelAccentTheme } from '@/lib/colorExtractor';
import type {
  AudioEngineStatus,
  CreateProfileRequest,
  DesktopPreferences,
  DiscordRpcStatus,
  EfficiencyMode,
  HotkeysConfig,
  Profile,
  SearchFilterSource,
  SearchResult,
  ThemeMode,
  UpdateProfileRequest,
  YtDlpCheckUpdateResponse,
  YtDlpUpdateResponse,
} from '@kaijin-re-zero/shared';
import type {
  AudioSourceRuntimeUrl,
  AudioSourceUrlResolution,
  EfficiencyRuntimeState,
  EngineStartupStatus,
  HotkeyAction,
  HotkeyRegisterResult,
  MiniPlayerCommand,
  MiniPlayerStateSnapshot,
  ReZeroElectronApi,
  TrayAction,
  TrayStatePayload,
} from '@/types/electron';

export const SPOTIBAI_PROTOCOL_ORIGIN = 'http://spotibai.localhost';

export function isTauriRuntime(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

function subscribeEvent<T>(eventName: string, cb: (payload: T) => void): () => void {
  let disposed = false;
  let unlisten: UnlistenFn | null = null;
  void listen<T>(eventName, (event) => {
    if (!disposed) {
      cb(event.payload);
    }
  }).then((fn) => {
    if (disposed) {
      fn();
    } else {
      unlisten = fn;
    }
  });
  return () => {
    disposed = true;
    if (unlisten) {
      unlisten();
      unlisten = null;
    }
  };
}

interface WasapiDeviceInfo {
  deviceId: string;
  label: string;
  isDefault: boolean;
}

function installWasapiMediaDevicesShim(): void {
  if (typeof navigator === 'undefined') return;
  const listeners = new Set<EventListenerOrEventListenerObject>();

  const toMediaDeviceInfos = (raw: WasapiDeviceInfo[]): MediaDeviceInfo[] => {
    const out: MediaDeviceInfo[] = [];
    for (const d of raw) {
      const info = {
        deviceId: d.isDefault ? 'default' : d.deviceId,
        groupId: 'wasapi',
        kind: 'audiooutput' as MediaDeviceKind,
        label: d.label || (d.isDefault ? 'Default Audio Output' : d.deviceId),
        toJSON() {
          return {
            deviceId: this.deviceId,
            groupId: this.groupId,
            kind: this.kind,
            label: this.label,
          };
        },
      };
      out.push(info as MediaDeviceInfo);
    }
    return out;
  };

  subscribeEvent<WasapiDeviceInfo[]>('audio:devices-changed', () => {
    const ev = new Event('devicechange');
    for (const l of listeners) {
      if (typeof l === 'function') {
        l(ev);
      } else {
        l.handleEvent(ev);
      }
    }
  });

  const existing = navigator.mediaDevices;
  const shim = {
    enumerateDevices: async (): Promise<MediaDeviceInfo[]> => {
      try {
        const list = await invoke<WasapiDeviceInfo[]>('audio_list_output_devices');
        if (Array.isArray(list) && list.length > 0) {
          return toMediaDeviceInfos(list);
        }
      } catch {
        // fallback below
      }
      if (existing?.enumerateDevices) {
        return existing.enumerateDevices();
      }
      return [];
    },
    addEventListener: (type: string, listener: EventListenerOrEventListenerObject | null) => {
      if (type === 'devicechange' && listener) {
        listeners.add(listener);
      } else if (existing?.addEventListener && listener) {
        existing.addEventListener(type, listener);
      }
    },
    removeEventListener: (type: string, listener: EventListenerOrEventListenerObject | null) => {
      if (type === 'devicechange' && listener) {
        listeners.delete(listener);
      } else if (existing?.removeEventListener && listener) {
        existing.removeEventListener(type, listener);
      }
    },
  };

  try {
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      get: () => shim,
    });
  } catch {
    if (existing) {
      (existing as unknown as Record<string, unknown>).enumerateDevices = shim.enumerateDevices;
    }
  }
}

function installFramelessDragDelegation(): void {
  if (typeof document === 'undefined') return;
  const interactiveSelector =
    '.app-no-drag, button, input, a, select, textarea, [role="slider"], [role="button"], [contenteditable="true"]';

  document.addEventListener('mousedown', (e: MouseEvent) => {
    if (e.button !== 0) return;
    const target = e.target as HTMLElement | null;
    if (!target) return;
    if (!target.closest('.app-drag')) return;
    if (target.closest(interactiveSelector)) return;
    void getCurrentWindow().startDragging().catch(() => undefined);
  });

  document.addEventListener('dblclick', (e: MouseEvent) => {
    if (e.button !== 0) return;
    const target = e.target as HTMLElement | null;
    if (!target) return;
    if (!target.closest('.app-drag')) return;
    if (target.closest(interactiveSelector)) return;
    void invoke<boolean>('window_toggle_maximize').catch(() => undefined);
  });
}

let bridgeInstalled = false;
let prefsHydratedResolve: (() => void) | null = null;
const prefsHydratedPromise = new Promise<void>((resolve) => {
  prefsHydratedResolve = resolve;
});
let profilesHydratedResolve: (() => void) | null = null;
const profilesHydratedPromise = new Promise<void>((resolve) => {
  profilesHydratedResolve = resolve;
});

function markPrefsHydrated(): void {
  if (prefsHydratedResolve) {
    const fn = prefsHydratedResolve;
    prefsHydratedResolve = null;
    fn();
  }
}

function markProfilesHydrated(): void {
  if (profilesHydratedResolve) {
    const fn = profilesHydratedResolve;
    profilesHydratedResolve = null;
    fn();
  }
}

function notifySurfaceReadyWhenPainted(): void {
  if (typeof window === 'undefined' || typeof document === 'undefined') return;
  const params = new URLSearchParams(window.location.search);
  const surface = params.get('mode') || 'main';
  let notified = false;
  const sendReady = () => {
    if (notified) return;
    notified = true;
    void invoke<void>('app_surface_ready', { surface }).catch(() => undefined);
  };

  const waitFramesThenSend = () => {
    requestAnimationFrame(() => {
      requestAnimationFrame(sendReady);
    });
  };

  const waitForRoot = (maxMs: number, extra?: Promise<void>) => {
    const start = performance.now();
    const check = () => {
      const root = document.getElementById('root');
      if (root && root.childElementCount > 0) {
        if (extra) {
          const timeout = new Promise<void>((r) => window.setTimeout(r, 1200));
          void Promise.race([extra, timeout]).then(waitFramesThenSend);
        } else {
          waitFramesThenSend();
        }
        return;
      }
      if (performance.now() - start >= maxMs) {
        sendReady();
        return;
      }
      requestAnimationFrame(check);
    };
    check();
  };

  if (surface === 'splash' || surface === 'mini') {
    waitForRoot(600);
    window.setTimeout(sendReady, 700);
  } else {
    waitForRoot(
      1800,
      Promise.all([prefsHydratedPromise, profilesHydratedPromise]).then(() => undefined),
    );
    window.setTimeout(sendReady, 2200);
  }
}

export function installTauriBridge(): void {
  if (bridgeInstalled || !isTauriRuntime()) return;
  bridgeInstalled = true;

  const stressFlag = Boolean(
    (window as unknown as { __SPOTIBAI_STRESS_MODE__?: boolean }).__SPOTIBAI_STRESS_MODE__,
  );

  const api: ReZeroElectronApi = {
    windowControls: {
      minimize: () => invoke<void>('window_minimize'),
      toggleMaximize: () => invoke<boolean>('window_toggle_maximize'),
      close: () => invoke<void>('window_close'),
      isMaximized: () => invoke<boolean>('window_is_maximized'),
      onMaximizedChange: (cb) => subscribeEvent<boolean>('window:maximized-changed', cb),
      setMiniMode: (enabled) => invoke<boolean>('window_set_mini_mode', { enabled }),
      isMiniMode: () => invoke<boolean>('window_is_mini_mode'),
      onMiniModeChange: (cb) => subscribeEvent<boolean>('window:mini-mode-changed', cb),
      onVisibilityChange: (cb) => subscribeEvent<boolean>('window:visibility-changed', cb),
      onPowerStateChange: (cb) => subscribeEvent<boolean>('window:power-state-changed', cb),
      onBeforeQuit: (cb) => subscribeEvent<void>('app:before-quit', cb),
    },
    preferences: {
      get: async () => {
        try {
          return await invoke<DesktopPreferences>('prefs_get');
        } finally {
          markPrefsHydrated();
        }
      },
      set: (patch) => invoke<DesktopPreferences>('prefs_set', { patch }),
    },
    efficiency: {
      getState: () => invoke<EfficiencyRuntimeState>('efficiency_get_state'),
      setMode: (mode: EfficiencyMode) => invoke<EfficiencyRuntimeState>('efficiency_set_mode', { mode }),
      onStateChange: (cb) => subscribeEvent<EfficiencyRuntimeState>('efficiency:state-changed', cb),
    },
    profiles: {
      list: async () => {
        try {
          return await invoke<{ profiles: Profile[]; activeProfileId: string }>('profiles_list');
        } finally {
          markProfilesHydrated();
        }
      },
      pickAvatar: () =>
        invoke<{ ok: boolean; canceled?: boolean; error?: string; dataUrl?: string }>(
          'profiles_pick_avatar',
        ),
      create: (input: CreateProfileRequest) =>
        invoke<{ profile: Profile; profiles: Profile[]; activeProfileId: string }>(
          'profiles_create',
          { input },
        ),
      update: (id: string, patch: UpdateProfileRequest) =>
        invoke<{ profile: Profile; profiles: Profile[]; activeProfileId: string }>(
          'profiles_update',
          { id, patch },
        ),
      delete: (id: string) =>
        invoke<{
          deleted: boolean;
          deletedWasActive: boolean;
          activeProfileId: string;
          profiles: Profile[];
          preferences: DesktopPreferences;
        }>('profiles_delete', { id }),
      switch: (targetId: string) =>
        invoke<{
          profile: Profile | null;
          profiles: Profile[];
          activeProfileId: string;
          preferences: DesktopPreferences;
        }>('profiles_switch', { targetId }),
    },
    theme: {
      setNative: (theme: ThemeMode) => invoke<string>('theme_set_native', { theme }),
    },
    backgrounds: {
      pickAndImport: () =>
        invoke<{
          ok: boolean;
          canceled?: boolean;
          error?: string;
          fileName?: string;
          dataUrl?: string;
          width?: number;
          height?: number;
        }>('backgrounds_pick_and_import'),
      readDataUrl: (fileName: string) =>
        invoke<string | null>('backgrounds_read_data_url', { fileName }),
      saveBaked: (baseFileName, dataUrl, blurPx, dimPercent, dark) =>
        invoke<{ ok: boolean; fileName: string | null }>('backgrounds_save_baked', {
          baseFileName,
          dataUrl,
          blurPx,
          dimPercent,
          dark,
        }),
      readBakedDataUrl: (baseFileName, blurPx, dimPercent, dark) =>
        invoke<string | null>('backgrounds_read_baked_data_url', {
          baseFileName,
          blurPx,
          dimPercent,
          dark,
        }),
      clear: () => invoke<boolean>('backgrounds_clear'),
    },
    backend: {
      getStatus: () => invoke<EngineStartupStatus>('backend_get_status'),
      onStatusChange: (cb) => subscribeEvent<EngineStartupStatus>('backend:status', cb),
      restart: () => invoke<EngineStartupStatus>('backend_restart'),
      getLogs: () => invoke<string[]>('backend_get_logs'),
    },
    audioSource: {
      getStatus: () => invoke<AudioEngineStatus>('sources_get_status'),
      search: (query: string, source?: SearchFilterSource, limit?: number) =>
        invoke<SearchResult>('search_tracks', { query, source, limit }),
      resolveUrl: (url: string) =>
        invoke<AudioSourceUrlResolution>('sources_resolve_url', { url }),
      checkYtDlpUpdate: () => invoke<YtDlpCheckUpdateResponse>('sources_check_ytdlp_update'),
      updateYtDlp: () => invoke<YtDlpUpdateResponse>('sources_update_ytdlp'),
      getRuntimeUrl: async (): Promise<AudioSourceRuntimeUrl> => ({
        bridgeUrl: SPOTIBAI_PROTOCOL_ORIGIN,
        bridgeToken: '',
        host: 'spotibai.localhost',
        port: null,
      }),
    },
    splash: {
      setExpanded: (expanded: boolean) => invoke<void>('splash_set_expanded', { expanded }),
      abort: () => invoke<void>('splash_abort'),
      openOffline: () => invoke<void>('splash_open_offline'),
    },
    miniPlayer: {
      pushState: (state: MiniPlayerStateSnapshot) => {
        void invoke<void>('mini_push_state', { snapshot: state }).catch(() => undefined);
      },
      getState: () => invoke<MiniPlayerStateSnapshot | null>('mini_get_state'),
      onStateUpdate: (cb) => subscribeEvent<MiniPlayerStateSnapshot>('mini:state-update', cb),
      onRequestState: (cb) => subscribeEvent<void>('mini:request-state', cb),
      sendCommand: (command: MiniPlayerCommand) =>
        invoke<void>('mini_send_command', { command }),
      onCommand: (cb) => subscribeEvent<MiniPlayerCommand>('mini:command', cb),
    },
    hotkeys: {
      register: (config: HotkeysConfig, enabled: boolean) =>
        invoke<HotkeyRegisterResult>('hotkeys_register', { config, enabled }),
      onAction: (cb) => subscribeEvent<HotkeyAction>('hotkey:action', cb),
    },
    discordRpc: {
      getStatus: () => invoke<DiscordRpcStatus>('discord_rpc_get_status'),
      onStatusChange: (cb) => subscribeEvent<DiscordRpcStatus>('discord-rpc:status', cb),
    },
    pickMusicFolder: () => invoke<string | null>('pick_music_folder'),
    getDefaultMusicDir: () => invoke<string>('get_default_music_dir'),
    openExternal: (url: string) => invoke<boolean>('open_external', { url }),
    openCacheFolder: () => invoke<boolean>('open_cache_folder'),
    updateTrayState: (state: TrayStatePayload) => {
      void invoke<void>('tray_update_state', { payload: state }).catch(() => undefined);
    },
    onTrayAction: (cb) => subscribeEvent<TrayAction>('tray:action', cb),
    fetchImageDataUrl: (url: string) => invoke<string | null>('fetch_image_data_url', { url }),
    extractPastelTheme: (url: string) =>
      invoke<PastelAccentTheme>('image_extract_pastel_theme', { url }).catch(() => null),
    isStressMode: stressFlag,
  };

  window.reZero = api;
  installFramelessDragDelegation();
  installWasapiMediaDevicesShim();
  notifySurfaceReadyWhenPainted();
}
