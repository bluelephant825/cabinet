use std::sync::{Arc, OnceLock};

use tokio::sync::Semaphore;

use cabinet_core::error::CoreError;
use cabinet_core::search::{SearchEngine, SearchResponse, SearchScope};

use crate::ApiError;

/// Bounds concurrent SQLite/FTS5 blocking search tasks so async handlers stay
/// responsive and cancelled callers drop before queuing blocking work.
const MAX_CONCURRENT_SEARCHES: usize = 4;

fn search_semaphore() -> &'static Arc<Semaphore> {
    static SEM: OnceLock<Arc<Semaphore>> = OnceLock::new();
    SEM.get_or_init(|| Arc::new(Semaphore::new(MAX_CONCURRENT_SEARCHES)))
}

/// Shared bounded blocking search path for `/api/search` and `/v1/search`.
/// Callers MUST enforce authentication before invoking this helper.
pub async fn execute_bounded_search(
    search: SearchEngine,
    query: String,
    scope: SearchScope,
    limit: usize,
    cabinet: Option<String>,
    include_other_rooms: bool,
) -> Result<SearchResponse, ApiError> {
    let permit = Arc::clone(search_semaphore())
        .acquire_owned()
        .await
        .map_err(|_| CoreError::Internal("search executor unavailable".into()))?;

    let result = tokio::task::spawn_blocking(move || {
        let _permit = permit;
        search.search(&query, scope, limit, cabinet.as_deref(), include_other_rooms)
    })
    .await
    .map_err(|err| CoreError::Internal(format!("search worker failed: {err}")))??;

    Ok(result)
}
