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
use spotibai_core::{to_canonical_track_id, SearchSource, Track};
use crate::error::{SourceError, SourceResult};
use crate::http::CHROME_UA;
use crate::types::{compute_safe_stream_expiry, now_ms, ResolvedAudioStream};

const CLIENT_ID_TTL_MS: i64 = 24 * 60 * 60 * 1000;
const API_BASE: &str = "https://api-v2.soundcloud.com";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ClientIdCacheFile {
    client_id: String,
    expires_at: i64,
    updated_at: i64,
}

#[derive(Clone)]
pub struct SoundCloudProvider {
    http: Client,
    cache_file: PathBuf,
    cached_id: Arc<Mutex<Option<(String, i64)>>>,
    discovery_lock: Arc<AsyncMutex<()>>,
}

impl SoundCloudProvider {
    pub fn new(http: Client, user_data_dir: PathBuf) -> Self {
        let cache_dir = user_data_dir.join("cache");
        let _ = fs::create_dir_all(&cache_dir);
        let cache_file = cache_dir.join("soundcloud-client.json");
        let cached = fs::read_to_string(&cache_file)
            .ok()
            .and_then(|raw| serde_json::from_str::<ClientIdCacheFile>(&raw).ok())
            .filter(|c| c.client_id.len() >= 16 && c.expires_at > now_ms())
            .map(|c| (c.client_id, c.expires_at));
        Self {
            http,
            cache_file,
            cached_id: Arc::new(Mutex::new(cached)),
            discovery_lock: Arc::new(AsyncMutex::new(())),
        }
    }

    pub fn is_soundcloud_url(raw: &str) -> bool {
        raw.contains("soundcloud.com") || raw.contains("snd.sc")
    }

    pub fn is_ready(&self) -> bool {
        self.cached_id.lock().as_ref().is_some_and(|(_, exp)| *exp > now_ms())
    }

    fn invalidate_client_id(&self) {
        *self.cached_id.lock() = None;
        let _ = fs::remove_file(&self.cache_file);
    }

