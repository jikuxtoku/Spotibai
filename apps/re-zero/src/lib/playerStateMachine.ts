import type { PlaybackStatus, Track } from '@kaijin-re-zero/shared';

export interface PlayerMachineState {
  status: PlaybackStatus;
  sessionId: number;
  currentTrack: Track | null;
  positionMs: number;
  durationMs: number;
  errorMessage: string | null;
  isBuffering: boolean;
}

export type PlayerMachineEvent =
  | { type: 'LOAD_TRACK'; track: Track; sessionId: number }
  | { type: 'LOAD_PAUSED_AT'; track: Track; positionMs: number; sessionId: number }
  | { type: 'BUFFERING_START'; sessionId: number }
  | { type: 'PLAYING'; sessionId: number }
  | { type: 'PAUSE'; sessionId?: number }
  | { type: 'RESUME'; sessionId?: number }
  | { type: 'SEEK'; positionMs: number; sessionId?: number }
  | { type: 'TIME_UPDATE'; positionMs: number; durationMs?: number; sessionId: number }
  | { type: 'ENDED'; sessionId: number }
  | { type: 'ERROR'; sessionId: number; message: string }
  | { type: 'STOP' };

export function createInitialMachineState(): PlayerMachineState {
  return {
    status: 'idle',
    sessionId: 0,
    currentTrack: null,
    positionMs: 0,
    durationMs: 0,
    errorMessage: null,
    isBuffering: false,
  };
}

function clampPosition(positionMs: number, durationMs: number): number {
  const safePos = Number.isFinite(positionMs) ? Math.max(0, Math.round(positionMs)) : 0;
  if (durationMs > 0 && Number.isFinite(durationMs)) {
    return Math.min(safePos, Math.round(durationMs));
  }
  return safePos;
}

/**
 * Single source of truth for playback lifecycle:
 * idle -> loading -> buffering -> playing <-> paused -> ended / error
 *
 * All async engine events carry a monotonic `sessionId`; stale events from
 * superseded tracks or decks are discarded without mutating state.
 */
export function transitionPlayerMachine(
  state: PlayerMachineState,
  event: PlayerMachineEvent,
): PlayerMachineState {
  switch (event.type) {
    case 'LOAD_TRACK': {
      const durationMs =
        Number.isFinite(event.track.durationMs) && event.track.durationMs > 0
          ? Math.round(event.track.durationMs)
          : 0;
      return {
        status: 'loading',
        sessionId: event.sessionId,
        currentTrack: event.track,
        positionMs: 0,
        durationMs,
        errorMessage: null,
        isBuffering: true,
      };
    }

    case 'LOAD_PAUSED_AT': {
      const durationMs =
        Number.isFinite(event.track.durationMs) && event.track.durationMs > 0
          ? Math.round(event.track.durationMs)
          : 0;
      return {
        status: 'paused',
        sessionId: event.sessionId,
        currentTrack: event.track,
        positionMs: clampPosition(event.positionMs, durationMs),
        durationMs,
        errorMessage: null,
        isBuffering: false,
      };
    }

    case 'BUFFERING_START': {
      if (event.sessionId !== state.sessionId) return state;
      if (
        state.status !== 'loading' &&
        state.status !== 'playing' &&
        state.status !== 'buffering'
      ) {
        return state;
      }
      return {
        ...state,
        status: 'buffering',
        isBuffering: true,
      };
    }

    case 'PLAYING': {
      if (event.sessionId !== state.sessionId) return state;
      if (!state.currentTrack) return state;
      return {
        ...state,
        status: 'playing',
        isBuffering: false,
        errorMessage: null,
      };
    }

    case 'PAUSE': {
      if (event.sessionId !== undefined && event.sessionId !== state.sessionId) return state;
      if (
        state.status !== 'playing' &&
        state.status !== 'buffering' &&
        state.status !== 'loading'
      ) {
        return state;
      }
      return {
        ...state,
        status: 'paused',
        isBuffering: false,
      };
    }

    case 'RESUME': {
      if (event.sessionId !== undefined && event.sessionId !== state.sessionId) return state;
      if (state.status !== 'paused' || !state.currentTrack) return state;
      return {
        ...state,
        status: 'playing',
        isBuffering: false,
        errorMessage: null,
      };
    }

    case 'SEEK': {
      if (event.sessionId !== undefined && event.sessionId !== state.sessionId) return state;
      return {
        ...state,
        positionMs: clampPosition(event.positionMs, state.durationMs),
      };
    }

    case 'TIME_UPDATE': {
      if (event.sessionId !== state.sessionId) return state;
      const nextDuration =
        typeof event.durationMs === 'number' && Number.isFinite(event.durationMs) && event.durationMs > 0
          ? Math.round(event.durationMs)
          : state.durationMs;
      // If `<audio>` discovers a real finite duration > 0, clear any stale false `isStream`/`LIVE` flag
      const hydratedTrack =
        state.currentTrack &&
        nextDuration > 0 &&
        (state.currentTrack.isStream || !state.currentTrack.isSeekable || state.currentTrack.durationMs <= 0)
          ? {
              ...state.currentTrack,
              durationMs: nextDuration,
              isStream: false,
              isSeekable: true,
            }
          : state.currentTrack;
      return {
        ...state,
        currentTrack: hydratedTrack,
        durationMs: nextDuration,
        positionMs: clampPosition(event.positionMs, nextDuration),
      };
    }

    case 'ENDED': {
      if (event.sessionId !== state.sessionId) return state;
      return {
        ...state,
        status: 'ended',
        isBuffering: false,
      };
    }

    case 'ERROR': {
      if (event.sessionId !== state.sessionId) return state;
      return {
        ...state,
        status: 'error',
        isBuffering: false,
        errorMessage: event.message,
      };
    }

    case 'STOP': {
      return {
        status: 'idle',
        sessionId: state.sessionId,
        currentTrack: null,
        positionMs: 0,
        durationMs: 0,
        errorMessage: null,
        isBuffering: false,
      };
    }
  }
}

/**
 * Returns true strictly when audio is actively playing to the user's speakers.
 * Excludes idle, loading, buffering, paused, ended, and error states so
 * listening-time tracking never counts stalled or paused intervals.
 */
export function shouldAccumulateListeningTime(state: PlayerMachineState): boolean {
  return state.status === 'playing' && !state.isBuffering && state.currentTrack !== null;
}

export function deriveLegacyPlaybackFlags(state: PlayerMachineState): {
  status: PlaybackStatus;
  playing: boolean;
  paused: boolean;
  buffering: boolean;
  errorMessage: string | null;
} {
  return {
    status: state.status,
    playing:
      state.status === 'playing' ||
      state.status === 'buffering' ||
      state.status === 'loading' ||
      state.status === 'paused',
    paused: state.status === 'paused' || state.status === 'error',
    buffering: state.isBuffering,
    errorMessage: state.errorMessage,
  };
}
