pub mod client;
pub mod error;
pub mod migrations;
pub mod repos;

pub use client::Database;
pub use error::{DbError, DbResult};
pub use migrations::{rollback_migration, run_migrations, MigrationRunResult};
pub use repos::*;

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::Connection;
    use spotibai_core::{ListeningCommitRequest, SearchSource, Track};
    use tempfile::tempdir;

    fn sample_track(id: &str, title: &str, author: &str, dur_ms: f64) -> Track {
        Track {
            queue_item_id: None,
            encoded: "enc".into(),
            identifier: id.into(),
            title: title.into(),
            author: author.into(),
            duration_ms: dur_ms,
            is_stream: false,
            is_seekable: true,
            uri: Some(format!("https://youtube.com/watch?v={id}")),
            artwork_url: None,
            source: SearchSource::Youtube,
            isrc: None,
            album: None,
            artist_browse_id: None,
            local_path: None,
            requester: None,
            loudness_db: None,
            replay_gain_db: None,
        }
    }

    #[test]
    fn opens_and_verifies_all_20_tables_and_16_eq_presets() {
        let db = Database::open_in_memory("C:/Music").unwrap();
        let tables: Vec<String> = db
            .with_conn(|c| {
                let mut stmt = c.prepare(
                    "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
                )?;
                let rows = stmt.query_map([], |r| r.get(0))?;
                rows.collect::<Result<Vec<_>, _>>().map_err(Into::into)
            })
            .unwrap();
        for expected in [
            "app_settings", "artist_cache", "daily_mix_cache", "dismissed_tracks",
            "eq_presets", "favorites", "guild_settings", "legacy_stats_backup",
            "listening_history", "local_cache", "playlist_tracks", "playlists",
            "profile_preferences", "profiles", "queue_snapshots", "schema_migrations",
            "search_history", "session_state", "spotify_mirror_cache", "track_volumes",
        ] {
            assert!(tables.contains(&expected.to_string()), "missing table {expected}");
        }
        assert_eq!(tables.len(), 20);
        let eq = EqRepo::new(db.clone()).list().unwrap();
        assert_eq!(eq.len(), 16);
    }

    #[test]
    fn v210_drop_in_migration_backup_and_reversible_rollback() {
        let dir = tempdir().unwrap();
        let db_path = dir.path().join("kaijin.db");

        // Simulate a legacy v0 Spotibai DB with pre-migration history & favorites
        {
            let conn = Connection::open(&db_path).unwrap();
            conn.execute_batch(client::BASE_SCHEMA_SQL).unwrap();
            conn.execute(
                "INSERT INTO listening_history (track_identifier, track_encoded, title, author, duration_ms, source)
                 VALUES ('dQw4w9WgXcQ', 'enc', 'Never Gonna', 'Rick', 213000, 'youtube')",
                [],
            ).unwrap();
            conn.execute(
                "INSERT INTO favorites (track_identifier, track_encoded, title, author, duration_ms, source)
                 VALUES ('dQw4w9WgXcQ', 'enc', 'Never Gonna', 'Rick', 213000, 'youtube')",
                [],
            ).unwrap();
        }

        let (db, mig) = Database::open(&db_path, "C:/Music").unwrap();
        assert_eq!(mig.current_version, 3);
        assert_eq!(mig.applied_versions, vec![1, 2, 3]);
        assert!(mig.backup_path.as_ref().is_some_and(|p| std::path::Path::new(p).exists()));

        // Legacy favorite matched via canonical ID
        let favs = FavoritesRepo::new(db.clone());
        assert!(favs.is_favorited("yt:dQw4w9WgXcQ").unwrap());

        // Legacy history archived and zeroed
        let hist = HistoryRepo::new(db.clone());
        assert_eq!(hist.get_stats(10).unwrap().total_plays, 0);

        // Multi-user profile isolation
        let profiles = ProfileRepo::new(db.clone());
        let p2 = profiles.create("Alice", Some("#F472B6"), None, None).unwrap();
        profiles.set_active_profile_id(&p2.id).unwrap();
        assert!(!favs.is_favorited("yt:dQw4w9WgXcQ").unwrap());
        let (is_fav, _) = favs.toggle(&sample_track("yt:abc12345678", "Track 2", "Bob", 180_000.0)).unwrap();
        assert!(is_fav);

        // Idempotent listening session commit + legacy bare YT ID stats aggregation
        hist.commit_listening_session(&ListeningCommitRequest {
            play_session_id: "s1".into(),
            track: sample_track("dQw4w9WgXcQ", "Song", "Rick", 100_000.0),
            delta_listened_ms: 55_000.0,
            total_listened_ms: 55_000.0,
            counted_play: true,
        }).unwrap();
        hist.commit_listening_session(&ListeningCommitRequest {
            play_session_id: "s1".into(),
            track: sample_track("yt:dQw4w9WgXcQ", "Song", "Rick", 100_000.0),
            delta_listened_ms: 0.0,
            total_listened_ms: 40_000.0,
            counted_play: false,
        }).unwrap();
        let st = hist.get_stats(10).unwrap();
        assert_eq!(st.total_plays, 1);
        assert!((st.total_duration_ms - 55_000.0).abs() < 1.0);
        assert_eq!(st.unique_tracks, 1);

        // Reversible rollback 3 -> 0 -> 3
        db.with_conn_mut(|c| {
            let rolled = rollback_migration(c, 0)?;
            assert_eq!(rolled, vec![3, 2, 1]);
            let reapplied = run_migrations(c, &db_path)?;
            assert_eq!(reapplied.applied_versions, vec![1, 2, 3]);
            Ok(())
        }).unwrap();
        assert!(favs.is_favorited("dQw4w9WgXcQ").unwrap());
    }
}
