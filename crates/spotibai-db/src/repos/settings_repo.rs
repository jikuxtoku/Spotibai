use std::collections::HashMap;
use chrono::Utc;
use rusqlite::{params, OptionalExtension};
use spotibai_core::{AudioFilterPreset, EqualizerBand, LoopMode};
use crate::client::Database;
use crate::error::DbResult;

#[derive(Debug, Clone)]
pub struct GuildSettingsRow {
    pub guild_id: String,
    pub volume: u32,
    pub loop_mode: LoopMode,
    pub autoplay: bool,
    pub eq_preset: String,
    pub eq_bands: Vec<EqualizerBand>,
    pub active_filters: Vec<AudioFilterPreset>,
}

#[derive(Clone)]
pub struct SettingsRepo {
    db: Database,
}

impl SettingsRepo {
    pub fn new(db: Database) -> Self {
        Self { db }
    }

    pub fn get_app_setting(&self, key: &str) -> DbResult<Option<String>> {
        self.db.with_conn(|c| {
            c.query_row(
                "SELECT value FROM app_settings WHERE key = ?",
                params![key],
                |r| r.get(0),
            )
            .optional()
            .map_err(Into::into)
        })
    }

    pub fn set_app_setting(&self, key: &str, value: &str) -> DbResult<()> {
        let now = Utc::now().to_rfc3339();
        self.db.with_conn(|c| {
            c.execute(
                "INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
                params![key, value, now],
            )?;
            Ok(())
        })
    }

    pub fn delete_app_setting(&self, key: &str) -> DbResult<()> {
        self.db.with_conn(|c| {
            c.execute("DELETE FROM app_settings WHERE key = ?", params![key])?;
            Ok(())
        })
    }

    pub fn get_all_app_settings(&self) -> DbResult<HashMap<String, String>> {
        self.db.with_conn(|c| {
            let mut stmt = c.prepare("SELECT key, value FROM app_settings")?;
            let rows = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?;
            let mut map = HashMap::new();
            for r in rows {
                let (k, v) = r?;
                map.insert(k, v);
            }
            Ok(map)
        })
    }

    pub fn get_guild_settings(&self, guild_id: &str, fallback_volume: u32) -> DbResult<GuildSettingsRow> {
        self.db.with_conn(|c| {
            let row = c
                .query_row(
                    "SELECT guild_id, volume, loop_mode, autoplay, eq_preset, eq_bands_json, active_filters_json
                     FROM guild_settings WHERE guild_id = ?",
                    params![guild_id],
                    |r| {
                        let loop_s: String = r.get(2)?;
                        let loop_mode = match loop_s.as_str() {
                            "track" => LoopMode::Track,
                            "queue" => LoopMode::Queue,
                            _ => LoopMode::Off,
                        };
                        let eq_json: Option<String> = r.get(5)?;
                        let filters_json: String = r.get(6)?;
                        Ok(GuildSettingsRow {
                            guild_id: r.get(0)?,
                            volume: r.get::<_, i64>(1)?.clamp(0, 150) as u32,
                            loop_mode,
                            autoplay: r.get::<_, i64>(3)? != 0,
                            eq_preset: r.get(4)?,
                            eq_bands: eq_json
                                .and_then(|j| serde_json::from_str(&j).ok())
                                .unwrap_or_default(),
                            active_filters: serde_json::from_str(&filters_json).unwrap_or_default(),
                        })
                    },
                )
                .optional()?;
            Ok(row.unwrap_or_else(|| GuildSettingsRow {
                guild_id: guild_id.to_string(),
                volume: fallback_volume,
                loop_mode: LoopMode::Off,
                autoplay: true,
                eq_preset: "flat".to_string(),
                eq_bands: spotibai_core::create_flat_eq_bands(),
                active_filters: Vec::new(),
            }))
        })
    }

    pub fn save_guild_settings(&self, row: &GuildSettingsRow) -> DbResult<()> {
        let now = Utc::now().to_rfc3339();
        let loop_s = match row.loop_mode {
            LoopMode::Off => "off",
            LoopMode::Track => "track",
            LoopMode::Queue => "queue",
        };
        let eq_json = serde_json::to_string(&row.eq_bands)?;
        let filters_json = serde_json::to_string(&row.active_filters)?;
        self.db.with_conn(|c| {
            c.execute(
                "INSERT INTO guild_settings (guild_id, volume, loop_mode, autoplay, eq_preset, eq_bands_json, active_filters_json, updated_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                 ON CONFLICT(guild_id) DO UPDATE SET
                   volume = excluded.volume,
                   loop_mode = excluded.loop_mode,
                   autoplay = excluded.autoplay,
                   eq_preset = excluded.eq_preset,
                   eq_bands_json = excluded.eq_bands_json,
                   active_filters_json = excluded.active_filters_json,
                   updated_at = excluded.updated_at",
                params![row.guild_id, row.volume as i64, loop_s, row.autoplay as i64, row.eq_preset, eq_json, filters_json, now],
            )?;
            Ok(())
        })
    }
}
