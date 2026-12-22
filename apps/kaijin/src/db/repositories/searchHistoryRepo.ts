import { DEFAULT_PROFILE_ID, type SearchHistoryItem } from '@kaijin-re-zero/shared';
import type { DbClient } from '../client.js';

interface RawSearchHistoryRow {
  id: number;
  query: string;
  source: string;
  searched_at: string;
}

const MAX_ENTRIES_PER_PROFILE = 50;

export class SearchHistoryRepository {
  constructor(
    private readonly client: DbClient,
    private readonly getActiveProfileId: () => string = () => DEFAULT_PROFILE_ID,
  ) {}

  list(limit = 12, profileId?: string): SearchHistoryItem[] {
    const pid = profileId ?? this.getActiveProfileId();
    const clamped = Math.max(1, Math.min(50, limit));
    const rows = this.client.sqlite
      .prepare<[string, number], RawSearchHistoryRow>(
        `SELECT id, query, source, searched_at
         FROM search_history
         WHERE profile_id = ?
         ORDER BY searched_at DESC, id DESC
         LIMIT ?`,
      )
      .all(pid, clamped);

    return rows.map((r) => ({
      id: r.id,
      query: r.query,
      source: r.source,
      searchedAt: r.searched_at,
    }));
  }

  record(query: string, source = 'all', profileId?: string): SearchHistoryItem | null {
    const clean = query.trim();
    if (!clean) return null;
    const pid = profileId ?? this.getActiveProfileId();
    const now = new Date().toISOString();

    let insertedId = 0;
    this.client.sqlite.transaction(() => {
      // Deduplicate case-insensitively within the active profile
      this.client.sqlite
        .prepare(
          'DELETE FROM search_history WHERE profile_id = ? AND LOWER(query) = LOWER(?)',
        )
        .run(pid, clean);

      const res = this.client.sqlite
        .prepare(
          `INSERT INTO search_history (profile_id, query, source, searched_at)
           VALUES (?, ?, ?, ?)`,
        )
        .run(pid, clean, source || 'all', now);
      insertedId = Number(res.lastInsertRowid);

      // Keep bounded history per profile
      this.client.sqlite
        .prepare(
          `DELETE FROM search_history
           WHERE profile_id = ?
             AND id NOT IN (
               SELECT id FROM search_history
               WHERE profile_id = ?
               ORDER BY searched_at DESC, id DESC
               LIMIT ?
             )`,
        )
        .run(pid, pid, MAX_ENTRIES_PER_PROFILE);
    })();

    return {
      id: insertedId,
      query: clean,
      source: source || 'all',
      searchedAt: now,
    };
  }

  clear(profileId?: string): number {
    const pid = profileId ?? this.getActiveProfileId();
    const res = this.client.sqlite
      .prepare('DELETE FROM search_history WHERE profile_id = ?')
      .run(pid);
    return Number(res.changes ?? 0);
  }
}
