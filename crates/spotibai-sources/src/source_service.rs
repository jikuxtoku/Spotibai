use std::collections::HashMap;
use std::num::NonZeroUsize;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;
use lru::LruCache;
use parking_lot::Mutex;
use reqwest::Client;
use tokio::time::timeout;
use spotibai_core::{
    AudioEngineState, AudioEngineStatus, SearchFilterSource, SearchLoadType, SearchResult,
    SearchSource, SpotifyMode, Track, YtDlpSource,
};
use spotibai_db::{CacheRepo, Database, HistoryRepo, FavoritesRepo, SettingsRepo, SpotifyMirrorRepo};
use crate::artist_profile::ArtistProfileService;
use crate::diagnostics::DiagnosticsService;
use crate::discovery::DiscoveryService;
use crate::error::{SourceError, SourceResult};
use crate::hls_assembler::HlsAssembler;
use crate::http::build_ipv4_http_client;
use crate::lan_remote::LanRemoteService;
use crate::local_music::LocalMusicService;
use crate::lyrics::LyricsService;
use crate::media_cache::MediaCacheService;
use crate::soundcloud::SoundCloudProvider;
use crate::spotify::SpotifyProvider;
use crate::types::{now_ms, AudioPrefer, ResolvedAudioStream, MAX_MEM_STREAM_CACHE};
use crate::youtube::YoutubeProvider;
use crate::yt_dlp::YtDlpManager;

const SEARCH_CACHE_TTL_MS: i64 = 20 * 60 * 1000;
const ALL_PROVIDER_TIMEOUT: Duration = Duration::from_millis(2500);

#[derive(Clone)]
pub struct SourceService {
    pub http: Client,
    pub youtube: YoutubeProvider,
    pub soundcloud: SoundCloudProvider,
    pub spotify: SpotifyProvider,
    pub yt_dlp: YtDlpManager,
    pub hls: HlsAssembler,
    pub local_music: LocalMusicService,
    pub media_cache: MediaCacheService,
    pub lyrics: LyricsService,
    pub discovery: DiscoveryService,
    pub artist_profile: ArtistProfileService,
    pub diagnostics: DiagnosticsService,
    pub lan_remote: LanRemoteService,
    cache_repo: CacheRepo,
    history_repo: HistoryRepo,
    favorites_repo: FavoritesRepo,
    stream_cache: Arc<Mutex<LruCache<String, ResolvedAudioStream>>>,
    search_mem_cache: Arc<Mutex<LruCache<String, (SearchResult, i64)>>>,
    runtime_handle: Arc<Mutex<Option<tokio::runtime::Handle>>>,
}

impl SourceService {
    pub fn new(
        db: Database,
        user_data_dir: PathBuf,
        music_dir: PathBuf,
        resources_dir: Option<PathBuf>,
        max_cache_gb: Option<u32>,
    ) -> Self {
        let http = build_ipv4_http_client(Duration::from_secs(15));
        let media_cache_dir = user_data_dir.join("media-cache");
        let hls_dir = user_data_dir.join("cache").join("hls");
        let cache_repo = CacheRepo::new(db.clone());
        let history_repo = HistoryRepo::new(db.clone());
        let favorites_repo = FavoritesRepo::new(db.clone());
        let settings_repo = SettingsRepo::new(db.clone());
        let mirror_repo = SpotifyMirrorRepo::new(db.clone());
        let dismissed_repo = spotibai_db::DismissedRepo::new(db.clone());
        let daily_mix_repo = spotibai_db::DailyMixRepo::new(db.clone());
        let artist_cache_repo = spotibai_db::ArtistCacheRepo::new(db.clone());

        let youtube = YoutubeProvider::new(http.clone(), user_data_dir.clone());
        let soundcloud = SoundCloudProvider::new(http.clone(), user_data_dir.clone());
        let spotify = SpotifyProvider::new(http.clone(), settings_repo, mirror_repo);
        let yt_dlp = YtDlpManager::new(http.clone(), user_data_dir, resources_dir);
        let hls = HlsAssembler::new(http.clone(), hls_dir);
        let local_music = LocalMusicService::new(music_dir, media_cache_dir.clone());
        let media_cache = MediaCacheService::new(http.clone(), media_cache_dir, max_cache_gb);
        let lyrics = LyricsService::new(http.clone(), cache_repo.clone());
        let discovery = DiscoveryService::new(
            history_repo.clone(),
            favorites_repo.clone(),
            dismissed_repo,
            daily_mix_repo,
            youtube.clone(),
        );
        let artist_profile = ArtistProfileService::new(
            artist_cache_repo,
            history_repo.clone(),
            local_music.clone(),
            youtube.clone(),
        );
        let diagnostics = DiagnosticsService::new();
        let lan_remote = LanRemoteService::new(local_music.clone());

        Self {
            http,
            youtube,
            soundcloud,
            spotify,
            yt_dlp,
            hls,
            local_music,
            media_cache,
            lyrics,
            discovery,
            artist_profile,
            diagnostics,
            lan_remote,
            cache_repo,
            history_repo,
            favorites_repo,
            stream_cache: Arc::new(Mutex::new(LruCache::new(NonZeroUsize::new(MAX_MEM_STREAM_CACHE).unwrap()))),
            search_mem_cache: Arc::new(Mutex::new(LruCache::new(NonZeroUsize::new(40).unwrap()))),
            runtime_handle: Arc::new(Mutex::new(None)),
        }
    }

