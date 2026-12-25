use std::fs;
use std::path::{Path, PathBuf};
use regex::Regex;
use std::sync::LazyLock;

static SAFE_PROFILE_ID: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[a-zA-Z0-9_-]{1,64}$").unwrap());

#[derive(Debug, Clone)]
pub struct AppPaths {
    pub is_portable: bool,
    pub data_dir: PathBuf,
    pub webview_dir: PathBuf,
    pub prefs_file: PathBuf,
    pub db_path: PathBuf,
    pub media_cache_dir: PathBuf,
    pub artwork_cache_dir: PathBuf,
    pub backgrounds_dir: PathBuf,
    pub profiles_dir: PathBuf,
    pub bin_dir: PathBuf,
    pub cache_dir: PathBuf,
    pub log_file: PathBuf,
    pub default_music_dir: PathBuf,
}

pub fn resolve_portable_root(
    env_portable: Option<PathBuf>,
    exe_path: Option<&Path>,
) -> Option<PathBuf> {
    if let Some(root) = env_portable.filter(|p| !p.as_os_str().is_empty()) {
        return Some(root);
    }
    let exe = exe_path?;
    let exe_dir = exe.parent()?;
    let file_name_matches = exe
        .file_name()
        .and_then(|n| n.to_str())
        .map(|s| s.to_ascii_lowercase().contains("portable"))
        .unwrap_or(false);
    if file_name_matches
        || exe_dir.join("portable.txt").is_file()
        || exe_dir.join(".portable").is_file()
    {
        return Some(exe_dir.to_path_buf());
    }
    None
}

impl AppPaths {
    pub fn resolve(default_appdata_dir: PathBuf, default_music_dir: PathBuf) -> Self {
        let env_portable = std::env::var_os("PORTABLE_EXECUTABLE_DIR")
            .or_else(|| std::env::var_os("SPOTIBAI_PORTABLE_DIR"))
            .map(PathBuf::from)
            .filter(|p| !p.as_os_str().is_empty());
        let exe_path = std::env::current_exe().ok();
        let portable_root = resolve_portable_root(env_portable, exe_path.as_deref());

        let (is_portable, data_dir) = match portable_root {
            Some(root) => (true, root.join("data")),
            None => (false, default_appdata_dir),
        };

        let media_cache_dir = data_dir.join("media-cache");
        let paths = Self {
            is_portable,
            webview_dir: data_dir.join("webview2"),
            prefs_file: data_dir.join("re-zero-prefs.json"),
            db_path: data_dir.join("kaijin.db"),
            artwork_cache_dir: media_cache_dir.join("artwork"),
            media_cache_dir,
            backgrounds_dir: data_dir.join("backgrounds"),
            profiles_dir: data_dir.join("profiles"),
            bin_dir: data_dir.join("bin"),
            cache_dir: data_dir.join("cache"),
            log_file: data_dir.join("spotibai-backend.log"),
            data_dir,
            default_music_dir,
        };
        paths.ensure_dirs();
        paths
    }

    pub fn ensure_dirs(&self) {
        for d in [
            &self.data_dir,
            &self.webview_dir,
            &self.media_cache_dir,
            &self.artwork_cache_dir,
            &self.backgrounds_dir,
            &self.profiles_dir,
            &self.bin_dir,
            &self.cache_dir,
        ] {
            let _ = fs::create_dir_all(d);
        }
    }

    pub fn is_safe_profile_id(id: &str) -> bool {
        SAFE_PROFILE_ID.is_match(id)
    }

    pub fn profile_dir(&self, profile_id: &str) -> Option<PathBuf> {
        if !Self::is_safe_profile_id(profile_id) {
            return None;
        }
        Some(self.profiles_dir.join(profile_id))
    }

    pub fn profile_backgrounds_dir(&self, profile_id: &str) -> Option<PathBuf> {
        let dir = self.profile_dir(profile_id)?.join("backgrounds");
        let _ = fs::create_dir_all(&dir);
        Some(dir)
    }

    pub fn ensure_safe_child(base: &Path, child_name: &str) -> Option<PathBuf> {
        if child_name.is_empty()
            || child_name.contains('/')
            || child_name.contains('\\')
            || child_name.contains("..")
        {
            return None;
        }
        Some(base.join(child_name))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn make_temp_dir(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("spotibai-paths-{label}-{nanos}"));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn env_var_overrides_exe_name_and_path() {
        let env_dir = PathBuf::from(r"C:\override-portable");
        let exe = PathBuf::from(r"C:\Program Files\Spotibai\Spotibai.exe");
        assert_eq!(
            resolve_portable_root(Some(env_dir.clone()), Some(&exe)),
            Some(env_dir)
        );
    }

    #[test]
    fn portable_exe_filename_auto_detects_portable_mode() {
        let exe = PathBuf::from(r"D:\USB\Spotibai-Portable-2.2.0.exe");
        assert_eq!(
            resolve_portable_root(None, Some(&exe)),
            Some(PathBuf::from(r"D:\USB"))
        );
    }

    #[test]
    fn portable_marker_file_auto_detects_portable_mode() {
        let dir = make_temp_dir("marker");
        let exe = dir.join("Spotibai.exe");
        fs::write(dir.join("portable.txt"), "").unwrap();
        assert_eq!(resolve_portable_root(None, Some(&exe)), Some(dir.clone()));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn normal_exe_without_marker_uses_installed_mode() {
        let dir = make_temp_dir("installed");
        let exe = dir.join("Spotibai.exe");
        assert_eq!(resolve_portable_root(None, Some(&exe)), None);
        let _ = fs::remove_dir_all(&dir);
    }
}
