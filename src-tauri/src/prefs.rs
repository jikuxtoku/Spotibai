use std::fs;
use std::path::Path;
use parking_lot::RwLock;
use std::sync::Arc;
use spotibai_core::{DesktopPreferences, ProfilePreferences};
use spotibai_db::ProfileRepo;
use spotibai_platform_win::AppPaths;

#[derive(Clone)]
pub struct PrefsStore {
    paths: AppPaths,
    profile_repo: ProfileRepo,
    global: Arc<RwLock<DesktopPreferences>>,
}

impl PrefsStore {
    pub fn load(paths: AppPaths, profile_repo: ProfileRepo) -> Self {
        let mut prefs = fs::read_to_string(&paths.prefs_file)
            .ok()
            .and_then(|raw| serde_json::from_str::<DesktopPreferences>(&raw).ok())
            .unwrap_or_default();
        prefs.bridge_url = "http://spotibai.localhost".to_string();
        prefs.bridge_token = String::new();
        Self::clamp(&mut prefs);

        let store = Self {
            paths,
            profile_repo,
            global: Arc::new(RwLock::new(prefs)),
        };
        store.migrate_legacy_backgrounds();
        store
    }

    fn migrate_legacy_backgrounds(&self) {
        let Some(dst_dir) = self.paths.profile_backgrounds_dir("default") else { return };
        let Ok(rd) = fs::read_dir(&self.paths.backgrounds_dir) else { return };
        for entry in rd.flatten() {
            let path = entry.path();
            let name = entry.file_name().to_string_lossy().to_string();
            if path.is_file() && name.starts_with("bg-") {
                let dst = dst_dir.join(&name);
                if !dst.exists() {
                    let _ = fs::copy(&path, &dst);
                }
            }
        }
    }

    pub fn get_merged(&self) -> DesktopPreferences {
        let mut prefs = self.global.read().clone();
        let pid = self.profile_repo.get_active_profile_id();
        if let Ok(prof) = self.profile_repo.get_preferences(&pid) {
            merge_profile_into_desktop(&mut prefs, &prof);
        }
        prefs.bridge_url = "http://spotibai.localhost".to_string();
        prefs.bridge_token = String::new();
        Self::clamp(&mut prefs);
        prefs
    }

    pub fn patch(&self, patch: serde_json::Value) -> DesktopPreferences {
        let mut current = self.get_merged();
        if let (Ok(mut cur_val), Some(patch_obj)) = (serde_json::to_value(&current), patch.as_object()) {
            if let Some(cur_obj) = cur_val.as_object_mut() {
                for (k, v) in patch_obj {
                    cur_obj.insert(k.clone(), v.clone());
                }
            }
            if let Ok(next) = serde_json::from_value::<DesktopPreferences>(cur_val) {
                current = next;
            }
        }
        Self::clamp(&mut current);

        // Save global prefs JSON (also mirrors `theme` so cold-launch splash matches active profile)
        *self.global.write() = current.clone();
        Self::write_json_atomic(&self.paths.prefs_file, &current);

        // Persist the 17 per-profile keys into SQLite `profile_preferences`
        let pid = self.profile_repo.get_active_profile_id();
        let mut prof = self.profile_repo.get_preferences(&pid).unwrap_or_default();
        copy_desktop_into_profile(&current, &mut prof);
        let _ = self.profile_repo.save_preferences(&pid, &prof);

        current
    }

    #[allow(dead_code)]
    pub fn get_global_raw(&self) -> DesktopPreferences {
        self.global.read().clone()
    }

    fn write_json_atomic(path: &Path, prefs: &DesktopPreferences) {
        if let Some(parent) = path.parent() {
            let _ = fs::create_dir_all(parent);
        }
        if let Ok(json) = serde_json::to_string_pretty(prefs) {
            let tmp = path.with_extension("json.tmp");
            if fs::write(&tmp, &json).is_ok() {
                let _ = fs::rename(&tmp, path);
            }
        }
    }

    fn clamp(p: &mut DesktopPreferences) {
        p.window_opacity = p.window_opacity.clamp(55, 100);
        p.blur_intensity = p.blur_intensity.clamp(8, 32);
        p.dynamic_tint_intensity = p.dynamic_tint_intensity.clamp(0, 100);
        p.texture_intensity = p.texture_intensity.clamp(0, 100);
        p.crossfade_duration_sec = p.crossfade_duration_sec.clamp(0, 12);
        p.custom_background.blur_px = p.custom_background.blur_px.clamp(0.0, 32.0);
        p.custom_background.dim_percent = p.custom_background.dim_percent.clamp(0.0, 85.0);
        p.custom_background.zoom = p.custom_background.zoom.clamp(100.0, 200.0);
        p.custom_background.position_x = p.custom_background.position_x.clamp(0.0, 100.0);
        p.custom_background.position_y = p.custom_background.position_y.clamp(0.0, 100.0);
        p.speed_fx.speed = p.speed_fx.speed.clamp(0.5, 2.0);
        p.speed_fx.pitch_semitones = p.speed_fx.pitch_semitones.clamp(-12.0, 12.0);
        if !matches!(p.max_cache_size_gb, None | Some(1) | Some(3) | Some(10)) {
            p.max_cache_size_gb = Some(3);
        }
        p.discord_rpc_client_id = p
            .discord_rpc_client_id
            .take()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
    }
}

pub fn merge_profile_into_desktop(d: &mut DesktopPreferences, p: &ProfilePreferences) {
    d.theme = p.theme;
    d.window_opacity = p.window_opacity;
    d.blur_intensity = p.blur_intensity;
    d.dynamic_tint_enabled = p.dynamic_tint_enabled;
    d.dynamic_tint_intensity = p.dynamic_tint_intensity;
    d.texture_preset = p.texture_preset;
    d.texture_intensity = p.texture_intensity;
    d.custom_background = p.custom_background.clone();
    d.crossfade_enabled = p.crossfade_enabled;
    d.crossfade_duration_sec = p.crossfade_duration_sec;
    d.loudness_normalization = p.loudness_normalization;
    d.loudness_mode = p.loudness_mode;
    d.autoplay_enabled = p.autoplay_enabled;
    d.double_click_action = p.double_click_action;
    d.startup_playback_context = p.startup_playback_context;
    d.pause_on_device_change = p.pause_on_device_change;
    d.speed_fx = p.speed_fx.clone();
}

pub fn copy_desktop_into_profile(d: &DesktopPreferences, p: &mut ProfilePreferences) {
    p.theme = d.theme;
    p.window_opacity = d.window_opacity;
    p.blur_intensity = d.blur_intensity;
    p.dynamic_tint_enabled = d.dynamic_tint_enabled;
    p.dynamic_tint_intensity = d.dynamic_tint_intensity;
    p.texture_preset = d.texture_preset;
    p.texture_intensity = d.texture_intensity;
    p.custom_background = d.custom_background.clone();
    p.crossfade_enabled = d.crossfade_enabled;
    p.crossfade_duration_sec = d.crossfade_duration_sec;
    p.loudness_normalization = d.loudness_normalization;
    p.loudness_mode = d.loudness_mode;
    p.autoplay_enabled = d.autoplay_enabled;
    p.double_click_action = d.double_click_action;
    p.startup_playback_context = d.startup_playback_context;
    p.pause_on_device_change = d.pause_on_device_change;
    p.speed_fx = d.speed_fx.clone();
}
