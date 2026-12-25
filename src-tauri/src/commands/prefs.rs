use std::fs;
use base64::Engine as _;
use tauri::{AppHandle, Manager, State};
use tauri_plugin_dialog::DialogExt;
use spotibai_core::{DesktopPreferences, EngineStartupStatus};
use spotibai_platform_win::AppPaths;
use crate::image_baker::{bake_background_webp, baked_bg_filename, import_background_bytes};
use crate::state::AppState;

#[tauri::command]
pub fn prefs_get(state: State<'_, AppState>) -> DesktopPreferences {
    state.prefs.get_merged()
}

#[tauri::command]
pub fn prefs_set(
    app: AppHandle,
    state: State<'_, AppState>,
    patch: serde_json::Value,
) -> DesktopPreferences {
    let next = state.prefs.patch(patch.clone());

    // Push live DSP / audio config straight to native WASAPI coordinator
    state
        .audio
        .set_crossfade(next.crossfade_enabled, next.crossfade_duration_sec as f32);
    state
        .audio
        .set_loudness_config(next.loudness_normalization, next.loudness_mode);
    state.audio.set_speed_fx(next.speed_fx.clone());
    state
        .audio
        .set_pause_on_device_change(next.pause_on_device_change);
    state
        .sources
        .media_cache
        .set_max_cache_gb(next.max_cache_size_gb);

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
        let _ = state.hotkeys.register(&next.hotkeys, next.global_media_keys_enabled);
    }

    next
}

#[tauri::command]
pub fn backgrounds_pick_and_import(
    app: AppHandle,
    state: State<'_, AppState>,
) -> serde_json::Value {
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
    let pid = state.db.active_profile_id();
    let Some(dir) = state.paths.profile_backgrounds_dir(&pid) else {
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
}

#[tauri::command]
pub fn backgrounds_read_data_url(
    state: State<'_, AppState>,
    file_name: String,
) -> Option<String> {
    let pid = state.db.active_profile_id();
    let dir = state.paths.profile_backgrounds_dir(&pid)?;
    let full = AppPaths::ensure_safe_child(&dir, &file_name)?;
    if full.exists() {
        Some(format!("http://spotibai.localhost/background/{pid}/{file_name}"))
    } else {
        None
    }
}

#[tauri::command]
pub fn backgrounds_save_baked(
    state: State<'_, AppState>,
    base_file_name: String,
    data_url: String,
    blur_px: f64,
    dim_percent: f64,
    dark: bool,
) -> serde_json::Value {
    let pid = state.db.active_profile_id();
    let Some(dir) = state.paths.profile_backgrounds_dir(&pid) else {
        return serde_json::json!({ "ok": false, "fileName": serde_json::Value::Null });
    };
    let baked_name = baked_bg_filename(&base_file_name, blur_px, dim_percent, dark);
    let dst = dir.join(&baked_name);

    // If caller supplied a base64 data URL, save it; otherwise bake natively in Rust!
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
}

#[tauri::command]
pub fn backgrounds_read_baked_data_url(
    state: State<'_, AppState>,
    base_file_name: String,
    blur_px: f64,
    dim_percent: f64,
    dark: bool,
) -> Option<String> {
    let pid = state.db.active_profile_id();
    let dir = state.paths.profile_backgrounds_dir(&pid)?;
    let baked_name = baked_bg_filename(&base_file_name, blur_px, dim_percent, dark);
    let dst = dir.join(&baked_name);
    if !dst.exists() {
        // Native Rust zero-canvas pre-baking on cache miss!
        let src = AppPaths::ensure_safe_child(&dir, &base_file_name)?;
        let raw = fs::read(src).ok()?;
        let bytes = bake_background_webp(&raw, blur_px as f32, dim_percent as f32, dark).ok()?;
        let _ = fs::write(&dst, bytes);
    }
    Some(format!("http://spotibai.localhost/background/{pid}/{baked_name}"))
}

#[tauri::command]
pub fn backgrounds_bake_native(
    state: State<'_, AppState>,
    base_file_name: String,
    blur_px: f64,
    dim_percent: f64,
    dark: bool,
) -> Option<String> {
    backgrounds_read_baked_data_url(state, base_file_name, blur_px, dim_percent, dark)
}

#[tauri::command]
pub fn backgrounds_clear(state: State<'_, AppState>) -> bool {
    let pid = state.db.active_profile_id();
    if let Some(dir) = state.paths.profile_backgrounds_dir(&pid) {
        if let Ok(rd) = fs::read_dir(dir) {
            for e in rd.flatten() {
                let _ = fs::remove_file(e.path());
            }
        }
    }
    true
}

#[tauri::command]
pub fn backend_get_status(state: State<'_, AppState>) -> EngineStartupStatus {
    state.engine_status.read().clone()
}

#[tauri::command]
pub fn backend_restart(app: AppHandle, state: State<'_, AppState>) -> EngineStartupStatus {
    let status = EngineStartupStatus {
        audio_engine: Some(state.sources.engine_status()),
        ..state.engine_status.read().clone()
    };
    state.set_engine_status(&app, status.clone());
    let _ = app.app_handle();
    status
}

#[tauri::command]
pub fn backend_get_logs(state: State<'_, AppState>) -> Vec<String> {
    state.sources.diagnostics.recent_lines(200)
}
