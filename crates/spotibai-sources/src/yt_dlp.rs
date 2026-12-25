use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, UNIX_EPOCH};
use parking_lot::Mutex;
use reqwest::Client;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::io::AsyncReadExt;
use tokio::process::Command;
use tokio::time::timeout;
use tracing::{info, warn};
use spotibai_core::{
    to_canonical_track_id, SearchSource, Track, YtDlpCheckUpdateResponse, YtDlpSource,
    YtDlpUpdateResponse,
};
use crate::error::{SourceError, SourceResult};
use crate::job_object::KillOnCloseJob;
use crate::types::{compute_safe_stream_expiry, now_ms, AudioPrefer, ResolvedAudioStream};

const MAX_OUTPUT_BYTES: usize = 8 * 1024 * 1024;
const EXTRACT_TIMEOUT: Duration = Duration::from_secs(18);
const SEARCH_TIMEOUT: Duration = Duration::from_secs(12);
const META_TIMEOUT: Duration = Duration::from_secs(6);

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct YtDlpMetaCache {
    binary_path: String,
    size: u64,
    mtime_ms: u64,
    version: Option<String>,
    supports_js_runtimes: bool,
}

#[derive(Debug, Clone)]
pub struct ResolvedYtDlpBinary {
    pub path: PathBuf,
    pub source: YtDlpSource,
    pub version: Option<String>,
    pub supports_js_runtimes: bool,
}

#[derive(Clone)]
pub struct YtDlpManager {
    http: Client,
    user_data_dir: PathBuf,
    resources_dir: Option<PathBuf>,
    job: Option<KillOnCloseJob>,
    active_count: Arc<AtomicUsize>,
    active_pids: Arc<Mutex<HashSet<u32>>>,
    cached_bin: Arc<Mutex<Option<ResolvedYtDlpBinary>>>,
}

impl YtDlpManager {
    pub fn new(http: Client, user_data_dir: PathBuf, resources_dir: Option<PathBuf>) -> Self {
        Self {
            http,
            user_data_dir,
            resources_dir,
            job: KillOnCloseJob::new(),
            active_count: Arc::new(AtomicUsize::new(0)),
            active_pids: Arc::new(Mutex::new(HashSet::new())),
            cached_bin: Arc::new(Mutex::new(None)),
        }
    }

    pub fn active_processes(&self) -> usize {
        self.active_count.load(Ordering::Relaxed)
    }

    pub fn user_bin_path(&self) -> PathBuf {
        self.user_data_dir.join("bin").join("yt-dlp.exe")
    }

    fn meta_cache_path(&self) -> PathBuf {
        self.user_data_dir.join("cache").join("yt-dlp-meta.json")
    }

    pub fn resolve_binary(&self, refresh: bool) -> Option<ResolvedYtDlpBinary> {
        if !refresh {
            if let Some(ref b) = *self.cached_bin.lock() {
                if b.path.exists() {
                    return Some(b.clone());
                }
            }
        }

        let mut candidates: Vec<(PathBuf, YtDlpSource)> = vec![(self.user_bin_path(), YtDlpSource::User)];
        if let Some(ref res) = self.resources_dir {
            candidates.push((res.join("bin").join("yt-dlp.exe"), YtDlpSource::Bundled));
            candidates.push((res.join("infra").join("bin").join("yt-dlp.exe"), YtDlpSource::Bundled));
        }
        if let Ok(env_p) = std::env::var("YTDLP_PATH") {
            let trimmed = env_p.trim();
            if !trimmed.is_empty() {
                candidates.push((PathBuf::from(trimmed), YtDlpSource::Path));
            }
        }
        if let Ok(path_env) = std::env::var("PATH") {
            for dir in std::env::split_paths(&path_env) {
                for name in ["yt-dlp.exe", "yt-dlp.cmd", "yt-dlp"] {
                    candidates.push((dir.join(name), YtDlpSource::Path));
                }
            }
        }

        for (path, source) in candidates {
            if path.is_file() {
                let (version, supports_js_runtimes) = self.load_or_probe_meta(&path);
                let resolved = ResolvedYtDlpBinary {
                    path,
                    source,
                    version,
                    supports_js_runtimes,
                };
                *self.cached_bin.lock() = Some(resolved.clone());
                return Some(resolved);
            }
        }
        None
    }

