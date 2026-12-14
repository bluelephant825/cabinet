use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};

use chrono::Utc;
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;
use uuid::Uuid;

use cabinet_core::error::{CoreError, CoreResult};

use crate::graph::{EntityTypeOverrideEntry, GraphDelta, WikiGraph};

pub const GRAPH_SNAPSHOT_SCHEMA_VERSION: u32 = 2;
const DEFAULT_MAX_SNAPSHOTS: usize = 50;
const DEFAULT_MAX_TOTAL_BYTES: u64 = 256 * 1024 * 1024; // 256 MiB per cabinet

/// Configurable retention policy and storage bounds for mandatory historical graph snapshots.
#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotRetentionPolicy {
    /// Maximum number of snapshots retained per cabinet (always >= 1).
    pub max_snapshots: usize,
    /// Maximum total compressed storage bytes retained per cabinet (safe pruning never deletes the last valid snapshot).
    pub max_total_bytes: u64,
}

impl Default for SnapshotRetentionPolicy {
    fn default() -> Self {
        Self {
            max_snapshots: DEFAULT_MAX_SNAPSHOTS,
            max_total_bytes: DEFAULT_MAX_TOTAL_BYTES,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct GraphSnapshotEntry {
    pub snapshot_id: String,
    pub snapshot_schema_version: u32,
    pub canonical_schema_version: u32,
    pub cabinet_id: String,
    pub captured_at: String,
    pub graph_generated_at: String,
    pub inventory_fingerprint: String,
    pub overrides_hash: String,
    #[serde(default)]
    pub override_count: usize,
    /// `true` for the initial baseline snapshot captured when snapshot history is first enabled for a cabinet.
    #[serde(default)]
    pub is_baseline: bool,
    pub node_count: usize,
    pub edge_count: usize,
    pub explicit_edges: usize,
    pub inferred_edges: usize,
    pub compressed_bytes: u64,
    pub file_name: String,
}

/// Independently recoverable historical snapshot payload containing both the
/// effective `WikiGraph` (with overrides applied) and the exact entity-override
/// entries active when the snapshot was captured.
#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct RecoveredGraphSnapshot {
    pub snapshot_schema_version: u32,
    pub snapshot_id: String,
    pub captured_at: String,
    pub overrides_hash: String,
    #[serde(default)]
    pub entity_overrides: Vec<EntityTypeOverrideEntry>,
    pub graph: WikiGraph,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct GraphSnapshotManifest {
    pub snapshot_schema_version: u32,
    pub cabinet_id: String,
    pub entries: Vec<GraphSnapshotEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct GraphSnapshotDiff {
    pub from_snapshot_id: String,
    pub to_snapshot_id: String,
    pub from_captured_at: String,
    pub to_captured_at: String,
    #[serde(default)]
    pub overrides_changed: bool,
    pub added_nodes: usize,
    pub updated_nodes: usize,
    pub removed_nodes: usize,
    pub added_edges: usize,
    pub updated_edges: usize,
    pub removed_edges: usize,
    pub added_node_ids: Vec<String>,
    pub removed_node_ids: Vec<String>,
    pub node_type_delta: BTreeMap<String, i64>,
    pub edge_type_delta: BTreeMap<String, i64>,
}

/// Compact, versioned, independently recoverable historical graph snapshot store
/// under `<data_dir>/.cabinet-state/analysis/snapshots/<cabinet_slug>/`.
///
/// Each snapshot is a zstd-compressed canonical `WikiGraph` JSON payload paired
/// with a manifest so temporal analysis can reconstruct past graph states even
/// after relationships or nodes have been modified or deleted.
#[derive(Clone)]
pub struct GraphSnapshotStore {
    root_dir: PathBuf,
    policy: SnapshotRetentionPolicy,
}

impl GraphSnapshotStore {
    pub fn new(data_dir: &Path) -> Self {
        Self::with_policy(data_dir, SnapshotRetentionPolicy::default())
    }

    pub fn with_policy(data_dir: &Path, mut policy: SnapshotRetentionPolicy) -> Self {
        policy.max_snapshots = policy.max_snapshots.max(1);
        Self {
            root_dir: data_dir
                .join(".cabinet-state")
                .join("analysis")
                .join("snapshots"),
            policy,
        }
    }

    pub fn policy(&self) -> SnapshotRetentionPolicy {
        self.policy.clone()
    }

    /// Relative path under `data_dir` to a snapshot payload (e.g. `.cabinet-state/analysis/snapshots/<slug>/<file>`).
    pub fn relative_payload_path(&self, cabinet_id: &str, file_name: &str) -> String {
        format!(
            ".cabinet-state/analysis/snapshots/{}/{}",
            Self::cabinet_slug(cabinet_id),
            file_name
        )
    }

    /// Return the latest snapshot entry for a cabinet, if any exists.
    pub fn latest(&self, cabinet_id: &str) -> CoreResult<Option<GraphSnapshotEntry>> {
        let manifest = self.load_manifest(cabinet_id)?;
        Ok(manifest.entries.last().cloned())
    }

    fn cabinet_slug(cabinet_id: &str) -> String {
        let s: String = cabinet_id
            .chars()
            .map(|c| {
                if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                    c.to_ascii_lowercase()
                } else {
                    '_'
                }
            })
            .collect();
        if s.is_empty() {
            "default".to_string()
        } else {
            s
        }
    }

    fn cabinet_dir(&self, cabinet_id: &str) -> PathBuf {
        self.root_dir.join(Self::cabinet_slug(cabinet_id))
    }

    fn manifest_path(&self, cabinet_id: &str) -> PathBuf {
        self.cabinet_dir(cabinet_id).join("manifest.json")
    }

    fn load_manifest(&self, cabinet_id: &str) -> CoreResult<GraphSnapshotManifest> {
        let path = self.manifest_path(cabinet_id);
        if !path.is_file() {
            return Ok(GraphSnapshotManifest {
                snapshot_schema_version: GRAPH_SNAPSHOT_SCHEMA_VERSION,
                cabinet_id: cabinet_id.to_string(),
                entries: Vec::new(),
            });
        }
        let raw = fs::read_to_string(&path)?;
        let manifest: GraphSnapshotManifest = serde_json::from_str(&raw).map_err(|e| {
            CoreError::Internal(format!("Corrupt graph snapshot manifest: {e}"))
        })?;
        Ok(manifest)
    }

    fn save_manifest(&self, manifest: &GraphSnapshotManifest) -> CoreResult<()> {
        let dir = self.cabinet_dir(&manifest.cabinet_id);
        fs::create_dir_all(&dir)?;
        let tmp = dir.join(format!(".manifest-{}.tmp", Uuid::new_v4()));
        let bytes = serde_json::to_vec_pretty(manifest).map_err(|e| {
            CoreError::Internal(format!("Serialize snapshot manifest failed: {e}"))
        })?;
        fs::write(&tmp, bytes)?;
        fs::rename(&tmp, self.manifest_path(&manifest.cabinet_id))?;
        Ok(())
    }

    /// Capture a mandatory compact zstd-compressed snapshot whenever `(inventoryFingerprint, overridesHash)`
    /// differs from the latest captured snapshot, persisting both the effective `WikiGraph` and active
    /// `entity_overrides` so both can be independently reconstructed. Returns `Ok(Some(entry))` when a new
    /// snapshot was written or `Ok(None)` when the latest snapshot already matches.
    pub fn capture_if_changed(
        &self,
        graph: &WikiGraph,
        overrides_hash: &str,
        entity_overrides: &[EntityTypeOverrideEntry],
    ) -> CoreResult<Option<GraphSnapshotEntry>> {
        self.capture_if_changed_with_pinned(graph, overrides_hash, entity_overrides, &HashSet::new())
    }

    /// Same as `capture_if_changed`, but protects any snapshot ID present in `pinned_snapshot_ids`
    /// (for example, snapshots referenced by existing `AnalysisArtifact`s or exported notebooks)
    /// from automatic retention pruning.
    pub fn capture_if_changed_with_pinned(
        &self,
        graph: &WikiGraph,
        overrides_hash: &str,
        entity_overrides: &[EntityTypeOverrideEntry],
        pinned_snapshot_ids: &HashSet<String>,
    ) -> CoreResult<Option<GraphSnapshotEntry>> {
        let mut manifest = self.load_manifest(&graph.cabinet_id)?;
        if let Some(latest) = manifest.entries.last() {
            if latest.inventory_fingerprint == graph.inventory_fingerprint
                && latest.overrides_hash == overrides_hash
                && latest.canonical_schema_version == graph.schema_version
            {
                return Ok(None);
            }
        }

        let dir = self.cabinet_dir(&graph.cabinet_id);
        fs::create_dir_all(&dir)?;

        let captured_at = Utc::now().to_rfc3339();
        let short_id = &Uuid::new_v4().to_string()[..8];
        let stamp = Utc::now().format("%Y%m%dT%H%M%SZ");
        let snapshot_id = format!("snap_{stamp}_{short_id}");
        let file_name = format!("{snapshot_id}.graph.json.zst");
        let target = dir.join(&file_name);
        let tmp = dir.join(format!(".{snapshot_id}.tmp"));

        let payload = RecoveredGraphSnapshot {
            snapshot_schema_version: GRAPH_SNAPSHOT_SCHEMA_VERSION,
            snapshot_id: snapshot_id.clone(),
            captured_at: captured_at.clone(),
            overrides_hash: overrides_hash.to_string(),
            entity_overrides: entity_overrides.to_vec(),
            graph: graph.clone(),
        };

        let raw_json = serde_json::to_vec(&payload)
            .map_err(|e| CoreError::Internal(format!("Serialize canonical graph snapshot: {e}")))?;
        let compressed = zstd::bulk::compress(&raw_json, 3)
            .map_err(|e| CoreError::Internal(format!("Compress graph snapshot: {e}")))?;
        let compressed_bytes = compressed.len() as u64;

        // Write payload atomically to a temp file and verify it is readable before committing.
        // If writing fails (e.g. disk exhaustion or permissions), existing snapshots and manifest remain untouched.
        if let Err(err) = fs::write(&tmp, &compressed) {
            let _ = fs::remove_file(&tmp);
            return Err(CoreError::Internal(format!(
                "Failed to write mandatory graph snapshot payload (existing history preserved): {err}"
            )));
        }
        // Verify temp file decompresses cleanly before renaming into place.
        let verify_ok = fs::read(&tmp)
            .ok()
            .and_then(|bytes| zstd::stream::decode_all(&bytes[..]).ok())
            .is_some();
        if !verify_ok {
            let _ = fs::remove_file(&tmp);
            return Err(CoreError::Internal(
                "Mandatory graph snapshot verification failed before commit (existing history preserved)".into(),
            ));
        }
        if let Err(err) = fs::rename(&tmp, &target) {
            let _ = fs::remove_file(&tmp);
            return Err(CoreError::Internal(format!(
                "Failed to commit mandatory graph snapshot payload (existing history preserved): {err}"
            )));
        }

        let explicit_edges = graph
            .edges
            .iter()
            .filter(|e| e.provenance == "explicit")
            .count();
        let inferred_edges = graph.edges.len().saturating_sub(explicit_edges);
        let is_baseline = manifest.entries.is_empty();

        let entry = GraphSnapshotEntry {
            snapshot_id,
            snapshot_schema_version: GRAPH_SNAPSHOT_SCHEMA_VERSION,
            canonical_schema_version: graph.schema_version,
            cabinet_id: graph.cabinet_id.clone(),
            captured_at,
            graph_generated_at: graph.generated_at.clone(),
            inventory_fingerprint: graph.inventory_fingerprint.clone(),
            overrides_hash: overrides_hash.to_string(),
            override_count: entity_overrides.len(),
            is_baseline,
            node_count: graph.nodes.len(),
            edge_count: graph.edges.len(),
            explicit_edges,
            inferred_edges,
            compressed_bytes,
            file_name,
        };

        manifest.snapshot_schema_version = GRAPH_SNAPSHOT_SCHEMA_VERSION;
        manifest.entries.push(entry.clone());

        // Safe pruning: enforce max_snapshots and max_total_bytes ONLY after the new snapshot is committed,
        // NEVER delete the last remaining valid recoverable snapshot, and NEVER prune a snapshot pinned by
        // an existing AnalysisArtifact or exported notebook.
        let mut to_remove_files: Vec<PathBuf> = Vec::new();
        while manifest.entries.len() > 1 {
            let total_bytes: u64 = manifest.entries.iter().map(|e| e.compressed_bytes).sum();
            let over_count = manifest.entries.len() > self.policy.max_snapshots;
            let over_bytes = total_bytes > self.policy.max_total_bytes;
            if !over_count && !over_bytes {
                break;
            }
            // Find oldest unpinned, non-latest snapshot (prefer preserving initial baseline when alternatives exist)
            let last_idx = manifest.entries.len() - 1;
            let candidate_non_baseline = (0..last_idx).find(|&idx| {
                !manifest.entries[idx].is_baseline
                    && !pinned_snapshot_ids.contains(&manifest.entries[idx].snapshot_id)
            });
            let candidate_any = (0..last_idx)
                .find(|&idx| !pinned_snapshot_ids.contains(&manifest.entries[idx].snapshot_id));
            let Some(prune_idx) = candidate_non_baseline.or(candidate_any) else {
                // Every older snapshot is pinned by an active artifact/notebook: retain them all safely.
                break;
            };
            let removed = manifest.entries.remove(prune_idx);
            to_remove_files.push(dir.join(&removed.file_name));
        }

        // Atomically commit manifest BEFORE deleting pruned files so a crash never leaves dangling manifest entries.
        if let Err(err) = self.save_manifest(&manifest) {
            // Roll back newly written payload on manifest failure; prior manifest remains intact.
            let _ = fs::remove_file(&target);
            return Err(CoreError::Internal(format!(
                "Failed to commit graph snapshot manifest (existing history preserved): {err}"
            )));
        }
        for old_file in to_remove_files {
            let _ = fs::remove_file(old_file);
        }
        Ok(Some(entry))
    }

    pub fn list(&self, cabinet_id: &str) -> CoreResult<Vec<GraphSnapshotEntry>> {
        let mut entries = self.load_manifest(cabinet_id)?.entries;
        entries.reverse(); // Newest first
        Ok(entries)
    }

    /// Independently recover both the effective `WikiGraph` and exact entity-override state
    /// from a stored snapshot (backward-compatible with v1 raw `WikiGraph` snapshots).
    pub fn recover_full(
        &self,
        cabinet_id: &str,
        snapshot_id: &str,
    ) -> CoreResult<RecoveredGraphSnapshot> {
        let manifest = self.load_manifest(cabinet_id)?;
        let entry = manifest
            .entries
            .iter()
            .find(|e| e.snapshot_id == snapshot_id)
            .ok_or_else(|| {
                CoreError::NotFound(format!("Graph snapshot '{snapshot_id}' not found"))
            })?;
        let path = self.cabinet_dir(cabinet_id).join(&entry.file_name);
        if !path.is_file() {
            return Err(CoreError::NotFound(format!(
                "Snapshot payload missing on disk: {}",
                entry.file_name
            )));
        }
        let compressed = fs::read(&path)?;
        let raw = zstd::stream::decode_all(&compressed[..])
            .map_err(|e| CoreError::Internal(format!("Decompress snapshot failed: {e}")))?;

        if let Ok(full) = serde_json::from_slice::<RecoveredGraphSnapshot>(&raw) {
            return Ok(full);
        }
        // Fallback for v1 snapshots that serialized `WikiGraph` directly.
        let graph: WikiGraph = serde_json::from_slice(&raw)
            .map_err(|e| CoreError::Internal(format!("Decode snapshot graph failed: {e}")))?;
        let inferred_overrides: Vec<EntityTypeOverrideEntry> = graph
            .nodes
            .iter()
            .filter_map(|n| {
                n.entity_type_override.as_ref().map(|ov| EntityTypeOverrideEntry {
                    node_id: n.id.clone(),
                    name: Some(n.name.clone()),
                    entity_type: ov.clone(),
                })
            })
            .collect();
        Ok(RecoveredGraphSnapshot {
            snapshot_schema_version: entry.snapshot_schema_version,
            snapshot_id: entry.snapshot_id.clone(),
            captured_at: entry.captured_at.clone(),
            overrides_hash: entry.overrides_hash.clone(),
            entity_overrides: inferred_overrides,
            graph,
        })
    }

    /// Independently recover the effective `WikiGraph` from a stored snapshot.
    pub fn recover(&self, cabinet_id: &str, snapshot_id: &str) -> CoreResult<WikiGraph> {
        Ok(self.recover_full(cabinet_id, snapshot_id)?.graph)
    }

    /// Compute a structural diff between two historical snapshots for temporal analysis.
    pub fn diff(
        &self,
        cabinet_id: &str,
        from_snapshot_id: &str,
        to_snapshot_id: &str,
    ) -> CoreResult<GraphSnapshotDiff> {
        let manifest = self.load_manifest(cabinet_id)?;
        let from_entry = manifest
            .entries
            .iter()
            .find(|e| e.snapshot_id == from_snapshot_id)
            .ok_or_else(|| {
                CoreError::NotFound(format!("Snapshot '{from_snapshot_id}' not found"))
            })?;
        let to_entry = manifest
            .entries
            .iter()
            .find(|e| e.snapshot_id == to_snapshot_id)
            .ok_or_else(|| {
                CoreError::NotFound(format!("Snapshot '{to_snapshot_id}' not found"))
            })?;

        let g_from = self.recover(cabinet_id, from_snapshot_id)?;
        let g_to = self.recover(cabinet_id, to_snapshot_id)?;
        let delta = GraphDelta::compute(&g_from, &g_to);

        let mut node_type_delta: BTreeMap<String, i64> = BTreeMap::new();
        for n in &g_from.nodes {
            *node_type_delta.entry(n.display_type()).or_insert(0) -= 1;
        }
        for n in &g_to.nodes {
            *node_type_delta.entry(n.display_type()).or_insert(0) += 1;
        }
        node_type_delta.retain(|_, v| *v != 0);

        let mut edge_type_delta: BTreeMap<String, i64> = BTreeMap::new();
        for e in &g_from.edges {
            *edge_type_delta.entry(e.edge_type.clone()).or_insert(0) -= 1;
        }
        for e in &g_to.edges {
            *edge_type_delta.entry(e.edge_type.clone()).or_insert(0) += 1;
        }
        edge_type_delta.retain(|_, v| *v != 0);

        Ok(GraphSnapshotDiff {
            from_snapshot_id: from_snapshot_id.to_string(),
            to_snapshot_id: to_snapshot_id.to_string(),
            from_captured_at: from_entry.captured_at.clone(),
            to_captured_at: to_entry.captured_at.clone(),
            overrides_changed: from_entry.overrides_hash != to_entry.overrides_hash,
            added_nodes: delta.added_nodes.len(),
            updated_nodes: delta.updated_nodes.len(),
            removed_nodes: delta.removed_node_ids.len(),
            added_edges: delta.added_edges.len(),
            updated_edges: delta.updated_edges.len(),
            removed_edges: delta.removed_edge_keys.len(),
            added_node_ids: delta
                .added_nodes
                .iter()
                .take(100)
                .map(|n| n.id.clone())
                .collect(),
            removed_node_ids: delta.removed_node_ids.into_iter().take(100).collect(),
            node_type_delta,
            edge_type_delta,
        })
    }
}
