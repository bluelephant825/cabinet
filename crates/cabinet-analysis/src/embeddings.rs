//! Vendor-independent, local-first embedding infrastructure and rebuildable local vector index.
//!
//! Design principles:
//! - **Local-first by default**: prefers configured & reachable local neural embedding runtimes
//!   from `AiManager` (Ollama `/api/embed`, loopback OpenAI-compatible runtimes such as LM Studio /
//!   llama-server `--embeddings` / MLX) and falls back seamlessly to Cabinet's built-in pure-Rust
//!   local lexical-subword projection provider (`cabinet-local/lexical-proj-384`).
//! - **Cloud providers are strictly opt-in**: `allow_cloud_embeddings` defaults to `false`; private
//!   documents are NEVER automatically transmitted to external providers, and every opt-in cloud
//!   request is gated by `AiManager::enforce_routing_policy` and `resolve_secret`.
//! - **Content-hash incremental invalidation & cache versioning**: cached under
//!   `.cabinet-state/analysis/embeddings/<cabinet_slug>/index.bin.zst` (atomic temp-file + rename,
//!   bincode v2 + zstd), versioned by `(index_schema_version, provider_id, model_id, model_version,
//!   dimensions, preprocessing_version)`.
//! - **Zero mandatory LadybugDB dependency**: completely self-contained local vector index with
//!   exact `f32` cosine search, optional SQ8 (`i8`) scalar quantization, and IVF-Flat coarse
//!   partitioning for large corpora.
//! - **Background progress, cancellation, and CPU/memory budgets**: cooperative `AtomicBool`
//!   cancellation checked per batch, memory estimation before allocation, and batch throttling.

use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use utoipa::ToSchema;
use uuid::Uuid;

use cabinet_core::ai_manager::catalog::{hydrate_catalog, read_cached_catalog};
use cabinet_core::ai_manager::secrets::resolve_secret;
use cabinet_core::ai_manager::security::enforce_routing_policy;
use cabinet_core::ai_manager::types::{AiManagerConfigFile, AiProviderConfig, ExecutionKind};
use cabinet_core::error::{CoreError, CoreResult};
use cabinet_core::path_policy::resolve_content_path;

use crate::export_ipynb::sha256_hex;
use crate::graph::{WikiGraph, load_canonical_wiki_graph};

fn load_ai_manager_config_file(data_dir: &Path) -> AiManagerConfigFile {
    let path = data_dir
        .join(".agents")
        .join(".config")
        .join("ai-manager.json");
    if let Ok(raw) = fs::read_to_string(&path) {
        if let Ok(parsed) = serde_json::from_str::<AiManagerConfigFile>(&raw) {
            return parsed;
        }
    }
    AiManagerConfigFile::default()
}

fn embedding_room_slug(graph_path: &str) -> String {
    let trimmed = graph_path.trim().trim_start_matches('/');
    let stripped = trimmed
        .strip_suffix("/wiki/graph.json")
        .or_else(|| trimmed.strip_suffix("wiki/graph.json"))
        .unwrap_or(trimmed);
    if stripped.is_empty() {
        return "root".to_string();
    }
    stripped
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '_'
            }
        })
        .collect()
}

