use std::collections::HashSet;
use std::fs;
use std::path::Path;
use chrono::Utc;
use rusqlite::{params, Connection};
use tracing::{info, warn};
use crate::error::{DbError, DbResult};

#[derive(Debug, Clone)]
pub struct MigrationRunResult {
    pub applied_versions: Vec<u32>,
    pub current_version: u32,
    pub backup_path: Option<String>,
}

fn get_column_names(conn: &Connection, table: &str) -> DbResult<HashSet<String>> {
    let mut stmt = conn.prepare(&format!("PRAGMA table_info({table})"))?;
    let rows = stmt.query_map([], |row| row.get::<_, String>(1))?;
    let mut set = HashSet::new();
    for r in rows {
        set.insert(r?);
    }
    Ok(set)
}

fn ensure_migrations_table(conn: &Connection) -> DbResult<()> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS schema_migrations (
          version INTEGER PRIMARY KEY,
          name TEXT NOT NULL,
          applied_at TEXT NOT NULL DEFAULT (datetime('now'))
        );",
    )?;
    Ok(())
}

fn create_pre_migration_backup(
    conn: &Connection,
    db_path: &Path,
    target_version: u32,
) -> DbResult<Option<String>> {
    if db_path.as_os_str() == ":memory:" || !db_path.exists() {
        return Ok(None);
    }
    if let Err(err) = conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);") {
        warn!("WAL checkpoint before backup failed (continuing): {err}");
    }
    let parent = db_path.parent().unwrap_or_else(|| Path::new("."));
    let backup_dir = parent.join("backups");
    fs::create_dir_all(&backup_dir)?;
    let stamp = Utc::now().format("%Y-%m-%dT%H-%M-%S-%3fZ");
    let backup_path = backup_dir.join(format!("kaijin-pre-v{target_version}-{stamp}.db"));
    fs::copy(db_path, &backup_path)?;
    let path_str = backup_path.to_string_lossy().to_string();
    info!("Created pre-migration database backup: {path_str}");
    Ok(Some(path_str))
}

pub fn get_applied_versions(conn: &Connection) -> DbResult<HashSet<u32>> {
    ensure_migrations_table(conn)?;
    let mut stmt = conn.prepare("SELECT version FROM schema_migrations ORDER BY version ASC")?;
    let rows = stmt.query_map([], |row| row.get::<_, u32>(0))?;
    let mut set = HashSet::new();
    for r in rows {
        set.insert(r?);
    }
    Ok(set)
}

const MIGRATION_NAMES: &[(u32, &str)] = &[
    (1, "001_accurate_listening_stats_and_features"),
    (2, "002_spotify_mirror_cache"),
    (3, "003_multi_user_profiles"),
];

fn up_v1(conn: &Connection) -> DbResult<()> {
    let cols = get_column_names(conn, "listening_history")?;
    if !cols.contains("listened_ms") {
        conn.execute_batch("ALTER TABLE listening_history ADD COLUMN listened_ms INTEGER NOT NULL DEFAULT 0;")?;
    }
    if !cols.contains("counted_play") {
        conn.execute_batch("ALTER TABLE listening_history ADD COLUMN counted_play INTEGER NOT NULL DEFAULT 0;")?;
    }
    if !cols.contains("play_session_id") {
        conn.execute_batch("ALTER TABLE listening_history ADD COLUMN play_session_id TEXT;")?;
    }
    if !cols.contains("is_legacy") {
        conn.execute_batch("ALTER TABLE listening_history ADD COLUMN is_legacy INTEGER NOT NULL DEFAULT 0;")?;
    }
    conn.execute_batch(
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_history_play_session
           ON listening_history (play_session_id)
           WHERE play_session_id IS NOT NULL;
         CREATE TABLE IF NOT EXISTS legacy_stats_backup (
           id INTEGER PRIMARY KEY AUTOINCREMENT,
           backed_up_at TEXT NOT NULL DEFAULT (datetime('now')),
           legacy_row_count INTEGER NOT NULL,
           legacy_total_duration_ms INTEGER NOT NULL,
           legacy_unique_tracks INTEGER NOT NULL
         );",
    )?;

    let (row_count, total_dur, unique_tracks): (i64, i64, i64) = conn.query_row(
        "SELECT COUNT(*), COALESCE(SUM(duration_ms), 0), COUNT(DISTINCT track_identifier)
         FROM listening_history
         WHERE play_session_id IS NULL AND is_legacy = 0",
        [],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
    )?;
    if row_count > 0 {
        conn.execute(
            "INSERT INTO legacy_stats_backup (backed_up_at, legacy_row_count, legacy_total_duration_ms, legacy_unique_tracks)
             VALUES (?, ?, ?, ?)",
            params![Utc::now().to_rfc3339(), row_count, total_dur, unique_tracks],
        )?;
        conn.execute_batch(
            "UPDATE listening_history
             SET is_legacy = 1, listened_ms = 0, counted_play = 0
             WHERE play_session_id IS NULL AND is_legacy = 0;",
        )?;
    }

    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS dismissed_tracks (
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
         );",
    )?;
    Ok(())
}

