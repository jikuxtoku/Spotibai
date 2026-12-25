use std::collections::HashSet;
use chrono::Utc;
use rusqlite::{params, OptionalExtension};
use spotibai_core::{ArtistProfile, DailyMix};
use crate::client::Database;
use crate::error::DbResult;

#[derive(Debug, Clone)]
pub struct SpotifyMirrorRecord {
    pub spotify_id: String,
    pub isrc: Option<String>,
    pub yt_video_id: String,
    pub confidence_score: f64,
    pub title: String,
    pub artist: String,
    pub duration_ms: i64,
    pub expires_at: i64,
}

#[derive(Clone)]
pub struct SpotifyMirrorRepo {
    db: Database,
}

impl SpotifyMirrorRepo {
    pub fn new(db: Database) -> Self {
        Self { db }
    }

    pub fn get(&self, spotify_id: &str) -> DbResult<Option<SpotifyMirrorRecord>> {
        let now = Utc::now().timestamp_millis();
        self.db.with_conn(|c| {
            let row = c
                .query_row(
                    "SELECT spotify_id, isrc, yt_video_id, confidence_score, title, artist, duration_ms, expires_at
                     FROM spotify_mirror_cache WHERE spotify_id = ?",
                    params![spotify_id],
                    |r| {
                        Ok(SpotifyMirrorRecord {
                            spotify_id: r.get(0)?,
                            isrc: r.get(1)?,
                            yt_video_id: r.get(2)?,
                            confidence_score: r.get(3)?,
                            title: r.get(4)?,
                            artist: r.get(5)?,
                            duration_ms: r.get(6)?,
                            expires_at: r.get(7)?,
                        })
                    },
                )
                .optional()?;
            Ok(row.filter(|r| r.expires_at > now))
        })
    }

    pub fn upsert(&self, rec: &SpotifyMirrorRecord) -> DbResult<()> {
        let now = Utc::now().to_rfc3339();
        self.db.with_conn(|c| {
            c.execute(
                "INSERT INTO spotify_mirror_cache (spotify_id, isrc, yt_video_id, confidence_score, title, artist, duration_ms, created_at, expires_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                 ON CONFLICT(spotify_id) DO UPDATE SET
                   isrc = COALESCE(excluded.isrc, spotify_mirror_cache.isrc),
                   yt_video_id = excluded.yt_video_id,
                   confidence_score = excluded.confidence_score,
                   title = excluded.title,
                   artist = excluded.artist,
                   duration_ms = excluded.duration_ms,
                   expires_at = excluded.expires_at",
                params![rec.spotify_id, rec.isrc, rec.yt_video_id, rec.confidence_score, rec.title, rec.artist, rec.duration_ms, now, rec.expires_at],
            )?;
            Ok(())
        })
    }
}

#[derive(Clone)]
pub struct DismissedRepo {
    db: Database,
}

impl DismissedRepo {
    pub fn new(db: Database) -> Self {
        Self { db }
    }

    pub fn dismiss(&self, track_identifier: &str) -> DbResult<()> {
        let pid = self.db.active_profile_id();
        let now = Utc::now().to_rfc3339();
        self.db.with_conn(|c| {
            c.execute(
                "INSERT OR REPLACE INTO dismissed_tracks (profile_id, track_identifier, dismissed_at) VALUES (?, ?, ?)",
                params![pid, track_identifier, now],
            )?;
            Ok(())
        })
    }

    pub fn list_set(&self) -> DbResult<HashSet<String>> {
        let pid = self.db.active_profile_id();
        self.db.with_conn(|c| {
            let mut stmt = c.prepare_cached("SELECT track_identifier FROM dismissed_tracks WHERE profile_id = ?")?;
            let rows = stmt.query_map(params![pid], |r| r.get::<_, String>(0))?;
            let mut set = HashSet::new();
            for r in rows {
                set.insert(r?);
            }
            Ok(set)
        })
    }
}

