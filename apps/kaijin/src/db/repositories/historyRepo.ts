import { desc, eq, sql } from 'drizzle-orm';
import {
  DEFAULT_PROFILE_ID,
  SearchSourceSchema,
  type HistoryEntry,
  type ListeningCommitRequest,
  type ListeningStats,
  type RequesterOrigin,
  type SearchSource,
  type TopArtistStat,
  type TopTrackStat,
  type Track,
} from '@kaijin-re-zero/shared';
import type { DbClient } from '../client.js';
import { favorites, listeningHistory, playlists } from '../schema.js';

function normalizeSource(raw: string): SearchSource {
  const parsed = SearchSourceSchema.safeParse(raw);
  return parsed.success ? parsed.data : 'url';
}

function normalizeOrigin(raw: string | null): RequesterOrigin {
  if (raw === 're-zero' || raw === 'autoplay' || raw === 'app') return raw;
  return 'app';
}

interface RawHistoryRow {
  id: number;
  guild_id: string | null;
  track_identifier: string;
  track_encoded: string;
  title: string;
  author: string;
  duration_ms: number;
  uri: string | null;
  artwork_url: string | null;
  source: string;
  local_path: string | null;
  requester_id: string | null;
  requester_name: string | null;
  requester_origin: string;
  played_at: string;
  play_count?: number;
}

function mapRawRowToHistoryEntry(row: RawHistoryRow): HistoryEntry {
  return {
    historyId: row.id,
    encoded: row.track_encoded,
    identifier: row.track_identifier,
    title: row.title,
    author: row.author,
    durationMs: row.duration_ms,
    isStream: false,
    isSeekable: true,
    uri: row.uri,
    artworkUrl: row.artwork_url,
    source: normalizeSource(row.source),
    localPath: row.local_path,
    requester: row.requester_name
      ? {
          id: row.requester_id ?? 'unknown',
          username: row.requester_name,
          displayName: row.requester_name,
          avatarUrl: null,
          origin: normalizeOrigin(row.requester_origin),
        }
      : null,
    playedAt: row.played_at,
    ...(row.play_count !== undefined ? { playCount: row.play_count } : {}),
  };
}

export class HistoryRepository {
  constructor(
    private readonly client: DbClient,
    private readonly getActiveProfileId: () => string = () => DEFAULT_PROFILE_ID,
  ) {}

  recordPlay(guildId: string | null, track: Track): number {
    const pid = this.getActiveProfileId();
    const now = new Date().toISOString();
    const res = this.client.db
      .insert(listeningHistory)
      .values({
        profileId: pid,
        guildId,
        trackIdentifier: track.identifier,
        trackEncoded: track.encoded,
        title: track.title,
        author: track.author,
        durationMs: Math.max(0, Math.round(track.durationMs || 0)),
        uri: track.uri ?? null,
        artworkUrl: track.artworkUrl ?? null,
        source: track.source,
        localPath: track.localPath ?? null,
        requesterId: track.requester?.id ?? null,
        requesterName: track.requester?.displayName ?? track.requester?.username ?? null,
        requesterOrigin: track.requester?.origin ?? 'app',
        listenedMs: 0,
        countedPlay: 0,
        playSessionId: null,
        isLegacy: 0,
        playedAt: now,
      })
      .run();

    return Number(res.lastInsertRowid);
  }

  /**
   * Idempotently commits actual wall-clock listened time for a playthrough (`playSessionId`).
   * Multiple flushes (pause, resume, end, close) update the same row via MAX() so time never
   * double-counts and a play is counted at most once per playthrough (50% rule).
   */
  commitListeningSession(payload: ListeningCommitRequest): number {
    const pid = this.getActiveProfileId();
    const now = new Date().toISOString();
    const track = payload.track;
    const totalListenedMs = Math.max(0, Math.round(payload.totalListenedMs));
    const countedPlay = payload.countedPlay ? 1 : 0;

    const existing = this.client.sqlite
      .prepare<[string, string], { id: number }>(
        'SELECT id FROM listening_history WHERE profile_id = ? AND play_session_id = ? LIMIT 1',
      )
      .get(pid, payload.playSessionId);

    if (existing) {
      this.client.sqlite
        .prepare(
          `
          UPDATE listening_history
          SET
            listened_ms = MAX(listened_ms, ?),
            counted_play = MAX(counted_play, ?),
            played_at = ?
          WHERE id = ?
        `,
        )
        .run(totalListenedMs, countedPlay, now, existing.id);
      return existing.id;
    }

    const res = this.client.db
      .insert(listeningHistory)
      .values({
        profileId: pid,
        guildId: null,
        trackIdentifier: track.identifier,
        trackEncoded: track.encoded,
        title: track.title,
        author: track.author,
        durationMs: Math.max(0, Math.round(track.durationMs || 0)),
        uri: track.uri ?? null,
        artworkUrl: track.artworkUrl ?? null,
        source: track.source,
        localPath: track.localPath ?? null,
        requesterId: track.requester?.id ?? 're-zero-local',
        requesterName: track.requester?.displayName ?? track.requester?.username ?? 'Spotibai',
        requesterOrigin: track.requester?.origin ?? 're-zero',
        listenedMs: totalListenedMs,
        countedPlay,
        playSessionId: payload.playSessionId,
        isLegacy: 0,
        playedAt: now,
      })
      .run();

    return Number(res.lastInsertRowid);
  }

