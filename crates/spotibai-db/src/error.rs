use thiserror::Error;

#[derive(Debug, Error)]
pub enum DbError {
    #[error("SQLite error: {0}")]
    Sqlite(#[from] rusqlite::Error),
    #[error("JSON error: {0}")]
    Json(#[from] serde_json::Error),
    #[error("IO error: {0}")]
    Io(#[from] std::io::Error),
    #[error("{code}: {message}")]
    Domain {
        code: &'static str,
        status: u16,
        message: String,
    },
    #[error("Integrity check failed: {0}")]
    Integrity(String),
}

impl DbError {
    pub fn not_found(code: &'static str, msg: impl Into<String>) -> Self {
        Self::Domain { code, status: 404, message: msg.into() }
    }
    pub fn conflict(code: &'static str, msg: impl Into<String>) -> Self {
        Self::Domain { code, status: 409, message: msg.into() }
    }
    pub fn forbidden(code: &'static str, msg: impl Into<String>) -> Self {
        Self::Domain { code, status: 403, message: msg.into() }
    }
    pub fn bad_request(code: &'static str, msg: impl Into<String>) -> Self {
        Self::Domain { code, status: 400, message: msg.into() }
    }
}

pub type DbResult<T> = Result<T, DbError>;
