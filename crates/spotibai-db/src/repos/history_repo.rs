use std::collections::{HashMap, HashSet};
use chrono::Utc;
use rusqlite::params;
use spotibai_core::{
    parse_canonical_track_id, sanitize_artist_name, HistoryEntry, ListeningCommitRequest,
    ListeningStats, TopArtistStat, TopTrackStat, Track,
};
use crate::client::Database;
use crate::error::DbResult;
use crate::repos::favorites_repo::row_to_track;

#[derive(Clone)]
pub struct HistoryRepo {
    db: Database,
}

impl HistoryRepo {
    pub fn new(db: Database) -> Self {
        Self { db }
    }

    pub fn record_play(&self, guild_id: Option<&str>, track: &Track, origin: &str) -> DbResult<i64> {
        let pid = self.db.active_profile_id();
        let canonical = parse_canonical_track_id(&track.identifier).canonical_id;
        let now = Utc::now().to_rfc3339();
        self.db.with_conn(|c| {
            c.execute(
                "INSERT INTO listening_history (profile_id, guild_id, track_identifier, track_encoded, title, author, duration_ms, uri, artwork_url, source, local_path, requester_id, requester_name, requester_origin, listened_ms, counted_play, is_legacy, played_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, ?)",
                params![
                    pid,
                    guild_id,
                    canonical,
                    track.encoded,
                    track.title,
                    track.author,
                    track.duration_ms.round().max(0.0) as i64,
                    track.uri,
                    track.artwork_url,
                    track.source.as_str(),
                    track.local_path,
                    track.requester.as_ref().map(|r| r.id.as_str()),
                    track.requester.as_ref().map(|r| r.display_name.as_str()),
                    origin,
                    now
                ],
            )?;
            Ok(c.last_insert_rowid())
        })
    }

    pub fn commit_listening_session(&self, req: &ListeningCommitRequest) -> DbResult<i64> {
        let pid = self.db.active_profile_id();
        let canonical = parse_canonical_track_id(&req.track.identifier).canonical_id;
        let now = Utc::now().to_rfc3339();
        let total_ms = req.total_listened_ms.round().max(0.0) as i64;
        let counted = if req.counted_play { 1i64 } else { 0i64 };
        self.db.with_conn(|c| {
            c.execute(
                "INSERT INTO listening_history (profile_id, track_identifier, track_encoded, title, author, duration_ms, uri, artwork_url, source, local_path, requester_origin, listened_ms, counted_play, play_session_id, is_legacy, played_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 're-zero-local', ?, ?, ?, 0, ?)
                 ON CONFLICT(profile_id, play_session_id) WHERE play_session_id IS NOT NULL DO UPDATE SET
                   listened_ms = MAX(listening_history.listened_ms, excluded.listened_ms),
                   counted_play = MAX(listening_history.counted_play, excluded.counted_play),
                   duration_ms = MAX(listening_history.duration_ms, excluded.duration_ms),
                   played_at = excluded.played_at",
                params![
                    pid,
                    canonical,
                    req.track.encoded,
                    req.track.title,
                    req.track.author,
                    req.track.duration_ms.round().max(0.0) as i64,
                    req.track.uri,
                    req.track.artwork_url,
                    req.track.source.as_str(),
                    req.track.local_path,
                    total_ms,
                    counted,
                    req.play_session_id,
                    now
                ],
            )?;
            let id: i64 = c.query_row(
                "SELECT id FROM listening_history WHERE profile_id = ? AND play_session_id = ?",
                params![pid, req.play_session_id],
                |r| r.get(0),
            )?;
            Ok(id)
        })
    }

    pub fn list_recent(&self, limit: usize, unique: bool) -> DbResult<Vec<HistoryEntry>> {
        let pid = self.db.active_profile_id();
        let capped = limit.clamp(1, 200) as i64;
        self.db.with_conn(|c| {
            if !unique {
                let mut stmt = c.prepare_cached(
                    "SELECT id, track_identifier, track_encoded, title, author, duration_ms, uri, artwork_url, source, local_path, played_at, listened_ms, counted_play
                     FROM listening_history WHERE profile_id = ? ORDER BY played_at DESC, id DESC LIMIT ?",
                )?;
                let rows = stmt.query_map(params![pid, capped], |r| {
                    let track = row_to_track(
                        r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?,
                        r.get(6)?, r.get(7)?, r.get(8)?, r.get(9)?,
                    );
                    Ok(HistoryEntry {
                        track,
                        history_id: r.get(0)?,
                        played_at: r.get(10)?,
                        play_count: None,
                        listened_ms: Some(r.get::<_, i64>(11)?.max(0) as f64),
                        counted_play: Some(r.get::<_, i64>(12)? != 0),
                    })
                })?;
                return rows.collect::<Result<Vec<_>, _>>().map_err(Into::into);
            }

            let mut stmt = c.prepare_cached(
                "SELECT id, track_identifier, track_encoded, title, author, duration_ms, uri, artwork_url, source, local_path, played_at, listened_ms, counted_play
                 FROM listening_history WHERE profile_id = ? ORDER BY played_at DESC, id DESC LIMIT 1000",
            )?;
            let mut seen = HashSet::new();
            let mut counts: HashMap<String, u64> = HashMap::new();
            let mut entries = Vec::new();
            let rows = stmt.query_map(params![pid], |r| {
                let track = row_to_track(
                    r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?,
                    r.get(6)?, r.get(7)?, r.get(8)?, r.get(9)?,
                );
                Ok(HistoryEntry {
                    track,
                    history_id: r.get(0)?,
                    played_at: r.get(10)?,
                    play_count: None,
                    listened_ms: Some(r.get::<_, i64>(11)?.max(0) as f64),
                    counted_play: Some(r.get::<_, i64>(12)? != 0),
                })
            })?;
            for r in rows {
                let entry = r?;
                let norm = parse_canonical_track_id(&entry.track.identifier).canonical_id;
                *counts.entry(norm.clone()).or_insert(0) += 1;
                if seen.insert(norm) && entries.len() < capped as usize {
                    entries.push(entry);
                }
            }
            for e in &mut entries {
                let norm = parse_canonical_track_id(&e.track.identifier).canonical_id;
                e.play_count = counts.get(&norm).copied();
            }
            Ok(entries)
        })
    }