  listRecent(options: { limit?: number; unique?: boolean } = {}): HistoryEntry[] {
    const pid = this.getActiveProfileId();
    const limit = Math.max(1, Math.min(200, options.limit ?? 30));
    const unique = options.unique ?? true;

    if (unique) {
      const stmt = this.client.sqlite.prepare<[string, number], RawHistoryRow>(`
        SELECT h.*, agg.play_count
        FROM listening_history h
        INNER JOIN (
          SELECT track_identifier, MAX(id) AS latest_id, COUNT(*) AS play_count
          FROM listening_history
          WHERE profile_id = ?
          GROUP BY track_identifier
        ) agg ON h.id = agg.latest_id
        ORDER BY h.id DESC
        LIMIT ?
      `);
      return stmt.all(pid, limit).map(mapRawRowToHistoryEntry);
    }

    const rows = this.client.db
      .select()
      .from(listeningHistory)
      .where(eq(listeningHistory.profileId, pid))
      .orderBy(desc(listeningHistory.id))
      .limit(limit)
      .all();

    return rows.map((row) => ({
      historyId: row.id,
      encoded: row.trackEncoded,
      identifier: row.trackIdentifier,
      title: row.title,
      author: row.author,
      durationMs: row.durationMs,
      isStream: false,
      isSeekable: true,
      uri: row.uri,
      artworkUrl: row.artworkUrl,
      source: normalizeSource(row.source),
      localPath: row.localPath,
      requester: row.requesterName
        ? {
            id: row.requesterId ?? 'unknown',
            username: row.requesterName,
            displayName: row.requesterName,
            avatarUrl: null,
            origin: normalizeOrigin(row.requesterOrigin),
          }
        : null,
      playedAt: row.playedAt,
    }));
  }

  getRecentIdentifiers(limit = 30): Set<string> {
    const pid = this.getActiveProfileId();
    const stmt = this.client.sqlite.prepare<[string, number], { track_identifier: string }>(`
      SELECT track_identifier
      FROM listening_history
      WHERE profile_id = ?
      ORDER BY id DESC
      LIMIT ?
    `);
    const rows = stmt.all(pid, limit);
    return new Set(rows.map((r) => r.track_identifier));
  }

  getStats(topLimit = 10): ListeningStats {
    const pid = this.getActiveProfileId();
    const clampedTop = Math.max(1, Math.min(50, topLimit));

    const summary = this.client.sqlite
      .prepare<
        [string],
        { total_plays: number; total_duration_ms: number; unique_tracks: number }
      >(`
        SELECT
          SUM(CASE WHEN counted_play = 1 THEN 1 ELSE 0 END) AS total_plays,
          COALESCE(SUM(listened_ms), 0) AS total_duration_ms,
          COUNT(DISTINCT CASE
            WHEN counted_play = 1 THEN
              CASE
                WHEN LENGTH(track_identifier) = 11 AND INSTR(track_identifier, ':') = 0
                  THEN 'yt:' || track_identifier
                ELSE track_identifier
              END
            ELSE NULL
          END) AS unique_tracks
        FROM listening_history
        WHERE profile_id = ?
      `)
      .get(pid);

    const favCountRow = this.client.db
      .select({ count: sql<number>`count(*)` })
      .from(favorites)
      .where(eq(favorites.profileId, pid))
      .get();

    const plCountRow = this.client.db
      .select({ count: sql<number>`count(*)` })
      .from(playlists)
      .where(eq(playlists.profileId, pid))
      .get();

    const topTrackRows = this.client.sqlite
      .prepare<[string, number], RawHistoryRow & { play_count: number; last_played_at: string }>(`
        SELECT h.*, agg.play_count, agg.last_played_at
        FROM listening_history h
        INNER JOIN (
          SELECT
            CASE
              WHEN LENGTH(track_identifier) = 11 AND INSTR(track_identifier, ':') = 0
                THEN 'yt:' || track_identifier
              ELSE track_identifier
            END AS canonical_id,
            MAX(id) AS latest_id,
            COUNT(*) AS play_count,
            MAX(played_at) AS last_played_at
          FROM listening_history
          WHERE profile_id = ? AND counted_play = 1
          GROUP BY canonical_id
        ) agg ON h.id = agg.latest_id
        ORDER BY agg.play_count DESC, h.id DESC
        LIMIT ?
      `)
      .all(pid, clampedTop);

    const topTracks: TopTrackStat[] = topTrackRows.map((row) => ({
      track: {
        encoded: row.track_encoded,
        identifier: row.track_identifier,
        title: row.title,
        author: row.author,
        durationMs: row.duration_ms,
        isStream: false,
        isSeekable: true,
        uri: row.uri,
        artworkUrl: row.artwork_url,
        source: normalizeSource(row.source),
        localPath: row.local_path,
      },
      playCount: row.play_count,
      lastPlayedAt: row.last_played_at,
    }));

    const topArtistRows = this.client.sqlite
      .prepare<[string, number], { author: string; play_count: number }>(`
        SELECT author, COUNT(*) AS play_count
        FROM listening_history
        WHERE profile_id = ? AND counted_play = 1 AND TRIM(author) != ''
        GROUP BY author COLLATE NOCASE
        ORDER BY play_count DESC, author ASC
        LIMIT ?
      `)
      .all(pid, clampedTop);

    const topArtists: TopArtistStat[] = topArtistRows.map((r) => ({
      author: r.author,
      playCount: r.play_count,
    }));

    return {
      totalPlays: summary?.total_plays ?? 0,
      totalDurationMs: summary?.total_duration_ms ?? 0,
      uniqueTracks: summary?.unique_tracks ?? 0,
      favoritesCount: Number(favCountRow?.count ?? 0),
      playlistsCount: Number(plCountRow?.count ?? 0),
      topTracks,
      topArtists,
    };
  }

  clearAll(): number {
    const pid = this.getActiveProfileId();
    const res = this.client.db
      .delete(listeningHistory)
      .where(eq(listeningHistory.profileId, pid))
      .run();
    return Number(res.changes ?? 0);
  }
}
