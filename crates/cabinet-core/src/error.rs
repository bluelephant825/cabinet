use serde::{Deserialize, Serialize};
use thiserror::Error;
use utoipa::ToSchema;

#[derive(Debug, Error)]
pub enum CoreError {
    #[error("path traversal or escape outside data directory: {0}")]
    PathTraversal(String),

    #[error("invalid path: {0}")]
    InvalidPath(String),

    #[error("not found: {0}")]
    NotFound(String),

    #[error("conflict: {0}")]
    Conflict(String),

    #[error("unauthorized")]
    Unauthorized,

    #[error("io error: {0}")]
    Io(#[from] std::io::Error),

    #[error("sqlite error: {0}")]
    Sqlite(#[from] rusqlite::Error),

    #[error("watcher error: {0}")]
    Watcher(String),

    #[error("internal error: {0}")]
    Internal(String),
}

pub type CoreResult<T> = Result<T, CoreError>;

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ApiErrorBody {
    pub error: String,
    pub code: String,
}

impl CoreError {
    pub fn code(&self) -> &'static str {
        match self {
            CoreError::PathTraversal(_) => "path_traversal",
            CoreError::InvalidPath(_) => "invalid_path",
            CoreError::NotFound(_) => "not_found",
            CoreError::Conflict(_) => "conflict",
            CoreError::Unauthorized => "unauthorized",
            CoreError::Io(_) => "io_error",
            CoreError::Sqlite(_) => "sqlite_error",
            CoreError::Watcher(_) => "watcher_error",
            CoreError::Internal(_) => "internal_error",
        }
    }

    pub fn to_body(&self) -> ApiErrorBody {
        ApiErrorBody {
            error: self.to_string(),
            code: self.code().to_string(),
        }
    }
}
