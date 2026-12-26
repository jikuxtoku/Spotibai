use std::collections::HashSet;
use std::fs::{self, File};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, UNIX_EPOCH};
use bytes::Bytes;
use chrono::Utc;
use lru::LruCache;
use parking_lot::Mutex;
use reqwest::Client;
use serde::{Deserialize, Serialize};
use sha1::{Digest, Sha1};
use tracing::warn;
use spotibai_core::{CachedTrackEntry, MediaCacheStats, Track};
use crate::error::SourceResult;
use crate::types::ResolvedAudioStream;

const CHUNK_BYTES_FG: u64 = 1024 * 1024;
const CHUNK_BYTES_BG: u64 = 512 * 1024;
const MAX_CACHEABLE_BYTES: u64 = 120 * 1024 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AudioCacheMeta {
    cache_key: String,
    ext: String,
    mime_type: String,
    codec: Option<String>,
    size_bytes: u64,
    cached_at: String,
    last_accessed_at_ms: i64,
    track: Option<Track>,
}

struct HotEntry {
    bytes: Arc<[u8]>,
    mime_type: String,
    codec: Option<String>,
}

#[derive(Clone)]
pub struct MediaCacheService {
    http: Client,
    cache_dir: PathBuf,
    audio_dir: PathBuf,
    artwork_dir: PathBuf,
    lyrics_dir: PathBuf,
    max_cache_bytes: Arc<AtomicU64>, // 0 = unlimited
    background_throttled: Arc<AtomicBool>,
    hot_cap_bytes: Arc<AtomicU64>,
    hot: Arc<Mutex<(LruCache<String, HotEntry>, u64)>>,
    in_flight: Arc<Mutex<HashSet<String>>>,
    runtime_handle: Arc<Mutex<Option<tokio::runtime::Handle>>>,
}

impl MediaCacheService {
    pub fn new(http: Client, cache_dir: PathBuf, max_cache_gb: Option<u32>) -> Self {
        let audio_dir = cache_dir.join("audio");
        let artwork_dir = cache_dir.join("artwork");
        let lyrics_dir = cache_dir.join("lyrics");
        for d in [&audio_dir, &artwork_dir, &lyrics_dir] {
            let _ = fs::create_dir_all(d);
        }
        let max_bytes = max_cache_gb
            .map(|gb| gb as u64 * 1024 * 1024 * 1024)
            .unwrap_or(0);
        Self {
            http,
            cache_dir,
            audio_dir,
            artwork_dir,
            lyrics_dir,
            max_cache_bytes: Arc::new(AtomicU64::new(max_bytes)),
            background_throttled: Arc::new(AtomicBool::new(false)),
            // Bounded 4 MiB hot seek cache (OS page cache handles SSD reads < 0.5 ms)
            hot_cap_bytes: Arc::new(AtomicU64::new(4 * 1024 * 1024)),
            hot: Arc::new(Mutex::new((LruCache::unbounded(), 0))),
            in_flight: Arc::new(Mutex::new(HashSet::new())),
            runtime_handle: Arc::new(Mutex::new(None)),
        }
    }

    pub fn set_runtime_handle(&self, handle: tokio::runtime::Handle) {
        *self.runtime_handle.lock() = Some(handle);
    }

    pub fn cache_dir(&self) -> &Path {
        &self.cache_dir
    }

    pub fn artwork_dir(&self) -> &Path {
        &self.artwork_dir
    }

    pub fn clear_hot(&self) {
        let mut g = self.hot.lock();
        g.0.clear();
        g.1 = 0;
    }

    pub fn set_hot_cap_bytes(&self, cap: u64) {
        self.hot_cap_bytes.store(cap, Ordering::Relaxed);
        let mut guard = self.hot.lock();
        while guard.1 > cap {
            if let Some((_, evicted)) = guard.0.pop_lru() {
                guard.1 = guard.1.saturating_sub(evicted.bytes.len() as u64);
            } else {
                break;
            }
        }
    }

    pub fn set_background_throttle(&self, throttled: bool) {
        self.background_throttled.store(throttled, Ordering::Relaxed);
    }