fn down_v1(conn: &Connection) -> DbResult<()> {
    conn.execute_batch(
        "DROP INDEX IF EXISTS idx_history_play_session;
         DROP TABLE IF EXISTS artist_cache;
         DROP TABLE IF EXISTS session_state;
         DROP TABLE IF EXISTS dismissed_tracks;
         DROP TABLE IF EXISTS legacy_stats_backup;",
    )?;
    let cols = get_column_names(conn, "listening_history")?;
    if cols.contains("is_legacy") {
        conn.execute_batch("UPDATE listening_history SET is_legacy = 0 WHERE is_legacy = 1;")?;
    }
    for col in ["listened_ms", "counted_play", "play_session_id", "is_legacy"] {
        if cols.contains(col) {
            conn.execute_batch(&format!("ALTER TABLE listening_history DROP COLUMN {col};"))?;
        }
    }
    Ok(())
}

fn up_v2(conn: &Connection) -> DbResult<()> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS spotify_mirror_cache (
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
           ON spotify_mirror_cache (isrc) WHERE isrc IS NOT NULL;
         CREATE INDEX IF NOT EXISTS idx_spotify_mirror_expires
           ON spotify_mirror_cache (expires_at ASC);",
    )?;
    Ok(())
}

fn down_v2(conn: &Connection) -> DbResult<()> {
    conn.execute_batch(
        "DROP INDEX IF EXISTS idx_spotify_mirror_expires;
         DROP INDEX IF EXISTS idx_spotify_mirror_isrc;
         DROP TABLE IF EXISTS spotify_mirror_cache;",
    )?;
    Ok(())
}