    pub async fn get_client_id(&self, force_refresh: bool) -> SourceResult<String> {
        if !force_refresh {
            if let Some((ref id, exp)) = *self.cached_id.lock() {
                if exp > now_ms() {
                    return Ok(id.clone());
                }
            }
        }
        let _guard = self.discovery_lock.lock().await;
        if !force_refresh {
            if let Some((ref id, exp)) = *self.cached_id.lock() {
                if exp > now_ms() {
                    return Ok(id.clone());
                }
            }
        }

        let html = self
            .http
            .get("https://soundcloud.com")
            .header("User-Agent", CHROME_UA)
            .timeout(Duration::from_secs(5))
            .send()
            .await?
            .text()
            .await?;

        let script_re = Regex::new(r#"<script[^>]+src="(https://a-v2\.sndcdn\.com/assets/[^"]+\.js)""#).unwrap();
        let cid_re = Regex::new(r#"client_id\s*[:=]\s*["']([a-zA-Z0-9]{20,40})["']"#).unwrap();
        let mut scripts: Vec<String> = script_re
            .captures_iter(&html)
            .map(|c| c[1].to_string())
            .collect();
        scripts.reverse();

        for js_url in scripts.into_iter().take(10) {
            if let Ok(resp) = self.http.get(&js_url).timeout(Duration::from_millis(4500)).send().await {
                if let Ok(js) = resp.text().await {
                    if let Some(caps) = cid_re.captures(&js) {
                        let cid = caps[1].to_string();
                        let now = now_ms();
                        let exp = now + CLIENT_ID_TTL_MS;
                        *self.cached_id.lock() = Some((cid.clone(), exp));
                        let cache = ClientIdCacheFile {
                            client_id: cid.clone(),
                            expires_at: exp,
                            updated_at: now,
                        };
                        if let Ok(json) = serde_json::to_string(&cache) {
                            let _ = fs::write(&self.cache_file, json);
                        }
                        return Ok(cid);
                    }
                }
            }
        }
        Err(SourceError::NoStream("Failed to discover SoundCloud client_id".into()))
    }

    async fn api_get_json(&self, path_and_query: &str) -> SourceResult<serde_json::Value> {
        for attempt in 0..2 {
            let cid = self.get_client_id(attempt == 1).await?;
            let sep = if path_and_query.contains('?') { '&' } else { '?' };
            let url = format!("{API_BASE}{path_and_query}{sep}client_id={cid}");
            let resp = self
                .http
                .get(&url)
                .header("User-Agent", CHROME_UA)
                .timeout(Duration::from_secs(6))
                .send()
                .await?;
            let code = resp.status().as_u16();
            if matches!(code, 401 | 403) && attempt == 0 {
                self.invalidate_client_id();
                continue;
            }
            if !resp.status().is_success() {
                return Err(SourceError::HttpStatus {
                    status: code,
                    message: format!("SoundCloud API HTTP {code}"),
                });
            }
            return Ok(resp.json().await?);
        }
        Err(SourceError::NoStream("SoundCloud auth retry exhausted".into()))
    }

    pub async fn search(&self, query: &str, limit: usize) -> SourceResult<Vec<Track>> {
        let q = url::form_urlencoded::byte_serialize(query.as_bytes()).collect::<String>();
        let json = self
            .api_get_json(&format!("/search/tracks?q={q}&limit={}&linked_partitioning=1", limit.clamp(1, 30)))
            .await?;
        let arr = json.get("collection").and_then(|v| v.as_array());
        Ok(arr
            .map(|items| items.iter().filter_map(parse_sc_track).collect())
            .unwrap_or_default())
    }

    pub async fn resolve_url(&self, raw_url: &str) -> SourceResult<(String, Option<String>, Vec<Track>)> {
        let enc = url::form_urlencoded::byte_serialize(raw_url.as_bytes()).collect::<String>();
        let json = self.api_get_json(&format!("/resolve?url={enc}")).await?;
        let kind = json.get("kind").and_then(|v| v.as_str()).unwrap_or("");
        match kind {
            "track" => {
                if let Some(t) = parse_sc_track(&json) {
                    return Ok(("track".into(), None, vec![t]));
                }
            }
            "playlist" => {
                let name = json.get("title").and_then(|v| v.as_str()).map(str::to_string);
                let mut tracks = Vec::new();
                let mut stub_ids = Vec::new();
                if let Some(arr) = json.get("tracks").and_then(|v| v.as_array()) {
                    for item in arr.iter().take(150) {
                        if let Some(t) = parse_sc_track(item) {
                            tracks.push(t);
                        } else if let Some(id) = item.get("id").and_then(|v| v.as_i64()) {
                            stub_ids.push(id.to_string());
                        }
                    }
                }
                for batch in stub_ids.chunks(50) {
                    let ids = batch.join(",");
                    if let Ok(serde_json::Value::Array(hydrated)) =
                        self.api_get_json(&format!("/tracks?ids={ids}")).await
                    {
                        for item in &hydrated {
                            if let Some(t) = parse_sc_track(item) {
                                tracks.push(t);
                            }
                        }
                    }
                }
                return Ok(("playlist".into(), name, tracks));
            }
            "user" => {
                if let Some(uid) = json.get("id").and_then(|v| v.as_i64()) {
                    let res = self.api_get_json(&format!("/users/{uid}/tracks?limit=25")).await?;
                    let tracks = res
                        .get("collection")
                        .and_then(|v| v.as_array())
                        .map(|a| a.iter().filter_map(parse_sc_track).collect())
                        .unwrap_or_default();
                    return Ok(("playlist".into(), json.get("username").and_then(|v| v.as_str()).map(str::to_string), tracks));
                }
            }
            _ => {}
        }
        Ok(("empty".into(), None, Vec::new()))
    }

    pub async fn resolve_audio_stream(&self, track_id_or_url: &str) -> SourceResult<ResolvedAudioStream> {
        let json = if track_id_or_url.starts_with("http") {
            let enc = url::form_urlencoded::byte_serialize(track_id_or_url.as_bytes()).collect::<String>();
            self.api_get_json(&format!("/resolve?url={enc}")).await?
        } else {
            let raw = track_id_or_url.strip_prefix("sc:").unwrap_or(track_id_or_url);
            self.api_get_json(&format!("/tracks/{raw}")).await?
        };
        let track_auth = json
            .get("track_authorization")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        let transcodings = json
            .pointer("/media/transcodings")
            .and_then(|v| v.as_array())
            .ok_or_else(|| SourceError::NoStream("missing SoundCloud transcodings".into()))?;

        let non_snipped: Vec<&serde_json::Value> = transcodings
            .iter()
            .filter(|t| !t.get("snipped").and_then(|v| v.as_bool()).unwrap_or(false))
            .collect();
        let pool = if non_snipped.is_empty() {
            transcodings.iter().collect()
        } else {
            non_snipped
        };

        let chosen = pool
            .iter()
            .find(|t| t.pointer("/format/protocol").and_then(|v| v.as_str()) == Some("progressive"))
            .or_else(|| {
                pool.iter().find(|t| {
                    t.pointer("/format/protocol").and_then(|v| v.as_str()) == Some("hls")
                        && t.pointer("/format/mime_type").and_then(|v| v.as_str()).is_some_and(|m| m.contains("mp4"))
                        && t.get("preset").and_then(|v| v.as_str()) == Some("aac_160k")
                })
            })
            .or_else(|| {
                pool.iter().find(|t| {
                    t.pointer("/format/protocol").and_then(|v| v.as_str()) == Some("hls")
                        && t.pointer("/format/mime_type").and_then(|v| v.as_str()).is_some_and(|m| m.contains("mp4"))
                })
            })
            .or_else(|| {
                pool.iter().find(|t| {
                    t.pointer("/format/protocol").and_then(|v| v.as_str()) == Some("hls")
                        && t.pointer("/format/mime_type").and_then(|v| v.as_str()).is_some_and(|m| m.contains("mpeg"))
                })
            })
            .or_else(|| pool.first())
            .copied()
            .ok_or_else(|| SourceError::NoStream("no usable SoundCloud transcoding".into()))?;

        let tc_url = chosen
            .get("url")
            .and_then(|v| v.as_str())
            .ok_or_else(|| SourceError::NoStream("missing transcoding url".into()))?;
        let proto = chosen.pointer("/format/protocol").and_then(|v| v.as_str()).unwrap_or("hls");
        let is_hls = proto == "hls";
        let mime_raw = chosen.pointer("/format/mime_type").and_then(|v| v.as_str()).unwrap_or("audio/mp4");
        let codec = if mime_raw.contains("mp4") { "aac" } else if mime_raw.contains("opus") { "opus" } else { "mp3" };
        let mime = if codec == "aac" { "audio/mp4" } else if codec == "opus" { "audio/ogg" } else { "audio/mpeg" };

        let mut signed_url = String::new();
        for attempt in 0..2 {
            let cid = self.get_client_id(attempt == 1).await?;
            let sep = if tc_url.contains('?') { '&' } else { '?' };
            let req_url = if track_auth.is_empty() {
                format!("{tc_url}{sep}client_id={cid}")
            } else {
                format!("{tc_url}{sep}client_id={cid}&track_authorization={track_auth}")
            };
            let resp = self.http.get(&req_url).timeout(Duration::from_secs(5)).send().await?;
            let code = resp.status().as_u16();
            if matches!(code, 401 | 403) && attempt == 0 {
                self.invalidate_client_id();
                continue;
            }
            if !resp.status().is_success() {
                return Err(SourceError::HttpStatus { status: code, message: "SoundCloud transcoding resolve failed".into() });
            }
            let data: serde_json::Value = resp.json().await?;
            if let Some(u) = data.get("url").and_then(|v| v.as_str()) {
                signed_url = u.to_string();
                break;
            }
        }
        if signed_url.is_empty() {
            return Err(SourceError::NoStream("SoundCloud signed URL empty".into()));
        }

        let mut headers = HashMap::new();
        headers.insert("User-Agent".to_string(), CHROME_UA.to_string());

        Ok(ResolvedAudioStream {
            expires_at_ms: compute_safe_stream_expiry(&signed_url, now_ms()),
            url: signed_url,
            mime_type: mime.to_string(),
            codec: codec.to_string(),
            bitrate_kbps: Some(if codec == "aac" { 160.0 } else { 128.0 }),
            sample_rate: Some(44100),
            itag: None,
            content_length: None,
            loudness_db: None,
            is_hls,
            is_direct_file: false,
            capped_at_1mib: false,
            provider: "soundcloud".to_string(),
            headers,
        })
    }
}

fn parse_sc_track(v: &serde_json::Value) -> Option<Track> {
    let title = v.get("title")?.as_str()?;
    let id = v.get("id")?.as_i64()?;
    let dur_ms = v.get("duration").and_then(|x| x.as_f64()).unwrap_or(0.0);
    let author = v
        .pointer("/user/username")
        .and_then(|x| x.as_str())
        .unwrap_or("Unknown Artist")
        .to_string();
    let art = v
        .get("artwork_url")
        .or_else(|| v.pointer("/user/avatar_url"))
        .and_then(|x| x.as_str())
        .map(|s| s.replace("-large.", "-t500x500."));
    let permalink = v.get("permalink_url").and_then(|x| x.as_str()).map(str::to_string);
    Some(Track {
        queue_item_id: None,
        encoded: format!("soundcloud:{id}"),
        identifier: to_canonical_track_id(SearchSource::Soundcloud, &id.to_string()),
        title: title.to_string(),
        author,
        duration_ms: dur_ms.max(0.0),
        is_stream: dur_ms <= 0.0,
        is_seekable: dur_ms > 0.0,
        uri: permalink,
        artwork_url: art,
        source: SearchSource::Soundcloud,
        isrc: v.pointer("/publisher_metadata/isrc").and_then(|x| x.as_str()).map(str::to_string),
        album: None,
        artist_browse_id: None,
        local_path: None,
        requester: None,
        loudness_db: None,
        replay_gain_db: None,
    })
}