    pub fn is_background_throttled(&self) -> bool {
        self.background_throttled.load(Ordering::Relaxed)
    }

    pub fn set_max_cache_gb(&self, gb: Option<u32>) {
        let bytes = gb.map(|g| g as u64 * 1024 * 1024 * 1024).unwrap_or(0);
        self.max_cache_bytes.store(bytes, Ordering::Relaxed);
        if bytes > 0 {
            let _ = self.evict_if_needed();
        }
    }

    pub fn max_cache_gb(&self) -> Option<u32> {
        let b = self.max_cache_bytes.load(Ordering::Relaxed);
        if b == 0 { None } else { Some((b / (1024 * 1024 * 1024)) as u32) }
    }

    pub fn key_hash(cache_key: &str) -> String {
        hex::encode(Sha1::digest(cache_key.as_bytes()))
    }

    pub fn get_hot(&self, cache_key: &str) -> Option<(Arc<[u8]>, String, Option<String>)> {
        let mut guard = self.hot.lock();
        let entry = guard.0.get(cache_key)?;
        Some((entry.bytes.clone(), entry.mime_type.clone(), entry.codec.clone()))
    }

    pub fn put_hot(&self, cache_key: String, bytes: Arc<[u8]>, mime_type: String, codec: Option<String>) {
        let cap = self.hot_cap_bytes.load(Ordering::Relaxed);
        let len = bytes.len() as u64;
        if len == 0 || len > cap {
            return;
        }
        let mut guard = self.hot.lock();
        if let Some(prev) = guard.0.pop(&cache_key) {
            guard.1 = guard.1.saturating_sub(prev.bytes.len() as u64);
        }
        while guard.1 + len > cap {
            if let Some((_, evicted)) = guard.0.pop_lru() {
                guard.1 = guard.1.saturating_sub(evicted.bytes.len() as u64);
            } else {
                break;
            }
        }
        guard.0.put(cache_key, HotEntry { bytes, mime_type, codec });
        guard.1 += len;
    }

    pub fn get_disk_audio(&self, cache_key: &str) -> Option<(PathBuf, String, Option<String>)> {
        let hash = Self::key_hash(cache_key);
        let meta_path = self.audio_dir.join(format!("{hash}.meta.json"));
        let raw = fs::read_to_string(&meta_path).ok()?;
        let mut meta: AudioCacheMeta = serde_json::from_str(&raw).ok()?;
        let audio_path = self.audio_dir.join(format!("{hash}{}", meta.ext));
        if !audio_path.is_file() {
            return None;
        }
        let len = fs::metadata(&audio_path).ok()?.len();
        if len == 0 {
            let _ = fs::remove_file(&audio_path);
            let _ = fs::remove_file(&meta_path);
            return None;
        }
        meta.last_accessed_at_ms = Utc::now().timestamp_millis();
        if let Ok(updated) = serde_json::to_string(&meta) {
            let _ = fs::write(meta_path, updated);
        }
        Some((audio_path, meta.mime_type, meta.codec))
    }

    pub fn remove_disk_audio(&self, cache_key: &str) {
        let hash = Self::key_hash(cache_key);
        let meta_path = self.audio_dir.join(format!("{hash}.meta.json"));
        if let Ok(raw) = fs::read_to_string(&meta_path) {
            if let Ok(meta) = serde_json::from_str::<AudioCacheMeta>(&raw) {
                let _ = fs::remove_file(self.audio_dir.join(format!("{hash}{}", meta.ext)));
            }
        }
        for ext in [".webm", ".m4a", ".ogg", ".mp3", ".flac", ".wav", ".part"] {
            let _ = fs::remove_file(self.audio_dir.join(format!("{hash}{ext}")));
        }
        let _ = fs::remove_file(&meta_path);
        let mut g = self.hot.lock();
        if let Some(prev) = g.0.pop(cache_key) {
            g.1 = g.1.saturating_sub(prev.bytes.len() as u64);
        }
    }

