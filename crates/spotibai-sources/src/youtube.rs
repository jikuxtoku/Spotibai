use std::collections::HashMap;
use std::fs;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;
use parking_lot::Mutex;
use regex::Regex;
use reqwest::Client;
use serde::{Deserialize, Serialize};
use tokio::sync::Mutex as AsyncMutex;
use tracing::{debug, warn};
use url::Url;
use spotibai_core::{to_canonical_track_id, ArtistRelease, ArtistTrackItem, SearchSource, Track};
use crate::error::{SourceError, SourceResult};
use crate::http::{CHROME_UA, VISIONOS_UA};
use crate::types::{compute_safe_stream_expiry, now_ms, AudioPrefer, ResolvedAudioStream};

const VISITOR_DATA_TTL_MS: i64 = 20 * 60 * 1000;

#[derive(Debug, Clone, Serialize, Deserialize)]
struct VisitorCacheFile {
    visitor_data: String,
    expires_at_ms: i64,
}

#[derive(Clone, Copy)]
struct InnerTubeClientSpec {
    name: &'static str,
    version: &'static str,
    client_name_hdr: Option<&'static str>,
    user_agent: &'static str,
    needs_visitor_data: bool,
    capped_at_1mib: bool,
    os_name: Option<&'static str>,
    os_version: Option<&'static str>,
    device_make: Option<&'static str>,
    device_model: Option<&'static str>,
    android_sdk: Option<u32>,
}

/// Exact fallback order matching Spotibai v2.1.0:
/// VISIONOS (full-file HTTP 206) -> ANDROID_VR -> IOS -> ANDROID -> TV_EMBEDDED -> WEB.
const STREAM_CLIENTS: &[InnerTubeClientSpec] = &[
    InnerTubeClientSpec {
        name: "VISIONOS",
        version: "1.02",
        client_name_hdr: Some("101"),
        user_agent: VISIONOS_UA,
        needs_visitor_data: true,
        capped_at_1mib: false,
        os_name: Some("visionOS"),
        os_version: Some("26.5.23O471"),
        device_make: Some("Apple"),
        device_model: Some("RealityDevice17,1"),
        android_sdk: None,
    },
    InnerTubeClientSpec {
        name: "ANDROID_VR",
        version: "1.60.19",
        client_name_hdr: Some("28"),
        user_agent: "com.google.android.apps.youtube.vr.oculus/1.60.19 (Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip",
        needs_visitor_data: false,
        capped_at_1mib: true,
        os_name: Some("Android"),
        os_version: Some("12L"),
        device_make: Some("Oculus"),
        device_model: Some("Quest 3"),
        android_sdk: Some(32),
    },
    InnerTubeClientSpec {
        name: "IOS",
        version: "19.45.4",
        client_name_hdr: Some("5"),
        user_agent: "com.google.ios.youtube/19.45.4 (iPhone16,2; U; CPU iOS 18_1_0 like Mac OS X;)",
        needs_visitor_data: false,
        capped_at_1mib: true,
        os_name: Some("iPhone"),
        os_version: Some("18.1.0.22B83"),
        device_make: Some("Apple"),
        device_model: Some("iPhone16,2"),
        android_sdk: None,
    },
    InnerTubeClientSpec {
        name: "ANDROID",
        version: "20.10.38",
        client_name_hdr: Some("3"),
        user_agent: "com.google.android.youtube/20.10.38 (Linux; U; Android 11) gzip",
        needs_visitor_data: false,
        capped_at_1mib: true,
        os_name: Some("Android"),
        os_version: Some("11"),
        device_make: None,
        device_model: None,
        android_sdk: None,
    },
    InnerTubeClientSpec {
        name: "TV_EMBEDDED",
        version: "2.0",
        client_name_hdr: Some("85"),
        user_agent: "Mozilla/5.0 (ChromiumStylePlatform) Cobalt/Version",
        needs_visitor_data: false,
        capped_at_1mib: false,
        os_name: None,
        os_version: None,
        device_make: None,
        device_model: None,
        android_sdk: None,
    },
    InnerTubeClientSpec {
        name: "WEB",
        version: "2.20250219.01.00",
        client_name_hdr: Some("1"),
        user_agent: CHROME_UA,
        needs_visitor_data: false,
        capped_at_1mib: false,
        os_name: None,
        os_version: None,
        device_make: None,
        device_model: None,
        android_sdk: None,
    },
];

pub struct RawYoutubeArtistData {
    pub artist_name: String,
    pub browse_id: Option<String>,
    pub image_url: Option<String>,
    pub banner_url: Option<String>,
    pub subscriber_text: Option<String>,
    pub tracks: Vec<ArtistTrackItem>,
    pub releases: Vec<ArtistRelease>,
}

#[derive(Clone)]
pub struct YoutubeProvider {
    http: Client,
    api_base: String,
    cache_dir: PathBuf,
    visitor_cache: Arc<Mutex<Option<(String, i64)>>>,
    visitor_lock: Arc<AsyncMutex<()>>,
}

