import crypto from 'node:crypto';
import { and, asc, eq } from 'drizzle-orm';
import {
  DEFAULT_PROFILE_ID,
  SearchSourceSchema,
  type Playlist,
  type PlaylistSummary,
  type PlaylistTrack,
  type SearchSource,
  type Track,
} from '@kaijin-re-zero/shared';
import { badRequest, conflict } from '../../utils/errors.js';
import type { DbClient } from '../client.js';
import { playlists, playlistTracks } from '../schema.js';

function normalizeSource(raw: string): SearchSource {
  const parsed = SearchSourceSchema.safeParse(raw);
  return parsed.success ? parsed.data : 'url';
}

interface RawPlaylistSummaryRow {
  id: string;
  name: string;
  description: string | null;
  cover_url: string | null;
  source_url: string | null;
  created_at: string;
  updated_at: string;
  track_count: number;
  total_duration_ms: number;
  first_artwork_url: string | null;
}

function mapSummaryRow(row: RawPlaylistSummaryRow): PlaylistSummary {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    coverUrl: row.cover_url ?? row.first_artwork_url ?? null,
    trackCount: Number(row.track_count ?? 0),
    totalDurationMs: Number(row.total_duration_ms ?? 0),
    sourceUrl: row.source_url,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class PlaylistsRepository {
  constructor(
    private readonly client: DbClient,
    private readonly getActiveProfileId: () => string = () => DEFAULT_PROFILE_ID,
  ) {}

  listSummaries(): PlaylistSummary[] {
    const pid = this.getActiveProfileId();
    const rows = this.client.sqlite
      .prepare<[string], RawPlaylistSummaryRow>(`
        SELECT
          p.id,
          p.name,
          p.description,
          p.cover_url,
          p.source_url,
          p.created_at,
          p.updated_at,
          COUNT(pt.id) AS track_count,
          COALESCE(SUM(pt.duration_ms), 0) AS total_duration_ms,
          (
            SELECT pt2.artwork_url
            FROM playlist_tracks pt2
            WHERE pt2.playlist_id = p.id AND pt2.artwork_url IS NOT NULL
            ORDER BY pt2.position ASC
            LIMIT 1
          ) AS first_artwork_url
        FROM playlists p
        LEFT JOIN playlist_tracks pt ON pt.playlist_id = p.id
        WHERE p.profile_id = ?
        GROUP BY p.id
        ORDER BY p.updated_at DESC, p.created_at DESC
      `)
      .all(pid);

    return rows.map(mapSummaryRow);
  }

  getSummaryById(id: string): PlaylistSummary | null {
    const pid = this.getActiveProfileId();
    const row = this.client.sqlite
      .prepare<[string, string], RawPlaylistSummaryRow>(`
        SELECT
          p.id,
          p.name,
          p.description,
          p.cover_url,
          p.source_url,
          p.created_at,
          p.updated_at,
          COUNT(pt.id) AS track_count,
          COALESCE(SUM(pt.duration_ms), 0) AS total_duration_ms,
          (
            SELECT pt2.artwork_url
            FROM playlist_tracks pt2
            WHERE pt2.playlist_id = p.id AND pt2.artwork_url IS NOT NULL
            ORDER BY pt2.position ASC
            LIMIT 1
          ) AS first_artwork_url
        FROM playlists p
        LEFT JOIN playlist_tracks pt ON pt.playlist_id = p.id
        WHERE p.id = ? AND p.profile_id = ?
        GROUP BY p.id
      `)
      .get(id, pid);

    return row ? mapSummaryRow(row) : null;
  }

  getById(id: string): Playlist | null {
    const summary = this.getSummaryById(id);
    if (!summary) return null;

    const trackRows = this.client.db
      .select()
      .from(playlistTracks)
      .where(eq(playlistTracks.playlistId, id))
      .orderBy(asc(playlistTracks.position))
      .all();

    const tracks: PlaylistTrack[] = trackRows.map((row) => ({
      entryId: row.id,
      position: row.position,
      addedAt: row.addedAt,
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
    }));

    return {
      ...summary,
      tracks,
    };
  }

  getByName(name: string): Playlist | null {
    const pid = this.getActiveProfileId();
    const row = this.client.sqlite
      .prepare<[string, string], { id: string }>(
        `SELECT id FROM playlists WHERE profile_id = ? AND name = ? COLLATE NOCASE`,
      )
      .get(pid, name.trim());
    if (!row) return null;
    return this.getById(row.id);
  }

  create(input: {
    name: string;
    description?: string | null;
    coverUrl?: string | null;
    sourceUrl?: string | null;
  }): Playlist {
    const pid = this.getActiveProfileId();
    const cleanName = input.name.trim();
    if (!cleanName) {
      throw badRequest('Playlist name cannot be empty', 'INVALID_PLAYLIST_NAME');
    }

    const existing = this.client.sqlite
      .prepare<[string, string], { id: string }>(
        `SELECT id FROM playlists WHERE profile_id = ? AND name = ? COLLATE NOCASE`,
      )
      .get(pid, cleanName);
    if (existing) {
      throw conflict(`A playlist named "${cleanName}" already exists`, 'PLAYLIST_NAME_EXISTS');
    }

    const id = crypto.randomUUID();
    const now = new Date().toISOString();

    this.client.db
      .insert(playlists)
      .values({
        id,
        profileId: pid,
        name: cleanName,
        description: input.description ?? null,
        coverUrl: input.coverUrl ?? null,
        sourceUrl: input.sourceUrl ?? null,
        createdAt: now,
        updatedAt: now,
      })
      .run();

    return {
      id,
      name: cleanName,
      description: input.description ?? null,
      coverUrl: input.coverUrl ?? null,
      trackCount: 0,
      totalDurationMs: 0,
      sourceUrl: input.sourceUrl ?? null,
      createdAt: now,
      updatedAt: now,
      tracks: [],
    };
  }

  update(
    id: string,
    patch: { name?: string; description?: string | null; coverUrl?: string | null },
  ): PlaylistSummary | null {
    const pid = this.getActiveProfileId();
    const current = this.getSummaryById(id);
    if (!current) return null;

    const nextName = patch.name !== undefined ? patch.name.trim() : current.name;
    if (!nextName) {
      throw badRequest('Playlist name cannot be empty', 'INVALID_PLAYLIST_NAME');
    }

    if (patch.name !== undefined && nextName.toLowerCase() !== current.name.toLowerCase()) {
      const dupe = this.client.sqlite
        .prepare<[string, string, string], { id: string }>(
          `SELECT id FROM playlists WHERE profile_id = ? AND name = ? COLLATE NOCASE AND id != ?`,
        )
        .get(pid, nextName, id);
      if (dupe) {
        throw conflict(`A playlist named "${nextName}" already exists`, 'PLAYLIST_NAME_EXISTS');
      }
    }

    const now = new Date().toISOString();
    this.client.db
      .update(playlists)
      .set({
        name: nextName,
        description: patch.description !== undefined ? patch.description : current.description,
        coverUrl: patch.coverUrl !== undefined ? patch.coverUrl : current.coverUrl,
        updatedAt: now,
      })
      .where(and(eq(playlists.id, id), eq(playlists.profileId, pid)))
      .run();

    return this.getSummaryById(id);
  }

  delete(id: string): boolean {
    const pid = this.getActiveProfileId();
    const res = this.client.db
      .delete(playlists)
      .where(and(eq(playlists.id, id), eq(playlists.profileId, pid)))
      .run();
    return res.changes > 0;
  }

  addTracks(playlistId: string, tracksToAdd: Track[]): Playlist | null {
    const existing = this.getSummaryById(playlistId);
    if (!existing) return null;

    if (tracksToAdd.length === 0) {
      return this.getById(playlistId);
    }

    const now = new Date().toISOString();
    this.client.sqlite.transaction(() => {
      const maxPosRow = this.client.sqlite
        .prepare<[string], { max_pos: number | null }>(
          `SELECT MAX(position) AS max_pos FROM playlist_tracks WHERE playlist_id = ?`,
        )
        .get(playlistId);
      let nextPos = maxPosRow?.max_pos !== null && maxPosRow?.max_pos !== undefined
        ? maxPosRow.max_pos + 1
        : 0;

      let firstArt: string | null = existing.coverUrl;
      for (const track of tracksToAdd) {
        if (!firstArt && track.artworkUrl) {
          firstArt = track.artworkUrl;
        }
        this.client.db
          .insert(playlistTracks)
          .values({
            id: crypto.randomUUID(),
            playlistId,
            position: nextPos,
            trackIdentifier: track.identifier,
            trackEncoded: track.encoded,
            title: track.title,
            author: track.author,
            durationMs: Math.max(0, Math.round(track.durationMs || 0)),
            uri: track.uri ?? null,
            artworkUrl: track.artworkUrl ?? null,
            source: track.source,
            localPath: track.localPath ?? null,
            addedAt: now,
          })
          .run();
        nextPos += 1;
      }

      this.client.db
        .update(playlists)
        .set({
          updatedAt: now,
          ...(firstArt && !existing.coverUrl ? { coverUrl: firstArt } : {}),
        })
        .where(eq(playlists.id, playlistId))
        .run();
    })();

    return this.getById(playlistId);
  }

  reorderTrack(playlistId: string, fromIndex: number, toIndex: number): Playlist | null {
    const pl = this.getById(playlistId);
    if (!pl) return null;

    const count = pl.tracks.length;
    if (count === 0) return pl;

    if (fromIndex < 0 || fromIndex >= count || toIndex < 0 || toIndex >= count) {
      throw badRequest(
        `Invalid reorder indices (${fromIndex} -> ${toIndex}) for playlist with ${count} tracks`,
        'INVALID_REORDER_INDEX',
      );
    }

    if (fromIndex === toIndex) return pl;

    const orderedIds = pl.tracks.map((t) => t.entryId);
    const [moved] = orderedIds.splice(fromIndex, 1);
    orderedIds.splice(toIndex, 0, moved);

    const now = new Date().toISOString();
    const updatePos = this.client.sqlite.prepare(
      `UPDATE playlist_tracks SET position = ? WHERE id = ?`,
    );

    this.client.sqlite.transaction(() => {
      orderedIds.forEach((entryId, idx) => {
        updatePos.run(idx, entryId);
      });
      this.client.db
        .update(playlists)
        .set({ updatedAt: now })
        .where(eq(playlists.id, playlistId))
        .run();
    })();

    return this.getById(playlistId);
  }

  removeTrack(playlistId: string, entryId: string): Playlist | null {
    const pl = this.getById(playlistId);
    if (!pl) return null;

    const target = pl.tracks.find((t) => t.entryId === entryId);
    if (!target) return null;

    const remainingIds = pl.tracks
      .filter((t) => t.entryId !== entryId)
      .map((t) => t.entryId);

    const now = new Date().toISOString();
    const updatePos = this.client.sqlite.prepare(
      `UPDATE playlist_tracks SET position = ? WHERE id = ?`,
    );

    this.client.sqlite.transaction(() => {
      this.client.db.delete(playlistTracks).where(eq(playlistTracks.id, entryId)).run();
      remainingIds.forEach((id, idx) => {
        updatePos.run(idx, id);
      });
      this.client.db
        .update(playlists)
        .set({ updatedAt: now })
        .where(eq(playlists.id, playlistId))
        .run();
    })();

    return this.getById(playlistId);
  }

  removeTrackByIndex(playlistId: string, zeroBasedIndex: number): Playlist | null {
    const pl = this.getById(playlistId);
    if (!pl) return null;
    if (zeroBasedIndex < 0 || zeroBasedIndex >= pl.tracks.length) {
      throw badRequest(
        `Track index out of range (1..${pl.tracks.length})`,
        'INVALID_TRACK_INDEX',
      );
    }
    return this.removeTrack(playlistId, pl.tracks[zeroBasedIndex].entryId);
  }
}
