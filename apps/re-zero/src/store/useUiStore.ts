import { create } from 'zustand';
import type {
  CustomBackgroundConfig,
  TexturePreset,
  ThemeMode,
  ToastLevel,
  Track,
} from '@kaijin-re-zero/shared';
import { apiClient } from '../lib/apiClient';
import type { SettingsSectionId } from '../lib/settingsSearch';
import type { EfficiencyRuntimeState, EngineStartupStatus } from '../types/electron';

export type NavRoute =
  | { view: 'home' }
  | { view: 'search'; initialQuery?: string }
  | { view: 'library'; tab?: 'liked' | 'cached' | 'playlist'; playlistId?: string | null }
  | { view: 'artist'; artistName: string; artistBrowseId?: string | null }
  | { view: 'settings'; section?: SettingsSectionId };

export interface TrackContextMenuState {
  track: Track;
  x: number;
  y: number;
  allowDismissFromHome?: boolean;
}

export type ActivePopover = 'engine' | 'eq' | 'volume' | null;

export type BackendBootStatus = EngineStartupStatus;

export interface ToastItem {
  id: string;
  level: ToastLevel;
  message: string;
}

export interface VisualAppearanceConfig {
  theme: ThemeMode;
  windowOpacity: number;
  blurIntensity: number;
  dynamicTintEnabled: boolean;
  dynamicTintIntensity: number;
  texturePreset: TexturePreset;
  textureIntensity: number;
  customBackground: CustomBackgroundConfig;
  performanceMode: boolean;
}

