use std::collections::HashSet;
use chrono::Utc;
use rusqlite::params;
use spotibai_core::{
    get_equivalent_track_ids, parse_canonical_track_id, FavoriteEntry, SearchSource, Track,
};
use crate::client::Database;
use crate::error::DbResult;

pub fn parse_source(raw: &str) -> SearchSource {
    match raw {
        "youtube" => SearchSource::Youtube,
        "ytmusic" => SearchSource::Ytmusic,
        "spotify" => SearchSource::Spotify,
        "soundcloud" => SearchSource::Soundcloud,
        "bandcamp" => SearchSource::Bandcamp,
        "local" => SearchSource::Local,
        _ => SearchSource::Url,
    }
}

pub fn row_to_track(
    identifier: String,
    encoded: String,
    title: String,
    author: String,
    duration_ms: i64,
    uri: Option<String>,
    artwork_url: Option<String>,
    source: String,
    local_path: Option<String>,
) -> Track {
    let dur = duration_ms.max(0) as f64;
    let is_stream = dur <= 0.0;
    Track {
        queue_item_id: None,
        encoded,
        identifier,
        title,
        author,
        duration_ms: dur,
        is_stream,
        is_seekable: !is_stream,
        uri,
        artwork_url,
        source: parse_source(&source),
        isrc: None,
        album: None,
        artist_browse_id: None,
        local_path,
        requester: None,
        loudness_db: None,
        replay_gain_db: None,
    }
}

#[derive(Clone)]
pub struct FavoritesRepo {
    db: Database,
}

impl FavoritesRepo {
    pub fn new(db: Database) -> Self {
        Self { db }
    }

    pub fn list(&self) -> DbResult<Vec<FavoriteEntry>> {
        let pid = self.db.active_profile_id();
        self.db.with_conn(|c| {
            let mut stmt = c.prepare_cached(
                "SELECT track_identifier, track_encoded, title, author, duration_ms, uri, artwork_url, source, local_path, favorited_at
                 FROM favorites WHERE profile_id = ? ORDER BY favorited_at DESC",
            )?;
            let rows = stmt.query_map(params![pid], |r| {
                let track = row_to_track(
                    r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?,
                    r.get(5)?, r.get(6)?, r.get(7)?, r.get(8)?,
                );
                Ok(FavoriteEntry { track, favorited_at: r.get(9)? })
            })?;
            rows.collect::<Result<Vec<_>, _>>().map_err(Into::into)
        })
    }

    pub fn is_favorited(&self, track_identifier: &str) -> DbResult<bool> {
        let variants = get_equivalent_track_ids(track_identifier);
        if variants.is_empty() {
            return Ok(false);
        }
        let pid = self.db.active_profile_id();
        self.db.with_conn(|c| {
            let ph = variants.iter().map(|_| "?").collect::<Vec<_>>().join(",");
            let sql = format!(
                "SELECT EXISTS(SELECT 1 FROM favorites WHERE profile_id = ? AND track_identifier IN ({ph}))"
            );
            let mut stmt = c.prepare(&sql)?;
            let mut p: Vec<&dyn rusqlite::ToSql> = Vec::with_capacity(variants.len() + 1);
            p.push(&pid);
            for v in &variants {
                p.push(v);
            }
            let exists: bool = stmt.query_row(p.as_slice(), |r| r.get(0))?;
            Ok(exists)
        })
    }

    pub fn get_identifier_set(&self) -> DbResult<HashSet<String>> {
        let pid = self.db.active_profile_id();
        self.db.with_conn(|c| {
            let mut stmt = c.prepare_cached("SELECT track_identifier FROM favorites WHERE profile_id = ?")?;
            let rows = stmt.query_map(params![pid], |r| r.get::<_, String>(0))?;
            let mut set = HashSet::new();
            for r in rows {
                let id = r?;
                for v in get_equivalent_track_ids(&id) {
                    set.insert(v);
                }
            }
            Ok(set)
        })
    }

    pub fn toggle(&self, track: &Track) -> DbResult<(bool, Option<FavoriteEntry>)> {
        let variants = get_equivalent_track_ids(&track.identifier);
        let pid = self.db.active_profile_id();
        let canonical = parse_canonical_track_id(&track.identifier).canonical_id;
        let now = Utc::now().to_rfc3339();
        self.db.with_conn(|c| {
            let ph = variants.iter().map(|_| "?").collect::<Vec<_>>().join(",");
            let del_sql = format!(
                "DELETE FROM favorites WHERE profile_id = ? AND track_identifier IN ({ph})"
            );
            let mut p: Vec<&dyn rusqlite::ToSql> = Vec::with_capacity(variants.len() + 1);
            p.push(&pid);
            for v in &variants {
                p.push(v);
            }
            let deleted = c.execute(&del_sql, p.as_slice())?;
            if deleted > 0 {
                return Ok((false, None));
            }
            c.execute(
                "INSERT INTO favorites (profile_id, track_identifier, track_encoded, title, author, duration_ms, uri, artwork_url, source, local_path, favorited_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                params![
                    pid,
                    canonical,
                    track.encoded,
                    track.title,
                    track.author,
                    track.duration_ms.round().max(0.0) as i64,
                    track.uri,
                    track.artwork_url,
                    track.source.as_str(),
                    track.local_path,
                    now
                ],
            )?;
            let mut stored = track.clone();
            stored.identifier = canonical;
            Ok((true, Some(FavoriteEntry { track: stored, favorited_at: now })))
        })
    }

    pub fn count(&self) -> DbResult<u64> {
        let pid = self.db.active_profile_id();
        self.db.with_conn(|c| {
            let cnt: i64 = c.query_row(
                "SELECT COUNT(*) FROM favorites WHERE profile_id = ?",
                params![pid],
                |r| r.get(0),
            )?;
            Ok(cnt.max(0) as u64)
        })
    }
}
