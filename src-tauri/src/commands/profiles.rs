use std::fs;
use tauri::{AppHandle, State};
use tauri_plugin_dialog::DialogExt;
use spotibai_core::{CreateProfileRequest, UpdateProfileRequest};
use spotibai_db::ProfileRepo;
use crate::image_baker::process_avatar_bytes;
use crate::state::AppState;

fn avatar_url_if_local(
    profile: &mut spotibai_core::Profile,
    paths: &spotibai_platform_win::AppPaths,
) {
    // Fix: DB stores local avatar filename in `profile.avatar_path` (not `avatar_data_url`, which starts None).
    if let Some(ref raw) = profile.avatar_path {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            return;
        }
        if trimmed.starts_with("http://") || trimmed.starts_with("https://") || trimmed.starts_with("data:") {
            profile.avatar_data_url = Some(trimmed.to_string());
        } else if let Some(dir) = paths.profile_dir(&profile.id) {
            if let Some(full) = spotibai_platform_win::AppPaths::ensure_safe_child(&dir, trimmed) {
                if full.exists() {
                    profile.avatar_data_url = Some(format!(
                        "http://spotibai.localhost/avatar/{}/{}",
                        profile.id, trimmed
                    ));
                }
            }
        }
    }
}

fn hydrate_profiles_avatars(
    profiles: &mut [spotibai_core::Profile],
    paths: &spotibai_platform_win::AppPaths,
) {
    for p in profiles.iter_mut() {
        avatar_url_if_local(p, paths);
    }
}