const DEFAULT_CUSTOM_BG_STATE: CustomBackgroundConfig = {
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

function routesEqual(a: NavRoute, b: NavRoute): boolean {
  if (a.view !== b.view) return false;
  if (a.view === 'library' && b.view === 'library') {
    return (a.tab ?? 'liked') === (b.tab ?? 'liked') && (a.playlistId ?? null) === (b.playlistId ?? null);
  }
  if (a.view === 'search' && b.view === 'search') {
    return (a.initialQuery ?? '') === (b.initialQuery ?? '');
  }
  if (a.view === 'artist' && b.view === 'artist') {
    return (
      a.artistName.trim().toLowerCase() === b.artistName.trim().toLowerCase() &&
      (a.artistBrowseId ?? null) === (b.artistBrowseId ?? null)
    );
  }
  if (a.view === 'settings' && b.view === 'settings') {
    return (a.section ?? null) === (b.section ?? null);
  }
  return true;
}

export function isDarkTheme(theme: ThemeMode): boolean {
  return theme === 'dark' || theme === 'glass-dark';
}

export function isGlassTheme(theme: ThemeMode): boolean {
  return theme === 'glass-light' || theme === 'glass-dark';
}

export function applyAppearanceToDom(config: Partial<VisualAppearanceConfig>): void {
  const root = document.documentElement;
  if (config.theme !== undefined) {
    root.setAttribute('data-theme', config.theme);
    if (isDarkTheme(config.theme)) {
      root.classList.add('dark');
    } else {
      root.classList.remove('dark');
    }
    void window.reZero?.theme?.setNative(config.theme);
  }
  if (config.windowOpacity !== undefined) {
    const alpha = Math.max(0.55, Math.min(1, config.windowOpacity / 100));
    root.style.setProperty('--rz-glass-alpha', alpha.toFixed(2));
  }
  if (config.blurIntensity !== undefined) {
    const px = Math.max(8, Math.min(16, Math.round(config.blurIntensity)));
    root.style.setProperty('--rz-blur-px', `${px}px`);
  }
  if (config.dynamicTintIntensity !== undefined) {
    const opacity = Math.max(0, Math.min(1, config.dynamicTintIntensity / 100));
    root.style.setProperty('--rz-tint-opacity', opacity.toFixed(2));
  }
  if (config.performanceMode !== undefined) {
    if (config.performanceMode) {
      root.classList.add('rz-perf-mode');
    } else {
      root.classList.remove('rz-perf-mode');
    }
  }
  if (config.customBackground !== undefined) {
    const bg = config.customBackground;
    const palette = bg.extractedPalette;
    if (bg.enabled && bg.autoColorSync && palette) {
      const accent = bg.accentOverride || palette.accent;
      const accentStrong = bg.accentOverride || palette.accentStrong;
      const surfaceTint = bg.surfaceOverride || palette.surfaceTint;
      const textPrimary = bg.textOverride || palette.textPrimary;
      root.style.setProperty('--rz-accent', accent);
      root.style.setProperty('--rz-accent-strong', accentStrong);
      root.style.setProperty('--rz-custom-surface-tint', surfaceTint);
      root.style.setProperty('--rz-ink', textPrimary);
      root.style.setProperty('--rz-muted', palette.textMuted);
      root.setAttribute('data-custom-bg', 'true');
    } else {
      root.style.removeProperty('--rz-accent');
      root.style.removeProperty('--rz-accent-strong');
      root.style.removeProperty('--rz-custom-surface-tint');
      root.style.removeProperty('--rz-ink');
      root.style.removeProperty('--rz-muted');
      if (bg.enabled && bg.imageFileName) {
        root.setAttribute('data-custom-bg', 'true');
      } else {
        root.removeAttribute('data-custom-bg');
      }
    }
  }
}

export function applyThemeToDom(theme: ThemeMode): void {
  applyAppearanceToDom({ theme });
}

interface UiState {
  history: NavRoute[];
  historyIndex: number;
  navDirection: 1 | -1;

  theme: ThemeMode;
  windowOpacity: number;
  blurIntensity: number;
  dynamicTintEnabled: boolean;
  dynamicTintIntensity: number;
  texturePreset: TexturePreset;
  textureIntensity: number;
  customBackground: CustomBackgroundConfig;
  customBackgroundDataUrl: string | null;
  customBackgroundBakedUrl: string | null;
  customBackgroundPreviewing: boolean;
  performanceMode: boolean;

  queueDrawerOpen: boolean;
  expandedNowPlayingOpen: boolean;
  commandPaletteOpen: boolean;
  isMiniMode: boolean;
  isLowPowerMode: boolean;
  efficiencyState: EfficiencyRuntimeState | null;
  backendStatus: BackendBootStatus | null;
  activePopover: ActivePopover;
  contextMenu: TrackContextMenuState | null;
  toasts: ToastItem[];

  currentRoute: () => NavRoute;
  canGoBack: () => boolean;
  canGoForward: () => boolean;
  pushRoute: (route: NavRoute) => void;
  goBack: () => void;
  goForward: () => void;

  setTheme: (theme: ThemeMode) => void;
  toggleTheme: () => void;
  applyVisualPrefs: (patch: Partial<VisualAppearanceConfig>) => void;
  setCustomBackgroundDataUrl: (dataUrl: string | null) => void;
  setCustomBackgroundBakedUrl: (dataUrl: string | null) => void;
  setCustomBackgroundPreviewing: (previewing: boolean) => void;

  setQueueDrawerOpen: (open: boolean) => void;
  toggleQueueDrawer: () => void;

  setExpandedNowPlayingOpen: (open: boolean) => void;
  toggleExpandedNowPlaying: () => void;

  setCommandPaletteOpen: (open: boolean) => void;
  toggleCommandPalette: () => void;

  setIsMiniMode: (mini: boolean) => void;
  setIsLowPowerMode: (lowPower: boolean) => void;
  setEfficiencyState: (state: EfficiencyRuntimeState | null) => void;
  setBackendStatus: (status: BackendBootStatus | null) => void;

  setActivePopover: (popover: ActivePopover) => void;
  togglePopover: (popover: Exclude<ActivePopover, null>) => void;
  openTrackContextMenu: (
    track: Track,
    x: number,
    y: number,
    options?: { allowDismissFromHome?: boolean },
  ) => void;
  closeTrackContextMenu: () => void;

  pushToast: (level: ToastLevel, message: string) => void;
  dismissToast: (id: string) => void;
}

let toastSeq = 0;

export const useUiStore = create<UiState>((set, get) => ({
  history: [{ view: 'home' }],
  historyIndex: 0,
  navDirection: 1,

  theme: 'light',
  windowOpacity: 88,
  blurIntensity: 12,
  dynamicTintEnabled: true,
  dynamicTintIntensity: 65,
  texturePreset: 'none',
  textureIntensity: 35,
  customBackground: DEFAULT_CUSTOM_BG_STATE,
  customBackgroundDataUrl: null,
  customBackgroundBakedUrl: null,
  customBackgroundPreviewing: false,
  performanceMode: false,

  queueDrawerOpen: false,
  expandedNowPlayingOpen: false,
  commandPaletteOpen: false,
  isMiniMode: false,
  isLowPowerMode: false,
  efficiencyState: null,
  backendStatus: null,
  activePopover: null,
  contextMenu: null,
  toasts: [],

  currentRoute: () => {
    const { history, historyIndex } = get();
    return history[historyIndex] ?? { view: 'home' };
  },

  canGoBack: () => get().historyIndex > 0,

  canGoForward: () => get().historyIndex < get().history.length - 1,

  pushRoute: (route) => {
    if (route.view === 'artist' && route.artistBrowseId) {
      apiClient.rememberArtistBrowseId(route.artistName, route.artistBrowseId);
    }
    const { history, historyIndex } = get();
    const current = history[historyIndex];
    if (current && routesEqual(current, route)) {
      set({ expandedNowPlayingOpen: false, activePopover: null });
      return;
    }
    const nextHistory = history.slice(0, historyIndex + 1);
    nextHistory.push(route);
    const trimmed = nextHistory.length > 40 ? nextHistory.slice(nextHistory.length - 40) : nextHistory;
    set({
      history: trimmed,
      historyIndex: trimmed.length - 1,
      navDirection: 1,
      expandedNowPlayingOpen: false,
      activePopover: null,
    });
  },

  goBack: () => {
    const { historyIndex } = get();
    if (historyIndex > 0) {
      set({
        historyIndex: historyIndex - 1,
        navDirection: -1,
        expandedNowPlayingOpen: false,
        activePopover: null,
      });
    }
  },

  goForward: () => {
    const { history, historyIndex } = get();
    if (historyIndex < history.length - 1) {
      set({
        historyIndex: historyIndex + 1,
        navDirection: 1,
        expandedNowPlayingOpen: false,
        activePopover: null,
      });
    }
  },

  setTheme: (theme) => {
    applyAppearanceToDom({ theme });
    set({ theme });
  },

  toggleTheme: () => {
    const cur = get().theme;
    const next: ThemeMode = isDarkTheme(cur)
      ? isGlassTheme(cur)
        ? 'glass-light'
        : 'light'
      : isGlassTheme(cur)
        ? 'glass-dark'
        : 'dark';
    applyAppearanceToDom({ theme: next });
    set({ theme: next });
  },

  applyVisualPrefs: (patch) => {
    applyAppearanceToDom(patch);
    set((state) => ({
      theme: patch.theme ?? state.theme,
      windowOpacity: patch.windowOpacity ?? state.windowOpacity,
      blurIntensity: patch.blurIntensity ?? state.blurIntensity,
      dynamicTintEnabled: patch.dynamicTintEnabled ?? state.dynamicTintEnabled,
      dynamicTintIntensity: patch.dynamicTintIntensity ?? state.dynamicTintIntensity,
      texturePreset: patch.texturePreset ?? state.texturePreset,
      textureIntensity: patch.textureIntensity ?? state.textureIntensity,
      customBackground: patch.customBackground ?? state.customBackground,
      performanceMode: patch.performanceMode ?? state.performanceMode,
    }));
  },

  setCustomBackgroundDataUrl: (dataUrl) =>
    set((state) => ({
      customBackgroundDataUrl: dataUrl,
      customBackgroundBakedUrl: dataUrl === null ? null : state.customBackgroundBakedUrl,
    })),

  setCustomBackgroundBakedUrl: (dataUrl) => set({ customBackgroundBakedUrl: dataUrl }),

  setCustomBackgroundPreviewing: (previewing) => set({ customBackgroundPreviewing: previewing }),

  setQueueDrawerOpen: (open) => set({ queueDrawerOpen: open, activePopover: null }),

  toggleQueueDrawer: () =>
    set((state) => ({ queueDrawerOpen: !state.queueDrawerOpen, activePopover: null })),

  setExpandedNowPlayingOpen: (open) =>
    set({ expandedNowPlayingOpen: open, activePopover: null }),

  toggleExpandedNowPlaying: () =>
    set((state) => ({
      expandedNowPlayingOpen: !state.expandedNowPlayingOpen,
      activePopover: null,
    })),

  setCommandPaletteOpen: (open) => set({ commandPaletteOpen: open, activePopover: null }),

  toggleCommandPalette: () =>
    set((state) => ({ commandPaletteOpen: !state.commandPaletteOpen, activePopover: null })),

  setIsMiniMode: (mini) => set({ isMiniMode: mini, activePopover: null }),
  setIsLowPowerMode: (lowPower) => set({ isLowPowerMode: lowPower }),
  setEfficiencyState: (efficiencyState) => set({ efficiencyState }),

  setBackendStatus: (status) => set({ backendStatus: status }),

  setActivePopover: (popover) => set({ activePopover: popover }),

  togglePopover: (popover) =>
    set((state) => ({
      activePopover: state.activePopover === popover ? null : popover,
    })),

  openTrackContextMenu: (track, x, y, options) =>
    set({
      contextMenu: {
        track,
        x,
        y,
        allowDismissFromHome: options?.allowDismissFromHome ?? true,
      },
      activePopover: null,
    }),

  closeTrackContextMenu: () => set({ contextMenu: null }),

  pushToast: (level, message) => {
    const id = `toast-${++toastSeq}-${Date.now()}`;
    set((state) => ({
      toasts: [...state.toasts.slice(-3), { id, level, message }],
    }));
    window.setTimeout(() => {
      get().dismissToast(id);
    }, 3600);
  },

  dismissToast: (id) =>
    set((state) => ({
      toasts: state.toasts.filter((t) => t.id !== id),
    })),
}));