    pub fn set_runtime_handle(&self, handle: tokio::runtime::Handle) {
        self.media_cache.set_runtime_handle(handle.clone());
        *self.runtime_handle.lock() = Some(handle);
    }

    pub fn engine_status(&self) -> AudioEngineStatus {
        let bin = self.yt_dlp.resolve_binary(false);
        let yt_dlp_ready = bin.is_some();
        let yt_dlp_version = bin.as_ref().and_then(|b| b.version.clone());
        let yt_dlp_source = bin.as_ref().map(|b| b.source).unwrap_or(YtDlpSource::Missing);
        let yt_dlp_path = bin.as_ref().map(|b| b.path.to_string_lossy().to_string());
        AudioEngineStatus {
            state: AudioEngineState::Ready,
            primary_engine: "youtubei".to_string(),
            innertube_ready: true,
            yt_dlp_ready,
            yt_dlp_version,
            yt_dlp_source,
            yt_dlp_path,
            soundcloud_ready: self.soundcloud.is_ready(),
            spotify_mode: if self.spotify.is_oauth_configured() {
                SpotifyMode::Oauth
            } else {
                SpotifyMode::Public
            },
            proxy_port: None, // Zero loopback HTTP proxy in Rust+Tauri v2!
            active_yt_dlp_processes: self.yt_dlp.active_processes(),
        }
    }

    pub fn clear_search_cache(&self) {
        self.search_mem_cache.lock().clear();
    }

    /// Drops expired search & stream cache entries and optionally clears hot RAM audio buffers.
    pub fn prune_idle_caches(&self, clear_hot: bool) {
        let now = now_ms();
        {
            let mut sc = self.search_mem_cache.lock();
            let expired: Vec<String> = sc
                .iter()
                .filter(|(_, (_, exp))| *exp <= now)
                .map(|(k, _)| k.clone())
                .collect();
            for k in expired {
                sc.pop(&k);
            }
        }
        {
            let mut st = self.stream_cache.lock();
            let expired: Vec<String> = st
                .iter()
                .filter(|(_, v)| v.expires_at_ms <= now)
                .map(|(k, _)| k.clone())
                .collect();
            for k in expired {
                st.pop(&k);
            }
        }
        if clear_hot {
            self.media_cache.clear_hot();
        }
    }

    pub fn search_instant_local(&self, query: &str, limit: usize) -> Vec<Track> {
        let q = query.trim().to_ascii_lowercase();
        let capped = limit.clamp(1, 30);
        let mut out = Vec::with_capacity(capped);
        let mut seen = std::collections::HashSet::new();
        let matches = |t: &Track| {
            q.is_empty()
                || t.title.to_ascii_lowercase().contains(&q)
                || t.author.to_ascii_lowercase().contains(&q)
        };
        if let Ok(favs) = self.favorites_repo.list() {
            for f in favs {
                if matches(&f.track) && seen.insert(f.track.identifier.clone()) {
                    out.push(f.track);
                    if out.len() >= capped { return out; }
                }
            }
        }
        for lf in self.local_music.list_files(Some(&q)) {
            let t = self.local_music.to_track(&lf);
            if seen.insert(t.identifier.clone()) {
                out.push(t);
                if out.len() >= capped { return out; }
            }
        }
        if let Ok(hist) = self.history_repo.list_recent(80, true) {
            for h in hist {
                if matches(&h.track) && seen.insert(h.track.identifier.clone()) {
                    out.push(h.track);
                    if out.len() >= capped { return out; }
                }
            }
        }
        out
    }

