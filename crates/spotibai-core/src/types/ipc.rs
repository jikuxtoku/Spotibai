use serde::{Deserialize, Serialize};
use super::player::{AudioFilterPreset, EqualizerBand, LoopMode, PlayerState, QueueState};
use super::settings::{
    AudioEngineStatus, BridgeSettings, EfficiencyMode, SpeedFxPrefs, ThemeMode, YtDlpSource,
};
use super::track::Track;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ListeningCommitRequest {
    pub play_session_id: String,
    pub track: Track,
    pub delta_listened_ms: f64,
    pub total_listened_ms: f64,
    pub counted_play: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlaybackSession {
    pub current_track: Option<Track>,
    pub position_ms: f64,
    pub upcoming: Vec<Track>,
    pub previous: Vec<Track>,
    #[serde(rename = "loop")]
    pub loop_mode: LoopMode,
    pub autoplay: bool,
    pub volume: u32,
    pub eq_preset: String,
    pub eq_bands: Vec<EqualizerBand>,
    pub active_filters: Vec<AudioFilterPreset>,
    pub speed_fx: SpeedFxPrefs,
    pub updated_at: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaCacheStats {
    pub cache_dir: String,
    pub total_used_bytes: u64,
    pub your_music_bytes: u64,
    pub cache_bytes: u64,
    pub audio_cache_bytes: u64,
    pub artwork_cache_bytes: u64,
    pub lyrics_cache_bytes: u64,
    pub free_disk_bytes: u64,
    pub total_disk_bytes: u64,
    pub max_cache_size_gb: Option<u32>,
    pub max_cache_size_bytes: Option<u64>,
    pub cached_track_count: u64,
    pub local_track_count: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CachedTrackEntry {
    #[serde(flatten)]
    pub track: Track,
    pub cache_key: String,
    pub size_bytes: u64,
    pub cached_at: String,
    pub last_accessed_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub codec: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct YtDlpCheckUpdateResponse {
    pub current_version: Option<String>,
    pub latest_version: Option<String>,
    pub update_available: bool,
    pub release_url: Option<String>,
    pub source: YtDlpSource,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct YtDlpUpdateResponse {
    pub updated: bool,
    pub previous_version: Option<String>,
    pub version: Option<String>,
    pub path: Option<String>,
    pub source: YtDlpSource,
    pub message: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SpotifyCredentialsResponse {
    pub configured: bool,
    pub mode: super::settings::SpotifyMode,
    pub client_id_preview: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum EngineStartupStage {
    #[serde(rename = "initializing-engine")]
    InitializingEngine,
    #[serde(rename = "loading-library")]
    LoadingLibrary,
    #[serde(rename = "restoring-session")]
    RestoringSession,
    #[serde(rename = "ready")]
    Ready,
    #[serde(rename = "offline")]
    Offline,
    #[serde(rename = "failed")]
    Failed,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EngineStartupChecks {
    pub db_ready: bool,
    pub innertube_ready: bool,
    pub yt_dlp_ready: bool,
    pub proxy_ready: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EngineStartupStatus {
    pub stage: EngineStartupStage,
    pub message: String,
    pub progress: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bridge_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub proxy_port: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub startup_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub checks: Option<EngineStartupChecks>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub audio_engine: Option<AudioEngineStatus>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum EfficiencyReason {
    #[serde(rename = "manual")]
    Manual,
    #[serde(rename = "battery")]
    Battery,
    #[serde(rename = "power-saver")]
    PowerSaver,
    #[serde(rename = "fullscreen-game")]
    FullscreenGame,
    #[serde(rename = "unfocused")]
    Unfocused,
    #[serde(rename = "inactive")]
    Inactive,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EfficiencyRuntimeState {
    pub mode: EfficiencyMode,
    pub active: bool,
    pub reason: EfficiencyReason,
    pub on_battery: bool,
    pub power_saver: bool,
    pub fullscreen_game: bool,
    pub window_focused: bool,
    pub window_visible: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MiniPlayerTrackSnapshot {
    pub identifier: String,
    pub title: String,
    pub author: String,
    pub artwork_url: Option<String>,
    pub duration_ms: f64,
    pub is_stream: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub uri: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MiniPlayerStateSnapshot {
    pub track: Option<MiniPlayerTrackSnapshot>,
    pub playing: bool,
    pub paused: bool,
    pub buffering: bool,
    pub status: String,
    pub position_ms: f64,
    pub duration_ms: f64,
    pub volume: u32,
    pub playback_rate: f32,
    pub updated_at: i64,
    pub theme: ThemeMode,
    pub performance_mode: bool,
    pub accent_light_edge: String,
    pub accent_dark_edge: String,
    pub bridge_url: String,
    pub bridge_token: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StateSnapshotPayload {
    pub player: PlayerState,
    pub queue: QueueState,
    pub settings: BridgeSettings,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ToastLevel {
    Info,
    Success,
    Warning,
    Error,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToastPayload {
    pub level: ToastLevel,
    pub message: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum LibraryUpdateKind {
    History,
    Favorites,
    Playlists,
    Local,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LibraryUpdatePayload {
    pub kind: LibraryUpdateKind,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioStreamMeta {
    pub codec: Option<String>,
    pub bitrate_kbps: Option<f64>,
    pub sample_rate: Option<u32>,
    pub itag: Option<i32>,
    pub loudness_db: Option<f64>,
    pub content_length: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioTelemetryFrame {
    pub position_ms: f64,
    pub duration_ms: f64,
    pub amplitude: f32,
    pub status: String,
    pub session_id: u64,
}