    pub fn put_audio_buffer(
        &self,
        cache_key: &str,
        bytes: &[u8],
        ext: &str,
        mime_type: &str,
        codec: Option<&str>,
        track: Option<Track>,
    ) -> SourceResult<()> {
        if bytes.is_empty() || bytes.len() as u64 > MAX_CACHEABLE_BYTES {
            return Ok(());
        }
        let hash = Self::key_hash(cache_key);
        let norm_ext = if ext.starts_with('.') { ext.to_string() } else { format!(".{ext}") };
        let part_path = self.audio_dir.join(format!("{hash}.part"));
        let final_path = self.audio_dir.join(format!("{hash}{norm_ext}"));
        let meta_path = self.audio_dir.join(format!("{hash}.meta.json"));
        fs::write(&part_path, bytes)?;
        fs::rename(&part_path, &final_path)?;
        let now_iso = Utc::now().to_rfc3339();
        let meta = AudioCacheMeta {
            cache_key: cache_key.to_string(),
            ext: norm_ext,
            mime_type: mime_type.to_string(),
            codec: codec.map(str::to_string),
            size_bytes: bytes.len() as u64,
            cached_at: now_iso,
            last_accessed_at_ms: Utc::now().timestamp_millis(),
            track,
        };
        fs::write(meta_path, serde_json::to_string(&meta)?)?;
        let _ = self.evict_if_needed();
        Ok(())
    }

    /// Downloads remote audio in chunks **directly to a `.part` file** (zero full-track RAM buffering).
    pub fn cache_audio_in_background(
        &self,
        cache_key: String,
        stream: ResolvedAudioStream,
        track: Option<Track>,
    ) {
        if stream.is_hls || stream.capped_at_1mib || stream.is_direct_file {
            return;
        }
        if self.get_disk_audio(&cache_key).is_some() {
            return;
        }
        if !self.in_flight.lock().insert(cache_key.clone()) {
            return;
        }

        let handle = self
            .runtime_handle
            .lock()
            .clone()
            .or_else(|| tokio::runtime::Handle::try_current().ok());
        let Some(handle) = handle else {
            self.in_flight.lock().remove(&cache_key);
            return;
        };

        let this = self.clone();
        handle.spawn(async move {
            let _ = this.download_to_disk(&cache_key, &stream, track).await;
            this.in_flight.lock().remove(&cache_key);
        });
    }

    async fn download_to_disk(
        &self,
        cache_key: &str,
        stream: &ResolvedAudioStream,
        track: Option<Track>,
    ) -> SourceResult<()> {
        if let Some(len) = stream.content_length {
            if len > MAX_CACHEABLE_BYTES {
                return Ok(());
            }
        }
        let hash = Self::key_hash(cache_key);
        let ext = match stream.mime_type.as_str() {
            "audio/mp4" => ".m4a",
            "audio/ogg" => ".ogg",
            "audio/mpeg" => ".mp3",
            _ => ".webm",
        };
        let part_path = self.audio_dir.join(format!("{hash}.part"));
        let final_path = self.audio_dir.join(format!("{hash}{ext}"));
        let meta_path = self.audio_dir.join(format!("{hash}.meta.json"));
        let mut file = File::create(&part_path)?;
        let mut offset = 0u64;
        let total = stream.content_length;

        loop {
            if let Some(t) = total {
                if offset >= t { break; }
            }
            if offset > MAX_CACHEABLE_BYTES {
                drop(file);
                let _ = fs::remove_file(&part_path);
                return Ok(());
            }
            let bg = self.is_background_throttled();
            let chunk_size = if bg { CHUNK_BYTES_BG } else { CHUNK_BYTES_FG };
            let end = total
                .map(|t| (offset + chunk_size - 1).min(t - 1))
                .unwrap_or(offset + chunk_size - 1);

            let mut req = self
                .http
                .get(&stream.url)
                .header("Range", format!("bytes={offset}-{end}"));
            for (k, v) in &stream.headers {
                req = req.header(k, v);
            }
            let resp = match req.send().await {
                Ok(r) => r,
                Err(e) => {
                    drop(file);
                    let _ = fs::remove_file(&part_path);
                    return Err(e.into());
                }
            };
            let status = resp.status();
            if status.as_u16() == 416 {
                break;
            }
            if !status.is_success() {
                drop(file);
                let _ = fs::remove_file(&part_path);
                warn!("Background cache aborted HTTP {}", status.as_u16());
                return Ok(());
            }
            let bytes: Bytes = resp.bytes().await?;
            if bytes.is_empty() {
                break;
            }
            file.write_all(&bytes)?;
            offset += bytes.len() as u64;
            if status.as_u16() == 200 || (bytes.len() as u64) < chunk_size && total.is_none() {
                break;
            }
            if bg {
                tokio::time::sleep(Duration::from_millis(150)).await;
            }
        }

        file.flush()?;
        drop(file);
        if offset == 0 {
            let _ = fs::remove_file(&part_path);
            return Ok(());
        }
        fs::rename(&part_path, &final_path)?;
        let meta = AudioCacheMeta {
            cache_key: cache_key.to_string(),
            ext: ext.to_string(),
            mime_type: stream.mime_type.clone(),
            codec: Some(stream.codec.clone()),
            size_bytes: offset,
            cached_at: Utc::now().to_rfc3339(),
            last_accessed_at_ms: Utc::now().timestamp_millis(),
            track,
        };
        fs::write(meta_path, serde_json::to_string(&meta)?)?;
        let _ = self.evict_if_needed();
        Ok(())
    }

