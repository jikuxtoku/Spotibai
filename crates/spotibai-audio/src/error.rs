use thiserror::Error;

#[derive(Debug, Error)]
pub enum AudioError {
    #[error("Source error: {0}")]
    Source(#[from] spotibai_sources::SourceError),
    #[error("Decode error: {0}")]
    Decode(String),
    #[error("IO error: {0}")]
    Io(#[from] std::io::Error),
    #[error("WASAPI error: {0}")]
    Wasapi(String),
    #[error("No audio track found")]
    NoAudioTrack,
}

pub type AudioResult<T> = Result<T, AudioError>;