fn up_v3(conn: &Connection) -> DbResult<()> {
    let now = Utc::now().to_rfc3339();
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS profiles (
           id TEXT PRIMARY KEY,
           name TEXT NOT NULL,
           avatar_path TEXT,
           avatar_color TEXT NOT NULL DEFAULT '#38BDF8',
           created_at TEXT NOT NULL DEFAULT (datetime('now')),
           last_used_at TEXT NOT NULL DEFAULT (datetime('now'))
         );",
    )?;
    conn.execute(
        "INSERT OR IGNORE INTO profiles (id, name, avatar_path, avatar_color, created_at, last_used_at)
         VALUES ('default', 'Default', NULL, '#38BDF8', ?, ?)",
        params![now, now],
    )?;
    conn.execute(
        "INSERT OR IGNORE INTO app_settings (key, value, updated_at)
         VALUES ('active_profile_id', 'default', ?)",
        params![now],
    )?;

    let hist_cols = get_column_names(conn, "listening_history")?;
    if !hist_cols.contains("profile_id") {
        conn.execute_batch(
            "ALTER TABLE listening_history
             ADD COLUMN profile_id TEXT NOT NULL DEFAULT 'default' REFERENCES profiles(id) ON DELETE CASCADE;",
        )?;
    }
    conn.execute_batch(
        "DROP INDEX IF EXISTS idx_history_play_session;
         CREATE UNIQUE INDEX IF NOT EXISTS idx_history_play_session
           ON listening_history (profile_id, play_session_id) WHERE play_session_id IS NOT NULL;
         CREATE INDEX IF NOT EXISTS idx_history_profile_played
           ON listening_history (profile_id, played_at DESC);
         CREATE INDEX IF NOT EXISTS idx_history_profile_counted
           ON listening_history (profile_id, counted_play, id DESC);",
    )?;

    if !get_column_names(conn, "favorites")?.contains("profile_id") {
        conn.execute_batch(
            "CREATE TABLE favorites_v3 (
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
             INSERT INTO favorites_v3 (profile_id, track_identifier, track_encoded, title, author, duration_ms, uri, artwork_url, source, local_path, favorited_at)
             SELECT 'default', track_identifier, track_encoded, title, author, duration_ms, uri, artwork_url, source, local_path, favorited_at FROM favorites;
             DROP TABLE favorites;
             ALTER TABLE favorites_v3 RENAME TO favorites;
             CREATE INDEX IF NOT EXISTS idx_favorites_profile_favorited ON favorites (profile_id, favorited_at DESC);",
        )?;
    }

    if !get_column_names(conn, "playlists")?.contains("profile_id") {
        conn.execute_batch(
            "CREATE TABLE playlists_v3 (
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
             INSERT INTO playlists_v3 (id, profile_id, name, description, cover_url, source_url, created_at, updated_at)
             SELECT id, 'default', name, description, cover_url, source_url, created_at, updated_at FROM playlists;
             DROP TABLE playlists;
             ALTER TABLE playlists_v3 RENAME TO playlists;
             CREATE INDEX IF NOT EXISTS idx_playlists_profile_updated ON playlists (profile_id, updated_at DESC);",
        )?;
    }

    if !get_column_names(conn, "eq_presets")?.contains("profile_id") {
        conn.execute_batch(
            "CREATE TABLE eq_presets_v3 (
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
               name, bands_json, is_builtin, updated_at FROM eq_presets;
             DROP TABLE eq_presets;
             ALTER TABLE eq_presets_v3 RENAME TO eq_presets;
             CREATE UNIQUE INDEX IF NOT EXISTS idx_eq_presets_builtin_name ON eq_presets (name COLLATE NOCASE) WHERE is_builtin = 1;
             CREATE UNIQUE INDEX IF NOT EXISTS idx_eq_presets_profile_name ON eq_presets (profile_id, name COLLATE NOCASE) WHERE profile_id IS NOT NULL;",
        )?;
    }

    if !get_column_names(conn, "dismissed_tracks")?.contains("profile_id") {
        conn.execute_batch(
            "CREATE TABLE dismissed_tracks_v3 (
               profile_id TEXT NOT NULL DEFAULT 'default' REFERENCES profiles(id) ON DELETE CASCADE,
               track_identifier TEXT NOT NULL,
               dismissed_at TEXT NOT NULL DEFAULT (datetime('now')),
               PRIMARY KEY (profile_id, track_identifier)
             );
             INSERT INTO dismissed_tracks_v3 (profile_id, track_identifier, dismissed_at)
             SELECT 'default', track_identifier, dismissed_at FROM dismissed_tracks;
             DROP TABLE dismissed_tracks;
             ALTER TABLE dismissed_tracks_v3 RENAME TO dismissed_tracks;
             CREATE INDEX IF NOT EXISTS idx_dismissed_profile ON dismissed_tracks (profile_id);",
        )?;
    }

    if !get_column_names(conn, "session_state")?.contains("profile_id") {
        conn.execute_batch(
            "CREATE TABLE session_state_v3 (
               profile_id TEXT PRIMARY KEY REFERENCES profiles(id) ON DELETE CASCADE,
               payload_json TEXT NOT NULL,
               updated_at TEXT NOT NULL DEFAULT (datetime('now'))
             );
             INSERT OR REPLACE INTO session_state_v3 (profile_id, payload_json, updated_at)
             SELECT 'default', payload_json, updated_at FROM session_state LIMIT 1;
             DROP TABLE session_state;
             ALTER TABLE session_state_v3 RENAME TO session_state;",
        )?;
    }

    if !get_column_names(conn, "daily_mix_cache")?.contains("profile_id") {
        conn.execute_batch(
            "CREATE TABLE daily_mix_cache_v3 (
               profile_id TEXT NOT NULL DEFAULT 'default' REFERENCES profiles(id) ON DELETE CASCADE,
               date_key TEXT NOT NULL,
               subtitle TEXT NOT NULL,
               seed_artists_json TEXT NOT NULL DEFAULT '[]',
               tracks_json TEXT NOT NULL DEFAULT '[]',
               generated_at TEXT NOT NULL DEFAULT (datetime('now')),
               PRIMARY KEY (profile_id, date_key)
             );
             INSERT INTO daily_mix_cache_v3 (profile_id, date_key, subtitle, seed_artists_json, tracks_json, generated_at)
             SELECT 'default', date_key, subtitle, seed_artists_json, tracks_json, generated_at FROM daily_mix_cache;
             DROP TABLE daily_mix_cache;
             ALTER TABLE daily_mix_cache_v3 RENAME TO daily_mix_cache;",
        )?;
    }

    if !get_column_names(conn, "track_volumes")?.contains("profile_id") {
        conn.execute_batch(
            "CREATE TABLE track_volumes_v3 (
               profile_id TEXT NOT NULL DEFAULT 'default' REFERENCES profiles(id) ON DELETE CASCADE,
               track_identifier TEXT NOT NULL,
               volume INTEGER NOT NULL,
               updated_at TEXT NOT NULL DEFAULT (datetime('now')),
               PRIMARY KEY (profile_id, track_identifier)
             );
             INSERT INTO track_volumes_v3 (profile_id, track_identifier, volume, updated_at)
             SELECT 'default', track_identifier, volume, updated_at FROM track_volumes;
             DROP TABLE track_volumes;
             ALTER TABLE track_volumes_v3 RENAME TO track_volumes;",
        )?;
    }

    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS search_history (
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
         );",
    )?;
    Ok(())
}

