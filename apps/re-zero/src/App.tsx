import React, { useEffect, useRef, useState } from 'react';
import { MotionConfig } from 'framer-motion';
import type { ThemeMode } from '@kaijin-re-zero/shared';
import { AmbientMesh } from './components/AmbientMesh';
import { CommandPalette } from './components/CommandPalette';
import { DevResourceOverlay } from './components/DevResourceOverlay';
import { ExpandedNowPlaying } from './components/ExpandedNowPlaying';
import { LeftRail } from './components/LeftRail';
import { LiquidMorphView } from './components/LiquidMorph';
import { MiniPlayer } from './components/MiniPlayer';
import { PlayerDock } from './components/PlayerDock';
import { ProfileEditorModal } from './components/ProfileEditorModal';
import { ProfilePickerScreen } from './components/ProfilePickerScreen';
import { QueueDrawer } from './components/QueueDrawer';
import { StartupSplash } from './components/StartupSplash';
import { ThemeBackdropLayer } from './components/ThemeBackdropLayer';
import { ToastContainer } from './components/ToastContainer';
import { TopBar } from './components/TopBar';
import { TrackContextMenu } from './components/TrackContextMenu';
import { animationScheduler } from './lib/animationScheduler';
import { resolveArtworkUrl } from './lib/format';
import { localAudioEngine } from './lib/localAudioEngine';
import { MediaSessionController } from './lib/mediaSessionController';
import { useConnectionStore } from './store/useConnectionStore';
import { usePlayerStore } from './store/usePlayerStore';
import { useProfileStore } from './store/useProfileStore';
import {
  applyAppearanceToDom,
  isDarkTheme,
  isGlassTheme,
  useUiStore,
  type BackendBootStatus,
} from './store/useUiStore';
import type { MiniPlayerCommand, MiniPlayerStateSnapshot } from './types/electron';
import { ArtistView } from './views/ArtistView';
import { HomeView } from './views/HomeView';
import { LibraryView } from './views/LibraryView';
import { SearchView } from './views/SearchView';
import { SettingsView } from './views/SettingsView';

type MediaAction = 'toggle' | 'next' | 'previous' | 'stop' | 'toggle-mini';
type SurfaceMode = 'main' | 'splash' | 'mini';

function detectSurfaceMode(): SurfaceMode {
  if (typeof window === 'undefined') return 'main';
  const mode = new URLSearchParams(window.location.search).get('mode');
  if (mode === 'splash') return 'splash';
  if (mode === 'mini') return 'mini';
  return 'main';
}

function parseInitialQueryTheme(): ThemeMode | null {
  if (typeof window === 'undefined') return null;
  const raw = new URLSearchParams(window.location.search).get('theme');
  if (raw === 'light' || raw === 'dark' || raw === 'glass-light' || raw === 'glass-dark') {
    return raw;
  }
  return null;
}

const SURFACE_MODE: SurfaceMode = detectSurfaceMode();
const INITIAL_QUERY_THEME: ThemeMode | null = parseInitialQueryTheme();

// Synchronously mark transparent subwindows & initial theme before first paint so zero opaque/light flash occurs
if (typeof document !== 'undefined' && SURFACE_MODE !== 'main') {
  document.documentElement.setAttribute('data-surface-mode', SURFACE_MODE);
  document.documentElement.style.backgroundColor = 'transparent';
  document.body.style.backgroundColor = 'transparent';
  if (INITIAL_QUERY_THEME) {
    document.documentElement.setAttribute('data-theme', INITIAL_QUERY_THEME);
    document.documentElement.classList.toggle('dark', isDarkTheme(INITIAL_QUERY_THEME));
  }
}

