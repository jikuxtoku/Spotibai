use serde::{Deserialize, Serialize};
use super::settings::AudioEngineStatus;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum LogLevel {
    Debug,
    Info,
    Warn,
    Error,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LogEntry {
    pub id: u64,
    pub timestamp: String,
    pub level: LogLevel,
    pub scope: String,
    pub message: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CacheStats {
    pub lyrics_count: u64,
    pub search_count: u64,
    pub palette_count: u64,
    pub artwork_count: u64,
    pub total_bytes: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiagnosticsSnapshot {
    pub uptime_sec: f64,
    pub audio_engine: AudioEngineStatus,
    pub track_title: Option<String>,
    pub stream_codec: Option<String>,
    pub stream_bitrate_kbps: Option<f64>,
    pub state_version: u64,
    pub memory_mb: f64,
    pub cache_stats: CacheStats,
    pub recent_logs: Vec<LogEntry>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum DiagnosticStage {
    #[serde(rename = "resolve")]
    Resolve,
    #[serde(rename = "bridge")]
    Bridge,
    #[serde(rename = "demux")]
    Demux,
    #[serde(rename = "decode")]
    Decode,
    #[serde(rename = "audio-context")]
    AudioContext,
    #[serde(rename = "recovery")]
    Recovery,
    #[serde(rename = "crossfade")]
    Crossfade,
    #[serde(rename = "sink")]
    Sink,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClientDiagnosticEvent {
    pub stage: DiagnosticStage,
    #[serde(default = "default_warn")]
    pub level: LogLevel,
    pub message: String,
    #[serde(default)]
    pub playback_session_id: Option<u64>,
    #[serde(default)]
    pub http_status: Option<i32>,
    #[serde(default)]
    pub media_error_code: Option<i32>,
    #[serde(default)]
    pub codec: Option<String>,
    #[serde(default)]
    pub sample_rate: Option<u32>,
    #[serde(default)]
    pub position_ms: Option<f64>,
    #[serde(default)]
    pub buffered_ranges: Option<Vec<(f64, f64)>>,
    #[serde(default)]
    pub track_id: Option<String>,
    #[serde(default)]
    pub attempt: Option<u32>,
}

fn default_warn() -> LogLevel {
    LogLevel::Warn
}
