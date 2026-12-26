use serde::Deserialize;
use tauri::{AppHandle, Manager, State};
use spotibai_core::{ListeningCommitRequest, LyricsResult, PlaybackStatus, SearchFilterSource, Track};
use spotibai_db::{FavoritesRepo, HistoryRepo, PlaylistsRepo, SearchHistoryRepo, SessionRepo};
use crate::state::AppState;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecordHistoryBody {
    pub track: Track,
    pub origin: Option<String>,
    pub guild_id: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FavoriteToggleRequest {
    pub track: Track,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreatePlaylistRequest {
    pub name: String,
    pub description: Option<String>,
    pub cover_url: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdatePlaylistRequest {
    pub name: Option<String>,
    pub description: Option<Option<String>>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AddPlaylistTracksRequest {
    pub tracks: Vec<Track>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReorderPlaylistTracksRequest {
    pub from_index: usize,
    pub to_index: usize,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlayPlaylistRequest {
    pub mode: Option<String>,
    pub shuffle: Option<bool>,
    pub start_index: Option<usize>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportPlaylistRequest {
    pub url: String,
    pub name: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RelatedTracksRequest {
    #[serde(alias = "seedTrack")]
    pub track: Track,
    pub exclude_ids: Option<Vec<String>>,
    pub limit: Option<usize>,
}

fn emit_library_update(app: &AppHandle, kind: &str) {
    if let Some(st) = app.try_state::<AppState>() {
        st.emit_to_main_if_awake(app, "library:update", serde_json::json!({ "kind": kind }));
    }
}

#[tauri::command]
pub async fn history_get(
    state: State<'_, AppState>,
    limit: Option<usize>,
    unique: Option<bool>,
) -> Result<serde_json::Value, String> {
    let st = state.inner().clone();
    tokio::task::spawn_blocking(move || {
        let repo = HistoryRepo::new(st.db.clone());
        let items = repo
            .list_recent(limit.unwrap_or(30).clamp(1, 200), unique.unwrap_or(true))
            .map_err(|e| e.to_string())?;
        Ok(serde_json::json!({ "items": items }))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn history_record(
    app: AppHandle,
    state: State<'_, AppState>,
    payload: RecordHistoryBody,
) -> Result<serde_json::Value, String> {
    let st = state.inner().clone();
    tokio::task::spawn_blocking(move || {
        let repo = HistoryRepo::new(st.db.clone());
        let origin = payload.origin.as_deref().unwrap_or("re-zero-local");
        repo.record_play(payload.guild_id.as_deref(), &payload.track, origin)
            .map_err(|e| e.to_string())?;
        Ok::<_, String>(())
    })
    .await
    .map_err(|e| e.to_string())??;
    emit_library_update(&app, "history");
    Ok(serde_json::json!({ "ok": true }))
}

#[tauri::command]
pub async fn history_commit(
    app: AppHandle,
    state: State<'_, AppState>,
    payload: ListeningCommitRequest,
) -> Result<serde_json::Value, String> {
    let counted = payload.counted_play;
    let st = state.inner().clone();
    tokio::task::spawn_blocking(move || {
        let repo = HistoryRepo::new(st.db.clone());
        repo.commit_listening_session(&payload)
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())??;
    if counted {
        emit_library_update(&app, "history");
    }
    Ok(serde_json::json!({ "ok": true }))
}

#[tauri::command]
pub async fn history_clear(app: AppHandle, state: State<'_, AppState>) -> Result<serde_json::Value, String> {
    let st = state.inner().clone();
    let deleted = tokio::task::spawn_blocking(move || {
        let repo = HistoryRepo::new(st.db.clone());
        repo.clear_all().map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())??;
    emit_library_update(&app, "history");
    Ok(serde_json::json!({ "cleared": true, "deletedCount": deleted }))
}

#[tauri::command]
pub async fn stats_get(
    state: State<'_, AppState>,
    top_limit: Option<usize>,
) -> Result<spotibai_core::ListeningStats, String> {
    let st = state.inner().clone();
    tokio::task::spawn_blocking(move || {
        let repo = HistoryRepo::new(st.db.clone());
        repo.get_stats(top_limit.unwrap_or(10).clamp(1, 50))
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn favorites_get(state: State<'_, AppState>) -> Result<serde_json::Value, String> {
    let st = state.inner().clone();
    tokio::task::spawn_blocking(move || {
        let repo = FavoritesRepo::new(st.db.clone());
        let items = repo.list().map_err(|e| e.to_string())?;
        Ok(serde_json::json!({ "items": items }))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn favorites_toggle(
    app: AppHandle,
    state: State<'_, AppState>,
    payload: FavoriteToggleRequest,
) -> Result<serde_json::Value, String> {
    let st = state.inner().clone();
    let (favorited, item) = tokio::task::spawn_blocking(move || {
        let repo = FavoritesRepo::new(st.db.clone());
        repo.toggle(&payload.track).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())??;
    emit_library_update(&app, "favorites");
    Ok(serde_json::json!({
        "isFavorited": favorited,
        "item": item,
    }))
}

#[tauri::command]
pub async fn playlists_get(state: State<'_, AppState>) -> Result<serde_json::Value, String> {
    let st = state.inner().clone();
    tokio::task::spawn_blocking(move || {
        let repo = PlaylistsRepo::new(st.db.clone());
        let playlists = repo.list_summaries().map_err(|e| e.to_string())?;
        Ok(serde_json::json!({ "playlists": playlists }))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn playlists_create(
    app: AppHandle,
    state: State<'_, AppState>,
    payload: CreatePlaylistRequest,
) -> Result<spotibai_core::Playlist, String> {
    let st = state.inner().clone();
    let pl = tokio::task::spawn_blocking(move || {
        let repo = PlaylistsRepo::new(st.db.clone());
        repo.create(&payload.name, payload.description.as_deref(), payload.cover_url.as_deref(), None)
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())??;
    emit_library_update(&app, "playlists");
    Ok(pl)
}

#[tauri::command]
pub async fn playlists_get_by_id(
    state: State<'_, AppState>,
    id: String,
) -> Result<spotibai_core::Playlist, String> {
    let st = state.inner().clone();
    tokio::task::spawn_blocking(move || {
        let repo = PlaylistsRepo::new(st.db.clone());
        repo.get_by_id(&id)
            .map_err(|e| e.to_string())?
            .ok_or_else(|| format!("Playlist '{id}' not found"))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn playlists_update(
    app: AppHandle,
    state: State<'_, AppState>,
    id: String,
    payload: UpdatePlaylistRequest,
) -> Result<spotibai_core::PlaylistSummary, String> {
    let st = state.inner().clone();
    let summary = tokio::task::spawn_blocking(move || {
        let repo = PlaylistsRepo::new(st.db.clone());
        let desc = payload.description.as_ref().map(|o| o.as_deref());
        repo.update(&id, payload.name.as_deref(), desc)
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())??;
    emit_library_update(&app, "playlists");
    Ok(summary)
}

#[tauri::command]
pub async fn playlists_delete(
    app: AppHandle,
    state: State<'_, AppState>,
    id: String,
) -> Result<serde_json::Value, String> {
    let st = state.inner().clone();
    let id_c = id.clone();
    tokio::task::spawn_blocking(move || {
        let repo = PlaylistsRepo::new(st.db.clone());
        repo.delete(&id_c).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())??;
    emit_library_update(&app, "playlists");
    Ok(serde_json::json!({ "deleted": true, "id": id }))
}

#[tauri::command]
pub async fn playlists_add_tracks(
    app: AppHandle,
    state: State<'_, AppState>,
    id: String,
    payload: AddPlaylistTracksRequest,
) -> Result<spotibai_core::Playlist, String> {
    let st = state.inner().clone();
    let pl = tokio::task::spawn_blocking(move || {
        let repo = PlaylistsRepo::new(st.db.clone());
        repo.add_tracks(&id, &payload.tracks)
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())??;
    emit_library_update(&app, "playlists");
    Ok(pl)
}

#[tauri::command]
pub async fn playlists_reorder_tracks(
    app: AppHandle,
    state: State<'_, AppState>,
    id: String,
    payload: ReorderPlaylistTracksRequest,
) -> Result<spotibai_core::Playlist, String> {
    let st = state.inner().clone();
    let pl = tokio::task::spawn_blocking(move || {
        let repo = PlaylistsRepo::new(st.db.clone());
        repo.reorder_track(&id, payload.from_index, payload.to_index)
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())??;
    emit_library_update(&app, "playlists");
    Ok(pl)
}

#[tauri::command]
pub async fn playlists_remove_track(
    app: AppHandle,
    state: State<'_, AppState>,
    id: String,
    entry_id: String,
) -> Result<spotibai_core::Playlist, String> {
    let st = state.inner().clone();
    let pl = tokio::task::spawn_blocking(move || {
        let repo = PlaylistsRepo::new(st.db.clone());
        repo.remove_track(&id, &entry_id)
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())??;
    emit_library_update(&app, "playlists");
    Ok(pl)
}

#[tauri::command]
pub async fn playlists_play(
    app: AppHandle,
    state: State<'_, AppState>,
    id: String,
    payload: Option<PlayPlaylistRequest>,
) -> Result<serde_json::Value, String> {
    let st = state.inner().clone();
    let (p, q) = tokio::task::spawn_blocking(move || {
        let repo = PlaylistsRepo::new(st.db.clone());
        let pl = repo
            .get_by_id(&id)
            .map_err(|e| e.to_string())?
            .ok_or_else(|| format!("Playlist '{id}' not found"))?;
        let mut tracks: Vec<Track> = pl
            .tracks
            .into_iter()
            .map(|mut pt| {
                pt.track.queue_item_id = Some(uuid::Uuid::new_v4().to_string());
                pt.track
            })
            .collect();
        if tracks.is_empty() {
            return Err("Playlist is empty".into());
        }
        if payload.as_ref().and_then(|p| p.shuffle).unwrap_or(false) {
            let mut seed = chrono::Utc::now().timestamp_nanos_opt().unwrap_or(1) as u64;
            let n = tracks.len();
            for i in (1..n).rev() {
                seed = seed
                    .wrapping_mul(6364136223846793005)
                    .wrapping_add(1442695040888963407);
                let j = (seed as usize) % (i + 1);
                tracks.swap(i, j);
            }
        }
        let is_append = payload
            .as_ref()
            .and_then(|p| p.mode.as_deref())
            .is_some_and(|m| m.eq_ignore_ascii_case("append"));
        let (mut p, mut q) = st.audio.snapshot_state();
        if is_append && q.current.is_some() {
            q.upcoming.extend(tracks);
            q.total_duration_ms = q.upcoming.iter().map(|t| t.duration_ms).sum();
            p.queue_length = q.upcoming.len();
        } else {
            let start_idx = payload
                .as_ref()
                .and_then(|p| p.start_index)
                .unwrap_or(0)
                .min(tracks.len() - 1);
            let prev: Vec<Track> = tracks.drain(0..start_idx).collect();
            let current = tracks.remove(0);
            p.current_track = Some(current.clone());
            p.position_ms = 0.0;
            p.status = PlaybackStatus::Buffering;
            q.current = Some(current);
            q.upcoming = tracks;
            q.previous = prev;
            q.total_duration_ms = q.upcoming.iter().map(|t| t.duration_ms).sum();
            p.queue_length = q.upcoming.len();
        }
        st.audio.sync_from_ui(p.clone(), q.clone());
        Ok::<_, String>((p, q))
    })
    .await
    .map_err(|e| e.to_string())??;
    if let Some(st) = app.try_state::<AppState>() {
        st.emit_to_main_if_awake(&app, "player:update", &p);
        st.emit_to_main_if_awake(&app, "queue:update", &q);
    }
    Ok(serde_json::json!({ "player": p, "queue": q }))
}

#[tauri::command]
pub async fn playlists_import(
    app: AppHandle,
    state: State<'_, AppState>,
    payload: ImportPlaylistRequest,
) -> Result<spotibai_core::Playlist, String> {
    let (_source, pl_name, tracks) = state
        .sources
        .resolve_url(&payload.url)
        .await
        .map_err(|e| e.to_string())?;
    let name = payload
        .name
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .or(pl_name.as_deref())
        .unwrap_or("Imported Playlist");
    let repo = PlaylistsRepo::new(state.db.clone());
    let pl = repo
        .create(
            name,
            None,
            tracks.first().and_then(|t| t.artwork_url.as_deref()),
            Some(&payload.url),
        )
        .map_err(|e| e.to_string())?;
    let pl = repo.add_tracks(&pl.id, &tracks).map_err(|e| e.to_string())?;
    emit_library_update(&app, "playlists");
    Ok(pl)
}

#[tauri::command]
pub async fn lyrics_get(
    state: State<'_, AppState>,
    title: String,
    artist: Option<String>,
    duration_ms: Option<f64>,
) -> Result<Option<LyricsResult>, String> {
    Ok(state
        .sources
        .lyrics
        .get_lyrics(&title, artist.as_deref().unwrap_or(""), duration_ms)
        .await)
}

#[tauri::command]
pub async fn discovery_home(
    state: State<'_, AppState>,
) -> Result<spotibai_core::DiscoveryHomeResponse, String> {
    state
        .sources
        .discovery
        .get_home_discovery()
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn discovery_daily_mix_refresh(
    state: State<'_, AppState>,
) -> Result<spotibai_core::DailyMix, String> {
    state
        .sources
        .discovery
        .get_daily_mix(true)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn discovery_daily_mix_play(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<serde_json::Value, String> {
    let mix = state
        .sources
        .discovery
        .get_daily_mix(false)
        .await
        .map_err(|e| e.to_string())?;
    if mix.tracks.is_empty() {
        return Err("Daily Mix is empty".into());
    }
    let mut tracks: Vec<Track> = mix
        .tracks
        .into_iter()
        .map(|mut t| {
            t.queue_item_id = Some(uuid::Uuid::new_v4().to_string());
            t
        })
        .collect();
    let current = tracks.remove(0);
    let (mut p, mut q) = state.audio.snapshot_state();
    p.current_track = Some(current.clone());
    p.position_ms = 0.0;
    p.status = PlaybackStatus::Buffering;
    q.current = Some(current);
    q.upcoming = tracks;
    q.previous.clear();
    q.total_duration_ms = q.upcoming.iter().map(|t| t.duration_ms).sum();
    p.queue_length = q.upcoming.len();
    state.audio.sync_from_ui(p.clone(), q.clone());
    if let Some(st) = app.try_state::<AppState>() {
        st.emit_to_main_if_awake(&app, "player:update", &p);
        st.emit_to_main_if_awake(&app, "queue:update", &q);
    }
    Ok(serde_json::json!({ "player": p, "queue": q }))
}

#[tauri::command]
pub async fn discovery_related(
    state: State<'_, AppState>,
    payload: RelatedTracksRequest,
) -> Result<serde_json::Value, String> {
    let exclude = payload.exclude_ids.unwrap_or_default();
    let items = state
        .sources
        .discovery
        .get_related_tracks(&payload.track, &exclude, payload.limit.unwrap_or(15))
        .await
        .map_err(|e| e.to_string())?;
    Ok(serde_json::json!({ "tracks": items }))
}

#[tauri::command]
pub async fn discovery_dismiss(
    state: State<'_, AppState>,
    track_identifier: String,
) -> Result<serde_json::Value, String> {
    let st = state.inner().clone();
    tokio::task::spawn_blocking(move || {
        st.sources
            .discovery
            .dismiss_track(&track_identifier)
            .map_err(|e| e.to_string())?;
        Ok(serde_json::json!({ "dismissed": true }))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn artist_get_profile(
    state: State<'_, AppState>,
    artist_name: String,
    refresh: Option<bool>,
    browse_id: Option<String>,
) -> Result<spotibai_core::ArtistProfile, String> {
    state
        .sources
        .artist_profile
        .get_profile(&artist_name, refresh.unwrap_or(false), browse_id.as_deref())
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn search_history_get(
    state: State<'_, AppState>,
    limit: Option<usize>,
) -> Result<serde_json::Value, String> {
    let st = state.inner().clone();
    tokio::task::spawn_blocking(move || {
        let repo = SearchHistoryRepo::new(st.db.clone());
        let items = repo
            .list(limit.unwrap_or(12).clamp(1, 50))
            .map_err(|e| e.to_string())?;
        Ok(serde_json::json!({ "items": items }))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn search_history_record(
    state: State<'_, AppState>,
    query: String,
    source: Option<String>,
) -> Result<serde_json::Value, String> {
    let st = state.inner().clone();
    tokio::task::spawn_blocking(move || {
        let repo = SearchHistoryRepo::new(st.db.clone());
        let item = repo
            .record(&query, source.as_deref().unwrap_or("all"))
            .map_err(|e| e.to_string())?;
        Ok(serde_json::json!({ "item": item }))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn search_history_clear(state: State<'_, AppState>) -> Result<serde_json::Value, String> {
    let st = state.inner().clone();
    tokio::task::spawn_blocking(move || {
        let repo = SearchHistoryRepo::new(st.db.clone());
        let deleted = repo.clear().map_err(|e| e.to_string())?;
        Ok(serde_json::json!({ "cleared": true, "deletedCount": deleted }))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn session_get(state: State<'_, AppState>) -> Result<Option<spotibai_core::PlaybackSession>, String> {
    let st = state.inner().clone();
    tokio::task::spawn_blocking(move || {
        let repo = SessionRepo::new(st.db.clone());
        repo.get().map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn session_save(
    state: State<'_, AppState>,
    session: spotibai_core::PlaybackSession,
) -> Result<serde_json::Value, String> {
    let st = state.inner().clone();
    tokio::task::spawn_blocking(move || {
        let repo = SessionRepo::new(st.db.clone());
        repo.save(&session).map_err(|e| e.to_string())?;
        Ok(serde_json::json!({ "saved": true }))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[allow(dead_code)]
fn _parse_source(s: Option<&str>) -> SearchFilterSource {
    match s.unwrap_or("all") {
        "youtube" => SearchFilterSource::Youtube,
        "soundcloud" => SearchFilterSource::Soundcloud,
        "spotify" => SearchFilterSource::Spotify,
        "local" => SearchFilterSource::Local,
        _ => SearchFilterSource::All,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn related_tracks_request_deserializes_track_and_legacy_alias() {
        let track_json = serde_json::json!({
            "encoded": "",
            "identifier": "yt:dQw4w9WgXcQ",
            "title": "Song",
            "author": "Artist",
            "durationMs": 213000,
            "isStream": false,
            "isSeekable": true,
            "uri": "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
            "artworkUrl": null,
            "source": "ytmusic"
        });
        let modern: RelatedTracksRequest = serde_json::from_value(serde_json::json!({
            "track": track_json.clone(),
            "excludeIds": ["yt:abc12345678"],
            "limit": 6
        }))
        .expect("modern 'track' payload must deserialize");
        assert_eq!(modern.track.identifier, "yt:dQw4w9WgXcQ");
        assert_eq!(modern.exclude_ids.as_deref(), Some(&["yt:abc12345678".to_string()][..]));
        assert_eq!(modern.limit, Some(6));

        let legacy: RelatedTracksRequest = serde_json::from_value(serde_json::json!({
            "seedTrack": track_json
        }))
        .expect("legacy 'seedTrack' alias must deserialize");
        assert_eq!(legacy.track.identifier, "yt:dQw4w9WgXcQ");
    }
}