#[derive(Clone)]
pub struct DailyMixRepo {
    db: Database,
}

impl DailyMixRepo {
    pub fn new(db: Database) -> Self {
        Self { db }
    }

    pub fn get(&self, date_key: &str) -> DbResult<Option<DailyMix>> {
        let pid = self.db.active_profile_id();
        self.db.with_conn(|c| {
            let row: Option<(String, String, String, String)> = c
                .query_row(
                    "SELECT subtitle, seed_artists_json, tracks_json, generated_at
                     FROM daily_mix_cache WHERE profile_id = ? AND date_key = ?",
                    params![pid, date_key],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
                )
                .optional()?;
            let Some((subtitle, seeds_j, tracks_j, generated_at)) = row else {
                return Ok(None);
            };
            Ok(Some(DailyMix {
                date_key: date_key.to_string(),
                generated_at,
                subtitle,
                seed_artists: serde_json::from_str(&seeds_j).unwrap_or_default(),
                tracks: serde_json::from_str(&tracks_j).unwrap_or_default(),
            }))
        })
    }

    pub fn save(&self, mix: &DailyMix) -> DbResult<()> {
        let pid = self.db.active_profile_id();
        let seeds_j = serde_json::to_string(&mix.seed_artists)?;
        let tracks_j = serde_json::to_string(&mix.tracks)?;
        self.db.with_conn(|c| {
            c.execute(
                "INSERT INTO daily_mix_cache (profile_id, date_key, subtitle, seed_artists_json, tracks_json, generated_at)
                 VALUES (?, ?, ?, ?, ?, ?)
                 ON CONFLICT(profile_id, date_key) DO UPDATE SET
                   subtitle = excluded.subtitle,
                   seed_artists_json = excluded.seed_artists_json,
                   tracks_json = excluded.tracks_json,
                   generated_at = excluded.generated_at",
                params![pid, mix.date_key, mix.subtitle, seeds_j, tracks_j, mix.generated_at],
            )?;
            Ok(())
        })
    }

    pub fn clear_for_profile(&self) -> DbResult<()> {
        let pid = self.db.active_profile_id();
        self.db.with_conn(|c| {
            c.execute("DELETE FROM daily_mix_cache WHERE profile_id = ?", params![pid])?;
            Ok(())
        })
    }
}

#[derive(Clone)]
pub struct ArtistCacheRepo {
    db: Database,
}

impl ArtistCacheRepo {
    pub fn new(db: Database) -> Self {
        Self { db }
    }

    pub fn get(&self, artist_key: &str) -> DbResult<Option<ArtistProfile>> {
        let now = Utc::now().timestamp_millis();
        self.db.with_conn(|c| {
            let row: Option<(String, i64)> = c
                .query_row(
                    "SELECT payload_json, expires_at FROM artist_cache WHERE artist_key = ?",
                    params![artist_key],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .optional()?;
            let Some((json, expires_at)) = row else {
                return Ok(None);
            };
            if expires_at <= now {
                return Ok(None);
            }
            Ok(serde_json::from_str(&json).ok())
        })
    }

    pub fn set(&self, artist_key: &str, profile: &ArtistProfile, ttl_ms: i64) -> DbResult<()> {
        let now_ms = Utc::now().timestamp_millis();
        let now_iso = Utc::now().to_rfc3339();
        let json = serde_json::to_string(profile)?;
        self.db.with_conn(|c| {
            c.execute(
                "INSERT INTO artist_cache (artist_key, payload_json, expires_at, updated_at)
                 VALUES (?, ?, ?, ?)
                 ON CONFLICT(artist_key) DO UPDATE SET
                   payload_json = excluded.payload_json,
                   expires_at = excluded.expires_at,
                   updated_at = excluded.updated_at",
                params![artist_key, json, now_ms + ttl_ms, now_iso],
            )?;
            Ok(())
        })
    }
}
