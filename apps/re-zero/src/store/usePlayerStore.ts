import { create } from 'zustand';
import {
  BUILTIN_EQ_PRESET_NAMES,
  EQ_PRESETS,
  createEmptyPlayerState,
  createEmptyQueueState,
  createFlatEqBands,
  getEquivalentTrackIds,
  isSameTrackId,
  sanitizeArtistName,
  sanitizeTrackTitle,
  type AudioFilterPreset,
  type EqPresetRecord,
  type EqualizerBand,
  type LoopMode,
  type LyricsResult,
  type PlayPlaylistMode,
  type PlaybackSession,
  type PlayerState,
  type QueuePlayMode,
  type QueueState,
  type RemoteCommandPayload,
  type SearchFilterSource,
  type SpeedFxPrefs,
  type Track,
} from '@kaijin-re-zero/shared';
import { apiClient } from '@/lib/apiClient';
import { clampPitchSemitones, clampSpeed } from '@/lib/audioDsp';
import {
  DEFAULT_PASTEL_THEME,
  extractPastelTheme,
  type PastelAccentTheme,
} from '@/lib/colorExtractor';
import { resolveArtworkUrl } from '@/lib/format';
import { ListeningTracker } from '@/lib/listeningTracker';
import { localAudioEngine } from '@/lib/localAudioEngine';
import {
  createInitialMachineState,
  deriveLegacyPlaybackFlags,
  transitionPlayerMachine,
  type PlayerMachineEvent,
  type PlayerMachineState,
} from '@/lib/playerStateMachine';
import { SessionPersistenceController } from '@/lib/sessionPersistence';
import { socketClient } from '@/lib/socketClient';
import { useConnectionStore } from './useConnectionStore';
import { useLibraryStore } from './useLibraryStore';
import { useUiStore } from './useUiStore';

const FALLBACK_BUILTIN_PRESETS: EqPresetRecord[] = BUILTIN_EQ_PRESET_NAMES.map((name) => ({
  name,
  isBuiltin: true,
  bands: EQ_PRESETS[name].map((b) => ({ ...b })),
}));

const DEFAULT_SPEED_FX: SpeedFxPrefs = {
  speed: 1.0,
  pitchSemitones: 0,
  linkSpeedToPitch: false,
  keepAcrossTracks: true,
  reverbEnabled: false,
};

let latestColorRequestId = 0;
let pendingPastelTrack: Track | null | undefined = undefined;
let lyricsAbortController: AbortController | null = null;
let localQueueIdSeq = 0;
let localSessionId = 0;
let lastLocalErrorAt = 0;
let lastBridgeSyncAt = 0;
let sessionRestoredOnce = false;
const listeningTracker = new ListeningTracker();
const sessionPersistence = new SessionPersistenceController({
  periodicIntervalMs: 5_000,
  discreteDebounceMs: 400,
  onSave: (session) => {
    void apiClient.savePlaybackSession(session).catch(() => undefined);
  },
  onBeaconSave: (session) => apiClient.savePlaybackSessionBeacon(session),
});
let pendingAutoplayFetch: { sessionId: number; promise: Promise<Track | null> } | null = null;
let prebufferedTarget: {
  trackKey: string;
  track: Track;
  mode: 'upcoming' | 'loop-track' | 'loop-queue' | 'autoplay';
} | null = null;
const recentlyPrefetchedIds = new Map<string, number>();
let nextQueuePrefetchAbort: AbortController | null = null;
let lastPreResolvedQueueTrackId: string | null = null;
let lastPreResolvedAt = 0;
let lastDeviceFallbackToastAt = 0;

function isTrackFavorited(identifier: string, favoriteIds: Record<string, true>): boolean {
  for (const variant of getEquivalentTrackIds(identifier)) {
    if (favoriteIds[variant]) return true;
  }
  return false;
}

function cancelPendingQueuePreResolve(): void {
  if (nextQueuePrefetchAbort) {
    nextQueuePrefetchAbort.abort();
    nextQueuePrefetchAbort = null;
  }
}

function preResolveNextQueuedTrack(
  upcoming: Track[],
  loop: LoopMode,
  current: Track | null,
  previous: Track[],
): void {
  let nextTrack: Track | null = upcoming[0] ?? null;
  if (!nextTrack && loop === 'queue' && current) {
    const loopOrder = [current, ...previous].slice(0, 50).reverse();
    nextTrack = loopOrder[0] ?? null;
  }
  if (!nextTrack || nextTrack.source === 'local' || nextTrack.localPath) {
    cancelPendingQueuePreResolve();
    lastPreResolvedQueueTrackId = null;
    return;
  }

  const targetId = nextTrack.identifier || nextTrack.uri || '';
  const now = Date.now();
  if (
    targetId &&
    lastPreResolvedQueueTrackId &&
    isSameTrackId(lastPreResolvedQueueTrackId, targetId) &&
    now - lastPreResolvedAt < 10 * 60 * 1000
  ) {
    return;
  }

  cancelPendingQueuePreResolve();
  const controller = new AbortController();
  nextQueuePrefetchAbort = controller;
  lastPreResolvedQueueTrackId = targetId;
  lastPreResolvedAt = now;

  void apiClient.prefetchAudioStreams([nextTrack], controller.signal).catch(() => undefined);
}

function getTrackKey(track: Track): string {
  return track.queueItemId ?? `${track.identifier}:${track.uri ?? track.localPath ?? ''}`;
}

function getTrackLoudnessDb(track: Track): number | null {
  if (typeof track.loudnessDb === 'number' && Number.isFinite(track.loudnessDb)) {
    return track.loudnessDb;
  }
  if (typeof track.replayGainDb === 'number' && Number.isFinite(track.replayGainDb)) {
    return track.replayGainDb;
  }
  return null;
}

function makeRetryUrlResolver(track: Track) {
  return (attempt: number, preferAltFormat: boolean) =>
    apiClient.getAudioStreamUrl(track, {
      refresh: true,
      attempt,
      prefer: preferAltFormat ? 'aac' : 'opus',
    });
}

function makeLocalQueueId(): string {
  return `local-${++localQueueIdSeq}-${Date.now()}`;
}

function toCleanTrack(track: Track): Track {
  const cleanDur =
    typeof track.durationMs === 'number' && Number.isFinite(track.durationMs) && track.durationMs > 0
      ? track.durationMs
      : 0;
  const cleanUri = typeof track.uri === 'string' && track.uri.trim().length > 0 ? track.uri.trim() : null;
  const clean: Track = {
    ...(track.queueItemId ? { queueItemId: track.queueItemId } : {}),
    encoded: typeof track.encoded === 'string' ? track.encoded : '',
    identifier: track.identifier,
    title: track.title || 'Unknown Title',
    author: track.author || 'Unknown Artist',
    durationMs: cleanDur,
    isStream: Boolean(track.isStream),
    isSeekable: Boolean(track.isSeekable),
    uri: cleanUri,
    artworkUrl: typeof track.artworkUrl === 'string' && track.artworkUrl.trim().length > 0 ? track.artworkUrl.trim() : null,
    source: track.source,
    ...(track.isrc !== undefined ? { isrc: track.isrc } : {}),
    ...(track.album !== undefined ? { album: track.album } : {}),
    ...(track.artistBrowseId !== undefined ? { artistBrowseId: track.artistBrowseId } : {}),
    ...(track.localPath !== undefined ? { localPath: track.localPath } : {}),
    ...(track.requester !== undefined ? { requester: track.requester } : {}),
    ...(track.loudnessDb !== undefined ? { loudnessDb: track.loudnessDb } : {}),
    ...(track.replayGainDb !== undefined ? { replayGainDb: track.replayGainDb } : {}),
  };
  return clean;
}

