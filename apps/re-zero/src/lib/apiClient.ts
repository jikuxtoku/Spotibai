import {
  ArtistProfileSchema,
  AudioEngineStatusSchema,
  BridgeSettingsSchema,
  CachedTracksResponseSchema,
  ClearHistoryResponseSchema,
  DEFAULT_BRIDGE_URL,
  DailyMixSchema,
  DeleteResponseSchema,
  DiagnosticsSnapshotSchema,
  DiscoveryHomeResponseSchema,
  EqPresetRecordSchema,
  EqPresetsResponseSchema,
  FavoriteToggleResponseSchema,
  FavoritesResponseSchema,
  HealthStatusSchema,
  HistoryResponseSchema,
  ListeningStatsSchema,
  LocalFilesResponseSchema,
  LocalRescanResponseSchema,
  LyricsResponseSchema,
  MediaCacheStatsSchema,
  PlaybackSessionSchema,
  PlayerSnapshotResponseSchema,
  PlayerStateSchema,
  PlaylistSchema,
  PlaylistSummarySchema,
  PlaylistsResponseSchema,
  QueuePlayResponseSchema,
  QueueStateSchema,
  RelatedTracksResponseSchema,
  RemoteStatusSchema,
  SearchResultSchema,
  SpotifyCredentialsResponseSchema,
  YtDlpCheckUpdateResponseSchema,
  YtDlpUpdateResponseSchema,
  type AddPlaylistTracksRequest,
  type ApiError,
  type ArtistProfile,
  type AudioEngineStatus,
  type BridgeSettings,
  type CachedTracksResponse,
  type ClearHistoryResponse,
  type ClientDiagnosticEvent,
  type CreateEqPresetRequest,
  type CreatePlaylistRequest,
  type CreateProfileRequest,
  type DailyMix,
  type DeleteResponse,
  type DiagnosticsSnapshot,
  type DiscoveryHomeResponse,
  type EqPresetRecord,
  type EqPresetsResponse,
  type FavoriteToggleRequest,
  type FavoriteToggleResponse,
  type FavoritesResponse,
  type HealthStatus,
  type HistoryResponse,
  type ImportPlaylistRequest,
  type ListeningCommitRequest,
  type ListeningStats,
  type LocalFilesResponse,
  type LocalRescanResponse,
  type LyricsQuery,
  type LyricsResponse,
  type MediaCacheStats,
  type PatchCacheConfigRequest,
  type PatchSettingsRequest,
  type PlayPlaylistRequest,
  type PlaybackSession,
  type PlayerActionRequest,
  type PlayerEqRequest,
  type PlayerFilterRequest,
  type PlayerLoopRequest,
  type PlayerSeekRequest,
  type PlayerSkipRequest,
  type PlayerSnapshotResponse,
  type PlayerState,
  type PlayerTimescaleRequest,
  type PlayerToggleFeatureRequest,
  type PlayerVolumeRequest,
  type Playlist,
  type PlaylistSummary,
  type PlaylistsResponse,
  type Profile,
  type ProfilesListResponse,
  type QueueJumpRequest,
  type QueueMoveRequest,
  type QueuePlayRequest,
  type QueuePlayResponse,
  type QueueState,
  type RecordHistoryBody,
  type RelatedTracksRequest,
  type RelatedTracksResponse,
  type RemoteStatus,
  type ReorderPlaylistTracksRequest,
  type SearchFilterSource,
  type SearchHistoryItem,
  type SearchResult,
  type SpotifyCredentialsRequest,
  type SpotifyCredentialsResponse,
  type Track,
  type UpdatePlaylistRequest,
  type UpdateProfileRequest,
  type YtDlpCheckUpdateResponse,
  type YtDlpUpdateResponse,
} from '@kaijin-re-zero/shared';
import type { z } from 'zod';

export class ApiClientError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: unknown;

  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = 'ApiClientError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

