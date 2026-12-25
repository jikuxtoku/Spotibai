use std::num::NonZeroUsize;
use std::sync::Arc;
use std::time::Duration;
use lru::LruCache;
use parking_lot::Mutex;
use regex::Regex;
use reqwest::Client;
use tokio::sync::broadcast;
use spotibai_core::{sanitize_artist_name, sanitize_track_title, LyricsLine, LyricsResult};
use spotibai_db::CacheRepo;
use crate::types::now_ms;

const MEM_CAP: usize = 250;
const MEM_HIT_TTL_MS: i64 = 30 * 60 * 1000;
const MEM_MISS_TTL_MS: i64 = 5 * 60 * 1000;
const DB_HIT_TTL_MS: i64 = 24 * 60 * 60 * 1000;
const DB_MISS_TTL_MS: i64 = 5 * 60 * 1000;

struct MemLyricsEntry {
    value: Option<LyricsResult>,
    expires_at_ms: i64,
}

#[derive(Clone)]
pub struct LyricsService {
    http: Client,
    cache_repo: CacheRepo,
    mem: Arc<Mutex<LruCache<String, MemLyricsEntry>>>,
    in_flight: Arc<Mutex<std::collections::HashMap<String, broadcast::Sender<Option<LyricsResult>>>>>,
}

impl LyricsService {
    pub fn new(http: Client, cache_repo: CacheRepo) -> Self {
        Self {
            http,
            cache_repo,
            mem: Arc::new(Mutex::new(LruCache::new(NonZeroUsize::new(MEM_CAP).unwrap()))),
            in_flight: Arc::new(Mutex::new(std::collections::HashMap::new())),
        }
    }

    pub async fn get_lyrics(
        &self,
        title: &str,
        artist: &str,
        duration_ms: Option<f64>,
    ) -> Option<LyricsResult> {
        let clean_title = sanitize_track_title(title, Some(artist));
        let clean_artist = sanitize_artist_name(artist);
        if clean_title.is_empty() {
            return None;
        }
        let dur_bucket = duration_ms
            .filter(|d| d.is_finite() && *d > 0.0)
            .map(|d| ((d / 5000.0).round() * 5.0) as u64)
            .unwrap_or(0);
        let key = format!(
            "{}::{}::{}",
            clean_title.to_lowercase(),
            clean_artist.to_lowercase(),
            dur_bucket
        );

        // 1. RAM LRU check
        if let Some(hit) = self.mem.lock().get(&key) {
            if hit.expires_at_ms > now_ms() {
                return hit.value.clone();
            }
        }
        // 2. SQLite cache check
        if let Ok(Some(cached)) = self.cache_repo.get::<Option<LyricsResult>>("lyrics", &key) {
            let ttl = if cached.is_some() { MEM_HIT_TTL_MS } else { MEM_MISS_TTL_MS };
            self.mem.lock().put(key, MemLyricsEntry { value: cached.clone(), expires_at_ms: now_ms() + ttl });
            return cached;
        }

        // 3. In-flight dedup (prevents duplicate 4-step cascades)
        let mut rx = {
            let mut map = self.in_flight.lock();
            if let Some(tx) = map.get(&key) {
                Some(tx.subscribe())
            } else {
                let (tx, _) = broadcast::channel(1);
                map.insert(key.clone(), tx);
                None
            }
        };
        if let Some(ref mut sub) = rx {
            return sub.recv().await.ok().flatten();
        }

        let res = self.fetch_cascade(&clean_title, &clean_artist, duration_ms).await;
        let mem_ttl = if res.is_some() { MEM_HIT_TTL_MS } else { MEM_MISS_TTL_MS };
        let db_ttl = if res.is_some() { DB_HIT_TTL_MS } else { DB_MISS_TTL_MS };
        self.mem.lock().put(key.clone(), MemLyricsEntry { value: res.clone(), expires_at_ms: now_ms() + mem_ttl });
        let _ = self.cache_repo.set("lyrics", &key, &res, db_ttl);

        if let Some(tx) = self.in_flight.lock().remove(&key) {
            let _ = tx.send(res.clone());
        }
        res
    }

    async fn fetch_cascade(
        &self,
        title: &str,
        artist: &str,
        duration_ms: Option<f64>,
    ) -> Option<LyricsResult> {
        let dur_sec = duration_ms.filter(|d| d.is_finite() && *d > 0.0).map(|d| (d / 1000.0).round() as i64);

        // Step 1: /api/get exact
        if let Some(r) = self.lrclib_get(title, artist, dur_sec).await {
            return Some(r);
        }
        // Step 2: split "Artist - Title"
        if let Some((a2, t2)) = title.split_once(" - ") {
            if let Some(r) = self.lrclib_get(t2.trim(), a2.trim(), dur_sec).await {
                return Some(r);
            }
        }
        // Step 3: /api/search artist + title
        if let Some(r) = self.lrclib_search(Some(artist), title, dur_sec).await {
            return Some(r);
        }
        // Step 4: /api/search title only
        self.lrclib_search(None, title, dur_sec).await
    }

