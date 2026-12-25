use std::collections::HashMap;
use chrono::Utc;
use serde::{Deserialize, Serialize};
use url::Url;

pub const DEFAULT_STREAM_TTL_MS: i64 = 25 * 60 * 1000;
pub const STREAM_EXPIRY_SAFETY_BUFFER_MS: i64 = 15 * 60 * 1000;
pub const STREAM_MIN_TTL_MS: i64 = 60 * 1000;
pub const MAX_MEM_STREAM_CACHE: usize = 200;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AudioPrefer {
    Opus,
    Aac,
}

impl Default for AudioPrefer {
    fn default() -> Self {
        Self::Opus
    }
}

impl AudioPrefer {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Opus => "opus",
            Self::Aac => "aac",
        }
    }
}

#[derive(Debug, Clone)]
pub struct ResolvedAudioStream {
    pub url: String,
    pub mime_type: String,
    pub codec: String,
    pub bitrate_kbps: Option<f64>,
    pub sample_rate: Option<u32>,
    pub itag: Option<i32>,
    pub content_length: Option<u64>,
    pub loudness_db: Option<f64>,
    pub is_hls: bool,
    pub is_direct_file: bool,
    pub capped_at_1mib: bool,
    pub provider: String, // "youtubei-fast", "soundcloud", "yt-dlp", "local", "direct"
    pub headers: HashMap<String, String>,
    pub expires_at_ms: i64,
}

/// Computes a safe cache expiration timestamp (`upstream_exp - 15m`, min `60s`, fallback `25m`).
pub fn compute_safe_stream_expiry(stream_url: &str, now_ms: i64) -> i64 {
    if let Ok(parsed) = Url::parse(stream_url) {
        for (k, v) in parsed.query_pairs() {
            if matches!(k.as_ref(), "expire" | "expires" | "exp" | "Expires") {
                if let Ok(unix_sec) = v.parse::<i64>() {
                    if unix_sec > 1_000_000_000 {
                        let upstream_ms = unix_sec * 1000;
                        return (upstream_ms - STREAM_EXPIRY_SAFETY_BUFFER_MS)
                            .max(now_ms + STREAM_MIN_TTL_MS);
                    }
                }
            }
        }
    }
    now_ms + DEFAULT_STREAM_TTL_MS
}

pub fn now_ms() -> i64 {
    Utc::now().timestamp_millis()
}

pub fn make_encoded_token(identifier: &str, source: &str) -> String {
    format!("{source}:{identifier}")
}