interface RequestOptions<T> {
  method?: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  query?: Record<string, string | number | boolean | undefined | null>;
  body?: unknown;
  signal?: AbortSignal;
  schema?: z.ZodType<T>;
}

function safeParseResponse<T>(schema: z.ZodType<T> | undefined, data: unknown, endpoint: string): T {
  if (!schema) return data as T;
  const result = schema.safeParse(data);
  if (result.success) {
    return result.data;
  }
  console.warn(`[Spotibai API] Schema validation warning on ${endpoint}:`, result.error.issues);
  return data as T;
}

export class KaijinApiClient {
  private baseUrl: string = DEFAULT_BRIDGE_URL;
  private token = '';
  private artistBrowseIds = new Map<string, string>();

  rememberArtistBrowseId(artistName: string, browseId?: string | null): void {
    const key = artistName.trim().toLowerCase();
    const cleanId = browseId?.trim();
    if (!key || !cleanId) return;
    if (this.artistBrowseIds.size >= 100) {
      const oldest = this.artistBrowseIds.keys().next().value;
      if (oldest !== undefined) this.artistBrowseIds.delete(oldest);
    }
    this.artistBrowseIds.set(key, cleanId);
  }

  configure(baseUrl: string, token: string): void {
    this.baseUrl = (baseUrl || DEFAULT_BRIDGE_URL).replace(/\/+$/, '');
    this.token = token.trim();
  }

  getBaseUrl(): string {
    return this.baseUrl;
  }

  getToken(): string {
    return this.token;
  }

  getAudioStreamUrl(
    track: Track,
    opts?: { refresh?: boolean; attempt?: number; prefer?: 'opus' | 'aac' },
  ): string {
    const url = new URL(`${this.baseUrl}/api/audio/stream`);
    if (track.identifier) url.searchParams.set('identifier', track.identifier);
    if (track.uri) url.searchParams.set('uri', track.uri);
    if (track.localPath) url.searchParams.set('localPath', track.localPath);
    if (track.title) url.searchParams.set('title', track.title.slice(0, 140));
    if (track.author) url.searchParams.set('author', track.author.slice(0, 100));
    if (track.artworkUrl) url.searchParams.set('artworkUrl', track.artworkUrl.slice(0, 300));
    if (track.durationMs > 0) url.searchParams.set('durationMs', String(Math.round(track.durationMs)));
    if (track.source) url.searchParams.set('source', track.source);
    if (track.isrc) url.searchParams.set('isrc', track.isrc);
    if (opts?.refresh) url.searchParams.set('refresh', '1');
    if (opts?.attempt !== undefined) url.searchParams.set('attempt', String(opts.attempt));
    if (opts?.prefer) url.searchParams.set('prefer', opts.prefer);
    if (this.token) url.searchParams.set('token', this.token);
    return url.toString();
  }

  getAudioMeta(track: Track): Promise<{
    codec: string | null;
    bitrateKbps: number | null;
    sampleRate: number | null;
    itag: number | null;
    loudnessDb: number | null;
    contentLength: number | null;
  }> {
    return this.request<{
      codec: string | null;
      bitrateKbps: number | null;
      sampleRate: number | null;
      itag: number | null;
      loudnessDb: number | null;
      contentLength: number | null;
    }>('/api/audio/meta', {
      query: {
        identifier: track.identifier,
        uri: track.uri ?? undefined,
        localPath: track.localPath ?? undefined,
        source: track.source,
        title: track.title ? track.title.slice(0, 140) : undefined,
        author: track.author ? track.author.slice(0, 100) : undefined,
        durationMs: track.durationMs > 0 ? Math.round(track.durationMs) : undefined,
        isrc: track.isrc ?? undefined,
      },
    });
  }