    pub fn evict_if_needed(&self) -> SourceResult<()> {
        let cap = self.max_cache_bytes.load(Ordering::Relaxed);
        if cap == 0 {
            return Ok(());
        }
        let target = (cap as f64 * 0.95) as u64;
        let mut total = dir_size(&self.audio_dir) + dir_size(&self.artwork_dir) + dir_size(&self.lyrics_dir);
        if total <= cap {
            return Ok(());
        }
        let mut entries: Vec<(u64, u64, PathBuf, Option<PathBuf>)> = Vec::new();
        for dir in [&self.audio_dir, &self.artwork_dir, &self.lyrics_dir] {
            let Ok(rd) = fs::read_dir(dir) else { continue };
            for item in rd.flatten() {
                let p = item.path();
                if !p.is_file() { continue; }
                let fname = p.file_name().and_then(|s| s.to_str()).unwrap_or("");
                if fname.ends_with(".meta.json") { continue; }
                let Ok(m) = fs::metadata(&p) else { continue };
                let atime = m
                    .modified()
                    .ok()
                    .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                    .map(|d| d.as_millis() as u64)
                    .unwrap_or(0);
                let sidecar = p.file_stem().map(|s| dir.join(format!("{}.meta.json", s.to_string_lossy())));
                entries.push((atime, m.len(), p, sidecar));
            }
        }
        entries.sort_by_key(|e| e.0);
        for (_, sz, path, sidecar) in entries {
            if total <= target {
                break;
            }
            if fs::remove_file(&path).is_ok() {
                total = total.saturating_sub(sz);
                if let Some(sc) = sidecar {
                    let _ = fs::remove_file(sc);
                }
            }
        }
        Ok(())
    }

    pub fn list_cached_tracks(&self) -> Vec<CachedTrackEntry> {
        let mut out = Vec::new();
        let Ok(rd) = fs::read_dir(&self.audio_dir) else { return out };
        for item in rd.flatten() {
            let p = item.path();
            if !p.to_string_lossy().ends_with(".meta.json") { continue; }
            let Ok(raw) = fs::read_to_string(&p) else { continue };
            let Ok(meta) = serde_json::from_str::<AudioCacheMeta>(&raw) else { continue };
            if let Some(track) = meta.track {
                let last_iso = chrono::DateTime::from_timestamp_millis(meta.last_accessed_at_ms)
                    .map(|d| d.to_rfc3339())
                    .unwrap_or_else(|| meta.cached_at.clone());
                out.push(CachedTrackEntry {
                    track,
                    cache_key: meta.cache_key,
                    size_bytes: meta.size_bytes,
                    cached_at: meta.cached_at,
                    last_accessed_at: last_iso,
                    codec: meta.codec,
                });
            }
        }
        out.sort_by(|a, b| b.last_accessed_at.cmp(&a.last_accessed_at));
        out
    }

