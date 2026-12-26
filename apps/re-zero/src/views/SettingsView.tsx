import React, { useEffect, useMemo, useState } from 'react';
import {
  MAX_VOLUME,
  type AudioEngineStatus,
  type CacheMaxSizeGb,
  type DiagnosticsSnapshot,
  type DiscordRpcActivityType,
  type DiscordRpcStatus,
  type DoubleClickTrackAction,
  type EfficiencyMode,
  type HotkeysConfig,
  type LogEntry,
  type LogLevel,
  type LoudnessMode,
  type MediaCacheStats,
  type SpotifyCredentialsResponse,
  type StartupPlaybackContext,
  type TexturePreset,
  type ThemeMode,
  type YtDlpCheckUpdateResponse,
  sanitizeArtistName,
  sanitizeTrackTitle,
} from '@kaijin-re-zero/shared';
import {
  AlertTriangle,
  Check,
  Copy,
  Download,
  ExternalLink,
  Eye,
  EyeOff,
  FolderOpen,
  Radio,
  RefreshCw,
  RotateCcw,
  Search,
  Server,
  ShieldCheck,
  Smartphone,
  Speaker,
  Terminal,
  Trash2,
  X,
  Zap,
} from 'lucide-react';
import { DiscordMark, SoundCloudMark, SpotifyMark, YouTubeMusicMark } from '@/components/BrandIcons';
import {
  SolidActivityIcon,
  SolidDatabaseIcon,
  SolidDesktopIcon,
  SolidInfoIcon,
  SolidKeyboardIcon,
  SolidPaletteIcon,
  SolidPlayIcon,
  SolidRemoteIcon,
} from '@/components/SolidIcons';
import { LiquidMorphPill, LiquidMorphView } from '@/components/LiquidMorph';
import { ThemePreviewCard } from '@/components/ThemePreviewCard';
import { apiClient } from '@/lib/apiClient';
import { bakeCustomBackground } from '@/lib/backgroundBaker';
import { formatFileSize, formatTime, resolveArtworkUrl } from '@/lib/format';
import { localAudioEngine, type LocalAudioDiagnostics } from '@/lib/localAudioEngine';
import { extractPaletteFromDataUrl } from '@/lib/paletteExtractor';
import {
  ALL_SETTINGS_ITEMS,
  filterSettingsNav,
  type SettingsSectionId,
} from '@/lib/settingsSearch';
import { socketClient } from '@/lib/socketClient';
import {
  DEFAULT_CUSTOM_BACKGROUND,
  DEFAULT_PREFS,
  hydrateCustomBackground,
  useConnectionStore,
} from '@/store/useConnectionStore';
import { useLibraryStore } from '@/store/useLibraryStore';
import { usePlayerStore } from '@/store/usePlayerStore';
import { useProfileStore } from '@/store/useProfileStore';
import { isDarkTheme, useUiStore } from '@/store/useUiStore';

const THEME_PRESETS: Array<{ id: ThemeMode; title: string; subtitle: string }> = [
  { id: 'light', title: 'Light', subtitle: 'Crisp alabaster & soft gray' },
  { id: 'dark', title: 'Dark', subtitle: 'Deep charcoal studio surfaces' },
  { id: 'glass-light', title: 'Frosted Glass (Light)', subtitle: 'Translucent Acrylic light glass' },
  { id: 'glass-dark', title: 'Frosted Glass (Dark)', subtitle: 'Luminous smoked Acrylic glass' },
];

const TEXTURE_PRESETS: Array<{ id: TexturePreset; label: string; previewStyle: React.CSSProperties }> = [
  {
    id: 'none',
    label: 'None',
    previewStyle: { background: 'linear-gradient(135deg, rgba(128,128,140,0.08), rgba(128,128,140,0.02))' },
  },
  {
    id: 'film-grain',
    label: 'Film Grain',
    previewStyle: {
      backgroundImage:
        'radial-gradient(rgba(255,255,255,0.22) 0.5px, transparent 0.5px), radial-gradient(rgba(0,0,0,0.18) 0.5px, transparent 0.5px)',
      backgroundSize: '4px 4px',
      backgroundPosition: '0 0, 2px 2px',
    },
  },
  {
    id: 'paper',
    label: 'Paper',
    previewStyle: {
      background:
        'repeating-linear-gradient(0deg, rgba(180,165,145,0.14) 0px, rgba(180,165,145,0.14) 1px, transparent 1px, transparent 5px)',
    },
  },
  {
    id: 'brushed-metal',
    label: 'Brushed Metal',
    previewStyle: {
      background:
        'repeating-linear-gradient(96deg, rgba(255,255,255,0.2) 0px, rgba(255,255,255,0.2) 1px, transparent 1px, transparent 4px)',
    },
  },
  {
    id: 'frosted-glass',
    label: 'Frosted Glass',
    previewStyle: {
      background:
        'linear-gradient(135deg, rgba(255,255,255,0.34), rgba(148,163,184,0.14) 55%, rgba(255,255,255,0.22))',
    },
  },
  {
    id: 'noise-gradient',
    label: 'Noise Gradient',
    previewStyle: {
      background:
        'radial-gradient(circle at 20% 20%, rgba(129,140,248,0.45), transparent 65%), radial-gradient(circle at 80% 80%, rgba(244,114,182,0.38), transparent 65%)',
    },
  },
  {
    id: 'fabric',
    label: 'Fabric',
    previewStyle: {
      backgroundImage:
        'repeating-linear-gradient(45deg, rgba(148,163,184,0.22) 0px, rgba(148,163,184,0.22) 1px, transparent 1px, transparent 5px), repeating-linear-gradient(-45deg, rgba(148,163,184,0.16) 0px, rgba(148,163,184,0.16) 1px, transparent 1px, transparent 5px)',
    },
  },
  {
    id: 'topographic',
    label: 'Topographic',
    previewStyle: {
      backgroundImage:
        'repeating-radial-gradient(circle at 30% 70%, transparent 0px, transparent 6px, rgba(148,163,184,0.28) 6px, rgba(148,163,184,0.28) 7px)',
    },
  },
];

const HOTKEY_ROWS: Array<{ key: keyof HotkeysConfig; label: string; desc: string }> = [
  { key: 'playPause', label: 'Play / Pause', desc: 'Toggle active playback globally' },
  { key: 'next', label: 'Next Track', desc: 'Skip to the next queued track' },
  { key: 'previous', label: 'Previous Track', desc: 'Restart track or go back' },
  { key: 'stop', label: 'Stop Playback', desc: 'Stop playback and clear active state' },
  {
    key: 'miniPlayer',
    label: 'Toggle Mini-Player',
    desc: 'Switch between full shell and compact pill',
  },
];

const LOUDNESS_MODES: Array<{ id: LoudnessMode; label: string; lufs: string }> = [
  { id: 'quiet', label: 'Quiet', lufs: '-18 LUFS' },
  { id: 'normal', label: 'Normal', lufs: '-14 LUFS' },
  { id: 'loud', label: 'Loud', lufs: '-11 LUFS' },
];

const CACHE_LIMIT_OPTIONS: Array<{ value: CacheMaxSizeGb; label: string; hint: string }> = [
  { value: 1, label: '1 GB', hint: 'About 500 songs. Oldest are removed first.' },
  { value: 3, label: '3 GB', hint: 'About 1500 songs. Oldest are removed first.' },
  { value: 10, label: '10 GB', hint: 'About 5000 songs. Oldest are removed first.' },
  { value: null, label: 'No limit', hint: 'Cache grows freely until you clear it.' },
];

interface AudioOutputDeviceOption {
  deviceId: string;
  label: string;
}

function keyEventToAccelerator(e: KeyboardEvent): string | null {
  if (['Control', 'Shift', 'Alt', 'Meta'].includes(e.key)) return null;

  const mediaKeys: Record<string, string> = {
    MediaPlayPause: 'MediaPlayPause',
    MediaTrackNext: 'MediaNextTrack',
    MediaTrackPrevious: 'MediaPreviousTrack',
    MediaStop: 'MediaStop',
  };
  if (mediaKeys[e.key]) return mediaKeys[e.key];

  const parts: string[] = [];
  if (e.ctrlKey || e.metaKey) parts.push('CommandOrControl');
  if (e.altKey) parts.push('Alt');
  if (e.shiftKey) parts.push('Shift');

  let keyName = e.key;
  if (keyName === ' ') keyName = 'Space';
  else if (keyName.length === 1) keyName = keyName.toUpperCase();
  else if (keyName.startsWith('Arrow')) keyName = keyName.replace('Arrow', '');

  parts.push(keyName);
  return parts.join('+');
}

function renderSectionIcon(id: SettingsSectionId): React.ReactNode {
  switch (id) {
    case 'playback':
      return <SolidPlayIcon size={14} />;
    case 'shortcuts':
      return <SolidKeyboardIcon size={14} />;
    case 'appearance':
      return <SolidPaletteIcon size={14} />;
    case 'desktop':
      return <SolidDesktopIcon size={14} />;
    case 'performance':
      return <Zap size={14} strokeWidth={2.2} />;
    case 'sources':
      return <Radio size={14} strokeWidth={2.2} />;
    case 'discord':
      return <DiscordMark size={14} />;
    case 'remote':
      return <SolidRemoteIcon size={14} />;
    case 'cache':
      return <SolidDatabaseIcon size={14} />;
    case 'diagnostics':
      return <SolidActivityIcon size={14} />;
    case 'about':
      return <SolidInfoIcon size={14} />;
  }
}

interface ToggleSwitchProps {
  checked: boolean;
  onChange: (next: boolean) => void;
  label: string;
  description: string;
  disabled?: boolean;
}

const ToggleSwitch: React.FC<ToggleSwitchProps> = ({
  checked,
  onChange,
  label,
  description,
  disabled,
}) => (
  <div className={`flex items-center justify-between gap-4 py-1.5 ${disabled ? 'opacity-50' : ''}`}>
    <div className="min-w-0">
      <p className="text-[13.5px] font-semibold text-[#111111] dark:text-[#F5F5F7]">{label}</p>
      <p className="mt-0.5 text-[12px] text-[#6E6E73] dark:text-[#98989F]">{description}</p>
    </div>
    <button
      type="button"
      role="switch"
      disabled={disabled}
      aria-checked={checked}
      onClick={() => onChange(!checked)}
      className={`relative h-6 w-11 shrink-0 rounded-full transition-colors duration-200 ${
        checked ? 'bg-[#111111] dark:bg-[#F5F5F7]' : 'bg-black/[0.14] dark:bg-white/[0.16]'
      }`}
    >
      <span
        className={`absolute top-0.5 left-0.5 h-5 w-5 rounded-full shadow-xs transition-transform duration-200 ${
          checked
            ? 'translate-x-5 bg-white dark:bg-[#111111]'
            : 'translate-x-0 bg-white dark:bg-[#D4D4D8]'
        }`}
      />
    </button>
  </div>
);

interface SliderControlProps {
  label: string;
  valueLabel: string;
  value: number;
  min: number;
  max: number;
  step?: number;
  disabled?: boolean;
  onChange: (val: number) => void;
  onCommit?: (val: number) => void;
}

const SliderControl: React.FC<SliderControlProps> = ({
  label,
  valueLabel,
  value,
  min,
  max,
  step = 1,
  disabled,
  onChange,
  onCommit,
}) => {
  const pct = max > min ? Math.max(0, Math.min(100, ((value - min) / (max - min)) * 100)) : 0;
  return (
    <div className={disabled ? 'opacity-45 pointer-events-none' : ''}>
      <div className="mb-1.5 flex items-center justify-between">
        <span className="text-[12.5px] font-semibold text-[#111111] dark:text-[#F5F5F7]">
          {label}
        </span>
        <span className="text-[12px] font-semibold tabular-nums text-[#6E6E73] dark:text-[#98989F]">
          {valueLabel}
        </span>
      </div>
      <div className="relative flex h-7 items-center">
        <div className="pointer-events-none absolute inset-x-0 h-1.5 overflow-hidden rounded-full bg-black/[0.1] dark:bg-white/[0.14]">
          <div
            className="h-full rounded-full bg-[#111111] dark:bg-[#F5F5F7]"
            style={{ width: `${pct}%` }}
          />
        </div>
        <input
          type="range"
          min={min}
          max={max}
          step={step}
          value={value}
          disabled={disabled}
          onChange={(e) => onChange(Number(e.target.value))}
          onPointerUp={onCommit ? (e) => onCommit(Number(e.currentTarget.value)) : undefined}
          onKeyUp={onCommit ? (e) => onCommit(Number(e.currentTarget.value)) : undefined}
          onBlur={onCommit ? (e) => onCommit(Number(e.currentTarget.value)) : undefined}
          className="rz-range relative z-10 w-full"
        />
      </div>
    </div>
  );
};

interface SettingsViewProps {
  initialSection?: SettingsSectionId;
}

