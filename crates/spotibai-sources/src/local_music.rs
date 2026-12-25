use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use base64::Engine;
use lofty::file::{AudioFile, TaggedFileExt};
use lofty::picture::PictureType;
use lofty::probe::Probe;
use lofty::tag::Accessor;
use parking_lot::RwLock;
use sha1::{Digest, Sha1};
use tracing::info;
use spotibai_core::{LocalAudioFile, LocalAudioFormat, SearchSource, Track};
use crate::error::SourceResult;

#[derive(Debug, Clone)]
struct ScanCacheEntry {
    size_bytes: u64,
    mtime_secs: u64,
    file: LocalAudioFile,
    abs_path: PathBuf,
    artwork_disk_path: Option<PathBuf>,
    artwork_mime: Option<String>,
}

/// Native Rust local music scanner (`lofty`) with:
/// - incremental mtime+size skip cache on rescans
/// - **zero cover art buffers pinned in RAM** (persisted content-addressed in `media-cache/artwork/local-<sha1>.<ext>`)
#[derive(Clone)]
pub struct LocalMusicService {
    music_dir: Arc<RwLock<PathBuf>>,
    artwork_dir: PathBuf,
    entries: Arc<RwLock<HashMap<String, ScanCacheEntry>>>,
}

impl LocalMusicService {
    pub fn new(music_dir: PathBuf, media_cache_dir: PathBuf) -> Self {
        let artwork_dir = media_cache_dir.join("artwork");
        let _ = fs::create_dir_all(&artwork_dir);
        Self {
            music_dir: Arc::new(RwLock::new(music_dir)),
            artwork_dir,
            entries: Arc::new(RwLock::new(HashMap::new())),
        }
    }

    pub fn set_music_dir(&self, dir: PathBuf) {
        *self.music_dir.write() = dir;
    }

    pub fn music_dir(&self) -> PathBuf {
        self.music_dir.read().clone()
    }

    pub fn rescan(&self) -> SourceResult<Vec<LocalAudioFile>> {
        let root = self.music_dir();
        if !root.exists() {
            let _ = fs::create_dir_all(&root);
        }
        let prev = self.entries.read().clone();
        let mut next: HashMap<String, ScanCacheEntry> = HashMap::new();
        let mut stack = vec![root.clone()];

        while let Some(dir) = stack.pop() {
            let Ok(rd) = fs::read_dir(&dir) else { continue };
            for item in rd.flatten() {
                let path = item.path();
                let name = item.file_name().to_string_lossy().to_string();
                if name.starts_with('.') {
                    continue;
                }
                if path.is_dir() {
                    stack.push(path);
                    continue;
                }
                let ext = path
                    .extension()
                    .and_then(|e| e.to_str())
                    .unwrap_or_default()
                    .to_ascii_lowercase();
                let Some(format) = LocalAudioFormat::from_extension(&ext) else {
                    continue;
                };
                let Ok(meta) = fs::metadata(&path) else { continue };
                let size_bytes = meta.len();
                let mtime_secs = meta
                    .modified()
                    .ok()
                    .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                    .map(|d| d.as_secs())
                    .unwrap_or(0);

                let rel_path = path
                    .strip_prefix(&root)
                    .unwrap_or(&path)
                    .to_string_lossy()
                    .replace('\\', "/");
                let digest = Sha1::digest(rel_path.to_lowercase().as_bytes());
                let file_id = base64::engine::general_purpose::URL_SAFE_NO_PAD
                    .encode(digest)
                    .chars()
                    .take(16)
                    .collect::<String>();

                if let Some(cached) = prev.get(&file_id) {
                    if cached.size_bytes == size_bytes && cached.mtime_secs == mtime_secs {
                        next.insert(file_id, cached.clone());
                        continue;
                    }
                }

                let entry = self.parse_local_file(&path, &root, &file_id, &rel_path, format, size_bytes, mtime_secs);
                next.insert(file_id, entry);
            }
        }

        let mut files: Vec<LocalAudioFile> = next.values().map(|e| e.file.clone()).collect();
        files.sort_by(|a, b| a.title.to_lowercase().cmp(&b.title.to_lowercase()));
        *self.entries.write() = next;
        info!("Local music scan complete: {} files in {}", files.len(), root.display());
        Ok(files)
    }