    fn load_or_probe_meta(&self, bin_path: &Path) -> (Option<String>, bool) {
        let Ok(meta) = fs::metadata(bin_path) else {
            return (None, false);
        };
        let size = meta.len();
        let mtime_ms = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        let path_str = bin_path.to_string_lossy().to_string();

        if let Ok(raw) = fs::read_to_string(self.meta_cache_path()) {
            if let Ok(cached) = serde_json::from_str::<YtDlpMetaCache>(&raw) {
                if cached.binary_path == path_str
                    && cached.size == size
                    && cached.mtime_ms.abs_diff(mtime_ms) <= 10
                {
                    return (cached.version, cached.supports_js_runtimes);
                }
            }
        }
        (None, false)
    }

    fn save_meta(&self, bin_path: &Path, version: Option<String>, supports_js_runtimes: bool) {
        let Ok(meta) = fs::metadata(bin_path) else { return };
        let mtime_ms = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        let payload = YtDlpMetaCache {
            binary_path: bin_path.to_string_lossy().to_string(),
            size: meta.len(),
            mtime_ms,
            version,
            supports_js_runtimes,
        };
        let cache_path = self.meta_cache_path();
        if let Some(parent) = cache_path.parent() {
            let _ = fs::create_dir_all(parent);
        }
        if let Ok(json) = serde_json::to_string(&payload) {
            let _ = fs::write(cache_path, json);
        }
    }

