use chrono::Utc;
use rusqlite::{params, OptionalExtension};
use spotibai_core::{PlaybackSession, Track};
use crate::client::Database;
use crate::error::DbResult;

fn sanitize_restored_track(t: &mut Track) {
    if t.duration_ms > 0.0 && (t.is_stream || !t.is_seekable) {
        t.is_stream = false;
        t.is_seekable = true;
    }
}

#[derive(Clone)]
pub struct SessionRepo {
    db: Database,
}

impl SessionRepo {
    pub fn new(db: Database) -> Self {
        Self { db }
    }

    pub fn get(&self) -> DbResult<Option<PlaybackSession>> {
        let pid = self.db.active_profile_id();
        self.db.with_conn(|c| {
            let raw: Option<String> = c
                .query_row(
                    "SELECT payload_json FROM session_state WHERE profile_id = ?",
                    params![pid],
                    |r| r.get(0),
                )
                .optional()?;
            let Some(json) = raw else {
                return Ok(None);
            };
            let Ok(mut session) = serde_json::from_str::<PlaybackSession>(&json) else {
                return Ok(None);
            };
            if let Some(ref mut cur) = session.current_track {
                sanitize_restored_track(cur);
            }
            for t in &mut session.upcoming {
                sanitize_restored_track(t);
            }
            for t in &mut session.previous {
                sanitize_restored_track(t);
            }
            Ok(Some(session))
        })
    }

    pub fn save(&self, session: &PlaybackSession) -> DbResult<()> {
        let pid = self.db.active_profile_id();
        let json = serde_json::to_string(session)?;
        let now = Utc::now().to_rfc3339();
        self.db.with_conn(|c| {
            c.execute(
                "INSERT INTO session_state (profile_id, payload_json, updated_at) VALUES (?, ?, ?)
                 ON CONFLICT(profile_id) DO UPDATE SET payload_json = excluded.payload_json, updated_at = excluded.updated_at",
                params![pid, json, now],
            )?;
            Ok(())
        })
    }

    pub fn clear(&self) -> DbResult<()> {
        let pid = self.db.active_profile_id();
        self.db.with_conn(|c| {
            c.execute("DELETE FROM session_state WHERE profile_id = ?", params![pid])?;
            Ok(())
        })
    }
}
