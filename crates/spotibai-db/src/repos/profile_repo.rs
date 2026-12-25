use chrono::Utc;
use rusqlite::{params, OptionalExtension};
use uuid::Uuid;
use spotibai_core::{Profile, ProfilePreferences, ProfileSummaryCounts, PROFILE_AVATAR_COLORS};
use crate::client::Database;
use crate::error::{DbError, DbResult};

#[derive(Clone)]
pub struct ProfileRepo {
    db: Database,
}

impl ProfileRepo {
    pub fn new(db: Database) -> Self {
        Self { db }
    }

    pub fn count(&self) -> DbResult<u64> {
        self.db.with_conn(|c| {
            let cnt: i64 = c.query_row("SELECT COUNT(*) FROM profiles", [], |r| r.get(0))?;
            Ok(cnt.max(0) as u64)
        })
    }

    pub fn get_summary_counts(&self, profile_id: &str) -> DbResult<ProfileSummaryCounts> {
        self.db.with_conn(|c| {
            let playlists_count: i64 = c.query_row(
                "SELECT COUNT(*) FROM playlists WHERE profile_id = ?",
                params![profile_id],
                |r| r.get(0),
            )?;
            let favorites_count: i64 = c.query_row(
                "SELECT COUNT(*) FROM favorites WHERE profile_id = ?",
                params![profile_id],
                |r| r.get(0),
            )?;
            let (total_plays, total_duration_ms): (i64, i64) = c.query_row(
                "SELECT COALESCE(SUM(counted_play), 0), COALESCE(SUM(listened_ms), 0)
                 FROM listening_history WHERE profile_id = ? AND is_legacy = 0",
                params![profile_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )?;
            Ok(ProfileSummaryCounts {
                playlists_count: playlists_count.max(0) as u64,
                favorites_count: favorites_count.max(0) as u64,
                total_plays: total_plays.max(0) as u64,
                total_duration_ms: total_duration_ms.max(0) as u64,
            })
        })
    }

    pub fn list(&self) -> DbResult<Vec<Profile>> {
        let mut profiles = self.db.with_conn(|c| {
            let mut stmt = c.prepare_cached(
                "SELECT id, name, avatar_path, avatar_color, created_at, last_used_at
                 FROM profiles ORDER BY last_used_at DESC, created_at ASC",
            )?;
            let rows = stmt.query_map([], |r| {
                Ok(Profile {
                    id: r.get(0)?,
                    name: r.get(1)?,
                    avatar_path: r.get(2)?,
                    avatar_color: r.get(3)?,
                    avatar_data_url: None,
                    created_at: r.get(4)?,
                    last_used_at: r.get(5)?,
                    stats: None,
                })
            })?;
            rows.collect::<Result<Vec<_>, _>>().map_err(Into::into)
        })?;
        for p in &mut profiles {
            p.stats = self.get_summary_counts(&p.id).ok();
        }
        Ok(profiles)
    }

    pub fn get_by_id(&self, id: &str) -> DbResult<Option<Profile>> {
        let found = self.db.with_conn(|c| {
            c.query_row(
                "SELECT id, name, avatar_path, avatar_color, created_at, last_used_at
                 FROM profiles WHERE id = ?",
                params![id],
                |r| {
                    Ok(Profile {
                        id: r.get(0)?,
                        name: r.get(1)?,
                        avatar_path: r.get(2)?,
                        avatar_color: r.get(3)?,
                        avatar_data_url: None,
                        created_at: r.get(4)?,
                        last_used_at: r.get(5)?,
                        stats: None,
                    })
                },
            )
            .optional()
            .map_err(Into::into)
        })?;
        if let Some(mut p) = found {
            p.stats = self.get_summary_counts(&p.id).ok();
            Ok(Some(p))
        } else {
            Ok(None)
        }
    }

    pub fn get_active_profile_id(&self) -> String {
        self.db.active_profile_id()
    }

    pub fn set_active_profile_id(&self, profile_id: &str) -> DbResult<()> {
        let now = Utc::now().to_rfc3339();
        self.db.with_conn(|c| {
            let exists: bool = c.query_row(
                "SELECT EXISTS(SELECT 1 FROM profiles WHERE id = ?)",
                params![profile_id],
                |r| r.get(0),
            )?;
            if !exists {
                return Err(DbError::not_found("PROFILE_NOT_FOUND", format!("Profile '{profile_id}' not found")));
            }
            c.execute(
                "INSERT INTO app_settings (key, value, updated_at) VALUES ('active_profile_id', ?, ?)
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
                params![profile_id, now],
            )?;
            c.execute(
                "UPDATE profiles SET last_used_at = ? WHERE id = ?",
                params![now, profile_id],
            )?;
            Ok(())
        })
    }

    pub fn create(
        &self,
        name: &str,
        avatar_color: Option<&str>,
        avatar_path: Option<&str>,
        initial_prefs: Option<&ProfilePreferences>,
    ) -> DbResult<Profile> {
        let trimmed = name.trim();
        if trimmed.is_empty() {
            return Err(DbError::bad_request("INVALID_NAME", "Profile name is required"));
        }
        let id = format!("p_{}", &Uuid::new_v4().simple().to_string()[..12]);
        let color = avatar_color.unwrap_or(PROFILE_AVATAR_COLORS[0]).to_string();
        let now = Utc::now().to_rfc3339();
        let prefs = initial_prefs.cloned().unwrap_or_default();
        let prefs_json = serde_json::to_string(&prefs)?;
        self.db.with_conn_mut(|c| {
            let tx = c.transaction()?;
            tx.execute(
                "INSERT INTO profiles (id, name, avatar_path, avatar_color, created_at, last_used_at)
                 VALUES (?, ?, ?, ?, ?, ?)",
                params![id, trimmed, avatar_path, color, now, now],
            )?;
            tx.execute(
                "INSERT INTO profile_preferences (profile_id, payload_json, updated_at)
                 VALUES (?, ?, ?)",
                params![id, prefs_json, now],
            )?;
            tx.commit()?;
            Ok(Profile {
                id,
                name: trimmed.to_string(),
                avatar_path: avatar_path.map(str::to_string),
                avatar_color: color,
                avatar_data_url: None,
                created_at: now.clone(),
                last_used_at: now,
                stats: Some(ProfileSummaryCounts::default()),
            })
        })
    }

    pub fn update(
        &self,
        id: &str,
        name: Option<&str>,
        avatar_color: Option<&str>,
        avatar_path: Option<Option<&str>>,
    ) -> DbResult<Profile> {
        let existing = self.get_by_id(id)?
            .ok_or_else(|| DbError::not_found("PROFILE_NOT_FOUND", format!("Profile '{id}' not found")))?;
        let next_name = name.map(str::trim).filter(|s| !s.is_empty()).unwrap_or(&existing.name);
        let next_color = avatar_color.unwrap_or(&existing.avatar_color);
        let next_avatar = match avatar_path {
            Some(p) => p,
            None => existing.avatar_path.as_deref(),
        };
        self.db.with_conn(|c| {
            c.execute(
                "UPDATE profiles SET name = ?, avatar_color = ?, avatar_path = ? WHERE id = ?",
                params![next_name, next_color, next_avatar, id],
            )?;
            Ok(())
        })?;
        self.get_by_id(id)?
            .ok_or_else(|| DbError::not_found("PROFILE_NOT_FOUND", "Profile vanished"))
    }

    pub fn delete(&self, id: &str) -> DbResult<(bool, String)> {
        let total = self.count()?;
        if total <= 1 {
            return Err(DbError::bad_request(
                "LAST_PROFILE_PROTECTED",
                "Cannot delete the last remaining profile",
            ));
        }
        let active_id = self.get_active_profile_id();
        let was_active = active_id == id;
        let next_active = self.db.with_conn(|c| {
            let deleted = c.execute("DELETE FROM profiles WHERE id = ?", params![id])?;
            if deleted == 0 {
                return Err(DbError::not_found("PROFILE_NOT_FOUND", format!("Profile '{id}' not found")));
            }
            if was_active {
                let fallback: String = c.query_row(
                    "SELECT id FROM profiles ORDER BY last_used_at DESC, created_at ASC LIMIT 1",
                    [],
                    |r| r.get(0),
                )?;
                let now = Utc::now().to_rfc3339();
                c.execute(
                    "INSERT INTO app_settings (key, value, updated_at) VALUES ('active_profile_id', ?, ?)
                     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
                    params![fallback, now],
                )?;
                Ok(fallback)
            } else {
                Ok(active_id)
            }
        })?;
        Ok((was_active, next_active))
    }

    pub fn get_preferences(&self, profile_id: &str) -> DbResult<ProfilePreferences> {
        self.db.with_conn(|c| {
            let json: Option<String> = c
                .query_row(
                    "SELECT payload_json FROM profile_preferences WHERE profile_id = ?",
                    params![profile_id],
                    |r| r.get(0),
                )
                .optional()?;
            if let Some(raw) = json {
                if let Ok(parsed) = serde_json::from_str::<ProfilePreferences>(&raw) {
                    return Ok(parsed);
                }
            }
            Ok(ProfilePreferences::default())
        })
    }

    pub fn save_preferences(&self, profile_id: &str, prefs: &ProfilePreferences) -> DbResult<ProfilePreferences> {
        let json = serde_json::to_string(prefs)?;
        let now = Utc::now().to_rfc3339();
        self.db.with_conn(|c| {
            c.execute(
                "INSERT INTO profile_preferences (profile_id, payload_json, updated_at) VALUES (?, ?, ?)
                 ON CONFLICT(profile_id) DO UPDATE SET payload_json = excluded.payload_json, updated_at = excluded.updated_at",
                params![profile_id, json, now],
            )?;
            Ok(prefs.clone())
        })
    }
}
