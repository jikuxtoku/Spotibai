use serde::{Deserialize, Serialize};
use super::track::Track;

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteStatus {
    pub enabled: bool,
    pub lan_ip: Option<String>,
    pub lan_url: Option<String>,
    pub pair_code: Option<String>,
    pub pair_url: Option<String>,
    pub qr_data_url: Option<String>,
    pub connected_clients: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum QueuePlayMode {
    Now,
    Next,
    End,
}

impl Default for QueuePlayMode {
    fn default() -> Self {
        Self::End
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RemoteAction {
    Toggle,
    Skip,
    Previous,
    Stop,
    Loop,
    Shuffle,
    Volume,
    Seek,
    Play,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteCommandPayload {
    pub action: RemoteAction,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub volume: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub position_ms: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub track: Option<Track>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tracks: Option<Vec<Track>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mode: Option<QueuePlayMode>,
}
