use serde::{Deserialize, Serialize};
use super::player::DEFAULT_VOLUME;
use super::settings::{
    CustomBackgroundConfig, DoubleClickTrackAction, LoudnessMode, SpeedFxPrefs,
    StartupPlaybackContext, TexturePreset, ThemeMode,
};

pub const DEFAULT_PROFILE_ID: &str = "default";

pub const PROFILE_AVATAR_COLORS: &[&str] = &[
    "#38BDF8", "#818CF8", "#F472B6", "#34D399", "#FBBF24", "#FB7185", "#A78BFA", "#2DD4BF",
];

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProfileSummaryCounts {
    #[serde(default)]
    pub playlists_count: u64,
    #[serde(default)]
    pub favorites_count: u64,
    #[serde(default)]
    pub total_plays: u64,
    #[serde(default)]
    pub total_duration_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Profile {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub avatar_path: Option<String>,
    #[serde(default = "default_avatar_color")]
    pub avatar_color: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub avatar_data_url: Option<String>,
    pub created_at: String,
    pub last_used_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stats: Option<ProfileSummaryCounts>,
}

fn default_avatar_color() -> String {
    PROFILE_AVATAR_COLORS[0].to_string()
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateProfileRequest {
    pub name: String,
    #[serde(default)]
    pub avatar_color: Option<String>,
    #[serde(default)]
    pub avatar_data_url: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateProfileRequest {
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub avatar_color: Option<String>,
    #[serde(default)]
    pub avatar_data_url: Option<String>,
    #[serde(default)]
    pub remove_avatar: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProfilePreferences {
    #[serde(default)]
    pub theme: ThemeMode,
    #[serde(default = "def_88")]
    pub window_opacity: u32,
    #[serde(default = "def_12")]
    pub blur_intensity: u32,
    #[serde(default = "def_true")]
    pub dynamic_tint_enabled: bool,
    #[serde(default = "def_65")]
    pub dynamic_tint_intensity: u32,
    #[serde(default)]
    pub texture_preset: TexturePreset,
    #[serde(default = "def_35")]
    pub texture_intensity: u32,
    #[serde(default)]
    pub custom_background: CustomBackgroundConfig,
    #[serde(default)]
    pub crossfade_enabled: bool,
    #[serde(default = "def_4")]
    pub crossfade_duration_sec: u32,
    #[serde(default)]
    pub loudness_normalization: bool,
    #[serde(default)]
    pub loudness_mode: LoudnessMode,
    #[serde(default = "def_true")]
    pub autoplay_enabled: bool,
    #[serde(default)]
    pub double_click_action: DoubleClickTrackAction,
    #[serde(default)]
    pub startup_playback_context: StartupPlaybackContext,
    #[serde(default)]
    pub pause_on_device_change: bool,
    #[serde(default)]
    pub speed_fx: SpeedFxPrefs,
    #[serde(default = "def_vol")]
    pub default_volume: u32,
    #[serde(default = "def_true")]
    pub smooth_volume_ramp: bool,
}

fn def_88() -> u32 { 88 }
fn def_12() -> u32 { 12 }
fn def_65() -> u32 { 65 }
fn def_35() -> u32 { 35 }
fn def_4() -> u32 { 4 }
fn def_vol() -> u32 { DEFAULT_VOLUME }
fn def_true() -> bool { true }

impl Default for ProfilePreferences {
    fn default() -> Self {
        Self {
            theme: ThemeMode::GlassDark,
            window_opacity: 88,
            blur_intensity: 12,
            dynamic_tint_enabled: true,
            dynamic_tint_intensity: 65,
            texture_preset: TexturePreset::None,
            texture_intensity: 35,
            custom_background: CustomBackgroundConfig::default(),
            crossfade_enabled: false,
            crossfade_duration_sec: 4,
            loudness_normalization: false,
            loudness_mode: LoudnessMode::Normal,
            autoplay_enabled: true,
            double_click_action: DoubleClickTrackAction::Play,
            startup_playback_context: StartupPlaybackContext::Resume,
            pause_on_device_change: false,
            speed_fx: SpeedFxPrefs::default(),
            default_volume: DEFAULT_VOLUME,
            smooth_volume_ramp: true,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchHistoryItem {
    pub id: i64,
    pub query: String,
    #[serde(default = "def_all")]
    pub source: String,
    pub searched_at: String,
}

fn def_all() -> String { "all".to_string() }

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProfilesListResponse {
    pub profiles: Vec<Profile>,
    pub active_profile_id: String,
}