export const SettingsView: React.FC<SettingsViewProps> = ({ initialSection }) => {
  const preferences = useConnectionStore((s) => s.preferences);
  const status = useConnectionStore((s) => s.status);
  const lastError = useConnectionStore((s) => s.lastError);
  const audioEngineStatus = useConnectionStore((s) => s.audioEngineStatus);
  const bridgeSettings = useConnectionStore((s) => s.bridgeSettings);
  const remoteStatus = useConnectionStore((s) => s.remoteStatus);
  const setRemoteStatus = useConnectionStore((s) => s.setRemoteStatus);
  const updatePreferences = useConnectionStore((s) => s.updatePreferences);
  const updateBridgeSettings = useConnectionStore((s) => s.updateBridgeSettings);
  const connectBridge = useConnectionStore((s) => s.connectBridge);
  const refreshAudioEngineStatus = useConnectionStore((s) => s.refreshAudioEngineStatus);

  const localFilesCount = useLibraryStore((s) => s.localFiles.length);
  const localMusicDir = useLibraryStore((s) => s.localMusicDir);
  const rescanningLocal = useLibraryStore((s) => s.rescanningLocal);
  const rescanLocalFiles = useLibraryStore((s) => s.rescanLocalFiles);
  const fetchLocalFiles = useLibraryStore((s) => s.fetchLocalFiles);
  const clearListeningHistory = useLibraryStore((s) => s.clearListeningHistory);
  const fetchCachedTracks = useLibraryStore((s) => s.fetchCachedTracks);

  const player = usePlayerStore((s) => s.player);
  const displayPositionMs = usePlayerStore((s) => s.displayPositionMs);
  const pushToast = useUiStore((s) => s.pushToast);
  const goBack = useUiStore((s) => s.goBack);
  const canGoBack = useUiStore((s) => s.canGoBack);
  const pushRoute = useUiStore((s) => s.pushRoute);
  const isLowPowerMode = useUiStore((s) => s.isLowPowerMode);
  const efficiencyState = useUiStore((s) => s.efficiencyState);
  const setEfficiencyState = useUiStore((s) => s.setEfficiencyState);
  const customBackgroundDataUrl = useUiStore((s) => s.customBackgroundDataUrl);
  const setCustomBackgroundDataUrl = useUiStore((s) => s.setCustomBackgroundDataUrl);

  const [bgUploading, setBgUploading] = useState(false);

  const [activeSection, setActiveSection] = useState<SettingsSectionId>(
    initialSection ?? 'playback',
  );
  const [searchQuery, setSearchQuery] = useState('');

  // Sources & Audio Engine state
  const [sourcesStatus, setSourcesStatus] = useState<AudioEngineStatus | null>(audioEngineStatus);
  const [spotifyCredsStatus, setSpotifyCredsStatus] = useState<SpotifyCredentialsResponse | null>(
    null,
  );
  const [spotifyClientId, setSpotifyClientId] = useState('');
  const [spotifyClientSecret, setSpotifyClientSecret] = useState('');
  const [showSpotifySecret, setShowSpotifySecret] = useState(false);
  const [savingSpotify, setSavingSpotify] = useState(false);
  const [ytDlpCheck, setYtDlpCheck] = useState<YtDlpCheckUpdateResponse | null>(null);
  const [checkingYtDlp, setCheckingYtDlp] = useState(false);
  const [updatingYtDlp, setUpdatingYtDlp] = useState(false);
  const [ytDlpFeedback, setYtDlpFeedback] = useState<string | null>(null);

  // Discord Rich Presence state
  const [discordStatus, setDiscordStatus] = useState<DiscordRpcStatus | null>(null);
  const [discordClientIdInput, setDiscordClientIdInput] = useState(
    preferences.discordRpcClientId ?? '',
  );
  const [savingDiscordId, setSavingDiscordId] = useState(false);

  useEffect(() => {
    setDiscordClientIdInput(preferences.discordRpcClientId ?? '');
  }, [preferences.discordRpcClientId]);

  useEffect(() => {
    if (activeSection !== 'discord') return;
    let active = true;
    const rpcApi = window.reZero?.discordRpc;
    if (!rpcApi) return;
    void rpcApi
      .getStatus()
      .then((s) => {
        if (active) setDiscordStatus(s);
      })
      .catch(() => undefined);
    const unsub = rpcApi.onStatusChange((s) => {
      if (active) setDiscordStatus(s);
    });
    return () => {
      active = false;
      unsub();
    };
  }, [activeSection]);

  useEffect(() => {
    if (initialSection) {
      setActiveSection(initialSection);
    }
  }, [initialSection]);

  useEffect(() => {
    if (audioEngineStatus) {
      setSourcesStatus(audioEngineStatus);
    }
  }, [audioEngineStatus]);

  // Bridge & playback defaults form states
  const [bridgeUrlInput, setBridgeUrlInput] = useState(preferences.bridgeUrl);
  const [bridgeTokenInput, setBridgeTokenInput] = useState(preferences.bridgeToken);
  const [showToken, setShowToken] = useState(false);
  const [savingBridge, setSavingBridge] = useState(false);
  const [defaultVolume, setDefaultVolume] = useState(bridgeSettings?.defaultVolume ?? 80);
  const [copiedRemoteUrl, setCopiedRemoteUrl] = useState(false);
  const [remoteBusy, setRemoteBusy] = useState(false);

  // Hotkeys state
  const [recordingKey, setRecordingKey] = useState<keyof HotkeysConfig | null>(null);
  const [failedHotkeys, setFailedHotkeys] = useState<string[]>([]);

  // Diagnostics state
  const [diag, setDiag] = useState<DiagnosticsSnapshot | null>(null);
  const [localDiag, setLocalDiag] = useState<LocalAudioDiagnostics | null>(null);
  const [diagLoading, setDiagLoading] = useState(false);
  const [liveLogs, setLiveLogs] = useState<LogEntry[]>([]);
  const [logLevelFilter, setLogLevelFilter] = useState<'all' | LogLevel>('all');
  const [logSearch, setLogSearch] = useState('');
  const [restartingBackend, setRestartingBackend] = useState(false);

  // Cache & History state
  const [cacheStats, setCacheStats] = useState<MediaCacheStats | null>(null);
  const [cacheBusy, setCacheBusy] = useState(false);
  const [confirmClearHistory, setConfirmClearHistory] = useState(false);
  const [clearingHistory, setClearingHistory] = useState(false);

  // Audio output devices & default music folder
  const [audioOutputDevices, setAudioOutputDevices] = useState<AudioOutputDeviceOption[]>([
    { deviceId: 'default', label: 'System Default (Windows)' },
  ]);
  const [refreshingDevices, setRefreshingDevices] = useState(false);
  const [defaultMusicDir, setDefaultMusicDir] = useState<string>('');

  const filteredGroups = useMemo(() => filterSettingsNav(searchQuery), [searchQuery]);

  // Keep activeSection visible when search narrows the list
  useEffect(() => {
    const visibleIds = filteredGroups.flatMap((g) => g.items.map((i) => i.id));
    if (visibleIds.length > 0 && !visibleIds.includes(activeSection)) {
      setActiveSection(visibleIds[0]);
    }
  }, [filteredGroups, activeSection]);

  const activeMeta = useMemo(
    () => ALL_SETTINGS_ITEMS.find((i) => i.id === activeSection) ?? ALL_SETTINGS_ITEMS[0],
    [activeSection],
  );

  const enumerateOutputDevices = async () => {
    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.enumerateDevices) return;
    setRefreshingDevices(true);
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      const outputs = devices.filter((d) => d.kind === 'audiooutput');
      const seen = new Set<string>();
      const next: AudioOutputDeviceOption[] = [];
      let hasDefault = false;
      outputs.forEach((d, idx) => {
        const id = d.deviceId || 'default';
        if (seen.has(id)) return;
        seen.add(id);
        if (id === 'default') hasDefault = true;
        const cleanLabel = d.label?.trim();
        next.push({
          deviceId: id,
          label:
            cleanLabel ||
            (id === 'default' ? 'System Default (Windows)' : `Audio Output ${idx + 1}`),
        });
      });
      if (!hasDefault) {
        next.unshift({ deviceId: 'default', label: 'System Default (Windows)' });
      }
      setAudioOutputDevices(next);
    } catch {
      // Ignore restricted environments
    } finally {
      setRefreshingDevices(false);
    }
  };

  useEffect(() => {
    if (activeSection !== 'playback') return;
    void enumerateOutputDevices();
    const mediaDevices = typeof navigator !== 'undefined' ? navigator.mediaDevices : undefined;
    if (!mediaDevices?.addEventListener) return;
    const onDeviceChange = () => void enumerateOutputDevices();
    mediaDevices.addEventListener('devicechange', onDeviceChange);
    return () => mediaDevices.removeEventListener('devicechange', onDeviceChange);
  }, [activeSection]);

  useEffect(() => {
    let mounted = true;
    if (window.reZero?.getDefaultMusicDir) {
      void window.reZero
        .getDefaultMusicDir()
        .then((dir) => {
          if (mounted && dir) setDefaultMusicDir(dir);
        })
        .catch(() => undefined);
    }
    return () => {
      mounted = false;
    };
  }, []);

  useEffect(() => {
    setBridgeUrlInput(preferences.bridgeUrl);
    setBridgeTokenInput(preferences.bridgeToken);
  }, [preferences.bridgeUrl, preferences.bridgeToken]);

  useEffect(() => {
    if (bridgeSettings) {
      setDefaultVolume(bridgeSettings.defaultVolume);
    }
  }, [bridgeSettings]);

  // Fetch Sources & Spotify status when opening Sources section
  useEffect(() => {
    if (activeSection !== 'sources') return;
    let active = true;
    void refreshAudioEngineStatus().then((next) => {
      if (active && next) setSourcesStatus(next);
    });
    if (status === 'connected') {
      void apiClient
        .getSpotifyCredentialsStatus()
        .then((res) => {
          if (active) setSpotifyCredsStatus(res);
        })
        .catch(() => undefined);
    }
    return () => {
      active = false;
    };
  }, [activeSection, status, refreshAudioEngineStatus]);

  // Fetch LAN Remote status when opening Remote section
  useEffect(() => {
    if (activeSection !== 'remote' || status !== 'connected') return;
    void apiClient.getRemoteStatus().then(setRemoteStatus).catch(() => undefined);
  }, [activeSection, status, setRemoteStatus]);

  // Fetch Cache stats when opening Cache & Storage section
  useEffect(() => {
    if (activeSection !== 'cache' || status !== 'connected') return;
    void apiClient.getCacheStats().then(setCacheStats).catch(() => undefined);
  }, [activeSection, status]);

  // Fetch Diagnostics + subscribe to live log stream (paused when isLowPowerMode)
  useEffect(() => {
    if (activeSection !== 'diagnostics') return;
    let active = true;
    const readLocalDiag = () => {
      try {
        setLocalDiag(localAudioEngine.getDiagnostics());
      } catch {
        // Ignore
      }
    };
    readLocalDiag();
    const diagTimer = isLowPowerMode ? null : window.setInterval(readLocalDiag, 2000);

    const loadDiag = async () => {
      setDiagLoading(true);
      try {
        const snap = await apiClient.getDiagnostics();
        if (active) {
          setDiag(snap);
          setLiveLogs(snap.recentLogs);
        }
      } catch {
        // Offline
      } finally {
        if (active) setDiagLoading(false);
      }
    };
    void loadDiag();

    const unsub = socketClient.subscribeDiagnostics((entry) => {
      setLiveLogs((prev) => [...prev.slice(-299), entry]);
    });
    return () => {
      active = false;
      if (diagTimer !== null) window.clearInterval(diagTimer);
      unsub();
    };
  }, [activeSection, isLowPowerMode]);

  // Keybind recorder listener
  useEffect(() => {
    if (!recordingKey) return;
    const onKeyDown = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();
      if (e.key === 'Escape') {
        setRecordingKey(null);
        return;
      }
      const accel = keyEventToAccelerator(e);
      if (!accel) return;
      const nextHotkeys: HotkeysConfig = {
        ...preferences.hotkeys,
        [recordingKey]: accel,
      };
      setRecordingKey(null);
      void applyHotkeysConfig(nextHotkeys, preferences.globalMediaKeysEnabled);
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [recordingKey, preferences.hotkeys, preferences.globalMediaKeysEnabled]);

  const applyHotkeysConfig = async (hotkeys: HotkeysConfig, enabled: boolean) => {
    await updatePreferences({ hotkeys, globalMediaKeysEnabled: enabled });
    if (window.reZero?.hotkeys?.register) {
      const res = await window.reZero.hotkeys.register(hotkeys, enabled);
      setFailedHotkeys(res.failed ?? []);
      if (res.failed && res.failed.length > 0) {
        pushToast('warning', `Hotkey conflict: ${res.failed.join(', ')}`);
      } else {
        pushToast('success', enabled ? 'Global hotkeys registered' : 'Global hotkeys disabled');
      }
    }
  };

  const handleSaveConnection = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingBridge(true);
    try {
      await updatePreferences({
        bridgeUrl: bridgeUrlInput.trim(),
        bridgeToken: bridgeTokenInput.trim(),
      });
      pushToast('info', 'Reconnecting to Kaijin bridge…');
    } finally {
      setSavingBridge(false);
    }
  };

  const handlePickMusicFolder = async () => {
    if (!window.reZero?.pickMusicFolder) {
      pushToast('warning', 'Native folder picker is available in the Spotibai desktop app');
      return;
    }
    const picked = await window.reZero.pickMusicFolder();
    if (!picked) return;
    const updated = await updateBridgeSettings({ musicDir: picked });
    if (updated) {
      await rescanLocalFiles();
      await fetchLocalFiles();
    }
  };

  const handleSavePlaybackDefaults = async (e: React.FormEvent) => {
    e.preventDefault();
    await updateBridgeSettings({
      defaultVolume,
    });
  };

  const handleOutputDeviceChange = async (deviceId: string) => {
    await updatePreferences({ audioOutputDeviceId: deviceId });
    try {
      await localAudioEngine.setOutputDevice(deviceId);
    } catch {
      pushToast('warning', 'Could not switch audio output device');
    }
  };

  const handleCrossfadeChange = (enabled: boolean, durationSec: number) => {
    void updatePreferences({ crossfadeEnabled: enabled, crossfadeDurationSec: durationSec });
    localAudioEngine.setCrossfade(enabled, durationSec);
  };

  const handleLoudnessChange = (enabled: boolean, mode: LoudnessMode) => {
    void updatePreferences({ loudnessNormalization: enabled, loudnessMode: mode });
    localAudioEngine.setLoudnessConfig(enabled, mode);
    if (status === 'connected') {
      void updateBridgeSettings({ loudnessNormalization: enabled, loudnessMode: mode });
    }
  };

  const handleSetCacheLimit = async (maxCacheSizeGb: CacheMaxSizeGb) => {
    setCacheBusy(true);
    try {
      await updatePreferences({ maxCacheSizeGb });
      if (status === 'connected') {
        const nextStats = await apiClient.patchCacheConfig({ maxCacheSizeGb });
        setCacheStats(nextStats);
      }
      pushToast(
        'success',
        maxCacheSizeGb === null
          ? 'Cache size set to unlimited'
          : `Maximum cache size set to ${maxCacheSizeGb} GB`,
      );
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : 'Failed to update cache limit');
    } finally {
      setCacheBusy(false);
    }
  };

  const handleClearCache = async () => {
    setCacheBusy(true);
    try {
      const nextStats = await apiClient.clearCache();
      setCacheStats(nextStats);
      void fetchCachedTracks();
      pushToast('success', 'Local media cache cleared');
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : 'Failed to clear cache');
    } finally {
      setCacheBusy(false);
    }
  };

  const handleOpenCacheFolder = async () => {
    if (!window.reZero?.openCacheFolder) {
      pushToast('warning', 'Cache folder can only be opened in the Spotibai desktop app');
      return;
    }
    const ok = await window.reZero.openCacheFolder();
    if (!ok) pushToast('warning', 'Could not open cache folder');
  };

  const handleClearHistoryConfirm = async () => {
    setClearingHistory(true);
    try {
      await clearListeningHistory();
      setConfirmClearHistory(false);
    } finally {
      setClearingHistory(false);
    }
  };

  const handleToggleRemote = async (enabled: boolean) => {
    setRemoteBusy(true);
    try {
      const next = await apiClient.toggleRemote(enabled);
      setRemoteStatus(next);
      pushToast('success', enabled ? 'LAN Mobile Remote enabled' : 'LAN Mobile Remote disabled');
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : 'Could not toggle LAN Remote');
    } finally {
      setRemoteBusy(false);
    }
  };

  const handleRegenerateRemote = async () => {
    setRemoteBusy(true);
    try {
      const next = await apiClient.regenerateRemote();
      setRemoteStatus(next);
      pushToast('success', 'Generated new LAN pair code');
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : 'Could not regenerate pair code');
    } finally {
      setRemoteBusy(false);
    }
  };

  const handleCopyRemoteUrl = async () => {
    const url = remoteStatus?.lanUrl;
    if (!url) return;
    try {
      await navigator.clipboard.writeText(url);
      setCopiedRemoteUrl(true);
      pushToast('success', 'Remote URL copied');
      window.setTimeout(() => setCopiedRemoteUrl(false), 2000);
    } catch {
      pushToast('error', 'Failed to copy Remote URL');
    }
  };

  const handleSaveSpotifyCredentials = async (e: React.FormEvent) => {
    e.preventDefault();
    const id = spotifyClientId.trim();
    const secret = spotifyClientSecret.trim();
    if (!id || !secret) {
      pushToast('warning', 'Enter both Spotify Client ID and Client Secret');
      return;
    }
    setSavingSpotify(true);
    try {
      const next = await apiClient.saveSpotifyCredentials({
        clientId: id,
        clientSecret: secret,
      });
      setSpotifyCredsStatus(next);
      setSpotifyClientId('');
      setSpotifyClientSecret('');
      const refreshed = await refreshAudioEngineStatus();
      if (refreshed) setSourcesStatus(refreshed);
      void useConnectionStore.getState().checkHealth();
      pushToast('success', 'Spotify credentials saved locally');
    } catch (err) {
      pushToast(
        'error',
        err instanceof Error ? err.message : 'Failed to save Spotify credentials',
      );
    } finally {
      setSavingSpotify(false);
    }
  };

  const handleClearSpotifyCredentials = async () => {
    setSavingSpotify(true);
    try {
      const next = await apiClient.clearSpotifyCredentials();
      setSpotifyCredsStatus(next);
      setSpotifyClientId('');
      setSpotifyClientSecret('');
      const refreshed = await refreshAudioEngineStatus();
      if (refreshed) setSourcesStatus(refreshed);
      void useConnectionStore.getState().checkHealth();
      pushToast('info', 'Spotify credentials cleared — using Public Links mode');
    } catch (err) {
      pushToast(
        'error',
        err instanceof Error ? err.message : 'Failed to clear Spotify credentials',
      );
    } finally {
      setSavingSpotify(false);
    }
  };

  const handleCheckYtDlpUpdate = async () => {
    setCheckingYtDlp(true);
    setYtDlpFeedback(null);
    try {
      const res =
        status === 'connected'
          ? await apiClient.checkYtDlpUpdate()
          : window.reZero?.audioSource?.checkYtDlpUpdate
            ? await window.reZero.audioSource.checkYtDlpUpdate()
            : null;
      if (!res) {
        pushToast('warning', 'Audio engine is offline');
        return;
      }
      setYtDlpCheck(res);
      if (res.error) {
        setYtDlpFeedback(res.error);
      } else if (res.updateAvailable && res.latestVersion) {
        setYtDlpFeedback(`Update available: ${res.latestVersion}`);
      } else {
        setYtDlpFeedback(
          res.currentVersion
            ? `Up to date (${res.currentVersion})`
            : 'Audio engine is up to date',
        );
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to check for updates';
      setYtDlpFeedback(msg);
      pushToast('error', msg);
    } finally {
      setCheckingYtDlp(false);
    }
  };

  const handleUpdateYtDlp = async () => {
    setUpdatingYtDlp(true);
    setYtDlpFeedback(null);
    try {
      const res =
        status === 'connected'
          ? await apiClient.updateYtDlp()
          : window.reZero?.audioSource?.updateYtDlp
            ? await window.reZero.audioSource.updateYtDlp()
            : null;
      if (!res) {
        pushToast('warning', 'Audio engine is offline');
        return;
      }
      setYtDlpFeedback(res.message);
      setYtDlpCheck((prev) =>
        prev
          ? {
              ...prev,
              currentVersion: res.version ?? prev.currentVersion,
              updateAvailable: false,
              source: res.source,
            }
          : null,
      );
      const refreshed = await refreshAudioEngineStatus();
      if (refreshed) setSourcesStatus(refreshed);
      pushToast(res.updated ? 'success' : 'info', res.message);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Audio engine update failed';
      setYtDlpFeedback(msg);
      pushToast('error', msg);
    } finally {
      setUpdatingYtDlp(false);
    }
  };

  const handleRestartBackend = async () => {
    if (!window.reZero?.backend?.restart) {
      pushToast('warning', 'Backend auto-restart is only available in the desktop shell');
      return;
    }
    setRestartingBackend(true);
    try {
      await window.reZero.backend.restart();
      pushToast('info', 'Restarting Kaijin backend…');
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : 'Restart failed');
    } finally {
      setRestartingBackend(false);
    }
  };

  const handleCopyDebugSnapshot = async () => {
    const payload = {
      capturedAt: new Date().toISOString(),
      connectionStatus: status,
      theme: preferences.theme,
      performanceMode: preferences.performanceMode,
      playerStateVersion: player.stateVersion,
      diagnostics: diag,
      recentLogs: liveLogs.slice(-60),
    };
    try {
      await navigator.clipboard.writeText(JSON.stringify(payload, null, 2));
      pushToast('success', 'Debug snapshot copied to clipboard');
    } catch {
      pushToast('error', 'Could not copy debug snapshot');
    }
  };

  const loudnessEnabled =
    preferences.loudnessNormalization ?? bridgeSettings?.loudnessNormalization ?? false;
  const loudnessMode: LoudnessMode =
    preferences.loudnessMode ?? bridgeSettings?.loudnessMode ?? 'normal';
  const crossfadeEnabled = preferences.crossfadeEnabled ?? false;
  const crossfadeDurationSec = preferences.crossfadeDurationSec ?? 4;
  const selectedOutputDeviceId = preferences.audioOutputDeviceId || 'default';
  const activeMaxCacheGb: CacheMaxSizeGb =
    cacheStats?.maxCacheSizeGb !== undefined
      ? cacheStats.maxCacheSizeGb
      : (preferences.maxCacheSizeGb ?? 3);

  const resolvedLocalDiagDeviceLabel = useMemo(() => {
    const id = localDiag?.outputDeviceId || selectedOutputDeviceId;
    if (!id || id === 'default') return 'System Default';
    return audioOutputDevices.find((d) => d.deviceId === id)?.label ?? id;
  }, [localDiag?.outputDeviceId, selectedOutputDeviceId, audioOutputDevices]);

  const filteredLogs = useMemo(() => {
    const q = logSearch.trim().toLowerCase();
    return liveLogs.filter((entry) => {
      if (logLevelFilter !== 'all' && entry.level !== logLevelFilter) return false;
      if (
        q &&
        !entry.message.toLowerCase().includes(q) &&
        !entry.scope.toLowerCase().includes(q)
      ) {
        return false;
      }
      return true;
    });
  }, [liveLogs, logLevelFilter, logSearch]);

  const statusPill = (() => {
    switch (status) {
      case 'connected':
        return {
          text: 'Connected',
          cls: 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-400',
          dot: 'bg-emerald-500',
        };
      case 'connecting':
        return {
          text: 'Connecting…',
          cls: 'bg-amber-500/12 text-amber-700 dark:text-amber-400',
          dot: 'bg-amber-400 animate-pulse',
        };
      case 'unauthorized':
        return {
          text: 'Auth Error',
          cls: 'bg-rose-500/12 text-rose-700 dark:text-rose-400',
          dot: 'bg-rose-500',
        };
      default:
        return {
          text: 'Offline',
          cls: 'bg-rose-500/12 text-rose-700 dark:text-rose-400',
          dot: 'bg-rose-500',
        };
    }
  })();

  const totalUsedBytes = cacheStats?.totalUsedBytes ?? 0;
  const yourMusicBytes = cacheStats?.yourMusicBytes ?? 0;
  const cacheBytes = cacheStats?.cacheBytes ?? 0;
  const musicSharePct = totalUsedBytes > 0 ? Math.min(100, (yourMusicBytes / totalUsedBytes) * 100) : 0;
  const cacheSharePct = totalUsedBytes > 0 ? Math.min(100 - musicSharePct, (cacheBytes / totalUsedBytes) * 100) : 0;

  const activeCacheLimitMeta =
    CACHE_LIMIT_OPTIONS.find((opt) => opt.value === activeMaxCacheGb) ?? CACHE_LIMIT_OPTIONS[1];

  const cardCls =
    'rounded-2xl border border-black/[0.06] bg-black/[0.02] p-5 dark:border-white/[0.07] dark:bg-white/[0.03]';

  const handleCloseSettings = () => {
    if (canGoBack()) {
      goBack();
    } else {
      pushRoute({ view: 'home' });
    }
  };

  const patchCustomBg = (patch: Partial<typeof preferences.customBackground>) => {
    void updatePreferences({
      customBackground: {
        ...preferences.customBackground,
        ...patch,
      },
    });
  };

  const handleUploadCustomBackground = async () => {
    if (!window.reZero?.backgrounds?.pickAndImport) {
      pushToast('error', 'Custom background upload requires the desktop app.');
      return;
    }
    setBgUploading(true);
    try {
      const res = await window.reZero.backgrounds.pickAndImport();
      if (res.canceled) return;
      if (!res.ok || !res.fileName || !res.dataUrl) {
        pushToast('error', res.error || 'Failed to import background image.');
        return;
      }

      const dark = isDarkTheme(preferences.theme);
      const palette = await extractPaletteFromDataUrl(res.dataUrl, dark);
      setCustomBackgroundDataUrl(res.dataUrl);
      const nextBg = {
        ...preferences.customBackground,
        enabled: true,
        imageFileName: res.fileName,
        accentOverride: null,
        surfaceOverride: null,
        textOverride: null,
        extractedPalette: palette,
      };
      const baked = await bakeCustomBackground(res.dataUrl, {
        blurPx: nextBg.blurPx,
        dimPercent: nextBg.dimPercent,
        dark,
      }).catch(() => null);
      if (baked?.dataUrl) {
        useUiStore.getState().setCustomBackgroundBakedUrl(baked.dataUrl);
        void window.reZero?.backgrounds
          ?.saveBaked?.(res.fileName, baked.dataUrl, nextBg.blurPx, nextBg.dimPercent, dark)
          .catch(() => undefined);
      }
      await updatePreferences({ customBackground: nextBg });
      pushToast('success', 'Custom background applied with WCAG AA color sync');
    } catch (err) {
      pushToast(
        'error',
        err instanceof Error ? err.message : 'Could not analyze background image.',
      );
    } finally {
      setBgUploading(false);
    }
  };

  const handleRemoveCustomBackground = async () => {
    await window.reZero?.backgrounds?.clear?.();
    useUiStore.getState().setCustomBackgroundPreviewing(false);
    setCustomBackgroundDataUrl(null);
    await updatePreferences({
      customBackground: { ...DEFAULT_CUSTOM_BACKGROUND },
    });
    pushToast('info', 'Custom background removed');
  };

  const handleSetEfficiencyMode = async (mode: EfficiencyMode) => {
    if (window.reZero?.efficiency?.setMode) {
      try {
        const nextState = await window.reZero.efficiency.setMode(mode);
        setEfficiencyState(nextState);
        document.documentElement.classList.toggle('rz-efficiency-mode', nextState.active);
      } catch {
        // Fall through to preferences save
      }
    }
    await updatePreferences({
      efficiencyMode: mode,
      performanceMode: mode === 'on',
    });
    pushToast(
      'success',
      mode === 'auto'
        ? 'Efficiency Mode set to Automatic'
        : mode === 'on'
          ? 'Efficiency Mode enabled'
          : 'Efficiency Mode turned off',
    );
  };

  const efficiencyModeValue: EfficiencyMode =
    efficiencyState?.mode ?? preferences.efficiencyMode ?? (preferences.performanceMode ? 'on' : 'auto');
  const efficiencyReasonLabel = (() => {
    if (!efficiencyState?.active) return 'Standby — Full Quality';
    switch (efficiencyState.reason) {
      case 'manual':
        return 'Active — Manual';
      case 'battery':
        return 'Active — Battery';
      case 'power-saver':
        return 'Active — Power Saver';
      case 'fullscreen-game':
        return 'Active — Fullscreen Game';
      case 'unfocused':
        return 'Active — Unfocused';
      default:
        return 'Active';
    }
  })();

  return (
    <div className="flex h-full min-h-0 w-full overflow-hidden">
      {/* Left Split-Pane Navigation Sidebar */}
      <aside className="flex w-[236px] shrink-0 flex-col border-r border-black/[0.06] bg-black/[0.015] p-3.5 dark:border-white/[0.07] dark:bg-white/[0.015]">
        {/* Search settings input */}
        <div className="relative mb-3">
          <Search
            size={14}
            className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-[#6E6E73] dark:text-[#98989F]"
          />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Search settings..."
            aria-label="Search settings"
            className="h-9 w-full rounded-xl border border-black/[0.07] bg-black/[0.04] pl-8 pr-8 text-[12.5px] text-[#111111] placeholder:text-[#6E6E73] outline-none transition focus:border-black/25 focus:bg-white dark:border-white/[0.08] dark:bg-white/[0.06] dark:text-[#F5F5F7] dark:placeholder:text-[#98989F] dark:focus:border-white/25 dark:focus:bg-[#1E1E22]"
          />
          {searchQuery && (
            <button
              type="button"
              onClick={() => setSearchQuery('')}
              aria-label="Clear search"
              className="absolute right-2 top-1/2 -translate-y-1/2 rounded-full p-1 text-[#6E6E73] hover:text-[#111111] dark:text-[#98989F] dark:hover:text-white"
            >
              <X size={12} />
            </button>
          )}
        </div>

        {/* Grouped Navigation */}
        <nav className="rz-scroll flex-1 space-y-3 overflow-y-auto pr-0.5" aria-label="Settings sections">
          {filteredGroups.length === 0 ? (
            <div className="px-2 py-8 text-center text-[12px] text-[#6E6E73] dark:text-[#98989F]">
              No matching settings
            </div>
          ) : (
            filteredGroups.map((group) => (
              <div key={group.id}>
                <p className="mb-1 px-2.5 text-[11px] font-semibold tracking-wide text-[#6E6E73] dark:text-[#8E8E96]">
                  {group.label}
                </p>
                <div className="flex flex-col gap-0.5">
                  {group.items.map((item) => {
                    const active = activeSection === item.id;
                    return (
                      <button
                        key={item.id}
                        type="button"
                        onClick={() => setActiveSection(item.id)}
                        className={`relative flex w-full items-center gap-2.5 rounded-xl px-2.5 py-1.5 text-left text-[13px] font-medium transition ${
                          active
                            ? 'text-[#111111] font-semibold dark:text-[#F5F5F7]'
                            : 'text-[#55555B] hover:bg-black/[0.04] hover:text-[#111111] dark:text-[#A1A1AA] dark:hover:bg-white/[0.06] dark:hover:text-[#F5F5F7]'
                        }`}
                      >
                        {active && (
                          <LiquidMorphPill
                            layoutId="settings-nav-pill"
                            intensity="standard"
                            className="rounded-xl bg-black/[0.08] dark:bg-white/[0.12]"
                          />
                        )}
                        <span
                          className={`relative z-10 flex h-5 w-5 shrink-0 items-center justify-center ${
                            active
                              ? 'text-[#111111] dark:text-[#F5F5F7]'
                              : 'text-[#6E6E73] dark:text-[#8E8E96]'
                          }`}
                        >
                          {renderSectionIcon(item.id)}
                        </span>
                        <span className="relative z-10 truncate">{item.title}</span>
                      </button>
                    );
                  })}
                </div>
              </div>
            ))
          )}
        </nav>

        {/* Bottom mini status footer */}
        <div className="mt-3 flex items-center justify-between rounded-xl border border-black/[0.06] bg-black/[0.02] px-3 py-2 dark:border-white/[0.07] dark:bg-white/[0.03]">
          <div className="flex min-w-0 items-center gap-2">
            <span className={`h-2 w-2 shrink-0 rounded-full ${statusPill.dot}`} />
            <div className="min-w-0">
              <p className="truncate text-[12px] font-semibold text-[#111111] dark:text-[#F5F5F7]">
                Spotibai
              </p>
              <p className="truncate text-[10.5px] text-[#6E6E73] dark:text-[#98989F]">
                Kaijin • {statusPill.text}
              </p>
            </div>
          </div>
          <span className="text-[10.5px] font-semibold tabular-nums text-[#6E6E73] dark:text-[#8E8E96]">
            v2.2.1
          </span>
        </div>
      </aside>

      {/* Right Detail Pane */}
      <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
        {/* Sticky Detail Header */}
        <div className="flex shrink-0 items-start justify-between gap-4 border-b border-black/[0.05] px-8 py-5 dark:border-white/[0.06]">
          <div>
            <h1 className="text-[20px] font-bold tracking-tight text-[#111111] dark:text-[#F5F5F7]">
              {activeMeta.title}
            </h1>
            <p className="mt-0.5 text-[12.5px] text-[#6E6E73] dark:text-[#98989F]">
              {activeMeta.subtitle}
            </p>
          </div>
          <button
            type="button"
            onClick={handleCloseSettings}
            title="Close Settings"
            aria-label="Close Settings"
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-[#6E6E73] transition hover:bg-black/[0.06] hover:text-[#111111] dark:text-[#98989F] dark:hover:bg-white/[0.1] dark:hover:text-white"
          >
            <X size={16} />
          </button>
        </div>

        {/* Scrollable Detail Content */}
        <div className="rz-scroll flex-1 overflow-y-auto px-8 py-6">
          <LiquidMorphView
            morphKey={activeSection}
            intensity="standard"
            className="mx-auto flex max-w-[680px] flex-col gap-5 pb-8"
          >
            {/* ==================== PLAYBACK ==================== */}
            {activeSection === 'playback' && (
              <>
                <div className={`${cardCls} flex flex-col gap-4`}>
                  <ToggleSwitch
                    checked={preferences.autoplayEnabled ?? true}
                    onChange={(v) => void updatePreferences({ autoplayEnabled: v })}
                    label="Autoplay similar tracks"
                    description="Automatically fetch and play related songs when your queue ends."
                  />

                  <div className="h-px bg-black/[0.06] dark:bg-white/[0.07]" />

                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="min-w-0">
                      <p className="text-[13.5px] font-semibold text-[#111111] dark:text-[#F5F5F7]">
                        Double-click on track
                      </p>
                      <p className="mt-0.5 text-[12px] text-[#6E6E73] dark:text-[#98989F]">
                        Choose what happens when you double-click a song row or card.
                      </p>
                    </div>
                    <div className="inline-flex rounded-xl bg-black/[0.05] p-1 dark:bg-white/[0.07]">
                      {(
                        [
                          { id: 'play', label: 'Play instantly' },
                          { id: 'queue', label: 'Add to queue' },
                        ] as Array<{ id: DoubleClickTrackAction; label: string }>
                      ).map((opt) => {
                        const selected = (preferences.doubleClickAction ?? 'play') === opt.id;
                        return (
                          <button
                            key={opt.id}
                            type="button"
                            onClick={() => void updatePreferences({ doubleClickAction: opt.id })}
                            className={`rounded-lg px-3 py-1.5 text-[12px] font-semibold transition ${
                              selected
                                ? 'bg-white text-[#111111] shadow-xs dark:bg-[#2A2A30] dark:text-[#F5F5F7]'
                                : 'text-[#6E6E73] hover:text-[#111111] dark:text-[#98989F] dark:hover:text-white'
                            }`}
                          >
                            {opt.label}
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  <div className="h-px bg-black/[0.06] dark:bg-white/[0.07]" />

                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="min-w-0">
                      <p className="text-[13.5px] font-semibold text-[#111111] dark:text-[#F5F5F7]">
                        Default playback context
                      </p>
                      <p className="mt-0.5 text-[12px] text-[#6E6E73] dark:text-[#98989F]">
                        Restore your last queue on startup or begin with a clean slate.
                      </p>
                    </div>
                    <div className="inline-flex rounded-xl bg-black/[0.05] p-1 dark:bg-white/[0.07]">
                      {(
                        [
                          { id: 'resume', label: 'Resume last queue' },
                          { id: 'empty', label: 'Start empty' },
                        ] as Array<{ id: StartupPlaybackContext; label: string }>
                      ).map((opt) => {
                        const selected =
                          (preferences.startupPlaybackContext ?? 'resume') === opt.id;
                        return (
                          <button
                            key={opt.id}
                            type="button"
                            onClick={() =>
                              void updatePreferences({ startupPlaybackContext: opt.id })
                            }
                            className={`rounded-lg px-3 py-1.5 text-[12px] font-semibold transition ${
                              selected
                                ? 'bg-white text-[#111111] shadow-xs dark:bg-[#2A2A30] dark:text-[#F5F5F7]'
                                : 'text-[#6E6E73] hover:text-[#111111] dark:text-[#98989F] dark:hover:text-white'
                            }`}
                          >
                            {opt.label}
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  <div className="h-px bg-black/[0.06] dark:bg-white/[0.07]" />

                  <ToggleSwitch
                    checked={preferences.pauseOnDeviceChange ?? false}
                    onChange={(v) => void updatePreferences({ pauseOnDeviceChange: v })}
                    label="Pause on device change"
                    description="Automatically pause local playback when your audio output device changes."
                  />
                </div>

                {/* Audio Output Device */}
                <div className={`${cardCls} flex flex-col gap-4`}>
                  <div className="flex flex-col gap-2">
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <Speaker size={14} className="text-[#6E6E73] dark:text-[#98989F]" />
                        <span className="text-[13px] font-semibold text-[#111111] dark:text-[#F5F5F7]">
                          Audio Output Device
                        </span>
                      </div>
                      <button
                        type="button"
                        disabled={refreshingDevices}
                        onClick={() => void enumerateOutputDevices()}
                        className="inline-flex items-center gap-1 rounded-full bg-black/[0.05] px-2.5 py-1 text-[11px] font-semibold text-[#111111] hover:bg-black/[0.09] disabled:opacity-50 dark:bg-white/[0.08] dark:text-[#F5F5F7] dark:hover:bg-white/[0.14]"
                      >
                        <RefreshCw size={11} className={refreshingDevices ? 'animate-spin' : ''} />
                        Refresh
                      </button>
                    </div>
                    <select
                      value={selectedOutputDeviceId}
                      onChange={(e) => void handleOutputDeviceChange(e.target.value)}
                      className="h-9 rounded-xl border border-black/[0.08] bg-white px-3 text-[12.5px] font-medium text-[#111111] outline-none focus:border-black/25 dark:border-white/[0.1] dark:bg-[#1E1E22] dark:text-[#F5F5F7] dark:focus:border-white/25"
                    >
                      {audioOutputDevices.map((dev) => (
                        <option key={dev.deviceId} value={dev.deviceId}>
                          {dev.label}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>

                {/* Crossfade & Audio Quality */}
                <div className={`${cardCls} flex flex-col gap-4`}>
                  <ToggleSwitch
                    checked={crossfadeEnabled}
                    onChange={(v) => handleCrossfadeChange(v, crossfadeDurationSec)}
                    label="Spotify-Style Crossfade"
                    description="Dual-deck equal-power crossfade between tracks (0s enables gapless handoff)."
                  />
                  <SliderControl
                    label="Crossfade Duration"
                    valueLabel={crossfadeDurationSec === 0 ? '0s (Gapless)' : `${crossfadeDurationSec}s`}
                    value={crossfadeDurationSec}
                    min={0}
                    max={12}
                    step={1}
                    disabled={!crossfadeEnabled}
                    onChange={(v) => handleCrossfadeChange(crossfadeEnabled, v)}
                  />

                  <div className="h-px bg-black/[0.06] dark:bg-white/[0.07]" />

                  <ToggleSwitch
                    checked={loudnessEnabled}
                    onChange={(v) => handleLoudnessChange(v, loudnessMode)}
                    label="Loudness Normalization"
                    description="Balance track volumes to a consistent LUFS target with anti-clipping headroom."
                  />
                  {loudnessEnabled && (
                    <div className="grid grid-cols-3 gap-2">
                      {LOUDNESS_MODES.map((m) => (
                        <button
                          key={m.id}
                          type="button"
                          onClick={() => handleLoudnessChange(true, m.id)}
                          className={`rounded-xl border px-3 py-2 text-center transition ${
                            loudnessMode === m.id
                              ? 'border-[#111111] bg-[#111111] text-white dark:border-[#F5F5F7] dark:bg-[#F5F5F7] dark:text-[#111111]'
                              : 'border-black/[0.08] bg-white/60 text-[#111111] hover:bg-black/[0.04] dark:border-white/[0.08] dark:bg-white/[0.03] dark:text-[#F5F5F7]'
                          }`}
                        >
                          <p className="text-[12.5px] font-semibold">{m.label}</p>
                          <p className="text-[10.5px] opacity-75">{m.lufs}</p>
                        </button>
                      ))}
                    </div>
                  )}

                  <div className="h-px bg-black/[0.06] dark:bg-white/[0.07]" />

                  <ToggleSwitch
                    checked={bridgeSettings?.smoothVolumeRamp ?? true}
                    disabled={status !== 'connected'}
                    onChange={(v) => {
                      void updateBridgeSettings({ smoothVolumeRamp: v });
                    }}
                    label="Smooth Volume Ramping"
                    description="Ramp gain exponentially on play, pause, and volume steps to prevent clicks."
                  />
                </div>

                {/* Playback Defaults */}
                <form
                  onSubmit={handleSavePlaybackDefaults}
                  className={`${cardCls} flex flex-col gap-4`}
                >
                  <div className="flex items-center justify-between">
                    <div>
                      <p className="text-[13.5px] font-semibold text-[#111111] dark:text-[#F5F5F7]">
                        Playback Defaults
                      </p>
                      <p className="mt-0.5 text-[12px] text-[#6E6E73] dark:text-[#98989F]">
                        Default startup volume for new sessions.
                      </p>
                    </div>
                    <button
                      type="submit"
                      disabled={status !== 'connected'}
                      className="rounded-xl bg-[#111111] px-3.5 py-1.5 text-[12px] font-semibold text-white transition hover:opacity-90 disabled:opacity-40 dark:bg-[#F5F5F7] dark:text-[#111111]"
                    >
                      Save
                    </button>
                  </div>

                  <SliderControl
                    label="Default Volume"
                    valueLabel={`${defaultVolume}%`}
                    value={defaultVolume}
                    min={10}
                    max={MAX_VOLUME}
                    step={5}
                    onChange={setDefaultVolume}
                  />
                </form>

                {/* Clear Listening History */}
                <div className={`${cardCls} flex items-center justify-between gap-4`}>
                  <div className="min-w-0">
                    <p className="text-[13.5px] font-semibold text-[#111111] dark:text-[#F5F5F7]">
                      Clear Listening History
                    </p>
                    <p className="mt-0.5 text-[12px] text-[#6E6E73] dark:text-[#98989F]">
                      Wipes Recently Played, play counts, and resets Home recommendations. Liked
                      songs and playlists are kept.
                    </p>
                  </div>
                  {confirmClearHistory ? (
                    <div className="flex shrink-0 items-center gap-2">
                      <button
                        type="button"
                        disabled={clearingHistory}
                        onClick={() => void handleClearHistoryConfirm()}
                        className="rounded-xl bg-rose-600 px-3 py-1.5 text-[12px] font-semibold text-white hover:bg-rose-700 disabled:opacity-50"
                      >
                        {clearingHistory ? 'Clearing…' : 'Confirm Clear'}
                      </button>
                      <button
                        type="button"
                        onClick={() => setConfirmClearHistory(false)}
                        className="rounded-xl bg-black/[0.06] px-3 py-1.5 text-[12px] font-semibold text-[#111111] hover:bg-black/[0.1] dark:bg-white/[0.1] dark:text-[#F5F5F7]"
                      >
                        Cancel
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      disabled={status !== 'connected'}
                      onClick={() => setConfirmClearHistory(true)}
                      className="inline-flex shrink-0 items-center gap-1.5 rounded-xl bg-rose-500/12 px-3.5 py-2 text-[12px] font-semibold text-rose-600 transition hover:bg-rose-500/20 disabled:opacity-40 dark:text-rose-400"
                    >
                      <Trash2 size={13} />
                      Clear History
                    </button>
                  )}
                </div>
              </>
            )}

            {/* ==================== SHORTCUTS ==================== */}
            {activeSection === 'shortcuts' && (
              <div className={`${cardCls} flex flex-col gap-4`}>
                <ToggleSwitch
                  checked={preferences.globalMediaKeysEnabled}
                  onChange={(v) => void applyHotkeysConfig(preferences.hotkeys, v)}
                  label="Enable Global Media Shortcuts"
                  description="Control Spotibai even while gaming or focused in other apps."
                />

                <div className="h-px bg-black/[0.06] dark:bg-white/[0.07]" />

                <div className="flex flex-col gap-2">
                  {HOTKEY_ROWS.map((row) => {
                    const currentAccel = preferences.hotkeys[row.key];
                    const isRecording = recordingKey === row.key;
                    const hasConflict = failedHotkeys.includes(row.key);
                    return (
                      <div
                        key={row.key}
                        className="flex items-center justify-between gap-4 rounded-xl bg-black/[0.025] px-3.5 py-2.5 dark:bg-white/[0.03]"
                      >
                        <div className="min-w-0">
                          <p className="text-[13px] font-semibold text-[#111111] dark:text-[#F5F5F7]">
                            {row.label}
                          </p>
                          <p className="text-[11.5px] text-[#6E6E73] dark:text-[#98989F]">
                            {row.desc}
                          </p>
                          {hasConflict && (
                            <p className="mt-0.5 text-[11px] font-medium text-amber-600 dark:text-amber-400">
                              Shortcut already reserved by another app
                            </p>
                          )}
                        </div>
                        <button
                          type="button"
                          onClick={() => setRecordingKey(isRecording ? null : row.key)}
                          className={`min-w-[140px] rounded-xl border px-3 py-1.5 text-center text-[12px] font-semibold transition ${
                            isRecording
                              ? 'border-[#111111] bg-[#111111] text-white dark:border-[#F5F5F7] dark:bg-[#F5F5F7] dark:text-[#111111]'
                              : 'border-black/[0.08] bg-white text-[#111111] hover:border-black/25 dark:border-white/[0.1] dark:bg-[#1E1E22] dark:text-[#F5F5F7]'
                          }`}
                        >
                          {isRecording ? 'Press keys… (Esc)' : currentAccel}
                        </button>
                      </div>
                    );
                  })}
                </div>

                <div className="flex justify-end pt-1">
                  <button
                    type="button"
                    onClick={() =>
                      void applyHotkeysConfig(
                        DEFAULT_PREFS.hotkeys,
                        preferences.globalMediaKeysEnabled,
                      )
                    }
                    className="inline-flex items-center gap-1.5 rounded-xl bg-black/[0.05] px-3 py-1.5 text-[12px] font-semibold text-[#111111] hover:bg-black/[0.09] dark:bg-white/[0.08] dark:text-[#F5F5F7]"
                  >
                    <RotateCcw size={12} />
                    Reset Defaults
                  </button>
                </div>
              </div>
            )}

            {/* ==================== APPEARANCE ==================== */}
            {activeSection === 'appearance' && (
              <>
                <div className={cardCls}>
                  <p className="text-[13.5px] font-semibold text-[#111111] dark:text-[#F5F5F7]">
                    Theme Preset
                  </p>
                  <p className="mt-0.5 mb-3.5 text-[12px] text-[#6E6E73] dark:text-[#98989F]">
                    Switch between solid minimalist surfaces and native Windows Frosted Glass Acrylic.
                  </p>
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    {THEME_PRESETS.map((preset) => (
                      <ThemePreviewCard
                        key={preset.id}
                        mode={preset.id}
                        title={preset.title}
                        subtitle={preset.subtitle}
                        selected={preferences.theme === preset.id}
                        onSelect={() => void updatePreferences({ theme: preset.id })}
                      />
                    ))}
                  </div>
                </div>

                <div className={`${cardCls} flex flex-col gap-4`}>
                  <SliderControl
                    label="Window Surface Opacity"
                    valueLabel={`${preferences.windowOpacity}%`}
                    value={preferences.windowOpacity}
                    min={65}
                    max={100}
                    onChange={(v) => void updatePreferences({ windowOpacity: v })}
                  />
                  <SliderControl
                    label="Backdrop Blur Intensity"
                    valueLabel={`${Math.min(16, preferences.blurIntensity)}px`}
                    value={Math.min(16, preferences.blurIntensity)}
                    min={8}
                    max={16}
                    disabled={preferences.performanceMode}
                    onChange={(v) => void updatePreferences({ blurIntensity: v })}
                  />
                  <div className="h-px bg-black/[0.06] dark:bg-white/[0.07]" />
                  <ToggleSwitch
                    checked={preferences.dynamicTintEnabled}
                    onChange={(v) => void updatePreferences({ dynamicTintEnabled: v })}
                    label="Dynamic Album-Art Ambient Tint"
                    description="Extract a 3-color ambient mesh from the currently playing track artwork."
                  />
                  <SliderControl
                    label="Ambient Tint Intensity"
                    valueLabel={`${preferences.dynamicTintIntensity}%`}
                    value={preferences.dynamicTintIntensity}
                    min={0}
                    max={100}
                    disabled={!preferences.dynamicTintEnabled || preferences.performanceMode}
                    onChange={(v) => void updatePreferences({ dynamicTintIntensity: v })}
                  />
                  <div className="h-px bg-black/[0.06] dark:bg-white/[0.07]" />
                  <div className="flex items-center justify-between gap-3">
                    <div>
                      <p className="text-[13px] font-semibold text-[#111111] dark:text-[#F5F5F7]">
                        Efficiency & GPU Mode
                      </p>
                      <p className="mt-0.5 text-[12px] text-[#6E6E73] dark:text-[#98989F]">
                        Managed in Performance settings ({efficiencyReasonLabel}).
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => setActiveSection('performance')}
                      className="shrink-0 rounded-xl bg-black/[0.06] px-3 py-1.5 text-[12px] font-semibold text-[#111111] transition hover:bg-black/[0.1] dark:bg-white/[0.08] dark:text-[#F5F5F7] dark:hover:bg-white/[0.14]"
                    >
                      Configure
                    </button>
                  </div>
                </div>

                {/* Surface Texture Overlay */}
                <div className={`${cardCls} flex flex-col gap-4`}>
                  <div>
                    <p className="text-[13.5px] font-semibold text-[#111111] dark:text-[#F5F5F7]">
                      Surface Texture
                    </p>
                    <p className="mt-0.5 text-[12px] text-[#6E6E73] dark:text-[#98989F]">
                      Layer a subtle procedural texture across your theme canvas with zero runtime overhead.
                    </p>
                  </div>
                  <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
                    {TEXTURE_PRESETS.map((tex) => {
                      const active = (preferences.texturePreset ?? 'none') === tex.id;
                      return (
                        <button
                          key={tex.id}
                          type="button"
                          onClick={() => void updatePreferences({ texturePreset: tex.id })}
                          className={`group flex flex-col overflow-hidden rounded-xl border text-left transition ${
                            active
                              ? 'border-[#111111] ring-2 ring-[#111111]/15 dark:border-[#F5F5F7] dark:ring-white/15'
                              : 'border-black/[0.08] hover:border-black/25 dark:border-white/[0.08] dark:hover:border-white/25'
                          }`}
                        >
                          <div
                            className="h-11 w-full bg-black/[0.04] dark:bg-white/[0.04]"
                            style={tex.previewStyle}
                          />
                          <div className="flex items-center justify-between bg-white/70 px-2.5 py-1.5 dark:bg-white/[0.03]">
                            <span className="truncate text-[11.5px] font-semibold text-[#111111] dark:text-[#F5F5F7]">
                              {tex.label}
                            </span>
                            {active && (
                              <Check size={12} className="shrink-0 text-[#111111] dark:text-[#F5F5F7]" />
                            )}
                          </div>
                        </button>
                      );
                    })}
                  </div>
                  <SliderControl
                    label="Texture Intensity"
                    valueLabel={`${preferences.textureIntensity ?? 35}%`}
                    value={preferences.textureIntensity ?? 35}
                    min={0}
                    max={100}
                    disabled={(preferences.texturePreset ?? 'none') === 'none'}
                    onChange={(v) => void updatePreferences({ textureIntensity: v })}
                  />
                </div>

                {/* Custom Background Image & Auto Color Sync */}
                <div className={`${cardCls} flex flex-col gap-4`}>
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div>
                      <p className="text-[13.5px] font-semibold text-[#111111] dark:text-[#F5F5F7]">
                        Custom Background & Auto Color Sync
                      </p>
                      <p className="mt-0.5 text-[12px] text-[#6E6E73] dark:text-[#98989F]">
                        Upload an image (PNG, JPEG, WebP, GIF up to 15 MB). Spotibai extracts a matching WCAG AA palette automatically.
                      </p>
                    </div>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        disabled={bgUploading}
                        onClick={() => void handleUploadCustomBackground()}
                        className="rounded-xl bg-[#111111] px-3.5 py-1.5 text-[12px] font-semibold text-white transition hover:bg-black/85 disabled:opacity-50 dark:bg-[#F5F5F7] dark:text-[#111111] dark:hover:bg-white"
                      >
                        {bgUploading ? 'Importing…' : customBackgroundDataUrl ? 'Change Image' : 'Upload Image'}
                      </button>
                      {preferences.customBackground?.imageFileName && (
                        <button
                          type="button"
                          onClick={() => void handleRemoveCustomBackground()}
                          className="rounded-xl bg-rose-500/12 px-3 py-1.5 text-[12px] font-semibold text-rose-600 transition hover:bg-rose-500/20 dark:text-rose-400"
                        >
                          Remove
                        </button>
                      )}
                    </div>
                  </div>

                  {preferences.customBackground?.imageFileName && (
                    <>
                      {customBackgroundDataUrl && (
                        <div className="relative h-28 w-full overflow-hidden rounded-xl border border-black/[0.08] dark:border-white/[0.1]">
                          <div
                            className="absolute inset-0 bg-cover bg-no-repeat"
                            style={{
                              backgroundImage: `url("${customBackgroundDataUrl}")`,
                              backgroundPosition: `${preferences.customBackground.positionX}% ${preferences.customBackground.positionY}%`,
                              transform: `scale(${(preferences.customBackground.zoom / 100).toFixed(2)})`,
                              filter:
                                preferences.customBackground.blurPx > 0
                                  ? `blur(${Math.min(12, preferences.customBackground.blurPx)}px)`
                                  : undefined,
                            }}
                          />
                          <div
                            className="absolute inset-0 bg-black"
                            style={{ opacity: preferences.customBackground.dimPercent / 100 }}
                          />
                          {preferences.customBackground.extractedPalette && (
                            <div className="absolute right-2.5 bottom-2.5 flex items-center gap-1.5 rounded-full bg-black/72 px-2.5 py-1 text-[10.5px] font-semibold text-white">
                              <span
                                className="h-2.5 w-2.5 rounded-full border border-white/40"
                                style={{
                                  backgroundColor:
                                    preferences.customBackground.accentOverride ||
                                    preferences.customBackground.extractedPalette.accent,
                                }}
                              />
                              <span>
                                WCAG AA {preferences.customBackground.extractedPalette.contrastRatio.toFixed(1)}:1
                              </span>
                            </div>
                          )}
                        </div>
                      )}

                      <ToggleSwitch
                        checked={preferences.customBackground.enabled}
                        onChange={(v) => patchCustomBg({ enabled: v })}
                        label="Show Custom Background"
                        description="Display your uploaded background behind panels."
                      />

                      <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
                        <SliderControl
                          label="Horizontal Position"
                          valueLabel={`${preferences.customBackground.positionX}%`}
                          value={preferences.customBackground.positionX}
                          min={0}
                          max={100}
                          disabled={!preferences.customBackground.enabled}
                          onChange={(v) => patchCustomBg({ positionX: v })}
                        />
                        <SliderControl
                          label="Vertical Position"
                          valueLabel={`${preferences.customBackground.positionY}%`}
                          value={preferences.customBackground.positionY}
                          min={0}
                          max={100}
                          disabled={!preferences.customBackground.enabled}
                          onChange={(v) => patchCustomBg({ positionY: v })}
                        />
                        <SliderControl
                          label="Zoom"
                          valueLabel={`${preferences.customBackground.zoom}%`}
                          value={preferences.customBackground.zoom}
                          min={100}
                          max={200}
                          disabled={!preferences.customBackground.enabled}
                          onChange={(v) => patchCustomBg({ zoom: v })}
                        />
                        <SliderControl
                          label="Background Blur"
                          valueLabel={`${preferences.customBackground.blurPx}px`}
                          value={preferences.customBackground.blurPx}
                          min={0}
                          max={32}
                          disabled={!preferences.customBackground.enabled || preferences.performanceMode}
                          onChange={(v) => {
                            useUiStore.getState().setCustomBackgroundPreviewing(true);
                            if (!useUiStore.getState().customBackgroundDataUrl && preferences.customBackground.imageFileName) {
                              void window.reZero?.backgrounds
                                ?.readDataUrl(preferences.customBackground.imageFileName)
                                .then((raw) => useUiStore.getState().setCustomBackgroundDataUrl(raw))
                                .catch(() => undefined);
                            }
                            patchCustomBg({ blurPx: v });
                          }}
                          onCommit={(v) => {
                            const nextBg = { ...preferences.customBackground, blurPx: v };
                            useUiStore.getState().setCustomBackgroundPreviewing(false);
                            void hydrateCustomBackground(nextBg, preferences.theme);
                          }}
                        />
                      </div>

                      <SliderControl
                        label="Readability Dim Scrim"
                        valueLabel={`${preferences.customBackground.dimPercent}%`}
                        value={preferences.customBackground.dimPercent}
                        min={0}
                        max={85}
                        disabled={!preferences.customBackground.enabled}
                        onChange={(v) => {
                          useUiStore.getState().setCustomBackgroundPreviewing(true);
                          if (!useUiStore.getState().customBackgroundDataUrl && preferences.customBackground.imageFileName) {
                            void window.reZero?.backgrounds
                              ?.readDataUrl(preferences.customBackground.imageFileName)
                              .then((raw) => useUiStore.getState().setCustomBackgroundDataUrl(raw))
                              .catch(() => undefined);
                          }
                          patchCustomBg({ dimPercent: v });
                        }}
                        onCommit={(v) => {
                          const nextBg = { ...preferences.customBackground, dimPercent: v };
                          useUiStore.getState().setCustomBackgroundPreviewing(false);
                          void hydrateCustomBackground(nextBg, preferences.theme);
                        }}
                      />

                      <div className="h-px bg-black/[0.06] dark:bg-white/[0.07]" />

                      <ToggleSwitch
                        checked={preferences.customBackground.autoColorSync}
                        onChange={(v) => patchCustomBg({ autoColorSync: v })}
                        label="Auto Color Sync"
                        description="Automatically sync accent and contrast-safe text colors from the uploaded image."
                      />

                      {preferences.customBackground.autoColorSync &&
                        preferences.customBackground.extractedPalette && (
                          <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl bg-black/[0.025] px-3.5 py-2.5 dark:bg-white/[0.03]">
                            <div className="flex flex-wrap items-center gap-4">
                              <label className="flex items-center gap-2 text-[12px] font-medium text-[#111111] dark:text-[#F5F5F7]">
                                <span>Accent</span>
                                <input
                                  type="color"
                                  value={
                                    preferences.customBackground.accentOverride ||
                                    preferences.customBackground.extractedPalette.accent
                                  }
                                  onChange={(e) => patchCustomBg({ accentOverride: e.target.value })}
                                  className="h-6 w-8 cursor-pointer rounded border border-black/15 bg-transparent dark:border-white/20"
                                />
                              </label>
                              <label className="flex items-center gap-2 text-[12px] font-medium text-[#111111] dark:text-[#F5F5F7]">
                                <span>Surface</span>
                                <input
                                  type="color"
                                  value={
                                    preferences.customBackground.surfaceOverride ||
                                    preferences.customBackground.extractedPalette.surfaceTint
                                  }
                                  onChange={(e) => patchCustomBg({ surfaceOverride: e.target.value })}
                                  className="h-6 w-8 cursor-pointer rounded border border-black/15 bg-transparent dark:border-white/20"
                                />
                              </label>
                              <label className="flex items-center gap-2 text-[12px] font-medium text-[#111111] dark:text-[#F5F5F7]">
                                <span>Text</span>
                                <input
                                  type="color"
                                  value={
                                    preferences.customBackground.textOverride ||
                                    preferences.customBackground.extractedPalette.textPrimary
                                  }
                                  onChange={(e) => patchCustomBg({ textOverride: e.target.value })}
                                  className="h-6 w-8 cursor-pointer rounded border border-black/15 bg-transparent dark:border-white/20"
                                />
                              </label>
                            </div>
                            {(preferences.customBackground.accentOverride ||
                              preferences.customBackground.surfaceOverride ||
                              preferences.customBackground.textOverride) && (
                              <button
                                type="button"
                                onClick={() =>
                                  patchCustomBg({
                                    accentOverride: null,
                                    surfaceOverride: null,
                                    textOverride: null,
                                  })
                                }
                                className="inline-flex items-center gap-1 rounded-lg bg-black/[0.06] px-2.5 py-1 text-[11.5px] font-semibold text-[#111111] hover:bg-black/[0.1] dark:bg-white/[0.08] dark:text-[#F5F5F7]"
                              >
                                <RotateCcw size={11} />
                                Reset Auto
                              </button>
                            )}
                          </div>
                        )}
                    </>
                  )}
                </div>
              </>
            )}

            {/* ==================== PERFORMANCE ==================== */}
            {activeSection === 'performance' && (
              <>
                <div className={`${cardCls} flex flex-col gap-4`}>
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div>
                      <p className="text-[13.5px] font-semibold text-[#111111] dark:text-[#F5F5F7]">
                        Efficiency Mode
                      </p>
                      <p className="mt-0.5 text-[12px] text-[#6E6E73] dark:text-[#98989F]">
                        Control GPU compositing, Acrylic transparency, and ambient animations. Audio playback stays 100% full-quality in every mode.
                      </p>
                    </div>
                    <span
                      className={`shrink-0 rounded-full px-2.5 py-1 text-[11px] font-semibold ${
                        efficiencyState?.active
                          ? 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300'
                          : 'bg-black/[0.05] text-[#55555B] dark:bg-white/[0.08] dark:text-[#A1A1AA]'
                      }`}
                    >
                      {efficiencyReasonLabel}
                    </span>
                  </div>

                  <div
                    role="radiogroup"
                    aria-label="Efficiency Mode"
                    className="inline-flex w-fit items-center gap-1 rounded-2xl bg-black/[0.05] p-1 dark:bg-white/[0.07]"
                  >
                    {(
                      [
                        { id: 'off', label: 'Off' },
                        { id: 'auto', label: 'Automatic' },
                        { id: 'on', label: 'On' },
                      ] as const
                    ).map((opt) => {
                      const active = efficiencyModeValue === opt.id;
                      return (
                        <button
                          key={opt.id}
                          type="button"
                          role="radio"
                          aria-checked={active}
                          onClick={() => void handleSetEfficiencyMode(opt.id)}
                          className={`relative rounded-xl px-4 py-1.5 text-[12.5px] font-semibold transition ${
                            active
                              ? 'text-white dark:text-[#111111]'
                              : 'text-[#55555B] hover:text-[#111111] dark:text-[#A1A1AA] dark:hover:text-[#F5F5F7]'
                          }`}
                        >
                          {active && (
                            <LiquidMorphPill
                              layoutId="efficiency-mode-pill"
                              intensity="subtle"
                              className="rounded-xl bg-[#111111] dark:bg-[#F5F5F7]"
                            />
                          )}
                          <span className="relative z-10">{opt.label}</span>
                        </button>
                      );
                    })}
                  </div>

                  <div className="rounded-xl bg-black/[0.03] px-3.5 py-3 text-[12px] leading-relaxed text-[#55555B] dark:bg-white/[0.04] dark:text-[#B4B4BC]">
                    <p className="font-semibold text-[#111111] dark:text-[#F5F5F7]">
                      What Efficiency Mode optimizes
                    </p>
                    <ul className="mt-1.5 list-disc space-y-1 pl-4">
                      <li>Suspends native Windows Acrylic transparency and backdrop blur for direct scanout (zero game FPS impact).</li>
                      <li>Stops the live water-wave canvas, ambient drifting orbs, and idle CSS animations (0 GPU frames when unfocused).</li>
                      <li>Degrades panel transitions to lightweight opacity fades while keeping EQ and 48 kHz audio completely untouched.</li>
                      <li>Automatic activates on battery, Windows Power Saver, fullscreen D3D games, minimized, or unfocused windows.</li>
                    </ul>
                  </div>
                </div>
              </>
            )}

            {/* ==================== DESKTOP & TRAY ==================== */}
            {activeSection === 'desktop' && (
              <>
                <div className={`${cardCls} flex flex-col gap-4`}>
                  <div className="flex items-center justify-between gap-3">
                    <div>
                      <p className="text-[13px] font-semibold text-[#111111] dark:text-[#F5F5F7]">
                        Auto Low-Power Gaming Mode
                      </p>
                      <p className="mt-0.5 text-[12px] text-[#6E6E73] dark:text-[#98989F]">
                        Unified under Efficiency Mode ({efficiencyModeValue.toUpperCase()} — {efficiencyReasonLabel}).
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => setActiveSection('performance')}
                      className="shrink-0 rounded-xl bg-black/[0.06] px-3 py-1.5 text-[12px] font-semibold text-[#111111] transition hover:bg-black/[0.1] dark:bg-white/[0.08] dark:text-[#F5F5F7] dark:hover:bg-white/[0.14]"
                    >
                      Open Performance
                    </button>
                  </div>
                  <div className="h-px bg-black/[0.06] dark:bg-white/[0.07]" />
                  <ToggleSwitch
                    checked={preferences.minimizeToTray}
                    onChange={(v) => void updatePreferences({ minimizeToTray: v })}
                    label="Minimize to tray on close"
                    description="Keep Spotibai running in the Windows system tray when closing the window."
                  />
                  <div className="h-px bg-black/[0.06] dark:bg-white/[0.07]" />
                  <ToggleSwitch
                    checked={preferences.startMinimized}
                    onChange={(v) => void updatePreferences({ startMinimized: v })}
                    label="Start Minimized"
                    description="Launch quietly in the system tray without stealing focus."
                  />
                  <div className="h-px bg-black/[0.06] dark:bg-white/[0.07]" />
                  <ToggleSwitch
                    checked={preferences.keepBackendRunning}
                    onChange={(v) => void updatePreferences({ keepBackendRunning: v })}
                    label="Keep Local Bridge Running on Quit"
                    description="Leave the local Kaijin audio bridge running in the background after quitting."
                  />
                </div>

                {/* Profiles & Startup */}
                <div className={`${cardCls} flex flex-col gap-4`}>
                  <ToggleSwitch
                    checked={Boolean(preferences.alwaysShowProfilePicker)}
                    onChange={(v) => void updatePreferences({ alwaysShowProfilePicker: v })}
                    label="Always show profile picker on startup"
                    description="Always show 'Who's listening?' when Spotibai launches, even with a single profile. Shown automatically whenever 2 or more profiles exist."
                  />
                  <div className="h-px bg-black/[0.06] dark:bg-white/[0.07]" />
                  <div className="flex items-center justify-between gap-2">
                    <div>
                      <p className="text-[13.5px] font-semibold text-[#111111] dark:text-[#F5F5F7]">
                        Listener Profiles
                      </p>
                      <p className="mt-0.5 text-[12px] text-[#6E6E73] dark:text-[#98989F]">
                        Create, rename, customize avatars, or switch between isolated listener profiles.
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => useProfileStore.getState().openPicker(true)}
                      className="inline-flex shrink-0 items-center gap-1.5 rounded-xl bg-black/[0.05] px-3.5 py-1.5 text-[12px] font-semibold text-[#111111] transition hover:bg-black/[0.09] dark:bg-white/[0.08] dark:text-[#F5F5F7] dark:hover:bg-white/[0.14]"
                    >
                      Manage Profiles
                    </button>
                  </div>
                </div>

                {/* Local Music Folder */}
                <div className={`${cardCls} flex flex-col gap-3`}>
                  <div className="flex items-center justify-between gap-2">
                    <div>
                      <p className="text-[13.5px] font-semibold text-[#111111] dark:text-[#F5F5F7]">
                        Local Music Folder
                      </p>
                      <p className="mt-0.5 text-[12px] text-[#6E6E73] dark:text-[#98989F]">
                        {localFilesCount} local {localFilesCount === 1 ? 'track' : 'tracks'} indexed
                        for lossless playback.
                      </p>
                    </div>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        disabled={rescanningLocal}
                        onClick={() => void rescanLocalFiles()}
                        className="inline-flex items-center gap-1.5 rounded-xl bg-black/[0.05] px-3 py-1.5 text-[12px] font-semibold text-[#111111] hover:bg-black/[0.09] disabled:opacity-50 dark:bg-white/[0.08] dark:text-[#F5F5F7]"
                      >
                        <RefreshCw size={12} className={rescanningLocal ? 'animate-spin' : ''} />
                        Rescan
                      </button>
                      <button
                        type="button"
                        onClick={() => void handlePickMusicFolder()}
                        className="inline-flex items-center gap-1.5 rounded-xl bg-[#111111] px-3 py-1.5 text-[12px] font-semibold text-white hover:opacity-90 dark:bg-[#F5F5F7] dark:text-[#111111]"
                      >
                        <FolderOpen size={12} />
                        Choose Folder
                      </button>
                    </div>
                  </div>
                  <p className="truncate rounded-xl bg-black/[0.04] px-3 py-2 font-mono text-[11.5px] text-[#55555B] dark:bg-white/[0.05] dark:text-[#A1A1AA]">
                    {localMusicDir || defaultMusicDir || 'Not configured'}
                  </p>
                </div>
              </>
            )}

            {/* ==================== SOURCES ==================== */}
            {activeSection === 'sources' && (() => {
              const effectiveSources = sourcesStatus ?? audioEngineStatus;
              const spotifyIsConfigured = Boolean(
                spotifyCredsStatus?.configured ??
                  bridgeSettings?.spotifyConfigured ??
                  effectiveSources?.spotifyMode === 'oauth',
              );
              const ytDlpSourceLabel = (() => {
                switch (effectiveSources?.ytDlpSource) {
                  case 'user':
                    return 'User Updated';
                  case 'bundled':
                    return 'Bundled';
                  case 'path':
                    return 'System PATH';
                  default:
                    return 'Missing';
                }
              })();

              return (
                <>
                  {/* Built-in Zero-Config Providers: YouTube Music & SoundCloud */}
                  <div className={`${cardCls} flex flex-col gap-4`}>
                    <div className="flex items-start justify-between gap-3">
                      <div className="flex min-w-0 items-start gap-3">
                        <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-rose-500/12 text-rose-600 dark:bg-rose-400/14 dark:text-rose-300">
                          <YouTubeMusicMark size={18} />
                        </div>
                        <div className="min-w-0">
                          <p className="text-[13.5px] font-semibold text-[#111111] dark:text-[#F5F5F7]">
                            YouTube Music
                          </p>
                          <p className="mt-0.5 text-[12px] leading-relaxed text-[#55555B] dark:text-[#A1A1AA]">
                            Primary in-process <code className="font-mono text-[11px]">youtubei.js</code>{' '}
                            engine for search, artist profiles, and 48 kHz Opus streaming. Zero setup
                            required.
                          </p>
                        </div>
                      </div>
                      <span
                        className={`inline-flex shrink-0 items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[11px] font-semibold ${
                          effectiveSources?.innertubeReady
                            ? 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-400'
                            : effectiveSources?.ytDlpReady
                              ? 'bg-amber-500/12 text-amber-700 dark:text-amber-300'
                              : 'bg-rose-500/12 text-rose-700 dark:text-rose-400'
                        }`}
                      >
                        <span
                          className={`h-1.5 w-1.5 rounded-full ${
                            effectiveSources?.innertubeReady
                              ? 'bg-emerald-500'
                              : effectiveSources?.ytDlpReady
                                ? 'bg-amber-400'
                                : 'bg-rose-500'
                          }`}
                        />
                        {effectiveSources?.innertubeReady
                          ? 'Ready'
                          : effectiveSources?.ytDlpReady
                            ? 'Fallback'
                            : 'Offline'}
                      </span>
                    </div>

                    <div className="h-px bg-black/[0.06] dark:bg-white/[0.07]" />

                    <div className="flex items-start justify-between gap-3">
                      <div className="flex min-w-0 items-start gap-3">
                        <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-orange-500/12 text-orange-600 dark:bg-orange-400/14 dark:text-orange-300">
                          <SoundCloudMark size={18} />
                        </div>
                        <div className="min-w-0">
                          <p className="text-[13.5px] font-semibold text-[#111111] dark:text-[#F5F5F7]">
                            SoundCloud
                          </p>
                          <p className="mt-0.5 text-[12px] leading-relaxed text-[#55555B] dark:text-[#A1A1AA]">
                            Automatic public <code className="font-mono text-[11px]">client_id</code>{' '}
                            discovery and self-refresh with progressive &amp; HLS audio fallback.
                          </p>
                        </div>
                      </div>
                      <span
                        className={`inline-flex shrink-0 items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[11px] font-semibold ${
                          effectiveSources?.soundcloudReady
                            ? 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-400'
                            : 'bg-black/[0.06] text-[#55555B] dark:bg-white/[0.09] dark:text-[#A1A1AA]'
                        }`}
                      >
                        <span
                          className={`h-1.5 w-1.5 rounded-full ${
                            effectiveSources?.soundcloudReady ? 'bg-emerald-500' : 'bg-amber-400'
                          }`}
                        />
                        {effectiveSources?.soundcloudReady ? 'Auto-Discovered' : 'Fallback Ready'}
                      </span>
                    </div>
                  </div>

                  {/* Spotify Optional Local OAuth Credentials */}
                  <form
                    onSubmit={(e) => void handleSaveSpotifyCredentials(e)}
                    className={`${cardCls} flex flex-col gap-4`}
                  >
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div className="flex min-w-0 items-start gap-3">
                        <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-emerald-500/12 text-emerald-700 dark:bg-emerald-400/14 dark:text-emerald-300">
                          <SpotifyMark size={18} />
                        </div>
                        <div className="min-w-0">
                          <p className="text-[13.5px] font-semibold text-[#111111] dark:text-[#F5F5F7]">
                            Spotify (Optional Credentials)
                          </p>
                          <p className="mt-0.5 text-[12px] leading-relaxed text-[#55555B] dark:text-[#A1A1AA]">
                            Pasting <code className="font-mono text-[11px]">open.spotify.com</code>{' '}
                            tracks, albums, and playlists works without setup. Add your own Spotify
                            Client ID &amp; Secret locally to enable keyword search and exact ISRC
                            matching.
                          </p>
                        </div>
                      </div>
                      <span
                        className={`inline-flex shrink-0 items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[11px] font-semibold ${
                          spotifyIsConfigured
                            ? 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-400'
                            : 'bg-black/[0.06] text-[#55555B] dark:bg-white/[0.09] dark:text-[#A1A1AA]'
                        }`}
                      >
                        <span
                          className={`h-1.5 w-1.5 rounded-full ${
                            spotifyIsConfigured ? 'bg-emerald-500' : 'bg-[#8E8E96]'
                          }`}
                        />
                        {spotifyIsConfigured ? 'OAuth Active' : 'Public Links'}
                      </span>
                    </div>

                    {spotifyIsConfigured && spotifyCredsStatus?.clientIdPreview && (
                      <div className="flex items-center gap-2 rounded-xl bg-emerald-500/[0.07] px-3 py-2 text-[12px] text-emerald-800 dark:text-emerald-300">
                        <ShieldCheck size={14} className="shrink-0" />
                        <span>
                          Stored locally for Client ID{' '}
                          <code className="font-mono font-semibold">
                            {spotifyCredsStatus.clientIdPreview}
                          </code>
                          . Secret is never exposed back to the UI.
                        </span>
                      </div>
                    )}

                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                      <label className="flex flex-col gap-1">
                        <span className="text-[11.5px] font-semibold text-[#55555B] dark:text-[#A1A1AA]">
                          Client ID
                        </span>
                        <input
                          type="text"
                          autoComplete="off"
                          spellCheck={false}
                          value={spotifyClientId}
                          onChange={(e) => setSpotifyClientId(e.target.value)}
                          placeholder={
                            spotifyIsConfigured
                              ? 'Enter new Client ID to replace…'
                              : 'Spotify Developer Client ID'
                          }
                          className="h-9 rounded-xl border border-black/[0.08] bg-white px-3 text-[12.5px] outline-none focus:border-black/25 dark:border-white/[0.1] dark:bg-[#1E1E22] dark:focus:border-white/25"
                        />
                      </label>
                      <label className="flex flex-col gap-1">
                        <span className="text-[11.5px] font-semibold text-[#55555B] dark:text-[#A1A1AA]">
                          Client Secret
                        </span>
                        <div className="relative">
                          <input
                            type={showSpotifySecret ? 'text' : 'password'}
                            autoComplete="off"
                            spellCheck={false}
                            value={spotifyClientSecret}
                            onChange={(e) => setSpotifyClientSecret(e.target.value)}
                            placeholder={
                              spotifyIsConfigured
                                ? 'Stored locally — enter to replace…'
                                : 'Spotify Developer Client Secret'
                            }
                            className="h-9 w-full rounded-xl border border-black/[0.08] bg-white pl-3 pr-9 text-[12.5px] outline-none focus:border-black/25 dark:border-white/[0.1] dark:bg-[#1E1E22] dark:focus:border-white/25"
                          />
                          <button
                            type="button"
                            onClick={() => setShowSpotifySecret((v) => !v)}
                            aria-label={showSpotifySecret ? 'Hide client secret' : 'Show client secret'}
                            className="absolute right-2.5 top-1/2 -translate-y-1/2 cursor-pointer text-[#6E6E73] hover:text-[#111111] dark:text-[#98989F] dark:hover:text-white"
                          >
                            {showSpotifySecret ? <EyeOff size={13} /> : <Eye size={13} />}
                          </button>
                        </div>
                      </label>
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="submit"
                        disabled={
                          savingSpotify ||
                          status !== 'connected' ||
                          !spotifyClientId.trim() ||
                          !spotifyClientSecret.trim()
                        }
                        className="cursor-pointer rounded-xl bg-[#111111] px-4 py-2 text-[12px] font-semibold text-white transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-45 dark:bg-[#F5F5F7] dark:text-[#111111]"
                      >
                        {savingSpotify ? 'Saving…' : 'Save Credentials'}
                      </button>
                      {spotifyIsConfigured && (
                        <button
                          type="button"
                          disabled={savingSpotify || status !== 'connected'}
                          onClick={() => void handleClearSpotifyCredentials()}
                          className="inline-flex cursor-pointer items-center gap-1.5 rounded-xl bg-rose-500/12 px-3.5 py-2 text-[12px] font-semibold text-rose-600 transition hover:bg-rose-500/20 disabled:opacity-45 dark:text-rose-400"
                        >
                          <Trash2 size={12} />
                          Clear Credentials
                        </button>
                      )}
                    </div>
                  </form>

                  {/* Audio Engine (yt-dlp.exe) Version & Self-Updater */}
                  <div className={`${cardCls} flex flex-col gap-3.5`}>
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <p className="text-[13.5px] font-semibold text-[#111111] dark:text-[#F5F5F7]">
                            Audio Engine (yt-dlp.exe)
                          </p>
                          <span className="rounded-md bg-black/[0.06] px-2 py-0.5 font-mono text-[11px] font-semibold tabular-nums text-[#111111] dark:bg-white/[0.1] dark:text-[#F5F5F7]">
                            {effectiveSources?.ytDlpVersion
                              ? `v${effectiveSources.ytDlpVersion}`
                              : 'Not detected'}
                          </span>
                          <span className="rounded-full bg-black/[0.045] px-2 py-0.5 text-[10.5px] font-semibold text-[#55555B] dark:bg-white/[0.08] dark:text-[#A1A1AA]">
                            {ytDlpSourceLabel}
                          </span>
                        </div>
                        <p className="mt-1 text-[12px] leading-relaxed text-[#55555B] dark:text-[#A1A1AA]">
                          Automatic failover resolver for YouTube, SoundCloud, and direct URLs.
                          Updates verify SHA-256 checksums before replacing your local binary.
                        </p>
                      </div>
                    </div>

                    {effectiveSources?.ytDlpPath && (
                      <p className="truncate rounded-xl bg-black/[0.04] px-3 py-2 font-mono text-[11px] text-[#55555B] dark:bg-white/[0.05] dark:text-[#A1A1AA]">
                        {effectiveSources.ytDlpPath}
                      </p>
                    )}

                    {ytDlpFeedback && (
                      <p
                        className={`text-[12px] font-medium ${
                          ytDlpCheck?.updateAvailable
                            ? 'text-emerald-700 dark:text-emerald-400'
                            : 'text-[#55555B] dark:text-[#A1A1AA]'
                        }`}
                      >
                        {ytDlpFeedback}
                      </p>
                    )}

                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        disabled={checkingYtDlp || updatingYtDlp}
                        onClick={() => void handleCheckYtDlpUpdate()}
                        className="inline-flex cursor-pointer items-center gap-1.5 rounded-xl bg-black/[0.05] px-3.5 py-2 text-[12px] font-semibold text-[#111111] transition hover:bg-black/[0.09] disabled:opacity-50 dark:bg-white/[0.08] dark:text-[#F5F5F7] dark:hover:bg-white/[0.14]"
                      >
                        <RefreshCw size={12} className={checkingYtDlp ? 'animate-spin' : ''} />
                        {checkingYtDlp ? 'Checking…' : 'Check for Updates'}
                      </button>
                      <button
                        type="button"
                        disabled={updatingYtDlp || checkingYtDlp}
                        onClick={() => void handleUpdateYtDlp()}
                        className="inline-flex cursor-pointer items-center gap-1.5 rounded-xl bg-[#111111] px-4 py-2 text-[12px] font-semibold text-white transition hover:opacity-90 disabled:opacity-50 dark:bg-[#F5F5F7] dark:text-[#111111]"
                      >
                        {updatingYtDlp ? (
                          <RefreshCw size={12} className="animate-spin" />
                        ) : (
                          <Download size={12} />
                        )}
                        {updatingYtDlp ? 'Updating…' : 'Update Audio Engine'}
                      </button>
                    </div>
                  </div>
                </>
              );
            })()}

            {/* ==================== DISCORD RICH PRESENCE ==================== */}
            {activeSection === 'discord' && (() => {
              const effState = discordStatus?.state ?? (
                !preferences.discordRpcEnabled
                  ? 'disabled'
                  : 'discord-not-running'
              );
              const discordPill = (() => {
                switch (effState) {
                  case 'connected':
                    return {
                      text: 'Connected to Discord',
                      cls: 'bg-emerald-500/12 text-emerald-700 dark:bg-emerald-400/14 dark:text-emerald-300',
                      dot: 'bg-emerald-500',
                    };
                  case 'discord-not-running':
                    return {
                      text: 'Discord Not Detected',
                      cls: 'bg-amber-500/12 text-amber-700 dark:bg-amber-400/14 dark:text-amber-300',
                      dot: 'bg-amber-500',
                    };
                  case 'missing-client-id':
                    return {
                      text: 'Client ID Needed',
                      cls: 'bg-sky-500/12 text-sky-700 dark:bg-sky-400/14 dark:text-sky-300',
                      dot: 'bg-sky-500',
                    };
                  case 'error':
                    return {
                      text: 'Connection Error',
                      cls: 'bg-rose-500/12 text-rose-700 dark:bg-rose-400/14 dark:text-rose-300',
                      dot: 'bg-rose-500',
                    };
                  default:
                    return {
                      text: 'Disabled',
                      cls: 'bg-black/[0.06] text-[#6E6E73] dark:bg-white/[0.08] dark:text-[#98989F]',
                      dot: 'bg-[#8E8E93]',
                    };
                }
              })();

              const liveTrack = player.currentTrack;
              const isSample = !liveTrack;
              const previewTitle = liveTrack
                ? sanitizeTrackTitle(liveTrack.title, liveTrack.author) || 'Unknown Track'
                : 'Midnight City';
              const rawArtist = liveTrack ? sanitizeArtistName(liveTrack.author) : 'M83';
              const previewAlbum = liveTrack?.album?.trim() || (isSample ? 'Hurry Up, We’re Dreaming' : null);
              const previewState = (() => {
                if (!rawArtist || rawArtist === 'Unknown Artist') return 'Playing on Spotibai';
                if (previewAlbum && previewAlbum.toLowerCase() !== previewTitle.toLowerCase()) {
                  const combined = `${rawArtist} · ${previewAlbum}`;
                  if (combined.length <= 64) return combined;
                }
                return rawArtist;
              })();
              const previewIsLocal = Boolean(
                liveTrack && (liveTrack.source === 'local' || liveTrack.identifier.startsWith('local:')),
              );
              const previewArtUrl =
                !previewIsLocal && liveTrack?.artworkUrl
                  ? resolveArtworkUrl(liveTrack.artworkUrl, apiClient.getBaseUrl(), apiClient.getToken())
                  : null;
              const previewPaused = Boolean(liveTrack && (player.paused || player.status === 'paused' || !player.playing));
              const previewHidden = previewPaused && preferences.discordRpcHideWhenPaused;
              const previewDurMs = liveTrack
                ? (player.durationMs > 0 ? player.durationMs : liveTrack.durationMs)
                : 243_000;
              const previewPosMs = liveTrack ? Math.min(displayPositionMs, previewDurMs || displayPositionMs) : 78_000;
              const previewProgress = previewDurMs > 0 ? Math.max(0, Math.min(100, (previewPosMs / previewDurMs) * 100)) : 0;
              const showPreviewBar =
                !previewPaused && preferences.discordRpcShowTimestamps && previewDurMs > 0 && !liveTrack?.isStream;
              const headerText =
                preferences.discordRpcActivityType === 'listening'
                  ? 'LISTENING TO SPOTIBAI'
                  : 'PLAYING SPOTIBAI';
              const buttonLabel = liveTrack
                ? liveTrack.source === 'soundcloud'
                  ? 'Open on SoundCloud'
                  : liveTrack.source === 'spotify'
                    ? 'Open on Spotify'
                    : liveTrack.source === 'local'
                      ? null
                      : 'Listen on YouTube'
                : 'Listen on YouTube';

              const handleSaveDiscordClientId = async (e: React.FormEvent) => {
                e.preventDefault();
                const cleaned = discordClientIdInput.trim();
                if (cleaned && !/^\d{17,22}$/.test(cleaned)) {
                  pushToast('warning', 'Discord Application ID must be 17–22 digits');
                  return;
                }
                setSavingDiscordId(true);
                try {
                  await updatePreferences({ discordRpcClientId: cleaned || null });
                  pushToast('success', cleaned ? 'Discord Client ID saved' : 'Discord Client ID cleared');
                } finally {
                  setSavingDiscordId(false);
                }
              };

              return (
                <>
                  {/* Master Toggle + Status */}
                  <div className={`${cardCls} flex flex-col gap-4`}>
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <DiscordMark size={15} className="text-[#5865F2]" />
                        <p className="text-[13.5px] font-semibold text-[#111111] dark:text-[#F5F5F7]">
                          Discord Rich Presence
                        </p>
                      </div>
                      <span
                        className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[11px] font-semibold ${discordPill.cls}`}
                      >
                        <span className={`h-1.5 w-1.5 rounded-full ${discordPill.dot}`} />
                        {discordPill.text}
                      </span>
                    </div>

                    {discordStatus?.lastError && effState === 'error' && (
                      <div className="flex items-center gap-2 rounded-xl bg-rose-500/10 px-3 py-2 text-[12px] text-rose-700 dark:text-rose-300">
                        <AlertTriangle size={14} className="shrink-0" />
                        <span>{discordStatus.lastError}</span>
                      </div>
                    )}

                    <ToggleSwitch
                      checked={preferences.discordRpcEnabled}
                      onChange={(v) => void updatePreferences({ discordRpcEnabled: v })}
                      label="Enable Discord Rich Presence"
                      description="Broadcast your currently playing track natively via Rust IPC — stays live even when minimized to tray."
                    />
                  </div>

                  {/* Live Discord Activity Preview Card */}
                  <div className={`${cardCls} flex flex-col gap-3`}>
                    <div className="flex items-center justify-between">
                      <p className="text-[12.5px] font-semibold text-[#111111] dark:text-[#F5F5F7]">
                        Live Activity Preview
                      </p>
                      <span className="text-[11px] text-[#6E6E73] dark:text-[#98989F]">
                        {isSample ? 'Sample preview' : previewPaused ? 'Paused' : 'Live'}
                      </span>
                    </div>

                    {previewHidden ? (
                      <div className="rounded-xl border border-dashed border-black/[0.12] px-4 py-6 text-center text-[12px] text-[#6E6E73] dark:border-white/[0.14] dark:text-[#98989F]">
                        Activity is hidden on Discord while playback is paused.
                      </div>
                    ) : (
                      <div className="rounded-xl bg-[#1E1F22] p-3.5 text-[#F2F3F5] shadow-md ring-1 ring-white/[0.06]">
                        <p className="mb-2.5 text-[10px] font-bold tracking-[0.06em] text-[#B5BAC1]">
                          {headerText}
                        </p>
                        <div className="flex items-center gap-3.5">
                          <div className="relative h-16 w-16 shrink-0">
                            {previewArtUrl ? (
                              <img
                                src={previewArtUrl}
                                alt={previewTitle}
                                className="h-16 w-16 rounded-lg object-cover shadow-sm"
                              />
                            ) : (
                              <div className="flex h-16 w-16 items-center justify-center rounded-lg bg-gradient-to-br from-indigo-500/80 via-violet-500/75 to-fuchsia-500/75 shadow-sm">
                                <Radio size={24} className="text-white" />
                              </div>
                            )}
                            {(previewPaused || previewArtUrl) && (
                              <span
                                title={previewPaused ? 'Paused on Spotibai' : 'Playing on Spotibai'}
                                className="absolute -bottom-1 -right-1 flex h-5 w-5 items-center justify-center rounded-full bg-[#1E1F22] ring-2 ring-[#1E1F22]"
                              >
                                <span
                                  className={`flex h-4 w-4 items-center justify-center rounded-full text-[9px] font-bold text-white ${
                                    previewPaused ? 'bg-[#80848E]' : 'bg-[#5865F2]'
                                  }`}
                                >
                                  {previewPaused ? '❚❚' : '♪'}
                                </span>
                              </span>
                            )}
                          </div>

                          <div className="min-w-0 flex-1">
                            <p className="truncate text-[13.5px] font-semibold leading-snug text-white">
                              {previewTitle}
                            </p>
                            <p className="truncate text-[12px] text-[#DBDEE1]">{previewState}</p>
                            <p className="truncate text-[11px] text-[#949BA4]">
                              {previewPaused
                                ? 'Paused on Spotibai'
                                : previewAlbum || 'Playing on Spotibai'}
                            </p>

                            {showPreviewBar && (
                              <div className="mt-2 flex items-center gap-2 text-[10.5px] tabular-nums text-[#B5BAC1]">
                                <span>{formatTime(previewPosMs)}</span>
                                <div className="h-1 flex-1 overflow-hidden rounded-full bg-white/[0.14]">
                                  <div
                                    className="h-full rounded-full bg-white transition-[width] duration-300"
                                    style={{ width: `${previewProgress}%` }}
                                  />
                                </div>
                                <span>{formatTime(previewDurMs)}</span>
                              </div>
                            )}
                          </div>
                        </div>

                        {preferences.discordRpcShowSourceButton && buttonLabel && (
                          <div className="mt-3">
                            <div className="flex h-8 w-full items-center justify-center rounded-md bg-[#4E5058] text-[12px] font-medium text-white">
                              {buttonLabel}
                            </div>
                          </div>
                        )}
                      </div>
                    )}
                  </div>

                  {/* Display & Behavior */}
                  <div className={`${cardCls} flex flex-col gap-4`}>
                    <div className="flex flex-col gap-2">
                      <p className="text-[12.5px] font-semibold text-[#111111] dark:text-[#F5F5F7]">
                        Activity Header
                      </p>
                      <div
                        role="radiogroup"
                        aria-label="Discord activity header style"
                        className="inline-flex w-fit rounded-xl bg-black/[0.045] p-1 dark:bg-white/[0.06]"
                      >
                        {(
                          [
                            { id: 'listening', label: 'Listening to Spotibai' },
                            { id: 'playing', label: 'Playing Spotibai' },
                          ] as Array<{ id: DiscordRpcActivityType; label: string }>
                        ).map((opt) => {
                          const active = preferences.discordRpcActivityType === opt.id;
                          return (
                            <button
                              key={opt.id}
                              type="button"
                              role="radio"
                              aria-checked={active}
                              onClick={() =>
                                void updatePreferences({ discordRpcActivityType: opt.id })
                              }
                              className={`relative rounded-lg px-3.5 py-1.5 text-[12px] font-semibold transition ${
                                active
                                  ? 'text-white dark:text-[#111111]'
                                  : 'text-[#55555B] hover:text-[#111111] dark:text-[#A1A1AA] dark:hover:text-[#F5F5F7]'
                              }`}
                            >
                              {active && (
                                <LiquidMorphPill
                                  layoutId="discord-activity-type"
                                  intensity="subtle"
                                  className="rounded-lg bg-[#111111] dark:bg-[#F5F5F7]"
                                />
                              )}
                              <span className="relative z-10">{opt.label}</span>
                            </button>
                          );
                        })}
                      </div>
                    </div>

                    <div className="h-px bg-black/[0.06] dark:bg-white/[0.06]" />

                    <ToggleSwitch
                      checked={preferences.discordRpcShowTimestamps}
                      onChange={(v) => void updatePreferences({ discordRpcShowTimestamps: v })}
                      label="Show Live Progress & Timestamps"
                      description="Displays a synced progress bar (Listening) or elapsed time adjusted for playback speed."
                    />
                    <ToggleSwitch
                      checked={preferences.discordRpcHideWhenPaused}
                      onChange={(v) => void updatePreferences({ discordRpcHideWhenPaused: v })}
                      label="Hide Presence When Paused"
                      description="Clears your Discord status immediately when playback is paused."
                    />
                    <ToggleSwitch
                      checked={preferences.discordRpcShowSourceButton}
                      onChange={(v) => void updatePreferences({ discordRpcShowSourceButton: v })}
                      label="Show Source Link Button"
                      description="Adds a clean link button (YouTube / SoundCloud / Spotify) for online tracks."
                    />
                  </div>

                  {/* Discord Application Client ID */}
                  <form onSubmit={handleSaveDiscordClientId} className={`${cardCls} flex flex-col gap-3`}>
                    <div className="flex items-center justify-between gap-2">
                      <div>
                        <p className="text-[12.5px] font-semibold text-[#111111] dark:text-[#F5F5F7]">
                          Discord Application Client ID
                        </p>
                        <p className="mt-0.5 text-[11.5px] text-[#6E6E73] dark:text-[#98989F]">
                          Leave blank to use the built-in Spotibai ID, or override{' '}
                          <code className="font-mono">SPOTIBAI_DISCORD_CLIENT_ID</code>.
                        </p>
                      </div>
                      <button
                        type="button"
                        onClick={() =>
                          void window.reZero?.openExternal('https://discord.com/developers/applications')
                        }
                        className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-black/[0.05] px-2.5 py-1.5 text-[11.5px] font-semibold text-[#111111] hover:bg-black/[0.09] dark:bg-white/[0.08] dark:text-[#F5F5F7]"
                      >
                        Developer Portal
                        <ExternalLink size={11} />
                      </button>
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                      <input
                        type="text"
                        inputMode="numeric"
                        placeholder="Using built-in Spotibai ID (1579796534587957282)"
                        value={discordClientIdInput}
                        onChange={(e) => setDiscordClientIdInput(e.target.value)}
                        className="h-9 min-w-[220px] flex-1 rounded-xl border border-black/[0.08] bg-white px-3 font-mono text-[12px] outline-none focus:border-black/25 dark:border-white/[0.1] dark:bg-[#1E1E22]"
                      />
                      <button
                        type="submit"
                        disabled={savingDiscordId}
                        className="rounded-xl bg-[#111111] px-4 py-2 text-[12px] font-semibold text-white hover:opacity-90 disabled:opacity-50 dark:bg-[#F5F5F7] dark:text-[#111111]"
                      >
                        {savingDiscordId ? 'Saving…' : 'Save'}
                      </button>
                      {preferences.discordRpcClientId && (
                        <button
                          type="button"
                          onClick={() => {
                            setDiscordClientIdInput('');
                            void updatePreferences({ discordRpcClientId: null });
                          }}
                          className="rounded-xl bg-black/[0.05] px-3 py-2 text-[12px] font-semibold text-[#6E6E73] hover:bg-black/[0.09] dark:bg-white/[0.08] dark:text-[#98989F]"
                        >
                          Clear
                        </button>
                      )}
                    </div>

                    <p className="text-[11px] leading-relaxed text-[#6E6E73] dark:text-[#98989F]">
                      Works out of the box with Spotibai’s built-in Discord app (ID{' '}
                      <code className="font-mono">1579796534587957282</code>). To use your own app,
                      create one with art keys <code className="font-mono">spotibai_logo</code>,{' '}
                      <code className="font-mono">spotibai_icon</code>, and{' '}
                      <code className="font-mono">spotibai_paused</code> under{' '}
                      <strong>Rich Presence → Art Assets</strong> and paste its ID above.
                    </p>
                  </form>
                </>
              );
            })()}

            {/* ==================== REMOTE & BRIDGE ==================== */}
            {activeSection === 'remote' && (
              <>
                <form onSubmit={handleSaveConnection} className={`${cardCls} flex flex-col gap-4`}>
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <Server size={15} className="text-[#6E6E73] dark:text-[#98989F]" />
                      <p className="text-[13.5px] font-semibold text-[#111111] dark:text-[#F5F5F7]">
                        Kaijin Local Bridge
                      </p>
                    </div>
                    <span
                      className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[11px] font-semibold ${statusPill.cls}`}
                    >
                      <span className={`h-1.5 w-1.5 rounded-full ${statusPill.dot}`} />
                      {statusPill.text}
                    </span>
                  </div>

                  {lastError && status !== 'connected' && (
                    <div className="flex items-center gap-2 rounded-xl bg-rose-500/10 px-3 py-2 text-[12px] text-rose-700 dark:text-rose-300">
                      <AlertTriangle size={14} className="shrink-0" />
                      <span>{lastError}</span>
                    </div>
                  )}

                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <label className="flex flex-col gap-1">
                      <span className="text-[11.5px] font-semibold text-[#6E6E73] dark:text-[#98989F]">
                        Bridge URL
                      </span>
                      <input
                        type="url"
                        value={bridgeUrlInput}
                        onChange={(e) => setBridgeUrlInput(e.target.value)}
                        className="h-9 rounded-xl border border-black/[0.08] bg-white px-3 text-[12.5px] outline-none focus:border-black/25 dark:border-white/[0.1] dark:bg-[#1E1E22]"
                      />
                    </label>
                    <label className="flex flex-col gap-1">
                      <span className="text-[11.5px] font-semibold text-[#6E6E73] dark:text-[#98989F]">
                        Bridge Token
                      </span>
                      <div className="relative">
                        <input
                          type={showToken ? 'text' : 'password'}
                          value={bridgeTokenInput}
                          onChange={(e) => setBridgeTokenInput(e.target.value)}
                          className="h-9 w-full rounded-xl border border-black/[0.08] bg-white pl-3 pr-9 text-[12.5px] outline-none focus:border-black/25 dark:border-white/[0.1] dark:bg-[#1E1E22]"
                        />
                        <button
                          type="button"
                          onClick={() => setShowToken((v) => !v)}
                          aria-label={showToken ? 'Hide token' : 'Show token'}
                          className="absolute right-2.5 top-1/2 -translate-y-1/2 text-[#6E6E73] hover:text-[#111111] dark:text-[#98989F] dark:hover:text-white"
                        >
                          {showToken ? <EyeOff size={13} /> : <Eye size={13} />}
                        </button>
                      </div>
                    </label>
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="submit"
                      disabled={savingBridge}
                      className="rounded-xl bg-[#111111] px-4 py-2 text-[12px] font-semibold text-white hover:opacity-90 disabled:opacity-50 dark:bg-[#F5F5F7] dark:text-[#111111]"
                    >
                      {savingBridge ? 'Saving…' : 'Save & Reconnect'}
                    </button>
                    <button
                      type="button"
                      onClick={() => void connectBridge()}
                      className="rounded-xl bg-black/[0.05] px-3.5 py-2 text-[12px] font-semibold text-[#111111] hover:bg-black/[0.09] dark:bg-white/[0.08] dark:text-[#F5F5F7]"
                    >
                      Retry Now
                    </button>
                    <button
                      type="button"
                      disabled={restartingBackend}
                      onClick={() => void handleRestartBackend()}
                      className="inline-flex items-center gap-1.5 rounded-xl bg-black/[0.05] px-3.5 py-2 text-[12px] font-semibold text-[#111111] hover:bg-black/[0.09] disabled:opacity-50 dark:bg-white/[0.08] dark:text-[#F5F5F7]"
                    >
                      <RefreshCw size={12} className={restartingBackend ? 'animate-spin' : ''} />
                      Restart Backend
                    </button>
                  </div>
                </form>

                {/* LAN Mobile Remote */}
                <div className={`${cardCls} flex flex-col gap-4`}>
                  <ToggleSwitch
                    checked={Boolean(remoteStatus?.enabled)}
                    disabled={remoteBusy || status !== 'connected'}
                    onChange={(v) => void handleToggleRemote(v)}
                    label="LAN Mobile Remote"
                    description="Control Spotibai from your phone on the same Wi-Fi network."
                  />

                  {remoteStatus?.enabled && (
                    <div className="flex flex-col gap-3 rounded-xl bg-black/[0.03] p-4 sm:flex-row sm:items-center dark:bg-white/[0.04]">
                      {remoteStatus.qrDataUrl && (
                        <img
                          src={remoteStatus.qrDataUrl}
                          alt="LAN Remote QR Code"
                          className="h-28 w-28 shrink-0 rounded-xl bg-white p-1.5 shadow-xs"
                        />
                      )}
                      <div className="min-w-0 flex-1 space-y-2">
                        <div className="flex items-center gap-1.5 text-[12px] font-semibold text-[#111111] dark:text-[#F5F5F7]">
                          <Smartphone size={13} />
                          <span>Scan with your phone camera</span>
                        </div>
                        <p className="truncate font-mono text-[11.5px] text-[#6E6E73] dark:text-[#98989F]">
                          {remoteStatus.lanUrl}
                        </p>
                        <div className="flex flex-wrap items-center gap-2">
                          <button
                            type="button"
                            onClick={() => void handleCopyRemoteUrl()}
                            className="inline-flex items-center gap-1.5 rounded-lg bg-black/[0.06] px-2.5 py-1.5 text-[11.5px] font-semibold hover:bg-black/[0.1] dark:bg-white/[0.1]"
                          >
                            {copiedRemoteUrl ? <Check size={12} /> : <Copy size={12} />}
                            {copiedRemoteUrl ? 'Copied' : 'Copy URL'}
                          </button>
                          <button
                            type="button"
                            disabled={remoteBusy}
                            onClick={() => void handleRegenerateRemote()}
                            className="inline-flex items-center gap-1.5 rounded-lg bg-black/[0.06] px-2.5 py-1.5 text-[11.5px] font-semibold hover:bg-black/[0.1] dark:bg-white/[0.1]"
                          >
                            <RefreshCw size={12} />
                            New Pair Code
                          </button>
                        </div>
                      </div>
                    </div>
                  )}
                </div>
              </>
            )}

            {/* ==================== CACHE & STORAGE ==================== */}
            {activeSection === 'cache' && (
              <>
                {/* Storage Breakdown Analytics */}
                <div className={`${cardCls} flex flex-col gap-3`}>
                  <div className="flex items-baseline justify-between gap-2">
                    <p className="text-[26px] font-bold tracking-tight tabular-nums text-[#111111] dark:text-[#F5F5F7]">
                      {formatFileSize(totalUsedBytes)}
                    </p>
                    <p className="text-[12.5px] font-medium tabular-nums text-[#6E6E73] dark:text-[#98989F]">
                      {cacheStats?.freeDiskBytes
                        ? `${formatFileSize(cacheStats.freeDiskBytes)} free`
                        : 'Disk space'}
                    </p>
                  </div>

                  {/* Dual-segment bar */}
                  <div className="flex h-2 w-full overflow-hidden rounded-full bg-black/[0.08] dark:bg-white/[0.1]">
                    <div
                      className="h-full bg-[#111111] transition-all duration-300 dark:bg-[#F5F5F7]"
                      style={{ width: `${musicSharePct}%` }}
                    />
                    <div
                      className="h-full bg-[#8E8E96] transition-all duration-300 dark:bg-[#71717A]"
                      style={{ width: `${cacheSharePct}%` }}
                    />
                  </div>

                  <div className="flex flex-wrap items-center gap-4 text-[12px] text-[#6E6E73] dark:text-[#98989F]">
                    <span className="inline-flex items-center gap-1.5">
                      <span className="h-2 w-2 rounded-full bg-[#111111] dark:bg-[#F5F5F7]" />
                      Your music {formatFileSize(yourMusicBytes)}
                    </span>
                    <span className="inline-flex items-center gap-1.5">
                      <span className="h-2 w-2 rounded-full bg-[#8E8E96]" />
                      Cache {formatFileSize(cacheBytes)}
                    </span>
                  </div>
                </div>

                {/* Cache Controls */}
                <div className={`${cardCls} flex flex-col gap-4`}>
                  <div className="flex items-center justify-between gap-3">
                    <div>
                      <p className="text-[13.5px] font-semibold text-[#111111] dark:text-[#F5F5F7]">
                        Songs, lyrics and artwork
                      </p>
                      <p className="mt-0.5 text-[12px] text-[#6E6E73] dark:text-[#98989F]">
                        Saved automatically while you listen ({cacheStats?.cachedTrackCount ?? 0}{' '}
                        cached {cacheStats?.cachedTrackCount === 1 ? 'song' : 'songs'}).
                      </p>
                    </div>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => void handleOpenCacheFolder()}
                        title="Open Cache Folder"
                        className="inline-flex items-center gap-1.5 rounded-xl bg-black/[0.05] px-3 py-1.5 text-[12px] font-semibold text-[#111111] hover:bg-black/[0.09] dark:bg-white/[0.08] dark:text-[#F5F5F7]"
                      >
                        <FolderOpen size={13} />
                        Folder
                      </button>
                      <button
                        type="button"
                        disabled={cacheBusy || status !== 'connected'}
                        onClick={() => void handleClearCache()}
                        className="inline-flex items-center gap-1.5 rounded-xl bg-rose-500/12 px-3 py-1.5 text-[12px] font-semibold text-rose-600 hover:bg-rose-500/20 disabled:opacity-40 dark:text-rose-400"
                      >
                        <Trash2 size={13} />
                        Clear Cache
                      </button>
                    </div>
                  </div>

                  <div className="h-px bg-black/[0.06] dark:bg-white/[0.07]" />

                  {/* Maximum Cache Size Segmented Pills */}
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="min-w-0">
                      <p className="text-[13.5px] font-semibold text-[#111111] dark:text-[#F5F5F7]">
                        Maximum cache size
                      </p>
                      <p className="mt-0.5 text-[12px] text-[#6E6E73] dark:text-[#98989F]">
                        {activeCacheLimitMeta.hint}
                      </p>
                    </div>
                    <div className="inline-flex rounded-xl bg-black/[0.05] p-1 dark:bg-white/[0.07]">
                      {CACHE_LIMIT_OPTIONS.map((opt) => {
                        const selected = activeMaxCacheGb === opt.value;
                        return (
                          <button
                            key={opt.label}
                            type="button"
                            disabled={cacheBusy}
                            onClick={() => void handleSetCacheLimit(opt.value)}
                            className={`rounded-lg px-3 py-1.5 text-[12px] font-semibold transition ${
                              selected
                                ? 'bg-[#111111] text-white shadow-xs dark:bg-[#F5F5F7] dark:text-[#111111]'
                                : 'text-[#6E6E73] hover:text-[#111111] dark:text-[#98989F] dark:hover:text-white'
                            }`}
                          >
                            {opt.label}
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  <div className="h-px bg-black/[0.06] dark:bg-white/[0.07]" />

                  <ToggleSwitch
                    checked={preferences.showCachedInLibrary ?? false}
                    onChange={(v) => {
                      void updatePreferences({ showCachedInLibrary: v });
                      if (v) void fetchCachedTracks();
                    }}
                    label="Show cached songs in library"
                    description="Display a Cached Songs section in Library for instant offline-ready playback."
                  />
                </div>

                {/* Listening History Cleanup shortcut */}
                <div className={`${cardCls} flex items-center justify-between gap-4`}>
                  <div className="min-w-0">
                    <p className="text-[13.5px] font-semibold text-[#111111] dark:text-[#F5F5F7]">
                      Listening History
                    </p>
                    <p className="mt-0.5 text-[12px] text-[#6E6E73] dark:text-[#98989F]">
                      Clear Recently Played and reset personalized Home mixes.
                    </p>
                  </div>
                  {confirmClearHistory ? (
                    <div className="flex shrink-0 items-center gap-2">
                      <button
                        type="button"
                        disabled={clearingHistory}
                        onClick={() => void handleClearHistoryConfirm()}
                        className="rounded-xl bg-rose-600 px-3 py-1.5 text-[12px] font-semibold text-white hover:bg-rose-700 disabled:opacity-50"
                      >
                        {clearingHistory ? 'Clearing…' : 'Confirm Clear'}
                      </button>
                      <button
                        type="button"
                        onClick={() => setConfirmClearHistory(false)}
                        className="rounded-xl bg-black/[0.06] px-3 py-1.5 text-[12px] font-semibold"
                      >
                        Cancel
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      disabled={status !== 'connected'}
                      onClick={() => setConfirmClearHistory(true)}
                      className="inline-flex shrink-0 items-center gap-1.5 rounded-xl bg-rose-500/12 px-3.5 py-2 text-[12px] font-semibold text-rose-600 hover:bg-rose-500/20 disabled:opacity-40 dark:text-rose-400"
                    >
                      <Trash2 size={13} />
                      Clear History
                    </button>
                  )}
                </div>
              </>
            )}

            {/* ==================== DIAGNOSTICS ==================== */}
            {activeSection === 'diagnostics' && (
              <>
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <div className={cardCls}>
                    <p className="text-[12px] font-semibold text-[#55555B] dark:text-[#A1A1AA]">
                      Local Audio Engine
                    </p>
                    <div className="mt-2.5 space-y-1.5 text-[12.5px]">
                      <div className="flex justify-between">
                        <span className="text-[#6E6E73] dark:text-[#98989F]">Sample Rate</span>
                        <span className="font-semibold tabular-nums">
                          {localDiag?.sampleRate ? `${localDiag.sampleRate} Hz` : '48000 Hz'}
                        </span>
                      </div>
                      <div className="flex justify-between">
                        <span className="text-[#6E6E73] dark:text-[#98989F]">Output Device</span>
                        <span className="max-w-[170px] truncate font-semibold">
                          {resolvedLocalDiagDeviceLabel}
                        </span>
                      </div>
                      <div className="flex justify-between">
                        <span className="text-[#6E6E73] dark:text-[#98989F]">Active Deck</span>
                        <span className="font-semibold">{localDiag?.activeDeck ?? 'A'}</span>
                      </div>
                      <div className="flex justify-between">
                        <span className="text-[#6E6E73] dark:text-[#98989F]">EQ Headroom</span>
                        <span className="font-semibold tabular-nums">
                          {localDiag ? `${localDiag.eqHeadroomDb.toFixed(1)} dB` : '0.0 dB'}
                        </span>
                      </div>
                    </div>
                  </div>

                  <div className={cardCls}>
                    <p className="text-[12px] font-semibold text-[#55555B] dark:text-[#A1A1AA]">
                      Audio Engine &amp; Bridge
                    </p>
                    <div className="mt-2.5 space-y-1.5 text-[12.5px]">
                      <div className="flex justify-between">
                        <span className="text-[#6E6E73] dark:text-[#98989F]">Engine State</span>
                        <span className="font-semibold">
                          {diag?.audioEngine?.state === 'ready'
                            ? 'Audio Ready'
                            : diag?.audioEngine?.state === 'fallback'
                              ? 'Fallback Active'
                              : diag?.audioEngine?.state === 'initializing'
                                ? 'Initializing'
                                : 'Offline'}
                        </span>
                      </div>
                      <div className="flex justify-between">
                        <span className="text-[#6E6E73] dark:text-[#98989F]">Primary Engine</span>
                        <span className="font-semibold">
                          {diag?.audioEngine?.innertubeReady
                            ? 'youtubei.js (Ready)'
                            : 'youtubei.js (Offline)'}
                        </span>
                      </div>
                      <div className="flex justify-between">
                        <span className="text-[#6E6E73] dark:text-[#98989F]">Fallback Binary</span>
                        <span className="font-mono text-[12px] font-semibold tabular-nums">
                          {diag?.audioEngine?.ytDlpVersion
                            ? `yt-dlp ${diag.audioEngine.ytDlpVersion}`
                            : diag?.audioEngine?.ytDlpReady
                              ? 'yt-dlp ready'
                              : 'Missing'}
                        </span>
                      </div>
                      <div className="flex justify-between">
                        <span className="text-[#6E6E73] dark:text-[#98989F]">Memory / Uptime</span>
                        <span className="font-semibold tabular-nums">
                          {diag
                            ? `${diag.memoryMb} MB · ${Math.floor(diag.uptimeSec / 60)}m ${diag.uptimeSec % 60}s`
                            : '—'}
                        </span>
                      </div>
                    </div>
                  </div>
                </div>

                {/* Live Logs */}
                <div className={`${cardCls} flex flex-col gap-3`}>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <Terminal size={14} className="text-[#6E6E73] dark:text-[#98989F]" />
                      <span className="text-[13px] font-semibold">Live Pipeline Logs</span>
                      {diagLoading && (
                        <span className="text-[11px] text-[#6E6E73]">Refreshing…</span>
                      )}
                    </div>
                    <button
                      type="button"
                      onClick={() => void handleCopyDebugSnapshot()}
                      className="inline-flex items-center gap-1.5 rounded-xl bg-black/[0.05] px-3 py-1.5 text-[11.5px] font-semibold hover:bg-black/[0.09] dark:bg-white/[0.08]"
                    >
                      <Copy size={11} />
                      Copy Snapshot
                    </button>
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <input
                      type="text"
                      value={logSearch}
                      onChange={(e) => setLogSearch(e.target.value)}
                      placeholder="Filter logs…"
                      className="h-8 flex-1 rounded-xl border border-black/[0.08] bg-white px-3 text-[12px] outline-none dark:border-white/[0.1] dark:bg-[#1E1E22]"
                    />
                    <select
                      value={logLevelFilter}
                      onChange={(e) => setLogLevelFilter(e.target.value as 'all' | LogLevel)}
                      className="h-8 rounded-xl border border-black/[0.08] bg-white px-2.5 text-[12px] outline-none dark:border-white/[0.1] dark:bg-[#1E1E22]"
                    >
                      <option value="all">All levels</option>
                      <option value="info">Info</option>
                      <option value="warn">Warn</option>
                      <option value="error">Error</option>
                    </select>
                  </div>

                  <div className="rz-scroll max-h-[260px] overflow-y-auto rounded-xl border border-black/10 bg-[#121215] p-3 font-mono text-[11px] leading-relaxed text-[#D4D4D8] dark:border-white/[0.08]">
                    {filteredLogs.length === 0 ? (
                      <p className="text-[#71717A]">No log entries matching filter.</p>
                    ) : (
                      filteredLogs.slice(-120).map((entry, idx) => (
                        <div key={`${entry.timestamp}-${idx}`} className="py-0.5">
                          <span className="text-[#71717A]">
                            [{entry.timestamp.slice(11, 19)}]
                          </span>{' '}
                          <span
                            className={
                              entry.level === 'error'
                                ? 'text-rose-400'
                                : entry.level === 'warn'
                                  ? 'text-amber-400'
                                  : 'text-emerald-400'
                            }
                          >
                            {entry.level.toUpperCase()}
                          </span>{' '}
                          <span className="text-[#98989F]">({entry.scope})</span> {entry.message}
                        </div>
                      ))
                    )}
                  </div>
                </div>
              </>
            )}

            {/* ==================== ABOUT ==================== */}
            {activeSection === 'about' && (
              <div className={`${cardCls} flex flex-col gap-4`}>
                <div>
                  <p className="text-[16px] font-bold text-[#111111] dark:text-[#F5F5F7]">
                    Spotibai Desktop
                  </p>
                  <p className="mt-1 text-[12.5px] leading-relaxed text-[#55555B] dark:text-[#A1A1AA]">
                    Minimalist Windows desktop music client powered by an in-process Kaijin audio
                    engine (<code className="font-mono text-[11.5px]">youtubei.js</code> +{' '}
                    <code className="font-mono text-[11.5px]">yt-dlp</code>) and 48 kHz Web Audio
                    DSP.
                  </p>
                </div>
                <div className="h-px bg-black/[0.06] dark:bg-white/[0.07]" />
                <div className="grid grid-cols-2 gap-3 text-[12.5px]">
                  <div>
                    <p className="text-[#6E6E73] dark:text-[#98989F]">Audio DSP</p>
                    <p className="font-semibold">48 kHz Dual-Deck Web Audio + 15-Band EQ</p>
                  </div>
                  <div>
                    <p className="text-[#6E6E73] dark:text-[#98989F]">Pitch &amp; FX</p>
                    <p className="font-semibold">AudioWorklet Pitch Shifter + Room Reverb</p>
                  </div>
                  <div>
                    <p className="text-[#6E6E73] dark:text-[#98989F]">Audio Engine</p>
                    <p className="font-semibold">In-Process youtubei.js + SoundCloud + Spotify Mirror</p>
                  </div>
                  <div>
                    <p className="text-[#6E6E73] dark:text-[#98989F]">Fallback &amp; Storage</p>
                    <p className="font-semibold">Bundled yt-dlp.exe + SQLite + Local LRU Cache</p>
                  </div>
                </div>
              </div>
            )}
          </LiquidMorphView>
        </div>
      </div>
    </div>
  );
};
