import { invoke } from '@tauri-apps/api/core';
import {
  ArtistProfileSchema,
  AudioEngineStatusSchema,
  BridgeSettingsSchema,
  CachedTracksResponseSchema,
  ClearHistoryResponseSchema,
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
import { SPOTIBAI_PROTOCOL_ORIGIN } from './tauriBridge';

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

export interface SpotibaiTrackDescriptor {
  track: Track;
  refresh?: boolean;
  attempt?: number;
  prefer?: 'opus' | 'aac';
}

export function encodeTrackDescriptorUrl(desc: SpotibaiTrackDescriptor): string {
  const payload = JSON.stringify(desc);
  return `spotibai-track://load?d=${encodeURIComponent(payload)}`;
}

export function decodeTrackDescriptorUrl(streamUrl: string): SpotibaiTrackDescriptor | null {
  if (!streamUrl.startsWith('spotibai-track://')) return null;
  try {
    const qIdx = streamUrl.indexOf('?d=');
    if (qIdx < 0) return null;
    const raw = decodeURIComponent(streamUrl.slice(qIdx + 3));
    const parsed = JSON.parse(raw) as SpotibaiTrackDescriptor;
    if (!parsed || typeof parsed !== 'object' || !parsed.track?.identifier) return null;
    return parsed;
  } catch {
    return null;
  }
}

function safeParseResponse<T>(schema: z.ZodType<T> | undefined, data: unknown, endpoint: string): T {
  if (!schema) return data as T;
  const result = schema.safeParse(data);
  if (result.success) {
    return result.data;
  }
  console.warn(`[Spotibai IPC] Schema validation warning on ${endpoint}:`, result.error.issues);
  return data as T;
}

async function callCmd<T>(
  cmd: string,
  args?: Record<string, unknown>,
  schema?: z.ZodType<T>,
): Promise<T> {
  try {
    const data = await invoke<unknown>(cmd, args);
    return safeParseResponse(schema, data, cmd);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new ApiClientError(500, 'IPC_ERROR', message, err);
  }
}

export class KaijinApiClient {
  private baseUrl: string = SPOTIBAI_PROTOCOL_ORIGIN;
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
    this.baseUrl = (baseUrl || SPOTIBAI_PROTOCOL_ORIGIN).replace(/\/+$/, '');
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
    return encodeTrackDescriptorUrl({
      track,
      refresh: opts?.refresh,
      attempt: opts?.attempt,
      prefer: opts?.prefer,
    });
  }

  getAudioMeta(track: Track): Promise<{
    codec: string | null;
    bitrateKbps: number | null;
    sampleRate: number | null;
    itag: number | null;
    loudnessDb: number | null;
    contentLength: number | null;
  }> {
    return callCmd('audio_get_meta', { track });
  }

  // --- Health & Settings ---

  getHealth(_signal?: AbortSignal): Promise<HealthStatus> {
    return callCmd('health_get', undefined, HealthStatusSchema);
  }

  getSettings(): Promise<BridgeSettings> {
    return callCmd('settings_get', undefined, BridgeSettingsSchema);
  }

  patchSettings(patch: PatchSettingsRequest): Promise<BridgeSettings> {
    return callCmd('settings_patch', { patch }, BridgeSettingsSchema);
  }

  // --- Player & DSP ---

  getPlayer(): Promise<PlayerSnapshotResponse> {
    return callCmd('player_get', undefined, PlayerSnapshotResponseSchema);
  }

  togglePlayback(_payload: PlayerActionRequest = {}): Promise<PlayerState> {
    return callCmd('player_toggle', undefined, PlayerStateSchema);
  }

  pausePlayback(_payload: PlayerActionRequest = {}): Promise<PlayerState> {
    return callCmd('player_pause', undefined, PlayerStateSchema);
  }

  resumePlayback(_payload: PlayerActionRequest = {}): Promise<PlayerState> {
    return callCmd('player_resume', undefined, PlayerStateSchema);
  }

  replayTrack(_payload: PlayerActionRequest = {}): Promise<PlayerState> {
    return callCmd('player_replay', undefined, PlayerStateSchema);
  }

  stopPlayback(_payload: PlayerActionRequest = {}): Promise<PlayerState> {
    return callCmd('player_stop', undefined, PlayerStateSchema);
  }

  previousTrack(_payload: PlayerActionRequest = {}): Promise<PlayerState> {
    return callCmd('player_previous', undefined, PlayerStateSchema);
  }

  skipTrack(payload: PlayerSkipRequest = {}): Promise<PlayerState> {
    return callCmd('player_skip', { payload }, PlayerStateSchema);
  }

  seek(payload: PlayerSeekRequest): Promise<PlayerState> {
    return callCmd('player_seek', { payload }, PlayerStateSchema);
  }

  setVolume(payload: PlayerVolumeRequest): Promise<PlayerState> {
    return callCmd('player_volume', { payload }, PlayerStateSchema);
  }

  setLoop(payload: PlayerLoopRequest): Promise<PlayerState> {
    return callCmd('player_loop', { payload }, PlayerStateSchema);
  }

  shuffleQueue(_payload: PlayerActionRequest = {}): Promise<QueueState> {
    return callCmd('player_shuffle', undefined, QueueStateSchema);
  }

  setAutoplay(payload: PlayerToggleFeatureRequest): Promise<PlayerState> {
    return callCmd('player_autoplay', { payload }, PlayerStateSchema);
  }

  setEq(payload: PlayerEqRequest): Promise<PlayerState> {
    return callCmd('player_eq', { payload }, PlayerStateSchema);
  }

  getEqPresets(): Promise<EqPresetsResponse> {
    return callCmd('player_eq_presets_get', undefined, EqPresetsResponseSchema);
  }

  createEqPreset(payload: CreateEqPresetRequest): Promise<EqPresetRecord> {
    return callCmd('player_eq_presets_create', { payload }, EqPresetRecordSchema);
  }

  deleteEqPreset(name: string): Promise<DeleteResponse> {
    return callCmd('player_eq_presets_delete', { name }, DeleteResponseSchema);
  }

  setFilter(payload: PlayerFilterRequest): Promise<PlayerState> {
    return callCmd('player_filter', { payload }, PlayerStateSchema);
  }

  setTimescale(payload: PlayerTimescaleRequest): Promise<PlayerState> {
    return callCmd('player_timescale', { payload }, PlayerStateSchema);
  }

  // --- Queue ---

  getQueue(): Promise<QueueState> {
    return callCmd('queue_get', undefined, QueueStateSchema);
  }

  playInQueue(payload: QueuePlayRequest): Promise<QueuePlayResponse> {
    return callCmd('queue_play', { payload }, QueuePlayResponseSchema);
  }

  jumpToQueueItem(payload: QueueJumpRequest): Promise<PlayerSnapshotResponse> {
    return callCmd('queue_jump', { payload }, PlayerSnapshotResponseSchema);
  }

  moveQueueItem(payload: QueueMoveRequest): Promise<QueueState> {
    return callCmd('queue_move', { payload }, QueueStateSchema);
  }

  removeQueueItem(queueItemId: string): Promise<QueueState> {
    return callCmd('queue_remove_item', { queueItemId }, QueueStateSchema);
  }

  clearQueue(): Promise<QueueState> {
    return callCmd('queue_clear', undefined, QueueStateSchema);
  }

  // --- Search & Local Files ---

  search(
    q: string,
    source?: SearchFilterSource,
    limit = 15,
    _signal?: AbortSignal,
  ): Promise<SearchResult> {
    return callCmd('search_tracks', { query: q, source, limit }, SearchResultSchema);
  }

  searchInstant(
    q: string,
    limit = 12,
    _signal?: AbortSignal,
  ): Promise<{ tracks: Track[] }> {
    return callCmd('search_instant', { query: q, limit });
  }

  prefetchAudioStreams(
    tracks: Array<
      Pick<Track, 'identifier' | 'uri' | 'localPath'> &
        Partial<Pick<Track, 'source' | 'title' | 'author' | 'durationMs' | 'isrc'>>
    >,
    _signal?: AbortSignal,
  ): Promise<{ queued: number }> {
    const filtered = tracks.filter(
      (t) => !t.localPath && t.source !== 'local' && (t.uri || t.identifier),
    );
    if (filtered.length === 0) return Promise.resolve({ queued: 0 });
    return callCmd('audio_prefetch', { tracks: filtered.slice(0, 4) });
  }

  getLocalFiles(q?: string, _signal?: AbortSignal): Promise<LocalFilesResponse> {
    return callCmd('local_get_files', { q }, LocalFilesResponseSchema);
  }

  rescanLocalFiles(): Promise<LocalRescanResponse> {
    return callCmd('local_rescan_files', undefined, LocalRescanResponseSchema);
  }

  // --- History, Stats, Favorites, Playlists, Lyrics ---

  getHistory(limit = 30, unique = true): Promise<HistoryResponse> {
    return callCmd('history_get', { limit, unique }, HistoryResponseSchema);
  }

  recordHistory(payload: RecordHistoryBody): Promise<{ ok: boolean }> {
    return callCmd('history_record', { payload });
  }

  commitListeningSession(payload: ListeningCommitRequest): Promise<{ ok: boolean }> {
    return callCmd('history_commit', { payload });
  }

  commitListeningBeacon(payload: ListeningCommitRequest): boolean {
    void invoke('history_commit', { payload }).catch(() => undefined);
    return true;
  }

  getPlaybackSession(): Promise<PlaybackSession | null> {
    return callCmd('session_get', undefined, PlaybackSessionSchema.nullable());
  }

  savePlaybackSession(session: PlaybackSession): Promise<{ saved: boolean }> {
    return callCmd('session_save', { session });
  }

  savePlaybackSessionBeacon(session: PlaybackSession): boolean {
    void invoke('session_save', { session }).catch(() => undefined);
    return true;
  }

  clearHistory(): Promise<ClearHistoryResponse> {
    return callCmd('history_clear', undefined, ClearHistoryResponseSchema);
  }

  getStats(topLimit = 10): Promise<ListeningStats> {
    return callCmd('stats_get', { topLimit }, ListeningStatsSchema);
  }

  getFavorites(): Promise<FavoritesResponse> {
    return callCmd('favorites_get', undefined, FavoritesResponseSchema);
  }

  toggleFavorite(payload: FavoriteToggleRequest): Promise<FavoriteToggleResponse> {
    return callCmd('favorites_toggle', { payload }, FavoriteToggleResponseSchema);
  }

  getPlaylists(): Promise<PlaylistsResponse> {
    return callCmd('playlists_get', undefined, PlaylistsResponseSchema);
  }

  createPlaylist(payload: CreatePlaylistRequest): Promise<Playlist> {
    return callCmd('playlists_create', { payload }, PlaylistSchema);
  }

  getPlaylist(id: string): Promise<Playlist> {
    return callCmd('playlists_get_by_id', { id }, PlaylistSchema);
  }

  updatePlaylist(id: string, payload: UpdatePlaylistRequest): Promise<PlaylistSummary> {
    return callCmd('playlists_update', { id, payload }, PlaylistSummarySchema);
  }

  deletePlaylist(id: string): Promise<DeleteResponse> {
    return callCmd('playlists_delete', { id }, DeleteResponseSchema);
  }

  addPlaylistTracks(id: string, payload: AddPlaylistTracksRequest): Promise<Playlist> {
    return callCmd('playlists_add_tracks', { id, payload }, PlaylistSchema);
  }

  reorderPlaylistTracks(id: string, payload: ReorderPlaylistTracksRequest): Promise<Playlist> {
    return callCmd('playlists_reorder_tracks', { id, payload }, PlaylistSchema);
  }

  removePlaylistTrack(id: string, entryId: string): Promise<Playlist> {
    return callCmd('playlists_remove_track', { id, entryId }, PlaylistSchema);
  }

  playPlaylist(id: string, payload: PlayPlaylistRequest = {}): Promise<PlayerSnapshotResponse> {
    return callCmd('playlists_play', { id, payload }, PlayerSnapshotResponseSchema);
  }

  importPlaylist(payload: ImportPlaylistRequest): Promise<Playlist> {
    return callCmd('playlists_import', { payload }, PlaylistSchema);
  }

  getLyrics(query: LyricsQuery, _signal?: AbortSignal): Promise<LyricsResponse> {
    return callCmd(
      'lyrics_get',
      {
        title: query.title ?? '',
        artist: query.artist,
        durationMs: query.durationMs,
      },
      LyricsResponseSchema,
    );
  }

  // --- Discovery ---

  getDiscoveryHome(): Promise<DiscoveryHomeResponse> {
    return callCmd('discovery_home', undefined, DiscoveryHomeResponseSchema);
  }

  refreshDailyMix(): Promise<DailyMix> {
    return callCmd('discovery_daily_mix_refresh', undefined, DailyMixSchema);
  }

  playDailyMix(): Promise<PlayerSnapshotResponse> {
    return callCmd('discovery_daily_mix_play', undefined, PlayerSnapshotResponseSchema);
  }

  getRelatedTracks(payload: RelatedTracksRequest): Promise<RelatedTracksResponse> {
    return callCmd('discovery_related', { payload }, RelatedTracksResponseSchema);
  }

  dismissTrack(trackIdentifier: string): Promise<{ dismissed: boolean }> {
    return callCmd('discovery_dismiss', { trackIdentifier });
  }

  getArtistProfile(
    artistName: string,
    refresh = false,
    browseId?: string | null,
  ): Promise<ArtistProfile> {
    const resolvedBrowseId =
      browseId?.trim() || this.artistBrowseIds.get(artistName.trim().toLowerCase()) || undefined;
    return callCmd(
      'artist_get_profile',
      { artistName, refresh, browseId: resolvedBrowseId },
      ArtistProfileSchema,
    );
  }

  // --- Audio Sources & Engine Management ---

  getSourcesStatus(_signal?: AbortSignal): Promise<AudioEngineStatus> {
    return callCmd('sources_get_status', undefined, AudioEngineStatusSchema);
  }

  checkYtDlpUpdate(_signal?: AbortSignal): Promise<YtDlpCheckUpdateResponse> {
    return callCmd('sources_check_ytdlp_update', undefined, YtDlpCheckUpdateResponseSchema);
  }

  updateYtDlp(_signal?: AbortSignal): Promise<YtDlpUpdateResponse> {
    return callCmd('sources_update_ytdlp', undefined, YtDlpUpdateResponseSchema);
  }

  getSpotifyCredentialsStatus(_signal?: AbortSignal): Promise<SpotifyCredentialsResponse> {
    return callCmd('sources_get_spotify_status', undefined, SpotifyCredentialsResponseSchema);
  }

  saveSpotifyCredentials(
    payload: SpotifyCredentialsRequest,
  ): Promise<SpotifyCredentialsResponse> {
    return callCmd('sources_save_spotify_credentials', { payload }, SpotifyCredentialsResponseSchema);
  }

  clearSpotifyCredentials(): Promise<SpotifyCredentialsResponse> {
    return callCmd('sources_clear_spotify_credentials', undefined, SpotifyCredentialsResponseSchema);
  }

  // --- Media Cache & Storage ---

  getCacheStats(): Promise<MediaCacheStats> {
    return callCmd('cache_get_stats', undefined, MediaCacheStatsSchema);
  }

  getCachedTracks(): Promise<CachedTracksResponse> {
    return callCmd('cache_get_tracks', undefined, CachedTracksResponseSchema);
  }

  patchCacheConfig(payload: PatchCacheConfigRequest): Promise<MediaCacheStats> {
    return callCmd('cache_patch_config', { payload }, MediaCacheStatsSchema);
  }

  clearCache(): Promise<MediaCacheStats> {
    return callCmd('cache_clear', undefined, MediaCacheStatsSchema);
  }

  // --- Diagnostics ---

  getDiagnostics(): Promise<DiagnosticsSnapshot> {
    return callCmd('diagnostics_get', undefined, DiagnosticsSnapshotSchema);
  }

  async postClientDiagnostic(event: ClientDiagnosticEvent): Promise<void> {
    try {
      await invoke('diagnostics_client_event', { event });
    } catch {
      // Fire-and-forget safe
    }
  }

  // --- LAN Mobile Remote ---

  getRemoteStatus(): Promise<RemoteStatus> {
    return callCmd('remote_get_status', undefined, RemoteStatusSchema);
  }

  toggleRemote(enabled: boolean): Promise<RemoteStatus> {
    return callCmd('remote_toggle', { enabled }, RemoteStatusSchema);
  }

  regenerateRemote(): Promise<RemoteStatus> {
    return callCmd('remote_regenerate', undefined, RemoteStatusSchema);
  }

  // --- Multi-User Profiles & Per-Profile Search History ---

  listProfiles(): Promise<ProfilesListResponse> {
    return callCmd('profiles_list');
  }

  createProfile(
    payload: CreateProfileRequest,
  ): Promise<{ profile: Profile; profiles: Profile[]; activeProfileId: string }> {
    return callCmd('profiles_create', { input: payload });
  }

  updateProfile(
    id: string,
    payload: UpdateProfileRequest,
  ): Promise<{ profile: Profile; profiles: Profile[]; activeProfileId: string }> {
    return callCmd('profiles_update', { id, patch: payload });
  }

  deleteProfile(id: string): Promise<{
    deleted: boolean;
    deletedWasActive: boolean;
    activeProfileId: string;
    profiles: Profile[];
  }> {
    return callCmd('profiles_delete', { id });
  }

  activateProfile(id: string): Promise<{
    profile: Profile | null;
    activeProfileId: string;
    profiles: Profile[];
  }> {
    return callCmd('profiles_switch', { targetId: id });
  }

  getSearchHistory(limit = 12): Promise<{ items: SearchHistoryItem[] }> {
    return callCmd('search_history_get', { limit: Math.max(1, Math.min(50, limit)) });
  }

  recordSearchHistory(query: string, source = 'all'): Promise<{ item: SearchHistoryItem | null }> {
    return callCmd('search_history_record', { query, source });
  }

  clearSearchHistory(): Promise<{ cleared: boolean; deletedCount: number }> {
    return callCmd('search_history_clear');
  }
}

export const apiClient = new KaijinApiClient();
