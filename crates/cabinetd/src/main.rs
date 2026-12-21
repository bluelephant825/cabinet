use std::net::SocketAddr;
use std::sync::Arc;

use cabinet_analysis::AnalysisOrchestrator;
use cabinet_core::ai_manager::AiManager;
use cabinet_core::auth::KbAuthGate;
use cabinet_core::automation::AlohaJetManager;
use cabinet_core::browser::{AutomationRunRegistry, ChromiumHostManager};
use cabinet_core::config::CoreConfig;
use cabinet_core::db::CabinetDb;
use cabinet_core::events::EventBus;
use cabinet_core::extensions::ExtensionManager;
use cabinet_core::pty::PtyManager;
use cabinet_core::rss::RssManager;
use cabinet_core::runner::AgentRunner;
use cabinet_core::scheduler::JobScheduler;
use cabinet_core::search::SearchEngine;
use cabinet_core::tree::TreeCache;
use cabinet_core::watcher::FileWatcherHandle;
use cabinetd::automation_service::BrowserAutomationService;
use cabinetd::{AppState, build_router, openapi_json_pretty};
use tracing::{info, warn};

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    if std::env::args().any(|arg| arg == "--print-openapi") {
        println!("{}", openapi_json_pretty());
        return Ok(());
    }

    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "cabinetd=info,cabinet_core=info".into()),
        )
        .init();

    let config = CoreConfig::from_env()?;
    std::fs::create_dir_all(&config.data_dir)?;

    let db = CabinetDb::open(&config.data_dir)?;
    let db_status = db.status()?;
    info!(
        schema_version = db_status.schema_version,
        journal_mode = %db_status.journal_mode,
        db = %db_status.path,
        "Cabinet SQLite database ready"
    );

    let search = SearchEngine::open(config.data_dir.clone(), &config.search_db_path)?;
    let stats = search.rebuild_index()?;
    info!(
        indexed_pages = stats.indexed_pages,
        updated_pages = stats.updated_pages,
        removed_pages = stats.removed_pages,
        took_ms = stats.took_ms,
        db = %config.search_db_path.display(),
        "initial SQLite FTS5 index ready"
    );

    let tree = TreeCache::new(config.data_dir.clone());
    let events = EventBus::new(256);
    let pty = PtyManager::new(config.data_dir.clone(), events.clone());
    let runner = AgentRunner::new(config.data_dir.clone(), events.clone());
    let jobs_state_file = config
        .data_parent_dir
        .join(".cabinet-state")
        .join("scheduled-jobs.json");
    let scheduler =
        JobScheduler::with_persistence(events.clone(), jobs_state_file).with_runner(runner.clone());

    // Minute-aligned background cron ticker.
    let ticker_sched = scheduler.clone();
    tokio::spawn(async move {
        let mut interval = tokio::time::interval(std::time::Duration::from_secs(60));
        interval.tick().await; // skip immediate tick at startup
        loop {
            interval.tick().await;
            let triggered = ticker_sched.tick(chrono::Utc::now());
            if !triggered.is_empty() {
                info!(?triggered, "cron jobs triggered");
            }
        }
    });

    let watcher = if config.watch {
        match FileWatcherHandle::start(
            config.data_dir.clone(),
            search.clone(),
            tree.clone(),
            events.clone(),
        ) {
            Ok(handle) => {
                let status = handle.status();
                info!(backend = %status.backend, "native OS file watcher active");
                handle
            }
            Err(err) => {
                warn!(%err, "failed to start native file watcher; continuing without watcher");
                FileWatcherHandle::disabled()
            }
        }
    } else {
        FileWatcherHandle::disabled()
    };

    let addr: SocketAddr = format!("{}:{}", config.host, config.port).parse()?;
    let chromium = ChromiumHostManager::from_env(&config.data_parent_dir);
    chromium.set_history_db(db.clone());
    let browser_extensions = ExtensionManager::from_env(&config.data_parent_dir);
    chromium.set_extensions(browser_extensions.clone());
    let alohajet_manager = AlohaJetManager::from_env(&config.data_parent_dir);
    let browser_automation = BrowserAutomationService::new(
        alohajet_manager,
        chromium.clone(),
        config.data_dir.clone(),
        search.clone(),
        tree.clone(),
        events.clone(),
    );
    let browser_events = events.clone();
    chromium.set_event_callback(Arc::new(move |event_type: &str| {
        browser_events.publish("browser", event_type, None);
    }));
    let rss = RssManager::new(config.data_dir.clone());
    rss.start_auto_refresh_loop();

    let config = Arc::new(config);
    let ai_manager = AiManager::new(config.clone(), db.clone(), events.clone());
    let analysis = AnalysisOrchestrator::new(
        config.data_dir.clone(),
        db.clone(),
        search.clone(),
        events.clone(),
    );
    let state = AppState {
        config,
        ai_manager,
        analysis,
        auth: KbAuthGate::new(),
        browser_automation,
        browser_extensions,
        browser_runs: AutomationRunRegistry::new(),
        workspace_write_lock: Arc::new(std::sync::Mutex::new(())),
        sessions_write_lock: Arc::new(std::sync::Mutex::new(())),
        chromium,
        db,
        search,
        tree,
        pty,
        runner,
        scheduler,
        rss,
        events,
        watcher: Arc::new(watcher),
        started_at: std::time::Instant::now(),
    };

    let router = build_router(state);
    let listener = tokio::net::TcpListener::bind(addr).await?;
    let local_addr = listener.local_addr()?;
    info!(%local_addr, "cabinetd listening");

    axum::serve(listener, router).await?;
    Ok(())
}
