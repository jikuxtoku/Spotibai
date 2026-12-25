use chrono::Utc;
use rusqlite::{params, OptionalExtension};
use spotibai_core::{
    array_to_bands_vec, bands_vec_to_array, resolve_eq_preset_alias, EqPresetRecord,
    EqualizerBand, BUILTIN_EQ_PRESET_NAMES,
};
use crate::client::Database;
use crate::error::{DbError, DbResult};

#[derive(Clone)]
pub struct EqRepo {
    db: Database,
}

impl EqRepo {
    pub fn new(db: Database) -> Self {
        Self { db }
    }

    pub fn list(&self) -> DbResult<Vec<EqPresetRecord>> {
        let pid = self.db.active_profile_id();
        self.db.with_conn(|c| {
            let mut stmt = c.prepare_cached(
                "SELECT name, bands_json, is_builtin FROM eq_presets
                 WHERE is_builtin = 1 OR profile_id = ?",
            )?;
            let mut builtins = Vec::new();
            let mut custom = Vec::new();
            let rows = stmt.query_map(params![pid], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, i64>(2)? != 0,
                ))
            })?;
            for r in rows {
                let (name, bands_json, is_builtin) = r?;
                let parsed: Vec<EqualizerBand> =
                    serde_json::from_str(&bands_json).unwrap_or_default();
                let normalized = array_to_bands_vec(&bands_vec_to_array(&parsed));
                let rec = EqPresetRecord { name, is_builtin, bands: normalized };
                if is_builtin {
                    builtins.push(rec);
                } else {
                    custom.push(rec);
                }
            }
            builtins.sort_by_key(|p| {
                let low = p.name.to_ascii_lowercase();
                BUILTIN_EQ_PRESET_NAMES
                    .iter()
                    .position(|n| *n == low)
                    .unwrap_or(999)
            });
            custom.sort_by(|a, b| a.name.to_ascii_lowercase().cmp(&b.name.to_ascii_lowercase()));
            builtins.extend(custom);
            Ok(builtins)
        })
    }

    pub fn get_by_name(&self, name: &str) -> DbResult<Option<EqPresetRecord>> {
        let resolved = resolve_eq_preset_alias(name);
        let pid = self.db.active_profile_id();
        self.db.with_conn(|c| {
            let row: Option<(String, String, i64)> = c
                .query_row(
                    "SELECT name, bands_json, is_builtin FROM eq_presets
                     WHERE (is_builtin = 1 AND LOWER(name) = ?)
                        OR (profile_id = ? AND LOWER(name) = ?)
                     ORDER BY is_builtin DESC LIMIT 1",
                    params![resolved, pid, resolved],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                )
                .optional()?;
            let Some((n, bands_json, is_builtin)) = row else {
                return Ok(None);
            };
            let parsed: Vec<EqualizerBand> = serde_json::from_str(&bands_json).unwrap_or_default();
            Ok(Some(EqPresetRecord {
                name: n,
                is_builtin: is_builtin != 0,
                bands: array_to_bands_vec(&bands_vec_to_array(&parsed)),
            }))
        })
    }

    pub fn save(&self, name: &str, bands: &[EqualizerBand]) -> DbResult<EqPresetRecord> {
        let trimmed = name.trim();
        let lower = trimmed.to_ascii_lowercase();
        if BUILTIN_EQ_PRESET_NAMES.iter().any(|n| *n == lower) {
            return Err(DbError::forbidden(
                "BUILTIN_PRESET_PROTECTED",
                format!("Built-in EQ preset '{trimmed}' cannot be overwritten"),
            ));
        }
        let pid = self.db.active_profile_id();
        let normalized = array_to_bands_vec(&bands_vec_to_array(bands));
        let json = serde_json::to_string(&normalized)?;
        let id = format!("{pid}:{lower}");
        let now = Utc::now().to_rfc3339();
        self.db.with_conn(|c| {
            c.execute(
                "INSERT INTO eq_presets (id, profile_id, name, bands_json, is_builtin, updated_at)
                 VALUES (?, ?, ?, ?, 0, ?)
                 ON CONFLICT(id) DO UPDATE SET name = excluded.name, bands_json = excluded.bands_json, updated_at = excluded.updated_at",
                params![id, pid, trimmed, json, now],
            )?;
            Ok(EqPresetRecord {
                name: trimmed.to_string(),
                is_builtin: false,
                bands: normalized,
            })
        })
    }

    pub fn delete(&self, name: &str) -> DbResult<()> {
        let trimmed = name.trim();
        let lower = trimmed.to_ascii_lowercase();
        if BUILTIN_EQ_PRESET_NAMES.iter().any(|n| *n == lower) {
            return Err(DbError::forbidden(
                "BUILTIN_PRESET_PROTECTED",
                format!("Built-in EQ preset '{trimmed}' cannot be deleted"),
            ));
        }
        let pid = self.db.active_profile_id();
        self.db.with_conn(|c| {
            let affected = c.execute(
                "DELETE FROM eq_presets WHERE profile_id = ? AND LOWER(name) = ? AND is_builtin = 0",
                params![pid, lower],
            )?;
            if affected == 0 {
                return Err(DbError::not_found(
                    "PRESET_NOT_FOUND",
                    format!("EQ preset '{trimmed}' not found"),
                ));
            }
            Ok(())
        })
    }
}
