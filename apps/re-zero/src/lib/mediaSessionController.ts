import { invoke } from '@tauri-apps/api/core';
import {
  sanitizeArtistName,
  sanitizeTrackTitle,
  type PlaybackStatus,
} from '@kaijin-re-zero/shared';
import { isTauriRuntime } from './tauriBridge';

export const MEDIA_SESSION_ACTIONS = [
  'play',
  'pause',
  'previoustrack',
  'nexttrack',
  'seekto',
  'stop',
] as const;

export type SupportedMediaSessionAction = (typeof MEDIA_SESSION_ACTIONS)[number];

export const MEDIA_SESSION_ARTWORK_SIZES = ['96x96', '256x256', '512x512'] as const;

export const DEFAULT_MEDIA_SESSION_ALBUM = 'Spotibai';

export interface MediaSessionTrackInput {
  title: string;
  author: string;
  album?: string | null;
  artworkUrl?: string | null;
  isStream?: boolean;
  durationMs?: number;
}

export interface MediaSessionArtworkEntry {
  src: string;
  sizes: string;
  type?: string;
}

export interface MediaSessionMetadataPayload {
  title: string;
  artist: string;
  album: string;
  artwork: MediaSessionArtworkEntry[];
}

export interface MediaSessionPositionPayload {
  duration: number;
  playbackRate: number;
  position: number;
}

export interface PositionStateInput {
  durationMs: number;
  positionMs: number;
  playbackRate?: number;
  isStream?: boolean;
}

export interface MediaSessionSyncState {
  track: MediaSessionTrackInput | null;
  status: PlaybackStatus;
  positionMs: number;
  durationMs: number;
  playbackRate?: number;
  /** Optional pre-resolved artwork URL (for example with local bridge base URL and auth token). */
  artworkUrl?: string | null;
}

export interface MediaSessionActionHandlers {
  play?: () => void | Promise<void>;
  pause?: () => void | Promise<void>;
  previoustrack?: () => void | Promise<void>;
  nexttrack?: () => void | Promise<void>;
  seekto?: (positionMs: number, details: MediaSessionActionDetails) => void | Promise<void>;
  stop?: () => void | Promise<void>;
}

/**
 * Minimal adapter matching browser `navigator.mediaSession` so Windows SMTC
 * integration stays decoupled and 100% unit-testable in Node.
 */
export interface MediaSessionAdapter {
  metadata: MediaMetadata | null;
  playbackState: MediaSessionPlaybackState;
  setActionHandler(
    action: SupportedMediaSessionAction,
    handler: MediaSessionActionHandler | null,
  ): void;
  setPositionState?(state?: MediaPositionState): void;
}

export interface MediaSessionControllerOptions {
  adapter?: MediaSessionAdapter | null;
  handlers: MediaSessionActionHandlers;
  defaultAlbum?: string;
  metadataFactory?: (payload: MediaSessionMetadataPayload) => MediaMetadata;
}

function normalizeArtworkUrl(raw: string | null | undefined): string | null {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  if (trimmed.startsWith('data:image/')) {
    return trimmed;
  }

  try {
    const parsed = new URL(trimmed);
    if (
      parsed.protocol === 'http:' ||
      parsed.protocol === 'https:' ||
      parsed.protocol === 'blob:' ||
      parsed.protocol === 'file:'
    ) {
      return trimmed;
    }
    return null;
  } catch {
    return null;
  }
}

function inferArtworkMimeType(url: string): string | undefined {
  if (url.startsWith('data:')) {
    const semiIdx = url.indexOf(';');
    const commaIdx = url.indexOf(',');
    const endIdx =
      semiIdx >= 0 && (commaIdx < 0 || semiIdx < commaIdx) ? semiIdx : commaIdx;
    if (endIdx > 5) {
      const mime = url.slice(5, endIdx).trim().toLowerCase();
      if (mime.startsWith('image/')) return mime;
    }
    return undefined;
  }

  try {
    const pathname = new URL(url).pathname.toLowerCase();
    if (pathname.endsWith('.png')) return 'image/png';
    if (pathname.endsWith('.jpg') || pathname.endsWith('.jpeg')) return 'image/jpeg';
    if (pathname.endsWith('.webp')) return 'image/webp';
    if (pathname.endsWith('.gif')) return 'image/gif';
    if (pathname.endsWith('.avif')) return 'image/avif';
  } catch {
    // Ignore parse errors; omit MIME type so Chromium sniffs the image bytes
  }
  return undefined;
}