impl YoutubeProvider {
    pub fn new(http: Client, user_data_dir: PathBuf) -> Self {
        let cache_dir = user_data_dir.join("cache").join("innertube");
        let _ = fs::create_dir_all(&cache_dir);
        let initial_visitor = Self::load_visitor_from_disk(&cache_dir);
        Self {
            http,
            api_base: "https://www.youtube.com".to_string(),
            cache_dir,
            visitor_cache: Arc::new(Mutex::new(initial_visitor)),
            visitor_lock: Arc::new(AsyncMutex::new(())),
        }
    }

    pub fn with_api_base(mut self, api_base: impl Into<String>) -> Self {
        self.api_base = api_base.into().trim_end_matches('/').to_string();
        self
    }

    fn visitor_cache_file(cache_dir: &PathBuf) -> PathBuf {
        cache_dir.join("visitor-data.json")
    }

    fn load_visitor_from_disk(cache_dir: &PathBuf) -> Option<(String, i64)> {
        let raw = fs::read_to_string(Self::visitor_cache_file(cache_dir)).ok()?;
        let parsed: VisitorCacheFile = serde_json::from_str(&raw).ok()?;
        if parsed.expires_at_ms > now_ms() && !parsed.visitor_data.is_empty() {
            Some((parsed.visitor_data, parsed.expires_at_ms))
        } else {
            None
        }
    }

    fn save_visitor_to_disk(&self, data: &str, expires_at_ms: i64) {
        let payload = VisitorCacheFile {
            visitor_data: data.to_string(),
            expires_at_ms,
        };
        if let Ok(json) = serde_json::to_string(&payload) {
            let _ = fs::write(Self::visitor_cache_file(&self.cache_dir), json);
        }
    }

    pub async fn get_visitor_data(&self, force_refresh: bool) -> Option<String> {
        if !force_refresh {
            if let Some((ref vd, exp)) = *self.visitor_cache.lock() {
                if exp > now_ms() {
                    return Some(vd.clone());
                }
            }
        }
        let _guard = self.visitor_lock.lock().await;
        if !force_refresh {
            if let Some((ref vd, exp)) = *self.visitor_cache.lock() {
                if exp > now_ms() {
                    return Some(vd.clone());
                }
            }
        }

        let url = format!("{}/sw.js_data", self.api_base);
        let resp = self
            .http
            .get(&url)
            .header("User-Agent", VISIONOS_UA)
            .timeout(Duration::from_secs(4))
            .send()
            .await
            .ok()?;
        let text = resp.text().await.ok()?;
        let clean = text.strip_prefix(")]}'\n").or_else(|| text.strip_prefix(")]}'")).unwrap_or(&text);
        let json: serde_json::Value = serde_json::from_str(clean).ok()?;
        let vd = json
            .get(0)?
            .get(2)?
            .get(0)?
            .get(0)?
            .get(13)?
            .as_str()?
            .to_string();
        let exp = now_ms() + VISITOR_DATA_TTL_MS;
        *self.visitor_cache.lock() = Some((vd.clone(), exp));
        self.save_visitor_to_disk(&vd, exp);
        Some(vd)
    }

    pub fn is_youtube_url(raw: &str) -> bool {
        raw.contains("youtube.com") || raw.contains("youtu.be") || raw.contains("music.youtube.com")
    }

