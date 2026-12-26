use std::sync::atomic::Ordering;
use tauri::ipc::Channel;
use tauri::State;
use spotibai_core::{
    AudioFilterPreset, AudioTelemetryFrame, LoudnessMode, SpeedFxPrefs, Track, EQ_BAND_COUNT,
};
use crate::image_baker::{extract_palette_from_bytes, extract_pastel_theme_from_bytes};
use crate::state::AppState;

#[tauri::command]
pub async fn audio_load_and_play(
    state: State<'_, AppState>,
    track: Track,
    track_key: Option<String>,
    loudness_db: Option<f32>,
    start_paused: Option<bool>,
    start_position_ms: Option<f64>,
) -> Result<serde_json::Value, String> {
    let key = track_key
        .or_else(|| track.queue_item_id.clone())
        .unwrap_or_else(|| track.identifier.clone());
    let start_ms = start_position_ms.unwrap_or(0.0).max(0.0).round() as u64;
    let sid = state
        .audio
        .load_and_play(
            track,
            key,
            loudness_db,
            start_paused.unwrap_or(false),
            start_ms,
        )
        .await
        .map_err(|e| e.to_string())?;
    Ok(serde_json::json!({ "ok": true, "sessionId": sid }))
}

#[tauri::command]
pub async fn audio_prebuffer_next(
    state: State<'_, AppState>,
    track: Track,
    track_key: Option<String>,
    loudness_db: Option<f32>,
) -> Result<bool, String> {
    let key = track_key
        .or_else(|| track.queue_item_id.clone())
        .unwrap_or_else(|| track.identifier.clone());
    state
        .audio
        .prebuffer_next(track, key, loudness_db)
        .await
        .map_err(|e| e.to_string())?;
    Ok(true)
}