/**
 * Pure helper that builds sanitized SMTC `MediaMetadata` init payload
 * with `96x96`, `256x256`, and `512x512` artwork entries.
 */
export function buildMediaSessionMetadata(
  track: MediaSessionTrackInput | null | undefined,
  options: { artworkUrl?: string | null; defaultAlbum?: string } = {},
): MediaSessionMetadataPayload | null {
  if (!track) return null;

  const fallbackTitle = track.title?.replace(/\s+/g, ' ').trim() || 'Unknown Track';
  const title = sanitizeTrackTitle(track.title, track.author) || fallbackTitle;
  const artist = sanitizeArtistName(track.author);
  const defaultAlbum =
    options.defaultAlbum?.replace(/\s+/g, ' ').trim() || DEFAULT_MEDIA_SESSION_ALBUM;
  const rawAlbum = typeof track.album === 'string' ? track.album.replace(/\s+/g, ' ').trim() : '';
  const album = rawAlbum || defaultAlbum;

  const rawArtwork = options.artworkUrl !== undefined ? options.artworkUrl : track.artworkUrl;
  const validArtworkUrl = normalizeArtworkUrl(rawArtwork);
  const mimeType = validArtworkUrl ? inferArtworkMimeType(validArtworkUrl) : undefined;

  const artwork: MediaSessionArtworkEntry[] = validArtworkUrl
    ? MEDIA_SESSION_ARTWORK_SIZES.map((sizes) =>
        mimeType
          ? { src: validArtworkUrl, sizes, type: mimeType }
          : { src: validArtworkUrl, sizes },
      )
    : [];

  return {
    title,
    artist,
    album,
    artwork,
  };
}

/**
 * Pure helper that computes a spec-valid `MediaPositionState` for Chromium/SMTC.
 * Guarantees `duration > 0`, `0 <= position <= duration`, and `playbackRate > 0`.
 * Returns `null` for live streams or zero/unknown-duration tracks so callers skip cleanly.
 */
export function computeSafePositionState(
  input: PositionStateInput,
): MediaSessionPositionPayload | null {
  if (input.isStream) return null;
  if (!Number.isFinite(input.durationMs) || input.durationMs <= 0) return null;

  const duration = input.durationMs / 1000;
  if (!Number.isFinite(duration) || duration <= 0) return null;

  const rawPositionSec =
    typeof input.positionMs === 'number' && Number.isFinite(input.positionMs)
      ? input.positionMs / 1000
      : 0;
  const position = Math.min(duration, Math.max(0, rawPositionSec));

  const rawRate = input.playbackRate;
  const playbackRate =
    typeof rawRate === 'number' && Number.isFinite(rawRate) && rawRate > 0 ? rawRate : 1;

  return {
    duration,
    playbackRate,
    position,
  };
}

/**
 * Maps Spotibai's playback state machine status to Chromium/Windows SMTC `playbackState`.
 */
export function deriveMediaSessionPlaybackState(
  status: PlaybackStatus,
  hasTrack: boolean,
): MediaSessionPlaybackState {
  if (!hasTrack || status === 'idle' || status === 'ended') {
    return 'none';
  }
  if (status === 'playing' || status === 'loading' || status === 'buffering') {
    return 'playing';
  }
  return 'paused';
}

function defaultMetadataFactory(payload: MediaSessionMetadataPayload): MediaMetadata {
  if (typeof MediaMetadata === 'function') {
    return new MediaMetadata({
      title: payload.title,
      artist: payload.artist,
      album: payload.album,
      artwork: payload.artwork.map((entry) => ({ ...entry })),
    });
  }
  return {
    title: payload.title,
    artist: payload.artist,
    album: payload.album,
    artwork: payload.artwork.map((entry) => ({ ...entry })),
  };
}

function resolveDefaultAdapter(): MediaSessionAdapter | null {
  if (typeof navigator === 'undefined') return null;
  const ms = navigator.mediaSession;
  if (!ms || typeof ms.setActionHandler !== 'function') return null;
  return ms;
}

