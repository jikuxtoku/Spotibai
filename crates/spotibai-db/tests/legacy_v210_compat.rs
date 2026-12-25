use rusqlite::Connection;
use spotibai_core::{SearchSource, Track};
use spotibai_db::{Database, FavoritesRepo, HistoryRepo, PlaylistsRepo, ProfileRepo};
use tempfile::TempDir;

const LEGACY_BASE_SQL: &str = r#"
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
CREATE TABLE IF NOT EXISTS eq_presets (name TEXT PRIMARY KEY COLLATE NOCASE, bands_json TEXT NOT NULL, is_builtin INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL DEFAULT (datetime('now')));
CREATE TABLE IF NOT EXISTS guild_settings (guild_id TEXT PRIMARY KEY, volume INTEGER NOT NULL DEFAULT 80, loop_mode TEXT NOT NULL DEFAULT 'off', autoplay INTEGER NOT NULL DEFAULT 1, stay_247 INTEGER NOT NULL DEFAULT 0, eq_preset TEXT NOT NULL DEFAULT 'flat', eq_bands_json TEXT, active_filters_json TEXT NOT NULL DEFAULT '[]', last_voice_channel_id TEXT, last_text_channel_id TEXT, updated_at TEXT NOT NULL DEFAULT (datetime('now')));
CREATE TABLE IF NOT EXISTS app_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL DEFAULT (datetime('now')));
CREATE TABLE IF NOT EXISTS queue_snapshots (guild_id TEXT PRIMARY KEY, voice_channel_id TEXT, text_channel_id TEXT, current_track_json TEXT, upcoming_json TEXT NOT NULL DEFAULT '[]', previous_json TEXT NOT NULL DEFAULT '[]', position_ms INTEGER NOT NULL DEFAULT 0, loop_mode TEXT NOT NULL DEFAULT 'off', volume INTEGER NOT NULL DEFAULT 80, filters_json TEXT, updated_at TEXT NOT NULL DEFAULT (datetime('now')));
CREATE TABLE IF NOT EXISTS track_volumes (track_identifier TEXT PRIMARY KEY, volume INTEGER NOT NULL, updated_at TEXT NOT NULL DEFAULT (datetime('now')));
CREATE TABLE IF NOT EXISTS daily_mix_cache (date_key TEXT PRIMARY KEY, subtitle TEXT NOT NULL, seed_artists_json TEXT NOT NULL DEFAULT '[]', tracks_json TEXT NOT NULL DEFAULT '[]', generated_at TEXT NOT NULL DEFAULT (datetime('now')));
CREATE TABLE IF NOT EXISTS local_cache (cache_key TEXT PRIMARY KEY, namespace TEXT NOT NULL, payload_json TEXT NOT NULL, size_bytes INTEGER NOT NULL DEFAULT 0, expires_at INTEGER NOT NULL, last_accessed_at INTEGER NOT NULL);
"#;

#[test]
fn opens_real_v210_database_without_data_loss() {
    let dir = TempDir::new().unwrap();
    let db_path = dir.path().join("kaijin.db");

    {
        let conn = Connection::open(&db_path).unwrap();
        conn.execute_batch(LEGACY_BASE_SQL).unwrap();
        conn.execute_batch(
            r#"
            INSERT INTO favorites (track_identifier, track_encoded, title, author, duration_ms, source, favorited_at)
                VALUES ('dQw4w9WgXcQ', '', 'Legacy Bare YT Track', 'Classic Artist', 212000, 'ytmusic', '2026-12-05T00:00:00Z');
            INSERT INTO playlists (id, name, created_at, updated_at)
                VALUES ('pl-1', 'Roadtrip Classics', '2026-12-03T00:00:00Z', '2026-12-03T00:00:00Z');
            INSERT INTO playlist_tracks (id, playlist_id, position, track_identifier, track_encoded, title, author, duration_ms, source, added_at)
                VALUES ('pt-1', 'pl-1', 0, 'yt:dQw4w9WgXcQ', '', 'Legacy Bare YT Track', 'Classic Artist', 212000, 'ytmusic', '2026-12-03T00:00:00Z');
            INSERT INTO listening_history (track_identifier, track_encoded, title, author, duration_ms, source, requester_origin, played_at)
                VALUES ('dQw4w9WgXcQ', '', 'Legacy Bare YT Track', 'Classic Artist', 212000, 'ytmusic', 're-zero-local', '2026-12-06T00:00:00Z');
            "#,
        )
        .unwrap();
    }

    let (db, mig_res) = Database::open(&db_path, "C:\\Music").unwrap();
    assert_eq!(mig_res.current_version, 3, "expected migrations 001..003 applied");
    assert!(mig_res.backup_path.is_some(), "expected pre-migration backup in backups/");

    let profiles = ProfileRepo::new(db.clone()).list().unwrap();
    assert_eq!(profiles.len(), 1);
    assert_eq!(profiles[0].id, "default");

    let favs = FavoritesRepo::new(db.clone()).list().unwrap();
    assert_eq!(favs.len(), 1);
    assert!(FavoritesRepo::new(db.clone()).is_favorited("yt:dQw4w9WgXcQ").unwrap());

    let playlists = PlaylistsRepo::new(db.clone()).list_summaries().unwrap();
    assert_eq!(playlists.len(), 1);
    assert_eq!(playlists[0].name, "Roadtrip Classics");
    assert_eq!(playlists[0].track_count, 1);

    let alt = ProfileRepo::new(db.clone())
        .create("Alt Listener", Some("#F472B6"), None, None)
        .unwrap();
    ProfileRepo::new(db.clone()).set_active_profile_id(&alt.id).unwrap();
    assert_eq!(FavoritesRepo::new(db.clone()).list().unwrap().len(), 0);
    assert_eq!(PlaylistsRepo::new(db.clone()).list_summaries().unwrap().len(), 0);

    let t = Track {
        queue_item_id: None,
        encoded: String::new(),
        identifier: "yt:aaaaaaaaaaa".into(),
        title: "Alt Track".into(),
        author: "Other Artist".into(),
        duration_ms: 180_000.0,
        is_stream: false,
        is_seekable: true,
        uri: None,
        artwork_url: None,
        source: SearchSource::Ytmusic,
        local_path: None,
        isrc: None,
        album: None,
        artist_browse_id: None,
        requester: None,
        replay_gain_db: None,
        loudness_db: None,
    };
    let commit = spotibai_core::ListeningCommitRequest {
        play_session_id: "sess-alt-1".into(),
        track: t,
        delta_listened_ms: 120_000.0,
        total_listened_ms: 120_000.0,
        counted_play: true,
    };
    HistoryRepo::new(db.clone()).commit_listening_session(&commit).unwrap();
    assert_eq!(HistoryRepo::new(db.clone()).get_stats(10).unwrap().total_plays, 1);

    ProfileRepo::new(db.clone()).set_active_profile_id("default").unwrap();
    assert_eq!(FavoritesRepo::new(db.clone()).list().unwrap().len(), 1);
    assert_eq!(HistoryRepo::new(db.clone()).get_stats(10).unwrap().total_plays, 0);
}