fn down_v3(conn: &Connection) -> DbResult<()> {
    conn.execute_batch(
        "DROP INDEX IF EXISTS idx_search_history_profile_recent;
         DROP TABLE IF EXISTS search_history;
         DROP TABLE IF EXISTS profile_preferences;",
    )?;

    if get_column_names(conn, "track_volumes")?.contains("profile_id") {
        conn.execute_batch(
            "CREATE TABLE track_volumes_v2 (
               track_identifier TEXT PRIMARY KEY,
               volume INTEGER NOT NULL,
               updated_at TEXT NOT NULL DEFAULT (datetime('now'))
             );
             INSERT OR REPLACE INTO track_volumes_v2 (track_identifier, volume, updated_at)
             SELECT track_identifier, volume, updated_at FROM track_volumes WHERE profile_id = 'default';
             DROP TABLE track_volumes;
             ALTER TABLE track_volumes_v2 RENAME TO track_volumes;",
        )?;
    }
    if get_column_names(conn, "daily_mix_cache")?.contains("profile_id") {
        conn.execute_batch(
            "CREATE TABLE daily_mix_cache_v2 (
               date_key TEXT PRIMARY KEY,
               subtitle TEXT NOT NULL,
               seed_artists_json TEXT NOT NULL DEFAULT '[]',
               tracks_json TEXT NOT NULL DEFAULT '[]',
               generated_at TEXT NOT NULL DEFAULT (datetime('now'))
             );
             INSERT OR REPLACE INTO daily_mix_cache_v2 (date_key, subtitle, seed_artists_json, tracks_json, generated_at)
             SELECT date_key, subtitle, seed_artists_json, tracks_json, generated_at FROM daily_mix_cache WHERE profile_id = 'default';
             DROP TABLE daily_mix_cache;
             ALTER TABLE daily_mix_cache_v2 RENAME TO daily_mix_cache;",
        )?;
    }
    if get_column_names(conn, "session_state")?.contains("profile_id") {
        conn.execute_batch(
            "CREATE TABLE session_state_v2 (
               id INTEGER PRIMARY KEY CHECK (id = 1),
               payload_json TEXT NOT NULL,
               updated_at TEXT NOT NULL DEFAULT (datetime('now'))
             );
             INSERT OR REPLACE INTO session_state_v2 (id, payload_json, updated_at)
             SELECT 1, payload_json, updated_at FROM session_state WHERE profile_id = 'default' LIMIT 1;
             DROP TABLE session_state;
             ALTER TABLE session_state_v2 RENAME TO session_state;",
        )?;
    }
    if get_column_names(conn, "dismissed_tracks")?.contains("profile_id") {
        conn.execute_batch(
            "DROP INDEX IF EXISTS idx_dismissed_profile;
             CREATE TABLE dismissed_tracks_v2 (
               track_identifier TEXT PRIMARY KEY,
               dismissed_at TEXT NOT NULL DEFAULT (datetime('now'))
             );
             INSERT OR REPLACE INTO dismissed_tracks_v2 (track_identifier, dismissed_at)
             SELECT track_identifier, dismissed_at FROM dismissed_tracks WHERE profile_id = 'default';
             DROP TABLE dismissed_tracks;
             ALTER TABLE dismissed_tracks_v2 RENAME TO dismissed_tracks;",
        )?;
    }
    if get_column_names(conn, "eq_presets")?.contains("profile_id") {
        conn.execute_batch(
            "DROP INDEX IF EXISTS idx_eq_presets_builtin_name;
             DROP INDEX IF EXISTS idx_eq_presets_profile_name;
             CREATE TABLE eq_presets_v2 (
               name TEXT PRIMARY KEY COLLATE NOCASE,
               bands_json TEXT NOT NULL,
               is_builtin INTEGER NOT NULL DEFAULT 0,
               updated_at TEXT NOT NULL DEFAULT (datetime('now'))
             );
             INSERT OR REPLACE INTO eq_presets_v2 (name, bands_json, is_builtin, updated_at)
             SELECT name, bands_json, is_builtin, updated_at FROM eq_presets WHERE is_builtin = 1 OR profile_id = 'default';
             DROP TABLE eq_presets;
             ALTER TABLE eq_presets_v2 RENAME TO eq_presets;",
        )?;
    }
    if get_column_names(conn, "playlists")?.contains("profile_id") {
        conn.execute_batch(
            "DROP INDEX IF EXISTS idx_playlists_profile_updated;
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
             SELECT id, name, description, cover_url, source_url, created_at, updated_at FROM playlists WHERE profile_id = 'default';
             DROP TABLE playlists;
             ALTER TABLE playlists_v2 RENAME TO playlists;",
        )?;
    }
    if get_column_names(conn, "favorites")?.contains("profile_id") {
        conn.execute_batch(
            "DROP INDEX IF EXISTS idx_favorites_profile_favorited;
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
             INSERT OR REPLACE INTO favorites_v2 (track_identifier, track_encoded, title, author, duration_ms, uri, artwork_url, source, local_path, favorited_at)
             SELECT track_identifier, track_encoded, title, author, duration_ms, uri, artwork_url, source, local_path, favorited_at FROM favorites WHERE profile_id = 'default';
             DROP TABLE favorites;
             ALTER TABLE favorites_v2 RENAME TO favorites;
             CREATE INDEX IF NOT EXISTS idx_favorites_favorited_at ON favorites (favorited_at DESC);",
        )?;
    }
    if get_column_names(conn, "listening_history")?.contains("profile_id") {
        conn.execute_batch(
            "DELETE FROM listening_history WHERE profile_id != 'default';
             DROP INDEX IF EXISTS idx_history_profile_played;
             DROP INDEX IF EXISTS idx_history_profile_counted;
             DROP INDEX IF EXISTS idx_history_play_session;
             ALTER TABLE listening_history DROP COLUMN profile_id;
             CREATE UNIQUE INDEX IF NOT EXISTS idx_history_play_session
               ON listening_history (play_session_id) WHERE play_session_id IS NOT NULL;",
        )?;
    }
    conn.execute_batch(
        "DELETE FROM app_settings WHERE key = 'active_profile_id';
         DROP TABLE IF EXISTS profiles;",
    )?;
    Ok(())
}