    pub async fn search(
        &self,
        query: &str,
        source: SearchFilterSource,
        limit: usize,
    ) -> SearchResult {
        let trimmed = query.trim();
        if trimmed.is_empty() {
            return SearchResult {
                source,
                load_type: SearchLoadType::Empty,
                playlist_name: None,
                tracks: Vec::new(),
                provider_errors: None,
                needs_spotify_auth: None,
            };
        }

        // URL detection bypasses search cache
        if trimmed.starts_with("http://") || trimmed.starts_with("https://") || trimmed.starts_with("spotify:") {
            return match self.resolve_url(trimmed).await {
                Ok((lt, name, tracks)) => SearchResult {
                    source: SearchFilterSource::Url,
                    load_type: match lt.as_str() {
                        "playlist" => SearchLoadType::Playlist,
                        "track" => SearchLoadType::Track,
                        _ => SearchLoadType::Empty,
                    },
                    playlist_name: name,
                    tracks,
                    provider_errors: None,
                    needs_spotify_auth: None,
                },
                Err(e) => {
                    let mut errs = HashMap::new();
                    errs.insert("url".into(), e.to_string());
                    SearchResult {
                        source: SearchFilterSource::Url,
                        load_type: SearchLoadType::Error,
                        playlist_name: None,
                        tracks: Vec::new(),
                        provider_errors: Some(errs),
                        needs_spotify_auth: None,
                    }
                }
            };
        }

        let cache_key = format!("v2::{}::{}", source.as_str(), trimmed.to_lowercase());
        if let Some((hit, exp)) = self.search_mem_cache.lock().get(&cache_key) {
            if *exp > now_ms() {
                return hit.clone();
            }
        }
        if let Ok(Some(cached)) = self.cache_repo.get::<SearchResult>("search", &cache_key) {
            self.search_mem_cache.lock().put(cache_key.clone(), (cached.clone(), now_ms() + SEARCH_CACHE_TTL_MS));
            return cached;
        }

        let capped = limit.clamp(1, 50);
        let mut errors: HashMap<String, String> = HashMap::new();
        let mut needs_spotify_auth = None;

        let tracks = match source {
            SearchFilterSource::Local => self.local_music.search_as_tracks(trimmed, capped),
            SearchFilterSource::Youtube => self.youtube.search(trimmed, SearchSource::Youtube, capped).await.unwrap_or_else(|e| {
                errors.insert("youtube".into(), e.to_string());
                Vec::new()
            }),
            SearchFilterSource::Ytmusic => self.youtube.search(trimmed, SearchSource::Ytmusic, capped).await.unwrap_or_else(|e| {
                errors.insert("ytmusic".into(), e.to_string());
                Vec::new()
            }),
            SearchFilterSource::Soundcloud => match self.soundcloud.search(trimmed, capped).await {
                Ok(t) => t,
                Err(e) => {
                    errors.insert("soundcloud".into(), e.to_string());
                    self.yt_dlp.search_tracks(trimmed, SearchSource::Soundcloud, capped).await.unwrap_or_default()
                }
            },
            SearchFilterSource::Spotify => match self.spotify.search(trimmed, capped).await {
                Ok((t, needs_auth)) => {
                    if needs_auth { needs_spotify_auth = Some(true); }
                    t
                }
                Err(e) => {
                    errors.insert("spotify".into(), e.to_string());
                    Vec::new()
                }
            },
            SearchFilterSource::All | SearchFilterSource::Bandcamp | SearchFilterSource::Url => {
                // Parallel 2.5 s per-provider fan-out interleaved [2, 1, 1]
                let yt = self.youtube.clone();
                let sc = self.soundcloud.clone();
                let sp = self.spotify.clone();
                let q1 = trimmed.to_string();
                let q2 = trimmed.to_string();
                let q3 = trimmed.to_string();
                let sp_enabled = sp.is_oauth_configured();

                let (yt_res, sc_res, sp_res) = tokio::join!(
                    timeout(ALL_PROVIDER_TIMEOUT, yt.search(&q1, SearchSource::Ytmusic, capped)),
                    timeout(ALL_PROVIDER_TIMEOUT, sc.search(&q2, capped.min(10))),
                    async move {
                        if sp_enabled {
                            timeout(ALL_PROVIDER_TIMEOUT, sp.search(&q3, capped.min(8))).await.ok().and_then(|r| r.ok()).map(|x| x.0)
                        } else {
                            None
                        }
                    }
                );
                let yt_tracks = yt_res.ok().and_then(|r| r.ok()).unwrap_or_default();
                let sc_tracks = sc_res.ok().and_then(|r| r.ok()).unwrap_or_default();
                let sp_tracks = sp_res.unwrap_or_default();

                let mut merged = Vec::with_capacity(capped);
                let (mut yi, mut si, mut pi) = (0, 0, 0);
                while merged.len() < capped && (yi < yt_tracks.len() || si < sc_tracks.len() || pi < sp_tracks.len()) {
                    for _ in 0..2 {
                        if yi < yt_tracks.len() && merged.len() < capped {
                            merged.push(yt_tracks[yi].clone());
                            yi += 1;
                        }
                    }
                    if si < sc_tracks.len() && merged.len() < capped {
                        merged.push(sc_tracks[si].clone());
                        si += 1;
                    }
                    if pi < sp_tracks.len() && merged.len() < capped {
                        merged.push(sp_tracks[pi].clone());
                        pi += 1;
                    }
                }
                merged
            }
        };

        let result = SearchResult {
            source,
            load_type: if tracks.is_empty() { SearchLoadType::Empty } else { SearchLoadType::Search },
            playlist_name: None,
            tracks,
            provider_errors: if errors.is_empty() { None } else { Some(errors.clone()) },
            needs_spotify_auth,
        };

        if !result.tracks.is_empty() && errors.is_empty() && needs_spotify_auth.is_none() {
            self.search_mem_cache.lock().put(cache_key.clone(), (result.clone(), now_ms() + SEARCH_CACHE_TTL_MS));
            let _ = self.cache_repo.set("search", &cache_key, &result, SEARCH_CACHE_TTL_MS);
        }
        result
    }