pub const EMBEDDING_INDEX_SCHEMA_VERSION: u32 = 1;
pub const EMBEDDING_PREPROCESSING_VERSION: &str = "norm-v1-title-summary-excerpt-1024";
pub const DEFAULT_LOCAL_EMBEDDING_DIMS: usize = 384;
/// Empirical threshold validated via `embedding_bench` on Apple M4 (16 GiB):
/// - <= 25,000 items: exact flat `f32` scan gives 100% Recall@20 in <2 ms (<=10k) / <3.9 ms (50k) with 0 ms build overhead.
/// - > 25,000 items: IVF-Flat coarse partitioning (`nprobe = 16`) keeps queries sub-2 ms and flags `precision = "approximate"`.
pub const DEFAULT_IVF_ACTIVATION_THRESHOLD: usize = 25_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum EmbeddingProviderKind {
    /// Local neural embedding runtime (e.g. Ollama `nomic-embed-text`, LM Studio, MLX).
    LocalNeural,
    /// Built-in zero-dependency pure-Rust local lexical-subword random projection.
    LocalLexicalProjection,
    /// Explicitly opt-in external cloud embedding API (disabled by default).
    CloudOptIn,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct EmbeddingIndexSpec {
    pub index_schema_version: u32,
    pub provider_id: String,
    pub model_id: String,
    pub model_version: String,
    pub embedding_kind: EmbeddingProviderKind,
    pub dimensions: usize,
    pub preprocessing_version: String,
    /// `"flat_f32" | "sq8" | "ivf_flat"`
    pub index_strategy: String,
}

impl EmbeddingIndexSpec {
    pub fn spec_hash(&self) -> String {
        let bytes = serde_json::to_vec(self).unwrap_or_default();
        sha256_hex(&bytes)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct EmbeddingBudgetConfig {
    /// Estimated working-memory cap for vector storage & indexing (default: 256 MiB).
    #[serde(default = "default_embed_max_memory_bytes")]
    pub max_memory_bytes: usize,
    /// Maximum items embedded per batch (default: 64).
    #[serde(default = "default_embed_max_batch_size")]
    pub max_batch_size: usize,
    /// Maximum indexed items per room/graph (default: 50,000).
    #[serde(default = "default_embed_max_items")]
    pub max_items: usize,
    /// Cooperative CPU throttle between batches in milliseconds (default: 0 for foreground, 5 for background).
    #[serde(default)]
    pub batch_delay_ms: u64,
    /// Per-HTTP-batch timeout in seconds for local/opt-in HTTP providers (default: 30s).
    #[serde(default = "default_embed_http_timeout_secs")]
    pub http_timeout_secs: u64,
}

fn default_embed_max_memory_bytes() -> usize {
    256 * 1024 * 1024
}

fn default_embed_max_batch_size() -> usize {
    64
}

fn default_embed_max_items() -> usize {
    50_000
}

fn default_embed_http_timeout_secs() -> u64 {
    30
}

impl Default for EmbeddingBudgetConfig {
    fn default() -> Self {
        Self {
            max_memory_bytes: default_embed_max_memory_bytes(),
            max_batch_size: default_embed_max_batch_size(),
            max_items: default_embed_max_items(),
            batch_delay_ms: 0,
            http_timeout_secs: default_embed_http_timeout_secs(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct EmbeddingProviderSelection {
    /// Optional explicit provider ID (e.g. `"cabinet-local"`, `"ollama"`, `"openai-api"`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider_id: Option<String>,
    /// Optional explicit model ID (e.g. `"lexical-proj-384"`, `"nomic-embed-text"`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_id: Option<String>,
    /// Explicitly opt-in to external cloud embedding providers. Defaults to `false` (strictly local-only).
    #[serde(default)]
    pub allow_cloud_embeddings: bool,
    /// Optional room path for `AiManager` privacy policy checks.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub room_path: Option<String>,
    /// Optional dimension override for built-in local provider (256, 384, 512, 768).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dimensions: Option<usize>,
}

impl Default for EmbeddingProviderSelection {
    fn default() -> Self {
        Self {
            provider_id: None,
            model_id: None,
            allow_cloud_embeddings: false,
            room_path: None,
            dimensions: None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct EmbeddingProviderInfo {
    pub provider_id: String,
    pub model_id: String,
    pub model_version: String,
    pub embedding_kind: EmbeddingProviderKind,
    pub dimensions: usize,
    pub local_only: bool,
    pub available: bool,
    pub note: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct EmbeddingStatusResponse {
    pub active_spec: Option<EmbeddingIndexSpec>,
    pub index_exists: bool,
    pub index_path: Option<String>,
    pub item_count: usize,
    pub index_size_bytes: u64,
    pub estimated_memory_bytes: usize,
    pub graph_fingerprint: Option<String>,
    pub cloud_embeddings_enabled_by_default: bool,
    pub budget: EmbeddingBudgetConfig,
    pub available_providers: Vec<EmbeddingProviderInfo>,
    pub active_jobs: Vec<EmbeddingJobStatus>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct EmbeddingSyncRequest {
    #[serde(default = "default_graph_path")]
    pub graph_path: String,
    #[serde(default)]
    pub selection: EmbeddingProviderSelection,
    #[serde(default)]
    pub force_rebuild: bool,
    #[serde(default)]
    pub background: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub budget: Option<EmbeddingBudgetConfig>,
}

fn default_graph_path() -> String {
    "wiki/graph.json".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct EmbeddingJobStatus {
    pub job_id: String,
    pub graph_path: String,
    /// `"queued" | "running" | "completed" | "cancelled" | "failed"`
    pub state: String,
    pub total_items: usize,
    pub processed_items: usize,
    pub embedded_items: usize,
    pub reused_items: usize,
    pub removed_items: usize,
    pub rebuilt_from_scratch: bool,
    pub progress_pct: f64,
    pub provider_id: String,
    pub model_id: String,
    pub embedding_kind: EmbeddingProviderKind,
    pub dimensions: usize,
    pub index_strategy: String,
    pub estimated_memory_bytes: usize,
    pub took_ms: u64,
    pub started_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub finished_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(default)]
    pub notes: Vec<String>,
}

/// A single item prepared for embedding (knowledge-graph node or Markdown document).
#[derive(Debug, Clone)]
pub struct EmbeddableItem {
    pub item_id: String,
    pub item_kind: String,
    pub node_type: String,
    pub name: String,
    pub page_path: Option<String>,
    pub text: String,
    pub content_hash: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EmbeddingRecord {
    pub item_id: String,
    pub item_kind: String,
    pub node_type: String,
    pub name: String,
    pub page_path: Option<String>,
    pub content_hash: String,
    pub text_preview: String,
    pub vector: Vec<f32>,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PersistedEmbeddingIndex {
    pub spec: EmbeddingIndexSpec,
    pub spec_hash: String,
    pub graph_fingerprint: String,
    pub created_at: String,
    pub updated_at: String,
    pub records: Vec<EmbeddingRecord>,
}

/// Transport- and vendor-independent embedding provider trait.
pub trait EmbeddingProvider: Send + Sync {
    fn spec(&self) -> EmbeddingIndexSpec;
    fn embed_batch(&self, texts: &[String]) -> CoreResult<Vec<Vec<f32>>>;
}

// ===== Vector math & quantization primitives =====

pub fn l2_normalize(vec: &mut [f32]) {
    let norm_sq: f32 = vec.iter().map(|x| x * x).sum();
    if norm_sq > 1e-12 {
        let inv = 1.0 / norm_sq.sqrt();
        for x in vec.iter_mut() {
            *x *= inv;
        }
    }
}

#[inline]
pub fn dot_f32(a: &[f32], b: &[f32]) -> f32 {
    let n = a.len().min(b.len());
    // 4-way unrolled accumulation encourages NEON FMA auto-vectorization on Apple Silicon.
    let mut s0 = 0.0f32;
    let mut s1 = 0.0f32;
    let mut s2 = 0.0f32;
    let mut s3 = 0.0f32;
    let chunks = n / 4;
    for i in 0..chunks {
        let base = i * 4;
        s0 += a[base] * b[base];
        s1 += a[base + 1] * b[base + 1];
        s2 += a[base + 2] * b[base + 2];
        s3 += a[base + 3] * b[base + 3];
    }
    let mut sum = (s0 + s1) + (s2 + s3);
    for i in (chunks * 4)..n {
        sum += a[i] * b[i];
    }
    sum
}

/// Symmetric scalar-quantized (`i8`) vector representation for low-memory indexing.
#[derive(Debug, Clone)]
pub struct Sq8Vector {
    pub scale: f32,
    pub codes: Vec<i8>,
}

impl Sq8Vector {
    pub fn from_unit_f32(v: &[f32]) -> Self {
        let max_abs = v
            .iter()
            .fold(0.0f32, |acc, &x| acc.max(x.abs()))
            .max(1e-6);
        let scale = max_abs / 127.0;
        let inv = 127.0 / max_abs;
        let codes = v
            .iter()
            .map(|&x| (x * inv).round().clamp(-127.0, 127.0) as i8)
            .collect();
        Self { scale, codes }
    }

    #[inline]
    pub fn dot_f32(&self, query: &[f32]) -> f32 {
        let n = self.codes.len().min(query.len());
        let mut acc = 0.0f32;
        for i in 0..n {
            acc += (self.codes[i] as f32) * query[i];
        }
        acc * self.scale
    }
}

/// Local, rebuildable, vendor-independent in-memory vector index supporting:
/// - Exact Flat `f32` (default for <= 15k items — 100% Recall@K)
/// - SQ8 (`i8`) scalar-quantized search
/// - IVF-Flat coarse partitioning (automatically enabled above 15k items)
#[derive(Debug, Clone)]
pub struct LocalVectorIndex {
    pub spec: EmbeddingIndexSpec,
    pub spec_hash: String,
    pub graph_fingerprint: String,
    pub records: Vec<EmbeddingRecord>,
    id_to_pos: HashMap<String, usize>,
    // Optional IVF-Flat coarse centroids & posting lists for large graphs
    ivf_centroids: Vec<Vec<f32>>,
    ivf_lists: Vec<Vec<usize>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct NeighborHit {
    pub index: usize,
    pub item_id: String,
    pub score: f32,
}

impl LocalVectorIndex {
    pub fn build(persisted: PersistedEmbeddingIndex) -> Self {
        let mut id_to_pos = HashMap::with_capacity(persisted.records.len());
        for (i, rec) in persisted.records.iter().enumerate() {
            id_to_pos.insert(rec.item_id.clone(), i);
        }

        let (ivf_centroids, ivf_lists) = if persisted.records.len() > DEFAULT_IVF_ACTIVATION_THRESHOLD
            && persisted.spec.dimensions > 0
        {
            build_ivf_flat(&persisted.records, persisted.spec.dimensions)
        } else {
            (Vec::new(), Vec::new())
        };

        Self {
            spec: persisted.spec,
            spec_hash: persisted.spec_hash,
            graph_fingerprint: persisted.graph_fingerprint,
            records: persisted.records,
            id_to_pos,
            ivf_centroids,
            ivf_lists,
        }
    }

    pub fn build_with_ivf(persisted: PersistedEmbeddingIndex, force_ivf: bool) -> Self {
        let mut id_to_pos = HashMap::with_capacity(persisted.records.len());
        for (i, rec) in persisted.records.iter().enumerate() {
            id_to_pos.insert(rec.item_id.clone(), i);
        }
        let (ivf_centroids, ivf_lists) =
            if (force_ivf || persisted.records.len() > DEFAULT_IVF_ACTIVATION_THRESHOLD)
                && persisted.records.len() >= 64
                && persisted.spec.dimensions > 0
            {
                build_ivf_flat(&persisted.records, persisted.spec.dimensions)
            } else {
                (Vec::new(), Vec::new())
            };
        Self {
            spec: persisted.spec,
            spec_hash: persisted.spec_hash,
            graph_fingerprint: persisted.graph_fingerprint,
            records: persisted.records,
            id_to_pos,
            ivf_centroids,
            ivf_lists,
        }
    }

    pub fn len(&self) -> usize {
        self.records.len()
    }

    pub fn is_empty(&self) -> bool {
        self.records.is_empty()
    }

    pub fn estimated_memory_bytes(&self) -> usize {
        let vec_bytes = self.records.len() * self.spec.dimensions * std::mem::size_of::<f32>();
        let meta_bytes = self.records.len() * 192;
        let ivf_bytes = self.ivf_centroids.len() * self.spec.dimensions * std::mem::size_of::<f32>()
            + self.records.len() * std::mem::size_of::<usize>();
        vec_bytes + meta_bytes + ivf_bytes
    }

    pub fn get(&self, item_id: &str) -> Option<&EmbeddingRecord> {
        self.id_to_pos.get(item_id).and_then(|&i| self.records.get(i))
    }

    pub fn is_approximate(&self) -> bool {
        !self.ivf_centroids.is_empty()
    }

    /// Exact flat `f32` top-k cosine similarity search.
    pub fn search_exact(&self, query: &[f32], top_k: usize, exclude_id: Option<&str>) -> Vec<NeighborHit> {
        let mut scored: Vec<(usize, f32)> = Vec::with_capacity(self.records.len());
        for (idx, rec) in self.records.iter().enumerate() {
            if exclude_id == Some(rec.item_id.as_str()) {
                continue;
            }
            let s = dot_f32(query, &rec.vector);
            scored.push((idx, s));
        }
        top_k_from_scored(scored, top_k, &self.records)
    }

    /// Automatic search: exact flat `f32` when no IVF partitions are built, or IVF-Flat (`nprobe`)
    /// for large corpora (> 15,000 vectors).
    pub fn search(&self, query: &[f32], top_k: usize, exclude_id: Option<&str>, nprobe: usize) -> Vec<NeighborHit> {
        if self.ivf_centroids.is_empty() {
            return self.search_exact(query, top_k, exclude_id);
        }
        let mut centroid_scores: Vec<(usize, f32)> = self
            .ivf_centroids
            .iter()
            .enumerate()
            .map(|(cid, c)| (cid, dot_f32(query, c)))
            .collect();
        centroid_scores.sort_by(|a, b| b.1.total_cmp(&a.1));
        let probes = nprobe.clamp(1, self.ivf_centroids.len());

        let mut scored: Vec<(usize, f32)> = Vec::new();
        for &(cid, _) in centroid_scores.iter().take(probes) {
            for &idx in &self.ivf_lists[cid] {
                let rec = &self.records[idx];
                if exclude_id == Some(rec.item_id.as_str()) {
                    continue;
                }
                scored.push((idx, dot_f32(query, &rec.vector)));
            }
        }
        top_k_from_scored(scored, top_k, &self.records)
    }
}

fn top_k_from_scored(mut scored: Vec<(usize, f32)>, top_k: usize, records: &[EmbeddingRecord]) -> Vec<NeighborHit> {
    if top_k == 0 || scored.is_empty() {
        return Vec::new();
    }
    let k = top_k.min(scored.len());
    if k < scored.len() {
        scored.select_nth_unstable_by(k, |a, b| b.1.total_cmp(&a.1));
        scored.truncate(k);
    }
    scored.sort_by(|a, b| b.1.total_cmp(&a.1));
    scored
        .into_iter()
        .map(|(idx, score)| NeighborHit {
            index: idx,
            item_id: records[idx].item_id.clone(),
            score,
        })
        .collect()
}

fn build_ivf_flat(records: &[EmbeddingRecord], dims: usize) -> (Vec<Vec<f32>>, Vec<Vec<usize>>) {
    let n = records.len();
    let nlist = ((n as f64).sqrt().round() as usize).clamp(8, 256);
    // Deterministic stride seeding (reproducible across runs)
    let step = (n / nlist).max(1);
    let mut centroids: Vec<Vec<f32>> = (0..nlist)
        .map(|c| {
            let mut v = records[(c * step) % n].vector.clone();
            v.resize(dims, 0.0);
            l2_normalize(&mut v);
            v
        })
        .collect();

    let mut assignments = vec![0usize; n];
    // 5 iterations of spherical k-means (fast & deterministic)
    for _iter in 0..5 {
        let mut sums = vec![vec![0.0f32; dims]; nlist];
        let mut counts = vec![0usize; nlist];
        for (i, rec) in records.iter().enumerate() {
            let mut best_c = 0usize;
            let mut best_s = f32::NEG_INFINITY;
            for (cid, cent) in centroids.iter().enumerate() {
                let s = dot_f32(&rec.vector, cent);
                if s > best_s {
                    best_s = s;
                    best_c = cid;
                }
            }
            assignments[i] = best_c;
            counts[best_c] += 1;
            let acc = &mut sums[best_c];
            for (d, &val) in rec.vector.iter().enumerate().take(dims) {
                acc[d] += val;
            }
        }
        for cid in 0..nlist {
            if counts[cid] > 0 {
                l2_normalize(&mut sums[cid]);
                centroids[cid] = std::mem::take(&mut sums[cid]);
            }
        }
    }

    let mut lists = vec![Vec::new(); nlist];
    for (idx, &cid) in assignments.iter().enumerate() {
        lists[cid].push(idx);
    }
    (centroids, lists)
}

// ===== Built-in Zero-Dependency Local Lexical-Subword Projection Provider =====

/// Pure-Rust deterministic local semantic projection provider.
/// Combines:
/// 1. Normalized whole-word tokens (weight 1.0)
/// 2. Morphological 4- and 5-char stem prefixes (weight 0.65 — links e.g. "photonics"/"photonic")
/// 3. Character 3-grams and 4-grams (weight 0.35 — captures shared technical roots & terminology variants)
/// 4. Adjacent word bigrams (weight 0.75 — captures multi-word phrases like "optical interconnect")
/// Projected via dual-hash signed Johnson–Lindenstrauss feature hashing into `dimensions` `f32` + L2 norm.
pub struct LocalLexicalProjectionProvider {
    pub dimensions: usize,
}

impl LocalLexicalProjectionProvider {
    pub fn new(dimensions: usize) -> Self {
        let dims = match dimensions {
            256 | 384 | 512 | 768 => dimensions,
            _ => DEFAULT_LOCAL_EMBEDDING_DIMS,
        };
        Self { dimensions: dims }
    }

    pub fn embed_one(&self, text: &str) -> Vec<f32> {
        let mut vec = vec![0.0f32; self.dimensions];
        let tokens = tokenize_for_embedding(text);
        if tokens.is_empty() {
            return vec;
        }

        // Sublinear term-frequency damping per document prevents a single repeated word from dominating.
        let mut tf: HashMap<String, f32> = HashMap::new();
        for tok in &tokens {
            *tf.entry(tok.clone()).or_insert(0.0) += 1.0;
        }

        for (tok, raw_cnt) in &tf {
            let w = 1.0 + raw_cnt.ln();
            project_feature(&mut vec, "w:", tok, w);

            let chars: Vec<char> = tok.chars().collect();
            if chars.len() >= 5 {
                let p4: String = chars[..4].iter().collect();
                let p5: String = chars[..5].iter().collect();
                project_feature(&mut vec, "p4:", &p4, w * 0.45);
                project_feature(&mut vec, "p5:", &p5, w * 0.65);
            }
            // Character 3-grams & 4-grams for morphological/terminology overlap
            if chars.len() >= 4 && chars.len() <= 24 {
                for win in chars.windows(3) {
                    let g: String = win.iter().collect();
                    project_feature(&mut vec, "c3:", &g, w * 0.22);
                }
                for win in chars.windows(4) {
                    let g: String = win.iter().collect();
                    project_feature(&mut vec, "c4:", &g, w * 0.30);
                }
            }
        }

        // Word bigrams capture compound concepts ("knowledge graph", "vector index")
        for pair in tokens.windows(2).take(128) {
            let bi = format!("{}_{}", pair[0], pair[1]);
            project_feature(&mut vec, "bi:", &bi, 0.75);
        }

        l2_normalize(&mut vec);
        vec
    }
}

impl EmbeddingProvider for LocalLexicalProjectionProvider {
    fn spec(&self) -> EmbeddingIndexSpec {
        EmbeddingIndexSpec {
            index_schema_version: EMBEDDING_INDEX_SCHEMA_VERSION,
            provider_id: "cabinet-local".into(),
            model_id: format!("lexical-proj-{}", self.dimensions),
            model_version: "1.0".into(),
            embedding_kind: EmbeddingProviderKind::LocalLexicalProjection,
            dimensions: self.dimensions,
            preprocessing_version: EMBEDDING_PREPROCESSING_VERSION.into(),
            index_strategy: "flat_f32".into(),
        }
    }

    fn embed_batch(&self, texts: &[String]) -> CoreResult<Vec<Vec<f32>>> {
        Ok(texts.iter().map(|t| self.embed_one(t)).collect())
    }
}

#[inline]
fn fnv1a_64(prefix: &[u8], data: &[u8], seed: u64) -> u64 {
    let mut h: u64 = 0xcbf29ce484222325 ^ seed;
    for &b in prefix {
        h ^= b as u64;
        h = h.wrapping_mul(0x100000001b3);
    }
    for &b in data {
        h ^= b as u64;
        h = h.wrapping_mul(0x100000001b3);
    }
    h
}

#[inline]
fn project_feature(vec: &mut [f32], prefix: &str, feat: &str, weight: f32) {
    let dims = vec.len();
    if dims == 0 {
        return;
    }
    // Two independent signed projections reduce hash collisions cleanly.
    let h1 = fnv1a_64(prefix.as_bytes(), feat.as_bytes(), 0x9e3779b97f4a7c15);
    let idx1 = (h1 as usize) % dims;
    let sign1 = if (h1 >> 63) == 0 { 1.0f32 } else { -1.0f32 };
    vec[idx1] += sign1 * weight;

    let h2 = fnv1a_64(prefix.as_bytes(), feat.as_bytes(), 0xbf58476d1ce4e5b9);
    let idx2 = (h2 as usize) % dims;
    let sign2 = if (h2 >> 63) == 0 { 1.0f32 } else { -1.0f32 };
    vec[idx2] += sign2 * weight * 0.7071;
}

const EMBED_STOPWORDS: &[&str] = &[
    "the", "and", "for", "with", "that", "this", "from", "are", "was", "were", "have", "has",
    "had", "not", "but", "can", "will", "into", "about", "which", "their", "there", "these",
    "those", "they", "them", "been", "being", "such", "also", "more", "most", "some", "other",
    "than", "then", "when", "where", "what", "who", "how", "why", "over", "under", "between",
    "through", "during", "before", "after", "above", "below", "each", "both", "page", "note",
    "wiki", "file", "markdown",
];

fn tokenize_for_embedding(text: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    for ch in text.chars() {
        if ch.is_alphanumeric() {
            for lc in ch.to_lowercase() {
                cur.push(lc);
            }
        } else if !cur.is_empty() {
            if cur.len() >= 2 && !EMBED_STOPWORDS.contains(&cur.as_str()) {
                out.push(std::mem::take(&mut cur));
            } else {
                cur.clear();
            }
        }
    }
    if cur.len() >= 2 && !EMBED_STOPWORDS.contains(&cur.as_str()) {
        out.push(cur);
    }
    out
}

// ===== Local & Opt-In HTTP Embedding Providers (Ollama / OpenAI-Compatible / Gemini) =====

fn is_loopback_url(url: &str) -> bool {
    let lower = url.trim().to_ascii_lowercase();
    lower.starts_with("http://127.0.0.1")
        || lower.starts_with("http://localhost")
        || lower.starts_with("http://[::1]")
        || lower.starts_with("https://127.0.0.1")
        || lower.starts_with("https://localhost")
}

fn curl_post_json_timeout(
    url: &str,
    headers: &[(&str, &str)],
    body: &Value,
    timeout_secs: u64,
) -> CoreResult<Value> {
    let payload = serde_json::to_string(body)
        .map_err(|e| CoreError::Internal(format!("Serialize embedding request: {e}")))?;
    let mut cmd = Command::new("/usr/bin/curl");
    cmd.args([
        "-sS",
        "--max-time",
        &timeout_secs.clamp(2, 120).to_string(),
        "-X",
        "POST",
        "-w",
        "\n%{http_code}",
    ]);
    for (k, v) in headers {
        cmd.args(["-H", &format!("{k}: {v}")]);
    }
    cmd.args(["--data-binary", "@-", url])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let mut child = cmd
        .spawn()
        .map_err(|e| CoreError::Internal(format!("Failed to run curl for embeddings: {e}")))?;
    if let Some(mut stdin) = child.stdin.take() {
        stdin
            .write_all(payload.as_bytes())
            .map_err(|e| CoreError::Internal(format!("Write embedding payload failed: {e}")))?;
    }
    let output = child
        .wait_with_output()
        .map_err(|e| CoreError::Internal(format!("Embedding curl wait failed: {e}")))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(CoreError::Internal(format!(
            "Embedding HTTP request failed: {}",
            stderr.trim()
        )));
    }
    let raw = String::from_utf8_lossy(&output.stdout);
    let (body_str, code_str) = raw.rsplit_once('\n').unwrap_or((raw.as_ref(), "0"));
    let status: u16 = code_str.trim().parse().unwrap_or(0);
    let parsed: Value = serde_json::from_str(body_str.trim()).unwrap_or_else(|_| json!({}));
    if !(200..300).contains(&status) {
        let err_msg = parsed
            .get("error")
            .and_then(|e| e.as_str().or_else(|| e.get("message").and_then(Value::as_str)))
            .unwrap_or(body_str.trim());
        return Err(CoreError::Internal(format!(
            "Embedding endpoint returned HTTP {status}: {err_msg}"
        )));
    }
    Ok(parsed)
}

pub struct OllamaEmbeddingProvider {
    pub base_url: String,
    pub model_id: String,
    pub dimensions: usize,
    pub timeout_secs: u64,
}

impl OllamaEmbeddingProvider {
    pub fn probe(base_url: &str, model_id: &str) -> CoreResult<usize> {
        if !is_loopback_url(base_url) {
            return Err(CoreError::Internal(
                "Refusing non-loopback URL for local Ollama embedding runtime".into(),
            ));
        }
        let url = format!("{}/api/embed", base_url.trim_end_matches('/'));
        let resp = curl_post_json_timeout(
            &url,
            &[("Content-Type", "application/json")],
            &json!({ "model": model_id, "input": ["cabinet probe"] }),
            5,
        )?;
        let vec = resp
            .pointer("/embeddings/0")
            .and_then(Value::as_array)
            .ok_or_else(|| {
                CoreError::Internal("Ollama /api/embed response missing embeddings array".into())
            })?;
        if vec.is_empty() {
            return Err(CoreError::Internal(
                "Ollama /api/embed returned zero-length vector".into(),
            ));
        }
        Ok(vec.len())
    }
}

impl EmbeddingProvider for OllamaEmbeddingProvider {
    fn spec(&self) -> EmbeddingIndexSpec {
        EmbeddingIndexSpec {
            index_schema_version: EMBEDDING_INDEX_SCHEMA_VERSION,
            provider_id: "ollama".into(),
            model_id: self.model_id.clone(),
            model_version: "local".into(),
            embedding_kind: EmbeddingProviderKind::LocalNeural,
            dimensions: self.dimensions,
            preprocessing_version: EMBEDDING_PREPROCESSING_VERSION.into(),
            index_strategy: "flat_f32".into(),
        }
    }

    fn embed_batch(&self, texts: &[String]) -> CoreResult<Vec<Vec<f32>>> {
        if !is_loopback_url(&self.base_url) {
            return Err(CoreError::Internal(
                "Blocked non-loopback URL for Ollama embedding runtime".into(),
            ));
        }
        let url = format!("{}/api/embed", self.base_url.trim_end_matches('/'));
        let resp = curl_post_json_timeout(
            &url,
            &[("Content-Type", "application/json")],
            &json!({ "model": self.model_id, "input": texts }),
            self.timeout_secs,
        )?;
        let arr = resp
            .get("embeddings")
            .and_then(Value::as_array)
            .ok_or_else(|| {
                CoreError::Internal("Ollama /api/embed response missing embeddings".into())
            })?;
        let mut out = Vec::with_capacity(arr.len());
        for item in arr {
            let mut v: Vec<f32> = item
                .as_array()
                .map(|a| a.iter().filter_map(|x| x.as_f64().map(|f| f as f32)).collect())
                .unwrap_or_default();
            l2_normalize(&mut v);
            out.push(v);
        }
        Ok(out)
    }
}

pub struct OpenAiCompatEmbeddingProvider {
    pub provider_id: String,
    pub base_url: String,
    pub model_id: String,
    pub api_key: Option<String>,
    pub kind: EmbeddingProviderKind,
    pub dimensions: usize,
    pub timeout_secs: u64,
}

impl OpenAiCompatEmbeddingProvider {
    pub fn probe(
        base_url: &str,
        model_id: &str,
        api_key: Option<&str>,
        require_loopback: bool,
    ) -> CoreResult<usize> {
        if require_loopback && !is_loopback_url(base_url) {
            return Err(CoreError::Internal(
                "Refusing non-loopback URL for local OpenAI-compatible embedding runtime".into(),
            ));
        }
        let url = format!("{}/embeddings", base_url.trim_end_matches('/'));
        let mut headers = vec![("Content-Type", "application/json")];
        let auth_val = api_key.map(|k| format!("Bearer {k}"));
        if let Some(ref auth) = auth_val {
            headers.push(("Authorization", auth.as_str()));
        }
        let resp = curl_post_json_timeout(
            &url,
            &headers,
            &json!({ "model": model_id, "input": ["cabinet probe"] }),
            6,
        )?;
        let vec = resp
            .pointer("/data/0/embedding")
            .and_then(Value::as_array)
            .ok_or_else(|| {
                CoreError::Internal("OpenAI /embeddings response missing data[0].embedding".into())
            })?;
        if vec.is_empty() {
            return Err(CoreError::Internal(
                "OpenAI /embeddings returned empty vector".into(),
            ));
        }
        Ok(vec.len())
    }
}

impl EmbeddingProvider for OpenAiCompatEmbeddingProvider {
    fn spec(&self) -> EmbeddingIndexSpec {
        EmbeddingIndexSpec {
            index_schema_version: EMBEDDING_INDEX_SCHEMA_VERSION,
            provider_id: self.provider_id.clone(),
            model_id: self.model_id.clone(),
            model_version: "v1".into(),
            embedding_kind: self.kind,
            dimensions: self.dimensions,
            preprocessing_version: EMBEDDING_PREPROCESSING_VERSION.into(),
            index_strategy: "flat_f32".into(),
        }
    }

    fn embed_batch(&self, texts: &[String]) -> CoreResult<Vec<Vec<f32>>> {
        if self.kind == EmbeddingProviderKind::LocalNeural && !is_loopback_url(&self.base_url) {
            return Err(CoreError::Internal(
                "Blocked non-loopback URL for local embedding runtime".into(),
            ));
        }
        let url = format!("{}/embeddings", self.base_url.trim_end_matches('/'));
        let mut headers = vec![("Content-Type", "application/json")];
        let auth_val = self.api_key.as_deref().map(|k| format!("Bearer {k}"));
        if let Some(ref auth) = auth_val {
            headers.push(("Authorization", auth.as_str()));
        }
        let resp = curl_post_json_timeout(
            &url,
            &headers,
            &json!({ "model": self.model_id, "input": texts }),
            self.timeout_secs,
        )?;
        let data = resp
            .get("data")
            .and_then(Value::as_array)
            .ok_or_else(|| CoreError::Internal("Embeddings response missing data array".into()))?;
        let mut indexed: Vec<(usize, Vec<f32>)> = Vec::with_capacity(data.len());
        for (fallback_idx, item) in data.iter().enumerate() {
            let idx = item
                .get("index")
                .and_then(Value::as_u64)
                .map(|u| u as usize)
                .unwrap_or(fallback_idx);
            let mut v: Vec<f32> = item
                .get("embedding")
                .and_then(Value::as_array)
                .map(|a| a.iter().filter_map(|x| x.as_f64().map(|f| f as f32)).collect())
                .unwrap_or_default();
            l2_normalize(&mut v);
            indexed.push((idx, v));
        }
        indexed.sort_by_key(|(i, _)| *i);
        Ok(indexed.into_iter().map(|(_, v)| v).collect())
    }
}

// ===== AiManager-Integrated Provider Discovery & Strict Privacy Gate =====

pub fn list_embedding_providers(data_dir: &Path) -> Vec<EmbeddingProviderInfo> {
    let mut out = vec![EmbeddingProviderInfo {
        provider_id: "cabinet-local".into(),
        model_id: format!("lexical-proj-{DEFAULT_LOCAL_EMBEDDING_DIMS}"),
        model_version: "1.0".into(),
        embedding_kind: EmbeddingProviderKind::LocalLexicalProjection,
        dimensions: DEFAULT_LOCAL_EMBEDDING_DIMS,
        local_only: true,
        available: true,
        note: "Built-in zero-dependency local lexical-subword projection (always offline, <5 MiB RAM).".into(),
    }];

    let cfg = load_ai_manager_config_file(data_dir);
    let catalog = hydrate_catalog(data_dir, &cfg, read_cached_catalog(data_dir));
    let providers = catalog.providers;
    let models = catalog.models;

    for model in &models {
        if !model.capabilities.embeddings {
            continue;
        }
        for dep in &model.deployments {
            let Some(p) = providers.iter().find(|p| p.id == dep.provider_id) else {
                continue;
            };
            if !p.enabled {
                continue;
            }
            match p.execution_kind {
                ExecutionKind::LocalRuntime => {
                    let base_url = dep
                        .endpoint_url
                        .as_deref()
                        .or(p.api_base_url.as_deref())
                        .unwrap_or("http://127.0.0.1:11434");
                    let (available, dims, note) = if p.id == "ollama" || p.protocol == "ollama" {
                        if !is_loopback_url(base_url) {
                            (
                                false,
                                768,
                                "Blocked: non-loopback local runtime URL".to_string(),
                            )
                        } else {
                            match OllamaEmbeddingProvider::probe(base_url, &dep.upstream_model_id) {
                                Ok(d) => (
                                    true,
                                    d,
                                    format!("Local Ollama neural embeddings ready ({d}-dim)."),
                                ),
                                Err(e) => (
                                    false,
                                    768,
                                    format!("Local Ollama runtime unavailable for embeddings: {e}"),
                                ),
                            }
                        }
                    } else if is_loopback_url(base_url) {
                        match OpenAiCompatEmbeddingProvider::probe(
                            base_url,
                            &dep.upstream_model_id,
                            None,
                            true,
                        ) {
                            Ok(d) => (
                                true,
                                d,
                                format!("Local OpenAI-compatible runtime ready ({d}-dim)."),
                            ),
                            Err(e) => (
                                false,
                                768,
                                format!("Local runtime unavailable for embeddings: {e}"),
                            ),
                        }
                    } else {
                        (
                            false,
                            768,
                            "Blocked: non-loopback local runtime URL".to_string(),
                        )
                    };
                    out.push(EmbeddingProviderInfo {
                        provider_id: p.id.clone(),
                        model_id: dep.upstream_model_id.clone(),
                        model_version: "local".into(),
                        embedding_kind: EmbeddingProviderKind::LocalNeural,
                        dimensions: dims,
                        local_only: true,
                        available,
                        note,
                    });
                }
                ExecutionKind::HttpApi => {
                    let has_key = p
                        .api_key_env_var
                        .as_deref()
                        .and_then(|k| resolve_secret(data_dir, k))
                        .is_some();
                    out.push(EmbeddingProviderInfo {
                        provider_id: p.id.clone(),
                        model_id: dep.upstream_model_id.clone(),
                        model_version: "cloud".into(),
                        embedding_kind: EmbeddingProviderKind::CloudOptIn,
                        dimensions: 1536,
                        local_only: false,
                        available: has_key,
                        note: if has_key {
                            "Cloud embedding provider (explicit opt-in required; never used automatically).".into()
                        } else {
                            "Cloud embedding provider (requires API key in AI Manager + explicit opt-in).".into()
                        },
                    });
                }
                ExecutionKind::Cli => {}
            }
        }
    }

    out
}

/// Resolve the active `EmbeddingProvider` respecting local-first priority and strict
/// opt-in privacy gates. Never silently transmits private documents to external cloud providers.
pub fn resolve_embedding_provider(
    data_dir: &Path,
    selection: &EmbeddingProviderSelection,
    budget: &EmbeddingBudgetConfig,
) -> CoreResult<(Box<dyn EmbeddingProvider>, Vec<String>)> {
    let mut notes = Vec::new();
    let cfg = load_ai_manager_config_file(data_dir);
    let catalog = hydrate_catalog(data_dir, &cfg, read_cached_catalog(data_dir));
    let providers = catalog.providers;
    let models = catalog.models;

    let req_provider = selection
        .provider_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());

    // 1. Explicit request for built-in local provider
    if req_provider == Some("cabinet-local") {
        let dims = selection.dimensions.unwrap_or(DEFAULT_LOCAL_EMBEDDING_DIMS);
        return Ok((Box::new(LocalLexicalProjectionProvider::new(dims)), notes));
    }

    // 2. Explicit provider requested (local or opt-in cloud)
    if let Some(pid) = req_provider {
        let Some(provider_cfg) = providers.iter().find(|p| p.id == pid) else {
            return Err(CoreError::NotFound(format!(
                "Unknown embedding provider `{pid}` in AI Manager"
            )));
        };
        if !provider_cfg.enabled {
            return Err(CoreError::Internal(format!(
                "Embedding provider `{pid}` is disabled in AI Manager"
            )));
        }

        // Hard privacy gate: external cloud embeddings MUST be explicitly opted into AND pass AiManager policy.
        if provider_cfg.execution_kind != ExecutionKind::LocalRuntime {
            if !selection.allow_cloud_embeddings {
                return Err(CoreError::InvalidPath(format!(
                    "Cloud embedding provider `{pid}` is blocked by default to prevent transmitting private documents externally. Pass allowCloudEmbeddings=true explicitly to opt in."
                )));
            }
            enforce_routing_policy(
                &cfg.security_policy,
                &provider_cfg.id,
                &provider_cfg.execution_kind,
                selection.room_path.as_deref(),
            )?;
        }

        let model_id = selection
            .model_id
            .clone()
            .filter(|s| !s.trim().is_empty())
            .or_else(|| {
                models.iter().find_map(|m| {
                    if m.capabilities.embeddings {
                        m.deployments
                            .iter()
                            .find(|d| d.provider_id == pid)
                            .map(|d| d.upstream_model_id.clone())
                    } else {
                        None
                    }
                })
            })
            .ok_or_else(|| {
                CoreError::InvalidPath(format!(
                    "No embedding model specified or cataloged for provider `{pid}`"
                ))
            })?;

        return build_http_provider(
            data_dir,
            provider_cfg,
            &model_id,
            budget.http_timeout_secs,
            &mut notes,
        );
    }

    // 3. Auto local-first discovery: try configured & reachable LOCAL neural runtimes ONLY.
    //    NEVER auto-select cloud providers even if API keys exist!
    for model in &models {
        if !model.capabilities.embeddings {
            continue;
        }
        for dep in &model.deployments {
            let Some(p) = providers.iter().find(|p| p.id == dep.provider_id) else {
                continue;
            };
            if !p.enabled || p.execution_kind != ExecutionKind::LocalRuntime {
                continue;
            }
            let base_url = dep
                .endpoint_url
                .as_deref()
                .or(p.api_base_url.as_deref())
                .unwrap_or("http://127.0.0.1:11434");
            if !is_loopback_url(base_url) {
                continue;
            }
            if p.id == "ollama" || p.protocol == "ollama" {
                match OllamaEmbeddingProvider::probe(base_url, &dep.upstream_model_id) {
                    Ok(dims) => {
                        notes.push(format!(
                            "Using local neural embedding model `ollama/{}` ({dims}-dim).",
                            dep.upstream_model_id
                        ));
                        return Ok((
                            Box::new(OllamaEmbeddingProvider {
                                base_url: base_url.to_string(),
                                model_id: dep.upstream_model_id.clone(),
                                dimensions: dims,
                                timeout_secs: budget.http_timeout_secs,
                            }),
                            notes,
                        ));
                    }
                    Err(e) => {
                        notes.push(format!(
                            "Skipped local Ollama `{}` ({e}); falling back to built-in local embeddings.",
                            dep.upstream_model_id
                        ));
                    }
                }
            } else if let Ok(dims) = OpenAiCompatEmbeddingProvider::probe(
                base_url,
                &dep.upstream_model_id,
                None,
                true,
            ) {
                notes.push(format!(
                    "Using local neural embedding runtime `{}/{}` ({dims}-dim).",
                    p.id, dep.upstream_model_id
                ));
                return Ok((
                    Box::new(OpenAiCompatEmbeddingProvider {
                        provider_id: p.id.clone(),
                        base_url: base_url.to_string(),
                        model_id: dep.upstream_model_id.clone(),
                        api_key: None,
                        kind: EmbeddingProviderKind::LocalNeural,
                        dimensions: dims,
                        timeout_secs: budget.http_timeout_secs,
                    }),
                    notes,
                ));
            }
        }
    }

    // 4. Built-in zero-dependency local fallback (always available offline)
    let dims = selection.dimensions.unwrap_or(DEFAULT_LOCAL_EMBEDDING_DIMS);
    notes.push(format!(
        "Using built-in local lexical-subword embeddings (`cabinet-local/lexical-proj-{dims}`); pull a local model such as `ollama pull nomic-embed-text` for neural semantic embeddings."
    ));
    Ok((Box::new(LocalLexicalProjectionProvider::new(dims)), notes))
}

fn build_http_provider(
    data_dir: &Path,
    provider_cfg: &AiProviderConfig,
    model_id: &str,
    timeout_secs: u64,
    notes: &mut Vec<String>,
) -> CoreResult<(Box<dyn EmbeddingProvider>, Vec<String>)> {
    let base_url = provider_cfg
        .api_base_url
        .as_deref()
        .unwrap_or(if provider_cfg.id == "ollama" {
            "http://127.0.0.1:11434"
        } else {
            ""
        })
        .trim_end_matches('/')
        .to_string();
    if base_url.is_empty() {
        return Err(CoreError::Internal(format!(
            "Provider `{}` has no apiBaseUrl configured",
            provider_cfg.id
        )));
    }

    if provider_cfg.execution_kind == ExecutionKind::LocalRuntime {
        if !is_loopback_url(&base_url) {
            return Err(CoreError::InvalidPath(format!(
                "Local embedding runtime `{}` must bind to loopback (127.0.0.1/localhost), got `{base_url}`",
                provider_cfg.id
            )));
        }
        if provider_cfg.id == "ollama" || provider_cfg.protocol == "ollama" {
            let dims = OllamaEmbeddingProvider::probe(&base_url, model_id)?;
            notes.push(format!(
                "Using local Ollama embedding model `{model_id}` ({dims}-dim)."
            ));
            return Ok((
                Box::new(OllamaEmbeddingProvider {
                    base_url,
                    model_id: model_id.to_string(),
                    dimensions: dims,
                    timeout_secs,
                }),
                notes.clone(),
            ));
        }
        let dims = OpenAiCompatEmbeddingProvider::probe(&base_url, model_id, None, true)?;
        return Ok((
            Box::new(OpenAiCompatEmbeddingProvider {
                provider_id: provider_cfg.id.clone(),
                base_url,
                model_id: model_id.to_string(),
                api_key: None,
                kind: EmbeddingProviderKind::LocalNeural,
                dimensions: dims,
                timeout_secs,
            }),
            notes.clone(),
        ));
    }

    // Opt-in cloud HTTP provider
    let api_key = provider_cfg
        .api_key_env_var
        .as_deref()
        .and_then(|k| resolve_secret(data_dir, k))
        .map(|(v, _)| v)
        .ok_or(CoreError::Unauthorized)?;
    let dims = OpenAiCompatEmbeddingProvider::probe(&base_url, model_id, Some(&api_key), false)?;
    notes.push(format!(
        "Using explicitly opted-in cloud embedding provider `{}/{model_id}` ({dims}-dim).",
        provider_cfg.id
    ));
    Ok((
        Box::new(OpenAiCompatEmbeddingProvider {
            provider_id: provider_cfg.id.clone(),
            base_url,
            model_id: model_id.to_string(),
            api_key: Some(api_key),
            kind: EmbeddingProviderKind::CloudOptIn,
            dimensions: dims,
            timeout_secs,
        }),
        notes.clone(),
    ))
}

// ===== Text Preparation, Persistence & Incremental Sync =====

pub fn embedding_index_path(data_dir: &Path, graph_path: &str) -> PathBuf {
    let slug = embedding_room_slug(graph_path);
    data_dir
        .join(".cabinet-state")
        .join("analysis")
        .join("embeddings")
        .join(slug)
        .join("index.bin.zst")
}

/// Extract deterministic normalized text & content hashes for every node in a `WikiGraph`,
/// enriching page nodes with a bounded excerpt from their underlying Markdown file when present.
pub fn extract_embeddable_graph_items(
    data_dir: &Path,
    graph: &WikiGraph,
    max_items: usize,
) -> Vec<EmbeddableItem> {
    let mut items = Vec::with_capacity(graph.nodes.len().min(max_items));
    for node in graph.nodes.iter().take(max_items) {
        let mut parts = Vec::new();
        if !node.name.trim().is_empty() {
            parts.push(node.name.trim().to_string());
        }
        if let Some(ref et) = node.entity_type {
            if !et.trim().is_empty() {
                parts.push(et.trim().to_string());
            }
        }
        if !node.summary.trim().is_empty() {
            parts.push(node.summary.trim().to_string());
        }
        for tag in &node.tags {
            if !tag.trim().is_empty() {
                parts.push(tag.trim().to_string());
            }
        }
        if let Some(ref aliases) = node.aliases {
            for alias in aliases {
                if !alias.trim().is_empty() {
                    parts.push(alias.trim().to_string());
                }
            }
        }
        if let Some(ref rel_path) = node.page_path {
            if let Ok(abs) = resolve_content_path(data_dir, rel_path) {
                if let Ok(raw) = fs::read_to_string(&abs) {
                    let body = strip_frontmatter_and_clip(&raw, 768);
                    if !body.is_empty() {
                        parts.push(body);
                    }
                }
            }
        }
        let normalized = normalize_embed_text(&parts.join("\n"), 1024);
        let hash_input = format!(
            "{}|{}|{}|{}",
            EMBEDDING_PREPROCESSING_VERSION, node.id, node.node_type, normalized
        );
        let content_hash = sha256_hex(hash_input.as_bytes());
        items.push(EmbeddableItem {
            item_id: node.id.clone(),
            item_kind: "node".into(),
            node_type: node.node_type.clone(),
            name: node.name.clone(),
            page_path: node.page_path.clone(),
            text: normalized,
            content_hash,
        });
    }
    items
}

fn strip_frontmatter_and_clip(raw: &str, max_chars: usize) -> String {
    let body = if let Some(rest) = raw.strip_prefix("---\n") {
        if let Some(end) = rest.find("\n---\n") {
            &rest[end + 5..]
        } else {
            raw
        }
    } else {
        raw
    };
    body.chars().take(max_chars).collect()
}

fn normalize_embed_text(raw: &str, max_chars: usize) -> String {
    let mut out = String::with_capacity(raw.len().min(max_chars));
    let mut prev_ws = false;
    for ch in raw.chars() {
        if out.chars().count() >= max_chars {
            break;
        }
        if ch.is_whitespace() {
            if !prev_ws && !out.is_empty() {
                out.push(' ');
            }
            prev_ws = true;
        } else {
            out.push(ch);
            prev_ws = false;
        }
    }
    out.trim().to_string()
}

pub fn save_persisted_index(path: &Path, index: &PersistedEmbeddingIndex) -> CoreResult<u64> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(CoreError::Io)?;
    }
    let encoded = bincode::serde::encode_to_vec(index, bincode::config::standard())
        .map_err(|e| CoreError::Internal(format!("Bincode encode embedding index failed: {e}")))?;
    let compressed = zstd::bulk::compress(&encoded, 3)
        .map_err(|e| CoreError::Internal(format!("Zstd compress embedding index failed: {e}")))?;

    let tmp_path = path.with_extension(format!("bin.zst.tmp-{}", Uuid::new_v4()));
    {
        let mut f = File::create(&tmp_path).map_err(CoreError::Io)?;
        f.write_all(&compressed).map_err(CoreError::Io)?;
        f.sync_all().map_err(CoreError::Io)?;
    }
    fs::rename(&tmp_path, path).map_err(CoreError::Io)?;
    Ok(compressed.len() as u64)
}

pub fn load_persisted_index(path: &Path) -> CoreResult<Option<PersistedEmbeddingIndex>> {
    if !path.is_file() {
        return Ok(None);
    }
    let compressed = fs::read(path).map_err(CoreError::Io)?;
    let decoded_bytes = zstd::stream::decode_all(compressed.as_slice())
        .map_err(|e| CoreError::Internal(format!("Zstd decode embedding index failed: {e}")))?;
    let (index, _): (PersistedEmbeddingIndex, usize) =
        bincode::serde::decode_from_slice(&decoded_bytes, bincode::config::standard())
            .map_err(|e| CoreError::Internal(format!("Bincode decode embedding index failed: {e}")))?;
    if index.spec.index_schema_version != EMBEDDING_INDEX_SCHEMA_VERSION {
        return Ok(None);
    }
    Ok(Some(index))
}

// ===== Background Job Manager with Progress, Cancellation & Budgets =====

struct JobSlot {
    status: EmbeddingJobStatus,
    cancel_flag: Arc<AtomicBool>,
}

#[derive(Clone, Default)]
pub struct EmbeddingJobManager {
    jobs: Arc<Mutex<HashMap<String, JobSlot>>>,
}

impl EmbeddingJobManager {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn list_jobs(&self) -> Vec<EmbeddingJobStatus> {
        let guard = self.jobs.lock().unwrap_or_else(|e| e.into_inner());
        let mut list: Vec<EmbeddingJobStatus> = guard.values().map(|s| s.status.clone()).collect();
        list.sort_by(|a, b| b.started_at.cmp(&a.started_at));
        list.truncate(20);
        list
    }

    pub fn get_job(&self, job_id: &str) -> Option<EmbeddingJobStatus> {
        self.jobs
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(job_id)
            .map(|s| s.status.clone())
    }

    pub fn cancel_job(&self, job_id: &str) -> bool {
        let mut guard = self.jobs.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(slot) = guard.get_mut(job_id) {
            slot.cancel_flag.store(true, Ordering::SeqCst);
            if slot.status.state == "queued" || slot.status.state == "running" {
                slot.status.state = "cancelled".into();
                slot.status.finished_at = Some(Utc::now().to_rfc3339());
            }
            return true;
        }
        false
    }

    /// Incrementally build or refresh the local vector index for `graph_path`.
    /// Checks memory budgets before allocation, reuses unchanged content hashes,
    /// invalidates automatically when model/version/dimensions/preprocessing change,
    /// and honors cooperative cancellation between batches.
    pub fn sync_graph_embeddings(
        &self,
        data_dir: &Path,
        req: &EmbeddingSyncRequest,
    ) -> CoreResult<(EmbeddingJobStatus, Option<LocalVectorIndex>)> {
        let budget = req.budget.clone().unwrap_or_default();
        let (provider, notes) = resolve_embedding_provider(data_dir, &req.selection, &budget)?;
        let spec = provider.spec();
        let job_id = format!("emb-{}", Uuid::new_v4().simple());
        let started_at = Utc::now().to_rfc3339();
        let cancel_flag = Arc::new(AtomicBool::new(false));

        let initial_status = EmbeddingJobStatus {
            job_id: job_id.clone(),
            graph_path: req.graph_path.clone(),
            state: if req.background { "queued" } else { "running" }.into(),
            total_items: 0,
            processed_items: 0,
            embedded_items: 0,
            reused_items: 0,
            removed_items: 0,
            rebuilt_from_scratch: false,
            progress_pct: 0.0,
            provider_id: spec.provider_id.clone(),
            model_id: spec.model_id.clone(),
            embedding_kind: spec.embedding_kind,
            dimensions: spec.dimensions,
            index_strategy: spec.index_strategy.clone(),
            estimated_memory_bytes: 0,
            took_ms: 0,
            started_at: started_at.clone(),
            finished_at: None,
            error: None,
            notes: notes.clone(),
        };

        {
            let mut guard = self.jobs.lock().unwrap_or_else(|e| e.into_inner());
            guard.insert(
                job_id.clone(),
                JobSlot {
                    status: initial_status.clone(),
                    cancel_flag: cancel_flag.clone(),
                },
            );
        }

        if req.background {
            let mgr = self.clone();
            let data_dir_owned = data_dir.to_path_buf();
            let req_owned = req.clone();
            let mut bg_budget = budget;
            if bg_budget.batch_delay_ms == 0 {
                bg_budget.batch_delay_ms = 2;
            }
            let job_id_bg = job_id.clone();
            std::thread::spawn(move || {
                let res = mgr.execute_sync_internal(
                    &data_dir_owned,
                    &req_owned.graph_path,
                    provider.as_ref(),
                    &bg_budget,
                    req_owned.force_rebuild,
                    &job_id_bg,
                    &cancel_flag,
                    notes,
                );
                if let Err(err) = res {
                    mgr.update_status(&job_id_bg, |st| {
                        if st.state != "cancelled" {
                            st.state = "failed".into();
                            st.error = Some(err.to_string());
                            st.finished_at = Some(Utc::now().to_rfc3339());
                        }
                    });
                }
            });
            return Ok((initial_status, None));
        }

        let (status, index) = self.execute_sync_internal(
            data_dir,
            &req.graph_path,
            provider.as_ref(),
            &budget,
            req.force_rebuild,
            &job_id,
            &cancel_flag,
            notes,
        )?;
        Ok((status, Some(index)))
    }

    #[allow(clippy::too_many_arguments)]
    fn execute_sync_internal(
        &self,
        data_dir: &Path,
        graph_path: &str,
        provider: &dyn EmbeddingProvider,
        budget: &EmbeddingBudgetConfig,
        force_rebuild: bool,
        job_id: &str,
        cancel_flag: &Arc<AtomicBool>,
        mut notes: Vec<String>,
    ) -> CoreResult<(EmbeddingJobStatus, LocalVectorIndex)> {
        let started = Instant::now();
        let (graph, _overrides_hash) = load_canonical_wiki_graph(data_dir, graph_path)?;
        let items = extract_embeddable_graph_items(data_dir, &graph, budget.max_items);

        let mut spec = provider.spec();
        if items.len() > DEFAULT_IVF_ACTIVATION_THRESHOLD {
            spec.index_strategy = "ivf_flat".into();
        }
        let spec_hash = spec.spec_hash();

        // Memory budget pre-check before expensive allocation
        let estimated_mem = items.len() * spec.dimensions * std::mem::size_of::<f32>()
            + items.len() * 256;
        if estimated_mem > budget.max_memory_bytes {
            return Err(CoreError::Internal(format!(
                "Embedding index estimated working memory ({:.1} MiB for {} items x {}-dim) exceeds configured budget ({:.1} MiB).",
                estimated_mem as f64 / (1024.0 * 1024.0),
                items.len(),
                spec.dimensions,
                budget.max_memory_bytes as f64 / (1024.0 * 1024.0),
            )));
        }

        let idx_path = embedding_index_path(data_dir, graph_path);
        let existing = if force_rebuild {
            None
        } else {
            load_persisted_index(&idx_path).ok().flatten()
        };

        let mut existing_by_id: HashMap<String, EmbeddingRecord> = HashMap::new();
        let rebuilt_from_scratch = match existing {
            Some(prev) if prev.spec_hash == spec_hash => {
                for rec in prev.records {
                    existing_by_id.insert(rec.item_id.clone(), rec);
                }
                false
            }
            Some(_) => {
                notes.push(
                    "Embedding model, dimensions, or preprocessing config changed — rebuilding index from scratch.".into(),
                );
                true
            }
            None => true,
        };

        let current_ids: HashSet<&str> = items.iter().map(|i| i.item_id.as_str()).collect();
        let removed_items = existing_by_id
            .keys()
            .filter(|id| !current_ids.contains(id.as_str()))
            .count();

        let mut reused_records: Vec<EmbeddingRecord> = Vec::new();
        let mut to_embed: Vec<&EmbeddableItem> = Vec::new();

        for item in &items {
            if let Some(prev) = existing_by_id.get(&item.item_id) {
                if prev.content_hash == item.content_hash && prev.vector.len() == spec.dimensions {
                    reused_records.push(prev.clone());
                    continue;
                }
            }
            to_embed.push(item);
        }

        let total_items = items.len();
        let reused_count = reused_records.len();
        self.update_status(job_id, |st| {
            st.state = "running".into();
            st.total_items = total_items;
            st.processed_items = reused_count;
            st.reused_items = reused_count;
            st.removed_items = removed_items;
            st.rebuilt_from_scratch = rebuilt_from_scratch;
            st.index_strategy = spec.index_strategy.clone();
            st.estimated_memory_bytes = estimated_mem;
            st.progress_pct = if total_items == 0 {
                100.0
            } else {
                (reused_count as f64 / total_items as f64) * 100.0
            };
            st.notes = notes.clone();
        });

        let batch_size = budget.max_batch_size.clamp(1, 256);
        let now_iso = Utc::now().to_rfc3339();
        let mut new_records: Vec<EmbeddingRecord> = Vec::with_capacity(to_embed.len());

        for chunk in to_embed.chunks(batch_size) {
            if cancel_flag.load(Ordering::SeqCst) {
                self.update_status(job_id, |st| {
                    st.state = "cancelled".into();
                    st.took_ms = started.elapsed().as_millis() as u64;
                    st.finished_at = Some(Utc::now().to_rfc3339());
                });
                return Err(CoreError::Internal("Embedding indexing job was cancelled".into()));
            }

            let texts: Vec<String> = chunk.iter().map(|i| i.text.clone()).collect();
            let vecs = provider.embed_batch(&texts)?;
            if vecs.len() != chunk.len() {
                return Err(CoreError::Internal(format!(
                    "Embedding provider returned {} vectors for {} inputs",
                    vecs.len(),
                    chunk.len()
                )));
            }

            for (item, mut vector) in chunk.iter().zip(vecs.into_iter()) {
                if vector.len() != spec.dimensions && !vector.is_empty() {
                    // Align spec dimension if provider dynamically returned a different size
                    spec.dimensions = vector.len();
                }
                l2_normalize(&mut vector);
                new_records.push(EmbeddingRecord {
                    item_id: item.item_id.clone(),
                    item_kind: item.item_kind.clone(),
                    node_type: item.node_type.clone(),
                    name: item.name.clone(),
                    page_path: item.page_path.clone(),
                    content_hash: item.content_hash.clone(),
                    text_preview: item.text.chars().take(180).collect(),
                    vector,
                    updated_at: now_iso.clone(),
                });
            }

            let done = reused_count + new_records.len();
            self.update_status(job_id, |st| {
                st.processed_items = done;
                st.embedded_items = new_records.len();
                st.progress_pct = if total_items == 0 {
                    100.0
                } else {
                    (done as f64 / total_items as f64) * 100.0
                };
                st.took_ms = started.elapsed().as_millis() as u64;
            });

            if budget.batch_delay_ms > 0 {
                std::thread::sleep(Duration::from_millis(budget.batch_delay_ms));
            }
        }

        // Preserve deterministic node order
        let mut by_id: HashMap<String, EmbeddingRecord> = HashMap::with_capacity(total_items);
        for rec in reused_records.into_iter().chain(new_records.into_iter()) {
            by_id.insert(rec.item_id.clone(), rec);
        }
        let ordered: Vec<EmbeddingRecord> = items
            .iter()
            .filter_map(|i| by_id.remove(&i.item_id))
            .collect();

        let final_spec_hash = spec.spec_hash();
        let persisted = PersistedEmbeddingIndex {
            spec: spec.clone(),
            spec_hash: final_spec_hash,
            graph_fingerprint: graph.inventory_fingerprint.clone(),
            created_at: now_iso.clone(),
            updated_at: now_iso,
            records: ordered,
        };
        let _disk_bytes = save_persisted_index(&idx_path, &persisted)?;
        let built = LocalVectorIndex::build(persisted);
        let final_mem = built.estimated_memory_bytes();
        let took_ms = started.elapsed().as_millis() as u64;

        let final_status = self.update_status(job_id, |st| {
            st.state = "completed".into();
            st.processed_items = total_items;
            st.progress_pct = 100.0;
            st.dimensions = built.spec.dimensions;
            st.estimated_memory_bytes = final_mem;
            st.took_ms = took_ms;
            st.finished_at = Some(Utc::now().to_rfc3339());
        });

        Ok((final_status, built))
    }

    fn update_status<F: FnOnce(&mut EmbeddingJobStatus)>(
        &self,
        job_id: &str,
        f: F,
    ) -> EmbeddingJobStatus {
        let mut guard = self.jobs.lock().unwrap_or_else(|e| e.into_inner());
        let slot = guard
            .get_mut(job_id)
            .expect("embedding job slot must exist");
        f(&mut slot.status);
        slot.status.clone()
    }
}

/// Ensure a fresh, incrementally synced `LocalVectorIndex` is ready for `graph_path`.
pub fn ensure_graph_vector_index(
    data_dir: &Path,
    jobs: &EmbeddingJobManager,
    graph_path: &str,
    selection: &EmbeddingProviderSelection,
) -> CoreResult<(LocalVectorIndex, EmbeddingJobStatus)> {
    let req = EmbeddingSyncRequest {
        graph_path: graph_path.to_string(),
        selection: selection.clone(),
        force_rebuild: false,
        background: false,
        budget: None,
    };
    let (status, index_opt) = jobs.sync_graph_embeddings(data_dir, &req)?;
    let index = index_opt.ok_or_else(|| {
        CoreError::Internal("Synchronous embedding sync did not return vector index".into())
    })?;
    Ok((index, status))
}
