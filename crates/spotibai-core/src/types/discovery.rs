use serde::{Deserialize, Serialize};
use super::track::Track;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DailyMix {
    pub date_key: String,
    pub generated_at: String,
    pub subtitle: String,
    pub seed_artists: Vec<String>,
    pub tracks: Vec<Track>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BecauseYouListened {
    pub seed_title: String,
    pub seed_author: String,
    pub seed_artwork_url: Option<String>,
    pub tracks: Vec<Track>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscoveryHomeResponse {
    pub daily_mix: DailyMix,
    pub because_you_listened: Option<BecauseYouListened>,
    pub rediscover: Vec<Track>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ArtistSortKey {
    Popularity,
    Views,
    UserPlays,
    ReleaseDate,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArtistTrackItem {
    pub track: Track,
    pub view_count: Option<f64>,
    pub user_plays: u64,
    pub published_label: Option<String>,
    pub published_days_ago: Option<f64>,
    pub popularity_score: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArtistRelease {
    pub id: String,
    pub title: String,
    pub subtitle: Option<String>,
    pub artwork_url: Option<String>,
    pub url: Option<String>,
    pub track_count: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArtistProfile {
    pub artist_name: String,
    pub sanitized_name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub browse_id: Option<String>,
    pub image_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub banner_url: Option<String>,
    pub subscriber_text: Option<String>,
    pub total_user_plays: u64,
    pub available_sorts: Vec<ArtistSortKey>,
    pub ranking_formula: String,
    pub tracks: Vec<ArtistTrackItem>,
    pub releases: Vec<ArtistRelease>,
    pub cached_at: String,
}
