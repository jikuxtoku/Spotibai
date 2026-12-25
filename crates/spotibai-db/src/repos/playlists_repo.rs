use chrono::Utc;
use rusqlite::{params, OptionalExtension};
use uuid::Uuid;
use spotibai_core::{
    parse_canonical_track_id, Playlist, PlaylistSummary, PlaylistTrack, Track,
};
use crate::client::Database;
use crate::error::{DbError, DbResult};
use crate::repos::favorites_repo::row_to_track;

#[derive(Clone)]
pub struct PlaylistsRepo {
    db: Database,
}

impl PlaylistsRepo {
    pub fn new(db: Database) -> Self {
        Self { db }
    }

    pub fn list_summaries(&self) -> DbResult<Vec<PlaylistSummary>> {
        let pid = self.db.active_profile_id();
        self.db.with_conn(|c| {
            let mut stmt = c.prepare_cached(
                "SELECT p.id, p.name, p.description,
                        COALESCE(p.cover_url, (SELECT artwork_url FROM playlist_tracks pt WHERE pt.playlist_id = p.id AND pt.artwork_url IS NOT NULL ORDER BY pt.position ASC LIMIT 1)),
                        p.source_url, p.created_at, p.updated_at,
                        COUNT(t.id) AS track_count,
                        COALESCE(SUM(t.duration_ms), 0) AS total_duration_ms
                 FROM playlists p
                 LEFT JOIN playlist_tracks t ON t.playlist_id = p.id
                 WHERE p.profile_id = ?
                 GROUP BY p.id
                 ORDER BY p.updated_at DESC",
            )?;
            let rows = stmt.query_map(params![pid], |r| {
                Ok(PlaylistSummary {
                    id: r.get(0)?,
                    name: r.get(1)?,
                    description: r.get(2)?,
                    cover_url: r.get(3)?,
                    source_url: r.get(4)?,
                    created_at: r.get(5)?,
                    updated_at: r.get(6)?,
                    track_count: r.get::<_, i64>(7)?.max(0) as u64,
                    total_duration_ms: r.get::<_, i64>(8)?.max(0) as f64,
                })
            })?;
            rows.collect::<Result<Vec<_>, _>>().map_err(Into::into)
        })
    }

    pub fn get_summary_by_id(&self, id: &str) -> DbResult<Option<PlaylistSummary>> {
        let pid = self.db.active_profile_id();
        self.db.with_conn(|c| Self::summary_conn(c, &pid, id))
    }

    fn summary_conn(c: &rusqlite::Connection, pid: &str, id: &str) -> DbResult<Option<PlaylistSummary>> {
        let row = c
            .query_row(
                "SELECT p.id, p.name, p.description,
                        COALESCE(p.cover_url, (SELECT artwork_url FROM playlist_tracks pt WHERE pt.playlist_id = p.id AND pt.artwork_url IS NOT NULL ORDER BY pt.position ASC LIMIT 1)),
                        p.source_url, p.created_at, p.updated_at,
                        COUNT(t.id) AS track_count,
                        COALESCE(SUM(t.duration_ms), 0) AS total_duration_ms
                 FROM playlists p
                 LEFT JOIN playlist_tracks t ON t.playlist_id = p.id
                 WHERE p.profile_id = ? AND p.id = ?
                 GROUP BY p.id",
                params![pid, id],
                |r| {
                    Ok(PlaylistSummary {
                        id: r.get(0)?,
                        name: r.get(1)?,
                        description: r.get(2)?,
                        cover_url: r.get(3)?,
                        source_url: r.get(4)?,
                        created_at: r.get(5)?,
                        updated_at: r.get(6)?,
                        track_count: r.get::<_, i64>(7)?.max(0) as u64,
                        total_duration_ms: r.get::<_, i64>(8)?.max(0) as f64,
                    })
                },
            )
            .optional()?;
        Ok(row)
    }

    pub fn get_by_id(&self, id: &str) -> DbResult<Option<Playlist>> {
        let pid = self.db.active_profile_id();
        self.db.with_conn(|c| Self::get_by_id_conn(c, &pid, id))
    }

