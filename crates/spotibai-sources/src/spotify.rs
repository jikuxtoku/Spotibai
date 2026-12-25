use std::collections::HashSet;
use std::sync::Arc;
use std::time::Duration;
use base64::Engine;
use parking_lot::Mutex;
use regex::Regex;
use reqwest::Client;
use tokio::sync::Mutex as AsyncMutex;
use spotibai_core::{
    sanitize_artist_name, sanitize_track_title, to_canonical_track_id, SearchSource,
    SpotifyCredentialsResponse, SpotifyMode, Track,
};
use spotibai_db::{SettingsRepo, SpotifyMirrorRecord, SpotifyMirrorRepo};
use crate::error::{SourceError, SourceResult};
use crate::http::CHROME_UA;
use crate::types::now_ms;
use crate::youtube::YoutubeProvider;

const MIRROR_TTL_MS: i64 = 30 * 24 * 60 * 60 * 1000;
const VERSION_KEYWORDS: &[&str] = &[
    "live", "cover", "karaoke", "instrumental", "slowed", "reverb", "sped up", "nightcore",
    "8d", "remix", "acoustic", "mashup", "reaction", "tutorial", "piano version",
];

#[derive(Clone)]
pub struct SpotifyProvider {
    http: Client,
    settings_repo: SettingsRepo,
    mirror_repo: SpotifyMirrorRepo,
    token_cache: Arc<Mutex<Option<(String, i64)>>>,
    token_lock: Arc<AsyncMutex<()>>,
}

impl SpotifyProvider {
    pub fn new(http: Client, settings_repo: SettingsRepo, mirror_repo: SpotifyMirrorRepo) -> Self {
        Self {
            http,
            settings_repo,
            mirror_repo,
            token_cache: Arc::new(Mutex::new(None)),
            token_lock: Arc::new(AsyncMutex::new(())),
        }
    }

    pub fn is_spotify_url(raw: &str) -> bool {
        let low = raw.to_ascii_lowercase();
        low.contains("open.spotify.com")
            || low.contains("play.spotify.com")
            || low.starts_with("spotify:")
    }

    pub fn parse_spotify_ref(raw: &str) -> Option<(String, String)> {
        let trimmed = raw.trim();
        let uri_re = Regex::new(r"^spotify:(track|album|playlist|artist):([A-Za-z0-9]+)$").unwrap();
        if let Some(c) = uri_re.captures(trimmed) {
            return Some((c[1].to_string(), c[2].to_string()));
        }
        let url_re = Regex::new(r"spotify\.com/(?:intl-[a-z-]+/)?(?:embed/)?(track|album|playlist|artist)/([A-Za-z0-9]+)").unwrap();
        if let Some(c) = url_re.captures(trimmed) {
            return Some((c[1].to_string(), c[2].to_string()));
        }
        None
    }

    fn get_credentials(&self) -> Option<(String, String)> {
        let id = self
            .settings_repo
            .get_app_setting("spotify_client_id")
            .ok()
            .flatten()
            .or_else(|| std::env::var("SPOTIFY_CLIENT_ID").ok())
            .filter(|s| !s.trim().is_empty())?;
        let secret = self
            .settings_repo
            .get_app_setting("spotify_client_secret")
            .ok()
            .flatten()
            .or_else(|| std::env::var("SPOTIFY_CLIENT_SECRET").ok())
            .filter(|s| !s.trim().is_empty())?;
        Some((id, secret))
    }

    pub fn credentials_status(&self) -> SpotifyCredentialsResponse {
        match self.get_credentials() {
            Some((id, _)) => {
                let preview = if id.len() > 8 {
                    format!("{}…{}", &id[..4], &id[id.len() - 4..])
                } else {
                    "****".to_string()
                };
                SpotifyCredentialsResponse {
                    configured: true,
                    mode: SpotifyMode::Oauth,
                    client_id_preview: Some(preview),
                }
            }
            None => SpotifyCredentialsResponse {
                configured: false,
                mode: SpotifyMode::Public,
                client_id_preview: None,
            },
        }
    }

    pub fn save_credentials(&self, client_id: Option<&str>, client_secret: Option<&str>) -> SourceResult<SpotifyCredentialsResponse> {
        if let Some(id) = client_id {
            if !id.trim().is_empty() {
                self.settings_repo.set_app_setting("spotify_client_id", id.trim())?;
            }
        }
        if let Some(sec) = client_secret {
            if !sec.trim().is_empty() {
                self.settings_repo.set_app_setting("spotify_client_secret", sec.trim())?;
            }
        }
        *self.token_cache.lock() = None;
        Ok(self.credentials_status())
    }

