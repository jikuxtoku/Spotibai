use std::fs;
use tauri::{AppHandle, State};
use tauri_plugin_dialog::DialogExt;
use spotibai_core::{CreateProfileRequest, UpdateProfileRequest};
use spotibai_db::ProfileRepo;
use crate::image_baker::process_avatar_bytes;
use crate::state::AppState;

fn avatar_url_if_local(profile: &mut spotibai_core::Profile, pid: &str, paths: &spotibai_platform_win::AppPaths) {
    if let Some(ref raw) = profile.avatar_data_url {
        if !raw.starts_with("http://") && !raw.starts_with("https://") && !raw.starts_with("data:") {
            if let Some(dir) = paths.profile_dir(pid) {
                if dir.join(raw).exists() {
                    profile.avatar_data_url = Some(format!("http://spotibai.localhost/avatar/{pid}/{raw}"));
                }
            }
        }
    }
}

#[tauri::command]
pub fn profiles_list(state: State<'_, AppState>) -> Result<serde_json::Value, String> {
    let repo = ProfileRepo::new(state.db.clone());
    let mut profiles = repo.list().map_err(|e| e.to_string())?;
    for p in &mut profiles {
        let id = p.id.clone();
        avatar_url_if_local(p, &id, &state.paths);
    }
    let active_id = repo.get_active_profile_id();
    Ok(serde_json::json!({ "profiles": profiles, "activeProfileId": active_id }))
}

#[tauri::command]
pub fn profiles_pick_avatar(app: AppHandle, state: State<'_, AppState>) -> serde_json::Value {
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
    let pid = state.db.active_profile_id();
    if let Some(dir) = state.paths.profile_dir(&pid) {
        let _ = fs::create_dir_all(&dir);
        if fs::write(dir.join(&fname), &bytes).is_ok() {
            return serde_json::json!({
                "ok": true,
                "dataUrl": format!("http://spotibai.localhost/avatar/{pid}/{fname}")
            });
        }
    }
    serde_json::json!({ "ok": false, "error": "Failed to save avatar" })
}

#[tauri::command]
pub fn profiles_create(
    state: State<'_, AppState>,
    input: CreateProfileRequest,
) -> Result<serde_json::Value, String> {
    let repo = ProfileRepo::new(state.db.clone());
    let avatar_path = input.avatar_data_url.as_deref().and_then(|s| {
        if let Some(rest) = s.split("/avatar/").nth(1) {
            rest.split('/').nth(1).map(str::to_string)
        } else {
            None
        }
    });
    let profile = repo
        .create(&input.name, input.avatar_color.as_deref(), avatar_path.as_deref(), None)
        .map_err(|e| e.to_string())?;
    let profiles = repo.list().map_err(|e| e.to_string())?;
    let active_id = repo.get_active_profile_id();
    Ok(serde_json::json!({ "profile": profile, "profiles": profiles, "activeProfileId": active_id }))
}

#[tauri::command]
pub fn profiles_update(
    state: State<'_, AppState>,
    id: String,
    patch: UpdateProfileRequest,
) -> Result<serde_json::Value, String> {
    let repo = ProfileRepo::new(state.db.clone());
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
    let profile = repo
        .update(&id, patch.name.as_deref(), patch.avatar_color.as_deref(), avatar_patch)
        .map_err(|e| e.to_string())?;
    let profiles = repo.list().map_err(|e| e.to_string())?;
    let active_id = repo.get_active_profile_id();
    Ok(serde_json::json!({ "profile": profile, "profiles": profiles, "activeProfileId": active_id }))
}

#[tauri::command]
pub fn profiles_delete(
    app: AppHandle,
    state: State<'_, AppState>,
    id: String,
) -> Result<serde_json::Value, String> {
    let repo = ProfileRepo::new(state.db.clone());
    let (deleted, active_id) = repo.delete(&id).map_err(|e| e.to_string())?;
    let deleted_was_active = deleted && active_id != id;
    if let Some(dir) = state.paths.profile_dir(&id) {
        let _ = fs::remove_dir_all(dir);
    }
    let profiles = repo.list().map_err(|e| e.to_string())?;
    let preferences = state.prefs.get_merged();
    if deleted_was_active {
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
pub fn profiles_switch(
    app: AppHandle,
    state: State<'_, AppState>,
    target_id: String,
) -> Result<serde_json::Value, String> {
    state.audio.flush_session_sync();
    let repo = ProfileRepo::new(state.db.clone());
    repo.set_active_profile_id(&target_id).map_err(|e| e.to_string())?;
    let profile = repo.get_by_id(&target_id).map_err(|e| e.to_string())?;
    let profiles = repo.list().map_err(|e| e.to_string())?;
    let preferences = state.prefs.get_merged();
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
