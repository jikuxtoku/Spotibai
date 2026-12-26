use serde::{Deserialize, Serialize};
use super::player::DEFAULT_VOLUME;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AudioEngineState {
    Ready,
    Fallback,
    Offline,
    Initializing,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum YtDlpSource {
    User,
    Bundled,
    Path,
    Missing,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SpotifyMode {
    Oauth,
    Public,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioEngineStatus {
    pub state: AudioEngineState,
    pub primary_engine: String, // always "youtubei"
    pub innertube_ready: bool,
    pub yt_dlp_ready: bool,
    pub yt_dlp_version: Option<String>,
    pub yt_dlp_source: YtDlpSource,
    pub yt_dlp_path: Option<String>,
    pub soundcloud_ready: bool,
    pub spotify_mode: SpotifyMode,
    pub proxy_port: Option<u16>,
    pub active_yt_dlp_processes: usize,
}

impl AudioEngineStatus {
    pub fn initializing() -> Self {
        Self {
            state: AudioEngineState::Initializing,
            primary_engine: "youtubei".to_string(),
            innertube_ready: false,
            yt_dlp_ready: false,
            yt_dlp_version: None,
            yt_dlp_source: YtDlpSource::Missing,
            yt_dlp_path: None,
            soundcloud_ready: false,
            spotify_mode: SpotifyMode::Public,
            proxy_port: None,
            active_yt_dlp_processes: 0,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum ThemeMode {
    #[serde(rename = "light")]
    Light,
    #[serde(rename = "dark")]
    Dark,
    #[serde(rename = "glass-light")]
    GlassLight,
    #[serde(rename = "glass-dark")]
    GlassDark,
}

impl Default for ThemeMode {
    fn default() -> Self {
        Self::GlassDark
    }
}

impl ThemeMode {
    pub fn is_dark(&self) -> bool {
        matches!(self, Self::Dark | Self::GlassDark)
    }

    pub fn is_glass(&self) -> bool {
        matches!(self, Self::GlassLight | Self::GlassDark)
    }

    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Light => "light",
            Self::Dark => "dark",
            Self::GlassLight => "glass-light",
            Self::GlassDark => "glass-dark",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum EfficiencyMode {
    Off,
    On,
    Auto,
}

impl Default for EfficiencyMode {
    fn default() -> Self {
        Self::Auto
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum TexturePreset {
    #[serde(rename = "none")]
    None,
    #[serde(rename = "film-grain")]
    FilmGrain,
    #[serde(rename = "paper")]
    Paper,
    #[serde(rename = "brushed-metal")]
    BrushedMetal,
    #[serde(rename = "frosted-glass")]
    FrostedGlass,
    #[serde(rename = "noise-gradient")]
    NoiseGradient,
    #[serde(rename = "fabric")]
    Fabric,
    #[serde(rename = "topographic")]
    Topographic,
}

impl Default for TexturePreset {
    fn default() -> Self {
        Self::None
    }
}

impl TexturePreset {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::None => "none",
            Self::FilmGrain => "film-grain",
            Self::Paper => "paper",
            Self::BrushedMetal => "brushed-metal",
            Self::FrostedGlass => "frosted-glass",
            Self::NoiseGradient => "noise-gradient",
            Self::Fabric => "fabric",
            Self::Topographic => "topographic",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "none" => Some(Self::None),
            "film-grain" => Some(Self::FilmGrain),
            "paper" => Some(Self::Paper),
            "brushed-metal" => Some(Self::BrushedMetal),
            "frosted-glass" => Some(Self::FrostedGlass),
            "noise-gradient" => Some(Self::NoiseGradient),
            "fabric" => Some(Self::Fabric),
            "topographic" => Some(Self::Topographic),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtractedPalette {
    pub accent: String,
    pub accent_strong: String,
    pub surface_tint: String,
    pub text_primary: String,
    pub text_muted: String,
    pub contrast_ratio: f64,
    pub is_dark: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CustomBackgroundConfig {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default)]
    pub image_file_name: Option<String>,
    #[serde(default = "fifty")]
    pub position_x: f64,
    #[serde(default = "fifty")]
    pub position_y: f64,
    #[serde(default = "hundred")]
    pub zoom: f64,
    #[serde(default)]
    pub blur_px: f64,
    #[serde(default = "thirty_five")]
    pub dim_percent: f64,
    #[serde(default = "default_true")]
    pub auto_color_sync: bool,
    #[serde(default)]
    pub accent_override: Option<String>,
    #[serde(default)]
    pub surface_override: Option<String>,
    #[serde(default)]
    pub text_override: Option<String>,
    #[serde(default)]
    pub extracted_palette: Option<ExtractedPalette>,
}

fn fifty() -> f64 { 50.0 }
fn hundred() -> f64 { 100.0 }
fn thirty_five() -> f64 { 35.0 }
fn default_true() -> bool { true }
fn default_u32_88() -> u32 { 88 }
fn default_u32_12() -> u32 { 12 }
fn default_u32_65() -> u32 { 65 }
fn default_u32_35() -> u32 { 35 }
fn default_u32_4() -> u32 { 4 }
fn default_cache_gb() -> Option<u32> { Some(3) }
fn unit_f32() -> f32 { 1.0 }

impl Default for CustomBackgroundConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            image_file_name: None,
            position_x: 50.0,
            position_y: 50.0,
            zoom: 100.0,
            blur_px: 0.0,
            dim_percent: 35.0,
            auto_color_sync: true,
            accent_override: None,
            surface_override: None,
            text_override: None,
            extracted_palette: None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum LoudnessMode {
    Quiet,
    Normal,
    Loud,
}

impl Default for LoudnessMode {
    fn default() -> Self {
        Self::Normal
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DoubleClickTrackAction {
    Play,
    Queue,
}

impl Default for DoubleClickTrackAction {
    fn default() -> Self {
        Self::Play
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum StartupPlaybackContext {
    Resume,
    Empty,
}

impl Default for StartupPlaybackContext {
    fn default() -> Self {
        Self::Resume
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SpeedFxPrefs {
    #[serde(default = "unit_f32")]
    pub speed: f32,
    #[serde(default)]
    pub pitch_semitones: f32,
    #[serde(default)]
    pub link_speed_to_pitch: bool,
    #[serde(default = "default_true")]
    pub keep_across_tracks: bool,
    #[serde(default)]
    pub reverb_enabled: bool,
}

impl Default for SpeedFxPrefs {
    fn default() -> Self {
        Self {
            speed: 1.0,
            pitch_semitones: 0.0,
            link_speed_to_pitch: false,
            keep_across_tracks: true,
            reverb_enabled: false,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HotkeysConfig {
    #[serde(default = "default_hk_play")]
    pub play_pause: String,
    #[serde(default = "default_hk_next")]
    pub next: String,
    #[serde(default = "default_hk_prev")]
    pub previous: String,
    #[serde(default = "default_hk_stop")]
    pub stop: String,
    #[serde(default = "default_hk_mini")]
    pub mini_player: String,
}

fn default_hk_play() -> String { "MediaPlayPause".to_string() }
fn default_hk_next() -> String { "MediaNextTrack".to_string() }
fn default_hk_prev() -> String { "MediaPreviousTrack".to_string() }
fn default_hk_stop() -> String { "MediaStop".to_string() }
fn default_hk_mini() -> String { "CommandOrControl+Shift+M".to_string() }

impl Default for HotkeysConfig {
    fn default() -> Self {
        Self {
            play_pause: default_hk_play(),
            next: default_hk_next(),
            previous: default_hk_prev(),
            stop: default_hk_stop(),
            mini_player: default_hk_mini(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BridgeSettings {
    pub bridge_port: u16,
    pub music_dir: String,
    pub default_volume: u32,
    #[serde(default = "default_true")]
    pub audio_engine_ready: bool,
    #[serde(default)]
    pub spotify_configured: bool,
    #[serde(default)]
    pub loudness_normalization: bool,
    #[serde(default)]
    pub loudness_mode: LoudnessMode,
    #[serde(default = "default_true")]
    pub smooth_volume_ramp: bool,
    #[serde(default)]
    pub lan_remote_enabled: bool,
}

impl Default for BridgeSettings {
    fn default() -> Self {
        Self {
            bridge_port: 4789,
            music_dir: String::new(),
            default_volume: DEFAULT_VOLUME,
            audio_engine_ready: true,
            spotify_configured: false,
            loudness_normalization: false,
            loudness_mode: LoudnessMode::Normal,
            smooth_volume_ramp: true,
            lan_remote_enabled: false,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DiscordRpcActivityType {
    Listening,
    Playing,
}

impl Default for DiscordRpcActivityType {
    fn default() -> Self {
        Self::Listening
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum DiscordRpcStatusState {
    Connected,
    DiscordNotRunning,
    MissingClientId,
    Disabled,
    Error,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscordRpcStatus {
    pub state: DiscordRpcStatusState,
    pub client_id_configured: bool,
    pub pipe_index: Option<u8>,
    pub last_error: Option<String>,
    pub active_track_title: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopPreferences {
    pub bridge_url: String,
    pub bridge_token: String,
    #[serde(default)]
    pub theme: ThemeMode,
    #[serde(default = "default_u32_88")]
    pub window_opacity: u32,
    #[serde(default = "default_u32_12")]
    pub blur_intensity: u32,
    #[serde(default = "default_true")]
    pub dynamic_tint_enabled: bool,
    #[serde(default = "default_u32_65")]
    pub dynamic_tint_intensity: u32,
    #[serde(default)]
    pub texture_preset: TexturePreset,
    #[serde(default = "default_u32_35")]
    pub texture_intensity: u32,
    #[serde(default)]
    pub custom_background: CustomBackgroundConfig,
    #[serde(default)]
    pub performance_mode: bool,
    #[serde(default)]
    pub efficiency_mode: EfficiencyMode,
    #[serde(default)]
    pub minimize_to_tray: bool,
    #[serde(default)]
    pub start_minimized: bool,
    #[serde(default)]
    pub keep_backend_running: bool,
    #[serde(default)]
    pub always_show_profile_picker: bool,
    #[serde(default)]
    pub crossfade_enabled: bool,
    #[serde(default = "default_u32_4")]
    pub crossfade_duration_sec: u32,
    #[serde(default = "default_output_id")]
    pub audio_output_device_id: String,
    #[serde(default)]
    pub loudness_normalization: bool,
    #[serde(default)]
    pub loudness_mode: LoudnessMode,
    #[serde(default = "default_true")]
    pub autoplay_enabled: bool,
    #[serde(default)]
    pub double_click_action: DoubleClickTrackAction,
    #[serde(default)]
    pub startup_playback_context: StartupPlaybackContext,
    #[serde(default)]
    pub pause_on_device_change: bool,
    #[serde(default = "default_true")]
    pub auto_gaming_mode: bool,
    #[serde(default = "default_cache_gb")]
    pub max_cache_size_gb: Option<u32>,
    #[serde(default)]
    pub show_cached_in_library: bool,
    #[serde(default)]
    pub speed_fx: SpeedFxPrefs,
    #[serde(default = "default_true")]
    pub global_media_keys_enabled: bool,
    #[serde(default)]
    pub hotkeys: HotkeysConfig,
    #[serde(default = "default_true")]
    pub discord_rpc_enabled: bool,
    #[serde(default)]
    pub discord_rpc_activity_type: DiscordRpcActivityType,
    #[serde(default = "default_true")]
    pub discord_rpc_show_timestamps: bool,
    #[serde(default)]
    pub discord_rpc_hide_when_paused: bool,
    #[serde(default)]
    pub discord_rpc_show_source_button: bool,
    #[serde(default)]
    pub discord_rpc_client_id: Option<String>,
}

fn default_output_id() -> String { "default".to_string() }

impl Default for DesktopPreferences {
    fn default() -> Self {
        Self {
            bridge_url: "http://spotibai.localhost".to_string(),
            bridge_token: String::new(),
            theme: ThemeMode::GlassDark,
            window_opacity: 88,
            blur_intensity: 12,
            dynamic_tint_enabled: true,
            dynamic_tint_intensity: 65,
            texture_preset: TexturePreset::None,
            texture_intensity: 35,
            custom_background: CustomBackgroundConfig::default(),
            performance_mode: false,
            efficiency_mode: EfficiencyMode::Auto,
            minimize_to_tray: false,
            start_minimized: false,
            keep_backend_running: false,
            always_show_profile_picker: false,
            crossfade_enabled: false,
            crossfade_duration_sec: 4,
            audio_output_device_id: "default".to_string(),
            loudness_normalization: false,
            loudness_mode: LoudnessMode::Normal,
            autoplay_enabled: true,
            double_click_action: DoubleClickTrackAction::Play,
            startup_playback_context: StartupPlaybackContext::Resume,
            pause_on_device_change: false,
            auto_gaming_mode: true,
            max_cache_size_gb: Some(3),
            show_cached_in_library: false,
            speed_fx: SpeedFxPrefs::default(),
            global_media_keys_enabled: true,
            hotkeys: HotkeysConfig::default(),
            discord_rpc_enabled: true,
            discord_rpc_activity_type: DiscordRpcActivityType::Listening,
            discord_rpc_show_timestamps: true,
            discord_rpc_hide_when_paused: false,
            discord_rpc_show_source_button: false,
            discord_rpc_client_id: None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HealthStatus {
    pub ok: bool,
    pub service: String, // "kaijin"
    pub version: String,
    pub engine_ready: bool,
    pub audio_engine: AudioEngineStatus,
    pub authenticated: bool,
}