#[tauri::command]
pub async fn profiles_list(state: State<'_, AppState>) -> Result<serde_json::Value, String> {
    let st = state.inner().clone();
    tokio::task::spawn_blocking(move || {
        let repo = ProfileRepo::new(st.db.clone());
        let mut profiles = repo.list().map_err(|e| e.to_string())?;
        hydrate_profiles_avatars(&mut profiles, &st.paths);
        let active_id = repo.get_active_profile_id();
        Ok(serde_json::json!({ "profiles": profiles, "activeProfileId": active_id }))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn profiles_pick_avatar(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<serde_json::Value, String> {
    let st = state.inner().clone();
    tokio::task::spawn_blocking(move || {
        let picked = app
            .dialog()
            .file()
            .add_filter("Images", &["png", "jpg", "jpeg", "webp", "bmp"])
            .blocking_pick_file();
        let Some(file_path) = picked else {
            return serde_json::json!({ "ok": false, "canceled": true });
        };
        let Ok(path) = file_path.into_path() else {
            return serde_json::json!({ "ok": false, "error": "Invalid path" });
        };
        let Ok(raw) = fs::read(&path) else {
            return serde_json::json!({ "ok": false, "error": "Failed to read image" });
        };
        let (bytes, fname) = match process_avatar_bytes(&raw) {
            Ok(v) => v,
            Err(e) => return serde_json::json!({ "ok": false, "error": e }),
        };
        let pid = st.db.active_profile_id();
        if let Some(dir) = st.paths.profile_dir(&pid) {
            let _ = fs::create_dir_all(&dir);
            if fs::write(dir.join(&fname), &bytes).is_ok() {
                return serde_json::json!({
                    "ok": true,
                    "dataUrl": format!("http://spotibai.localhost/avatar/{pid}/{fname}")
                });
            }
        }
        serde_json::json!({ "ok": false, "error": "Failed to save avatar" })
    })
    .await
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn profiles_create(
    state: State<'_, AppState>,
    input: CreateProfileRequest,
) -> Result<serde_json::Value, String> {
    let st = state.inner().clone();
    tokio::task::spawn_blocking(move || {
        let repo = ProfileRepo::new(st.db.clone());
        let avatar_path = input.avatar_data_url.as_deref().and_then(|s| {
            if let Some(rest) = s.split("/avatar/").nth(1) {
                rest.split('/').nth(1).map(str::to_string)
            } else {
                None
            }
        });
        let mut profile = repo
            .create(&input.name, input.avatar_color.as_deref(), avatar_path.as_deref(), None)
            .map_err(|e| e.to_string())?;
        avatar_url_if_local(&mut profile, &st.paths);
        let mut profiles = repo.list().map_err(|e| e.to_string())?;
        hydrate_profiles_avatars(&mut profiles, &st.paths);
        let active_id = repo.get_active_profile_id();
        Ok(serde_json::json!({ "profile": profile, "profiles": profiles, "activeProfileId": active_id }))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn profiles_update(
    state: State<'_, AppState>,
    id: String,
    patch: UpdateProfileRequest,
) -> Result<serde_json::Value, String> {
    let st = state.inner().clone();
    tokio::task::spawn_blocking(move || {
        let repo = ProfileRepo::new(st.db.clone());
        let avatar_patch_owned = patch.avatar_data_url.as_deref().and_then(|s| {
            if let Some(rest) = s.split("/avatar/").nth(1) {
                rest.split('/').nth(1).map(str::to_string)
            } else {
                None
            }
        });
        let avatar_patch = if patch.remove_avatar.unwrap_or(false) {
            Some(None)
        } else {
            avatar_patch_owned.as_deref().map(Some)
        };
        let mut profile = repo
            .update(&id, patch.name.as_deref(), patch.avatar_color.as_deref(), avatar_patch)
            .map_err(|e| e.to_string())?;
        avatar_url_if_local(&mut profile, &st.paths);
        let mut profiles = repo.list().map_err(|e| e.to_string())?;
        hydrate_profiles_avatars(&mut profiles, &st.paths);
        let active_id = repo.get_active_profile_id();
        Ok(serde_json::json!({ "profile": profile, "profiles": profiles, "activeProfileId": active_id }))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn profiles_delete(
    app: AppHandle,
    state: State<'_, AppState>,
    id: String,
) -> Result<serde_json::Value, String> {
    let st = state.inner().clone();
    let (deleted, deleted_was_active, active_id, profiles, preferences) =
        tokio::task::spawn_blocking(move || {
            let repo = ProfileRepo::new(st.db.clone());
            let (deleted, active_id) = repo.delete(&id).map_err(|e| e.to_string())?;
            let deleted_was_active = deleted && active_id != id;
            if let Some(dir) = st.paths.profile_dir(&id) {
                let _ = fs::remove_dir_all(dir);
            }
            let mut profiles = repo.list().map_err(|e| e.to_string())?;
            hydrate_profiles_avatars(&mut profiles, &st.paths);
            let preferences = st.prefs.get_merged();
            Ok::<_, String>((deleted, deleted_was_active, active_id, profiles, preferences))
        })
        .await
        .map_err(|e| e.to_string())??;
    if deleted_was_active {
        state.audio.set_autoplay(preferences.autoplay_enabled);
        let use_glass = preferences.theme.is_glass()
            && !preferences.performance_mode
            && !state.efficiency_state.read().active;
        state.apply_material_now(&app, preferences.theme, use_glass);
    }
    Ok(serde_json::json!({
        "deleted": deleted,
        "deletedWasActive": deleted_was_active,
        "activeProfileId": active_id,
        "profiles": profiles,
        "preferences": preferences,
    }))
}

#[tauri::command]
pub async fn profiles_switch(
    app: AppHandle,
    state: State<'_, AppState>,
    target_id: String,
) -> Result<serde_json::Value, String> {
    let st = state.inner().clone();
    let tid = target_id.clone();
    let (profile, profiles, preferences) = tokio::task::spawn_blocking(move || {
        st.audio.flush_session_sync();
        let repo = ProfileRepo::new(st.db.clone());
        repo.set_active_profile_id(&tid).map_err(|e| e.to_string())?;
        let mut profile = repo.get_by_id(&tid).map_err(|e| e.to_string())?;
        if let Some(ref mut p) = profile {
            avatar_url_if_local(p, &st.paths);
        }
        let mut profiles = repo.list().map_err(|e| e.to_string())?;
        hydrate_profiles_avatars(&mut profiles, &st.paths);
        let preferences = st.prefs.get_merged();
        Ok::<_, String>((profile, profiles, preferences))
    })
    .await
    .map_err(|e| e.to_string())??;
    state.audio.set_autoplay(preferences.autoplay_enabled);
    let use_glass = preferences.theme.is_glass()
        && !preferences.performance_mode
        && !state.efficiency_state.read().active;
    state.apply_material_now(&app, preferences.theme, use_glass);
    Ok(serde_json::json!({
        "profile": profile,
        "profiles": profiles,
        "activeProfileId": target_id,
        "preferences": preferences,
    }))
}