    pub async fn probe_metadata(&self, refresh: bool) -> Option<ResolvedYtDlpBinary> {
        let mut bin = self.resolve_binary(refresh)?;
        if bin.version.is_none() || refresh {
            let ver = self
                .run_capture(&bin.path, &["--version"], META_TIMEOUT)
                .await
                .ok()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty());
            let help = self
                .run_capture(&bin.path, &["--help"], META_TIMEOUT)
                .await
                .unwrap_or_default();
            let supports_js = help.contains("--js-runtimes");
            self.save_meta(&bin.path, ver.clone(), supports_js);
            bin.version = ver;
            bin.supports_js_runtimes = supports_js;
            *self.cached_bin.lock() = Some(bin.clone());
        }
        Some(bin)
    }

    async fn run_capture(&self, bin_path: &Path, args: &[&str], limit: Duration) -> SourceResult<String> {
        let mut cmd = Command::new(bin_path);
        cmd.args(args)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        #[cfg(windows)]
        cmd.creation_flags(CREATE_NO_WINDOW);

        let mut child = cmd.spawn().map_err(|e| SourceError::YtDlp(format!("spawn failed: {e}")))?;
        let pid = child.id();
        if let Some(p) = pid {
            if let Some(ref job) = self.job {
                job.assign_pid(p);
            }
            self.active_pids.lock().insert(p);
        }
        self.active_count.fetch_add(1, Ordering::Relaxed);

        let stdout_handle = child.stdout.take();
        let stderr_handle = child.stderr.take();

        let fut = async {
            let read_stdout = async {
                let mut buf = Vec::new();
                if let Some(out) = stdout_handle {
                    let _ = out.take(MAX_OUTPUT_BYTES as u64).read_to_end(&mut buf).await;
                }
                buf
            };
            let read_stderr = async {
                let mut buf = Vec::new();
                if let Some(err) = stderr_handle {
                    let _ = err.take(MAX_OUTPUT_BYTES as u64).read_to_end(&mut buf).await;
                }
                buf
            };
            let (out_bytes, err_bytes, status) = tokio::join!(read_stdout, read_stderr, child.wait());
            (out_bytes, err_bytes, status)
        };

        let result = timeout(limit, fut).await;
        if let Some(p) = pid {
            self.active_pids.lock().remove(&p);
        }
        self.active_count.fetch_sub(1, Ordering::Relaxed);

        let (out_bytes, err_bytes, status) = match result {
            Ok(v) => v,
            Err(_) => {
                let _ = child.kill().await;
                return Err(SourceError::Timeout);
            }
        };

        let status = status.map_err(|e| SourceError::YtDlp(format!("wait failed: {e}")))?;
        if !status.success() {
            let stderr_s = String::from_utf8_lossy(&err_bytes);
            return Err(SourceError::YtDlp(format!(
                "exit {}: {}",
                status.code().unwrap_or(-1),
                stderr_s.chars().take(400).collect::<String>()
            )));
        }
        Ok(String::from_utf8_lossy(&out_bytes).to_string())
    }

    pub fn kill_all_sync(&self) {
        #[cfg(windows)]
        {
            let pids: Vec<u32> = self.active_pids.lock().drain().collect();
            for pid in pids {
                let _ = std::process::Command::new("taskkill")
                    .args(["/pid", &pid.to_string(), "/t", "/f"])
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .status();
            }
        }
    }

    pub async fn extract_audio_stream(
        &self,
        target_url: &str,
        prefer: AudioPrefer,
    ) -> SourceResult<ResolvedAudioStream> {
        let bin = self
            .resolve_binary(false)
            .ok_or_else(|| SourceError::YtDlp("yt-dlp binary not found".into()))?;
        let selector = match prefer {
            AudioPrefer::Opus => {
                "bestaudio[acodec=opus][ext=webm]/bestaudio[ext=webm]/bestaudio[ext=m4a]/bestaudio"
            }
            AudioPrefer::Aac => {
                "bestaudio[ext=m4a]/bestaudio[acodec^=mp4a]/bestaudio[ext=webm]/bestaudio"
            }
        };
        let args = [
            "--no-playlist",
            "--no-warnings",
            "--no-check-certificates",
            "--force-ipv4",
            "-f",
            selector,
            "--dump-json",
            target_url,
        ];
        let raw = match self.run_capture(&bin.path, &args, EXTRACT_TIMEOUT).await {
            Ok(out) => out,
            Err(first_err)
                if bin.supports_js_runtimes
                    && (target_url.contains("youtube.com") || target_url.contains("youtu.be")) =>
            {
                if let Some(node_path) = find_node_on_path() {
                    let js_arg = format!("node:{node_path}");
                    let pass2 = [
                        "--no-playlist",
                        "--no-warnings",
                        "--no-check-certificates",
                        "--force-ipv4",
                        "-f",
                        selector,
                        "--dump-json",
                        "--js-runtimes",
                        &js_arg,
                        target_url,
                    ];
                    self.run_capture(&bin.path, &pass2, EXTRACT_TIMEOUT).await.map_err(|_| first_err)?
                } else {
                    return Err(first_err);
                }
            }
            Err(e) => return Err(e),
        };
        let json: serde_json::Value = serde_json::from_str(raw.trim())?;
        let stream_url = json
            .get("url")
            .and_then(|v| v.as_str())
            .ok_or_else(|| SourceError::YtDlp("missing stream URL in yt-dlp JSON".into()))?
            .to_string();
        let acodec = json.get("acodec").and_then(|v| v.as_str()).unwrap_or("opus");
        let ext = json.get("ext").and_then(|v| v.as_str()).unwrap_or("webm");
        let mime_type = match ext {
            "m4a" | "mp4" => "audio/mp4",
            "ogg" => "audio/ogg",
            "mp3" => "audio/mpeg",
            _ => "audio/webm",
        }
        .to_string();
        let bitrate_kbps = json.get("abr").or_else(|| json.get("tbr")).and_then(|v| v.as_f64());
        let sample_rate = json.get("asr").and_then(|v| v.as_u64()).map(|v| v as u32);
        let content_length = json.get("filesize").or_else(|| json.get("filesize_approx")).and_then(|v| v.as_u64());
        let is_hls = json
            .get("protocol")
            .and_then(|v| v.as_str())
            .is_some_and(|p| p.contains("m3u8"));
        let mut headers = std::collections::HashMap::new();
        if let Some(obj) = json.get("http_headers").and_then(|v| v.as_object()) {
            for (k, v) in obj {
                if let Some(vs) = v.as_str() {
                    headers.insert(k.clone(), vs.to_string());
                }
            }
        }
        Ok(ResolvedAudioStream {
            expires_at_ms: compute_safe_stream_expiry(&stream_url, now_ms()),
            url: stream_url,
            mime_type,
            codec: acodec.to_string(),
            bitrate_kbps,
            sample_rate,
            itag: json.get("format_id").and_then(|v| v.as_str()).and_then(|s| s.parse().ok()),
            content_length,
            loudness_db: None,
            is_hls,
            is_direct_file: false,
            capped_at_1mib: false,
            provider: "yt-dlp".to_string(),
            headers,
        })
    }

    pub async fn search_tracks(
        &self,
        query: &str,
        source: SearchSource,
        limit: usize,
    ) -> SourceResult<Vec<Track>> {
        let bin = self
            .resolve_binary(false)
            .ok_or_else(|| SourceError::YtDlp("yt-dlp binary not found".into()))?;
        let prefix = if source == SearchSource::Soundcloud {
            "scsearch"
        } else {
            "ytsearch"
        };
        let target = format!("{prefix}{}:{}", limit.clamp(1, 30), query);
        let raw = self
            .run_capture(
                &bin.path,
                &["--flat-playlist", "--no-warnings", "--no-check-certificates", "--dump-json", &target],
                SEARCH_TIMEOUT,
            )
            .await?;
        let mut tracks = Vec::new();
        for line in raw.lines() {
            let trimmed = line.trim();
            if trimmed.is_empty() { continue; }
            let Ok(v) = serde_json::from_str::<serde_json::Value>(trimmed) else { continue };
            let raw_id = v.get("id").and_then(|x| x.as_str()).unwrap_or_default();
            if raw_id.is_empty() { continue; }
            let title = v.get("title").and_then(|x| x.as_str()).unwrap_or("Unknown").to_string();
            let author = v.get("uploader").or_else(|| v.get("channel")).and_then(|x| x.as_str()).unwrap_or("Unknown Artist").to_string();
            let dur_ms = v.get("duration").and_then(|x| x.as_f64()).unwrap_or(0.0) * 1000.0;
            let uri = v.get("webpage_url").or_else(|| v.get("url")).and_then(|x| x.as_str()).map(str::to_string);
            let art = v.get("thumbnail").and_then(|x| x.as_str()).map(str::to_string);
            let canonical = to_canonical_track_id(source, raw_id);
            tracks.push(Track {
                queue_item_id: None,
                encoded: format!("{}:{}", source.as_str(), raw_id),
                identifier: canonical,
                title,
                author,
                duration_ms: dur_ms.max(0.0),
                is_stream: dur_ms <= 0.0,
                is_seekable: dur_ms > 0.0,
                uri,
                artwork_url: art,
                source,
                isrc: None,
                album: None,
                artist_browse_id: None,
                local_path: None,
                requester: None,
                loudness_db: None,
                replay_gain_db: None,
            });
        }
        Ok(tracks)
    }

    pub async fn check_for_update(&self) -> YtDlpCheckUpdateResponse {
        let bin = self.resolve_binary(false);
        let current = bin.as_ref().and_then(|b| b.version.clone());
        let source = bin.as_ref().map(|b| b.source).unwrap_or(YtDlpSource::Missing);
        let resp = self
            .http
            .get("https://api.github.com/repos/yt-dlp/yt-dlp/releases/latest")
            .header("Accept", "application/vnd.github+json")
            .header("User-Agent", concat!("Spotibai/", env!("CARGO_PKG_VERSION")))
            .timeout(Duration::from_secs(10))
            .send()
            .await;
        match resp {
            Ok(r) if r.status().is_success() => {
                let json: serde_json::Value = r.json().await.unwrap_or_default();
                let latest = json.get("tag_name").and_then(|v| v.as_str()).map(str::to_string);
                let url = json.get("html_url").and_then(|v| v.as_str()).map(str::to_string);
                let update_available = match (&current, &latest) {
                    (Some(c), Some(l)) => c.trim() != l.trim(),
                    (None, Some(_)) => true,
                    _ => false,
                };
                YtDlpCheckUpdateResponse {
                    current_version: current,
                    latest_version: latest,
                    update_available,
                    release_url: url,
                    source,
                    error: None,
                }
            }
            Ok(r) => YtDlpCheckUpdateResponse {
                current_version: current,
                latest_version: None,
                update_available: false,
                release_url: None,
                source,
                error: Some(format!("GitHub API returned HTTP {}", r.status().as_u16())),
            },
            Err(e) => YtDlpCheckUpdateResponse {
                current_version: current,
                latest_version: None,
                update_available: false,
                release_url: None,
                source,
                error: Some(e.to_string()),
            },
        }
    }

    pub async fn self_update(&self) -> SourceResult<YtDlpUpdateResponse> {
        let prev = self.resolve_binary(false).and_then(|b| b.version);
        let release: serde_json::Value = self
            .http
            .get("https://api.github.com/repos/yt-dlp/yt-dlp/releases/latest")
            .header("Accept", "application/vnd.github+json")
            .header("User-Agent", concat!("Spotibai/", env!("CARGO_PKG_VERSION")))
            .timeout(Duration::from_secs(15))
            .send()
            .await?
            .error_for_status()?
            .json()
            .await?;

        let latest_ver = release
            .get("tag_name")
            .and_then(|v| v.as_str())
            .ok_or_else(|| SourceError::YtDlp("release missing tag_name".into()))?
            .to_string();
        let assets = release
            .get("assets")
            .and_then(|v| v.as_array())
            .ok_or_else(|| SourceError::YtDlp("release missing assets".into()))?;
        let exe_asset = assets
            .iter()
            .find(|a| a.get("name").and_then(|n| n.as_str()) == Some("yt-dlp.exe"))
            .ok_or_else(|| SourceError::YtDlp("yt-dlp.exe asset not found".into()))?;
        let dl_url = exe_asset
            .get("browser_download_url")
            .and_then(|u| u.as_str())
            .ok_or_else(|| SourceError::YtDlp("missing browser_download_url".into()))?;

        // Mandatory SHA-256 verification from asset digest or SHA2-256SUMS
        let mut expected_sha: Option<String> = exe_asset
            .get("digest")
            .and_then(|d| d.as_str())
            .and_then(|s| s.strip_prefix("sha256:"))
            .map(|s| s.trim().to_ascii_lowercase());
        if expected_sha.is_none() {
            if let Some(sums_url) = assets
                .iter()
                .find(|a| a.get("name").and_then(|n| n.as_str()) == Some("SHA2-256SUMS"))
                .and_then(|a| a.get("browser_download_url"))
                .and_then(|u| u.as_str())
            {
                let sums_txt = self.http.get(sums_url).timeout(Duration::from_secs(15)).send().await?.text().await?;
                for line in sums_txt.lines() {
                    let mut parts = line.split_whitespace();
                    if let (Some(hash), Some(name)) = (parts.next(), parts.next()) {
                        if name.trim_start_matches('*') == "yt-dlp.exe" && hash.len() == 64 {
                            expected_sha = Some(hash.to_ascii_lowercase());
                            break;
                        }
                    }
                }
            }
        }
        let expected_sha = expected_sha.ok_or_else(|| {
            SourceError::Integrity("Refusing to install yt-dlp.exe without SHA-256 checksum".into())
        })?;

        let bytes = self
            .http
            .get(dl_url)
            .timeout(Duration::from_secs(120))
            .send()
            .await?
            .error_for_status()?
            .bytes()
            .await?;
        let actual_sha = hex::encode(Sha256::digest(&bytes));
        if actual_sha != expected_sha {
            return Err(SourceError::Integrity(format!(
                "SHA-256 mismatch for yt-dlp.exe: expected {expected_sha}, got {actual_sha}"
            )));
        }

        let target = self.user_bin_path();
        let target_dir = target.parent().unwrap();
        fs::create_dir_all(target_dir)?;
        let part = target_dir.join(format!("yt-dlp.exe.part.{}", &actual_sha[..12]));
        fs::write(&part, &bytes)?;

        // Validate downloaded binary executes `--version`
        let ver_check = self.run_capture(&part, &["--version"], META_TIMEOUT).await?;
        let verified_ver = ver_check.trim().to_string();

        self.kill_all_sync();
        let old = target_dir.join("yt-dlp.exe.old");
        let had_existing = target.exists();
        if had_existing {
            let _ = fs::remove_file(&old);
            fs::rename(&target, &old)?;
        }
        if let Err(e) = fs::rename(&part, &target) {
            if had_existing {
                let _ = fs::rename(&old, &target);
            }
            let _ = fs::remove_file(&part);
            return Err(SourceError::Io(e));
        }
        let _ = fs::remove_file(&old);
        self.save_meta(&target, Some(verified_ver.clone()), true);
        let resolved = ResolvedYtDlpBinary {
            path: target.clone(),
            source: YtDlpSource::User,
            version: Some(verified_ver.clone()),
            supports_js_runtimes: true,
        };
        *self.cached_bin.lock() = Some(resolved);
        info!("Updated yt-dlp.exe to {verified_ver} (SHA-256 verified)");

        Ok(YtDlpUpdateResponse {
            updated: true,
            previous_version: prev,
            version: Some(latest_ver),
            path: Some(target.to_string_lossy().to_string()),
            source: YtDlpSource::User,
            message: format!("Updated yt-dlp to {verified_ver}"),
        })
    }
}

impl Drop for YtDlpManager {
    fn drop(&mut self) {
        if Arc::strong_count(&self.active_pids) == 1 {
            if !self.active_pids.lock().is_empty() {
                warn!("Killing active yt-dlp processes on manager drop");
                self.kill_all_sync();
            }
        }
    }
}

fn find_node_on_path() -> Option<String> {
    let path_env = std::env::var("PATH").ok()?;
    for dir in std::env::split_paths(&path_env) {
        for name in ["node.exe", "node"] {
            let cand = dir.join(name);
            if cand.is_file() {
                return Some(cand.to_string_lossy().to_string());
            }
        }
    }
    None
}
