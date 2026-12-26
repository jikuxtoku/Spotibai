use serde::Deserialize;
use tauri::{AppHandle, Manager, State};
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
pub async fn sources_get_status(state: State<'_, AppState>) -> Result<AudioEngineStatus, String> {
    Ok(state.sources.engine_status())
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
pub async fn sources_get_spotify_status(
    state: State<'_, AppState>,
) -> Result<SpotifyCredentialsResponse, String> {
    Ok(state.sources.spotify.credentials_status())
}

#[tauri::command]
pub async fn sources_save_spotify_credentials(
    state: State<'_, AppState>,
    payload: SpotifyCredentialsRequest,
) -> Result<SpotifyCredentialsResponse, String> {
    let st = state.inner().clone();
    tokio::task::spawn_blocking(move || {
        st.sources
            .spotify
            .save_credentials(payload.client_id.as_deref(), payload.client_secret.as_deref())
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn sources_clear_spotify_credentials(
    state: State<'_, AppState>,
) -> Result<SpotifyCredentialsResponse, String> {
    let st = state.inner().clone();
    tokio::task::spawn_blocking(move || {
        st.sources
            .spotify
            .clear_credentials()
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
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
pub async fn search_instant(
    state: State<'_, AppState>,
    query: String,
    limit: Option<usize>,
) -> Result<serde_json::Value, String> {
    let st = state.inner().clone();
    tokio::task::spawn_blocking(move || {
        let tracks = st
            .sources
            .search_instant_local(&query, limit.unwrap_or(12).clamp(1, 30));
        serde_json::json!({ "tracks": tracks })
    })
    .await
    .map_err(|e| e.to_string())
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
pub async fn audio_prefetch(
    state: State<'_, AppState>,
    tracks: Vec<Track>,
) -> Result<serde_json::Value, String> {
    let queued = state.sources.prefetch_tracks(tracks);
    Ok(serde_json::json!({ "queued": queued }))
}

#[tauri::command]
pub async fn audio_get_meta(
    state: State<'_, AppState>,
    track: Track,
) -> Result<AudioStreamMeta, String> {
    state.audio.audio_meta(&track).await.map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn local_get_files(
    state: State<'_, AppState>,
    q: Option<String>,
) -> Result<serde_json::Value, String> {
    let st = state.inner().clone();
    tokio::task::spawn_blocking(move || {
        let files = st.sources.local_music.list_files(q.as_deref());
        serde_json::json!({
            "files": files,
            "musicDir": st.sources.local_music.music_dir().to_string_lossy(),
        })
    })
    .await
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn local_rescan_files(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<serde_json::Value, String> {
    let st = state.inner().clone();
    let files = tokio::task::spawn_blocking(move || {
        spotibai_platform_win::set_current_thread_below_normal();
        st.sources.local_music.rescan()
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| e.to_string())?;
    state.emit_to_main_if_awake(&app, "library:update", serde_json::json!({ "kind": "local" }));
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
pub async fn cache_get_stats(state: State<'_, AppState>) -> Result<MediaCacheStats, String> {
    let st = state.inner().clone();
    tokio::task::spawn_blocking(move || current_cache_stats(&st))
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn cache_get_tracks(state: State<'_, AppState>) -> Result<serde_json::Value, String> {
    let st = state.inner().clone();
    tokio::task::spawn_blocking(move || {
        let tracks = st.sources.media_cache.list_cached_tracks();
        serde_json::json!({ "tracks": tracks })
    })
    .await
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn cache_patch_config(
    state: State<'_, AppState>,
    payload: PatchCacheConfigRequest,
) -> Result<MediaCacheStats, String> {
    let st = state.inner().clone();
    tokio::task::spawn_blocking(move || {
        st.sources
            .media_cache
            .set_max_cache_gb(payload.max_cache_size_gb);
        let mut patch = serde_json::Map::new();
        if let Ok(v) = serde_json::to_value(payload.max_cache_size_gb) {
            patch.insert("maxCacheSizeGb".into(), v);
        }
        let _ = st.prefs.patch(serde_json::Value::Object(patch));
        current_cache_stats(&st)
    })
    .await
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn cache_clear(state: State<'_, AppState>) -> Result<MediaCacheStats, String> {
    let st = state.inner().clone();
    tokio::task::spawn_blocking(move || {
        st.sources.media_cache.clear_all();
        let _ = CacheRepo::new(st.db.clone()).clear_all();
        current_cache_stats(&st)
    })
    .await
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn diagnostics_get(state: State<'_, AppState>) -> Result<serde_json::Value, String> {
    let st = state.inner().clone();
    tokio::task::spawn_blocking(move || {
        let pm = spotibai_platform_win::current_process_metrics();
        let (player, _) = st.audio.snapshot_state();
        let audio_diag = st.audio.diagnostics_json();
        let cache_stats = CacheRepo::new(st.db.clone())
            .stats()
            .unwrap_or_default();
        let memory_mb = pm.private_usage_bytes as f64 / (1024.0 * 1024.0);
        let snap = st.sources.diagnostics.snapshot(
            st.sources.engine_status(),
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
    })
    .await
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn diagnostics_client_event(
    state: State<'_, AppState>,
    event: ClientDiagnosticEvent,
) -> Result<(), String> {
    state.sources.diagnostics.record(
        event.level,
        &format!("{:?}", event.stage),
        event.message,
    );
    Ok(())
}

#[tauri::command]
pub async fn diagnostics_set_subscribed(
    state: State<'_, AppState>,
    subscribed: bool,
) -> Result<(), String> {
    state
        .sources
        .diagnostics
        .set_subscriber_count(if subscribed { 1 } else { 0 });
    Ok(())
}

#[tauri::command]
pub async fn remote_get_status(state: State<'_, AppState>) -> Result<RemoteStatus, String> {
    Ok(state.sources.lan_remote.status())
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
                if let Some(st) = app_for_cb.try_state::<AppState>() {
                    st.emit_to_main_if_awake(&app_for_cb, "remote:command", &cmd);
                }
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
    state.emit_to_main_if_awake(&app, "remote:status", &status);
    Ok(status)
}

#[tauri::command]
pub async fn remote_regenerate(app: AppHandle, state: State<'_, AppState>) -> Result<RemoteStatus, String> {
    let status = state.sources.lan_remote.regenerate_pair_code();
    state.emit_to_main_if_awake(&app, "remote:status", &status);
    Ok(status)
}
