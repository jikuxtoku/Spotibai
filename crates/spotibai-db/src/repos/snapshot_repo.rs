use chrono::Utc;
use rusqlite::{params, OptionalExtension};
use spotibai_core::Track;
use crate::client::Database;
use crate::error::DbResult;

#[derive(Clone)]
pub struct SnapshotRepo {
    db: Database,
}

impl SnapshotRepo {
    pub fn new(db: Database) -> Self {
        Self { db }
    }

    pub fn save(
        &self,
        guild_id: &str,
        current: Option<&Track>,
        upcoming: &[Track],
        previous: &[Track],
        position_ms: f64,
        loop_mode: &str,
        volume: u32,
    ) -> DbResult<()> {
        let now = Utc::now().to_rfc3339();
        let cur_json = current.map(serde_json::to_string).transpose()?;
        let up_slice = &upcoming[..upcoming.len().min(200)];
        let prev_slice = &previous[..previous.len().min(50)];
        let up_json = serde_json::to_string(up_slice)?;
        let prev_json = serde_json::to_string(prev_slice)?;
        self.db.with_conn(|c| {
            c.execute(
                "INSERT INTO queue_snapshots (guild_id, current_track_json, upcoming_json, previous_json, position_ms, loop_mode, volume, updated_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                 ON CONFLICT(guild_id) DO UPDATE SET
                   current_track_json = excluded.current_track_json,
                   upcoming_json = excluded.upcoming_json,
                   previous_json = excluded.previous_json,
                   position_ms = excluded.position_ms,
                   loop_mode = excluded.loop_mode,
                   volume = excluded.volume,
                   updated_at = excluded.updated_at",
                params![guild_id, cur_json, up_json, prev_json, position_ms.round() as i64, loop_mode, volume as i64, now],
            )?;
            Ok(())
        })
    }

    pub fn clear(&self, guild_id: &str) -> DbResult<()> {
        self.db.with_conn(|c| {
            c.execute("DELETE FROM queue_snapshots WHERE guild_id = ?", params![guild_id])?;
            Ok(())
        })
    }
}

#[derive(Clone)]
pub struct TrackVolumeRepo {
    db: Database,
}

impl TrackVolumeRepo {
    pub fn new(db: Database) -> Self {
        Self { db }
    }

    pub fn get(&self, track_identifier: &str) -> DbResult<Option<u32>> {
        let pid = self.db.active_profile_id();
        self.db.with_conn(|c| {
            c.query_row(
                "SELECT volume FROM track_volumes WHERE profile_id = ? AND track_identifier = ?",
                params![pid, track_identifier],
                |r| Ok(r.get::<_, i64>(0)?.clamp(0, 150) as u32),
            )
            .optional()
            .map_err(Into::into)
        })
    }

    pub fn set(&self, track_identifier: &str, volume: u32) -> DbResult<()> {
        let pid = self.db.active_profile_id();
        let clamped = volume.min(150) as i64;
        let now = Utc::now().to_rfc3339();
        self.db.with_conn(|c| {
            c.execute(
                "INSERT INTO track_volumes (profile_id, track_identifier, volume, updated_at) VALUES (?, ?, ?, ?)
                 ON CONFLICT(profile_id, track_identifier) DO UPDATE SET volume = excluded.volume, updated_at = excluded.updated_at",
                params![pid, track_identifier, clamped, now],
            )?;
            Ok(())
        })
    }

    pub fn delete(&self, track_identifier: &str) -> DbResult<()> {
        let pid = self.db.active_profile_id();
        self.db.with_conn(|c| {
            c.execute(
                "DELETE FROM track_volumes WHERE profile_id = ? AND track_identifier = ?",
                params![pid, track_identifier],
            )?;
            Ok(())
        })
    }
}