    pub fn clear_credentials(&self) -> SourceResult<SpotifyCredentialsResponse> {
        self.settings_repo.delete_app_setting("spotify_client_id")?;
        self.settings_repo.delete_app_setting("spotify_client_secret")?;
        *self.token_cache.lock() = None;
        Ok(self.credentials_status())
    }

    pub fn is_oauth_configured(&self) -> bool {
        self.get_credentials().is_some()
    }

    async fn get_access_token(&self) -> SourceResult<Option<String>> {
        let Some((id, secret)) = self.get_credentials() else {
            return Ok(None);
        };
        if let Some((ref tok, exp)) = *self.token_cache.lock() {
            if exp > now_ms() {
                return Ok(Some(tok.clone()));
            }
        }
        let _guard = self.token_lock.lock().await;
        if let Some((ref tok, exp)) = *self.token_cache.lock() {
            if exp > now_ms() {
                return Ok(Some(tok.clone()));
            }
        }
        let basic = base64::engine::general_purpose::STANDARD.encode(format!("{id}:{secret}"));
        let resp = self
            .http
            .post("https://accounts.spotify.com/api/token")
            .header("Authorization", format!("Basic {basic}"))
            .header("Content-Type", "application/x-www-form-urlencoded")
            .body("grant_type=client_credentials")
            .timeout(Duration::from_secs(6))
            .send()
            .await?;
        if !resp.status().is_success() {
            return Err(SourceError::HttpStatus {
                status: resp.status().as_u16(),
                message: "Spotify token exchange failed".into(),
            });
        }
        let json: serde_json::Value = resp.json().await?;
        let token = json.get("access_token").and_then(|v| v.as_str()).unwrap_or("").to_string();
        let expires_in = json.get("expires_in").and_then(|v| v.as_i64()).unwrap_or(3600);
        if token.is_empty() {
            return Ok(None);
        }
        *self.token_cache.lock() = Some((token.clone(), now_ms() + (expires_in - 60).max(30) * 1000));
        Ok(Some(token))
    }

    pub async fn search(&self, query: &str, limit: usize) -> SourceResult<(Vec<Track>, bool)> {
        let Some(token) = self.get_access_token().await? else {
            return Ok((Vec::new(), true));
        };
        let q = url::form_urlencoded::byte_serialize(query.as_bytes()).collect::<String>();
        let resp = self
            .http
            .get(format!("https://api.spotify.com/v1/search?type=track&q={q}&limit={}", limit.clamp(1, 50)))
            .bearer_auth(&token)
            .timeout(Duration::from_secs(6))
            .send()
            .await?;
        if resp.status().as_u16() == 401 {
            *self.token_cache.lock() = None;
        }
        if !resp.status().is_success() {
            return Ok((Vec::new(), false));
        }
        let json: serde_json::Value = resp.json().await?;
        let tracks = json
            .pointer("/tracks/items")
            .and_then(|v| v.as_array())
            .map(|items| items.iter().filter_map(parse_spotify_api_track).collect())
            .unwrap_or_default();
        Ok((tracks, false))
    }

    pub async fn resolve_url(&self, raw_url: &str) -> SourceResult<(String, Option<String>, Vec<Track>)> {
        let Some((kind, id)) = Self::parse_spotify_ref(raw_url) else {
            return Ok(("empty".into(), None, Vec::new()));
        };
        // Try OAuth first if configured
        if let Ok(Some(token)) = self.get_access_token().await {
            if let Ok(res) = self.resolve_via_oauth(&token, &kind, &id).await {
                if !res.2.is_empty() {
                    return Ok(res);
                }
            }
        }
        // Zero-config public embed resolver (`__NEXT_DATA__`)
        if let Ok(res) = self.resolve_via_embed(&kind, &id).await {
            if !res.2.is_empty() {
                return Ok(res);
            }
        }
        // Single-track oEmbed fallback
        if kind == "track" {
            if let Ok(resp) = self
                .http
                .get(format!("https://open.spotify.com/oembed?url=https://open.spotify.com/track/{id}"))
                .timeout(Duration::from_secs(5))
                .send()
                .await
            {
                if let Ok(json) = resp.json::<serde_json::Value>().await {
                    let title = json.get("title").and_then(|v| v.as_str()).unwrap_or("Spotify Track").to_string();
                    let art = json.get("thumbnail_url").and_then(|v| v.as_str()).map(str::to_string);
                    return Ok((
                        "track".into(),
                        None,
                        vec![Track {
                            queue_item_id: None,
                            encoded: format!("spotify:{id}"),
                            identifier: to_canonical_track_id(SearchSource::Spotify, &id),
                            title,
                            author: "Unknown Artist".into(),
                            duration_ms: 0.0,
                            is_stream: false,
                            is_seekable: true,
                            uri: Some(format!("https://open.spotify.com/track/{id}")),
                            artwork_url: art,
                            source: SearchSource::Spotify,
                            isrc: None,
                            album: None,
                            artist_browse_id: None,
                            local_path: None,
                            requester: None,
                            loudness_db: None,
                            replay_gain_db: None,
                        }],
                    ));
                }
            }
        }
        Ok(("empty".into(), None, Vec::new()))
    }

