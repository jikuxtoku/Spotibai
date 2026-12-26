use std::fs;
use base64::Engine as _;
use tauri::{AppHandle, State};
use tauri_plugin_dialog::DialogExt;
use spotibai_core::{DesktopPreferences, EngineStartupStatus};
use spotibai_platform_win::AppPaths;
use crate::image_baker::{bake_background_webp, baked_bg_filename, import_background_bytes};
use crate::state::AppState;

#[tauri::command]
pub async fn prefs_get(state: State<'_, AppState>) -> Result<DesktopPreferences, String> {
    let st = state.inner().clone();
    tokio::task::spawn_blocking(move || st.prefs.get_merged())
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn prefs_set(
    app: AppHandle,
    state: State<'_, AppState>,
    patch: serde_json::Value,
) -> Result<DesktopPreferences, String> {
    let st = state.inner().clone();
    let patch_clone = patch.clone();
    let next = tokio::task::spawn_blocking(move || {
        let next = st.prefs.patch(patch_clone);
        st.audio
            .set_crossfade(next.crossfade_enabled, next.crossfade_duration_sec as f32);
        st.audio
            .set_loudness_config(next.loudness_normalization, next.loudness_mode);
        st.audio.set_speed_fx(next.speed_fx.clone());
        st.audio
            .set_pause_on_device_change(next.pause_on_device_change);
        st.audio.set_autoplay(next.autoplay_enabled);
        st.sources
            .media_cache
            .set_max_cache_gb(next.max_cache_size_gb);
        next
    })
    .await
    .map_err(|e| e.to_string())?;

    if patch.get("efficiencyMode").is_some() || patch.get("performanceMode").is_some() {
        state.recompute_efficiency(&app, next.efficiency_mode);
    }

    if patch.get("theme").is_some() || patch.get("performanceMode").is_some() {
        let use_glass = next.theme.is_glass()
            && !next.performance_mode
            && !state.efficiency_state.read().active;
        state.apply_material_now(&app, next.theme, use_glass);
    }

    if patch.get("hotkeys").is_some() || patch.get("globalMediaKeysEnabled").is_some() {
        let hk = state.hotkeys.clone();
        let cfg = next.hotkeys.clone();
        let enabled = next.global_media_keys_enabled;
        let _ = tokio::task::spawn_blocking(move || {
            let _ = hk.register(&cfg, enabled);
        })
        .await;
    }

    if patch.get("discordRpcEnabled").is_some()
        || patch.get("discordRpcActivityType").is_some()
        || patch.get("discordRpcShowTimestamps").is_some()
        || patch.get("discordRpcHideWhenPaused").is_some()
        || patch.get("discordRpcShowSourceButton").is_some()
        || patch.get("discordRpcClientId").is_some()
    {
        state
            .discord_rpc
            .update_config(spotibai_platform_win::DiscordRpcConfig::from_prefs(&next));
    }

    Ok(next)
}

#[tauri::command]
pub async fn backgrounds_pick_and_import(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<serde_json::Value, String> {
    let st = state.inner().clone();
    tokio::task::spawn_blocking(move || {
        let picked = app
            .dialog()
            .file()
            .add_filter("Images", &["png", "jpg", "jpeg", "webp", "bmp", "gif"])
            .blocking_pick_file();
        let Some(file_path) = picked else {
            return serde_json::json!({ "ok": false, "canceled": true });
        };
        let Ok(path) = file_path.into_path() else {
            return serde_json::json!({ "ok": false, "error": "Invalid file path" });
        };
        let raw = match fs::read(&path) {
            Ok(b) => b,
            Err(e) => return serde_json::json!({ "ok": false, "error": e.to_string() }),
        };
        let (bytes, ext, width, height) = match import_background_bytes(&raw) {
            Ok(v) => v,
            Err(e) => return serde_json::json!({ "ok": false, "error": e }),
        };
        let pid = st.db.active_profile_id();
        let Some(dir) = st.paths.profile_backgrounds_dir(&pid) else {
            return serde_json::json!({ "ok": false, "error": "Invalid profile directory" });
        };
        let _ = fs::create_dir_all(&dir);
        let fname = format!("bg-{}.{}", chrono::Utc::now().timestamp_millis(), ext);
        let dst = dir.join(&fname);
        if let Err(e) = fs::write(&dst, &bytes) {
            return serde_json::json!({ "ok": false, "error": e.to_string() });
        }
        let url = format!("http://spotibai.localhost/background/{pid}/{fname}");
        serde_json::json!({
            "ok": true,
            "fileName": fname,
            "dataUrl": url,
            "width": width,
            "height": height,
        })
    })
    .await
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn backgrounds_read_data_url(
    state: State<'_, AppState>,
    file_name: String,
) -> Result<Option<String>, String> {
    let st = state.inner().clone();
    tokio::task::spawn_blocking(move || {
        let pid = st.db.active_profile_id();
        let dir = st.paths.profile_backgrounds_dir(&pid)?;
        let full = AppPaths::ensure_safe_child(&dir, &file_name)?;
        if full.exists() {
            Some(format!("http://spotibai.localhost/background/{pid}/{file_name}"))
        } else {
            None
        }
    })
    .await
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn backgrounds_save_baked(
    state: State<'_, AppState>,
    base_file_name: String,
    data_url: String,
    blur_px: f64,
    dim_percent: f64,
    dark: bool,
) -> Result<serde_json::Value, String> {
    let st = state.inner().clone();
    tokio::task::spawn_blocking(move || {
        let pid = st.db.active_profile_id();
        let Some(dir) = st.paths.profile_backgrounds_dir(&pid) else {
            return serde_json::json!({ "ok": false, "fileName": serde_json::Value::Null });
        };
        let baked_name = baked_bg_filename(&base_file_name, blur_px, dim_percent, dark);
        let dst = dir.join(&baked_name);

        let written = if let Some((_, b64)) = data_url.split_once(";base64,") {
            base64::engine::general_purpose::STANDARD
                .decode(b64)
                .ok()
                .and_then(|bytes| fs::write(&dst, bytes).ok())
                .is_some()
        } else if let Some(src) = AppPaths::ensure_safe_child(&dir, &base_file_name) {
            fs::read(src)
                .ok()
                .and_then(|raw| bake_background_webp(&raw, blur_px as f32, dim_percent as f32, dark).ok())
                .and_then(|bytes| fs::write(&dst, bytes).ok())
                .is_some()
        } else {
            false
        };
        if written {
            serde_json::json!({ "ok": true, "fileName": baked_name })
        } else {
            serde_json::json!({ "ok": false, "fileName": serde_json::Value::Null })
        }
    })
    .await
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn backgrounds_read_baked_data_url(
    state: State<'_, AppState>,
    base_file_name: String,
    blur_px: f64,
    dim_percent: f64,
    dark: bool,
) -> Result<Option<String>, String> {
    let st = state.inner().clone();
    tokio::task::spawn_blocking(move || {
        let pid = st.db.active_profile_id();
        let dir = st.paths.profile_backgrounds_dir(&pid)?;
        let baked_name = baked_bg_filename(&base_file_name, blur_px, dim_percent, dark);
        let dst = dir.join(&baked_name);
        if !dst.exists() {
            let src = AppPaths::ensure_safe_child(&dir, &base_file_name)?;
            let raw = fs::read(src).ok()?;
            let bytes = bake_background_webp(&raw, blur_px as f32, dim_percent as f32, dark).ok()?;
            let _ = fs::write(&dst, bytes);
        }
        Some(format!("http://spotibai.localhost/background/{pid}/{baked_name}"))
    })
    .await
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn backgrounds_bake_native(
    state: State<'_, AppState>,
    base_file_name: String,
    blur_px: f64,
    dim_percent: f64,
    dark: bool,
) -> Result<Option<String>, String> {
    backgrounds_read_baked_data_url(state, base_file_name, blur_px, dim_percent, dark).await
}

#[tauri::command]
pub async fn backgrounds_clear(state: State<'_, AppState>) -> Result<bool, String> {
    let st = state.inner().clone();
    tokio::task::spawn_blocking(move || {
        let pid = st.db.active_profile_id();
        if let Some(dir) = st.paths.profile_backgrounds_dir(&pid) {
            if let Ok(rd) = fs::read_dir(dir) {
                for e in rd.flatten() {
                    let _ = fs::remove_file(e.path());
                }
            }
        }
        true
    })
    .await
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn backend_get_status(state: State<'_, AppState>) -> Result<EngineStartupStatus, String> {
    Ok(state.engine_status.read().clone())
}

#[tauri::command]
pub async fn backend_restart(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<EngineStartupStatus, String> {
    let status = EngineStartupStatus {
        audio_engine: Some(state.sources.engine_status()),
        ..state.engine_status.read().clone()
    };
    state.set_engine_status(&app, status.clone());
    Ok(status)
}

#[tauri::command]
pub async fn backend_get_logs(state: State<'_, AppState>) -> Result<Vec<String>, String> {
    Ok(state.sources.diagnostics.recent_lines(200))
}
