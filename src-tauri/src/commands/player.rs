use serde::Deserialize;
use tauri::{AppHandle, Manager, State};
use spotibai_core::{
    bands_vec_to_array, builtin_preset_by_name, preset_bands_vec, preset_normalized_array,
    resolve_eq_preset_alias, AudioFilterPreset, BridgeSettings, EqPresetRecord, EqualizerBand,
    HealthStatus, LoopMode, PlaybackStatus, PlayerState, QueueState, TimescaleState, Track,
    BUILTIN_EQ_PRESETS,
};
use spotibai_db::{EqRepo, GuildSettingsRow, SettingsRepo};
use crate::state::AppState;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateEqPresetRequest {
    pub name: String,
    pub bands: Vec<EqualizerBand>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlayerEqRequest {
    pub preset: Option<String>,
    pub bands: Option<Vec<EqualizerBand>>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlayerFilterRequest {
    pub filter: AudioFilterPreset,
    pub enabled: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlayerLoopRequest {
    #[serde(rename = "loop")]
    pub loop_mode: LoopMode,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlayerSeekRequest {
    pub position_ms: f64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlayerSkipRequest {
    #[allow(dead_code)]
    pub amount: Option<u32>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlayerTimescaleRequest {
    pub speed: Option<f32>,
    pub pitch: Option<f32>,
    pub rate: Option<f32>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlayerToggleFeatureRequest {
    pub enabled: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlayerVolumeRequest {
    pub volume: u32,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QueuePlayRequest {
    pub tracks: Vec<Track>,
    pub mode: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QueueJumpRequest {
    pub queue_item_id: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QueueMoveRequest {
    pub from_index: usize,
    pub to_index: usize,
}

fn emit_player(app: &AppHandle, p: &PlayerState) {
    if let Some(st) = app.try_state::<AppState>() {
        st.emit_to_main_if_awake(app, "player:update", p);
    }
}

fn emit_queue(app: &AppHandle, q: &QueueState) {
    if let Some(st) = app.try_state::<AppState>() {
        st.emit_to_main_if_awake(app, "queue:update", q);
    }
}

fn ensure_queue_id(mut t: Track) -> Track {
    if t.queue_item_id.is_none() {
        t.queue_item_id = Some(uuid::Uuid::new_v4().to_string());
    }
    t
}

#[tauri::command]
pub async fn health_get(state: State<'_, AppState>) -> Result<HealthStatus, String> {
    Ok(HealthStatus {
        ok: true,
        service: "kaijin".into(),
        version: env!("CARGO_PKG_VERSION").into(),
        engine_ready: true,
        audio_engine: state.sources.engine_status(),
        authenticated: true,
    })
}

fn build_bridge_settings(state: &AppState) -> BridgeSettings {
    let prefs = state.prefs.get_merged();
    let repo = SettingsRepo::new(state.db.clone());
    let guild = repo
        .get_guild_settings("local", 80)
        .unwrap_or_else(|_| GuildSettingsRow {
            guild_id: "local".into(),
            volume: 80,
            loop_mode: LoopMode::Off,
            autoplay: prefs.autoplay_enabled,
            eq_preset: "flat".into(),
            eq_bands: spotibai_core::create_flat_eq_bands(),
            active_filters: Vec::new(),
        });
    BridgeSettings {
        bridge_port: 0,
        music_dir: state.sources.local_music.music_dir().to_string_lossy().to_string(),
        default_volume: guild.volume,
        audio_engine_ready: true,
        spotify_configured: state.sources.spotify.is_oauth_configured(),
        loudness_normalization: prefs.loudness_normalization,
        loudness_mode: prefs.loudness_mode,
        smooth_volume_ramp: true,
        lan_remote_enabled: state.sources.lan_remote.status().enabled,
    }
}

#[tauri::command]
pub async fn settings_get(state: State<'_, AppState>) -> Result<BridgeSettings, String> {
    let st = state.inner().clone();
    tokio::task::spawn_blocking(move || build_bridge_settings(&st))
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn settings_patch(
    app: AppHandle,
    state: State<'_, AppState>,
    patch: serde_json::Value,
) -> Result<BridgeSettings, String> {
    let st = state.inner().clone();
    let bs = tokio::task::spawn_blocking(move || {
        let next_prefs = st.prefs.patch(patch.clone());
        if let Some(dir) = patch.get("musicDir").and_then(|v| v.as_str()) {
            if !dir.trim().is_empty() {
                st.sources
                    .local_music
                    .set_music_dir(std::path::PathBuf::from(dir));
            }
        }
        st.audio
            .set_crossfade(next_prefs.crossfade_enabled, next_prefs.crossfade_duration_sec as f32);
        st.audio
            .set_loudness_config(next_prefs.loudness_normalization, next_prefs.loudness_mode);
        build_bridge_settings(&st)
    })
    .await
    .map_err(|e| e.to_string())?;
    state.emit_to_main_if_awake(&app, "settings:update", &bs);
    Ok(bs)
}

#[tauri::command]
pub async fn player_get(state: State<'_, AppState>) -> Result<serde_json::Value, String> {
    let (player, queue) = state.audio.snapshot_state();
    Ok(serde_json::json!({ "player": player, "queue": queue }))
}

#[tauri::command]
pub async fn player_toggle(app: AppHandle, state: State<'_, AppState>) -> Result<PlayerState, String> {
    let (mut p, q) = state.audio.snapshot_state();
    if p.status == PlaybackStatus::Playing {
        state.audio.pause();
        p.status = PlaybackStatus::Paused;
        p.playing = false;
        p.paused = true;
    } else if p.current_track.is_some() {
        let _ = state.audio.resume();
        p.status = PlaybackStatus::Playing;
        p.playing = true;
        p.paused = false;
    }
    state.audio.sync_from_ui(p.clone(), q);
    emit_player(&app, &p);
    Ok(p)
}

#[tauri::command]
pub async fn player_pause(app: AppHandle, state: State<'_, AppState>) -> Result<PlayerState, String> {
    state.audio.pause();
    let (mut p, q) = state.audio.snapshot_state();
    p.status = PlaybackStatus::Paused;
    p.playing = false;
    p.paused = true;
    state.audio.sync_from_ui(p.clone(), q);
    emit_player(&app, &p);
    Ok(p)
}

#[tauri::command]
pub async fn player_resume(app: AppHandle, state: State<'_, AppState>) -> Result<PlayerState, String> {
    let _ = state.audio.resume();
    let (mut p, q) = state.audio.snapshot_state();
    if p.current_track.is_some() {
        p.status = PlaybackStatus::Playing;
        p.playing = true;
        p.paused = false;
    }
    state.audio.sync_from_ui(p.clone(), q);
    emit_player(&app, &p);
    Ok(p)
}

#[tauri::command]
pub async fn player_replay(app: AppHandle, state: State<'_, AppState>) -> Result<PlayerState, String> {
    state.audio.seek(0.0);
    let (mut p, q) = state.audio.snapshot_state();
    p.position_ms = 0.0;
    state.audio.sync_from_ui(p.clone(), q);
    emit_player(&app, &p);
    Ok(p)
}

#[tauri::command]
pub async fn player_stop(app: AppHandle, state: State<'_, AppState>) -> Result<PlayerState, String> {
    let st = state.inner().clone();
    let (p, q) = tokio::task::spawn_blocking(move || {
        st.audio.stop();
        let (mut p, mut q) = st.audio.snapshot_state();
        p.status = PlaybackStatus::Idle;
        p.playing = false;
        p.paused = false;
        p.position_ms = 0.0;
        p.current_track = None;
        q.current = None;
        st.audio.sync_from_ui(p.clone(), q.clone());
        (p, q)
    })
    .await
    .map_err(|e| e.to_string())?;
    emit_player(&app, &p);
    emit_queue(&app, &q);
    Ok(p)
}

#[tauri::command]
pub async fn player_previous(app: AppHandle, state: State<'_, AppState>) -> Result<PlayerState, String> {
    let (mut p, mut q) = state.audio.snapshot_state();
    if state.audio.position_ms() > 3500.0 || q.previous.is_empty() {
        state.audio.seek(0.0);
        p.position_ms = 0.0;
        state.audio.sync_from_ui(p.clone(), q);
        emit_player(&app, &p);
        return Ok(p);
    }
    if let Some(prev) = q.previous.pop() {
        if let Some(cur) = q.current.take() {
            q.upcoming.insert(0, ensure_queue_id(cur));
        }
        p.current_track = Some(prev.clone());
        p.position_ms = 0.0;
        p.status = PlaybackStatus::Buffering;
        q.current = Some(prev);
        q.total_duration_ms = q.upcoming.iter().map(|t| t.duration_ms).sum();
        p.queue_length = q.upcoming.len();
        state.audio.sync_from_ui(p.clone(), q.clone());
        emit_player(&app, &p);
        emit_queue(&app, &q);
    }
    Ok(p)
}

#[tauri::command]
pub async fn player_skip(
    app: AppHandle,
    state: State<'_, AppState>,
    _payload: Option<PlayerSkipRequest>,
) -> Result<PlayerState, String> {
    let (mut p, mut q) = state.audio.snapshot_state();
    if !q.upcoming.is_empty() {
        let next_item = q.upcoming.remove(0);
        if let Some(cur) = q.current.take() {
            q.previous.push(cur);
            if q.previous.len() > 100 {
                q.previous.remove(0);
            }
        }
        p.current_track = Some(next_item.clone());
        p.position_ms = 0.0;
        p.status = PlaybackStatus::Buffering;
        q.current = Some(next_item);
        q.total_duration_ms = q.upcoming.iter().map(|t| t.duration_ms).sum();
        p.queue_length = q.upcoming.len();
    } else {
        state.audio.stop();
        p.status = PlaybackStatus::Idle;
        p.playing = false;
        p.paused = false;
        p.position_ms = 0.0;
        p.current_track = None;
        q.current = None;
        q.total_duration_ms = 0.0;
        p.queue_length = 0;
    }
    state.audio.sync_from_ui(p.clone(), q.clone());
    emit_player(&app, &p);
    emit_queue(&app, &q);
    Ok(p)
}

#[tauri::command]
pub async fn player_seek(
    app: AppHandle,
    state: State<'_, AppState>,
    payload: PlayerSeekRequest,
) -> Result<PlayerState, String> {
    state.audio.seek(payload.position_ms);
    let (mut p, q) = state.audio.snapshot_state();
    p.position_ms = payload.position_ms;
    state.audio.sync_from_ui(p.clone(), q);
    emit_player(&app, &p);
    Ok(p)
}

#[tauri::command]
pub async fn player_volume(
    app: AppHandle,
    state: State<'_, AppState>,
    payload: PlayerVolumeRequest,
) -> Result<PlayerState, String> {
    let vol = payload.volume.clamp(0, 150);
    state.audio.set_volume(vol as f32, false);
    let (mut p, q) = state.audio.snapshot_state();
    p.volume = vol;
    state.audio.sync_from_ui(p.clone(), q);
    emit_player(&app, &p);
    Ok(p)
}

#[tauri::command]
pub async fn player_loop(
    app: AppHandle,
    state: State<'_, AppState>,
    payload: PlayerLoopRequest,
) -> Result<PlayerState, String> {
    let (mut p, q) = state.audio.snapshot_state();
    p.loop_mode = payload.loop_mode;
    state.audio.sync_from_ui(p.clone(), q);
    emit_player(&app, &p);
    Ok(p)
}

#[tauri::command]
pub async fn player_shuffle(app: AppHandle, state: State<'_, AppState>) -> Result<QueueState, String> {
    let (p, mut q) = state.audio.snapshot_state();
    let mut seed = chrono::Utc::now().timestamp_nanos_opt().unwrap_or(1) as u64;
    let n = q.upcoming.len();
    for i in (1..n).rev() {
        seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
        let j = (seed as usize) % (i + 1);
        q.upcoming.swap(i, j);
    }
    state.audio.sync_from_ui(p, q.clone());
    emit_queue(&app, &q);
    Ok(q)
}

#[tauri::command]
pub async fn player_autoplay(
    app: AppHandle,
    state: State<'_, AppState>,
    payload: PlayerToggleFeatureRequest,
) -> Result<PlayerState, String> {
    let (mut p, q) = state.audio.snapshot_state();
    p.autoplay = payload.enabled;
    state.audio.set_autoplay(payload.enabled);
    state.audio.sync_from_ui(p.clone(), q);
    emit_player(&app, &p);
    Ok(p)
}

#[tauri::command]
pub async fn player_sync(
    state: State<'_, AppState>,
    player: PlayerState,
    queue: QueueState,
) -> Result<(), String> {
    state.audio.sync_from_ui(player, queue);
    Ok(())
}

#[tauri::command]
pub async fn player_eq(
    app: AppHandle,
    state: State<'_, AppState>,
    payload: PlayerEqRequest,
) -> Result<PlayerState, String> {
    let st = state.inner().clone();
    let p = tokio::task::spawn_blocking(move || {
        let (mut p, q) = st.audio.snapshot_state();
        if let Some(ref preset_name) = payload.preset {
            let resolved = resolve_eq_preset_alias(preset_name);
            if let Some(meta) = builtin_preset_by_name(&resolved) {
                st.audio.set_eq_bands(preset_normalized_array(meta));
                p.filters.eq_preset = meta.id.to_string();
                p.filters.eq_bands = preset_bands_vec(meta);
            } else if let Ok(Some(custom)) = EqRepo::new(st.db.clone()).get_by_name(preset_name) {
                st.audio.set_eq_bands(bands_vec_to_array(&custom.bands));
                p.filters.eq_preset = custom.name;
                p.filters.eq_bands = custom.bands;
            }
        } else if let Some(bands) = payload.bands {
            st.audio.set_eq_bands(bands_vec_to_array(&bands));
            p.filters.eq_preset = "custom".into();
            p.filters.eq_bands = bands;
        }
        st.audio.sync_from_ui(p.clone(), q);
        p
    })
    .await
    .map_err(|e| e.to_string())?;
    emit_player(&app, &p);
    Ok(p)
}

#[tauri::command]
pub async fn player_eq_presets_get(state: State<'_, AppState>) -> Result<serde_json::Value, String> {
    let st = state.inner().clone();
    tokio::task::spawn_blocking(move || {
        let mut presets: Vec<EqPresetRecord> = BUILTIN_EQ_PRESETS
            .iter()
            .map(|m| EqPresetRecord {
                name: m.id.to_string(),
                is_builtin: true,
                bands: preset_bands_vec(m),
            })
            .collect();
        let custom = EqRepo::new(st.db.clone())
            .list()
            .map_err(|e| e.to_string())?;
        presets.extend(custom);
        Ok(serde_json::json!({ "presets": presets }))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn player_eq_presets_create(
    state: State<'_, AppState>,
    payload: CreateEqPresetRequest,
) -> Result<EqPresetRecord, String> {
    let st = state.inner().clone();
    tokio::task::spawn_blocking(move || {
        EqRepo::new(st.db.clone())
            .save(&payload.name, &payload.bands)
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn player_eq_presets_delete(
    state: State<'_, AppState>,
    name: String,
) -> Result<serde_json::Value, String> {
    let st = state.inner().clone();
    tokio::task::spawn_blocking(move || {
        EqRepo::new(st.db.clone())
            .delete(&name)
            .map_err(|e| e.to_string())?;
        Ok(serde_json::json!({ "deleted": true, "name": name }))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn player_filter(
    app: AppHandle,
    state: State<'_, AppState>,
    payload: PlayerFilterRequest,
) -> Result<PlayerState, String> {
    let (mut p, q) = state.audio.snapshot_state();
    if payload.enabled {
        if !p.filters.active_presets.contains(&payload.filter) {
            p.filters.active_presets.push(payload.filter);
        }
    } else {
        p.filters.active_presets.retain(|f| *f != payload.filter);
    }
    state.audio.set_filter_presets(p.filters.active_presets.clone());
    state.audio.sync_from_ui(p.clone(), q);
    emit_player(&app, &p);
    Ok(p)
}

#[tauri::command]
pub async fn player_timescale(
    app: AppHandle,
    state: State<'_, AppState>,
    payload: PlayerTimescaleRequest,
) -> Result<PlayerState, String> {
    let (mut p, q) = state.audio.snapshot_state();
    let mut fx = state.prefs.get_merged().speed_fx;
    if let Some(s) = payload.speed {
        fx.speed = s.clamp(0.5, 2.0);
    }
    if let Some(pt) = payload.pitch {
        fx.pitch_semitones = pt.clamp(-12.0, 12.0);
    }
    state.audio.set_speed_fx(fx.clone());
    p.filters.timescale = Some(TimescaleState {
        speed: fx.speed,
        pitch: 2.0f32.powf(fx.pitch_semitones / 12.0),
        rate: payload.rate.unwrap_or(1.0).clamp(0.5, 2.0),
    });
    state.audio.sync_from_ui(p.clone(), q);
    emit_player(&app, &p);
    Ok(p)
}

#[tauri::command]
pub async fn queue_get(state: State<'_, AppState>) -> Result<QueueState, String> {
    Ok(state.audio.snapshot_state().1)
}

#[tauri::command]
pub async fn queue_play(
    app: AppHandle,
    state: State<'_, AppState>,
    payload: QueuePlayRequest,
) -> Result<serde_json::Value, String> {
    let (mut p, mut q) = state.audio.snapshot_state();
    let tracks: Vec<Track> = payload.tracks.into_iter().map(ensure_queue_id).collect();
    let added_count = tracks.len();
    if let Some(first) = tracks.first().cloned() {
        let mode = payload.mode.as_deref().unwrap_or("append");
        let should_play_now = mode == "now" || mode == "replace" || q.current.is_none();
        if mode == "replace" {
            q.upcoming.clear();
            q.previous.clear();
        }
        if should_play_now {
            if let Some(cur) = q.current.take() {
                q.previous.push(cur);
            }
            p.current_track = Some(first.clone());
            p.position_ms = 0.0;
            p.status = PlaybackStatus::Buffering;
            q.current = Some(first);
            let rest: Vec<Track> = tracks.into_iter().skip(1).collect();
            if mode == "now" {
                for (i, item) in rest.into_iter().enumerate() {
                    q.upcoming.insert(i, item);
                }
            } else {
                q.upcoming.extend(rest);
            }
        } else if mode == "next" {
            for (i, track) in tracks.into_iter().enumerate() {
                q.upcoming.insert(i, track);
            }
        } else {
            q.upcoming.extend(tracks);
        }
    }
    q.total_duration_ms = q.upcoming.iter().map(|t| t.duration_ms).sum();
    p.queue_length = q.upcoming.len();
    state.audio.sync_from_ui(p.clone(), q.clone());
    emit_player(&app, &p);
    emit_queue(&app, &q);
    Ok(serde_json::json!({ "player": p, "queue": q, "addedCount": added_count }))
}

#[tauri::command]
pub async fn queue_jump(
    app: AppHandle,
    state: State<'_, AppState>,
    payload: QueueJumpRequest,
) -> Result<serde_json::Value, String> {
    let (mut p, mut q) = state.audio.snapshot_state();
    if let Some(idx) = q
        .upcoming
        .iter()
        .position(|i| i.queue_item_id.as_deref() == Some(payload.queue_item_id.as_str()))
    {
        if let Some(cur) = q.current.take() {
            q.previous.push(cur);
        }
        let skipped: Vec<Track> = q.upcoming.drain(0..idx).collect();
        q.previous.extend(skipped);
        let target = q.upcoming.remove(0);
        p.current_track = Some(target.clone());
        p.position_ms = 0.0;
        p.status = PlaybackStatus::Buffering;
        q.current = Some(target);
        q.total_duration_ms = q.upcoming.iter().map(|t| t.duration_ms).sum();
        p.queue_length = q.upcoming.len();
        state.audio.sync_from_ui(p.clone(), q.clone());
        emit_player(&app, &p);
        emit_queue(&app, &q);
    }
    Ok(serde_json::json!({ "player": p, "queue": q }))
}

#[tauri::command]
pub async fn queue_move(
    app: AppHandle,
    state: State<'_, AppState>,
    payload: QueueMoveRequest,
) -> Result<QueueState, String> {
    let (p, mut q) = state.audio.snapshot_state();
    if payload.from_index < q.upcoming.len() && payload.to_index < q.upcoming.len() {
        let item = q.upcoming.remove(payload.from_index);
        q.upcoming.insert(payload.to_index, item);
        state.audio.sync_from_ui(p, q.clone());
        emit_queue(&app, &q);
    }
    Ok(q)
}

#[tauri::command]
pub async fn queue_remove_item(
    app: AppHandle,
    state: State<'_, AppState>,
    queue_item_id: String,
) -> Result<QueueState, String> {
    let (mut p, mut q) = state.audio.snapshot_state();
    q.upcoming
        .retain(|i| i.queue_item_id.as_deref() != Some(queue_item_id.as_str()));
    q.total_duration_ms = q.upcoming.iter().map(|t| t.duration_ms).sum();
    p.queue_length = q.upcoming.len();
    state.audio.sync_from_ui(p, q.clone());
    emit_queue(&app, &q);
    Ok(q)
}

#[tauri::command]
pub async fn queue_clear(app: AppHandle, state: State<'_, AppState>) -> Result<QueueState, String> {
    let (mut p, mut q) = state.audio.snapshot_state();
    q.upcoming.clear();
    q.total_duration_ms = 0.0;
    p.queue_length = 0;
    state.audio.sync_from_ui(p, q.clone());
    emit_queue(&app, &q);
    Ok(q)
}
