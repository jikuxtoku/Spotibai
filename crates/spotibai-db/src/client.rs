use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use chrono::Utc;
use parking_lot::Mutex;
use rusqlite::{params, Connection};
use spotibai_core::{BUILTIN_EQ_PRESETS, BUILTIN_EQ_PRESET_NAMES, DEFAULT_VOLUME, preset_bands_vec};
use crate::error::DbResult;
use crate::migrations::{run_migrations, MigrationRunResult};

pub const BASE_SCHEMA_SQL: &str = r#"
CREATE TABLE IF NOT EXISTS listening_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  guild_id TEXT,
  track_identifier TEXT NOT NULL,
  track_encoded TEXT NOT NULL,
  title TEXT NOT NULL,
  author TEXT NOT NULL,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  uri TEXT,
  artwork_url TEXT,
  source TEXT NOT NULL,
  local_path TEXT,
  requester_id TEXT,
  requester_name TEXT,
  requester_origin TEXT NOT NULL DEFAULT 'app',
  played_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_history_played_at ON listening_history (played_at DESC);
CREATE INDEX IF NOT EXISTS idx_history_identifier_played_at ON listening_history (track_identifier, played_at DESC);
CREATE INDEX IF NOT EXISTS idx_history_author ON listening_history (author);

CREATE TABLE IF NOT EXISTS favorites (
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
CREATE INDEX IF NOT EXISTS idx_favorites_favorited_at ON favorites (favorited_at DESC);

CREATE TABLE IF NOT EXISTS playlists (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE COLLATE NOCASE,
  description TEXT,
  cover_url TEXT,
  source_url TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS playlist_tracks (
  id TEXT PRIMARY KEY,
  playlist_id TEXT NOT NULL REFERENCES playlists(id) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  track_identifier TEXT NOT NULL,
  track_encoded TEXT NOT NULL,
  title TEXT NOT NULL,
  author TEXT NOT NULL,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  uri TEXT,
  artwork_url TEXT,
  source TEXT NOT NULL,
  local_path TEXT,
  added_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_playlist_tracks_order ON playlist_tracks (playlist_id, position ASC);

CREATE TABLE IF NOT EXISTS eq_presets (
  name TEXT PRIMARY KEY COLLATE NOCASE,
  bands_json TEXT NOT NULL,
  is_builtin INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS guild_settings (
  guild_id TEXT PRIMARY KEY,
  volume INTEGER NOT NULL DEFAULT 80,
  loop_mode TEXT NOT NULL DEFAULT 'off',
  autoplay INTEGER NOT NULL DEFAULT 1,
  stay_247 INTEGER NOT NULL DEFAULT 0,
  eq_preset TEXT NOT NULL DEFAULT 'flat',
  eq_bands_json TEXT,
  active_filters_json TEXT NOT NULL DEFAULT '[]',
  last_voice_channel_id TEXT,
  last_text_channel_id TEXT,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS app_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS queue_snapshots (
  guild_id TEXT PRIMARY KEY,
  voice_channel_id TEXT,
  text_channel_id TEXT,
  current_track_json TEXT,
  upcoming_json TEXT NOT NULL DEFAULT '[]',
  previous_json TEXT NOT NULL DEFAULT '[]',
  position_ms INTEGER NOT NULL DEFAULT 0,
  loop_mode TEXT NOT NULL DEFAULT 'off',
  volume INTEGER NOT NULL DEFAULT 80,
  filters_json TEXT,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS track_volumes (
  track_identifier TEXT PRIMARY KEY,
  volume INTEGER NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS daily_mix_cache (
  date_key TEXT PRIMARY KEY,
  subtitle TEXT NOT NULL,
  seed_artists_json TEXT NOT NULL DEFAULT '[]',
  tracks_json TEXT NOT NULL DEFAULT '[]',
  generated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS local_cache (
  cache_key TEXT PRIMARY KEY,
  namespace TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  size_bytes INTEGER NOT NULL DEFAULT 0,
  expires_at INTEGER NOT NULL,
  last_accessed_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_local_cache_ns_access ON local_cache (namespace, last_accessed_at ASC);
CREATE INDEX IF NOT EXISTS idx_local_cache_expires ON local_cache (expires_at ASC);
"#;

#[derive(Clone)]
pub struct Database {
    conn: Arc<Mutex<Connection>>,
    pub db_path: PathBuf,
}

impl Database {
    pub fn open(db_path: impl AsRef<Path>, default_music_dir: &str) -> DbResult<(Self, MigrationRunResult)> {
        let path = db_path.as_ref().to_path_buf();
        let mut conn = if path.as_os_str() == ":memory:" {
            Connection::open_in_memory()?
        } else {
            if let Some(parent) = path.parent() {
                fs::create_dir_all(parent)?;
            }
            Connection::open(&path)?
        };

        conn.execute_batch(
            "PRAGMA journal_mode = WAL;
             PRAGMA foreign_keys = ON;
             PRAGMA synchronous = NORMAL;
             PRAGMA busy_timeout = 5000;
             PRAGMA cache_size = -2000;",
        )?;

        conn.execute_batch(BASE_SCHEMA_SQL)?;
        let migration_result = run_migrations(&mut conn, &path)?;
        seed_defaults(&mut conn, default_music_dir)?;

        Ok((
            Self {
                conn: Arc::new(Mutex::new(conn)),
                db_path: path,
            },
            migration_result,
        ))
    }

    pub fn open_in_memory(default_music_dir: &str) -> DbResult<Self> {
        let (db, _) = Self::open(":memory:", default_music_dir)?;
        Ok(db)
    }

    pub fn with_conn<T>(&self, f: impl FnOnce(&Connection) -> DbResult<T>) -> DbResult<T> {
        let guard = self.conn.lock();
        f(&guard)
    }

    pub fn with_conn_mut<T>(&self, f: impl FnOnce(&mut Connection) -> DbResult<T>) -> DbResult<T> {
        let mut guard = self.conn.lock();
        f(&mut guard)
    }

    pub fn enable_mmap(&self, bytes: u64) -> DbResult<()> {
        self.with_conn(|c| {
            c.execute_batch(&format!("PRAGMA mmap_size = {bytes};"))?;
            Ok(())
        })
    }

    pub fn shrink_memory(&self) {
        let _ = self.with_conn(|c| {
            c.execute_batch("PRAGMA shrink_memory;")?;
            Ok(())
        });
    }

    pub fn active_profile_id(&self) -> String {
        self.with_conn(|c| {
            let id: Option<String> = c
                .query_row(
                    "SELECT value FROM app_settings WHERE key = 'active_profile_id'",
                    [],
                    |r| r.get(0),
                )
                .ok();
            if let Some(pid) = id {
                let exists: bool = c
                    .query_row("SELECT EXISTS(SELECT 1 FROM profiles WHERE id = ?)", params![pid], |r| r.get(0))
                    .unwrap_or(false);
                if exists {
                    return Ok(pid);
                }
            }
            let fallback: Option<String> = c
                .query_row(
                    "SELECT id FROM profiles ORDER BY last_used_at DESC, created_at ASC LIMIT 1",
                    [],
                    |r| r.get(0),
                )
                .ok();
            Ok(fallback.unwrap_or_else(|| "default".to_string()))
        })
        .unwrap_or_else(|_| "default".to_string())
    }
}

pub fn seed_defaults(conn: &mut Connection, default_music_dir: &str) -> DbResult<()> {
    let tx = conn.transaction()?;
    let now = Utc::now().to_rfc3339();

    // Remove obsolete built-in presets not in the 16 audiophile presets
    let placeholders = BUILTIN_EQ_PRESET_NAMES.iter().map(|_| "?").collect::<Vec<_>>().join(",");
    let delete_sql = format!(
        "DELETE FROM eq_presets WHERE is_builtin = 1 AND LOWER(name) NOT IN ({placeholders})"
    );
    let mut del_stmt = tx.prepare(&delete_sql)?;
    let params_vec: Vec<&dyn rusqlite::ToSql> = BUILTIN_EQ_PRESET_NAMES
        .iter()
        .map(|s| s as &dyn rusqlite::ToSql)
        .collect();
    del_stmt.execute(params_vec.as_slice())?;
    drop(del_stmt);

    // Upsert all 16 built-in presets
    {
        let mut stmt = tx.prepare(
            "INSERT INTO eq_presets (id, profile_id, name, bands_json, is_builtin, updated_at)
             VALUES (?, NULL, ?, ?, 1, ?)
             ON CONFLICT(id) DO UPDATE SET bands_json = excluded.bands_json, is_builtin = 1, updated_at = excluded.updated_at",
        )?;
        for preset in &BUILTIN_EQ_PRESETS {
            let id = format!("builtin:{}", preset.id);
            let json = serde_json::to_string(&preset_bands_vec(preset))?;
            stmt.execute(params![id, preset.id, json, now])?;
        }
    }

    // Seed default app_settings
    for (k, v) in [
        ("schema_version", "1"),
        ("music_dir", default_music_dir),
        ("default_volume", &DEFAULT_VOLUME.to_string()),
    ] {
        tx.execute(
            "INSERT OR IGNORE INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)",
            params![k, v, now],
        )?;
    }

    tx.commit()?;
    Ok(())
}
