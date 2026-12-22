import { desc, eq, sql } from 'drizzle-orm';
import {
  DEFAULT_PROFILE_ID,
  getEquivalentTrackIds,
  parseCanonicalTrackId,
  SearchSourceSchema,
  type FavoriteEntry,
  type SearchSource,
  type Track,
} from '@kaijin-re-zero/shared';
import type { DbClient } from '../client.js';
import { favorites } from '../schema.js';

function normalizeSource(raw: string): SearchSource {
  const parsed = SearchSourceSchema.safeParse(raw);
  return parsed.success ? parsed.data : 'url';
}

export class FavoritesRepository {
  constructor(
    private readonly client: DbClient,
    private readonly getActiveProfileId: () => string = () => DEFAULT_PROFILE_ID,
  ) {}

  list(): FavoriteEntry[] {
    const pid = this.getActiveProfileId();
    const rows = this.client.db
      .select()
      .from(favorites)
      .where(eq(favorites.profileId, pid))
      .orderBy(desc(favorites.favoritedAt))
      .all();

    return rows.map((row) => ({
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
      favoritedAt: row.favoritedAt,
    }));
  }

  isFavorited(trackIdentifier: string): boolean {
    const pid = this.getActiveProfileId();
    const variants = getEquivalentTrackIds(trackIdentifier);
    if (variants.length === 0) return false;
    const placeholders = variants.map(() => '?').join(', ');
    const row = this.client.sqlite
      .prepare<string[], { track_identifier: string }>(
        `SELECT track_identifier FROM favorites WHERE profile_id = ? AND track_identifier IN (${placeholders}) LIMIT 1`,
      )
      .get(pid, ...variants);
    return Boolean(row);
  }

  getIdentifierSet(): Set<string> {
    const pid = this.getActiveProfileId();
    const rows = this.client.db
      .select({ id: favorites.trackIdentifier })
      .from(favorites)
      .where(eq(favorites.profileId, pid))
      .all();
    const out = new Set<string>();
    for (const r of rows) {
      out.add(r.id);
      const parsed = parseCanonicalTrackId(r.id);
      if (parsed.canonicalId) out.add(parsed.canonicalId);
      if (parsed.prefix === 'yt' && parsed.rawId) out.add(parsed.rawId);
    }
    return out;
  }

  toggle(track: Track): { isFavorited: boolean; item?: FavoriteEntry } {
    const pid = this.getActiveProfileId();
    const variants = getEquivalentTrackIds(track.identifier);
    const placeholders = variants.map(() => '?').join(', ');
    const existing =
      variants.length > 0
        ? this.client.sqlite
            .prepare<string[], { track_identifier: string }>(
              `SELECT track_identifier FROM favorites WHERE profile_id = ? AND track_identifier IN (${placeholders}) LIMIT 1`,
            )
            .get(pid, ...variants)
        : undefined;

    if (existing) {
      this.client.sqlite
        .prepare<string[]>(
          `DELETE FROM favorites WHERE profile_id = ? AND track_identifier IN (${placeholders})`,
        )
        .run(pid, ...variants);
      return { isFavorited: false };
    }

    const now = new Date().toISOString();
    const durationMs = Math.max(0, Math.round(track.durationMs || 0));

    this.client.db
      .insert(favorites)
      .values({
        profileId: pid,
        trackIdentifier: track.identifier,
        trackEncoded: track.encoded,
        title: track.title,
        author: track.author,
        durationMs,
        uri: track.uri ?? null,
        artworkUrl: track.artworkUrl ?? null,
        source: track.source,
        localPath: track.localPath ?? null,
        favoritedAt: now,
      })
      .run();

    const item: FavoriteEntry = {
      encoded: track.encoded,
      identifier: track.identifier,
      title: track.title,
      author: track.author,
      durationMs,
      isStream: track.isStream,
      isSeekable: track.isSeekable,
      uri: track.uri ?? null,
      artworkUrl: track.artworkUrl ?? null,
      source: track.source,
      localPath: track.localPath ?? null,
      favoritedAt: now,
    };

    return { isFavorited: true, item };
  }

  count(): number {
    const pid = this.getActiveProfileId();
    const row = this.client.db
      .select({ count: sql<number>`count(*)` })
      .from(favorites)
      .where(eq(favorites.profileId, pid))
      .get();
    return Number(row?.count ?? 0);
  }
}