    pub fn stats(&self, your_music_bytes: u64, local_track_count: u64, sqlite_cache_bytes: u64) -> MediaCacheStats {
        let audio_bytes = dir_size(&self.audio_dir);
        let artwork_bytes = dir_size(&self.artwork_dir);
        let lyrics_bytes = dir_size(&self.lyrics_dir) + sqlite_cache_bytes;
        let cache_bytes = audio_bytes + artwork_bytes + lyrics_bytes;
        let max_bytes_raw = self.max_cache_bytes.load(Ordering::Relaxed);
        let cached_track_count = self.list_cached_tracks().len() as u64;
        let (free_disk, total_disk) = disk_space(&self.cache_dir);
        MediaCacheStats {
            cache_dir: self.cache_dir.to_string_lossy().to_string(),
            total_used_bytes: your_music_bytes + cache_bytes,
            your_music_bytes,
            cache_bytes,
            audio_cache_bytes: audio_bytes,
            artwork_cache_bytes: artwork_bytes,
            lyrics_cache_bytes: lyrics_bytes,
            free_disk_bytes: free_disk,
            total_disk_bytes: total_disk,
            max_cache_size_gb: self.max_cache_gb(),
            max_cache_size_bytes: if max_bytes_raw == 0 { None } else { Some(max_bytes_raw) },
            cached_track_count,
            local_track_count,
        }
    }

    /// Evicts oldest disk-cached artwork files when `artwork_dir` exceeds `max_bytes`.
    pub fn prune_artwork_dir(&self, max_bytes: u64) {
        let Ok(rd) = fs::read_dir(&self.artwork_dir) else { return };
        let mut files: Vec<(PathBuf, u64, std::time::SystemTime)> = Vec::new();
        let mut total = 0u64;
        for entry in rd.flatten() {
            let p = entry.path();
            if !p.is_file() {
                continue;
            }
            if let Ok(meta) = entry.metadata() {
                let len = meta.len();
                let mtime = meta.modified().unwrap_or(UNIX_EPOCH);
                total += len;
                files.push((p, len, mtime));
            }
        }
        if total <= max_bytes {
            return;
        }
        files.sort_by_key(|f| f.2);
        for (p, len, _) in files {
            if total <= max_bytes {
                break;
            }
            if fs::remove_file(&p).is_ok() {
                total = total.saturating_sub(len);
            }
        }
    }

    pub fn clear_all(&self) {
        {
            let mut g = self.hot.lock();
            g.0.clear();
            g.1 = 0;
        }
        for dir in [&self.audio_dir, &self.artwork_dir, &self.lyrics_dir] {
            if let Ok(rd) = fs::read_dir(dir) {
                for item in rd.flatten() {
                    let p = item.path();
                    if p.is_file() {
                        let _ = fs::remove_file(p);
                    }
                }
            }
        }
    }
}

fn dir_size(dir: &Path) -> u64 {
    let Ok(rd) = fs::read_dir(dir) else { return 0 };
    rd.flatten()
        .filter_map(|e| e.metadata().ok().filter(|m| m.is_file()).map(|m| m.len()))
        .sum()
}

#[cfg(windows)]
fn disk_space(path: &Path) -> (u64, u64) {
    use std::os::windows::ffi::OsStrExt;
    use windows::core::PCWSTR;
    use windows::Win32::Storage::FileSystem::GetDiskFreeSpaceExW;
    let wide: Vec<u16> = path.as_os_str().encode_wide().chain(Some(0)).collect();
    let mut free = 0u64;
    let mut total = 0u64;
    let mut avail = 0u64;
    unsafe {
        if GetDiskFreeSpaceExW(PCWSTR(wide.as_ptr()), Some(&mut avail), Some(&mut total), Some(&mut free)).is_ok() {
            (avail, total)
        } else {
            (0, 0)
        }
    }
}

#[cfg(not(windows))]
fn disk_space(_path: &Path) -> (u64, u64) { (0, 0) }
