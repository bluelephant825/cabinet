use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;

use notify::{RecommendedWatcher, RecursiveMode};
use notify_debouncer_mini::{DebouncedEvent, Debouncer, new_debouncer};
use serde::{Deserialize, Serialize};
use tracing::{debug, warn};
use utoipa::ToSchema;

use crate::error::{CoreError, CoreResult};
use crate::events::EventBus;
use crate::path_policy::to_virtual_page_path;
use crate::search::SearchEngine;
use crate::tree::TreeCache;

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct WatcherStatus {
    pub active: bool,
    pub backend: String,
    pub events_processed: u64,
}

pub struct FileWatcherHandle {
    _debouncer: Option<Debouncer<RecommendedWatcher>>,
    backend: &'static str,
    active: bool,
    events_processed: Arc<AtomicU64>,
}

impl FileWatcherHandle {
    pub fn disabled() -> Self {
        Self {
            _debouncer: None,
            backend: native_backend_name(),
            active: false,
            events_processed: Arc::new(AtomicU64::new(0)),
        }
    }

    pub fn start(
        data_dir: PathBuf,
        engine: SearchEngine,
        tree_cache: TreeCache,
        events: EventBus,
    ) -> CoreResult<Self> {
        let events_processed = Arc::new(AtomicU64::new(0));
        let counter = Arc::clone(&events_processed);
        let root_for_events = std::fs::canonicalize(&data_dir).unwrap_or_else(|_| data_dir.clone());

        let mut debouncer = new_debouncer(
            Duration::from_millis(120),
            move |res: Result<Vec<DebouncedEvent>, notify::Error>| match res {
                Ok(batch) => {
                    let mut tree_dirty = false;
                    for event in batch {
                        let path = event.path;
                        let vpath = to_virtual_page_path(&root_for_events, &path);
                        tree_dirty = true;
                        match engine.sync_fs_path(&path) {
                            Ok(true) => {
                                counter.fetch_add(1, Ordering::Relaxed);
                                debug!(?path, "incrementally synced markdown file");
                                events.publish("search", "search:indexed", vpath.clone());
                            }
                            Ok(false) => {}
                            Err(err) => {
                                warn!(?path, %err, "failed to sync changed file");
                            }
                        }
                        if vpath.is_some() {
                            events.publish("files", "file:changed", vpath);
                        }
                    }
                    if tree_dirty {
                        tree_cache.invalidate();
                        events.publish("tree", "tree:invalidated", None);
                    }
                }
                Err(err) => {
                    warn!(%err, "file watcher error");
                }
            },
        )
        .map_err(|e| CoreError::Watcher(e.to_string()))?;

        debouncer
            .watcher()
            .watch(&data_dir, RecursiveMode::Recursive)
            .map_err(|e| CoreError::Watcher(e.to_string()))?;

        Ok(Self {
            _debouncer: Some(debouncer),
            backend: native_backend_name(),
            active: true,
            events_processed,
        })
    }

    pub fn status(&self) -> WatcherStatus {
        WatcherStatus {
            active: self.active,
            backend: self.backend.to_string(),
            events_processed: self.events_processed.load(Ordering::Relaxed),
        }
    }
}

pub const fn native_backend_name() -> &'static str {
    #[cfg(target_os = "macos")]
    {
        "fsevents"
    }
    #[cfg(target_os = "linux")]
    {
        "inotify"
    }
    #[cfg(target_os = "windows")]
    {
        "read_directory_changes"
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux", target_os = "windows")))]
    {
        "poll"
    }
}