function buildMiniPlayerSnapshot(): MiniPlayerStateSnapshot {
  const playerState = usePlayerStore.getState();
  const uiState = useUiStore.getState();
  const connState = useConnectionStore.getState();
  const track = playerState.player.currentTrack;
  const resolvedArt = track
    ? resolveArtworkUrl(
        track.artworkUrl,
        connState.preferences.bridgeUrl,
        connState.preferences.bridgeToken,
      )
    : null;

  const enginePosMs = track ? localAudioEngine.getPositionMs() : 0;
  const engineDurMs = track ? localAudioEngine.getDurationMs() : 0;
  const fallbackPosMs = playerState.displayPositionMs || playerState.player.positionMs || 0;
  const positionMs = enginePosMs > 0 ? enginePosMs : fallbackPosMs;
  const durationMs = engineDurMs > 0 ? engineDurMs : playerState.player.durationMs || track?.durationMs || 0;

  return {
    track: track
      ? {
          identifier: track.identifier,
          title: track.title,
          author: track.author,
          artworkUrl: resolvedArt ?? track.artworkUrl,
          durationMs: track.durationMs,
          isStream: track.isStream,
          uri: track.uri ?? null,
        }
      : null,
    playing: playerState.player.playing,
    paused: playerState.player.paused,
    buffering: playerState.player.buffering,
    status: playerState.player.status,
    positionMs,
    durationMs,
    volume: playerState.player.volume,
    playbackRate: playerState.speedFx.speed || 1,
    updatedAt: Date.now(),
    theme: uiState.theme,
    performanceMode: uiState.performanceMode,
    accentLightEdge: playerState.pastelTheme.lightEdge,
    accentDarkEdge: playerState.pastelTheme.darkEdge,
    bridgeUrl: connState.preferences.bridgeUrl,
    bridgeToken: connState.preferences.bridgeToken,
  };
}

/**
 * Lightweight standalone host for the dedicated frameless transparent Splash BrowserWindow.
 * Never initializes Web Audio, Socket.io, or main playback state.
 */
const SplashWindowApp: React.FC = () => {
  const setBackendStatus = useUiStore((s) => s.setBackendStatus);
  const [performanceMode, setPerformanceMode] = useState(false);

  useEffect(() => {
    let active = true;
    const cleanups: Array<() => void> = [];

    if (window.reZero?.preferences?.get) {
      void window.reZero.preferences
        .get()
        .then((prefs) => {
          if (!active) return;
          setPerformanceMode(Boolean(prefs.performanceMode));
          applyAppearanceToDom({
            theme: prefs.theme,
            performanceMode: prefs.performanceMode,
          });
        })
        .catch(() => undefined);
    }

    if (window.reZero?.backend?.getStatus) {
      void window.reZero.backend
        .getStatus()
        .then((status) => {
          if (active) setBackendStatus(status);
        })
        .catch(() => undefined);
    }
    if (window.reZero?.backend?.onStatusChange) {
      cleanups.push(window.reZero.backend.onStatusChange(setBackendStatus));
    }

    return () => {
      active = false;
      for (const fn of cleanups) fn();
    };
  }, [setBackendStatus]);

  return (
    <MotionConfig reducedMotion={performanceMode ? 'always' : 'user'}>
      <StartupSplash />
    </MotionConfig>
  );
};

/**
 * Lightweight standalone host for the dedicated frameless transparent Mini Player BrowserWindow.
 * Syncs live playback state from mainWindow via IPC and dispatches controls back to mainWindow.
 */
const MiniWindowApp: React.FC = () => {
  const [performanceMode, setPerformanceMode] = useState(false);

  useEffect(() => {
    let active = true;
    const cleanups: Array<() => void> = [];
    if (window.reZero?.preferences?.get) {
      void window.reZero.preferences
        .get()
        .then((prefs) => {
          if (!active) return;
          setPerformanceMode(Boolean(prefs.performanceMode));
          applyAppearanceToDom({
            theme: prefs.theme,
            performanceMode: prefs.performanceMode,
          });
        })
        .catch(() => undefined);
    }
    if (window.reZero?.efficiency?.getState) {
      void window.reZero.efficiency
        .getState()
        .then((st) => {
          if (!active) return;
          document.documentElement.classList.toggle('rz-efficiency-mode', st.active);
        })
        .catch(() => undefined);
    }
    if (window.reZero?.efficiency?.onStateChange) {
      cleanups.push(
        window.reZero.efficiency.onStateChange((st) => {
          document.documentElement.classList.toggle('rz-efficiency-mode', st.active);
        }),
      );
    }
    return () => {
      active = false;
      for (const fn of cleanups) fn();
    };
  }, []);

  return (
    <MotionConfig reducedMotion={performanceMode ? 'always' : 'user'}>
      <MiniPlayer standalone />
    </MotionConfig>
  );
};