    pub async fn resolve_url(&self, raw_url: &str) -> SourceResult<(String, Option<String>, Vec<Track>)> {
        if SpotifyProvider::is_spotify_url(raw_url) {
            return self.spotify.resolve_url(raw_url).await;
        }
        if SoundCloudProvider::is_soundcloud_url(raw_url) {
            return self.soundcloud.resolve_url(raw_url).await;
        }
        if YoutubeProvider::is_youtube_url(raw_url) {
            return self.youtube.resolve_url(raw_url).await;
        }
        Ok(("empty".into(), None, Vec::new()))
    }

    pub async fn resolve_stream(
        &self,
        track: &Track,
        prefer: AudioPrefer,
        bypass_cache: bool,
        force_yt_dlp: bool,
    ) -> SourceResult<ResolvedAudioStream> {
        // Local file short-circuit
        if track.source == SearchSource::Local || track.identifier.starts_with("local:") {
            let path = track
                .local_path
                .as_deref()
                .and_then(|lp| self.local_music.find_audio_path(lp))
                .or_else(|| self.local_music.find_audio_path(&track.identifier))
                .ok_or_else(|| SourceError::NoStream(format!("Local file not found: {}", track.identifier)))?;
            let ext = path.extension().and_then(|e| e.to_str()).unwrap_or("flac").to_ascii_lowercase();
            let mime = match ext.as_str() {
                "mp3" => "audio/mpeg",
                "wav" => "audio/wav",
                "ogg" => "audio/ogg",
                _ => "audio/flac",
            };
            return Ok(ResolvedAudioStream {
                url: path.to_string_lossy().to_string(),
                mime_type: mime.to_string(),
                codec: ext,
                bitrate_kbps: None,
                sample_rate: None,
                itag: None,
                content_length: std::fs::metadata(&path).ok().map(|m| m.len()),
                loudness_db: track.loudness_db,
                is_hls: false,
                is_direct_file: true,
                capped_at_1mib: false,
                provider: "local".to_string(),
                headers: HashMap::new(),
                expires_at_ms: i64::MAX,
            });
        }

        let cache_key = format!("{}::{}", track.identifier, prefer.as_str());
        if !bypass_cache && !force_yt_dlp {
            if let Some(cached) = self.stream_cache.lock().get(&cache_key) {
                if cached.expires_at_ms > now_ms() {
                    return Ok(cached.clone());
                }
            }
        }

        let resolved = match track.source {
            SearchSource::Soundcloud => {
                let target = track
                    .uri
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or(&track.identifier);
                if force_yt_dlp {
                    self.yt_dlp.extract_audio_stream(target, prefer).await?
                } else {
                    match self.soundcloud.resolve_audio_stream(target).await {
                        Ok(s) => s,
                        Err(_) => self.yt_dlp.extract_audio_stream(target, prefer).await?,
                    }
                }
            }
            SearchSource::Spotify => {
                let vid = self
                    .spotify
                    .resolve_mirror_video_id(&track.identifier, track, &self.youtube, bypass_cache)
                    .await?;
                if force_yt_dlp {
                    self.yt_dlp
                        .extract_audio_stream(&format!("https://www.youtube.com/watch?v={vid}"), prefer)
                        .await?
                } else {
                    match self.youtube.resolve_audio_stream(&vid, prefer, bypass_cache).await {
                        Ok(s) => s,
                        Err(_) => {
                            self.yt_dlp
                                .extract_audio_stream(&format!("https://www.youtube.com/watch?v={vid}"), prefer)
                                .await?
                        }
                    }
                }
            }
            _ => {
                let vid = YoutubeProvider::extract_video_id(&track.identifier)
                    .or_else(|| {
                        track
                            .uri
                            .as_deref()
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .and_then(YoutubeProvider::extract_video_id)
                    })
                    .ok_or_else(|| SourceError::NoStream(format!("Cannot parse video ID from {}", track.identifier)))?;
                let watch_url = format!("https://www.youtube.com/watch?v={vid}");
                if force_yt_dlp {
                    self.yt_dlp.extract_audio_stream(&watch_url, prefer).await?
                } else {
                    match self.youtube.resolve_audio_stream(&vid, prefer, bypass_cache).await {
                        Ok(s) => s,
                        Err(_) => self.yt_dlp.extract_audio_stream(&watch_url, prefer).await?,
                    }
                }
            }
        };

        self.stream_cache.lock().put(cache_key, resolved.clone());
        Ok(resolved)
    }