    pub fn extract_video_id(raw: &str) -> Option<String> {
        let trimmed = raw.trim();
        let stripped = trimmed.strip_prefix("yt:").unwrap_or(trimmed);
        if stripped.len() == 11 && stripped.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_') {
            return Some(stripped.to_string());
        }
        let parsed = Url::parse(trimmed).ok()?;
        let host = parsed.host_str()?.to_ascii_lowercase();
        if host.contains("youtu.be") {
            let seg = parsed.path_segments()?.next()?;
            if seg.len() == 11 {
                return Some(seg.to_string());
            }
        }
        if host.contains("youtube.com") {
            for (k, v) in parsed.query_pairs() {
                if k == "v" && v.len() == 11 {
                    return Some(v.to_string());
                }
            }
            if let Some(id) = parsed.path().strip_prefix("/shorts/").or_else(|| parsed.path().strip_prefix("/embed/")) {
                let first = id.split('/').next().unwrap_or("");
                if first.len() == 11 {
                    return Some(first.to_string());
                }
            }
        }
        None
    }

    pub async fn resolve_audio_stream(
        &self,
        video_id: &str,
        prefer: AudioPrefer,
        force_refresh_visitor: bool,
    ) -> SourceResult<ResolvedAudioStream> {
        let mut visitor = self.get_visitor_data(force_refresh_visitor).await;
        let mut capped_fallback: Option<ResolvedAudioStream> = None;

        for client in STREAM_CLIENTS {
            let attempt = self.try_player_client(video_id, client, visitor.as_deref(), prefer).await;
            match attempt {
                Ok(stream) => {
                    if !stream.capped_at_1mib {
                        return Ok(stream);
                    }
                    if capped_fallback.is_none() {
                        capped_fallback = Some(stream);
                    }
                }
                Err(e) => {
                    if client.needs_visitor_data && !force_refresh_visitor {
                        if let Some(fresh_vd) = self.get_visitor_data(true).await {
                            visitor = Some(fresh_vd);
                            if let Ok(stream) = self.try_player_client(video_id, client, visitor.as_deref(), prefer).await {
                                if !stream.capped_at_1mib {
                                    return Ok(stream);
                                }
                                if capped_fallback.is_none() {
                                    capped_fallback = Some(stream);
                                }
                            }
                        }
                    }
                    debug!("InnerTube client {} failed for {}: {}", client.name, video_id, e);
                }
            }
        }

        if let Some(fb) = capped_fallback {
            warn!("Using capped InnerTube fallback for {video_id} ({})", fb.provider);
            return Ok(fb);
        }
        Err(SourceError::NoStream(format!("All InnerTube clients failed for {video_id}")))
    }

    async fn try_player_client(
        &self,
        video_id: &str,
        spec: &InnerTubeClientSpec,
        visitor_data: Option<&str>,
        prefer: AudioPrefer,
    ) -> SourceResult<ResolvedAudioStream> {
        let mut client_obj = serde_json::json!({
            "clientName": spec.name,
            "clientVersion": spec.version,
            "hl": "en",
            "gl": "US",
            "timeZone": "UTC",
            "utcOffsetMinutes": 0,
        });
        let map = client_obj.as_object_mut().unwrap();
        if let Some(v) = spec.os_name { map.insert("osName".into(), v.into()); }
        if let Some(v) = spec.os_version { map.insert("osVersion".into(), v.into()); }
        if let Some(v) = spec.device_make { map.insert("deviceMake".into(), v.into()); }
        if let Some(v) = spec.device_model { map.insert("deviceModel".into(), v.into()); }
        if let Some(v) = spec.android_sdk { map.insert("androidSdkVersion".into(), v.into()); }
        if spec.needs_visitor_data {
            map.insert("userAgent".into(), spec.user_agent.into());
            if let Some(vd) = visitor_data {
                map.insert("visitorData".into(), vd.into());
            }
        }

        let body = serde_json::json!({
            "videoId": video_id,
            "contentCheckOk": true,
            "racyCheckOk": true,
            "context": { "client": client_obj },
        });

        let url = format!("{}/youtubei/v1/player?prettyPrint=false", self.api_base);
        let mut req = self
            .http
            .post(&url)
            .header("Content-Type", "application/json")
            .header("Origin", "https://www.youtube.com")
            .header("User-Agent", spec.user_agent)
            .timeout(Duration::from_millis(4500));
        if let Some(hdr) = spec.client_name_hdr {
            req = req
                .header("X-Youtube-Client-Name", hdr)
                .header("X-Youtube-Client-Version", spec.version);
        }
        if spec.needs_visitor_data {
            if let Some(vd) = visitor_data {
                req = req.header("X-Goog-Visitor-Id", vd);
            }
        }

        let resp = req.json(&body).send().await?;
        let status = resp.status();
        if !status.is_success() {
            return Err(SourceError::HttpStatus {
                status: status.as_u16(),
                message: format!("InnerTube {} returned {}", spec.name, status),
            });
        }
        let json: serde_json::Value = resp.json().await?;
        let playability = json
            .pointer("/playabilityStatus/status")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        if playability != "OK" {
            return Err(SourceError::NoStream(format!(
                "InnerTube {} status={playability}",
                spec.name
            )));
        }

        let loudness_db = json
            .pointer("/playerConfig/audioConfig/loudnessDb")
            .and_then(|v| v.as_f64());
        let formats = json
            .pointer("/streamingData/adaptiveFormats")
            .and_then(|v| v.as_array())
            .ok_or_else(|| SourceError::NoStream("missing adaptiveFormats".into()))?;

        let mut best: Option<(i64, &serde_json::Value)> = None;
        for fmt in formats {
            let mime = fmt.get("mimeType").and_then(|v| v.as_str()).unwrap_or("");
            if !mime.starts_with("audio/") {
                continue;
            }
            // Skip ciphered formats requiring player JS deciphering
            let Some(url_str) = fmt.get("url").and_then(|v| v.as_str()) else {
                continue;
            };
            if url_str.is_empty() {
                continue;
            }
            let itag = fmt.get("itag").and_then(|v| v.as_i64()).unwrap_or(0);
            let is_opus = mime.contains("opus") || mime.contains("webm");
            let is_aac = mime.contains("mp4a") || mime.contains("audio/mp4");
            let codec_score = match prefer {
                AudioPrefer::Opus => {
                    if itag == 251 { 500 }
                    else if is_opus { 400 }
                    else if itag == 140 { 300 }
                    else if is_aac { 200 }
                    else { 100 }
                }
                AudioPrefer::Aac => {
                    if itag == 140 { 500 }
                    else if is_aac { 400 }
                    else if itag == 251 { 300 }
                    else if is_opus { 200 }
                    else { 100 }
                }
            };
            let bitrate = fmt
                .get("averageBitrate")
                .or_else(|| fmt.get("bitrate"))
                .and_then(|v| v.as_i64())
                .unwrap_or(0);
            let total_score = codec_score * 1_000_000 + bitrate;
            if best.is_none_or(|(bs, _)| total_score > bs) {
                best = Some((total_score, fmt));
            }
        }

        let (_, fmt) = best.ok_or_else(|| SourceError::NoStream("no direct audio format".into()))?;
        let stream_url = fmt
            .get("url")
            .and_then(|v| v.as_str())
            .ok_or_else(|| SourceError::NoStream("missing stream url".into()))?
            .to_string();
        let raw_mime = fmt.get("mimeType").and_then(|v| v.as_str()).unwrap_or("audio/webm");
        let base_mime = raw_mime.split(';').next().unwrap_or("audio/webm").trim().to_string();
        let codec = if raw_mime.contains("opus") {
            "opus"
        } else if raw_mime.contains("mp4a") {
            "aac"
        } else {
            "audio"
        }
        .to_string();
        let bitrate_kbps = fmt
            .get("averageBitrate")
            .or_else(|| fmt.get("bitrate"))
            .and_then(|v| v.as_f64())
            .map(|b| (b / 1000.0).round());
        let sample_rate = fmt
            .get("audioSampleRate")
            .and_then(|v| v.as_str())
            .and_then(|s| s.parse::<u32>().ok())
            .or_else(|| fmt.get("audioSampleRate").and_then(|v| v.as_u64()).map(|n| n as u32));
        let itag = fmt.get("itag").and_then(|v| v.as_i64()).map(|n| n as i32);
        let content_length = fmt
            .get("contentLength")
            .and_then(|v| v.as_str())
            .and_then(|s| s.parse::<u64>().ok())
            .or_else(|| fmt.get("contentLength").and_then(|v| v.as_u64()));
        let mut headers = HashMap::new();
        headers.insert("User-Agent".to_string(), spec.user_agent.to_string());

        Ok(ResolvedAudioStream {
            expires_at_ms: compute_safe_stream_expiry(&stream_url, now_ms()),
            url: stream_url,
            mime_type: base_mime,
            codec,
            bitrate_kbps,
            sample_rate,
            itag,
            content_length,
            loudness_db,
            is_hls: false,
            is_direct_file: false,
            capped_at_1mib: spec.capped_at_1mib,
            provider: format!("innertube-{}", spec.name.to_lowercase()),
            headers,
        })
    }

    pub async fn search(
        &self,
        query: &str,
        source: SearchSource,
        limit: usize,
    ) -> SourceResult<Vec<Track>> {
        // Primary: YT Music WEB_REMIX API for `ytmusic`, WEB API for `youtube`
        let (is_music, q_effective) = if source == SearchSource::Ytmusic {
            (true, query.to_string())
        } else {
            (false, query.to_string())
        };
        if let Ok(tracks) = self.search_innertube(&q_effective, is_music, limit).await {
            if !tracks.is_empty() {
                return Ok(tracks);
            }
        }
        // Fallback: HTML scrape `ytInitialData` (only against real YouTube, not mock api_base)
        if !self.api_base.contains("youtube.com") {
            return Ok(Vec::new());
        }
        let fallback_q = if is_music { format!("{query} official audio") } else { query.to_string() };
        self.search_html_fallback(&fallback_q, source, limit).await
    }

    async fn search_innertube(
        &self,
        query: &str,
        music: bool,
        limit: usize,
    ) -> SourceResult<Vec<Track>> {
        let (host, client_name, client_ver, client_hdr, params_opt) = if music && self.api_base.contains("youtube.com") {
            ("https://music.youtube.com", "WEB_REMIX", "1.20250219.01.00", "67", Some("EgWKAQIIAWoKEAMQBBAJEAoQBQ%3D%3D"))
        } else {
            (self.api_base.as_str(), "WEB", "2.20250219.01.00", "1", None)
        };
        let mut body = serde_json::json!({
            "query": query,
            "context": {
                "client": {
                    "clientName": client_name,
                    "clientVersion": client_ver,
                    "hl": "en",
                    "gl": "US",
                }
            }
        });
        if let Some(p) = params_opt {
            body["params"] = p.into();
        }
        let resp = self
            .http
            .post(format!("{host}/youtubei/v1/search?prettyPrint=false"))
            .header("Content-Type", "application/json")
            .header("Origin", host)
            .header("User-Agent", CHROME_UA)
            .header("X-Youtube-Client-Name", client_hdr)
            .header("X-Youtube-Client-Version", client_ver)
            .timeout(Duration::from_secs(6))
            .json(&body)
            .send()
            .await?;
        let json: serde_json::Value = resp.json().await?;
        let mut tracks = Vec::new();
        let src = if music { SearchSource::Ytmusic } else { SearchSource::Youtube };
        if music {
            walk_yt_music_songs(&json, &mut tracks, limit, src);
        } else {
            walk_video_renderers(&json, &mut tracks, limit, src, 0);
        }
        Ok(tracks)
    }

    async fn search_html_fallback(
        &self,
        query: &str,
        source: SearchSource,
        limit: usize,
    ) -> SourceResult<Vec<Track>> {
        let mut url = Url::parse(&format!("{}/results", self.api_base))?;
        url.query_pairs_mut()
            .append_pair("search_query", query)
            .append_pair("hl", "en")
            .append_pair("gl", "US");
        let html = self
            .http
            .get(url)
            .header("User-Agent", CHROME_UA)
            .timeout(Duration::from_secs(6))
            .send()
            .await?
            .text()
            .await?;
        let re = Regex::new(r"var ytInitialData = (\{.*?\});</script>").unwrap();
        let Some(caps) = re.captures(&html) else {
            return Ok(Vec::new());
        };
        let Ok(json) = serde_json::from_str::<serde_json::Value>(&caps[1]) else {
            return Ok(Vec::new());
        };
        let mut tracks = Vec::new();
        walk_video_renderers(&json, &mut tracks, limit, source, 0);
        Ok(tracks)
    }

    pub async fn fetch_related_tracks(&self, video_id: &str, limit: usize) -> SourceResult<Vec<Track>> {
        let raw_id = Self::extract_video_id(video_id)
            .unwrap_or_else(|| video_id.strip_prefix("yt:").unwrap_or(video_id).to_string());
        let body = serde_json::json!({
            "videoId": raw_id,
            "playlistId": format!("RD{raw_id}"),
            "context": {
                "client": {
                    "clientName": "WEB",
                    "clientVersion": "2.20250219.01.00",
                    "hl": "en",
                    "gl": "US",
                }
            }
        });
        let mut tracks = Vec::new();
        if let Ok(resp) = self
            .http
            .post(format!("{}/youtubei/v1/next?prettyPrint=false", self.api_base))
            .header("Content-Type", "application/json")
            .header("User-Agent", CHROME_UA)
            .timeout(Duration::from_millis(5500))
            .json(&body)
            .send()
            .await
        {
            if let Ok(json) = resp.json::<serde_json::Value>().await {
                walk_video_renderers(&json, &mut tracks, limit + 8, SearchSource::Ytmusic, 0);
                if tracks.is_empty() {
                    walk_yt_music_songs(&json, &mut tracks, limit + 8, SearchSource::Ytmusic);
                }
            }
        }
        tracks.retain(|t| {
            let tid = t.identifier.strip_prefix("yt:").unwrap_or(&t.identifier);
            tid != raw_id && (t.duration_ms <= 0.0 || t.duration_ms <= 15.0 * 60.0 * 1000.0)
        });

        // Secondary fallback: YouTube Music WEB_REMIX RDAMVM radio when WEB next yields nothing
        if tracks.is_empty() && self.api_base.contains("youtube.com") {
            let remix_body = serde_json::json!({
                "videoId": raw_id,
                "playlistId": format!("RDAMVM{raw_id}"),
                "context": {
                    "client": {
                        "clientName": "WEB_REMIX",
                        "clientVersion": "1.20250219.01.00",
                        "hl": "en",
                        "gl": "US",
                    }
                }
            });
            if let Ok(resp) = self
                .http
                .post("https://music.youtube.com/youtubei/v1/next?prettyPrint=false")
                .header("Content-Type", "application/json")
                .header("Origin", "https://music.youtube.com")
                .header("Referer", "https://music.youtube.com/")
                .header("User-Agent", CHROME_UA)
                .timeout(Duration::from_millis(5500))
                .json(&remix_body)
                .send()
                .await
            {
                if let Ok(json) = resp.json::<serde_json::Value>().await {
                    walk_video_renderers(&json, &mut tracks, limit + 8, SearchSource::Ytmusic, 0);
                    if tracks.is_empty() {
                        walk_yt_music_songs(&json, &mut tracks, limit + 8, SearchSource::Ytmusic);
                    }
                    tracks.retain(|t| {
                        let tid = t.identifier.strip_prefix("yt:").unwrap_or(&t.identifier);
                        tid != raw_id && (t.duration_ms <= 0.0 || t.duration_ms <= 15.0 * 60.0 * 1000.0)
                    });
                }
            }
        }

        tracks.truncate(limit);
        Ok(tracks)
    }

    pub async fn resolve_url(&self, raw_url: &str) -> SourceResult<(String, Option<String>, Vec<Track>)> {
        let parsed = Url::parse(raw_url)?;
        let list_id = parsed
            .query_pairs()
            .find(|(k, _)| k == "list")
            .map(|(_, v)| v.to_string());
        let has_video = parsed.query_pairs().any(|(k, _)| k == "v");

        if let Some(lid) = list_id {
            if !has_video || parsed.path().contains("/playlist") {
                let (name, tracks) = self.fetch_playlist(&lid, 200).await?;
                return Ok(("playlist".into(), name, tracks));
            }
        }
        if let Some(vid) = Self::extract_video_id(raw_url) {
            if let Some(track) = self.fetch_single_video(&vid).await? {
                return Ok(("track".into(), None, vec![track]));
            }
        }
        Ok(("empty".into(), None, Vec::new()))
    }

    async fn fetch_single_video(&self, video_id: &str) -> SourceResult<Option<Track>> {
        let oembed_url = format!(
            "{}/oembed?url=https://www.youtube.com/watch?v={video_id}&format=json",
            self.api_base
        );
        // Prefer InnerTube player metadata for accurate duration
        let body = serde_json::json!({
            "videoId": video_id,
            "context": {
                "client": {
                    "clientName": "ANDROID_VR",
                    "clientVersion": "1.60.19",
                    "hl": "en",
                    "gl": "US",
                }
            }
        });
        if let Ok(resp) = self
            .http
            .post(format!("{}/youtubei/v1/player?prettyPrint=false", self.api_base))
            .header("Content-Type", "application/json")
            .header("X-Youtube-Client-Name", "28")
            .timeout(Duration::from_secs(6))
            .json(&body)
            .send()
            .await
        {
            if let Ok(json) = resp.json::<serde_json::Value>().await {
                if let Some(vd) = json.get("videoDetails") {
                    let title = vd.get("title").and_then(|v| v.as_str()).unwrap_or("Unknown").to_string();
                    let author = vd.get("author").and_then(|v| v.as_str()).unwrap_or("Unknown Artist").to_string();
                    let dur_s = vd.get("lengthSeconds").and_then(|v| v.as_str()).and_then(|s| s.parse::<f64>().ok()).unwrap_or(0.0);
                    let dur_ms = dur_s * 1000.0;
                    let art = best_thumb(vd.pointer("/thumbnail/thumbnails"))
                        .unwrap_or_else(|| format!("https://i.ytimg.com/vi/{video_id}/hqdefault.jpg"));
                    return Ok(Some(Track {
                        queue_item_id: None,
                        encoded: format!("youtube:{video_id}"),
                        identifier: to_canonical_track_id(SearchSource::Youtube, video_id),
                        title,
                        author,
                        duration_ms: dur_ms,
                        is_stream: dur_ms <= 0.0,
                        is_seekable: dur_ms > 0.0,
                        uri: Some(format!("https://www.youtube.com/watch?v={video_id}")),
                        artwork_url: Some(art),
                        source: SearchSource::Youtube,
                        isrc: None,
                        album: None,
                        artist_browse_id: vd.get("channelId").and_then(|v| v.as_str()).map(str::to_string),
                        local_path: None,
                        requester: None,
                        loudness_db: json.pointer("/playerConfig/audioConfig/loudnessDb").and_then(|v| v.as_f64()),
                        replay_gain_db: None,
                    }));
                }
            }
        }
        // Fallback oEmbed
        let resp = self.http.get(&oembed_url).timeout(Duration::from_secs(4)).send().await?;
        if !resp.status().is_success() {
            return Ok(None);
        }
        let json: serde_json::Value = resp.json().await?;
        Ok(Some(Track {
            queue_item_id: None,
            encoded: format!("youtube:{video_id}"),
            identifier: to_canonical_track_id(SearchSource::Youtube, video_id),
            title: json.get("title").and_then(|v| v.as_str()).unwrap_or("Unknown").to_string(),
            author: json.get("author_name").and_then(|v| v.as_str()).unwrap_or("Unknown Artist").to_string(),
            duration_ms: 0.0,
            is_stream: false,
            is_seekable: true,
            uri: Some(format!("https://www.youtube.com/watch?v={video_id}")),
            artwork_url: json.get("thumbnail_url").and_then(|v| v.as_str()).map(str::to_string),
            source: SearchSource::Youtube,
            isrc: None,
            album: None,
            artist_browse_id: None,
            local_path: None,
            requester: None,
            loudness_db: None,
            replay_gain_db: None,
        }))
    }

    async fn fetch_playlist(&self, list_id: &str, max_tracks: usize) -> SourceResult<(Option<String>, Vec<Track>)> {
        let body = serde_json::json!({
            "browseId": if list_id.starts_with("VL") { list_id.to_string() } else { format!("VL{list_id}") },
            "context": {
                "client": {
                    "clientName": "WEB",
                    "clientVersion": "2.20250219.01.00",
                    "hl": "en",
                    "gl": "US",
                }
            }
        });
        let resp = self
            .http
            .post(format!("{}/youtubei/v1/browse?prettyPrint=false", self.api_base))
            .header("Content-Type", "application/json")
            .header("User-Agent", CHROME_UA)
            .timeout(Duration::from_secs(8))
            .json(&body)
            .send()
            .await?;
        let json: serde_json::Value = resp.json().await?;
        let name = json
            .pointer("/metadata/playlistMetadataRenderer/title")
            .and_then(|v| v.as_str())
            .map(str::to_string);
        let mut tracks = Vec::new();
        walk_video_renderers(&json, &mut tracks, max_tracks, SearchSource::Youtube, 0);
        Ok((name, tracks))
    }

    pub async fn fetch_artist_data(&self, artist_name: &str, limit: usize) -> SourceResult<RawYoutubeArtistData> {
        let body = serde_json::json!({
            "query": format!("{artist_name} official audio"),
            "context": {
                "client": {
                    "clientName": "WEB",
                    "clientVersion": "2.20250219.01.00",
                    "hl": "en",
                    "gl": "US",
                }
            }
        });
        let resp = self
            .http
            .post(format!("{}/youtubei/v1/search?prettyPrint=false", self.api_base))
            .header("Content-Type", "application/json")
            .header("User-Agent", CHROME_UA)
            .timeout(Duration::from_secs(6))
            .json(&body)
            .send()
            .await?;
        let json: serde_json::Value = resp.json().await?;
        let mut tracks_raw = Vec::new();
        walk_video_renderers(&json, &mut tracks_raw, limit, SearchSource::Ytmusic, 0);
        let tracks = tracks_raw
            .into_iter()
            .filter(|t| t.duration_ms <= 20.0 * 60.0 * 1000.0)
            .map(|track| ArtistTrackItem {
                track,
                view_count: None,
                user_plays: 0,
                published_label: None,
                published_days_ago: None,
                popularity_score: 0.0,
            })
            .collect();
        let image_url = find_first_channel_avatar(&json);
        Ok(RawYoutubeArtistData {
            artist_name: artist_name.to_string(),
            browse_id: None,
            image_url,
            banner_url: None,
            subscriber_text: None,
            tracks,
            releases: Vec::new(),
        })
    }
}