#[tauri::command]
pub async fn audio_pause(state: State<'_, AppState>) -> Result<(), String> {
    let st = state.inner().clone();
    tokio::task::spawn_blocking(move || st.audio.pause())
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn audio_resume(state: State<'_, AppState>) -> Result<(), String> {
    let st = state.inner().clone();
    tokio::task::spawn_blocking(move || st.audio.resume().map_err(|e| e.to_string()))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn audio_stop(state: State<'_, AppState>) -> Result<(), String> {
    let st = state.inner().clone();
    tokio::task::spawn_blocking(move || st.audio.stop())
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn audio_seek(state: State<'_, AppState>, position_ms: f64) {
    state.audio.seek(position_ms);
}

#[tauri::command]
pub fn audio_set_volume(state: State<'_, AppState>, volume: f32, immediate: Option<bool>) {
    state.audio.set_volume(volume, immediate.unwrap_or(false));
}

#[tauri::command]
pub fn audio_set_eq_bands(state: State<'_, AppState>, bands: Vec<f32>) {
    let mut arr = [0.0f32; EQ_BAND_COUNT];
    for (i, v) in bands.into_iter().take(EQ_BAND_COUNT).enumerate() {
        arr[i] = v;
    }
    state.audio.set_eq_bands(arr);
}

#[tauri::command]
pub fn audio_set_filter_presets(state: State<'_, AppState>, presets: Vec<AudioFilterPreset>) {
    state.audio.set_filter_presets(presets);
}

#[tauri::command]
pub fn audio_set_speed_fx(state: State<'_, AppState>, fx: SpeedFxPrefs) {
    state.audio.set_speed_fx(fx);
}

#[tauri::command]
pub fn audio_set_crossfade(state: State<'_, AppState>, enabled: bool, duration_sec: f32) {
    state.audio.set_crossfade(enabled, duration_sec);
}

#[tauri::command]
pub fn audio_set_loudness(
    state: State<'_, AppState>,
    enabled: bool,
    mode: LoudnessMode,
    active_loudness_db: Option<f32>,
) {
    state.audio.set_loudness_config(enabled, mode);
    state.audio.set_active_loudness(active_loudness_db);
}

#[tauri::command]
pub async fn audio_set_output_device(
    state: State<'_, AppState>,
    device_id: String,
) -> Result<bool, String> {
    let st = state.inner().clone();
    tokio::task::spawn_blocking(move || {
        st.audio
            .set_output_device(&device_id)
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn audio_list_output_devices(
    state: State<'_, AppState>,
) -> Result<serde_json::Value, String> {
    let st = state.inner().clone();
    tokio::task::spawn_blocking(move || {
        let devices = st.audio.enumerate_devices();
        serde_json::to_value(devices).unwrap_or_else(|_| serde_json::json!([]))
    })
    .await
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn audio_get_telemetry(state: State<'_, AppState>) -> AudioTelemetryFrame {
    state.audio.telemetry_frame()
}

/// Phase 2.1 optimized telemetry stream:
/// - **30 Hz** (`33 ms`) ONLY while main window is visible, focused, not suspended, and playing.
/// - **0 Hz** while minimized, unfocused, suspended, or paused (zero wasted IPC/CPU/GPU paints).
#[tauri::command]
pub fn audio_subscribe_telemetry(state: State<'_, AppState>, on_event: Channel<AudioTelemetryFrame>) {
    *state.telemetry_channel.lock() = Some(on_event);
    let st = state.inner().clone();
    static STREAM_RUNNING: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
    if STREAM_RUNNING.swap(true, Ordering::SeqCst) {
        return;
    }
    st.runtime_handle.spawn(async move {
        let mut last_playing = false;
        loop {
            let chan_opt = st.telemetry_channel.lock().clone();
            let Some(chan) = chan_opt else {
                STREAM_RUNNING.store(false, Ordering::SeqCst);
                break;
            };
            let visible = st.window_visible.load(Ordering::Relaxed);
            let focused = st.window_focused.load(Ordering::Relaxed);
            let suspended = st.main_suspended.load(Ordering::Relaxed);
            let frame = st.audio.telemetry_frame();
            let is_playing = frame.status == "playing";
            let should_send = visible && focused && !suspended && (is_playing || last_playing);
            if should_send {
                last_playing = is_playing;
                if chan.send(frame).is_err() {
                    *st.telemetry_channel.lock() = None;
                    STREAM_RUNNING.store(false, Ordering::SeqCst);
                    break;
                }
                tokio::time::sleep(std::time::Duration::from_millis(33)).await;
            } else {
                tokio::time::sleep(std::time::Duration::from_millis(250)).await;
            }
        }
    });
}

#[tauri::command]
pub async fn smtc_sync(
    state: State<'_, AppState>,
    title: Option<String>,
    artist: Option<String>,
    artwork_url: Option<String>,
    playback_state: String,
    position_ms: f64,
    duration_ms: f64,
) -> Result<(), String> {
    state.smtc.sync(
        title.as_deref(),
        artist.as_deref(),
        artwork_url.as_deref(),
        &playback_state,
        position_ms,
        duration_ms,
    );
    Ok(())
}

#[tauri::command]
pub async fn smtc_clear(state: State<'_, AppState>) -> Result<(), String> {
    state.smtc.clear();
    Ok(())
}

#[tauri::command]
pub async fn image_extract_pastel_theme(
    state: State<'_, AppState>,
    url: String,
) -> Result<spotibai_core::PastelAccentTheme, String> {
    let bytes = if url.starts_with("http://spotibai.localhost/") {
        let uri: tauri::http::Uri = url
            .parse()
            .map_err(|e: tauri::http::uri::InvalidUri| e.to_string())?;
        let resp = crate::protocol::handle_protocol_request_async(state.inner().clone(), uri).await;
        if resp.status().is_success() {
            resp.into_body()
        } else {
            return Err("Artwork not found".into());
        }
    } else if url.starts_with("https://") || url.starts_with("http://") {
        if !crate::protocol::is_safe_remote_art_url(&url) {
            return Err("Blocked URL".into());
        }
        // Fast path: reuse already disk-cached WebP thumbnail if present
        let cached = [160u32, 280, 544]
            .into_iter()
            .find_map(|sz| crate::protocol::cached_remote_art_path(&state, &url, sz));
        if let Some(path) = cached {
            tokio::fs::read(path).await.map_err(|e| e.to_string())?
        } else {
            let resp = state
                .sources
                .http
                .get(&url)
                .timeout(std::time::Duration::from_secs(6))
                .send()
                .await
                .map_err(|e| e.to_string())?;
            if resp.content_length().is_some_and(|l| l > 4 * 1024 * 1024) {
                return Err("Image too large".into());
            }
            let b = resp.bytes().await.map_err(|e| e.to_string())?;
            if b.len() > 4 * 1024 * 1024 {
                return Err("Image too large".into());
            }
            b.to_vec()
        }
    } else {
        return Err("Unsupported image URL".into());
    };
    tokio::task::spawn_blocking(move || {
        spotibai_platform_win::set_current_thread_below_normal();
        extract_pastel_theme_from_bytes(&bytes)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn image_extract_palette(
    state: State<'_, AppState>,
    url: String,
    prefer_dark: Option<bool>,
) -> Result<spotibai_core::ExtractedPalette, String> {
    let bytes = if url.starts_with("http://spotibai.localhost/") {
        let uri: tauri::http::Uri = url
            .parse()
            .map_err(|e: tauri::http::uri::InvalidUri| e.to_string())?;
        let resp = crate::protocol::handle_protocol_request(&state, &uri);
        if resp.status().is_success() {
            resp.into_body()
        } else {
            return Err("Artwork not found".into());
        }
    } else if url.starts_with("https://") || url.starts_with("http://") {
        let resp = state
            .sources
            .http
            .get(&url)
            .send()
            .await
            .map_err(|e| e.to_string())?;
        resp.bytes().await.map_err(|e| e.to_string())?.to_vec()
    } else {
        return Err("Unsupported image URL".into());
    };
    tokio::task::spawn_blocking(move || {
        spotibai_platform_win::set_current_thread_below_normal();
        extract_palette_from_bytes(&bytes, prefer_dark)
    })
    .await
    .map_err(|e| e.to_string())?
}