    pub fn get_recent_identifiers(&self, limit: usize) -> DbResult<Vec<String>> {
        let pid = self.db.active_profile_id();
        self.db.with_conn(|c| {
            let mut stmt = c.prepare_cached(
                "SELECT track_identifier FROM listening_history WHERE profile_id = ? ORDER BY id DESC LIMIT ?",
            )?;
            let rows = stmt.query_map(params![pid, limit as i64], |r| r.get::<_, String>(0))?;
            rows.collect::<Result<Vec<_>, _>>().map_err(Into::into)
        })
    }

    pub fn get_user_play_counts_by_track(&self) -> DbResult<HashMap<String, u64>> {
        let pid = self.db.active_profile_id();
        self.db.with_conn(|c| {
            let mut stmt = c.prepare_cached(
                "SELECT track_identifier, COUNT(*) FROM listening_history WHERE profile_id = ? AND counted_play = 1 GROUP BY track_identifier",
            )?;
            let mut map = HashMap::new();
            let rows = stmt.query_map(params![pid], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)))?;
            for r in rows {
                let (id, cnt) = r?;
                let norm = parse_canonical_track_id(&id).canonical_id;
                *map.entry(norm).or_insert(0) += cnt.max(0) as u64;
            }
            Ok(map)
        })
    }

    pub fn get_stats(&self, top_limit: usize) -> DbResult<ListeningStats> {
        let pid = self.db.active_profile_id();
        let top_n = top_limit.clamp(1, 50) as i64;
        self.db.with_conn(|c| {
            let (total_plays, total_dur_ms): (i64, i64) = c.query_row(
                "SELECT COALESCE(SUM(counted_play), 0), COALESCE(SUM(listened_ms), 0)
                 FROM listening_history WHERE profile_id = ? AND is_legacy = 0",
                params![pid],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )?;
            let favorites_count: i64 = c.query_row(
                "SELECT COUNT(*) FROM favorites WHERE profile_id = ?",
                params![pid],
                |r| r.get(0),
            )?;
            let playlists_count: i64 = c.query_row(
                "SELECT COUNT(*) FROM playlists WHERE profile_id = ?",
                params![pid],
                |r| r.get(0),
            )?;

            // Aggregate normalized canonical track IDs (handling legacy bare 11-char YouTube IDs)
            let norm_sql = "CASE
                WHEN INSTR(track_identifier, ':') = 0 AND LENGTH(track_identifier) = 11
                THEN 'yt:' || track_identifier
                ELSE track_identifier
            END";

            let unique_tracks: i64 = c.query_row(
                &format!(
                    "SELECT COUNT(DISTINCT {norm_sql}) FROM listening_history WHERE profile_id = ? AND counted_play = 1"
                ),
                params![pid],
                |r| r.get(0),
            )?;

            let mut top_tracks_stmt = c.prepare(&format!(
                "SELECT {norm_sql} AS norm_id, track_encoded, title, author, duration_ms, uri, artwork_url, source, local_path,
                        COUNT(*) AS play_count, MAX(played_at) AS last_played_at
                 FROM listening_history
                 WHERE profile_id = ? AND counted_play = 1
                 GROUP BY norm_id
                 ORDER BY play_count DESC, last_played_at DESC
                 LIMIT ?"
            ))?;
            let top_tracks = top_tracks_stmt
                .query_map(params![pid, top_n], |r| {
                    let track = row_to_track(
                        r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?,
                        r.get(5)?, r.get(6)?, r.get(7)?, r.get(8)?,
                    );
                    Ok(TopTrackStat {
                        track,
                        play_count: r.get::<_, i64>(9)?.max(0) as u64,
                        last_played_at: r.get(10)?,
                    })
                })?
                .collect::<Result<Vec<_>, _>>()?;

            let mut top_artists_stmt = c.prepare_cached(
                "SELECT author, COUNT(*) AS play_count
                 FROM listening_history
                 WHERE profile_id = ? AND counted_play = 1
                 GROUP BY author COLLATE NOCASE
                 ORDER BY play_count DESC
                 LIMIT ?",
            )?;
            let top_artists = top_artists_stmt
                .query_map(params![pid, top_n], |r| {
                    let raw: String = r.get(0)?;
                    Ok(TopArtistStat {
                        author: sanitize_artist_name(&raw),
                        play_count: r.get::<_, i64>(1)?.max(0) as u64,
                    })
                })?
                .collect::<Result<Vec<_>, _>>()?;

            Ok(ListeningStats {
                total_plays: total_plays.max(0) as u64,
                total_duration_ms: total_dur_ms.max(0) as f64,
                unique_tracks: unique_tracks.max(0) as u64,
                favorites_count: favorites_count.max(0) as u64,
                playlists_count: playlists_count.max(0) as u64,
                top_tracks,
                top_artists,
            })
        })
    }

    pub fn clear_all(&self) -> DbResult<u64> {
        let pid = self.db.active_profile_id();
        self.db.with_conn(|c| {
            let deleted = c.execute("DELETE FROM listening_history WHERE profile_id = ?", params![pid])?;
            Ok(deleted as u64)
        })
    }
}