fn best_thumb(val: Option<&serde_json::Value>) -> Option<String> {
    let arr = val?.as_array()?;
    let url = arr.last()?.get("url")?.as_str()?;
    Some(upgrade_thumb(url))
}

fn upgrade_thumb(url: &str) -> String {
    if url.contains("lh3.googleusercontent.com") {
        if let Some(pos) = url.rfind('=') {
            return format!("{}=w544-h544-l90-rj", &url[..pos]);
        }
    }
    url.to_string()
}

fn parse_duration_text(txt: &str) -> f64 {
    let parts: Vec<f64> = txt
        .trim()
        .split(':')
        .filter_map(|p| p.trim().parse::<f64>().ok())
        .collect();
    let secs = match parts.as_slice() {
        [m, s] => m * 60.0 + s,
        [h, m, s] => h * 3600.0 + m * 60.0 + s,
        [s] => *s,
        _ => 0.0,
    };
    (secs * 1000.0).max(0.0)
}

fn text_from_runs(v: Option<&serde_json::Value>) -> Option<String> {
    let v = v?;
    if let Some(s) = v.get("simpleText").and_then(|x| x.as_str()) {
        return Some(s.to_string());
    }
    let runs = v.get("runs")?.as_array()?;
    let joined: String = runs
        .iter()
        .filter_map(|r| r.get("text").and_then(|t| t.as_str()))
        .collect();
    if joined.is_empty() { None } else { Some(joined) }
}

