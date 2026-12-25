use chrono::Utc;
use rusqlite::params;
use spotibai_core::SearchHistoryItem;
use crate::client::Database;
use crate::error::DbResult;

const MAX_ENTRIES_PER_PROFILE: i64 = 50;

#[derive(Clone)]
pub struct SearchHistoryRepo {
    db: Database,
}

impl SearchHistoryRepo {
    pub fn new(db: Database) -> Self {
        Self { db }
    }

    pub fn list(&self, limit: usize) -> DbResult<Vec<SearchHistoryItem>> {
        let pid = self.db.active_profile_id();
        let capped = limit.clamp(1, 50) as i64;
        self.db.with_conn(|c| {
            let mut stmt = c.prepare_cached(
                "SELECT id, query, source, searched_at FROM search_history
                 WHERE profile_id = ? ORDER BY searched_at DESC, id DESC LIMIT ?",
            )?;
            let rows = stmt.query_map(params![pid, capped], |r| {
                Ok(SearchHistoryItem {
                    id: r.get(0)?,
                    query: r.get(1)?,
                    source: r.get(2)?,
                    searched_at: r.get(3)?,
                })
            })?;
            rows.collect::<Result<Vec<_>, _>>().map_err(Into::into)
        })
    }

    pub fn record(&self, query: &str, source: &str) -> DbResult<Option<SearchHistoryItem>> {
        let trimmed = query.trim();
        if trimmed.is_empty() {
            return Ok(None);
        }
        let pid = self.db.active_profile_id();
        let now = Utc::now().to_rfc3339();
        self.db.with_conn(|c| {
            c.execute(
                "DELETE FROM search_history WHERE profile_id = ? AND LOWER(query) = LOWER(?)",
                params![pid, trimmed],
            )?;
            c.execute(
                "INSERT INTO search_history (profile_id, query, source, searched_at) VALUES (?, ?, ?, ?)",
                params![pid, trimmed, source, now],
            )?;
            let id = c.last_insert_rowid();
            c.execute(
                "DELETE FROM search_history WHERE profile_id = ? AND id NOT IN (
                   SELECT id FROM search_history WHERE profile_id = ? ORDER BY searched_at DESC, id DESC LIMIT ?
                 )",
                params![pid, pid, MAX_ENTRIES_PER_PROFILE],
            )?;
            Ok(Some(SearchHistoryItem {
                id,
                query: trimmed.to_string(),
                source: source.to_string(),
                searched_at: now,
            }))
        })
    }

    pub fn clear(&self) -> DbResult<u64> {
        let pid = self.db.active_profile_id();
        self.db.with_conn(|c| {
            let deleted = c.execute("DELETE FROM search_history WHERE profile_id = ?", params![pid])?;
            Ok(deleted as u64)
        })
    }
}