  private async request<T>(endpoint: string, options: RequestOptions<T> = {}): Promise<T> {
    const url = new URL(`${this.baseUrl}${endpoint}`);
    if (options.query) {
      for (const [key, value] of Object.entries(options.query)) {
        if (value !== undefined && value !== null && value !== '') {
          url.searchParams.set(key, String(value));
        }
      }
    }

    const headers: Record<string, string> = {
      Accept: 'application/json',
    };
    if (this.token) {
      headers['X-Kaijin-Token'] = this.token;
    }
    if (options.body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }

    let response: Response;
    try {
      response = await fetch(url.toString(), {
        method: options.method ?? 'GET',
        headers,
        body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
        signal: options.signal,
      });
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        throw err;
      }
      throw new ApiClientError(
        0,
        'NETWORK_ERROR',
        `Cannot reach Kaijin bridge at ${this.baseUrl}`,
      );
    }

    const text = await response.text();
    let parsed: unknown = null;
    if (text) {
      try {
        parsed = JSON.parse(text) as unknown;
      } catch {
        parsed = null;
      }
    }

    if (!response.ok) {
      const apiErr = parsed as ApiError | null;
      const code = apiErr?.error?.code ?? `HTTP_${response.status}`;
      const message =
        apiErr?.error?.message ??
        (response.status === 401
          ? 'Unauthorized — check your Kaijin bridge token'
          : `Request failed (${response.status})`);
      throw new ApiClientError(response.status, code, message, apiErr?.error?.details);
    }