const MainShellApp: React.FC = () => {
  const history = useUiStore((s) => s.history);
  const historyIndex = useUiStore((s) => s.historyIndex);
  const theme = useUiStore((s) => s.theme);
  const performanceMode = useUiStore((s) => s.performanceMode);
  const isMiniMode = useUiStore((s) => s.isMiniMode);
  const isLowPowerMode = useUiStore((s) => s.isLowPowerMode);
  const setIsMiniMode = useUiStore((s) => s.setIsMiniMode);
  const setIsLowPowerMode = useUiStore((s) => s.setIsLowPowerMode);
  const setEfficiencyState = useUiStore((s) => s.setEfficiencyState);
  const efficiencyActive = useUiStore((s) => Boolean(s.efficiencyState?.active));
  const setBackendStatus = useUiStore((s) => s.setBackendStatus);
  const autoGamingMode = useConnectionStore((s) => s.preferences.autoGamingMode ?? true);
  const pickerOpen = useProfileStore((s) => s.pickerOpen);
  const activeProfileId = useProfileStore((s) => s.activeProfileId);
  const editorModalOpen = useProfileStore((s) => s.editorModal.open);
  const deleteModalOpen = useProfileStore((s) => s.deleteTarget !== null);

  const [isMaximized, setIsMaximized] = useState(false);
  const [isWindowHidden, setIsWindowHidden] = useState(false);
  const autoGamingModeRef = useRef(autoGamingMode);
  autoGamingModeRef.current = autoGamingMode;

  const currentRoute = history[historyIndex] ?? { view: 'home' };
  const routeKey =
    currentRoute.view === 'library'
      ? `library:${currentRoute.tab ?? 'liked'}:${currentRoute.playlistId ?? ''}`
      : currentRoute.view === 'artist'
        ? `artist:${currentRoute.artistName.toLowerCase()}`
        : currentRoute.view;

  // Bootstrap preferences & live bridge sync on startup
  useEffect(() => {
    void useConnectionStore.getState().initialize();
  }, []);

  // Flush listening time & playback session on window/app close
  useEffect(() => {
    const handleFlush = () => {
      usePlayerStore.getState().flushOnClose();
    };
    window.addEventListener('beforeunload', handleFlush);
    window.addEventListener('pagehide', handleFlush);
    const unsubQuit = window.reZero?.windowControls?.onBeforeQuit?.(handleFlush);
    return () => {
      window.removeEventListener('beforeunload', handleFlush);
      window.removeEventListener('pagehide', handleFlush);
      unsubQuit?.();
    };
  }, []);

  // Track window maximize + mini-player + backend auto-boot status
  useEffect(() => {
    const cleanups: Array<() => void> = [];
    const wc = window.reZero?.windowControls;
    const backendApi = window.reZero?.backend;

    let nativeVisible = true;
    let nativeLowPower = false;
    let blurTimer: number | null = null;

    const applyPowerClasses = () => {
      const hidden = !nativeVisible || document.visibilityState === 'hidden';
      const lowPower = Boolean(autoGamingModeRef.current && (hidden || nativeLowPower));
      setIsWindowHidden(hidden);
      setIsLowPowerMode(lowPower);
      document.documentElement.classList.toggle('rz-window-hidden', hidden);
      document.documentElement.classList.toggle('rz-low-power', lowPower);
      animationScheduler.setPaused(hidden || lowPower);
      localAudioEngine.setLowPowerRenderBypass(lowPower);
      if (!hidden && !lowPower) {
        usePlayerStore.getState().syncPositionNow();
      }
    };

    const handleDocVisibility = () => {
      if (document.visibilityState === 'visible') {
        nativeLowPower = false;
      }
      applyPowerClasses();
    };
    const handleWindowBlur = () => {
      if (blurTimer !== null) window.clearTimeout(blurTimer);
      blurTimer = window.setTimeout(() => {
        blurTimer = null;
        if (!document.hasFocus()) {
          nativeLowPower = true;
          applyPowerClasses();
        }
      }, 150);
    };
    const handleWindowFocus = () => {
      if (blurTimer !== null) {
        window.clearTimeout(blurTimer);
        blurTimer = null;
      }
      nativeLowPower = false;
      applyPowerClasses();
    };

    document.addEventListener('visibilitychange', handleDocVisibility);
    const useRendererFocusFallback = !wc?.onPowerStateChange;
    if (useRendererFocusFallback) {
      window.addEventListener('blur', handleWindowBlur);
      window.addEventListener('focus', handleWindowFocus);
    }
    cleanups.push(() => {
      if (blurTimer !== null) window.clearTimeout(blurTimer);
      document.removeEventListener('visibilitychange', handleDocVisibility);
      if (useRendererFocusFallback) {
        window.removeEventListener('blur', handleWindowBlur);
        window.removeEventListener('focus', handleWindowFocus);
      }
      document.documentElement.classList.remove('rz-window-hidden');
      document.documentElement.classList.remove('rz-low-power');
      document.documentElement.classList.remove('rz-efficiency-mode');
      animationScheduler.setPaused(false);
      localAudioEngine.setLowPowerRenderBypass(false);
    });

    if (wc?.onVisibilityChange) {
      cleanups.push(
        wc.onVisibilityChange((visible) => {
          nativeVisible = visible;
          applyPowerClasses();
        }),
      );
    }
    if (wc?.onPowerStateChange) {
      cleanups.push(
        wc.onPowerStateChange((lowPower) => {
          nativeLowPower = lowPower;
          applyPowerClasses();
        }),
      );
    }
    if (window.reZero?.efficiency?.getState) {
      void window.reZero.efficiency
        .getState()
        .then((st) => {
          setEfficiencyState(st);
          const applyEffClass = Boolean(
            st.active && (st.mode === 'on' || st.onBattery || st.powerSaver || !st.windowVisible),
          );
          document.documentElement.classList.toggle('rz-efficiency-mode', applyEffClass);
        })
        .catch(() => undefined);
    }
    if (window.reZero?.efficiency?.onStateChange) {
      cleanups.push(
        window.reZero.efficiency.onStateChange((st) => {
          setEfficiencyState(st);
          const applyEffClass = Boolean(
            st.active && (st.mode === 'on' || st.onBattery || st.powerSaver || !st.windowVisible),
          );
          document.documentElement.classList.toggle('rz-efficiency-mode', applyEffClass);
          if (useConnectionStore.getState().preferences.efficiencyMode !== st.mode) {
            useConnectionStore.setState((s) => ({
              preferences: {
                ...s.preferences,
                efficiencyMode: st.mode,
                performanceMode: st.mode === 'on',
              },
            }));
          }
        }),
      );
    }
    applyPowerClasses();

    if (wc?.isMaximized) {
      void wc.isMaximized().then(setIsMaximized);
    }
    if (wc?.onMaximizedChange) {
      cleanups.push(wc.onMaximizedChange(setIsMaximized));
    }
    if (wc?.isMiniMode) {
      void wc.isMiniMode().then((mini) => {
        setIsMiniMode(mini);
        usePlayerStore.getState().syncTray();
      });
    }
    if (wc?.onMiniModeChange) {
      cleanups.push(
        wc.onMiniModeChange((mini) => {
          setIsMiniMode(mini);
          usePlayerStore.getState().syncTray();
          if (mini) {
            window.reZero?.miniPlayer?.pushState(buildMiniPlayerSnapshot());
          }
        }),
      );
    }

    const handleBackendStatus = (status: BackendBootStatus) => {
      setBackendStatus(status);
      const conn = useConnectionStore.getState();
      if (status.audioEngine) {
        conn.setAudioEngineStatus(status.audioEngine);
      }
      if (status.stage === 'ready' || status.stage === 'offline') {
        const urlChanged = Boolean(
          status.bridgeUrl && status.bridgeUrl !== conn.preferences.bridgeUrl,
        );
        if (conn.initialized && (conn.status !== 'connected' || urlChanged)) {
          void conn.connectBridge(status.bridgeUrl || undefined);
        }
      }
    };

    if (backendApi?.getStatus) {
      void backendApi.getStatus().then(handleBackendStatus).catch(() => undefined);
    }
    if (backendApi?.onStatusChange) {
      cleanups.push(backendApi.onStatusChange(handleBackendStatus));
    }

    return () => {
      for (const fn of cleanups) fn();
    };
  }, [setIsMiniMode, setIsLowPowerMode, setEfficiencyState, setBackendStatus]);

  // Bridge live player state -> dedicated transparent Mini Player window & execute Mini Player commands
  useEffect(() => {
    const miniApi = window.reZero?.miniPlayer;
    if (!miniApi) return;

    const pushSnapshot = () => {
      miniApi.pushState(buildMiniPlayerSnapshot());
    };

    // Push initial snapshot so miniWindow hydrates instantaneously on first open
    pushSnapshot();

    const unsubReq = miniApi.onRequestState(() => {
      usePlayerStore.getState().syncPositionNow();
      pushSnapshot();
    });

    const unsubCmd = miniApi.onCommand((cmd: MiniPlayerCommand) => {
      const store = usePlayerStore.getState();
      if (cmd.type === 'toggle') {
        void store.togglePlayback();
      } else if (cmd.type === 'next') {
        void store.skipTrack();
      } else if (cmd.type === 'previous') {
        void store.previousTrack();
      } else if (cmd.type === 'set-volume') {
        void store.setVolume(cmd.volume);
      }
    });

    let lastPushKey = '';
    const maybePushIfRelevant = () => {
      if (!useUiStore.getState().isMiniMode) return;
      const snap = buildMiniPlayerSnapshot();
      const key = JSON.stringify([
        snap.track?.identifier ?? null,
        snap.track?.artworkUrl ?? null,
        snap.playing,
        snap.paused,
        snap.buffering,
        snap.status,
        Math.floor(snap.positionMs / 500),
        snap.durationMs,
        snap.volume,
        snap.playbackRate,
        snap.theme,
        snap.performanceMode,
        snap.accentLightEdge,
        snap.accentDarkEdge,
      ]);
      if (key !== lastPushKey) {
        lastPushKey = key;
        miniApi.pushState(snap);
      }
    };

    const unsubPlayer = usePlayerStore.subscribe(maybePushIfRelevant);
    const unsubUi = useUiStore.subscribe(maybePushIfRelevant);

    return () => {
      unsubReq();
      unsubCmd();
      unsubPlayer();
      unsubUi();
    };
  }, []);

  // If user disables autoGamingMode while low-power is active, immediately exit low-power
  useEffect(() => {
    if (!autoGamingMode && isLowPowerMode) {
      setIsLowPowerMode(false);
      document.documentElement.classList.remove('rz-low-power');
      localAudioEngine.setLowPowerRenderBypass(false);
    }
  }, [autoGamingMode, isLowPowerMode, setIsLowPowerMode]);

  // Delete dead 250ms setInterval: LocalAudioEngine pushes <=4Hz ref updates directly to PlayerDock
  // Sync position once whenever returning from hidden/low-power
  useEffect(() => {
    if (isWindowHidden || isLowPowerMode) return;
    usePlayerStore.getState().syncPositionNow();
  }, [isWindowHidden, isLowPowerMode]);

  // Mount Windows Media Session / SMTC controller driven strictly by discrete player state events
  useEffect(() => {
    const controller = new MediaSessionController({
      defaultAlbum: 'Spotibai',
      handlers: {
        play: () => void usePlayerStore.getState().playPlayback(),
        pause: () => void usePlayerStore.getState().pausePlayback(),
        previoustrack: () => void usePlayerStore.getState().previousTrack(),
        nexttrack: () => void usePlayerStore.getState().skipTrack(),
        seekto: (positionMs) => void usePlayerStore.getState().seekTo(positionMs),
        stop: () => void usePlayerStore.getState().stopPlayback(),
      },
    });

    let lastTrackKey = '';
    let lastStatus = '';
    let lastRate = 1;
    let lastDuration = 0;
    let lastSeekAt = 0;

    const syncNow = () => {
      const ps = usePlayerStore.getState();
      const conn = useConnectionStore.getState();
      const track = ps.player.currentTrack;
      const status = ps.player.status;
      const rate = ps.speedFx.speed || 1;
      const enginePosMs = track ? localAudioEngine.getPositionMs() : 0;
      const positionMs = enginePosMs > 0 ? enginePosMs : ps.player.positionMs || 0;
      const durationMs =
        (track ? localAudioEngine.getDurationMs() : 0) ||
        ps.player.durationMs ||
        track?.durationMs ||
        0;

      const resolvedArt = track
        ? resolveArtworkUrl(
            track.artworkUrl,
            conn.preferences.bridgeUrl,
            conn.preferences.bridgeToken,
          )
        : null;
      const trackKey = `${track?.identifier ?? ''}|${resolvedArt ?? ''}`;

      if (
        trackKey === lastTrackKey &&
        status === lastStatus &&
        rate === lastRate &&
        durationMs === lastDuration &&
        ps.lastSeekAt === lastSeekAt
      ) {
        return;
      }

      lastTrackKey = trackKey;
      lastStatus = status;
      lastRate = rate;
      lastDuration = durationMs;
      lastSeekAt = ps.lastSeekAt;

      controller.sync({
        track,
        status,
        positionMs,
        durationMs,
        playbackRate: rate,
        artworkUrl: resolvedArt ?? track?.artworkUrl ?? null,
      });
    };

    syncNow();
    const unsubPlayer = usePlayerStore.subscribe(syncNow);
    const unsubConn = useConnectionStore.subscribe((state, prev) => {
      if (
        state.preferences.bridgeUrl !== prev.preferences.bridgeUrl ||
        state.preferences.bridgeToken !== prev.preferences.bridgeToken
      ) {
        syncNow();
      }
    });

    return () => {
      unsubPlayer();
      unsubConn();
      controller.destroy();
    };
  }, []);

  // Wire Windows System Tray & Global Hotkey actions -> playback & mini-player
  useEffect(() => {
    const handleMediaAction = (action: MediaAction) => {
      const store = usePlayerStore.getState();
      if (action === 'toggle') {
        void store.togglePlayback();
      } else if (action === 'next') {
        void store.skipTrack();
      } else if (action === 'previous') {
        void store.previousTrack();
      } else if (action === 'stop') {
        void store.stopPlayback();
      } else if (action === 'toggle-mini') {
        const nextMini = !useUiStore.getState().isMiniMode;
        if (window.reZero?.windowControls?.setMiniMode) {
          void window.reZero.windowControls.setMiniMode(nextMini);
        } else {
          useUiStore.getState().setIsMiniMode(nextMini);
        }
      }
    };

    const cleanups: Array<() => void> = [];
    if (window.reZero?.onTrayAction) {
      cleanups.push(window.reZero.onTrayAction(handleMediaAction));
    }
    if (window.reZero?.hotkeys?.onAction) {
      cleanups.push(window.reZero.hotkeys.onAction(handleMediaAction));
    }

    return () => {
      for (const fn of cleanups) fn();
    };
  }, []);

  // Global desktop keyboard shortcuts (incl. coalesced ArrowLeft/ArrowRight +/-5s seeking)
  useEffect(() => {
    let seekCoalesceTimer: number | null = null;
    let pendingSeekTargetMs: number | null = null;

    const onKeyDown = (e: KeyboardEvent) => {
      const profileState = useProfileStore.getState();
      if (profileState.pickerOpen || profileState.editorModal.open || profileState.deleteTarget) {
        return;
      }
      const target = e.target as HTMLElement | null;
      const isTyping =
        target instanceof HTMLInputElement ||
        target instanceof HTMLTextAreaElement ||
        target?.isContentEditable;

      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        useUiStore.getState().toggleCommandPalette();
        return;
      }

      if (e.altKey && e.key === 'ArrowLeft') {
        e.preventDefault();
        useUiStore.getState().goBack();
        return;
      }

      if (e.altKey && e.key === 'ArrowRight') {
        e.preventDefault();
        useUiStore.getState().goForward();
        return;
      }

      if (
        !isTyping &&
        !e.ctrlKey &&
        !e.altKey &&
        !e.metaKey &&
        (e.key === 'ArrowLeft' || e.key === 'ArrowRight')
      ) {
        if (useUiStore.getState().commandPaletteOpen) return;
        const ps = usePlayerStore.getState();
        const current = ps.player.currentTrack;
        const dur = localAudioEngine.getDurationMs() || ps.player.durationMs || current?.durationMs || 0;
        if (!current || !current.isSeekable || current.isStream || dur <= 0) return;
        e.preventDefault();
        const baseMs =
          pendingSeekTargetMs !== null ? pendingSeekTargetMs : localAudioEngine.getPositionMs();
        const delta = e.key === 'ArrowRight' ? 5000 : -5000;
        pendingSeekTargetMs = Math.max(0, Math.min(dur, baseMs + delta));
        if (seekCoalesceTimer !== null) window.clearTimeout(seekCoalesceTimer);
        seekCoalesceTimer = window.setTimeout(() => {
          seekCoalesceTimer = null;
          const finalMs = pendingSeekTargetMs;
          pendingSeekTargetMs = null;
          if (finalMs !== null) {
            void usePlayerStore.getState().seekTo(finalMs);
          }
        }, 150);
        return;
      }

      if (!isTyping && e.code === 'Space' && !e.ctrlKey && !e.altKey && !e.metaKey) {
        if (useUiStore.getState().commandPaletteOpen) return;
        const current = usePlayerStore.getState().player.currentTrack;
        if (current) {
          e.preventDefault();
          void usePlayerStore.getState().togglePlayback();
        }
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      if (seekCoalesceTimer !== null) window.clearTimeout(seekCoalesceTimer);
    };
  }, []);

  const renderActiveView = () => {
    switch (currentRoute.view) {
      case 'search':
        return <SearchView initialQuery={currentRoute.initialQuery} />;
      case 'library':
        return (
          <LibraryView
            initialTab={currentRoute.tab}
            initialPlaylistId={currentRoute.playlistId}
          />
        );
      case 'artist':
        return <ArtistView artistName={currentRoute.artistName} />;
      case 'settings':
        return <SettingsView initialSection={currentRoute.section} />;
      case 'home':
      default:
        return <HomeView />;
    }
  };

  const glass = isGlassTheme(theme);
  const useInPageMiniFallback = isMiniMode && !window.reZero?.miniPlayer;

  return (
    <MotionConfig reducedMotion={performanceMode || isLowPowerMode || efficiencyActive ? 'always' : 'user'}>
      {useInPageMiniFallback ? (
        <MiniPlayer />
      ) : (
        <div
          data-maximized={isMaximized ? 'true' : 'false'}
          className={`relative flex h-screen w-screen flex-col gap-3 overflow-hidden rounded-none p-3 text-[#111111] transition-colors duration-200 dark:text-[#F5F5F7] ${
            glass ? 'rz-outer-glass' : 'bg-[#EAEAEA] dark:bg-[#101012]'
          }`}
        >
          {/* Custom Background Image & Procedural Surface Texture Layer */}
          <ThemeBackdropLayer />

          {/* Dynamic 3-Color Ambient Mesh behind translucent canvas */}
          <AmbientMesh />

          <LiquidMorphView
            morphKey={pickerOpen ? 'profile-picker' : `profile:${activeProfileId}`}
            intensity="standard"
            className="relative z-10 flex min-h-0 flex-1 flex-col gap-3"
          >
            {pickerOpen ? (
              <ProfilePickerScreen />
            ) : (
              <>
                {/* Upper Shell: Left Floating Rail + Main Column (TopBar + Content Canvas + QueueDrawer) */}
                <div className="relative z-10 flex min-h-0 flex-1 gap-3">
                  <LeftRail />

                  <div className="flex min-w-0 flex-1 flex-col gap-2.5">
                    <TopBar />

                    <div className="flex min-h-0 flex-1 gap-3">
                      <main className="rz-panel relative flex min-w-0 flex-1 flex-col overflow-hidden rounded-[22px]">
                        <LiquidMorphView
                          morphKey={routeKey}
                          intensity="subtle"
                          className="h-full w-full min-h-0 flex-1"
                        >
                          {renderActiveView()}
                        </LiquidMorphView>
                      </main>

                      <QueueDrawer />
                    </div>
                  </div>
                </div>

                {/* Bottom Floating Player Dock */}
                <PlayerDock />
              </>
            )}
          </LiquidMorphView>

          {/* Fullscreen Expanded Now Playing & Synced Karaoke Lyrics Overlay */}
          {!pickerOpen && <ExpandedNowPlaying />}

          {/* Ctrl+K Frosted Spotlight Command Palette */}
          {!pickerOpen && !editorModalOpen && !deleteModalOpen && <CommandPalette />}

          {/* Create / Edit / Delete Profile Modals */}
          <ProfileEditorModal />

          {/* Floating Frosted-Glass Toast Notifications */}
          <ToastContainer />

          {/* Portal Right-Click Track Context Menu */}
          <TrackContextMenu />

          {/* Development-only Live Resource Counters (Ctrl+Shift+D) */}
          {import.meta.env.DEV && <DevResourceOverlay />}
        </div>
      )}
    </MotionConfig>
  );
};

export const App: React.FC = () => {
  if (SURFACE_MODE === 'splash') {
    return <SplashWindowApp />;
  }
  if (SURFACE_MODE === 'mini') {
    return <MiniWindowApp />;
  }
  return <MainShellApp />;
};

export default App;