function withQueueItemId(track: Track): Track {
  const clean = toCleanTrack(track);
  const normalized =
    clean.isStream && (clean.durationMs > 0 || clean.source !== 'youtube')
      ? { ...clean, isStream: false, isSeekable: true }
      : clean;
  return normalized.queueItemId
    ? normalized
    : { ...normalized, queueItemId: makeLocalQueueId() };
}

function sumDuration(tracks: Track[]): number {
  return tracks.reduce((acc, t) => acc + (Number.isFinite(t.durationMs) ? t.durationMs : 0), 0);
}

function createInitialPlayer(): PlayerState {
  return {
    ...createEmptyPlayerState(),
    status: 'idle',
    connected: true,
    autoplay: true,
  };
}

interface PlayerStoreState {
  bridgeConnected: boolean;
  machine: PlayerMachineState;
  player: PlayerState;
  queue: QueueState;

  eqPresets: EqPresetRecord[];
  speedFx: SpeedFxPrefs;

  displayPositionMs: number;
  isScrubbing: boolean;
  scrubPositionMs: number;
  lastSeekAt: number;

  pastelTheme: PastelAccentTheme;
  pastelArtworkKey: string | null;

  lyrics: LyricsResult | null;
  lyricsLoading: boolean;
  lyricsTrackKey: string | null;

  setBridgeConnected: (connected: boolean) => void;
  reconcileFromNativeEngine: (player: PlayerState, queue: QueueState) => void;
  setAutoplay: (enabled: boolean) => void;
  hydrateSpeedFx: (prefs: SpeedFxPrefs) => void;
  setSpeedFx: (patch: Partial<SpeedFxPrefs>) => Promise<void>;
  resetSpeedFx: () => Promise<void>;
  syncBackendFilters: (filters: PlayerState['filters']) => void;
  handleRemoteCommand: (cmd: RemoteCommandPayload) => Promise<void>;
  restoreSavedSession: () => Promise<void>;
  flushOnClose: () => void;
  prepareForProfileSwitch: (options?: { skipPersist?: boolean }) => Promise<void>;
  tickPosition: () => void;
  syncPositionNow: () => void;

  setScrubbing: (active: boolean, positionMs?: number) => void;
  fetchEqPresets: () => Promise<void>;
  fetchLyricsForCurrent: (force?: boolean) => Promise<void>;
  prefetchTrack: (track: Track) => void;
  syncTray: () => void;

  // Controls
  playPlayback: () => Promise<void>;
  pausePlayback: () => Promise<void>;
  togglePlayback: () => Promise<void>;
  stopPlayback: () => Promise<void>;
  skipTrack: (count?: number) => Promise<void>;
  previousTrack: () => Promise<void>;
  seekTo: (positionMs: number) => Promise<void>;
  setVolume: (volume: number) => Promise<void>;
  cycleLoop: () => Promise<void>;
  shuffleQueue: () => Promise<void>;
  toggleAutoplay: () => Promise<void>;
  applyEq: (payload: { preset?: string; bands?: EqualizerBand[] }) => Promise<void>;
  saveEqPreset: (name: string, bands: EqualizerBand[]) => Promise<boolean>;
  deleteEqPreset: (name: string) => Promise<boolean>;
  toggleFilter: (preset: AudioFilterPreset | 'reset') => Promise<void>;

  // Queue operations
  playQuery: (query: string, source?: SearchFilterSource, mode?: QueuePlayMode) => Promise<boolean>;
  playTrack: (track: Track, mode?: QueuePlayMode) => Promise<boolean>;
  playTracks: (tracks: Track[], mode?: QueuePlayMode) => Promise<boolean>;
  playPlaylist: (
    playlistId: string,
    options?: { shuffle?: boolean; mode?: PlayPlaylistMode },
  ) => Promise<boolean>;
  playDailyMix: () => Promise<boolean>;
  jumpToQueueItem: (queueItemId: string) => Promise<void>;
  moveQueueItem: (fromIndex: number, toIndex: number) => Promise<void>;
  removeQueueItem: (queueItemId: string) => Promise<void>;
  clearQueue: () => Promise<void>;
}