    async fn lrclib_get(&self, title: &str, artist: &str, dur_sec: Option<i64>) -> Option<LyricsResult> {
        let mut url = url::Url::parse("https://lrclib.net/api/get").ok()?;
        {
            let mut q = url.query_pairs_mut();
            q.append_pair("track_name", title);
            q.append_pair("artist_name", artist);
            if let Some(s) = dur_sec {
                q.append_pair("duration", &s.to_string());
            }
        }
        let resp = self
            .http
            .get(url)
            .header("User-Agent", concat!("Spotibai/", env!("CARGO_PKG_VERSION"), " (Native-Rust)"))
            .timeout(Duration::from_secs(6))
            .send()
            .await
            .ok()?;
        if !resp.status().is_success() {
            return None;
        }
        let json: serde_json::Value = resp.json().await.ok()?;
        parse_lrclib_entry(&json)
    }

    async fn lrclib_search(&self, artist: Option<&str>, title: &str, dur_sec: Option<i64>) -> Option<LyricsResult> {
        let mut url = url::Url::parse("https://lrclib.net/api/search").ok()?;
        {
            let mut q = url.query_pairs_mut();
            q.append_pair("track_name", title);
            if let Some(a) = artist {
                if !a.is_empty() && a != "Unknown Artist" {
                    q.append_pair("artist_name", a);
                }
            }
        }
        let resp = self
            .http
            .get(url)
            .header("User-Agent", concat!("Spotibai/", env!("CARGO_PKG_VERSION"), " (Native-Rust)"))
            .timeout(Duration::from_secs(6))
            .send()
            .await
            .ok()?;
        if !resp.status().is_success() {
            return None;
        }
        let arr: Vec<serde_json::Value> = resp.json().await.ok()?;
        arr.iter()
            .filter_map(|v| {
                let parsed = parse_lrclib_entry(v)?;
                let dur_diff = match (dur_sec, parsed.duration_ms) {
                    (Some(want), Some(got)) => ((want * 1000) as f64 - got).abs(),
                    _ => 10_000.0,
                };
                let score = if parsed.synced { 1000.0 } else { 0.0 } - (dur_diff / 1000.0);
                Some((score, parsed))
            })
            .max_by(|a, b| a.0.total_cmp(&b.0))
            .map(|(_, p)| p)
    }
}

fn parse_lrclib_entry(v: &serde_json::Value) -> Option<LyricsResult> {
    let synced_raw = v.get("syncedLyrics").and_then(|x| x.as_str()).filter(|s| !s.trim().is_empty());
    let plain_raw = v.get("plainLyrics").and_then(|x| x.as_str()).filter(|s| !s.trim().is_empty());
    if synced_raw.is_none() && plain_raw.is_none() {
        return None;
    }
    let lines = synced_raw.map(parse_lrc).unwrap_or_default();
    let synced = !lines.is_empty();
    Some(LyricsResult {
        synced,
        lines,
        plain_lyrics: plain_raw.map(str::to_string),
        track_name: v.get("trackName").and_then(|x| x.as_str()).unwrap_or("").to_string(),
        artist_name: v.get("artistName").and_then(|x| x.as_str()).unwrap_or("").to_string(),
        album_name: v.get("albumName").and_then(|x| x.as_str()).map(str::to_string),
        duration_ms: v.get("duration").and_then(|x| x.as_f64()).map(|s| s * 1000.0),
        source: "lrclib".to_string(),
    })
}

pub fn parse_lrc(raw: &str) -> Vec<LyricsLine> {
    let ts_re = Regex::new(r"\[(\d{1,2}):(\d{2})(?:\.(\d{1,3}))?\]").unwrap();
    let mut lines = Vec::new();
    for line in raw.lines() {
        let mut timestamps = Vec::new();
        for caps in ts_re.captures_iter(line) {
            let m: f64 = caps[1].parse().unwrap_or(0.0);
            let s: f64 = caps[2].parse().unwrap_or(0.0);
            let frac_s = caps.get(3).map(|f| f.as_str()).unwrap_or("0");
            let ms: f64 = match frac_s.len() {
                1 => frac_s.parse::<f64>().unwrap_or(0.0) * 100.0,
                2 => frac_s.parse::<f64>().unwrap_or(0.0) * 10.0,
                _ => frac_s[..frac_s.len().min(3)].parse::<f64>().unwrap_or(0.0),
            };
            timestamps.push((m * 60.0 + s) * 1000.0 + ms);
        }
        let text = ts_re.replace_all(line, "").trim().to_string();
        if text.is_empty() {
            continue;
        }
        for time_ms in timestamps {
            lines.push(LyricsLine { time_ms, text: text.clone() });
        }
    }
    lines.sort_by(|a, b| a.time_ms.total_cmp(&b.time_ms));
    lines
}