    pub fn invalidate_stream(&self, track_identifier: &str) {
        let mut g = self.stream_cache.lock();
        g.pop(&format!("{track_identifier}::opus"));
        g.pop(&format!("{track_identifier}::aac"));
    }

    /// Batch prefetch without cancelling sibling tracks (fixes v2.1.0 `preResolveAbort` bug!).
    pub fn prefetch_tracks(&self, tracks: Vec<Track>) -> usize {
        let filtered: Vec<Track> = tracks
            .into_iter()
            .filter(|t| t.source != SearchSource::Local && !t.identifier.starts_with("local:"))
            .take(4)
            .collect();
        let handle = self
            .runtime_handle
            .lock()
            .clone()
            .or_else(|| tokio::runtime::Handle::try_current().ok());
        let Some(handle) = handle else {
            return 0;
        };
        let count = filtered.len();
        for (idx, track) in filtered.into_iter().enumerate() {
            let this = self.clone();
            handle.spawn(async move {
                let cache_key = format!("{}::opus", track.identifier);
                if let Ok(stream) = this.resolve_stream(&track, AudioPrefer::Opus, false, false).await {
                    if idx == 0 && !this.media_cache.is_background_throttled() {
                        this.media_cache.cache_audio_in_background(cache_key, stream, Some(track));
                    }
                }
            });
        }
        count
    }
}