fn walk_yt_music_songs(val: &serde_json::Value, out: &mut Vec<Track>, limit: usize, src: SearchSource) {
    if out.len() >= limit { return; }
    match val {
        serde_json::Value::Object(map) => {
            if let Some(renderer) = map.get("musicResponsiveListItemRenderer") {
                if let Some(vid) = renderer
                    .pointer("/playlistItemData/videoId")
                    .or_else(|| renderer.pointer("/overlay/musicItemThumbnailOverlayRenderer/content/musicPlayButtonRenderer/playNavigationEndpoint/watchEndpoint/videoId"))
                    .and_then(|v| v.as_str())
                {
                    if vid.len() == 11 && !out.iter().any(|t| t.identifier.ends_with(vid)) {
                        let cols = renderer.get("flexColumns").and_then(|v| v.as_array());
                        let title = cols
                            .and_then(|c| c.first())
                            .and_then(|c| text_from_runs(c.pointer("/musicResponsiveListItemFlexColumnRenderer/text")))
                            .unwrap_or_else(|| "Unknown".into());
                        let sub = cols
                            .and_then(|c| c.get(1))
                            .and_then(|c| text_from_runs(c.pointer("/musicResponsiveListItemFlexColumnRenderer/text")))
                            .unwrap_or_default();
                        let parts: Vec<&str> = sub.split(" • ").collect();
                        let author = parts.first().copied().unwrap_or("Unknown Artist").trim().to_string();
                        let dur_ms = parts
                            .iter()
                            .rev()
                            .find(|p| p.contains(':'))
                            .map(|p| parse_duration_text(p))
                            .unwrap_or(0.0);
                        let art = best_thumb(renderer.pointer("/thumbnail/musicThumbnailRenderer/thumbnail/thumbnails"))
                            .unwrap_or_else(|| format!("https://i.ytimg.com/vi/{vid}/hqdefault.jpg"));
                        out.push(Track {
                            queue_item_id: None,
                            encoded: format!("{}:{vid}", src.as_str()),
                            identifier: to_canonical_track_id(src, vid),
                            title,
                            author,
                            duration_ms: dur_ms,
                            is_stream: dur_ms <= 0.0,
                            is_seekable: dur_ms > 0.0,
                            uri: Some(format!("https://www.youtube.com/watch?v={vid}")),
                            artwork_url: Some(art),
                            source: src,
                            isrc: None,
                            album: None,
                            artist_browse_id: None,
                            local_path: None,
                            requester: None,
                            loudness_db: None,
                            replay_gain_db: None,
                        });
                    }
                }
            }
            for v in map.values() {
                walk_yt_music_songs(v, out, limit, src);
                if out.len() >= limit { return; }
            }
        }
        serde_json::Value::Array(arr) => {
            for v in arr {
                walk_yt_music_songs(v, out, limit, src);
                if out.len() >= limit { return; }
            }
        }
        _ => {}
    }
}

