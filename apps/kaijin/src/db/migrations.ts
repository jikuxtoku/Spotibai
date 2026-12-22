import fs from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { createLogger } from '../utils/logger.js';

const log = createLogger('db:migrations');

export interface MigrationDefinition {
  version: number;
  name: string;
  up(sqlite: Database.Database): void;
  down(sqlite: Database.Database): void;
}

export interface MigrationRunResult {
  appliedVersions: number[];
  currentVersion: number;
  backupPath: string | null;
}

function getColumnNames(sqlite: Database.Database, table: string): Set<string> {
  const rows = sqlite.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  return new Set(rows.map((r) => r.name));
}

function ensureMigrationsTable(sqlite: Database.Database): void {
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);
}

function createPreMigrationBackup(
  sqlite: Database.Database,
  dbPath: string,
  targetVersion: number,
): string | null {
  if (dbPath === ':memory:' || !fs.existsSync(dbPath)) {
    return null;
  }
  try {
    sqlite.pragma('wal_checkpoint(TRUNCATE)');
  } catch (err) {
    log.warn('WAL checkpoint before backup failed (continuing with file copy)', err);
  }
  const backupDir = path.join(path.dirname(dbPath), 'backups');
  fs.mkdirSync(backupDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupPath = path.join(backupDir, `kaijin-pre-v${targetVersion}-${stamp}.db`);
  fs.copyFileSync(dbPath, backupPath);
  log.info(`Created pre-migration database backup: ${backupPath}`);
  return backupPath;
}

export const MIGRATIONS: readonly MigrationDefinition[] = [
  {
    version: 1,
    name: '001_accurate_listening_stats_and_features',
    up(sqlite) {
      const cols = getColumnNames(sqlite, 'listening_history');
      if (!cols.has('listened_ms')) {
        sqlite.exec(`ALTER TABLE listening_history ADD COLUMN listened_ms INTEGER NOT NULL DEFAULT 0;`);
      }
      if (!cols.has('counted_play')) {
        sqlite.exec(`ALTER TABLE listening_history ADD COLUMN counted_play INTEGER NOT NULL DEFAULT 0;`);
      }
      if (!cols.has('play_session_id')) {
        sqlite.exec(`ALTER TABLE listening_history ADD COLUMN play_session_id TEXT;`);
      }
      if (!cols.has('is_legacy')) {
        sqlite.exec(`ALTER TABLE listening_history ADD COLUMN is_legacy INTEGER NOT NULL DEFAULT 0;`);
      }

      sqlite.exec(`
        CREATE UNIQUE INDEX IF NOT EXISTS idx_history_play_session
          ON listening_history (play_session_id)
          WHERE play_session_id IS NOT NULL;
      `);

      sqlite.exec(`
        CREATE TABLE IF NOT EXISTS legacy_stats_backup (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          backed_up_at TEXT NOT NULL DEFAULT (datetime('now')),
          legacy_row_count INTEGER NOT NULL,
          legacy_total_duration_ms INTEGER NOT NULL,
          legacy_unique_tracks INTEGER NOT NULL
        );
      `);

      // Archive inflated pre-migration full-duration rows and reset their listened totals
      // while preserving rows so Jump back in / Daily Mix remain populated.
      const legacySummary = sqlite
        .prepare<[], { row_count: number; total_duration_ms: number; unique_tracks: number }>(`
          SELECT
            COUNT(*) AS row_count,
            COALESCE(SUM(duration_ms), 0) AS total_duration_ms,
            COUNT(DISTINCT track_identifier) AS unique_tracks
          FROM listening_history
          WHERE play_session_id IS NULL AND is_legacy = 0
        `)
        .get();

      if (legacySummary && legacySummary.row_count > 0) {
        sqlite
          .prepare(
            `
            INSERT INTO legacy_stats_backup (
              backed_up_at,
              legacy_row_count,
              legacy_total_duration_ms,
              legacy_unique_tracks
            ) VALUES (?, ?, ?, ?)
          `,
          )
          .run(
            new Date().toISOString(),
            legacySummary.row_count,
            legacySummary.total_duration_ms,
            legacySummary.unique_tracks,
          );

        sqlite.exec(`
          UPDATE listening_history
          SET is_legacy = 1, listened_ms = 0, counted_play = 0
          WHERE play_session_id IS NULL AND is_legacy = 0;
        `);
      }

      sqlite.exec(`
        CREATE TABLE IF NOT EXISTS dismissed_tracks (
          track_identifier TEXT PRIMARY KEY,
          dismissed_at TEXT NOT NULL DEFAULT (datetime('now'))
        );

        CREATE TABLE IF NOT EXISTS session_state (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          payload_json TEXT NOT NULL,
          updated_at TEXT NOT NULL DEFAULT (datetime('now'))
        );

        CREATE TABLE IF NOT EXISTS artist_cache (
          artist_key TEXT PRIMARY KEY,
          payload_json TEXT NOT NULL,
          expires_at INTEGER NOT NULL,
          updated_at TEXT NOT NULL DEFAULT (datetime('now'))
        );
      `);
    },

    down(sqlite) {
      sqlite.exec(`DROP INDEX IF EXISTS idx_history_play_session;`);
      sqlite.exec(`DROP TABLE IF EXISTS artist_cache;`);
      sqlite.exec(`DROP TABLE IF EXISTS session_state;`);
      sqlite.exec(`DROP TABLE IF EXISTS dismissed_tracks;`);
      sqlite.exec(`DROP TABLE IF EXISTS legacy_stats_backup;`);

      const cols = getColumnNames(sqlite, 'listening_history');
      if (cols.has('is_legacy')) {
        sqlite.exec(`UPDATE listening_history SET is_legacy = 0 WHERE is_legacy = 1;`);
      }

      // Drop added columns cleanly (SQLite 3.35+ supports ALTER TABLE DROP COLUMN)
      for (const col of ['listened_ms', 'counted_play', 'play_session_id', 'is_legacy']) {
        if (cols.has(col)) {
          sqlite.exec(`ALTER TABLE listening_history DROP COLUMN ${col};`);
        }
      }
    },
  },
  {
    version: 2,
    name: '002_spotify_mirror_cache',
    up(sqlite) {
      sqlite.exec(`
        CREATE TABLE IF NOT EXISTS spotify_mirror_cache (
          spotify_id TEXT PRIMARY KEY,
          isrc TEXT,
          yt_video_id TEXT NOT NULL,
          confidence_score REAL NOT NULL DEFAULT 0,
          title TEXT NOT NULL,
          artist TEXT NOT NULL,
          duration_ms INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL DEFAULT (datetime('now')),
          expires_at INTEGER NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_spotify_mirror_isrc
          ON spotify_mirror_cache (isrc)
          WHERE isrc IS NOT NULL;

        CREATE INDEX IF NOT EXISTS idx_spotify_mirror_expires
          ON spotify_mirror_cache (expires_at ASC);
      `);
    },
    down(sqlite) {
      sqlite.exec(`DROP INDEX IF EXISTS idx_spotify_mirror_expires;`);
      sqlite.exec(`DROP INDEX IF EXISTS idx_spotify_mirror_isrc;`);
      sqlite.exec(`DROP TABLE IF EXISTS spotify_mirror_cache;`);
    },
  },
  {
    version: 3,
    name: '003_multi_user_profiles',
    up(sqlite) {
      const now = new Date().toISOString();

      // 1. Profiles table + initial Default profile + active_profile_id pointer
      sqlite.exec(`
        CREATE TABLE IF NOT EXISTS profiles (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          avatar_path TEXT,
          avatar_color TEXT NOT NULL DEFAULT '#38BDF8',
          created_at TEXT NOT NULL DEFAULT (datetime('now')),
          last_used_at TEXT NOT NULL DEFAULT (datetime('now'))
        );
      `);
      sqlite
        .prepare(
          `INSERT OR IGNORE INTO profiles (id, name, avatar_path, avatar_color, created_at, last_used_at)
           VALUES ('default', 'Default', NULL, '#38BDF8', ?, ?)`,
        )
        .run(now, now);
      sqlite
        .prepare(
          `INSERT OR IGNORE INTO app_settings (key, value, updated_at)
           VALUES ('active_profile_id', 'default', ?)`,
        )
        .run(now);

      // 2. listening_history: add profile_id with cascade FK and scoped indexes
      const histCols = getColumnNames(sqlite, 'listening_history');
      if (!histCols.has('profile_id')) {
        sqlite.exec(`
          ALTER TABLE listening_history
          ADD COLUMN profile_id TEXT NOT NULL DEFAULT 'default' REFERENCES profiles(id) ON DELETE CASCADE;
        `);
      }
      sqlite.exec(`
        DROP INDEX IF EXISTS idx_history_play_session;
        CREATE UNIQUE INDEX IF NOT EXISTS idx_history_play_session
          ON listening_history (profile_id, play_session_id)
          WHERE play_session_id IS NOT NULL;
        CREATE INDEX IF NOT EXISTS idx_history_profile_played
          ON listening_history (profile_id, played_at DESC);
        CREATE INDEX IF NOT EXISTS idx_history_profile_counted
          ON listening_history (profile_id, counted_play, id DESC);
      `);

      // 3. favorites: composite PK (profile_id, track_identifier)
      const favCols = getColumnNames(sqlite, 'favorites');
      if (!favCols.has('profile_id')) {
        sqlite.exec(`
          CREATE TABLE favorites_v3 (
            profile_id TEXT NOT NULL DEFAULT 'default' REFERENCES profiles(id) ON DELETE CASCADE,
            track_identifier TEXT NOT NULL,
            track_encoded TEXT NOT NULL,
            title TEXT NOT NULL,
            author TEXT NOT NULL,
            duration_ms INTEGER NOT NULL DEFAULT 0,
            uri TEXT,
            artwork_url TEXT,
            source TEXT NOT NULL,
            local_path TEXT,
            favorited_at TEXT NOT NULL DEFAULT (datetime('now')),
            PRIMARY KEY (profile_id, track_identifier)
          );
          INSERT INTO favorites_v3 (
            profile_id, track_identifier, track_encoded, title, author,
            duration_ms, uri, artwork_url, source, local_path, favorited_at
          )
          SELECT
            'default', track_identifier, track_encoded, title, author,
            duration_ms, uri, artwork_url, source, local_path, favorited_at
          FROM favorites;
          DROP TABLE favorites;
          ALTER TABLE favorites_v3 RENAME TO favorites;
          CREATE INDEX IF NOT EXISTS idx_favorites_profile_favorited
            ON favorites (profile_id, favorited_at DESC);
        `);
      }

      // 4. playlists: add profile_id + UNIQUE (profile_id, name COLLATE NOCASE)
      const plCols = getColumnNames(sqlite, 'playlists');
      if (!plCols.has('profile_id')) {
        sqlite.exec(`
          CREATE TABLE playlists_v3 (
            id TEXT PRIMARY KEY,
            profile_id TEXT NOT NULL DEFAULT 'default' REFERENCES profiles(id) ON DELETE CASCADE,
            name TEXT NOT NULL COLLATE NOCASE,
            description TEXT,
            cover_url TEXT,
            source_url TEXT,
            created_at TEXT NOT NULL DEFAULT (datetime('now')),
            updated_at TEXT NOT NULL DEFAULT (datetime('now')),
            UNIQUE (profile_id, name COLLATE NOCASE)
          );
          INSERT INTO playlists_v3 (
            id, profile_id, name, description, cover_url, source_url, created_at, updated_at
          )
          SELECT
            id, 'default', name, description, cover_url, source_url, created_at, updated_at
          FROM playlists;
          DROP TABLE playlists;
          ALTER TABLE playlists_v3 RENAME TO playlists;
          CREATE INDEX IF NOT EXISTS idx_playlists_profile_updated
            ON playlists (profile_id, updated_at DESC);
        `);
      }

      // 5. eq_presets: shared built-ins (profile_id IS NULL) + per-profile custom presets
      const eqCols = getColumnNames(sqlite, 'eq_presets');
      if (!eqCols.has('profile_id')) {
        sqlite.exec(`
          CREATE TABLE eq_presets_v3 (
            id TEXT PRIMARY KEY,
            profile_id TEXT REFERENCES profiles(id) ON DELETE CASCADE,
            name TEXT NOT NULL COLLATE NOCASE,
            bands_json TEXT NOT NULL,
            is_builtin INTEGER NOT NULL DEFAULT 0,
            updated_at TEXT NOT NULL DEFAULT (datetime('now'))
          );
          INSERT INTO eq_presets_v3 (id, profile_id, name, bands_json, is_builtin, updated_at)
          SELECT
            CASE WHEN is_builtin = 1 THEN 'builtin:' || LOWER(name) ELSE 'default:' || LOWER(name) END,
            CASE WHEN is_builtin = 1 THEN NULL ELSE 'default' END,
            name,
            bands_json,
            is_builtin,
            updated_at
          FROM eq_presets;
          DROP TABLE eq_presets;
          ALTER TABLE eq_presets_v3 RENAME TO eq_presets;
          CREATE UNIQUE INDEX IF NOT EXISTS idx_eq_presets_builtin_name
            ON eq_presets (name COLLATE NOCASE)
            WHERE is_builtin = 1;
          CREATE UNIQUE INDEX IF NOT EXISTS idx_eq_presets_profile_name
            ON eq_presets (profile_id, name COLLATE NOCASE)
            WHERE profile_id IS NOT NULL;
        `);
      }

      // 6. dismissed_tracks: composite PK (profile_id, track_identifier)
      const disCols = getColumnNames(sqlite, 'dismissed_tracks');
      if (!disCols.has('profile_id')) {
        sqlite.exec(`
          CREATE TABLE dismissed_tracks_v3 (
            profile_id TEXT NOT NULL DEFAULT 'default' REFERENCES profiles(id) ON DELETE CASCADE,
            track_identifier TEXT NOT NULL,
            dismissed_at TEXT NOT NULL DEFAULT (datetime('now')),
            PRIMARY KEY (profile_id, track_identifier)
          );
          INSERT INTO dismissed_tracks_v3 (profile_id, track_identifier, dismissed_at)
          SELECT 'default', track_identifier, dismissed_at FROM dismissed_tracks;
          DROP TABLE dismissed_tracks;
          ALTER TABLE dismissed_tracks_v3 RENAME TO dismissed_tracks;
          CREATE INDEX IF NOT EXISTS idx_dismissed_profile
            ON dismissed_tracks (profile_id);
        `);
      }

      // 7. session_state: PK (profile_id)
      const sesCols = getColumnNames(sqlite, 'session_state');
      if (!sesCols.has('profile_id')) {
        sqlite.exec(`
          CREATE TABLE session_state_v3 (
            profile_id TEXT PRIMARY KEY REFERENCES profiles(id) ON DELETE CASCADE,
            payload_json TEXT NOT NULL,
            updated_at TEXT NOT NULL DEFAULT (datetime('now'))
          );
          INSERT OR REPLACE INTO session_state_v3 (profile_id, payload_json, updated_at)
          SELECT 'default', payload_json, updated_at FROM session_state LIMIT 1;
          DROP TABLE session_state;
          ALTER TABLE session_state_v3 RENAME TO session_state;
        `);
      }

      // 8. daily_mix_cache: composite PK (profile_id, date_key)
      const mixCols = getColumnNames(sqlite, 'daily_mix_cache');
      if (!mixCols.has('profile_id')) {
        sqlite.exec(`
          CREATE TABLE daily_mix_cache_v3 (
            profile_id TEXT NOT NULL DEFAULT 'default' REFERENCES profiles(id) ON DELETE CASCADE,
            date_key TEXT NOT NULL,
            subtitle TEXT NOT NULL,
            seed_artists_json TEXT NOT NULL DEFAULT '[]',
            tracks_json TEXT NOT NULL DEFAULT '[]',
            generated_at TEXT NOT NULL DEFAULT (datetime('now')),
            PRIMARY KEY (profile_id, date_key)
          );
          INSERT INTO daily_mix_cache_v3 (
            profile_id, date_key, subtitle, seed_artists_json, tracks_json, generated_at
          )
          SELECT 'default', date_key, subtitle, seed_artists_json, tracks_json, generated_at
          FROM daily_mix_cache;
          DROP TABLE daily_mix_cache;
          ALTER TABLE daily_mix_cache_v3 RENAME TO daily_mix_cache;
        `);
      }

      // 9. track_volumes: composite PK (profile_id, track_identifier)
      const volCols = getColumnNames(sqlite, 'track_volumes');
      if (!volCols.has('profile_id')) {
        sqlite.exec(`
          CREATE TABLE track_volumes_v3 (
            profile_id TEXT NOT NULL DEFAULT 'default' REFERENCES profiles(id) ON DELETE CASCADE,
            track_identifier TEXT NOT NULL,
            volume INTEGER NOT NULL,
            updated_at TEXT NOT NULL DEFAULT (datetime('now')),
            PRIMARY KEY (profile_id, track_identifier)
          );
          INSERT INTO track_volumes_v3 (profile_id, track_identifier, volume, updated_at)
          SELECT 'default', track_identifier, volume, updated_at FROM track_volumes;
          DROP TABLE track_volumes;
          ALTER TABLE track_volumes_v3 RENAME TO track_volumes;
        `);
      }

      // 10. Per-profile search_history & profile_preferences tables
      sqlite.exec(`
        CREATE TABLE IF NOT EXISTS search_history (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          profile_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
          query TEXT NOT NULL,
          source TEXT NOT NULL DEFAULT 'all',
          searched_at TEXT NOT NULL DEFAULT (datetime('now'))
        );
        CREATE INDEX IF NOT EXISTS idx_search_history_profile_recent
          ON search_history (profile_id, searched_at DESC);

        CREATE TABLE IF NOT EXISTS profile_preferences (
          profile_id TEXT PRIMARY KEY REFERENCES profiles(id) ON DELETE CASCADE,
          payload_json TEXT NOT NULL,
          updated_at TEXT NOT NULL DEFAULT (datetime('now'))
        );
      `);
    },

    down(sqlite) {
      sqlite.exec(`
        DROP INDEX IF EXISTS idx_search_history_profile_recent;
        DROP TABLE IF EXISTS search_history;
        DROP TABLE IF EXISTS profile_preferences;
      `);

      // Restore track_volumes (keeping default profile rows)
      const volCols = getColumnNames(sqlite, 'track_volumes');
      if (volCols.has('profile_id')) {
        sqlite.exec(`
          CREATE TABLE track_volumes_v2 (
            track_identifier TEXT PRIMARY KEY,
            volume INTEGER NOT NULL,
            updated_at TEXT NOT NULL DEFAULT (datetime('now'))
          );
          INSERT OR REPLACE INTO track_volumes_v2 (track_identifier, volume, updated_at)
          SELECT track_identifier, volume, updated_at FROM track_volumes WHERE profile_id = 'default';
          DROP TABLE track_volumes;
          ALTER TABLE track_volumes_v2 RENAME TO track_volumes;
        `);
      }

      // Restore daily_mix_cache
      const mixCols = getColumnNames(sqlite, 'daily_mix_cache');
      if (mixCols.has('profile_id')) {
        sqlite.exec(`
          CREATE TABLE daily_mix_cache_v2 (
            date_key TEXT PRIMARY KEY,
            subtitle TEXT NOT NULL,
            seed_artists_json TEXT NOT NULL DEFAULT '[]',
            tracks_json TEXT NOT NULL DEFAULT '[]',
            generated_at TEXT NOT NULL DEFAULT (datetime('now'))
          );
          INSERT OR REPLACE INTO daily_mix_cache_v2 (date_key, subtitle, seed_artists_json, tracks_json, generated_at)
          SELECT date_key, subtitle, seed_artists_json, tracks_json, generated_at
          FROM daily_mix_cache WHERE profile_id = 'default';
          DROP TABLE daily_mix_cache;
          ALTER TABLE daily_mix_cache_v2 RENAME TO daily_mix_cache;
        `);
      }

      // Restore session_state
      const sesCols = getColumnNames(sqlite, 'session_state');
      if (sesCols.has('profile_id')) {
        sqlite.exec(`
          CREATE TABLE session_state_v2 (
            id INTEGER PRIMARY KEY CHECK (id = 1),
            payload_json TEXT NOT NULL,
            updated_at TEXT NOT NULL DEFAULT (datetime('now'))
          );
          INSERT OR REPLACE INTO session_state_v2 (id, payload_json, updated_at)
          SELECT 1, payload_json, updated_at FROM session_state WHERE profile_id = 'default' LIMIT 1;
          DROP TABLE session_state;
          ALTER TABLE session_state_v2 RENAME TO session_state;
        `);
      }

      // Restore dismissed_tracks
      const disCols = getColumnNames(sqlite, 'dismissed_tracks');
      if (disCols.has('profile_id')) {
        sqlite.exec(`
          DROP INDEX IF EXISTS idx_dismissed_profile;
          CREATE TABLE dismissed_tracks_v2 (
            track_identifier TEXT PRIMARY KEY,
            dismissed_at TEXT NOT NULL DEFAULT (datetime('now'))
          );
          INSERT OR REPLACE INTO dismissed_tracks_v2 (track_identifier, dismissed_at)
          SELECT track_identifier, dismissed_at FROM dismissed_tracks WHERE profile_id = 'default';
          DROP TABLE dismissed_tracks;
          ALTER TABLE dismissed_tracks_v2 RENAME TO dismissed_tracks;
        `);
      }

      // Restore eq_presets
      const eqCols = getColumnNames(sqlite, 'eq_presets');
      if (eqCols.has('profile_id')) {
        sqlite.exec(`
          DROP INDEX IF EXISTS idx_eq_presets_builtin_name;
          DROP INDEX IF EXISTS idx_eq_presets_profile_name;
          CREATE TABLE eq_presets_v2 (
            name TEXT PRIMARY KEY COLLATE NOCASE,
            bands_json TEXT NOT NULL,
            is_builtin INTEGER NOT NULL DEFAULT 0,
            updated_at TEXT NOT NULL DEFAULT (datetime('now'))
          );
          INSERT OR REPLACE INTO eq_presets_v2 (name, bands_json, is_builtin, updated_at)
          SELECT name, bands_json, is_builtin, updated_at
          FROM eq_presets WHERE is_builtin = 1 OR profile_id = 'default';
          DROP TABLE eq_presets;
          ALTER TABLE eq_presets_v2 RENAME TO eq_presets;
        `);
      }

      // Restore playlists
      const plCols = getColumnNames(sqlite, 'playlists');
      if (plCols.has('profile_id')) {
        sqlite.exec(`
          DROP INDEX IF EXISTS idx_playlists_profile_updated;
          DELETE FROM playlist_tracks WHERE playlist_id IN (SELECT id FROM playlists WHERE profile_id != 'default');
          CREATE TABLE playlists_v2 (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL UNIQUE COLLATE NOCASE,
            description TEXT,
            cover_url TEXT,
            source_url TEXT,
            created_at TEXT NOT NULL DEFAULT (datetime('now')),
            updated_at TEXT NOT NULL DEFAULT (datetime('now'))
          );
          INSERT OR REPLACE INTO playlists_v2 (id, name, description, cover_url, source_url, created_at, updated_at)
          SELECT id, name, description, cover_url, source_url, created_at, updated_at
          FROM playlists WHERE profile_id = 'default';
          DROP TABLE playlists;
          ALTER TABLE playlists_v2 RENAME TO playlists;
        `);
      }

      // Restore favorites
      const favCols = getColumnNames(sqlite, 'favorites');
      if (favCols.has('profile_id')) {
        sqlite.exec(`
          DROP INDEX IF EXISTS idx_favorites_profile_favorited;
          CREATE TABLE favorites_v2 (
            track_identifier TEXT PRIMARY KEY,
            track_encoded TEXT NOT NULL,
            title TEXT NOT NULL,
            author TEXT NOT NULL,
            duration_ms INTEGER NOT NULL DEFAULT 0,
            uri TEXT,
            artwork_url TEXT,
            source TEXT NOT NULL,
            local_path TEXT,
            favorited_at TEXT NOT NULL DEFAULT (datetime('now'))
          );
          INSERT OR REPLACE INTO favorites_v2 (
            track_identifier, track_encoded, title, author, duration_ms,
            uri, artwork_url, source, local_path, favorited_at
          )
          SELECT
            track_identifier, track_encoded, title, author, duration_ms,
            uri, artwork_url, source, local_path, favorited_at
          FROM favorites WHERE profile_id = 'default';
          DROP TABLE favorites;
          ALTER TABLE favorites_v2 RENAME TO favorites;
          CREATE INDEX IF NOT EXISTS idx_favorites_favorited_at ON favorites (favorited_at DESC);
        `);
      }

      // Restore listening_history
      const histCols = getColumnNames(sqlite, 'listening_history');
      if (histCols.has('profile_id')) {
        sqlite.exec(`
          DELETE FROM listening_history WHERE profile_id != 'default';
          DROP INDEX IF EXISTS idx_history_profile_played;
          DROP INDEX IF EXISTS idx_history_profile_counted;
          DROP INDEX IF EXISTS idx_history_play_session;
          ALTER TABLE listening_history DROP COLUMN profile_id;
          CREATE UNIQUE INDEX IF NOT EXISTS idx_history_play_session
            ON listening_history (play_session_id)
            WHERE play_session_id IS NOT NULL;
        `);
      }

      sqlite.exec(`DELETE FROM app_settings WHERE key = 'active_profile_id';`);
      sqlite.exec(`DROP TABLE IF EXISTS profiles;`);
    },
  },
];

export function getAppliedMigrationVersions(sqlite: Database.Database): Set<number> {
  ensureMigrationsTable(sqlite);
  const rows = sqlite
    .prepare<[], { version: number }>('SELECT version FROM schema_migrations ORDER BY version ASC')
    .all();
  return new Set(rows.map((r) => r.version));
}

export function runMigrations(
  sqlite: Database.Database,
  dbPath: string,
): MigrationRunResult {
  ensureMigrationsTable(sqlite);
  const applied = getAppliedMigrationVersions(sqlite);
  const pending = MIGRATIONS.filter((m) => !applied.has(m.version));

  if (pending.length === 0) {
    const currentVersion = applied.size > 0 ? Math.max(...applied) : 0;
    return { appliedVersions: [], currentVersion, backupPath: null };
  }

  const targetVersion = pending[pending.length - 1].version;
  const backupPath = createPreMigrationBackup(sqlite, dbPath, targetVersion);
  const appliedVersions: number[] = [];

  for (const migration of pending) {
    sqlite.pragma('foreign_keys = OFF');
    try {
      const runOne = sqlite.transaction(() => {
        migration.up(sqlite);
        sqlite
          .prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)')
          .run(migration.version, migration.name, new Date().toISOString());
      });
      runOne();
    } finally {
      sqlite.pragma('foreign_keys = ON');
    }
    const fkErrors = sqlite.pragma('foreign_key_check') as unknown[];
    if (fkErrors.length > 0) {
      throw new Error(
        `Foreign key integrity check failed after migration v${migration.version}: ${JSON.stringify(fkErrors)}`,
      );
    }
    appliedVersions.push(migration.version);
    log.info(`Applied migration v${migration.version}: ${migration.name}`);
  }

  return {
    appliedVersions,
    currentVersion: targetVersion,
    backupPath,
  };
}

export function rollbackMigration(
  sqlite: Database.Database,
  targetVersion: number,
): number[] {
  ensureMigrationsTable(sqlite);
  const applied = getAppliedMigrationVersions(sqlite);
  const toRollback = [...MIGRATIONS]
    .filter((m) => applied.has(m.version) && m.version > targetVersion)
    .sort((a, b) => b.version - a.version);

  const rolledBack: number[] = [];
  for (const migration of toRollback) {
    sqlite.pragma('foreign_keys = OFF');
    try {
      const undoOne = sqlite.transaction(() => {
        migration.down(sqlite);
        sqlite.prepare('DELETE FROM schema_migrations WHERE version = ?').run(migration.version);
      });
      undoOne();
    } finally {
      sqlite.pragma('foreign_keys = ON');
    }
    rolledBack.push(migration.version);
    log.info(`Rolled back migration v${migration.version}: ${migration.name}`);
  }

  return rolledBack;
}
