use serde::{Deserialize, Serialize};
use chrono::Utc;
use super::track::Track;

pub const DEFAULT_VOLUME: u32 = 80;
pub const MIN_VOLUME: u32 = 0;
pub const MAX_VOLUME: u32 = 150;

pub const EQ_BAND_COUNT: usize = 15;
pub const EQ_GAIN_MIN: f32 = -0.25;
pub const EQ_GAIN_MAX: f32 = 1.0;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PlaybackStatus {
    Idle,
    Loading,
    Buffering,
    Playing,
    Paused,
    Ended,
    Error,
}

impl Default for PlaybackStatus {
    fn default() -> Self {
        Self::Idle
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum LoopMode {
    Off,
    Track,
    Queue,
}

impl Default for LoopMode {
    fn default() -> Self {
        Self::Off
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EqualizerBand {
    pub band: u8,
    pub gain: f32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AudioFilterPreset {
    Nightcore,
    Slowed,
    #[serde(rename = "8d")]
    EightD,
    Karaoke,
    Vaporwave,
}

impl AudioFilterPreset {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Nightcore => "nightcore",
            Self::Slowed => "slowed",
            Self::EightD => "8d",
            Self::Karaoke => "karaoke",
            Self::Vaporwave => "vaporwave",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "nightcore" => Some(Self::Nightcore),
            "slowed" => Some(Self::Slowed),
            "8d" => Some(Self::EightD),
            "karaoke" => Some(Self::Karaoke),
            "vaporwave" => Some(Self::Vaporwave),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EqPresetRecord {
    pub name: String,
    pub is_builtin: bool,
    pub bands: Vec<EqualizerBand>,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TimescaleState {
    #[serde(default = "unit_f32")]
    pub speed: f32,
    #[serde(default = "unit_f32")]
    pub pitch: f32,
    #[serde(default = "unit_f32")]
    pub rate: f32,
}

fn unit_f32() -> f32 {
    1.0
}

impl Default for TimescaleState {
    fn default() -> Self {
        Self {
            speed: 1.0,
            pitch: 1.0,
            rate: 1.0,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioFiltersState {
    pub active_presets: Vec<AudioFilterPreset>,
    pub eq_preset: String,
    pub eq_bands: Vec<EqualizerBand>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub timescale: Option<TimescaleState>,
}

impl Default for AudioFiltersState {
    fn default() -> Self {
        Self {
            active_presets: Vec::new(),
            eq_preset: "flat".to_string(),
            eq_bands: (0..EQ_BAND_COUNT as u8)
                .map(|band| EqualizerBand { band, gain: 0.0 })
                .collect(),
            timescale: None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QueueState {
    pub current: Option<Track>,
    pub upcoming: Vec<Track>,
    pub previous: Vec<Track>,
    pub total_duration_ms: f64,
    #[serde(default)]
    pub state_version: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlayerState {
    #[serde(default)]
    pub status: PlaybackStatus,
    #[serde(default)]
    pub error_message: Option<String>,
    pub connected: bool,
    pub playing: bool,
    pub paused: bool,
    #[serde(default)]
    pub buffering: bool,
    pub position_ms: f64,
    pub duration_ms: f64,
    pub timestamp: i64,
    pub volume: u32,
    #[serde(rename = "loop")]
    pub loop_mode: LoopMode,
    pub autoplay: bool,
    pub filters: AudioFiltersState,
    pub current_track: Option<Track>,
    pub is_favorited: bool,
    pub queue_length: usize,
    pub ping_ms: f64,
    #[serde(default)]
    pub state_version: u64,
    #[serde(default)]
    pub loudness_normalization: bool,
    #[serde(default)]
    pub track_volume_override: Option<u32>,
    #[serde(default)]
    pub stream_codec: Option<String>,
    #[serde(default)]
    pub stream_bitrate_kbps: Option<f64>,
}

// Note: `loop_mode` in TS JSON schema is named `loop`. Fix via serde rename!
pub fn create_empty_queue_state() -> QueueState {
    QueueState {
        current: None,
        upcoming: Vec::new(),
        previous: Vec::new(),
        total_duration_ms: 0.0,
        state_version: 0,
    }
}

pub fn create_empty_player_state() -> PlayerState {
    PlayerState {
        status: PlaybackStatus::Idle,
        error_message: None,
        connected: true,
        playing: false,
        paused: false,
        buffering: false,
        position_ms: 0.0,
        duration_ms: 0.0,
        timestamp: Utc::now().timestamp_millis(),
        volume: DEFAULT_VOLUME,
        loop_mode: LoopMode::Off,
        autoplay: true,
        filters: AudioFiltersState::default(),
        current_track: None,
        is_favorited: false,
        queue_length: 0,
        ping_ms: 0.0,
        state_version: 0,
        loudness_normalization: false,
        track_volume_override: None,
        stream_codec: None,
        stream_bitrate_kbps: None,
    }
}
