//! Apple Silicon local embedding & vector-index benchmark gate (Phase 3).
//!
//! Measures cold build, incremental content-hash updates, bincode+zstd persistence,
//! memory consumption (estimated working set + macOS RSS), query latency (p50/p95),
//! and Recall@20 across:
//! - Exact Flat `f32`
//! - Scalar-Quantized `i8` (SQ8)
//! - IVF-Flat (`nlist = sqrt(N)`, `nprobe = 8`)
//! on both the real Cabinet knowledge graph (`data/My Study/wiki/graph.json`, 2,003 nodes)
//! and synthetic 5k / 10k / 50k node graphs across dimensions 256, 384, and 768.

use std::collections::HashSet;
use std::fs;
use std::path::PathBuf;
use std::time::Instant;

use chrono::Utc;
use tempfile::TempDir;

use cabinet_analysis::embeddings::{
    EmbeddingProvider, EmbeddingRecord, LocalLexicalProjectionProvider, LocalVectorIndex,
    PersistedEmbeddingIndex, Sq8Vector, load_persisted_index, save_persisted_index,
};
use cabinet_analysis::export_ipynb::sha256_hex;
use cabinet_analysis::graph::WikiGraph;

fn percentile(sorted: &[f64], p: f64) -> f64 {
    if sorted.is_empty() {
        return 0.0;
    }
    let idx = ((sorted.len() - 1) as f64 * p).round() as usize;
    sorted[idx.min(sorted.len() - 1)]
}

#[cfg(unix)]
fn current_rss_mib() -> f64 {
    // On macOS, ru_maxrss is in bytes.
    unsafe {
        let mut usage: libc::rusage = std::mem::zeroed();
        if libc::getrusage(libc::RUSAGE_SELF, &mut usage) == 0 {
            #[cfg(target_os = "macos")]
            {
                return usage.ru_maxrss as f64 / (1024.0 * 1024.0);
            }
            #[cfg(not(target_os = "macos"))]
            {
                return usage.ru_maxrss as f64 / 1024.0;
            }
        }
    }
    0.0
}

#[cfg(not(unix))]
fn current_rss_mib() -> f64 {
    0.0
}

fn synthetic_texts(n: usize) -> Vec<(String, String)> {
    let domains = [
        "photonics optical waveguides laser silicon interconnects data center",
        "distributed consensus raft paxos replication quorum storage engine",
        "clinical trials oncology immunotherapy biomarker randomized cohort",
        "monetary policy inflation treasury yields central bank liquidity",
        "transformer attention quantization lora fine tuning apple silicon mlx",
        "renewable grid battery storage lithium iron phosphate microgrid",
        "cryptography zero knowledge proofs elliptic curves lattice post quantum",
        "knowledge graph entity resolution provenance citation verification",
        "supply chain inventory forecasting demand anomaly seasonal drift",
        "compiler optimization llvm register allocation vectorization simd",
    ];
    let adjectives = [
        "empirical", "scalable", "fault-tolerant", "low-latency", "probabilistic",
        "deterministic", "incremental", "cross-domain", "longitudinal", "adaptive",
        "verified", "hierarchical", "sparse", "high-throughput", "reproducible",
    ];
    (0..n)
        .map(|i| {
            let d1 = domains[i % domains.len()];
            let d2 = domains[(i * 7 + 3) % domains.len()];
            let adj = adjectives[(i * 13 + 5) % adjectives.len()];
            let id = format!("node:{i}");
            let text = format!(
                "{adj} study #{i} on {d1} connecting with {d2} evaluation benchmark metric {}",
                i % 97
            );
            (id, text)
        })
        .collect()
}

fn load_real_graph_texts() -> Option<Vec<(String, String)>> {
    let path = PathBuf::from("data/My Study/wiki/graph.json");
    let raw = fs::read_to_string(&path).ok()?;
    let graph: WikiGraph = serde_json::from_str(&raw).ok()?;
    let items = graph
        .nodes
        .into_iter()
        .map(|n| {
            let mut parts = vec![n.name];
            if !n.summary.trim().is_empty() {
                parts.push(n.summary);
            }
            for tag in n.tags {
                parts.push(tag);
            }
            (n.id, parts.join(" "))
        })
        .collect();
    Some(items)
}