    fn get_by_id_conn(c: &rusqlite::Connection, pid: &str, id: &str) -> DbResult<Option<Playlist>> {
        let Some(summary) = Self::summary_conn(c, pid, id)? else {
            return Ok(None);
        };
        let mut stmt = c.prepare_cached(
            "SELECT id, position, track_identifier, track_encoded, title, author, duration_ms, uri, artwork_url, source, local_path, added_at
             FROM playlist_tracks WHERE playlist_id = ? ORDER BY position ASC",
        )?;
        let tracks = stmt
            .query_map(params![id], |r| {
                let track = row_to_track(
                    r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?,
                    r.get(7)?, r.get(8)?, r.get(9)?, r.get(10)?,
                );
                Ok(PlaylistTrack {
                    track,
                    entry_id: r.get(0)?,
                    position: r.get::<_, i64>(1)?.max(0) as u32,
                    added_at: r.get(11)?,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(Some(Playlist {
            id: summary.id,
            name: summary.name,
            description: summary.description,
            cover_url: summary.cover_url,
            track_count: summary.track_count,
            total_duration_ms: summary.total_duration_ms,
            source_url: summary.source_url,
            created_at: summary.created_at,
            updated_at: summary.updated_at,
            tracks,
        }))
    }

    pub fn create(
        &self,
        name: &str,
        description: Option<&str>,
        cover_url: Option<&str>,
        source_url: Option<&str>,
    ) -> DbResult<Playlist> {
        let trimmed = name.trim();
        let pid = self.db.active_profile_id();
        let id = Uuid::new_v4().to_string();
        let now = Utc::now().to_rfc3339();
        self.db.with_conn(|c| {
            let exists: bool = c.query_row(
                "SELECT EXISTS(SELECT 1 FROM playlists WHERE profile_id = ? AND name = ? COLLATE NOCASE)",
                params![pid, trimmed],
                |r| r.get(0),
            )?;
            if exists {
                return Err(DbError::conflict(
                    "PLAYLIST_NAME_EXISTS",
                    format!("Playlist '{trimmed}' already exists"),
                ));
            }
            c.execute(
                "INSERT INTO playlists (id, profile_id, name, description, cover_url, source_url, created_at, updated_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                params![id, pid, trimmed, description, cover_url, source_url, now, now],
            )?;
            Ok(Playlist {
                id,
                name: trimmed.to_string(),
                description: description.map(str::to_string),
                cover_url: cover_url.map(str::to_string),
                track_count: 0,
                total_duration_ms: 0.0,
                source_url: source_url.map(str::to_string),
                created_at: now.clone(),
                updated_at: now,
                tracks: Vec::new(),
            })
        })
    }

    pub fn update(
        &self,
        id: &str,
        name: Option<&str>,
        description: Option<Option<&str>>,
    ) -> DbResult<PlaylistSummary> {
        let pid = self.db.active_profile_id();
        let now = Utc::now().to_rfc3339();
        self.db.with_conn(|c| {
            let current = Self::summary_conn(c, &pid, id)?
                .ok_or_else(|| DbError::not_found("PLAYLIST_NOT_FOUND", "Playlist not found"))?;
            let next_name = name.map(str::trim).unwrap_or(&current.name);
            if next_name.to_ascii_lowercase() != current.name.to_ascii_lowercase() {
                let conflict: bool = c.query_row(
                    "SELECT EXISTS(SELECT 1 FROM playlists WHERE profile_id = ? AND name = ? COLLATE NOCASE AND id != ?)",
                    params![pid, next_name, id],
                    |r| r.get(0),
                )?;
                if conflict {
                    return Err(DbError::conflict(
                        "PLAYLIST_NAME_EXISTS",
                        format!("Playlist '{next_name}' already exists"),
                    ));
                }
            }
            let next_desc = match description {
                Some(d) => d,
                None => current.description.as_deref(),
            };
            c.execute(
                "UPDATE playlists SET name = ?, description = ?, updated_at = ? WHERE profile_id = ? AND id = ?",
                params![next_name, next_desc, now, pid, id],
            )?;
            Self::summary_conn(c, &pid, id)?
                .ok_or_else(|| DbError::not_found("PLAYLIST_NOT_FOUND", "Playlist not found"))
        })
    }

    pub fn delete(&self, id: &str) -> DbResult<()> {
        let pid = self.db.active_profile_id();
        self.db.with_conn(|c| {
            let deleted = c.execute(
                "DELETE FROM playlists WHERE profile_id = ? AND id = ?",
                params![pid, id],
            )?;
            if deleted == 0 {
                return Err(DbError::not_found("PLAYLIST_NOT_FOUND", "Playlist not found"));
            }
            Ok(())
        })
    }

    pub fn add_tracks(&self, playlist_id: &str, tracks: &[Track]) -> DbResult<Playlist> {
        let pid = self.db.active_profile_id();
        let now = Utc::now().to_rfc3339();
        self.db.with_conn_mut(|c| {
            let tx = c.transaction()?;
            let existing_cover: Option<Option<String>> = tx
                .query_row(
                    "SELECT cover_url FROM playlists WHERE profile_id = ? AND id = ?",
                    params![pid, playlist_id],
                    |r| r.get(0),
                )
                .optional()?;
            let Some(cover_opt) = existing_cover else {
                return Err(DbError::not_found("PLAYLIST_NOT_FOUND", "Playlist not found"));
            };
            let max_pos: i64 = tx.query_row(
                "SELECT COALESCE(MAX(position), -1) FROM playlist_tracks WHERE playlist_id = ?",
                params![playlist_id],
                |r| r.get(0),
            )?;
            let mut next_pos = max_pos + 1;
            let mut first_art: Option<&str> = None;
            {
                let mut stmt = tx.prepare_cached(
                    "INSERT INTO playlist_tracks (id, playlist_id, position, track_identifier, track_encoded, title, author, duration_ms, uri, artwork_url, source, local_path, added_at)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                )?;
                for t in tracks {
                    let entry_id = Uuid::new_v4().to_string();
                    let canonical = parse_canonical_track_id(&t.identifier).canonical_id;
                    if first_art.is_none() {
                        first_art = t.artwork_url.as_deref();
                    }
                    stmt.execute(params![
                        entry_id,
                        playlist_id,
                        next_pos,
                        canonical,
                        t.encoded,
                        t.title,
                        t.author,
                        t.duration_ms.round().max(0.0) as i64,
                        t.uri,
                        t.artwork_url,
                        t.source.as_str(),
                        t.local_path,
                        now
                    ])?;
                    next_pos += 1;
                }
            }
            if cover_opt.is_none() {
                if let Some(art) = first_art {
                    tx.execute(
                        "UPDATE playlists SET cover_url = ?, updated_at = ? WHERE id = ?",
                        params![art, now, playlist_id],
                    )?;
                } else {
                    tx.execute(
                        "UPDATE playlists SET updated_at = ? WHERE id = ?",
                        params![now, playlist_id],
                    )?;
                }
            } else {
                tx.execute(
                    "UPDATE playlists SET updated_at = ? WHERE id = ?",
                    params![now, playlist_id],
                )?;
            }
            tx.commit()?;
            Self::get_by_id_conn(c, &pid, playlist_id)?
                .ok_or_else(|| DbError::not_found("PLAYLIST_NOT_FOUND", "Playlist not found"))
        })
    }

    pub fn reorder_track(&self, playlist_id: &str, from_idx: usize, to_idx: usize) -> DbResult<Playlist> {
        let pid = self.db.active_profile_id();
        let now = Utc::now().to_rfc3339();
        self.db.with_conn_mut(|c| {
            let tx = c.transaction()?;
            let mut ids: Vec<String> = {
                let mut stmt = tx.prepare_cached(
                    "SELECT id FROM playlist_tracks WHERE playlist_id = ? ORDER BY position ASC",
                )?;
                let rows = stmt.query_map(params![playlist_id], |r| r.get::<_, String>(0))?;
                rows.collect::<Result<Vec<_>, _>>()?
            };
            if from_idx < ids.len() && to_idx < ids.len() && from_idx != to_idx {
                let item = ids.remove(from_idx);
                ids.insert(to_idx, item);
                let mut upd = tx.prepare_cached(
                    "UPDATE playlist_tracks SET position = ? WHERE id = ?",
                )?;
                for (idx, eid) in ids.iter().enumerate() {
                    upd.execute(params![idx as i64, eid])?;
                }
                tx.execute("UPDATE playlists SET updated_at = ? WHERE id = ?", params![now, playlist_id])?;
            }
            tx.commit()?;
            Self::get_by_id_conn(c, &pid, playlist_id)?
                .ok_or_else(|| DbError::not_found("PLAYLIST_NOT_FOUND", "Playlist not found"))
        })
    }

    pub fn remove_track(&self, playlist_id: &str, entry_id: &str) -> DbResult<Playlist> {
        let pid = self.db.active_profile_id();
        let now = Utc::now().to_rfc3339();
        self.db.with_conn_mut(|c| {
            let tx = c.transaction()?;
            tx.execute(
                "DELETE FROM playlist_tracks WHERE playlist_id = ? AND id = ?",
                params![playlist_id, entry_id],
            )?;
            let ids: Vec<String> = {
                let mut stmt = tx.prepare_cached(
                    "SELECT id FROM playlist_tracks WHERE playlist_id = ? ORDER BY position ASC",
                )?;
                let rows = stmt.query_map(params![playlist_id], |r| r.get::<_, String>(0))?;
                rows.collect::<Result<Vec<_>, _>>()?
            };
            {
                let mut upd = tx.prepare_cached("UPDATE playlist_tracks SET position = ? WHERE id = ?")?;
                for (idx, eid) in ids.iter().enumerate() {
                    upd.execute(params![idx as i64, eid])?;
                }
            }
            tx.execute("UPDATE playlists SET updated_at = ? WHERE id = ?", params![now, playlist_id])?;
            tx.commit()?;
            Self::get_by_id_conn(c, &pid, playlist_id)?
                .ok_or_else(|| DbError::not_found("PLAYLIST_NOT_FOUND", "Playlist not found"))
        })
    }
}