    #[allow(clippy::too_many_arguments)]
    fn parse_local_file(
        &self,
        abs_path: &Path,
        _root: &Path,
        file_id: &str,
        rel_path: &str,
        format: LocalAudioFormat,
        size_bytes: u64,
        mtime_secs: u64,
    ) -> ScanCacheEntry {
        let filename = abs_path
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("unknown")
            .to_string();
        let stem = abs_path
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or(&filename);
        let (fallback_artist, fallback_title) = match stem.split_once(" - ") {
            Some((a, t)) => (a.trim().to_string(), t.trim().to_string()),
            None => ("Unknown Artist".to_string(), stem.trim().to_string()),
        };

        let mut title = fallback_title;
        let mut artist = fallback_artist;
        let mut album: Option<String> = None;
        let mut duration_ms = 0.0f64;
        let mut replay_gain_db: Option<f64> = None;
        let mut loudness_db: Option<f64> = None;
        let mut artwork_disk_path: Option<PathBuf> = None;
        let mut artwork_mime: Option<String> = None;
        let mut artwork_url: Option<String> = None;

        if let Ok(tagged) = Probe::open(abs_path).and_then(|p| p.read()) {
            duration_ms = tagged.properties().duration().as_millis() as f64;
            if let Some(tag) = tagged.primary_tag().or_else(|| tagged.first_tag()) {
                if let Some(t) = tag.title() {
                    if !t.trim().is_empty() { title = t.trim().to_string(); }
                }
                if let Some(a) = tag.artist() {
                    if !a.trim().is_empty() { artist = a.trim().to_string(); }
                }
                album = tag.album().map(|s| s.trim().to_string()).filter(|s| !s.is_empty());

                // ReplayGain tag extraction
                for key in [
                    lofty::tag::ItemKey::ReplayGainTrackGain,
                    lofty::tag::ItemKey::ReplayGainAlbumGain,
                ] {
                    if let Some(raw) = tag.get_string(key) {
                        if let Some(db) = parse_rg_db(raw) {
                            replay_gain_db = Some(db);
                            loudness_db = Some(-(db + 4.0));
                            break;
                        }
                    }
                }

                // Persist embedded cover art content-addressed on disk (zero RAM pin!)
                let pics = tag.pictures();
                let chosen = pics
                    .iter()
                    .find(|p| p.pic_type() == PictureType::CoverFront)
                    .or_else(|| pics.first());
                if let Some(pic) = chosen {
                    let mime = pic.mime_type().map(|m| m.as_str()).unwrap_or("image/jpeg");
                    let ext = match mime {
                        "image/png" => "png",
                        "image/webp" => "webp",
                        "image/gif" => "gif",
                        _ => "jpg",
                    };
                    let art_hash = hex::encode(Sha1::digest(pic.data()));
                    let dest = self.artwork_dir.join(format!("local-{}.{}", &art_hash[..20], ext));
                    if !dest.exists() {
                        let _ = fs::write(&dest, pic.data());
                    }
                    artwork_disk_path = Some(dest);
                    artwork_mime = Some(mime.to_string());
                    artwork_url = Some(format!("/api/local/artwork/{file_id}"));
                }
            }
        }

        ScanCacheEntry {
            size_bytes,
            mtime_secs,
            file: LocalAudioFile {
                id: file_id.to_string(),
                filename,
                relative_path: rel_path.to_string(),
                title,
                artist,
                album,
                duration_ms,
                format,
                size_bytes,
                artwork_url,
                loudness_db,
                replay_gain_db,
            },
            abs_path: abs_path.to_path_buf(),
            artwork_disk_path,
            artwork_mime,
        }
    }

    pub fn list_files(&self, query: Option<&str>) -> Vec<LocalAudioFile> {
        let q = query.unwrap_or("").trim().to_ascii_lowercase();
        let mut out: Vec<LocalAudioFile> = self
            .entries
            .read()
            .values()
            .filter(|e| {
                if q.is_empty() {
                    return true;
                }
                e.file.title.to_ascii_lowercase().contains(&q)
                    || e.file.artist.to_ascii_lowercase().contains(&q)
                    || e.file.album.as_deref().unwrap_or("").to_ascii_lowercase().contains(&q)
                    || e.file.filename.to_ascii_lowercase().contains(&q)
            })
            .map(|e| e.file.clone())
            .collect();
        out.sort_by(|a, b| a.title.to_lowercase().cmp(&b.title.to_lowercase()));
        out
    }

    pub fn total_bytes(&self) -> u64 {
        self.entries.read().values().map(|e| e.size_bytes).sum()
    }

    pub fn count(&self) -> u64 {
        self.entries.read().len() as u64
    }

    pub fn find_audio_path(&self, file_id_or_rel: &str) -> Option<PathBuf> {
        let clean = file_id_or_rel.strip_prefix("local:").unwrap_or(file_id_or_rel);
        let guard = self.entries.read();
        if let Some(e) = guard.get(clean) {
            return Some(e.abs_path.clone());
        }
        let lower = clean.to_lowercase();
        guard
            .values()
            .find(|e| e.file.relative_path.to_lowercase() == lower || e.abs_path.to_string_lossy().to_lowercase() == lower)
            .map(|e| e.abs_path.clone())
    }

    /// Reads cover art lazily from content-addressed disk file (never pinned in RAM).
    pub fn get_artwork(&self, file_id: &str) -> Option<(Vec<u8>, String)> {
        let (path, mime) = {
            let guard = self.entries.read();
            let entry = guard.get(file_id)?;
            (entry.artwork_disk_path.clone()?, entry.artwork_mime.clone().unwrap_or_else(|| "image/jpeg".into()))
        };
        let bytes = fs::read(path).ok()?;
        Some((bytes, mime))
    }

    pub fn to_track(&self, f: &LocalAudioFile) -> Track {
        Track {
            queue_item_id: None,
            encoded: format!("local:{}", f.id),
            identifier: format!("local:{}", f.id),
            title: f.title.clone(),
            author: f.artist.clone(),
            duration_ms: f.duration_ms,
            is_stream: false,
            is_seekable: true,
            uri: None,
            artwork_url: f.artwork_url.clone(),
            source: SearchSource::Local,
            isrc: None,
            album: f.album.clone(),
            artist_browse_id: None,
            local_path: Some(f.relative_path.clone()),
            requester: None,
            loudness_db: f.loudness_db,
            replay_gain_db: f.replay_gain_db,
        }
    }

    pub fn search_as_tracks(&self, query: &str, limit: usize) -> Vec<Track> {
        self.list_files(Some(query))
            .into_iter()
            .take(limit)
            .map(|f| self.to_track(&f))
            .collect()
    }
}

fn parse_rg_db(raw: &str) -> Option<f64> {
    let token = raw.trim().split_whitespace().next()?;
    token.parse::<f64>().ok().filter(|v| v.is_finite())
}