    return safeParseResponse(options.schema, parsed, endpoint);
  }

  // --- Health & Settings ---

  getHealth(signal?: AbortSignal): Promise<HealthStatus> {
    return this.request<HealthStatus>('/api/health', { signal, schema: HealthStatusSchema });
  }

  getSettings(): Promise<BridgeSettings> {
    return this.request<BridgeSettings>('/api/settings', { schema: BridgeSettingsSchema });
  }

  patchSettings(patch: PatchSettingsRequest): Promise<BridgeSettings> {
    return this.request<BridgeSettings>('/api/settings', {
      method: 'PATCH',
      body: patch,
      schema: BridgeSettingsSchema,
    });
  }

  // --- Player & DSP ---

  getPlayer(): Promise<PlayerSnapshotResponse> {
    return this.request<PlayerSnapshotResponse>('/api/player', {
      schema: PlayerSnapshotResponseSchema,
    });
  }

  togglePlayback(payload: PlayerActionRequest = {}): Promise<PlayerState> {
    return this.request<PlayerState>('/api/player/toggle', {
      method: 'POST',
      body: payload,
      schema: PlayerStateSchema,
    });
  }

  pausePlayback(payload: PlayerActionRequest = {}): Promise<PlayerState> {
    return this.request<PlayerState>('/api/player/pause', {
      method: 'POST',
      body: payload,
      schema: PlayerStateSchema,
    });
  }

  resumePlayback(payload: PlayerActionRequest = {}): Promise<PlayerState> {
    return this.request<PlayerState>('/api/player/resume', {
      method: 'POST',
      body: payload,
      schema: PlayerStateSchema,
    });
  }

  replayTrack(payload: PlayerActionRequest = {}): Promise<PlayerState> {
    return this.request<PlayerState>('/api/player/replay', {
      method: 'POST',
      body: payload,
      schema: PlayerStateSchema,
    });
  }

  stopPlayback(payload: PlayerActionRequest = {}): Promise<PlayerState> {
    return this.request<PlayerState>('/api/player/stop', {
      method: 'POST',
      body: payload,
      schema: PlayerStateSchema,
    });
  }

  previousTrack(payload: PlayerActionRequest = {}): Promise<PlayerState> {
    return this.request<PlayerState>('/api/player/previous', {
      method: 'POST',
      body: payload,
      schema: PlayerStateSchema,
    });
  }

  skipTrack(payload: PlayerSkipRequest = {}): Promise<PlayerState> {
    return this.request<PlayerState>('/api/player/skip', {
      method: 'POST',
      body: payload,
      schema: PlayerStateSchema,
    });
  }

  seek(payload: PlayerSeekRequest): Promise<PlayerState> {
    return this.request<PlayerState>('/api/player/seek', {
      method: 'POST',
      body: payload,
      schema: PlayerStateSchema,
    });
  }

  setVolume(payload: PlayerVolumeRequest): Promise<PlayerState> {
    return this.request<PlayerState>('/api/player/volume', {
      method: 'POST',
      body: payload,
      schema: PlayerStateSchema,
    });
  }

  setLoop(payload: PlayerLoopRequest): Promise<PlayerState> {
    return this.request<PlayerState>('/api/player/loop', {
      method: 'POST',
      body: payload,
      schema: PlayerStateSchema,
    });
  }

  shuffleQueue(payload: PlayerActionRequest = {}): Promise<QueueState> {
    return this.request<QueueState>('/api/player/shuffle', {
      method: 'POST',
      body: payload,
      schema: QueueStateSchema,
    });
  }

  setAutoplay(payload: PlayerToggleFeatureRequest): Promise<PlayerState> {
    return this.request<PlayerState>('/api/player/autoplay', {
      method: 'POST',
      body: payload,
      schema: PlayerStateSchema,
    });
  }

  setEq(payload: PlayerEqRequest): Promise<PlayerState> {
    return this.request<PlayerState>('/api/player/eq', {
      method: 'POST',
      body: payload,
      schema: PlayerStateSchema,
    });
  }

  getEqPresets(): Promise<EqPresetsResponse> {
    return this.request<EqPresetsResponse>('/api/player/eq/presets', {
      schema: EqPresetsResponseSchema,
    });
  }

  createEqPreset(payload: CreateEqPresetRequest): Promise<EqPresetRecord> {
    return this.request<EqPresetRecord>('/api/player/eq/presets', {
      method: 'POST',
      body: payload,
      schema: EqPresetRecordSchema,
    });
  }

  deleteEqPreset(name: string): Promise<DeleteResponse> {
    return this.request<DeleteResponse>(`/api/player/eq/presets/${encodeURIComponent(name)}`, {
      method: 'DELETE',
      schema: DeleteResponseSchema,
    });
  }

  setFilter(payload: PlayerFilterRequest): Promise<PlayerState> {
    return this.request<PlayerState>('/api/player/filter', {
      method: 'POST',
      body: payload,
      schema: PlayerStateSchema,
    });
  }

  setTimescale(payload: PlayerTimescaleRequest): Promise<PlayerState> {
    return this.request<PlayerState>('/api/player/timescale', {
      method: 'POST',
      body: payload,
      schema: PlayerStateSchema,
    });
  }

  // --- Queue ---

  getQueue(): Promise<QueueState> {
    return this.request<QueueState>('/api/queue', {
      schema: QueueStateSchema,
    });
  }

  playInQueue(payload: QueuePlayRequest): Promise<QueuePlayResponse> {
    return this.request<QueuePlayResponse>('/api/queue/play', {
      method: 'POST',
      body: payload,
      schema: QueuePlayResponseSchema,
    });
  }

  jumpToQueueItem(payload: QueueJumpRequest): Promise<PlayerSnapshotResponse> {
    return this.request<PlayerSnapshotResponse>('/api/queue/jump', {
      method: 'POST',
      body: payload,
      schema: PlayerSnapshotResponseSchema,
    });
  }

  moveQueueItem(payload: QueueMoveRequest): Promise<QueueState> {
    return this.request<QueueState>('/api/queue/move', {
      method: 'PATCH',
      body: payload,
      schema: QueueStateSchema,
    });
  }

  removeQueueItem(queueItemId: string): Promise<QueueState> {
    return this.request<QueueState>(`/api/queue/item/${encodeURIComponent(queueItemId)}`, {
      method: 'DELETE',
      schema: QueueStateSchema,
    });
  }

  clearQueue(): Promise<QueueState> {
    return this.request<QueueState>('/api/queue', {
      method: 'DELETE',
      schema: QueueStateSchema,
    });
  }

  // --- Search & Local Files ---

  search(
    q: string,
    source?: SearchFilterSource,
    limit = 15,
    signal?: AbortSignal,
  ): Promise<SearchResult> {
    return this.request<SearchResult>('/api/search', {
      query: { q, source, limit },
      signal,
      schema: SearchResultSchema,
    });
  }

  searchInstant(
    q: string,
    limit = 12,
    signal?: AbortSignal,
  ): Promise<{ tracks: Track[] }> {
    return this.request<{ tracks: Track[] }>('/api/search/instant', {
      query: { q, limit },
      signal,
    });
  }

  prefetchAudioStreams(
    tracks: Array<
      Pick<Track, 'identifier' | 'uri' | 'localPath'> &
        Partial<Pick<Track, 'source' | 'title' | 'author' | 'durationMs' | 'isrc'>>
    >,
    signal?: AbortSignal,
  ): Promise<{ queued: number }> {
    const payload = tracks
      .filter((t) => !t.localPath && t.source !== 'local' && (t.uri || t.identifier))
      .slice(0, 4)
      .map((t) => ({
        identifier: t.identifier,
        uri: t.uri ?? undefined,
        localPath: t.localPath ?? undefined,
        source: t.source,
        title: t.title,
        author: t.author,
        durationMs: t.durationMs,
        isrc: t.isrc ?? undefined,
      }));
    if (payload.length === 0) return Promise.resolve({ queued: 0 });
    return this.request<{ queued: number }>('/api/audio/prefetch', {
      method: 'POST',
      body: { tracks: payload },
      signal,
    });
  }

  getLocalFiles(q?: string, signal?: AbortSignal): Promise<LocalFilesResponse> {
    return this.request<LocalFilesResponse>('/api/local/files', {
      query: { q },
      signal,
      schema: LocalFilesResponseSchema,
    });
  }

  rescanLocalFiles(): Promise<LocalRescanResponse> {
    return this.request<LocalRescanResponse>('/api/local/rescan', {
      method: 'POST',
      body: {},
      schema: LocalRescanResponseSchema,
    });
  }

  // --- History, Stats, Favorites, Playlists, Lyrics ---

  getHistory(limit = 30, unique = true): Promise<HistoryResponse> {
    return this.request<HistoryResponse>('/api/history', {
      query: { limit, unique },
      schema: HistoryResponseSchema,
    });
  }

  recordHistory(payload: RecordHistoryBody): Promise<{ ok: boolean }> {
    return this.request<{ ok: boolean }>('/api/library/history/record', {
      method: 'POST',
      body: payload,
    });
  }

  commitListeningSession(payload: ListeningCommitRequest): Promise<{ ok: boolean }> {
    return this.request<{ ok: boolean }>('/api/history/commit', {
      method: 'POST',
      body: payload,
    });
  }

  commitListeningBeacon(payload: ListeningCommitRequest): boolean {
    if (typeof navigator === 'undefined' || typeof navigator.sendBeacon !== 'function') {
      return false;
    }
    const url = new URL(`${this.baseUrl}/api/history/commit`);
    if (this.token) url.searchParams.set('token', this.token);
    return navigator.sendBeacon(url.toString(), JSON.stringify(payload));
  }

  getPlaybackSession(): Promise<PlaybackSession | null> {
    return this.request<PlaybackSession | null>('/api/session', {
      schema: PlaybackSessionSchema.nullable(),
    });
  }

  savePlaybackSession(session: PlaybackSession): Promise<{ saved: boolean }> {
    return this.request<{ saved: boolean }>('/api/session', {
      method: 'PUT',
      body: session,
    });
  }

  savePlaybackSessionBeacon(session: PlaybackSession): boolean {
    if (typeof navigator === 'undefined' || typeof navigator.sendBeacon !== 'function') {
      return false;
    }
    const url = new URL(`${this.baseUrl}/api/session`);
    if (this.token) url.searchParams.set('token', this.token);
    return navigator.sendBeacon(url.toString(), JSON.stringify(session));
  }

  clearHistory(): Promise<ClearHistoryResponse> {
    return this.request<ClearHistoryResponse>('/api/history', {
      method: 'DELETE',
      schema: ClearHistoryResponseSchema,
    });
  }

  getStats(topLimit = 10): Promise<ListeningStats> {
    return this.request<ListeningStats>('/api/stats', {
      query: { topLimit },
      schema: ListeningStatsSchema,
    });
  }

  getFavorites(): Promise<FavoritesResponse> {
    return this.request<FavoritesResponse>('/api/favorites', {
      schema: FavoritesResponseSchema,
    });
  }

  toggleFavorite(payload: FavoriteToggleRequest): Promise<FavoriteToggleResponse> {
    return this.request<FavoriteToggleResponse>('/api/favorites/toggle', {
      method: 'POST',
      body: payload,
      schema: FavoriteToggleResponseSchema,
    });
  }

  getPlaylists(): Promise<PlaylistsResponse> {
    return this.request<PlaylistsResponse>('/api/playlists', {
      schema: PlaylistsResponseSchema,
    });
  }

  createPlaylist(payload: CreatePlaylistRequest): Promise<Playlist> {
    return this.request<Playlist>('/api/playlists', {
      method: 'POST',
      body: payload,
      schema: PlaylistSchema,
    });
  }

  getPlaylist(id: string): Promise<Playlist> {
    return this.request<Playlist>(`/api/playlists/${encodeURIComponent(id)}`, {
      schema: PlaylistSchema,
    });
  }

  updatePlaylist(id: string, payload: UpdatePlaylistRequest): Promise<PlaylistSummary> {
    return this.request<PlaylistSummary>(`/api/playlists/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: payload,
      schema: PlaylistSummarySchema,
    });
  }

  deletePlaylist(id: string): Promise<DeleteResponse> {
    return this.request<DeleteResponse>(`/api/playlists/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      schema: DeleteResponseSchema,
    });
  }

  addPlaylistTracks(id: string, payload: AddPlaylistTracksRequest): Promise<Playlist> {
    return this.request<Playlist>(`/api/playlists/${encodeURIComponent(id)}/tracks`, {
      method: 'POST',
      body: payload,
      schema: PlaylistSchema,
    });
  }

  reorderPlaylistTracks(id: string, payload: ReorderPlaylistTracksRequest): Promise<Playlist> {
    return this.request<Playlist>(
      `/api/playlists/${encodeURIComponent(id)}/tracks/reorder`,
      {
        method: 'PATCH',
        body: payload,
        schema: PlaylistSchema,
      },
    );
  }

  removePlaylistTrack(id: string, entryId: string): Promise<Playlist> {
    return this.request<Playlist>(
      `/api/playlists/${encodeURIComponent(id)}/tracks/${encodeURIComponent(entryId)}`,
      {
        method: 'DELETE',
        schema: PlaylistSchema,
      },
    );
  }

  playPlaylist(id: string, payload: PlayPlaylistRequest = {}): Promise<PlayerSnapshotResponse> {
    return this.request<PlayerSnapshotResponse>(
      `/api/playlists/${encodeURIComponent(id)}/play`,
      {
        method: 'POST',
        body: payload,
        schema: PlayerSnapshotResponseSchema,
      },
    );
  }

  importPlaylist(payload: ImportPlaylistRequest): Promise<Playlist> {
    return this.request<Playlist>('/api/playlists/import', {
      method: 'POST',
      body: payload,
      schema: PlaylistSchema,
    });
  }

  getLyrics(query: LyricsQuery, signal?: AbortSignal): Promise<LyricsResponse> {
    return this.request<LyricsResponse>('/api/lyrics', {
      query: {
        title: query.title,
        artist: query.artist,
        durationMs: query.durationMs,
      },
      signal,
      schema: LyricsResponseSchema,
    });
  }

  // --- Discovery ---

  getDiscoveryHome(): Promise<DiscoveryHomeResponse> {
    return this.request<DiscoveryHomeResponse>('/api/discovery/home', {
      schema: DiscoveryHomeResponseSchema,
    });
  }

  refreshDailyMix(): Promise<DailyMix> {
    return this.request<DailyMix>('/api/discovery/daily-mix/refresh', {
      method: 'POST',
      body: {},
      schema: DailyMixSchema,
    });
  }

  playDailyMix(): Promise<PlayerSnapshotResponse> {
    return this.request<PlayerSnapshotResponse>('/api/discovery/daily-mix/play', {
      method: 'POST',
      body: {},
      schema: PlayerSnapshotResponseSchema,
    });
  }

  getRelatedTracks(payload: RelatedTracksRequest): Promise<RelatedTracksResponse> {
    return this.request<RelatedTracksResponse>('/api/discovery/related', {
      method: 'POST',
      body: payload,
      schema: RelatedTracksResponseSchema,
    });
  }

  dismissTrack(trackIdentifier: string): Promise<{ dismissed: boolean }> {
    return this.request<{ dismissed: boolean }>('/api/discovery/dismiss', {
      method: 'POST',
      body: { trackIdentifier },
    });
  }

  getArtistProfile(
    artistName: string,
    refresh = false,
    browseId?: string | null,
  ): Promise<ArtistProfile> {
    const resolvedBrowseId =
      browseId?.trim() || this.artistBrowseIds.get(artistName.trim().toLowerCase()) || undefined;
    return this.request<ArtistProfile>(`/api/artists/${encodeURIComponent(artistName)}`, {
      query: {
        refresh: refresh ? 'true' : undefined,
        browseId: resolvedBrowseId,
      },
      schema: ArtistProfileSchema,
    });
  }

  // --- Audio Sources & Engine Management ---

  getSourcesStatus(signal?: AbortSignal): Promise<AudioEngineStatus> {
    return this.request<AudioEngineStatus>('/api/sources/status', {
      signal,
      schema: AudioEngineStatusSchema,
    });
  }

  checkYtDlpUpdate(signal?: AbortSignal): Promise<YtDlpCheckUpdateResponse> {
    return this.request<YtDlpCheckUpdateResponse>('/api/sources/ytdlp/check', {
      method: 'POST',
      body: {},
      signal,
      schema: YtDlpCheckUpdateResponseSchema,
    });
  }

  updateYtDlp(signal?: AbortSignal): Promise<YtDlpUpdateResponse> {
    return this.request<YtDlpUpdateResponse>('/api/sources/ytdlp/update', {
      method: 'POST',
      body: {},
      signal,
      schema: YtDlpUpdateResponseSchema,
    });
  }

  getSpotifyCredentialsStatus(signal?: AbortSignal): Promise<SpotifyCredentialsResponse> {
    return this.request<SpotifyCredentialsResponse>('/api/sources/spotify', {
      signal,
      schema: SpotifyCredentialsResponseSchema,
    });
  }

  saveSpotifyCredentials(
    payload: SpotifyCredentialsRequest,
  ): Promise<SpotifyCredentialsResponse> {
    return this.request<SpotifyCredentialsResponse>('/api/sources/spotify', {
      method: 'POST',
      body: payload,
      schema: SpotifyCredentialsResponseSchema,
    });
  }

  clearSpotifyCredentials(): Promise<SpotifyCredentialsResponse> {
    return this.request<SpotifyCredentialsResponse>('/api/sources/spotify', {
      method: 'DELETE',
      schema: SpotifyCredentialsResponseSchema,
    });
  }

  // --- Media Cache & Storage ---

  getCacheStats(): Promise<MediaCacheStats> {
    return this.request<MediaCacheStats>('/api/cache/stats', {
      schema: MediaCacheStatsSchema,
    });
  }

  getCachedTracks(): Promise<CachedTracksResponse> {
    return this.request<CachedTracksResponse>('/api/cache/tracks', {
      schema: CachedTracksResponseSchema,
    });
  }

  patchCacheConfig(payload: PatchCacheConfigRequest): Promise<MediaCacheStats> {
    return this.request<MediaCacheStats>('/api/cache/config', {
      method: 'PATCH',
      body: payload,
      schema: MediaCacheStatsSchema,
    });
  }

  clearCache(): Promise<MediaCacheStats> {
    return this.request<MediaCacheStats>('/api/cache', {
      method: 'DELETE',
      schema: MediaCacheStatsSchema,
    });
  }

  // --- Diagnostics ---

  getDiagnostics(): Promise<DiagnosticsSnapshot> {
    return this.request<DiagnosticsSnapshot>('/api/diagnostics', {
      schema: DiagnosticsSnapshotSchema,
    });
  }

  async postClientDiagnostic(event: ClientDiagnosticEvent): Promise<void> {
    try {
      await this.request<unknown>('/api/diagnostics/client-event', {
        method: 'POST',
        body: event,
      });
    } catch {
      // Fire-and-forget safe: never disrupt playback on diagnostic upload failure
    }
  }

  // --- LAN Mobile Remote ---

  getRemoteStatus(): Promise<RemoteStatus> {
    return this.request<RemoteStatus>('/api/remote/status', {
      schema: RemoteStatusSchema,
    });
  }

  toggleRemote(enabled: boolean): Promise<RemoteStatus> {
    return this.request<RemoteStatus>('/api/remote/toggle', {
      method: 'POST',
      body: { enabled },
      schema: RemoteStatusSchema,
    });
  }

  regenerateRemote(): Promise<RemoteStatus> {
    return this.request<RemoteStatus>('/api/remote/regenerate', {
      method: 'POST',
      body: {},
      schema: RemoteStatusSchema,
    });
  }

  // --- Multi-User Profiles & Per-Profile Search History ---

  listProfiles(): Promise<ProfilesListResponse> {
    return this.request<ProfilesListResponse>('/api/profiles');
  }

  createProfile(
    payload: CreateProfileRequest,
  ): Promise<{ profile: Profile; profiles: Profile[]; activeProfileId: string }> {
    return this.request('/api/profiles', {
      method: 'POST',
      body: payload,
    });
  }

  updateProfile(
    id: string,
    payload: UpdateProfileRequest,
  ): Promise<{ profile: Profile; profiles: Profile[]; activeProfileId: string }> {
    return this.request(`/api/profiles/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: payload,
    });
  }

  deleteProfile(id: string): Promise<{
    deleted: boolean;
    deletedWasActive: boolean;
    activeProfileId: string;
    profiles: Profile[];
  }> {
    return this.request(`/api/profiles/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  }

  activateProfile(id: string): Promise<{
    profile: Profile | null;
    activeProfileId: string;
    profiles: Profile[];
  }> {
    return this.request(`/api/profiles/${encodeURIComponent(id)}/activate`, {
      method: 'POST',
      body: {},
    });
  }

  getSearchHistory(limit = 12): Promise<{ items: SearchHistoryItem[] }> {
    return this.request(`/api/search/history?limit=${Math.max(1, Math.min(50, limit))}`);
  }

  recordSearchHistory(query: string, source = 'all'): Promise<{ item: SearchHistoryItem | null }> {
    return this.request('/api/search/history', {
      method: 'POST',
      body: { query, source },
    });
  }

  clearSearchHistory(): Promise<{ cleared: boolean; deletedCount: number }> {
    return this.request('/api/search/history', {
      method: 'DELETE',
    });
  }
}

export const apiClient = new KaijinApiClient();
