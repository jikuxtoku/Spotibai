use base64::Engine as _;
use tauri::{AppHandle, State};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_shell::ShellExt;
use spotibai_core::HotkeysConfig;
use spotibai_platform_win::HotkeyRegisterResult;
use crate::state::AppState;

#[tauri::command]
pub async fn hotkeys_register(
    state: State<'_, AppState>,
    config: HotkeysConfig,
    enabled: bool,
) -> Result<HotkeyRegisterResult, String> {
    let hk = state.hotkeys.clone();
    tokio::task::spawn_blocking(move || hk.register(&config, enabled))
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn pick_music_folder(app: AppHandle) -> Result<Option<String>, String> {
    tokio::task::spawn_blocking(move || {
        app.dialog()
            .file()
            .blocking_pick_folder()
            .and_then(|p| p.into_path().ok())
            .map(|p| p.to_string_lossy().to_string())
    })
    .await
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn get_default_music_dir(state: State<'_, AppState>) -> Result<String, String> {
    Ok(state.paths.default_music_dir.to_string_lossy().to_string())
}

#[tauri::command]
pub async fn open_external(app: AppHandle, url: String) -> Result<bool, String> {
    if !url.starts_with("https://") && !url.starts_with("http://") {
        return Ok(false);
    }
    #[allow(deprecated)]
    Ok(app.shell().open(&url, None).is_ok())
}

#[tauri::command]
pub async fn open_cache_folder(app: AppHandle, state: State<'_, AppState>) -> Result<bool, String> {
    let path = state.paths.media_cache_dir.to_string_lossy().to_string();
    #[allow(deprecated)]
    Ok(app.shell().open(&path, None).is_ok())
}

#[tauri::command]
pub async fn fetch_image_data_url(
    state: State<'_, AppState>,
    url: String,
) -> Result<Option<String>, String> {
    if url.starts_with("http://spotibai.localhost/") {
        return Ok(Some(url));
    }
    if !url.starts_with("https://") && !url.starts_with("http://") {
        return Ok(None);
    }
    let Ok(resp) = state.sources.http.get(&url).send().await else {
        return Ok(None);
    };
    if !resp.status().is_success() {
        return Ok(None);
    }
    let ct = resp
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("image/jpeg")
        .to_string();
    let Ok(bytes) = resp.bytes().await else {
        return Ok(None);
    };
    if bytes.len() > 8 * 1024 * 1024 {
        return Ok(None);
    }
    let b64 = base64::engine::general_purpose::STANDARD.encode(&bytes);
    Ok(Some(format!("data:{ct};base64,{b64}")))
}

#[tauri::command]
pub fn process_get_metrics() -> spotibai_platform_win::ProcessMetrics {
    spotibai_platform_win::current_process_metrics()
}

#[tauri::command]
pub fn discord_rpc_get_status(state: State<'_, AppState>) -> spotibai_core::DiscordRpcStatus {
    state.discord_rpc.status()
}
