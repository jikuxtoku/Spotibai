use serde::Deserialize;
use tauri::{AppHandle, Emitter, State};
use spotibai_core::{
    AudioEngineStatus, AudioStreamMeta, ClientDiagnosticEvent, MediaCacheStats, RemoteStatus,
    SearchFilterSource, SearchResult, SpotifyCredentialsResponse, Track,
    YtDlpCheckUpdateResponse, YtDlpUpdateResponse,
};
use spotibai_db::CacheRepo;
use crate::state::AppState;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SpotifyCredentialsRequest {
    pub client_id: Option<String>,
    pub client_secret: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PatchCacheConfigRequest {
    pub max_cache_size_gb: Option<u32>,
}

fn parse_filter_source(s: Option<&str>) -> SearchFilterSource {
    match s.unwrap_or("all") {
        "youtube" => SearchFilterSource::Youtube,
        "soundcloud" => SearchFilterSource::Soundcloud,
        "spotify" => SearchFilterSource::Spotify,
        "local" => SearchFilterSource::Local,
        _ => SearchFilterSource::All,
    }
}

#[tauri::command]
pub fn sources_get_status(state: State<'_, AppState>) -> AudioEngineStatus {
    state.sources.engine_status()
}

#[tauri::command]
pub async fn sources_check_ytdlp_update(
    state: State<'_, AppState>,
) -> Result<YtDlpCheckUpdateResponse, String> {
    Ok(state.sources.yt_dlp.check_for_update().await)
}

#[tauri::command]
pub async fn sources_update_ytdlp(
    state: State<'_, AppState>,
) -> Result<YtDlpUpdateResponse, String> {
    state
        .sources
        .yt_dlp
        .self_update()
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn sources_get_spotify_status(state: State<'_, AppState>) -> SpotifyCredentialsResponse {
    state.sources.spotify.credentials_status()
}

#[tauri::command]
pub fn sources_save_spotify_credentials(
    state: State<'_, AppState>,
    payload: SpotifyCredentialsRequest,
) -> Result<SpotifyCredentialsResponse, String> {
    state
        .sources
        .spotify
        .save_credentials(payload.client_id.as_deref(), payload.client_secret.as_deref())
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn sources_clear_spotify_credentials(
    state: State<'_, AppState>,
) -> Result<SpotifyCredentialsResponse, String> {
    state
        .sources
        .spotify
        .clear_credentials()
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn search_tracks(
    state: State<'_, AppState>,
    query: String,
    source: Option<String>,
    limit: Option<usize>,
) -> Result<SearchResult, String> {
    let filter = parse_filter_source(source.as_deref());
    Ok(state
        .sources
        .search(&query, filter, limit.unwrap_or(15).clamp(1, 50))
        .await)
}

#[tauri::command]
pub fn search_instant(
    state: State<'_, AppState>,
    query: String,
    limit: Option<usize>,
) -> serde_json::Value {
    let tracks = state
        .sources
        .search_instant_local(&query, limit.unwrap_or(12).clamp(1, 30));
    serde_json::json!({ "tracks": tracks })
}

#[tauri::command]
pub async fn sources_resolve_url(
    state: State<'_, AppState>,
    url: String,
) -> Result<serde_json::Value, String> {
    let (source, playlist_name, tracks) = state
        .sources
        .resolve_url(&url)
        .await
        .map_err(|e| e.to_string())?;
    let load_type = if tracks.is_empty() {
        "empty"
    } else if playlist_name.is_some() || tracks.len() > 1 {
        "playlist"
    } else {
        "track"
    };
    Ok(serde_json::json!({
        "source": source,
        "loadType": load_type,
        "playlistName": playlist_name,
        "tracks": tracks,
    }))
}

#[tauri::command]
pub fn audio_prefetch(state: State<'_, AppState>, tracks: Vec<Track>) -> serde_json::Value {
    let queued = state.sources.prefetch_tracks(tracks);
    serde_json::json!({ "queued": queued })
}

#[tauri::command]
pub async fn audio_get_meta(
    state: State<'_, AppState>,
    track: Track,
) -> Result<AudioStreamMeta, String> {
    state.audio.audio_meta(&track).await.map_err(|e| e.to_string())
}

#[tauri::command]
pub fn local_get_files(state: State<'_, AppState>, q: Option<String>) -> serde_json::Value {
    let files = state.sources.local_music.list_files(q.as_deref());
    serde_json::json!({
        "files": files,
        "musicDir": state.sources.local_music.music_dir().to_string_lossy(),
    })
}

#[tauri::command]
pub fn local_rescan_files(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<serde_json::Value, String> {
    let files = tokio::task::block_in_place(|| {
        spotibai_platform_win::set_current_thread_below_normal();
        state.sources.local_music.rescan()
    })
    .map_err(|e| e.to_string())?;
    let _ = app.emit_to("main", "library:update", serde_json::json!({ "kind": "local" }));
    Ok(serde_json::json!({
        "count": files.len(),
        "files": files,
    }))
}

fn current_cache_stats(state: &AppState) -> MediaCacheStats {
    let sql_bytes = CacheRepo::new(state.db.clone())
        .stats()
        .map(|s| s.total_bytes)
        .unwrap_or(0);
    state.sources.media_cache.stats(
        state.sources.local_music.total_bytes(),
        state.sources.local_music.count(),
        sql_bytes,
    )
}

#[tauri::command]
pub fn cache_get_stats(state: State<'_, AppState>) -> MediaCacheStats {
    current_cache_stats(&state)
}

#[tauri::command]
pub fn cache_get_tracks(state: State<'_, AppState>) -> serde_json::Value {
    let tracks = state.sources.media_cache.list_cached_tracks();
    serde_json::json!({ "tracks": tracks })
}

#[tauri::command]
pub fn cache_patch_config(
    state: State<'_, AppState>,
    payload: PatchCacheConfigRequest,
) -> MediaCacheStats {
    state
        .sources
        .media_cache
        .set_max_cache_gb(payload.max_cache_size_gb);
    let mut patch = serde_json::Map::new();
    patch.insert(
        "maxCacheSizeGb".into(),
        serde_json::to_value(payload.max_cache_size_gb).unwrap(),
    );
    let _ = state.prefs.patch(serde_json::Value::Object(patch));
    current_cache_stats(&state)
}

#[tauri::command]
pub fn cache_clear(state: State<'_, AppState>) -> MediaCacheStats {
    state.sources.media_cache.clear_all();
    let _ = CacheRepo::new(state.db.clone()).clear_all();
    current_cache_stats(&state)
}

#[tauri::command]
pub fn diagnostics_get(state: State<'_, AppState>) -> serde_json::Value {
    let pm = spotibai_platform_win::current_process_metrics();
    let (player, _) = state.audio.snapshot_state();
    let audio_diag = state.audio.diagnostics_json();
    let cache_stats = CacheRepo::new(state.db.clone())
        .stats()
        .unwrap_or_default();
    let memory_mb = pm.private_usage_bytes as f64 / (1024.0 * 1024.0);
    let snap = state.sources.diagnostics.snapshot(
        state.sources.engine_status(),
        player.current_track.as_ref().map(|t| t.title.clone()),
        player.stream_codec.clone(),
        player.stream_bitrate_kbps,
        player.state_version,
        memory_mb,
        cache_stats,
    );
    let mut val = serde_json::to_value(snap).unwrap_or_default();
    if let Some(obj) = val.as_object_mut() {
        obj.insert("nativeAudio".into(), audio_diag);
        obj.insert("handles".into(), serde_json::json!(pm.handle_count));
        obj.insert("gdiObjects".into(), serde_json::json!(pm.gdi_objects));
        obj.insert("userObjects".into(), serde_json::json!(pm.user_objects));
    }
    val
}

#[tauri::command]
pub fn diagnostics_client_event(state: State<'_, AppState>, event: ClientDiagnosticEvent) {
    state.sources.diagnostics.record(
        event.level,
        &format!("{:?}", event.stage),
        event.message,
    );
}

#[tauri::command]
pub fn diagnostics_set_subscribed(state: State<'_, AppState>, subscribed: bool) {
    state
        .sources
        .diagnostics
        .set_subscriber_count(if subscribed { 1 } else { 0 });
}

#[tauri::command]
pub fn remote_get_status(state: State<'_, AppState>) -> RemoteStatus {
    state.sources.lan_remote.status()
}

#[tauri::command]
pub async fn remote_toggle(
    app: AppHandle,
    state: State<'_, AppState>,
    enabled: bool,
) -> Result<RemoteStatus, String> {
    let status = if enabled {
        let app_for_cb = app.clone();
        let cb: std::sync::Arc<dyn Fn(spotibai_core::RemoteCommandPayload) + Send + Sync> =
            std::sync::Arc::new(move |cmd| {
                let _ = app_for_cb.emit_to("main", "remote:command", &cmd);
            });
        let st_for_json = state.inner().clone();
        let get_state_json: std::sync::Arc<dyn Fn() -> serde_json::Value + Send + Sync> =
            std::sync::Arc::new(move || {
                let (p, q) = st_for_json.audio.snapshot_state();
                serde_json::json!({ "player": p, "queue": q })
            });
        state.sources.lan_remote.start(0, cb, get_state_json).await
    } else {
        state.sources.lan_remote.stop()
    };
    let _ = app.emit_to("main", "remote:status", &status);
    Ok(status)
}

#[tauri::command]
pub fn remote_regenerate(app: AppHandle, state: State<'_, AppState>) -> RemoteStatus {
    let status = state.sources.lan_remote.regenerate_pair_code();
    let _ = app.emit_to("main", "remote:status", &status);
    status
}