    async fn resolve_via_oauth(&self, token: &str, kind: &str, id: &str) -> SourceResult<(String, Option<String>, Vec<Track>)> {
        let ep = match kind {
            "track" => format!("https://api.spotify.com/v1/tracks/{id}"),
            "album" => format!("https://api.spotify.com/v1/albums/{id}"),
            "playlist" => format!("https://api.spotify.com/v1/playlists/{id}"),
            "artist" => format!("https://api.spotify.com/v1/artists/{id}/top-tracks?market=US"),
            _ => return Ok(("empty".into(), None, Vec::new())),
        };
        let resp = self.http.get(&ep).bearer_auth(token).timeout(Duration::from_secs(6)).send().await?;
        if !resp.status().is_success() {
            return Ok(("empty".into(), None, Vec::new()));
        }
        let json: serde_json::Value = resp.json().await?;
        match kind {
            "track" => {
                if let Some(t) = parse_spotify_api_track(&json) {
                    return Ok(("track".into(), None, vec![t]));
                }
            }
            "album" => {
                let name = json.get("name").and_then(|v| v.as_str()).map(str::to_string);
                let art = json.pointer("/images/0/url").and_then(|v| v.as_str()).map(str::to_string);
                let tracks = json
                    .pointer("/tracks/items")
                    .and_then(|v| v.as_array())
                    .map(|arr| {
                        arr.iter()
                            .filter_map(|item| {
                                let mut t = parse_spotify_api_track(item)?;
                                if t.artwork_url.is_none() { t.artwork_url = art.clone(); }
                                Some(t)
                            })
                            .collect()
                    })
                    .unwrap_or_default();
                return Ok(("playlist".into(), name, tracks));
            }
            "playlist" => {
                let name = json.get("name").and_then(|v| v.as_str()).map(str::to_string);
                let tracks = json
                    .pointer("/tracks/items")
                    .and_then(|v| v.as_array())
                    .map(|arr| {
                        arr.iter()
                            .filter_map(|item| item.get("track").and_then(parse_spotify_api_track))
                            .collect()
                    })
                    .unwrap_or_default();
                return Ok(("playlist".into(), name, tracks));
            }
            "artist" => {
                let tracks = json
                    .get("tracks")
                    .and_then(|v| v.as_array())
                    .map(|arr| arr.iter().filter_map(parse_spotify_api_track).collect())
                    .unwrap_or_default();
                return Ok(("playlist".into(), None, tracks));
            }
            _ => {}
        }
        Ok(("empty".into(), None, Vec::new()))
    }