export const usePlayerStore = create<PlayerStoreState>((set, get) => {
  let pendingSeekLock: { targetMs: number; expiresAt: number } | null = null;
  let lastZustandPosCommitAt = 0;
  let advancingSessionId: number | null = null;

  const pushSyncToBridge = (player: PlayerState, queue: QueueState, force = false) => {
    if (!socketClient.isConnected()) return;
    const now = Date.now();
    if (!force && now - lastBridgeSyncAt < 800) return;
    lastBridgeSyncAt = now;
    socketClient.emit('player:sync', { player, queue });
  };

  const refreshPastelForTrack = (track: Track | null) => {
    const ui = useUiStore.getState();
    const docHidden = typeof document !== 'undefined' && document.visibilityState === 'hidden';
    if (ui.isLowPowerMode || docHidden) {
      pendingPastelTrack = track;
      return;
    }
    pendingPastelTrack = undefined;
    const rawArt = track?.artworkUrl ?? null;
    const resolvedArt = resolveArtworkUrl(rawArt, apiClient.getBaseUrl(), apiClient.getToken());
    const key = resolvedArt ?? '__default__';
    if (get().pastelArtworkKey === key) return;

    set({ pastelArtworkKey: key });
    if (!resolvedArt) {
      set({ pastelTheme: DEFAULT_PASTEL_THEME });
      return;
    }

    const reqId = ++latestColorRequestId;
    void extractPastelTheme(resolvedArt).then((theme) => {
      if (reqId === latestColorRequestId) {
        set({ pastelTheme: theme });
      }
    });
  };

  const buildCurrentSessionSnapshot = (): PlaybackSession => {
    const { player, queue, speedFx } = get();
    const livePos =
      player.currentTrack && player.status === 'playing'
        ? localAudioEngine.getPositionMs() || player.positionMs
        : player.positionMs;
    return {
      currentTrack: player.currentTrack,
      positionMs: Math.max(0, Math.round(livePos)),
      upcoming: queue.upcoming.slice(0, 100),
      previous: queue.previous.slice(0, 50),
      loop: player.loop,
      autoplay: player.autoplay,
      volume: player.volume,
      eqPreset: player.filters.eqPreset,
      eqBands: player.filters.eqBands,
      activeFilters: player.filters.activePresets,
      speedFx,
      updatedAt: new Date().toISOString(),
    };
  };

  const commitState = (nextPlayer: PlayerState, nextQueue?: QueueState, syncForce = false) => {
    const prevTrackId = get().player.currentTrack?.identifier ?? null;
    const nextTrackId = nextPlayer.currentTrack?.identifier ?? null;
    const trackChanged =
      prevTrackId !== nextTrackId && !isSameTrackId(prevTrackId, nextTrackId);
    const queue = nextQueue ?? get().queue;
    const nextWithVersion: PlayerState = {
      ...nextPlayer,
      stateVersion: nextPlayer.stateVersion || get().player.stateVersion + 1,
    };
    set({
      player: nextWithVersion,
      queue,
      displayPositionMs: get().isScrubbing ? get().scrubPositionMs : nextWithVersion.positionMs,
      ...(trackChanged ? { lyrics: null, lyricsTrackKey: null } : {}),
    });

    refreshPastelForTrack(nextWithVersion.currentTrack);
    get().syncTray();
    pushSyncToBridge(nextWithVersion, queue, syncForce);
    if (get().bridgeConnected) {
      sessionPersistence.notifyDiscrete(buildCurrentSessionSnapshot());
    }

    if (trackChanged && useUiStore.getState().expandedNowPlayingOpen) {
      void get().fetchLyricsForCurrent(true);
    }
  };

  const sendListeningCommit = (
    payload: ReturnType<ListeningTracker['flush']>,
    useBeacon = false,
  ) => {
    if (!payload) return;
    if (useBeacon) {
      if (!apiClient.commitListeningBeacon(payload)) {
        void apiClient.commitListeningSession(payload).catch(() => undefined);
      }
      return;
    }
    void apiClient.commitListeningSession(payload).catch(() => undefined);
  };

  const dispatchMachine = (
    event: PlayerMachineEvent,
    playerPatch?: Partial<PlayerState>,
    nextQueue?: QueueState,
    syncForce = false,
  ): PlayerMachineState => {
    const prevMachine = get().machine;
    const nextMachine = transitionPlayerMachine(prevMachine, event);
    const flags = deriveLegacyPlaybackFlags(nextMachine);
    const curPlayer = get().player;

    const nextPlayer: PlayerState = {
      ...curPlayer,
      ...playerPatch,
      ...flags,
      currentTrack: nextMachine.currentTrack,
      positionMs: nextMachine.positionMs,
      durationMs: nextMachine.durationMs,
      timestamp: Date.now(),
      stateVersion: curPlayer.stateVersion + 1,
    };

    set({ machine: nextMachine });
    sendListeningCommit(listeningTracker.onStateChange(nextMachine));
    commitState(nextPlayer, nextQueue, syncForce);
    return nextMachine;
  };

  const reportPlaybackError = (message: string, sessionId?: number) => {
    const activeSid = sessionId ?? localSessionId;
    if (activeSid !== localSessionId) {
      return;
    }
    dispatchMachine({ type: 'ERROR', sessionId: activeSid, message }, undefined, undefined, true);

    const now = Date.now();
    if (now - lastLocalErrorAt < 1500) {
      return;
    }
    lastLocalErrorAt = now;
    useUiStore.getState().pushToast('error', message);
  };

  const fetchAndApplyAudioMeta = (track: Track, sessionId: number, trackKey: string) => {
    if (getTrackLoudnessDb(track) !== null) return;
    void apiClient
      .getAudioMeta(track)
      .then((meta) => {
        if (sessionId !== localSessionId) return;
        if (typeof meta.loudnessDb === 'number' && Number.isFinite(meta.loudnessDb)) {
          localAudioEngine.setActiveTrackLoudness(meta.loudnessDb, trackKey);
        }
        if (meta.codec || meta.bitrateKbps) {
          const lp = get().player;
          if (lp.currentTrack && getTrackKey(lp.currentTrack) === trackKey) {
            const updated: PlayerState = {
              ...lp,
              streamCodec: meta.codec ?? lp.streamCodec,
              streamBitrateKbps: meta.bitrateKbps ?? lp.streamBitrateKbps,
            };
            set({ player: updated });
          }
        }
      })
      .catch(() => undefined);
  };

  const resetSpeedFxIfPerTrack = () => {
    const fx = get().speedFx;
    if (fx.keepAcrossTracks) return;
    if (
      Math.abs(fx.speed - 1.0) > 0.005 ||
      Math.abs(fx.pitchSemitones) > 0.05 ||
      fx.reverbEnabled
    ) {
      void get().resetSpeedFx();
    }
  };

  const fetchNextAutoplayTrack = (seed: Track, sessionId: number): Promise<Track | null> => {
    if (pendingAutoplayFetch && pendingAutoplayFetch.sessionId === sessionId) {
      return pendingAutoplayFetch.promise;
    }
    const { queue } = get();
    const excludeIds = Array.from(
      new Set(
        [
          seed.identifier,
          ...queue.previous.slice(0, 30).map((t) => t.identifier),
          ...queue.upcoming.map((t) => t.identifier),
        ].filter(Boolean),
      ),
    );
    const promise = apiClient
      .getRelatedTracks({ track: seed, excludeIds, limit: 6 })
      .then((res) => res.tracks[0] ?? null)
      .catch(() => null);
    pendingAutoplayFetch = { sessionId, promise };
    return promise;
  };

  const startLocalTrack = async (track: Track, nextUpcoming: Track[], nextPrevious: Track[]) => {
    const sessionId = ++localSessionId;
    advancingSessionId = null;
    pendingSeekLock = null;
    prebufferedTarget = null;
    pendingAutoplayFetch = null;
    lastLocalErrorAt = 0;
    resetSpeedFxIfPerTrack();
    const withId = withQueueItemId(track);
    const trackKey = getTrackKey(withId);
    const loudnessDb = getTrackLoudnessDb(withId);
    const cur = get().player;
    const isFav = isTrackFavorited(withId.identifier, useLibraryStore.getState().favoriteIds);

    const nextQueue: QueueState = {
      current: withId,
      upcoming: nextUpcoming,
      previous: nextPrevious.slice(0, 50),
      totalDurationMs: sumDuration(nextUpcoming),
      stateVersion: cur.stateVersion + 1,
    };

    const loadedMachine = dispatchMachine(
      { type: 'LOAD_TRACK', track: withId, sessionId },
      {
        connected: true,
        isFavorited: isFav,
        queueLength: nextUpcoming.length,
        streamCodec: withId.source === 'local' ? 'Local PCM' : 'Web Audio',
        streamBitrateKbps: null,
      },
      nextQueue,
      true,
    );
    sendListeningCommit(listeningTracker.startSession(withId, loadedMachine));

    // Silently pre-resolve the next queued track so Next/Skip starts in < 250ms,
    // cancelling any stale in-flight pre-resolve cleanly.
    preResolveNextQueuedTrack(nextUpcoming, cur.loop, withId, nextQueue.previous);

    // Non-blocking audio metadata lookup for LUFS loudness & codec badge
    fetchAndApplyAudioMeta(withId, sessionId, trackKey);

    try {
      const streamUrl = apiClient.getAudioStreamUrl(withId);
      await localAudioEngine.loadAndPlay(streamUrl, {
        trackKey,
        loudnessDb,
        resolveRetryUrl: makeRetryUrlResolver(withId),
      });
      if (sessionId !== localSessionId) return;
      dispatchMachine({ type: 'PLAYING', sessionId }, undefined, undefined, true);
    } catch (err) {
      if (sessionId !== localSessionId) return;
      reportPlaybackError(
        err instanceof Error ? err.message : `Could not play "${withId.title}"`,
        sessionId,
      );
    }
  };

  const advanceLocalQueue = async (expectedSessionId?: number) => {
    const targetSession = expectedSessionId ?? localSessionId;
    if (expectedSessionId !== undefined && expectedSessionId !== localSessionId) {
      return;
    }
    if (advancingSessionId === targetSession) {
      return;
    }
    advancingSessionId = targetSession;
    try {
      const { player, queue } = get();
      const current = queue.current ?? player.currentTrack;

      if (current && player.loop === 'track') {
        await startLocalTrack(current, queue.upcoming, queue.previous);
        return;
      }

      const upcoming = [...queue.upcoming];
      let previous = [...queue.previous];
      if (current) {
        previous = [current, ...previous].slice(0, 50);
      }

      if (upcoming.length === 0 && current && player.loop === 'queue') {
        const loopOrder = [...previous].reverse();
        const first = loopOrder.shift();
        if (first) {
          await startLocalTrack(first, loopOrder, []);
          return;
        }
      }

      const nextTrack = upcoming.shift();
      if (!nextTrack) {
        if (current && player.autoplay) {
          const sessionAtStart = localSessionId;
          const related = await fetchNextAutoplayTrack(current, sessionAtStart);
          if (sessionAtStart !== localSessionId) return;
          if (related) {
            await startLocalTrack(related, [], previous);
            return;
          }
        }

        const endedSid = localSessionId;
        ++localSessionId;
        prebufferedTarget = null;
        pendingAutoplayFetch = null;
        localAudioEngine.stop();
        dispatchMachine(
          { type: 'ENDED', sessionId: endedSid },
          {
            currentTrack: null,
            positionMs: 0,
            durationMs: 0,
            queueLength: 0,
          },
          {
            ...queue,
            current: null,
            upcoming: [],
            previous,
            totalDurationMs: 0,
            stateVersion: queue.stateVersion + 1,
          },
          true,
        );
        return;
      }

      await startLocalTrack(nextTrack, upcoming, previous);
    } finally {
      if (advancingSessionId === targetSession) {
        advancingSessionId = null;
      }
    }
  };

  const handleNeedNextLocalTrack = () => {
    const { player, queue } = get();
    const current = queue.current ?? player.currentTrack;
    let nextCandidate: Track | null = null;
    let mode: 'upcoming' | 'loop-track' | 'loop-queue' | 'autoplay' = 'upcoming';

    if (current && player.loop === 'track') {
      nextCandidate = current;
      mode = 'loop-track';
    } else if (queue.upcoming.length > 0) {
      nextCandidate = queue.upcoming[0];
      mode = 'upcoming';
    } else if (current && player.loop === 'queue') {
      const rebuilt = [current, ...queue.previous].slice(0, 50).reverse();
      nextCandidate = rebuilt[0] ?? null;
      mode = 'loop-queue';
    }

    const schedulePrebuffer = (
      candidate: Track,
      targetMode: 'upcoming' | 'loop-track' | 'loop-queue' | 'autoplay',
    ) => {
      const withId = withQueueItemId(candidate);
      const trackKey = getTrackKey(withId);
      const loudnessDb = getTrackLoudnessDb(withId);
      const streamUrl = apiClient.getAudioStreamUrl(withId);

      prebufferedTarget = { trackKey, track: withId, mode: targetMode };
      localAudioEngine.prebufferNext(trackKey, streamUrl, loudnessDb, makeRetryUrlResolver(withId));

      if (loudnessDb === null) {
        void apiClient
          .getAudioMeta(withId)
          .then((meta) => {
            if (
              prebufferedTarget?.trackKey === trackKey &&
              typeof meta.loudnessDb === 'number' &&
              Number.isFinite(meta.loudnessDb)
            ) {
              localAudioEngine.setStandbyTrackLoudness(meta.loudnessDb, trackKey);
            }
          })
          .catch(() => undefined);
      }
    };

    if (nextCandidate) {
      schedulePrebuffer(nextCandidate, mode);
      return;
    }

    if (current && player.autoplay && player.loop === 'off') {
      const capturedSession = localSessionId;
      void fetchNextAutoplayTrack(current, capturedSession).then((related) => {
        if (!related || capturedSession !== localSessionId) return;
        if (get().queue.upcoming.length > 0) return;
        schedulePrebuffer(related, 'autoplay');
      });
    }
  };

  const handleCrossfadePromoted = (promotedTrackKey: string) => {
    const sessionId = ++localSessionId;
    pendingAutoplayFetch = null;
    resetSpeedFxIfPerTrack();
    const { player, queue } = get();
    const current = queue.current ?? player.currentTrack;
    const target = prebufferedTarget;
    prebufferedTarget = null;

    let promotedTrack: Track | null = null;
    let nextUpcoming = [...queue.upcoming];
    let nextPrevious = [...queue.previous];

    if (target && target.trackKey === promotedTrackKey) {
      if (target.mode === 'loop-track') {
        promotedTrack = withQueueItemId(target.track);
      } else if (target.mode === 'loop-queue') {
        if (current) {
          nextPrevious = [current, ...nextPrevious].slice(0, 50);
        }
        const loopOrder = [...nextPrevious].reverse();
        promotedTrack = loopOrder.shift() ?? withQueueItemId(target.track);
        nextUpcoming = loopOrder;
        nextPrevious = [];
      } else {
        const idx = nextUpcoming.findIndex(
          (t) => getTrackKey(withQueueItemId(t)) === promotedTrackKey,
        );
        if (idx >= 0) {
          const [picked] = nextUpcoming.splice(idx, 1);
          promotedTrack = withQueueItemId(picked);
        } else {
          promotedTrack = withQueueItemId(target.track);
        }
        if (current) {
          nextPrevious = [current, ...nextPrevious].slice(0, 50);
        }
      }
    } else if (nextUpcoming.length > 0) {
      const idx = nextUpcoming.findIndex(
        (t) => getTrackKey(withQueueItemId(t)) === promotedTrackKey,
      );
      const [picked] = nextUpcoming.splice(idx >= 0 ? idx : 0, 1);
      promotedTrack = withQueueItemId(picked);
      if (current) {
        nextPrevious = [current, ...nextPrevious].slice(0, 50);
      }
    }

    if (!promotedTrack) return;

    const trackKey = getTrackKey(promotedTrack);
    const isFav = isTrackFavorited(promotedTrack.identifier, useLibraryStore.getState().favoriteIds);

    const nextQueue: QueueState = {
      current: promotedTrack,
      upcoming: nextUpcoming,
      previous: nextPrevious.slice(0, 50),
      totalDurationMs: sumDuration(nextUpcoming),
      stateVersion: queue.stateVersion + 1,
    };

    const loadedPromoted = dispatchMachine({ type: 'LOAD_TRACK', track: promotedTrack, sessionId });
    sendListeningCommit(listeningTracker.startSession(promotedTrack, loadedPromoted));
    dispatchMachine(
      { type: 'PLAYING', sessionId },
      {
        connected: true,
        isFavorited: isFav,
        queueLength: nextUpcoming.length,
        streamCodec: promotedTrack.source === 'local' ? 'Local PCM' : 'Web Audio',
        streamBitrateKbps: null,
      },
      nextQueue,
      true,
    );

    preResolveNextQueuedTrack(nextUpcoming, player.loop, promotedTrack, nextQueue.previous);

    fetchAndApplyAudioMeta(promotedTrack, sessionId, trackKey);
  };

  // Wire LocalAudioEngine callbacks once
  localAudioEngine.setCallbacks({
    onTimeUpdate: (positionMs, durationMs) => {
      if (pendingSeekLock) {
        const now = Date.now();
        if (now >= pendingSeekLock.expiresAt || Math.abs(positionMs - pendingSeekLock.targetMs) <= 1500) {
          pendingSeekLock = null;
        } else {
          // Ignore trailing pre-seek timeupdate events so the progress bar never snaps backwards
          return;
        }
      }
      const state = get();
      const nextMachine = transitionPlayerMachine(state.machine, {
        type: 'TIME_UPDATE',
        positionMs,
        durationMs,
        sessionId: localSessionId,
      });
      if (nextMachine === state.machine) return;
      const trackHydrated =
        nextMachine.currentTrack !== state.machine.currentTrack && nextMachine.currentTrack !== null;
      const statusChanged = nextMachine.status !== state.machine.status;
      const durChanged = Math.abs(nextMachine.durationMs - state.player.durationMs) >= 500;
      const now = Date.now();
      const shouldCommitStore =
        trackHydrated || statusChanged || durChanged || now - lastZustandPosCommitAt >= 5000;

      if (!shouldCommitStore) {
        // Keep session persistence fed without waking Zustand/React subscribers at 4 Hz
        if (state.bridgeConnected && nextMachine.status === 'playing') {
          sessionPersistence.notifyPeriodic(buildCurrentSessionSnapshot());
        }
        return;
      }

      lastZustandPosCommitAt = now;
      const updated: PlayerState = {
        ...state.player,
        ...(trackHydrated ? { currentTrack: nextMachine.currentTrack } : {}),
        positionMs: nextMachine.positionMs,
        durationMs: nextMachine.durationMs,
        timestamp: now,
      };
      const updatedQueue =
        trackHydrated && state.queue.current && nextMachine.currentTrack
          ? { ...state.queue, current: nextMachine.currentTrack }
          : state.queue;
      set({
        machine: nextMachine,
        player: updated,
        ...(updatedQueue !== state.queue ? { queue: updatedQueue } : {}),
        ...(state.isScrubbing ? {} : { displayPositionMs: nextMachine.positionMs }),
      });
      pushSyncToBridge(updated, state.queue, false);
      if (state.bridgeConnected && nextMachine.status === 'playing') {
        sessionPersistence.notifyPeriodic(buildCurrentSessionSnapshot());
      }
    },
    onBufferingChange: (buffering) => {
      const state = get();
      if (state.machine.isBuffering === buffering) return;
      if (buffering) {
        dispatchMachine({ type: 'BUFFERING_START', sessionId: localSessionId }, undefined, undefined, true);
      } else if (state.machine.status === 'buffering' || state.machine.status === 'loading') {
        dispatchMachine({ type: 'PLAYING', sessionId: localSessionId }, undefined, undefined, true);
      }
    },
    onStateHint: (hint) => {
      const state = get();
      if (hint === 'buffering' && state.machine.status !== 'buffering') {
        dispatchMachine({ type: 'BUFFERING_START', sessionId: localSessionId }, undefined, undefined, true);
      } else if (hint === 'playing' && state.machine.status !== 'playing') {
        dispatchMachine({ type: 'PLAYING', sessionId: localSessionId }, undefined, undefined, true);
      }
    },
    onEnded: () => {
      const currentSession = localSessionId;
      void advanceLocalQueue(currentSession);
    },
    onError: (msg) => {
      reportPlaybackError(msg, localSessionId);
    },
    onNeedNextTrack: () => {
      handleNeedNextLocalTrack();
    },
    onCrossfadePromoted: (trackKey) => {
      handleCrossfadePromoted(trackKey);
    },
    onDiagnosticEvent: (event) => {
      void apiClient.postClientDiagnostic(event);
    },
    onOutputDeviceFallback: (fallbackDeviceId, missingDeviceId) => {
      const conn = useConnectionStore.getState();
      if (conn.preferences.audioOutputDeviceId !== fallbackDeviceId) {
        void conn.updatePreferences({ audioOutputDeviceId: fallbackDeviceId });
      }
      const now = Date.now();
      if (missingDeviceId && now - lastDeviceFallbackToastAt > 2500) {
        lastDeviceFallbackToastAt = now;
        useUiStore
          .getState()
          .pushToast('info', 'Audio output disconnected — switched to System Default');
      }
    },
  });

  const initialMachine = createInitialMachineState();
  const initialPlayer = createInitialPlayer();
  const initialQueue = createEmptyQueueState();

  return {
    bridgeConnected: false,

    machine: initialMachine,
    player: initialPlayer,
    queue: initialQueue,

    eqPresets: FALLBACK_BUILTIN_PRESETS,
    speedFx: { ...DEFAULT_SPEED_FX },

    displayPositionMs: 0,
    isScrubbing: false,
    scrubPositionMs: 0,
    lastSeekAt: 0,

    pastelTheme: DEFAULT_PASTEL_THEME,
    pastelArtworkKey: '__default__',

    lyrics: null,
    lyricsLoading: false,
    lyricsTrackKey: null,

    setAutoplay: (enabled) => {
      const lp = get().player;
      if (lp.autoplay === enabled) return;
      commitState({ ...lp, autoplay: enabled }, undefined, true);
    },

    hydrateSpeedFx: (prefs) => {
      const normalized: SpeedFxPrefs = {
        speed: clampSpeed(prefs.speed),
        pitchSemitones: clampPitchSemitones(prefs.pitchSemitones),
        linkSpeedToPitch: Boolean(prefs.linkSpeedToPitch),
        keepAcrossTracks: Boolean(prefs.keepAcrossTracks),
        reverbEnabled: Boolean(prefs.reverbEnabled),
      };
      set({ speedFx: normalized });
      localAudioEngine.setSpeedFx(normalized);
    },

    setSpeedFx: async (patch) => {
      const prev = get().speedFx;
      const next: SpeedFxPrefs = {
        speed: patch.speed !== undefined ? clampSpeed(patch.speed) : prev.speed,
        pitchSemitones:
          patch.pitchSemitones !== undefined
            ? clampPitchSemitones(patch.pitchSemitones)
            : prev.pitchSemitones,
        linkSpeedToPitch:
          patch.linkSpeedToPitch !== undefined ? patch.linkSpeedToPitch : prev.linkSpeedToPitch,
        keepAcrossTracks:
          patch.keepAcrossTracks !== undefined ? patch.keepAcrossTracks : prev.keepAcrossTracks,
        reverbEnabled:
          patch.reverbEnabled !== undefined ? patch.reverbEnabled : prev.reverbEnabled,
      };

      set({ speedFx: next });
      localAudioEngine.setSpeedFx(next);

      void window.reZero?.preferences?.set({ speedFx: next }).catch(() => undefined);
      if (get().bridgeConnected) {
        sessionPersistence.notifyDiscrete(buildCurrentSessionSnapshot());
      }
    },

    resetSpeedFx: async () => {
      await get().setSpeedFx({
        speed: 1.0,
        pitchSemitones: 0,
        reverbEnabled: false,
      });
    },

    syncBackendFilters: (filters) => {
      const lp = get().player;
      localAudioEngine.setEqBands(filters.eqBands);
      localAudioEngine.setFilterPresets(filters.activePresets);
      commitState({ ...lp, filters });
    },

    handleRemoteCommand: async (cmd) => {
      switch (cmd.action) {
        case 'toggle':
          await get().togglePlayback();
          break;
        case 'stop':
          await get().stopPlayback();
          break;
        case 'skip':
          await get().skipTrack();
          break;
        case 'previous':
          await get().previousTrack();
          break;
        case 'seek':
          if (typeof cmd.positionMs === 'number') await get().seekTo(cmd.positionMs);
          break;
        case 'volume':
          if (typeof cmd.volume === 'number') await get().setVolume(cmd.volume);
          break;
        case 'loop':
          await get().cycleLoop();
          break;
        case 'shuffle':
          await get().shuffleQueue();
          break;
        case 'play':
          if (cmd.tracks && cmd.tracks.length > 0) {
            await get().playTracks(cmd.tracks, cmd.mode ?? 'now');
          } else if (cmd.track) {
            await get().playTrack(cmd.track, cmd.mode ?? 'now');
          }
          break;
      }
    },

    restoreSavedSession: async () => {
      if (sessionRestoredOnce) return;
      sessionRestoredOnce = true;
      // Do not overwrite if user already started playing a track before connect finished
      if (get().player.currentTrack) return;

      try {
        const saved = await apiClient.getPlaybackSession();
        if (!saved || !saved.currentTrack) return;
        if (get().player.currentTrack) return;

        const sessionId = ++localSessionId;
        pendingSeekLock = null;
        const track = withQueueItemId(saved.currentTrack);
        const upcoming = saved.upcoming.map(withQueueItemId);
        const previous = saved.previous.map(withQueueItemId);
        const trackKey = getTrackKey(track);
        const loudnessDb = getTrackLoudnessDb(track);
        const isFav = isTrackFavorited(track.identifier, useLibraryStore.getState().favoriteIds);

        // Restore audio DSP settings before loading track
        localAudioEngine.setVolume(saved.volume, true);
        localAudioEngine.setEqBands(saved.eqBands);
        localAudioEngine.setFilterPresets(saved.activeFilters);
        get().hydrateSpeedFx(saved.speedFx);

        const nextQueue: QueueState = {
          current: track,
          upcoming,
          previous: previous.slice(0, 50),
          totalDurationMs: sumDuration(upcoming),
          stateVersion: get().queue.stateVersion + 1,
        };

        const restoredMachine = dispatchMachine(
          { type: 'LOAD_PAUSED_AT', track, positionMs: saved.positionMs, sessionId },
          {
            connected: true,
            volume: saved.volume,
            loop: saved.loop,
            autoplay: saved.autoplay,
            isFavorited: isFav,
            queueLength: upcoming.length,
            filters: {
              eqPreset: saved.eqPreset,
              eqBands: saved.eqBands,
              activePresets: saved.activeFilters,
            },
            streamCodec: track.source === 'local' ? 'Local PCM' : 'Web Audio',
            streamBitrateKbps: null,
          },
          nextQueue,
          true,
        );
        listeningTracker.startSession(track, restoredMachine);
        sessionPersistence.markRestored(saved);

        const streamUrl = apiClient.getAudioStreamUrl(track);
        await localAudioEngine.loadPausedAt(streamUrl, saved.positionMs, {
          trackKey,
          loudnessDb,
          resolveRetryUrl: makeRetryUrlResolver(track),
        });
        preResolveNextQueuedTrack(upcoming, saved.loop, track, nextQueue.previous);
      } catch {
        // Non-fatal if session endpoint unavailable
      }
    },

    flushOnClose: () => {
      cancelPendingQueuePreResolve();
      sendListeningCommit(listeningTracker.flush(true), true);
      if (get().bridgeConnected) {
        sessionPersistence.flushOnClose(buildCurrentSessionSnapshot());
      }
    },

    prepareForProfileSwitch: async (options = {}) => {
      // 1. Cancel any pending queue pre-resolves or autoplay fetches for the outgoing profile
      cancelPendingQueuePreResolve();
      pendingAutoplayFetch = null;
      prebufferedTarget = null;
      pendingSeekLock = null;

      // 2. Flush outgoing profile's exact listened time & session snapshot BEFORE swapping active profile
      if (!options.skipPersist && get().bridgeConnected) {
        const listeningCommit = listeningTracker.flush(true);
        const snapshot = buildCurrentSessionSnapshot();
        await Promise.allSettled([
          listeningCommit
            ? apiClient.commitListeningSession(listeningCommit)
            : Promise.resolve(),
          apiClient.savePlaybackSession(snapshot),
        ]);
      } else {
        listeningTracker.flush(true);
      }

      // 3. Stop audio engine cleanly, reset state machine to idle (clears Windows SMTC),
      //    and allow restoreSavedSession() to hydrate the incoming profile paused at its timestamp.
      localSessionId += 1;
      advancingSessionId = null;
      localAudioEngine.stop();
      sessionRestoredOnce = false;
      const nextMachine = transitionPlayerMachine(get().machine, { type: 'STOP' });
      const idlePlayer: PlayerState = {
        ...createInitialPlayer(),
        connected: get().bridgeConnected,
        volume: get().player.volume,
        stateVersion: get().player.stateVersion + 1,
        timestamp: Date.now(),
      };
      const emptyQueue: QueueState = {
        current: null,
        upcoming: [],
        previous: [],
        totalDurationMs: 0,
        stateVersion: get().queue.stateVersion + 1,
      };
      set({
        machine: nextMachine,
        player: idlePlayer,
        queue: emptyQueue,
        displayPositionMs: 0,
        isScrubbing: false,
        scrubPositionMs: 0,
        lyrics: null,
        lyricsLoading: false,
        lyricsTrackKey: null,
      });
      get().syncTray();
    },

    setBridgeConnected: (connected) => {
      set({ bridgeConnected: connected });
      get().syncTray();
    },

    reconcileFromNativeEngine: (player, queue) => {
      const cur = get();
      const sid = ++localSessionId;
      advancingSessionId = null;
      let nextMachine = cur.machine;
      if (!player.currentTrack || player.status === 'idle') {
        nextMachine = transitionPlayerMachine(nextMachine, { type: 'STOP' });
      } else {
        nextMachine = transitionPlayerMachine(nextMachine, {
          type: 'LOAD_TRACK',
          track: player.currentTrack,
          sessionId: sid,
        });
        if (player.status === 'paused' || player.paused) {
          nextMachine = transitionPlayerMachine(nextMachine, {
            type: 'PAUSE',
            sessionId: sid,
          });
        } else if (player.status === 'playing' || player.playing) {
          nextMachine = transitionPlayerMachine(nextMachine, {
            type: 'PLAYING',
            sessionId: sid,
          });
        }
        nextMachine = transitionPlayerMachine(nextMachine, {
          type: 'TIME_UPDATE',
          positionMs: player.positionMs ?? 0,
          durationMs: player.durationMs ?? player.currentTrack.durationMs ?? 0,
          sessionId: sid,
        });
      }
      set({
        machine: nextMachine,
        player: {
          ...cur.player,
          ...player,
          filters: player.filters ?? cur.player.filters,
        },
        queue: {
          ...cur.queue,
          ...queue,
        },
        displayPositionMs: player.positionMs ?? cur.displayPositionMs,
      });
      refreshPastelForTrack(player.currentTrack);
      get().syncTray();
    },

    prefetchTrack: (track) => {
      if (!track || track.source === 'local' || track.localPath) return;
      const key = track.uri || track.identifier;
      if (!key) return;
      const now = Date.now();
      const prev = recentlyPrefetchedIds.get(key);
      if (prev && now - prev < 15 * 60 * 1000) return;
      if (recentlyPrefetchedIds.size > 150) {
        recentlyPrefetchedIds.clear();
      }
      recentlyPrefetchedIds.set(key, now);
      void apiClient.prefetchAudioStreams([track]).catch(() => undefined);
    },

    syncTray: () => {
      const { player, bridgeConnected } = get();
      const isMini = useUiStore.getState().isMiniMode;
      const reZeroAny = window.reZero as unknown as {
        updateTrayState?: (payload: {
          connected: boolean;
          trackTitle?: string | null;
          playing?: boolean;
          isMini?: boolean;
        }) => void;
      };
      const cleanTrack = player.currentTrack
        ? `${sanitizeTrackTitle(player.currentTrack.title, player.currentTrack.author)} — ${sanitizeArtistName(player.currentTrack.author)}`
        : null;
      reZeroAny?.updateTrayState?.({
        connected: bridgeConnected,
        trackTitle: cleanTrack,
        playing: player.playing && !player.paused,
        isMini,
      });
    },

    tickPosition: () => {
      // Local audio engine drives position directly via onTimeUpdate
    },

    syncPositionNow: () => {
      if (pendingPastelTrack !== undefined) {
        const deferred = pendingPastelTrack;
        pendingPastelTrack = undefined;
        refreshPastelForTrack(deferred);
      }
      const { isScrubbing, player } = get();
      if (isScrubbing) return;
      const pos = localAudioEngine.getPositionMs();
      const dur = localAudioEngine.getDurationMs() || player.durationMs;
      const updated: PlayerState = {
        ...player,
        positionMs: pos,
        durationMs: dur,
        timestamp: Date.now(),
      };
      set({
        player: updated,
        displayPositionMs: pos,
      });
    },

    setScrubbing: (active, positionMs) => {
      if (active) {
        const pos = positionMs ?? get().displayPositionMs;
        set({ isScrubbing: true, scrubPositionMs: pos, displayPositionMs: pos });
      } else {
        set({ isScrubbing: false });
      }
    },

    fetchEqPresets: async () => {
      try {
        const res = await apiClient.getEqPresets();
        if (res.presets.length > 0) {
          set({ eqPresets: res.presets });
        }
      } catch {
        // Retain fallback built-ins
      }
    },

    fetchLyricsForCurrent: async (force = false) => {
      const track = get().player.currentTrack;
      if (!track) {
        set({ lyrics: null, lyricsLoading: false, lyricsTrackKey: null });
        return;
      }
      const key = `${track.identifier}:${track.title}:${track.author}`;
      if (!force && get().lyricsTrackKey === key && (get().lyrics !== null || get().lyricsLoading)) {
        return;
      }

      lyricsAbortController?.abort();
      lyricsAbortController = new AbortController();
      set({ lyricsLoading: true, lyricsTrackKey: key });

      try {
        const res = await apiClient.getLyrics(
          {
            title: track.title,
            artist: track.author,
            durationMs: track.durationMs > 0 ? track.durationMs : undefined,
          },
          lyricsAbortController.signal,
        );
        if (get().lyricsTrackKey === key) {
          set({ lyrics: res, lyricsLoading: false });
        }
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') return;
        if (get().lyricsTrackKey === key) {
          set({ lyrics: null, lyricsLoading: false });
        }
      }
    },

    playPlayback: async () => {
      const { machine, player } = get();
      if (!player.currentTrack) return;
      if (machine.status === 'playing' && player.playing && !player.paused) return;
      dispatchMachine({ type: 'RESUME', sessionId: localSessionId }, undefined, undefined, true);
      try {
        await localAudioEngine.resume();
      } catch {
        dispatchMachine({ type: 'PAUSE', sessionId: localSessionId }, undefined, undefined, true);
      }
    },

    pausePlayback: async () => {
      const { machine, player } = get();
      if (!player.currentTrack) return;
      if (machine.status === 'paused' || (!player.playing && player.paused)) return;
      localAudioEngine.pause();
      dispatchMachine({ type: 'PAUSE', sessionId: localSessionId }, undefined, undefined, true);
    },

    togglePlayback: async () => {
      const { machine, player } = get();
      if (!player.currentTrack) return;
      if (machine.status === 'paused' || machine.status === 'error' || !player.playing) {
        await get().playPlayback();
      } else {
        await get().pausePlayback();
      }
    },

    stopPlayback: async () => {
      ++localSessionId;
      advancingSessionId = null;
      pendingSeekLock = null;
      prebufferedTarget = null;
      cancelPendingQueuePreResolve();
      localAudioEngine.stop();
      dispatchMachine(
        { type: 'STOP' },
        { queueLength: 0 },
        {
          ...get().queue,
          current: null,
          upcoming: [],
          totalDurationMs: 0,
        },
        true,
      );
    },

    skipTrack: async (count) => {
      const skipCount = Math.max(1, count ?? 1);
      if (skipCount > 1) {
        const { queue } = get();
        const trimmed = queue.upcoming.slice(skipCount - 1);
        set({ queue: { ...queue, upcoming: trimmed } });
      }
      await advanceLocalQueue();
    },

    previousTrack: async () => {
      const { player, queue } = get();
      if (player.positionMs > 4000 && player.currentTrack) {
        localAudioEngine.seek(0);
        commitState({ ...player, positionMs: 0, timestamp: Date.now() }, undefined, true);
        return;
      }
      const prevList = [...queue.previous];
      const prevTrack = prevList.shift();
      if (!prevTrack) {
        localAudioEngine.seek(0);
        return;
      }
      const nextUpcoming = queue.current ? [queue.current, ...queue.upcoming] : [...queue.upcoming];
      await startLocalTrack(prevTrack, nextUpcoming, prevList);
    },

    seekTo: async (positionMs) => {
      const clamped = Math.max(0, Math.round(positionMs));
      const now = Date.now();
      pendingSeekLock = { targetMs: clamped, expiresAt: now + 450 };
      lastZustandPosCommitAt = now;
      listeningTracker.onSeek();
      localAudioEngine.seek(clamped);
      set({
        isScrubbing: false,
        displayPositionMs: clamped,
        scrubPositionMs: clamped,
        lastSeekAt: now,
      });
      dispatchMachine(
        { type: 'SEEK', positionMs: clamped, sessionId: localSessionId },
        undefined,
        undefined,
        true,
      );
    },

    setVolume: async (volume) => {
      const clamped = Math.max(0, Math.min(150, Math.round(volume)));
      localAudioEngine.setVolume(clamped, false);
      commitState({ ...get().player, volume: clamped });
    },

    cycleLoop: async () => {
      const { player, queue } = get();
      const current = player.loop;
      const nextMode: LoopMode =
        current === 'off' ? 'queue' : current === 'queue' ? 'track' : 'off';
      commitState({ ...player, loop: nextMode }, undefined, true);
      preResolveNextQueuedTrack(queue.upcoming, nextMode, queue.current ?? player.currentTrack, queue.previous);
    },

    shuffleQueue: async () => {
      const { player, queue } = get();
      const copy = [...queue.upcoming];
      for (let i = copy.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [copy[i], copy[j]] = [copy[j], copy[i]];
      }
      commitState(player, { ...queue, upcoming: copy }, true);
      preResolveNextQueuedTrack(copy, player.loop, queue.current ?? player.currentTrack, queue.previous);
      useUiStore.getState().pushToast('info', 'Queue shuffled');
    },

    toggleAutoplay: async () => {
      const enabled = !get().player.autoplay;
      void window.reZero?.preferences?.set({ autoplayEnabled: enabled }).catch(() => undefined);
      commitState({ ...get().player, autoplay: enabled }, undefined, true);
      useUiStore.getState().pushToast('info', enabled ? 'Autoplay enabled' : 'Autoplay disabled');
    },

    applyEq: async ({ preset, bands }) => {
      let resolvedBands = bands;
      let resolvedPreset = preset ?? 'custom';
      if (preset && !bands) {
        const found = get().eqPresets.find((p) => p.name.toLowerCase() === preset.toLowerCase());
        resolvedBands = found ? found.bands : createFlatEqBands();
        resolvedPreset = found ? found.name : preset;
      }
      const finalBands = resolvedBands ?? createFlatEqBands();
      localAudioEngine.setEqBands(finalBands);
      const lp = get().player;
      commitState(
        {
          ...lp,
          filters: { ...lp.filters, eqPreset: resolvedPreset, eqBands: finalBands },
        },
        undefined,
        true,
      );
      if (get().bridgeConnected) {
        void apiClient.setEq({ preset: resolvedPreset, bands: finalBands }).catch(() => undefined);
      }
    },

    saveEqPreset: async (name, bands) => {
      try {
        const created = await apiClient.createEqPreset({ name: name.trim(), bands });
        await get().fetchEqPresets();
        useUiStore.getState().pushToast('success', `Saved EQ preset "${created.name}"`);
        return true;
      } catch (err) {
        useUiStore
          .getState()
          .pushToast('error', err instanceof Error ? err.message : 'Could not save EQ preset');
        return false;
      }
    },

    deleteEqPreset: async (name) => {
      try {
        await apiClient.deleteEqPreset(name);
        await get().fetchEqPresets();
        useUiStore.getState().pushToast('info', `Deleted EQ preset "${name}"`);
        return true;
      } catch (err) {
        useUiStore
          .getState()
          .pushToast('error', err instanceof Error ? err.message : 'Could not delete EQ preset');
        return false;
      }
    },

    toggleFilter: async (preset) => {
      const activePresets = get().player.filters.activePresets;
      const enabled = preset === 'reset' ? false : !activePresets.includes(preset);
      const nextActive: AudioFilterPreset[] =
        preset === 'reset'
          ? []
          : enabled
            ? [...activePresets, preset]
            : activePresets.filter((p) => p !== preset);

      localAudioEngine.setFilterPresets(nextActive);
      const lp = get().player;
      commitState(
        {
          ...lp,
          filters: { ...lp.filters, activePresets: nextActive },
        },
        undefined,
        true,
      );
      if (get().bridgeConnected) {
        void apiClient.setFilter({ preset, enabled }).catch(() => undefined);
      }
    },

    playQuery: async (query, source, mode = 'now') => {
      try {
        const res = await apiClient.search(query, source, 10);
        if (res.tracks.length === 0) {
          useUiStore.getState().pushToast('warning', `No tracks found for "${query}"`);
          return false;
        }
        if (res.loadType === 'playlist' && res.tracks.length > 1) {
          return get().playTracks(res.tracks, mode);
        }
        return get().playTrack(res.tracks[0], mode);
      } catch (err) {
        useUiStore
          .getState()
          .pushToast('error', err instanceof Error ? err.message : 'Could not search track');
        return false;
      }
    },

    playTrack: async (track, mode = 'now') => {
      const clean = toCleanTrack(track);
      const withId = withQueueItemId({ ...clean, queueItemId: makeLocalQueueId() });
      const { queue, player } = get();
      const activeCurrent = queue.current ?? player.currentTrack;
      const cleanTitle = sanitizeTrackTitle(clean.title, clean.author);

      if (mode === 'now' || !activeCurrent) {
        const prev = activeCurrent ? [activeCurrent, ...queue.previous] : queue.previous;
        await startLocalTrack(withId, queue.upcoming, prev);
        if (mode === 'next') {
          useUiStore.getState().pushToast('info', `Playing next: "${cleanTitle}"`);
        } else if (mode === 'end') {
          useUiStore.getState().pushToast('info', `Added to queue: "${cleanTitle}"`);
        }
      } else if (mode === 'next') {
        const upcoming = [withId, ...queue.upcoming];
        commitState(
          { ...player, queueLength: upcoming.length, stateVersion: player.stateVersion + 1 },
          {
            ...queue,
            current: activeCurrent,
            upcoming,
            totalDurationMs: sumDuration(upcoming),
            stateVersion: queue.stateVersion + 1,
          },
          true,
        );
        // Re-align standby prebuffer if the active track was near crossfade handoff
        if (prebufferedTarget && player.loop !== 'track') {
          handleNeedNextLocalTrack();
        }
        preResolveNextQueuedTrack(upcoming, player.loop, activeCurrent, queue.previous);
        useUiStore.getState().pushToast('info', `Playing next: "${cleanTitle}"`);
      } else {
        const wasEmpty = queue.upcoming.length === 0;
        const upcoming = [...queue.upcoming, withId];
        commitState(
          { ...player, queueLength: upcoming.length, stateVersion: player.stateVersion + 1 },
          {
            ...queue,
            current: activeCurrent,
            upcoming,
            totalDurationMs: sumDuration(upcoming),
            stateVersion: queue.stateVersion + 1,
          },
          true,
        );
        // If queue was empty and an autoplay track was already prebuffered, point standby to the newly queued track
        if (wasEmpty && prebufferedTarget && player.loop !== 'track') {
          handleNeedNextLocalTrack();
        }
        preResolveNextQueuedTrack(upcoming, player.loop, activeCurrent, queue.previous);
        useUiStore.getState().pushToast('info', `Added to queue: "${cleanTitle}"`);
      }
      return true;
    },

    playTracks: async (tracks, mode = 'now') => {
      if (tracks.length === 0) return false;
      const items = tracks.map((t) =>
        withQueueItemId({ ...toCleanTrack(t), queueItemId: makeLocalQueueId() }),
      );
      const { queue, player } = get();
      const activeCurrent = queue.current ?? player.currentTrack;
      if (mode === 'now' || !activeCurrent) {
        const [first, ...rest] = items;
        const prev = activeCurrent ? [activeCurrent, ...queue.previous] : queue.previous;
        await startLocalTrack(first, [...rest, ...queue.upcoming], prev);
      } else if (mode === 'next') {
        const upcoming = [...items, ...queue.upcoming];
        commitState(
          { ...player, queueLength: upcoming.length, stateVersion: player.stateVersion + 1 },
          {
            ...queue,
            current: activeCurrent,
            upcoming,
            totalDurationMs: sumDuration(upcoming),
            stateVersion: queue.stateVersion + 1,
          },
          true,
        );
        if (prebufferedTarget && player.loop !== 'track') {
          handleNeedNextLocalTrack();
        }
        preResolveNextQueuedTrack(upcoming, player.loop, activeCurrent, queue.previous);
      } else {
        const wasEmpty = queue.upcoming.length === 0;
        const upcoming = [...queue.upcoming, ...items];
        commitState(
          { ...player, queueLength: upcoming.length, stateVersion: player.stateVersion + 1 },
          {
            ...queue,
            current: activeCurrent,
            upcoming,
            totalDurationMs: sumDuration(upcoming),
            stateVersion: queue.stateVersion + 1,
          },
          true,
        );
        if (wasEmpty && prebufferedTarget && player.loop !== 'track') {
          handleNeedNextLocalTrack();
        }
        preResolveNextQueuedTrack(upcoming, player.loop, activeCurrent, queue.previous);
      }
      useUiStore
        .getState()
        .pushToast('success', `Queued ${items.length} ${items.length === 1 ? 'track' : 'tracks'}`);
      return true;
    },

    playPlaylist: async (playlistId, options = {}) => {
      try {
        const playlist = await apiClient.getPlaylist(playlistId);
        let tracks: Track[] = playlist.tracks.map(toCleanTrack);
        if (options.shuffle) {
          for (let i = tracks.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1));
            [tracks[i], tracks[j]] = [tracks[j], tracks[i]];
          }
        }
        if (tracks.length === 0) return false;
        if (options.mode === 'append') {
          return get().playTracks(tracks, 'end');
        }
        const [first, ...rest] = tracks.map((t) =>
          withQueueItemId({ ...t, queueItemId: makeLocalQueueId() }),
        );
        await startLocalTrack(first, rest, get().queue.previous);
        return true;
      } catch (err) {
        useUiStore
          .getState()
          .pushToast('error', err instanceof Error ? err.message : 'Could not play playlist');
        return false;
      }
    },

    playDailyMix: async () => {
      const mix = useLibraryStore.getState().discovery?.dailyMix;
      if (!mix || mix.tracks.length === 0) {
        useUiStore
          .getState()
          .pushToast('warning', 'Daily Mix is empty — listen to a few tracks first');
        return false;
      }
      const [first, ...rest] = mix.tracks.map((t) =>
        withQueueItemId({ ...t, queueItemId: makeLocalQueueId() }),
      );
      await startLocalTrack(first, rest, get().queue.previous);
      useUiStore.getState().pushToast('success', `Playing Daily Mix (${mix.tracks.length} tracks)`);
      return true;
    },

    jumpToQueueItem: async (queueItemId) => {
      const { queue } = get();
      const idx = queue.upcoming.findIndex((t) => t.queueItemId === queueItemId);
      if (idx === -1) return;
      const target = queue.upcoming[idx];
      const skipped = queue.upcoming.slice(0, idx);
      const remaining = queue.upcoming.slice(idx + 1);
      const prev = [
        ...skipped.reverse(),
        ...(queue.current ? [queue.current] : []),
        ...queue.previous,
      ];
      await startLocalTrack(target, remaining, prev);
    },

    moveQueueItem: async (fromIndex, toIndex) => {
      if (fromIndex === toIndex) return;
      const { player, queue } = get();
      const copy = [...queue.upcoming];
      const [moved] = copy.splice(fromIndex, 1);
      if (moved) {
        copy.splice(toIndex, 0, moved);
        commitState(player, { ...queue, upcoming: copy }, true);
        preResolveNextQueuedTrack(copy, player.loop, queue.current ?? player.currentTrack, queue.previous);
      }
    },

    removeQueueItem: async (queueItemId) => {
      const { player, queue } = get();
      const upcoming = queue.upcoming.filter((t) => t.queueItemId !== queueItemId);
      commitState(
        { ...player, queueLength: upcoming.length },
        { ...queue, upcoming, totalDurationMs: sumDuration(upcoming) },
        true,
      );
      preResolveNextQueuedTrack(upcoming, player.loop, queue.current ?? player.currentTrack, queue.previous);
    },

    clearQueue: async () => {
      const { player, queue } = get();
      commitState(
        { ...player, queueLength: 0 },
        { ...queue, upcoming: [], totalDurationMs: 0 },
        true,
      );
      preResolveNextQueuedTrack([], player.loop, queue.current ?? player.currentTrack, queue.previous);
      useUiStore.getState().pushToast('info', 'Upcoming queue cleared');
    },
  };
});
