use std::collections::HashMap;
use chrono::Utc;
use rusqlite::{params, OptionalExtension};
use serde::{de::DeserializeOwned, Serialize};
use crate::client::Database;
use crate::error::DbResult;
use spotibai_core::CacheStats;

fn namespace_cap(ns: &str) -> i64 {
    match ns {
        "lyrics" => 400,
        "search" => 300,
        "palette" => 500,
        "artwork" => 300,
        "stream" => 200,
        _ => 300,
    }
}

#[derive(Clone)]
pub struct CacheRepo {
    db: Database,
}

impl CacheRepo {
    pub fn new(db: Database) -> Self {
        Self { db }
    }

    pub fn get<T: DeserializeOwned>(&self, ns: &str, key: &str) -> DbResult<Option<T>> {
        let full_key = format!("{ns}:{key}");
        let now_ms = Utc::now().timestamp_millis();
        self.db.with_conn(|c| {
            let row: Option<(String, i64)> = c
                .query_row(
                    "SELECT payload_json, expires_at FROM local_cache WHERE cache_key = ?",
                    params![full_key],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .optional()?;
            let Some((payload, expires_at)) = row else {
                return Ok(None);
            };
            if expires_at <= now_ms {
                let _ = c.execute("DELETE FROM local_cache WHERE cache_key = ?", params![full_key]);
                return Ok(None);
            }
            let _ = c.execute(
                "UPDATE local_cache SET last_accessed_at = ? WHERE cache_key = ?",
                params![now_ms, full_key],
            );
            match serde_json::from_str::<T>(&payload) {
                Ok(v) => Ok(Some(v)),
                Err(_) => Ok(None),
            }
        })
    }

    pub fn set<T: Serialize>(&self, ns: &str, key: &str, value: &T, ttl_ms: i64) -> DbResult<()> {
        let full_key = format!("{ns}:{key}");
        let now_ms = Utc::now().timestamp_millis();
        let payload = serde_json::to_string(value)?;
        let size_bytes = payload.len() as i64;
        let expires_at = now_ms + ttl_ms.max(1000);
        self.db.with_conn(|c| {
            c.execute(
                "INSERT INTO local_cache (cache_key, namespace, payload_json, size_bytes, expires_at, last_accessed_at)
                 VALUES (?, ?, ?, ?, ?, ?)
                 ON CONFLICT(cache_key) DO UPDATE SET
                   payload_json = excluded.payload_json,
                   size_bytes = excluded.size_bytes,
                   expires_at = excluded.expires_at,
                   last_accessed_at = excluded.last_accessed_at",
                params![full_key, ns, payload, size_bytes, expires_at, now_ms],
            )?;
            Self::prune_conn(c, Some(ns), now_ms)?;
            Ok(())
        })
    }

    pub fn delete(&self, ns: &str, key: &str) -> DbResult<()> {
        let full_key = format!("{ns}:{key}");
        self.db.with_conn(|c| {
            c.execute("DELETE FROM local_cache WHERE cache_key = ?", params![full_key])?;
            Ok(())
        })
    }

    pub fn clear_all(&self) -> DbResult<()> {
        self.db.with_conn(|c| {
            c.execute("DELETE FROM local_cache", [])?;
            Ok(())
        })
    }

    fn prune_conn(c: &rusqlite::Connection, ns: Option<&str>, now_ms: i64) -> DbResult<()> {
        c.execute("DELETE FROM local_cache WHERE expires_at <= ?", params![now_ms])?;
        let namespaces: Vec<&str> = match ns {
            Some(one) => vec![one],
            None => vec!["lyrics", "search", "palette", "artwork", "stream"],
        };
        for n in namespaces {
            let cap = namespace_cap(n);
            let count: i64 = c.query_row(
                "SELECT COUNT(*) FROM local_cache WHERE namespace = ?",
                params![n],
                |r| r.get(0),
            )?;
            if count > cap {
                let excess = count - cap;
                c.execute(
                    "DELETE FROM local_cache WHERE cache_key IN (
                       SELECT cache_key FROM local_cache WHERE namespace = ?
                       ORDER BY last_accessed_at ASC LIMIT ?
                     )",
                    params![n, excess],
                )?;
            }
        }
        Ok(())
    }

    pub fn stats(&self) -> DbResult<CacheStats> {
        self.db.with_conn(|c| {
            let mut stmt = c.prepare(
                "SELECT namespace, COUNT(*), COALESCE(SUM(size_bytes), 0) FROM local_cache GROUP BY namespace",
            )?;
            let mut counts: HashMap<String, u64> = HashMap::new();
            let mut total_bytes = 0u64;
            let rows = stmt.query_map([], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?, r.get::<_, i64>(2)?))
            })?;
            for r in rows {
                let (ns, cnt, bytes) = r?;
                counts.insert(ns, cnt.max(0) as u64);
                total_bytes += bytes.max(0) as u64;
            }
            Ok(CacheStats {
                lyrics_count: counts.get("lyrics").copied().unwrap_or(0),
                search_count: counts.get("search").copied().unwrap_or(0),
                palette_count: counts.get("palette").copied().unwrap_or(0),
                artwork_count: counts.get("artwork").copied().unwrap_or(0),
                total_bytes,
            })
        })
    }
}