    async fn resolve_via_embed(&self, kind: &str, id: &str) -> SourceResult<(String, Option<String>, Vec<Track>)> {
        let html = self
            .http
            .get(format!("https://open.spotify.com/embed/{kind}/{id}"))
            .header("User-Agent", CHROME_UA)
            .timeout(Duration::from_secs(6))
            .send()
            .await?
            .text()
            .await?;
        let re = Regex::new(r#"(?s)<script id="__NEXT_DATA__"[^>]*>(.*?)</script>"#).unwrap();
        let Some(caps) = re.captures(&html) else {
            return Ok(("empty".into(), None, Vec::new()));
        };
        let json: serde_json::Value = serde_json::from_str(&caps[1])?;
        let Some(entity) = json.pointer("/props/pageProps/state/data/entity") else {
            return Ok(("empty".into(), None, Vec::new()));
        };
        let cover = entity
            .pointer("/visualIdentity/image/0/url")
            .and_then(|v| v.as_str())
            .map(str::to_string);

        if kind == "track" {
            let title = entity.get("name").or_else(|| entity.get("title")).and_then(|v| v.as_str()).unwrap_or("Unknown").to_string();
            let author = entity
                .get("artists")
                .and_then(|v| v.as_array())
                .map(|a| a.iter().filter_map(|x| x.get("name").and_then(|n| n.as_str())).collect::<Vec<_>>().join(", "))
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| "Unknown Artist".into());
            let dur_ms = entity.get("duration").and_then(|v| v.as_f64()).unwrap_or(0.0);
            return Ok((
                "track".into(),
                None,
                vec![Track {
                    queue_item_id: None,
                    encoded: format!("spotify:{id}"),
                    identifier: to_canonical_track_id(SearchSource::Spotify, id),
                    title,
                    author,
                    duration_ms: dur_ms,
                    is_stream: false,
                    is_seekable: true,
                    uri: Some(format!("https://open.spotify.com/track/{id}")),
                    artwork_url: cover,
                    source: SearchSource::Spotify,
                    isrc: None,
                    album: None,
                    artist_browse_id: None,
                    local_path: None,
                    requester: None,
                    loudness_db: None,
                    replay_gain_db: None,
                }],
            ));
        }

        let name = entity.get("name").or_else(|| entity.get("title")).and_then(|v| v.as_str()).map(str::to_string);
        let tracks = entity
            .get("trackList")
            .and_then(|v| v.as_array())
            .map(|list| {
                list.iter()
                    .filter_map(|item| {
                        let uri_s = item.get("uri").and_then(|v| v.as_str()).unwrap_or("");
                        let tid = uri_s.split(':').last().filter(|s| !s.is_empty())?;
                        let title = item.get("title").and_then(|v| v.as_str())?.to_string();
                        let author = item.get("subtitle").and_then(|v| v.as_str()).unwrap_or("Unknown Artist").to_string();
                        let dur_ms = item.get("duration").and_then(|v| v.as_f64()).unwrap_or(0.0);
                        Some(Track {
                            queue_item_id: None,
                            encoded: format!("spotify:{tid}"),
                            identifier: to_canonical_track_id(SearchSource::Spotify, tid),
                            title,
                            author,
                            duration_ms: dur_ms,
                            is_stream: false,
                            is_seekable: true,
                            uri: Some(format!("https://open.spotify.com/track/{tid}")),
                            artwork_url: cover.clone(),
                            source: SearchSource::Spotify,
                            isrc: None,
                            album: None,
                            artist_browse_id: None,
                            local_path: None,
                            requester: None,
                            loudness_db: None,
                            replay_gain_db: None,
                        })
                    })
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        Ok(("playlist".into(), name, tracks))
    }

    pub async fn resolve_mirror_video_id(
        &self,
        spotify_id: &str,
        meta: &Track,
        yt: &YoutubeProvider,
        bypass_cache: bool,
    ) -> SourceResult<String> {
        let raw_id = spotify_id.strip_prefix("sp:").unwrap_or(spotify_id);
        if !bypass_cache {
            if let Ok(Some(cached)) = self.mirror_repo.get(raw_id) {
                return Ok(cached.yt_video_id);
            }
        }

        let mut best: Option<(f64, String)> = None;
        if let Some(ref isrc) = meta.isrc {
            if !isrc.trim().is_empty() {
                if let Ok(cands) = yt.search(&format!("\"{isrc}\""), SearchSource::Ytmusic, 5).await {
                    for (idx, c) in cands.iter().enumerate() {
                        let score = score_mirror_candidate(meta, c, idx) + 25.0;
                        if best.as_ref().is_none_or(|(bs, _)| score > *bs) {
                            let vid = c.identifier.strip_prefix("yt:").unwrap_or(&c.identifier).to_string();
                            best = Some((score, vid));
                        }
                    }
                }
            }
        }

        if best.as_ref().is_none_or(|(s, _)| *s < 65.0) {
            let query = format!(
                "{} - {}",
                sanitize_artist_name(&meta.author),
                sanitize_track_title(&meta.title, Some(&meta.author))
            );
            let cands = yt.search(&query, SearchSource::Ytmusic, 8).await?;
            for (idx, c) in cands.iter().enumerate() {
                let score = score_mirror_candidate(meta, c, idx);
                if best.as_ref().is_none_or(|(bs, _)| score > *bs) {
                    let vid = c.identifier.strip_prefix("yt:").unwrap_or(&c.identifier).to_string();
                    best = Some((score, vid));
                }
            }
        }

        let (score, yt_video_id) = best.ok_or_else(|| SourceError::NoStream("No YouTube mirror match found".into()))?;
        let _ = self.mirror_repo.upsert(&SpotifyMirrorRecord {
            spotify_id: raw_id.to_string(),
            isrc: meta.isrc.clone(),
            yt_video_id: yt_video_id.clone(),
            confidence_score: score,
            title: meta.title.clone(),
            artist: meta.author.clone(),
            duration_ms: meta.duration_ms.round() as i64,
            expires_at: now_ms() + MIRROR_TTL_MS,
        });
        Ok(yt_video_id)
    }
}

fn token_f1(a: &str, b: &str) -> f64 {
    let ta: HashSet<String> = a
        .to_lowercase()
        .split(|c: char| !c.is_alphanumeric())
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .collect();
    let tb: HashSet<String> = b
        .to_lowercase()
        .split(|c: char| !c.is_alphanumeric())
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .collect();
    if ta.is_empty() || tb.is_empty() {
        return 0.0;
    }
    let inter = ta.intersection(&tb).count() as f64;
    if inter == 0.0 {
        return 0.0;
    }
    (2.0 * inter) / (ta.len() + tb.len()) as f64
}

pub fn score_mirror_candidate(source: &Track, cand: &Track, rank_idx: usize) -> f64 {
    let mut score = 0.0;
    let st = sanitize_track_title(&source.title, Some(&source.author));
    let ct = sanitize_track_title(&cand.title, Some(&cand.author));
    score += token_f1(&st, &ct) * 40.0;
    if st.eq_ignore_ascii_case(&ct) && !st.is_empty() {
        score += 12.0;
    }

    let sa = sanitize_artist_name(&source.author);
    let primary_sa = sa.split([',', '&']).next().unwrap_or(&sa).trim();
    let mut artist_f1 = token_f1(&sa, &cand.author).max(token_f1(primary_sa, &cand.author));
    if primary_sa.len() >= 2 && cand.title.to_lowercase().contains(&primary_sa.to_lowercase()) {
        artist_f1 = artist_f1.max(0.6);
    }
    score += artist_f1 * 30.0;

    if source.duration_ms > 0.0 && cand.duration_ms > 0.0 {
        let diff_s = (source.duration_ms - cand.duration_ms).abs() / 1000.0;
        score += if diff_s <= 3.0 { 35.0 }
            else if diff_s <= 5.0 { 26.0 }
            else if diff_s <= 10.0 { 12.0 }
            else if diff_s <= 20.0 { -10.0 }
            else if diff_s <= 45.0 { -30.0 }
            else { -55.0 };
    }

    if cand.source == SearchSource::Ytmusic {
        score += 14.0;
    }
    let author_low = cand.author.to_lowercase();
    if author_low.contains("- topic") || author_low.contains("vevo") {
        score += 10.0;
    }

    let src_low = source.title.to_lowercase();
    let cand_blob = format!("{} {}", cand.title, cand.author).to_lowercase();
    for kw in VERSION_KEYWORDS {
        if cand_blob.contains(kw) && !src_low.contains(kw) {
            score -= 42.0;
        }
    }

    score += (4.0 - rank_idx as f64 * 0.6).max(0.0);
    score
}

fn parse_spotify_api_track(v: &serde_json::Value) -> Option<Track> {
    let id = v.get("id")?.as_str()?;
    let title = v.get("name")?.as_str()?.to_string();
    let author = v
        .get("artists")
        .and_then(|a| a.as_array())
        .map(|arr| arr.iter().filter_map(|x| x.get("name").and_then(|n| n.as_str())).collect::<Vec<_>>().join(", "))
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "Unknown Artist".into());
    let dur_ms = v.get("duration_ms").and_then(|x| x.as_f64()).unwrap_or(0.0);
    let art = v
        .pointer("/album/images/0/url")
        .and_then(|x| x.as_str())
        .map(str::to_string);
    let isrc = v
        .pointer("/external_ids/isrc")
        .and_then(|x| x.as_str())
        .map(str::to_string);
    let album = v.pointer("/album/name").and_then(|x| x.as_str()).map(str::to_string);
    Some(Track {
        queue_item_id: None,
        encoded: format!("spotify:{id}"),
        identifier: to_canonical_track_id(SearchSource::Spotify, id),
        title,
        author,
        duration_ms: dur_ms,
        is_stream: false,
        is_seekable: true,
        uri: Some(format!("https://open.spotify.com/track/{id}")),
        artwork_url: art,
        source: SearchSource::Spotify,
        isrc,
        album,
        artist_browse_id: None,
        local_path: None,
        requester: None,
        loudness_db: None,
        replay_gain_db: None,
    })
}
