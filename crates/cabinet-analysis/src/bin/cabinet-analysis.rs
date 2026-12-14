//! Opt-in `cabinet-analysis` CLI & thin room-scoped MCP stdio server.
//!
//! Usage:
//!   cabinet-analysis mcp --data-dir /path/to/cabinet/data --room "My Study"
//!
//! Never modifies user-global CLI or MCP configurations; strictly read-only and room-confined.

use std::io;
use std::path::PathBuf;

use cabinet_analysis::mcp::{McpServerConfig, serve_mcp_stdio};
use cabinet_analysis::orchestrator::AnalysisOrchestrator;
use cabinet_core::db::CabinetDb;
use cabinet_core::events::EventBus;
use cabinet_core::search::SearchEngine;

fn print_usage() {
    eprintln!(
        "Usage:\n  cabinet-analysis mcp --data-dir <PATH> [--room <ROOM_PATH>] [--backend petgraph]"
    );
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    if args.len() < 2 || args[1] != "mcp" {
        print_usage();
        std::process::exit(1);
    }

    let mut data_dir: Option<PathBuf> = std::env::var("CABINET_DATA_DIR").ok().map(PathBuf::from);
    let mut room_path = std::env::var("CABINET_ANALYSIS_ROOM").unwrap_or_default();
    let mut graph_backend: Option<String> = None;

    let mut i = 2;
    while i < args.len() {
        match args[i].as_str() {
            "--data-dir" if i + 1 < args.len() => {
                i += 1;
                data_dir = Some(PathBuf::from(&args[i]));
            }
            "--room" if i + 1 < args.len() => {
                i += 1;
                room_path = args[i].clone();
            }
            "--backend" if i + 1 < args.len() => {
                i += 1;
                graph_backend = Some(args[i].clone());
            }
            "--help" | "-h" => {
                print_usage();
                return;
            }
            other => {
                eprintln!("Unknown argument: {other}");
                print_usage();
                std::process::exit(2);
            }
        }
        i += 1;
    }

    let Some(data_dir) = data_dir else {
        eprintln!("Error: --data-dir or CABINET_DATA_DIR is required.");
        print_usage();
        std::process::exit(2);
    };

    let db = CabinetDb::open(&data_dir).expect("open cabinet SQLite database");
    let search = SearchEngine::open_in_memory(data_dir.clone()).expect("open search engine");
    let _ = search.rebuild_index();
    let events = EventBus::new(32);
    let orch = AnalysisOrchestrator::new(data_dir, db, search, events);

    let cfg = McpServerConfig {
        room_path,
        graph_backend,
    };
    let stdin = io::stdin();
    let stdout = io::stdout();
    if let Err(err) = serve_mcp_stdio(&orch, &cfg, stdin.lock(), stdout.lock()) {
        eprintln!("cabinet-analysis mcp error: {err}");
        std::process::exit(1);
    }
}
