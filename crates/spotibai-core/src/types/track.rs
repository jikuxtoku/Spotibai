use serde::{Deserialize, Serialize};
use std::collections::HashMap;

pub const LOCAL_AUDIO_EXTS: &[&str] = &[".mp3", ".flac", ".wav", ".ogg"];
pub const LOCAL_AUDIO_FORMATS: &[&str] = &["mp3", "flac", "wav", "ogg"];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SearchSource {
    Youtube,
    Ytmusic,
    Spotify,
    Soundcloud,
    Bandcamp,
    Local,
    Url,
}

impl SearchSource {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Youtube => "youtube",
            Self::Ytmusic => "ytmusic",
            Self::Spotify => "spotify",
            Self::Soundcloud => "soundcloud",
            Self::Bandcamp => "bandcamp",
            Self::Local => "local",
            Self::Url => "url",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SearchFilterSource {
    All,
    Youtube,
    Ytmusic,
    Spotify,
    Soundcloud,
    Bandcamp,
    Local,
    Url,
}

impl Default for SearchFilterSource {
    fn default() -> Self {
        Self::All
    }
}

impl SearchFilterSource {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::All => "all",
            Self::Youtube => "youtube",
            Self::Ytmusic => "ytmusic",
            Self::Spotify => "spotify",
            Self::Soundcloud => "soundcloud",
            Self::Bandcamp => "bandcamp",
            Self::Local => "local",
            Self::Url => "url",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum RequesterOrigin {
    #[serde(rename = "app")]
    App,
    #[serde(rename = "re-zero")]
    ReZero,
    #[serde(rename = "autoplay")]
    Autoplay,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Requester {
    pub id: String,
    pub username: String,
    pub display_name: String,
    pub avatar_url: Option<String>,
    pub origin: RequesterOrigin,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Track {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub queue_item_id: Option<String>,
    #[serde(default)]
    pub encoded: String,
    pub identifier: String,
    pub title: String,
    pub author: String,
    #[serde(default)]
    pub duration_ms: f64,
    #[serde(default)]
    pub is_stream: bool,
    #[serde(default)]
    pub is_seekable: bool,
    #[serde(default)]
    pub uri: Option<String>,
    #[serde(default)]
    pub artwork_url: Option<String>,
    pub source: SearchSource,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub isrc: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub album: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub artist_browse_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub local_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub requester: Option<Requester>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub loudness_db: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub replay_gain_db: Option<f64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum LocalAudioFormat {
    Mp3,
    Flac,
    Wav,
    Ogg,
}

impl LocalAudioFormat {
    pub fn from_extension(ext: &str) -> Option<Self> {
        match ext.trim_start_matches('.').to_ascii_lowercase().as_str() {
            "mp3" => Some(Self::Mp3),
            "flac" => Some(Self::Flac),
            "wav" => Some(Self::Wav),
            "ogg" => Some(Self::Ogg),
            _ => None,
        }
    }

    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Mp3 => "mp3",
            Self::Flac => "flac",
            Self::Wav => "wav",
            Self::Ogg => "ogg",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalAudioFile {
    pub id: String,
    pub filename: String,
    pub relative_path: String,
    pub title: String,
    pub artist: String,
    pub album: Option<String>,
    pub duration_ms: f64,
    pub format: LocalAudioFormat,
    pub size_bytes: u64,
    pub artwork_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub loudness_db: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub replay_gain_db: Option<f64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SearchLoadType {
    Track,
    Playlist,
    Search,
    Empty,
    Error,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchResult {
    pub source: SearchFilterSource,
    pub load_type: SearchLoadType,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub playlist_name: Option<String>,
    pub tracks: Vec<Track>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub provider_errors: Option<HashMap<String, String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub needs_spotify_auth: Option<bool>,
}