fn run_case(label: &str, items: &[(String, String)], dims: usize, run_ivf: bool, n_queries: usize) {
    let provider = LocalLexicalProjectionProvider::new(dims);
    let spec = provider.spec();
    let texts: Vec<String> = items.iter().map(|(_, t)| t.clone()).collect();

    // 1. Cold embedding generation
    let t_emb = Instant::now();
    let vecs = provider.embed_batch(&texts).expect("embed_batch");
    let emb_ms = t_emb.elapsed().as_secs_f64() * 1000.0;
    let docs_per_sec = items.len() as f64 / (emb_ms / 1000.0).max(1e-6);

    // 2. Incremental update (10 docs & 50 docs)
    let inc10_texts: Vec<String> = texts.iter().take(10.min(texts.len())).cloned().collect();
    let t_inc10 = Instant::now();
    let _ = provider.embed_batch(&inc10_texts).unwrap();
    let inc10_ms = t_inc10.elapsed().as_secs_f64() * 1000.0;

    let inc50_texts: Vec<String> = texts.iter().take(50.min(texts.len())).cloned().collect();
    let t_inc50 = Instant::now();
    let _ = provider.embed_batch(&inc50_texts).unwrap();
    let inc50_ms = t_inc50.elapsed().as_secs_f64() * 1000.0;

    let now = Utc::now().to_rfc3339();
    let records: Vec<EmbeddingRecord> = items
        .iter()
        .zip(vecs.into_iter())
        .map(|((id, text), vector)| EmbeddingRecord {
            item_id: id.clone(),
            item_kind: "node".into(),
            node_type: "page".into(),
            name: id.clone(),
            page_path: None,
            content_hash: sha256_hex(text.as_bytes()),
            text_preview: text.chars().take(120).collect(),
            vector,
            updated_at: now.clone(),
        })
        .collect();

    let persisted = PersistedEmbeddingIndex {
        spec_hash: spec.spec_hash(),
        spec: spec.clone(),
        graph_fingerprint: "bench-fp".into(),
        created_at: now.clone(),
        updated_at: now,
        records,
    };

    // 3. Bincode + zstd save & load
    let tmp = TempDir::new().unwrap();
    let idx_path = tmp.path().join("index.bin.zst");
    let t_save = Instant::now();
    let disk_bytes = save_persisted_index(&idx_path, &persisted).unwrap();
    let save_ms = t_save.elapsed().as_secs_f64() * 1000.0;

    let t_load = Instant::now();
    let loaded = load_persisted_index(&idx_path).unwrap().unwrap();
    let load_ms = t_load.elapsed().as_secs_f64() * 1000.0;

    // 4. Flat f32 exact search (100 queries, top-20)
    let flat_index = LocalVectorIndex::build_with_ivf(loaded.clone(), false);
    let mem_mib = flat_index.estimated_memory_bytes() as f64 / (1024.0 * 1024.0);
    let q_count = n_queries.min(flat_index.len());
    let stride = (flat_index.len() / q_count.max(1)).max(1);

    let mut exact_lat = Vec::with_capacity(q_count);
    let mut ground_truth: Vec<HashSet<String>> = Vec::with_capacity(q_count);
    for q in 0..q_count {
        let q_idx = (q * stride) % flat_index.len();
        let rec = &flat_index.records[q_idx];
        let t = Instant::now();
        let hits = flat_index.search_exact(&rec.vector, 20, Some(&rec.item_id));
        exact_lat.push(t.elapsed().as_secs_f64() * 1000.0);
        ground_truth.push(hits.into_iter().map(|h| h.item_id).collect());
    }
    exact_lat.sort_by(|a, b| a.total_cmp(b));

    // 5. SQ8 (i8 scalar quantized) search & Recall@20
    let t_sq8_build = Instant::now();
    let sq8_vecs: Vec<Sq8Vector> = flat_index
        .records
        .iter()
        .map(|r| Sq8Vector::from_unit_f32(&r.vector))
        .collect();
    let sq8_build_ms = t_sq8_build.elapsed().as_secs_f64() * 1000.0;
    let sq8_mem_mib = (flat_index.len() * (dims + 4)) as f64 / (1024.0 * 1024.0);

    let mut sq8_lat = Vec::with_capacity(q_count);
    let mut sq8_recall_sum = 0.0f64;
    for q in 0..q_count {
        let q_idx = (q * stride) % flat_index.len();
        let rec = &flat_index.records[q_idx];
        let t = Instant::now();
        let mut scored: Vec<(usize, f32)> = sq8_vecs
            .iter()
            .enumerate()
            .filter(|&(i, _)| i != q_idx)
            .map(|(i, v)| (i, v.dot_f32(&rec.vector)))
            .collect();
        let k = 20.min(scored.len());
        if k < scored.len() {
            scored.select_nth_unstable_by(k, |a, b| b.1.total_cmp(&a.1));
            scored.truncate(k);
        }
        sq8_lat.push(t.elapsed().as_secs_f64() * 1000.0);
        let hits: HashSet<&str> = scored
            .iter()
            .map(|(i, _)| flat_index.records[*i].item_id.as_str())
            .collect();
        let overlap = ground_truth[q]
            .iter()
            .filter(|id| hits.contains(id.as_str()))
            .count();
        sq8_recall_sum += overlap as f64 / ground_truth[q].len().max(1) as f64;
    }
    sq8_lat.sort_by(|a, b| a.total_cmp(b));
    let sq8_recall = (sq8_recall_sum / q_count.max(1) as f64) * 100.0;

    // 6. Optional IVF-Flat (nprobe = 8) build, latency & Recall@20
    let (ivf_build_ms, ivf_p50, ivf_p95, ivf_recall) = if run_ivf {
        let t_ivf = Instant::now();
        let ivf_index = LocalVectorIndex::build_with_ivf(loaded, true);
        let b_ms = t_ivf.elapsed().as_secs_f64() * 1000.0;
        let mut ivf_lat = Vec::with_capacity(q_count);
        let mut ivf_rec = 0.0f64;
        for q in 0..q_count {
            let q_idx = (q * stride) % ivf_index.len();
            let rec = &ivf_index.records[q_idx];
            let t = Instant::now();
            let hits = ivf_index.search(&rec.vector, 20, Some(&rec.item_id), 8);
            ivf_lat.push(t.elapsed().as_secs_f64() * 1000.0);
            let hset: HashSet<String> = hits.into_iter().map(|h| h.item_id).collect();
            let overlap = ground_truth[q].intersection(&hset).count();
            ivf_rec += overlap as f64 / ground_truth[q].len().max(1) as f64;
        }
        ivf_lat.sort_by(|a, b| a.total_cmp(b));
        (
            b_ms,
            percentile(&ivf_lat, 0.50),
            percentile(&ivf_lat, 0.95),
            (ivf_rec / q_count.max(1) as f64) * 100.0,
        )
    } else {
        (0.0, 0.0, 0.0, 0.0)
    };

    println!(
        "{label:<22} | d={dims:<3} | emb={emb_ms:>7.1}ms ({docs_per_sec:>8.0}/s) | inc10={inc10_ms:>4.2}ms inc50={inc50_ms:>5.2}ms | save={save_ms:>6.1}ms load={load_ms:>5.1}ms disk={:>5.2}MiB | ram={mem_mib:>6.2}MiB | flat p50={:>5.3}ms p95={:>5.3}ms | sq8({sq8_mem_mib:>5.2}MiB,b={sq8_build_ms:>4.1}ms) p50={:>5.3}ms p95={:>5.3}ms rec={sq8_recall:>5.1}% | ivf(b={ivf_build_ms:>6.1}ms) p50={ivf_p50:>5.3}ms p95={ivf_p95:>5.3}ms rec={ivf_recall:>5.1}% | maxRSS={:.1}MiB",
        disk_bytes as f64 / (1024.0 * 1024.0),
        percentile(&exact_lat, 0.50),
        percentile(&exact_lat, 0.95),
        percentile(&sq8_lat, 0.50),
        percentile(&sq8_lat, 0.95),
        current_rss_mib(),
    );
}

fn main() {
    println!("=== Cabinet Phase 3 Local Embedding & Vector Index Benchmark (Apple Silicon) ===");
    if let Some(real_items) = load_real_graph_texts() {
        println!(
            "Loaded real Cabinet graph: {} nodes (data/My Study/wiki/graph.json)",
            real_items.len()
        );
        for dims in [256usize, 384, 768] {
            run_case("real-cabinet-2003", &real_items, dims, true, 100);
        }
    } else {
        println!("Real Cabinet graph not found; running synthetic benchmarks only.");
    }

    let syn5k = synthetic_texts(5_000);
    run_case("synthetic-5k", &syn5k, 384, true, 100);
    run_case("synthetic-5k", &syn5k, 768, true, 100);

    let syn10k = synthetic_texts(10_000);
    run_case("synthetic-10k", &syn10k, 384, true, 100);
    run_case("synthetic-10k", &syn10k, 768, true, 100);

    let syn50k = synthetic_texts(50_000);
    run_case("synthetic-50k", &syn50k, 384, true, 50);
    run_case("synthetic-50k", &syn50k, 768, true, 50);
}