fn walk_video_renderers(val: &serde_json::Value, out: &mut Vec<Track>, limit: usize, src: SearchSource, depth: u8) {
    if out.len() >= limit || depth > 16 { return; }
    match val {
        serde_json::Value::Object(map) => {
            for key in ["videoRenderer", "compactVideoRenderer", "playlistPanelVideoRenderer", "playlistVideoRenderer"] {
                if let Some(r) = map.get(key) {
                    if let Some(vid) = r.get("videoId").and_then(|v| v.as_str()) {
                        if vid.len() == 11 && !out.iter().any(|t| t.identifier.ends_with(vid)) {
                            let title = text_from_runs(r.get("title")).unwrap_or_else(|| "Unknown".into());
                            let author = text_from_runs(r.get("ownerText"))
                                .or_else(|| text_from_runs(r.get("longBylineText")))
                                .or_else(|| text_from_runs(r.get("shortBylineText")))
                                .unwrap_or_else(|| "Unknown Artist".into());
                            let dur_ms = text_from_runs(r.get("lengthText"))
                                .map(|s| parse_duration_text(&s))
                                .unwrap_or(0.0);
                            let art = best_thumb(r.pointer("/thumbnail/thumbnails"))
                                .unwrap_or_else(|| format!("https://i.ytimg.com/vi/{vid}/hqdefault.jpg"));
                            out.push(Track {
                                queue_item_id: None,
                                encoded: format!("{}:{vid}", src.as_str()),
                                identifier: to_canonical_track_id(src, vid),
                                title,
                                author,
                                duration_ms: dur_ms,
                                is_stream: dur_ms <= 0.0,
                                is_seekable: dur_ms > 0.0,
                                uri: Some(format!("https://www.youtube.com/watch?v={vid}")),
                                artwork_url: Some(art),
                                source: src,
                                isrc: None,
                                album: None,
                                artist_browse_id: None,
                                local_path: None,
                                requester: None,
                                loudness_db: None,
                                replay_gain_db: None,
                            });
                        }
                    }
                }
            }
            for v in map.values() {
                walk_video_renderers(v, out, limit, src, depth + 1);
                if out.len() >= limit { return; }
            }
        }
        serde_json::Value::Array(arr) => {
            for v in arr {
                walk_video_renderers(v, out, limit, src, depth + 1);
                if out.len() >= limit { return; }
            }
        }
        _ => {}
    }
}

fn find_first_channel_avatar(val: &serde_json::Value) -> Option<String> {
    match val {
        serde_json::Value::Object(map) => {
            if let Some(ch) = map.get("channelRenderer") {
                if let Some(url) = best_thumb(ch.pointer("/thumbnail/thumbnails")) {
                    return Some(url);
                }
            }
            for v in map.values() {
                if let Some(found) = find_first_channel_avatar(v) {
                    return Some(found);
                }
            }
            None
        }
        serde_json::Value::Array(arr) => {
            for v in arr {
                if let Some(found) = find_first_channel_avatar(v) {
                    return Some(found);
                }
            }
            None
        }
        _ => None,
    }
}