function invokeSafely(fn: () => void | Promise<void>): void {
  try {
    const result = fn();
    if (result && typeof (result as Promise<unknown>).catch === 'function') {
      void (result as Promise<unknown>).catch(() => undefined);
    }
  } catch {
    // Never let an OS media callback throw into Chromium's media session dispatcher
  }
}

/**
 * Windows Media Keys & SMTC Volume-Flyout controller backed by `navigator.mediaSession`.
 * Deduplicates metadata updates to avoid artwork flicker, clamps position state strictly,
 * and clears all action handlers and metadata cleanly on `destroy()`.
 */
export class MediaSessionController {
  private readonly adapter: MediaSessionAdapter | null;
  private readonly handlers: MediaSessionActionHandlers;
  private readonly defaultAlbum: string;
  private readonly metadataFactory: (payload: MediaSessionMetadataPayload) => MediaMetadata;

  private destroyed = false;
  private lastMetadataKey: string | null = null;
  private lastPlaybackState: MediaSessionPlaybackState | null = null;
  private lastPositionKey: string | null = null;
  private hasPositionState = false;
  private lastKnownDurationMs = 0;

  constructor(options: MediaSessionControllerOptions) {
    this.adapter =
      options.adapter !== undefined ? options.adapter : resolveDefaultAdapter();
    this.handlers = { ...options.handlers };
    this.defaultAlbum = options.defaultAlbum ?? DEFAULT_MEDIA_SESSION_ALBUM;
    this.metadataFactory = options.metadataFactory ?? defaultMetadataFactory;

    this.registerActionHandlers();
  }

  isSupported(): boolean {
    return this.adapter !== null;
  }

  isDestroyed(): boolean {
    return this.destroyed;
  }

  private registerActionHandlers(): void {
    if (!this.adapter) return;

    const register = (
      action: SupportedMediaSessionAction,
      handler: MediaSessionActionHandler | null,
    ) => {
      try {
        this.adapter?.setActionHandler(action, handler);
      } catch {
        // Some runtimes reject unsupported action names; skip gracefully
      }
    };

    register(
      'play',
      this.handlers.play ? () => invokeSafely(() => this.handlers.play?.()) : null,
    );
    register(
      'pause',
      this.handlers.pause ? () => invokeSafely(() => this.handlers.pause?.()) : null,
    );
    register(
      'previoustrack',
      this.handlers.previoustrack
        ? () => invokeSafely(() => this.handlers.previoustrack?.())
        : null,
    );
    register(
      'nexttrack',
      this.handlers.nexttrack
        ? () => invokeSafely(() => this.handlers.nexttrack?.())
        : null,
    );
    register(
      'stop',
      this.handlers.stop ? () => invokeSafely(() => this.handlers.stop?.()) : null,
    );
    register(
      'seekto',
      this.handlers.seekto
        ? (details) => {
            if (typeof details?.seekTime !== 'number' || !Number.isFinite(details.seekTime)) {
              return;
            }
            let targetMs = Math.max(0, Math.round(details.seekTime * 1000));
            if (this.lastKnownDurationMs > 0) {
              targetMs = Math.min(targetMs, this.lastKnownDurationMs);
            }
            invokeSafely(() => this.handlers.seekto?.(targetMs, details));
          }
        : null,
    );
  }

  private clearPositionState(): void {
    if (!this.adapter || !this.hasPositionState) return;
    this.hasPositionState = false;
    this.lastPositionKey = null;
    if (typeof this.adapter.setPositionState === 'function') {
      try {
        this.adapter.setPositionState();
      } catch {
        // Ignore runtimes that disallow empty setPositionState()
      }
    }
  }