pub fn run_migrations(conn: &mut Connection, db_path: &Path) -> DbResult<MigrationRunResult> {
    ensure_migrations_table(conn)?;
    let applied = get_applied_versions(conn)?;
    let pending: Vec<(u32, &str)> = MIGRATION_NAMES
        .iter()
        .copied()
        .filter(|(v, _)| !applied.contains(v))
        .collect();

    if pending.is_empty() {
        let current = applied.into_iter().max().unwrap_or(0);
        return Ok(MigrationRunResult {
            applied_versions: Vec::new(),
            current_version: current,
            backup_path: None,
        });
    }

    let target = pending.last().unwrap().0;
    let backup_path = create_pre_migration_backup(conn, db_path, target)?;
    let mut applied_versions = Vec::with_capacity(pending.len());

    for (version, name) in pending {
        conn.execute_batch("PRAGMA foreign_keys = OFF;")?;
        let res = (|| -> DbResult<()> {
            let tx = conn.transaction()?;
            match version {
                1 => up_v1(&tx)?,
                2 => up_v2(&tx)?,
                3 => up_v3(&tx)?,
                _ => unreachable!(),
            }
            tx.execute(
                "INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)",
                params![version, name, Utc::now().to_rfc3339()],
            )?;
            tx.commit()?;
            Ok(())
        })();
        let _ = conn.execute_batch("PRAGMA foreign_keys = ON;");
        res?;

        let fk_errors: i64 = {
            let mut stmt = conn.prepare("PRAGMA foreign_key_check;")?;
            let count = stmt.query_map([], |_| Ok(()))?.count();
            count as i64
        };
        if fk_errors > 0 {
            return Err(DbError::Integrity(format!(
                "Foreign key check failed after migration v{version}: {fk_errors} violations"
            )));
        }
        info!("Applied migration v{version}: {name}");
        applied_versions.push(version);
    }

    Ok(MigrationRunResult {
        applied_versions,
        current_version: target,
        backup_path,
    })
}

pub fn rollback_migration(conn: &mut Connection, target_version: u32) -> DbResult<Vec<u32>> {
    ensure_migrations_table(conn)?;
    let applied = get_applied_versions(conn)?;
    let mut to_rollback: Vec<u32> = MIGRATION_NAMES
        .iter()
        .map(|(v, _)| *v)
        .filter(|v| applied.contains(v) && *v > target_version)
        .collect();
    to_rollback.sort_by(|a, b| b.cmp(a));

    let mut rolled = Vec::with_capacity(to_rollback.len());
    for version in to_rollback {
        conn.execute_batch("PRAGMA foreign_keys = OFF;")?;
        let res = (|| -> DbResult<()> {
            let tx = conn.transaction()?;
            match version {
                1 => down_v1(&tx)?,
                2 => down_v2(&tx)?,
                3 => down_v3(&tx)?,
                _ => unreachable!(),
            }
            tx.execute("DELETE FROM schema_migrations WHERE version = ?", params![version])?;
            tx.commit()?;
            Ok(())
        })();
        let _ = conn.execute_batch("PRAGMA foreign_keys = ON;");
        res?;
        info!("Rolled back migration v{version}");
        rolled.push(version);
    }
    Ok(rolled)
}