  sync(state: MediaSessionSyncState): void {
    if (this.destroyed) return;

    // In Tauri v2, delegate SMTC directly to native Rust Win32 SystemMediaTransportControls
    // so media overlay / lock-screen / headset controls work seamlessly even during TrySuspend().
    if (isTauriRuntime()) {
      const playbackState = deriveMediaSessionPlaybackState(state.status, state.track !== null);
      if (playbackState === 'none' || !state.track) {
        if (this.lastPlaybackState !== 'none') {
          this.lastPlaybackState = 'none';
          void invoke('smtc_clear').catch(() => undefined);
        }
        return;
      }
      const title = sanitizeTrackTitle(state.track.title, state.track.author) || state.track.title;
      const artist = sanitizeArtistName(state.track.author);
      const art = state.artworkUrl !== undefined ? state.artworkUrl : state.track.artworkUrl ?? null;
      const posMs = Number.isFinite(state.positionMs) ? Math.max(0, state.positionMs) : 0;
      const durMs = Number.isFinite(state.durationMs) ? Math.max(0, state.durationMs) : 0;
      this.lastPlaybackState = playbackState;
      void invoke('smtc_sync', {
        title,
        artist,
        artworkUrl: art,
        playbackState,
        positionMs: posMs,
        durationMs: durMs,
      }).catch(() => undefined);
      return;
    }

    if (!this.adapter) return;

    const playbackState = deriveMediaSessionPlaybackState(state.status, state.track !== null);
    const playbackStateChanged = this.lastPlaybackState !== playbackState;

    if (playbackState === 'none' || !state.track) {
      this.lastKnownDurationMs = 0;
      if (this.lastMetadataKey !== '') {
        this.lastMetadataKey = '';
        try {
          this.adapter.metadata = null;
        } catch {
          // Ignore metadata assignment errors
        }
      }
      if (playbackStateChanged) {
        this.lastPlaybackState = 'none';
        try {
          this.adapter.playbackState = 'none';
        } catch {
          // Ignore playbackState assignment errors
        }
      }
      this.clearPositionState();
      return;
    }

    const effectiveDurationMs =
      Number.isFinite(state.durationMs) && state.durationMs > 0
        ? Math.round(state.durationMs)
        : typeof state.track.durationMs === 'number' &&
            Number.isFinite(state.track.durationMs) &&
            state.track.durationMs > 0
          ? Math.round(state.track.durationMs)
          : 0;
    this.lastKnownDurationMs = state.track.isStream ? 0 : effectiveDurationMs;

    const metadataPayload = buildMediaSessionMetadata(state.track, {
      artworkUrl: state.artworkUrl,
      defaultAlbum: this.defaultAlbum,
    });
    const metadataKey = metadataPayload ? JSON.stringify(metadataPayload) : '';
    if (metadataKey !== this.lastMetadataKey) {
      this.lastMetadataKey = metadataKey;
      try {
        this.adapter.metadata = metadataPayload
          ? this.metadataFactory(metadataPayload)
          : null;
      } catch {
        // Ignore metadata assignment errors
      }
    }

    if (playbackStateChanged) {
      this.lastPlaybackState = playbackState;
      try {
        this.adapter.playbackState = playbackState;
      } catch {
        // Ignore playbackState assignment errors
      }
    }

    const positionState = computeSafePositionState({
      durationMs: effectiveDurationMs,
      positionMs: state.positionMs,
      playbackRate: state.playbackRate,
      isStream: state.track.isStream,
    });

    if (!positionState) {
      this.clearPositionState();
      return;
    }

    const positionKey = `${positionState.duration.toFixed(3)}|${positionState.playbackRate.toFixed(3)}|${positionState.position.toFixed(3)}`;
    if (
      typeof this.adapter.setPositionState === 'function' &&
      (positionKey !== this.lastPositionKey || playbackStateChanged)
    ) {
      this.lastPositionKey = positionKey;
      this.hasPositionState = true;
      try {
        this.adapter.setPositionState(positionState);
      } catch {
        // Never let Chromium position validation errors break playback sync
      }
    }
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.lastMetadataKey = null;
    this.lastPlaybackState = null;
    this.lastPositionKey = null;
    this.lastKnownDurationMs = 0;

    if (isTauriRuntime()) {
      void invoke('smtc_clear').catch(() => undefined);
    }

    if (!this.adapter) return;

    for (const action of MEDIA_SESSION_ACTIONS) {
      try {
        this.adapter.setActionHandler(action, null);
      } catch {
        // Ignore teardown errors for unsupported actions
      }
    }

    this.clearPositionState();

    try {
      this.adapter.metadata = null;
    } catch {
      // Ignore metadata teardown errors
    }

    try {
      this.adapter.playbackState = 'none';
    } catch {
      // Ignore playbackState teardown errors
    }
  }
}
