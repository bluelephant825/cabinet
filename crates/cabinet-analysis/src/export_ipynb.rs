use std::collections::HashSet;
use std::fs;
use std::path::Path;

use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use utoipa::ToSchema;
use uuid::Uuid;

use cabinet_core::error::{CoreError, CoreResult};
use cabinet_core::path_policy::resolve_content_path;

use crate::artifact::{AnalysisArtifact, AnalysisCell, AnalysisStep};
use crate::graph::load_canonical_wiki_graph;
use crate::graph::snapshots::GraphSnapshotStore;

/// Maximum single dataset size copied into `.cabinet-state/analysis/dataset-versions/` (32 MiB).
const MAX_PRESERVED_DATASET_BYTES: u64 = 32 * 1024 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ExportNotebookRequest {
    /// Optional room-relative `.ipynb` path (defaults to `<room>/notebooks/<slug>.ipynb`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_path: Option<String>,
    /// Optional custom notebook title.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    /// Whether to preserve compressed immutable dataset snapshots alongside graph snapshots (default `true`).
    #[serde(default = "default_true")]
    pub preserve_inputs: bool,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct NotebookInputProvenance {
    /// `"dataset" | "wiki_graph" | "subgraph" | "document"`
    pub kind: String,
    pub path: String,
    pub original_hash: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub format: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub snapshot_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub inventory_fingerprint: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub overrides_hash: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preserved_path: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub subgraph_node_ids: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct NotebookProvenanceMetadata {
    pub schema_version: u32,
    pub artifact_id: String,
    pub room_path: String,
    pub title: String,
    pub exported_at: String,
    pub inputs: Vec<NotebookInputProvenance>,
    pub step_count: usize,
    pub steps: Vec<Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ExportNotebookResponse {
    pub path: String,
    pub artifact_id: String,
    pub cell_count: usize,
    pub bytes_written: usize,
    pub provenance: NotebookProvenanceMetadata,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct NotebookDriftCheckRequest {
    /// Room-relative virtual path to a `.ipynb` notebook file.
    pub path: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct NotebookInputDriftStatus {
    pub kind: String,
    pub path: String,
    /// `"unchanged" | "modified" | "missing"`
    pub status: String,
    pub original_hash: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub current_hash: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub snapshot_id: Option<String>,
    pub preserved_available: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preserved_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct NotebookDriftReport {
    pub path: String,
    pub is_cabinet_analysis_notebook: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub artifact_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exported_at: Option<String>,
    pub drifted: bool,
    pub can_reproduce_from_preserved: bool,
    pub inputs: Vec<NotebookInputDriftStatus>,
}

/// FIPS 180-4 SHA-256 hex digest matching Python's `hashlib.sha256(...).hexdigest()`.
pub fn sha256_hex(data: &[u8]) -> String {
    const K: [u32; 64] = [
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4,
        0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe,
        0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f,
        0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7,
        0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc,
        0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
        0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116,
        0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
        0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
        0xc67178f2,
    ];
    let mut h: [u32; 8] = [
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab,
        0x5be0cd19,
    ];

    let bit_len = (data.len() as u64).wrapping_mul(8);
    let mut padded = Vec::with_capacity(((data.len() + 9 + 63) / 64) * 64);
    padded.extend_from_slice(data);
    padded.push(0x80);
    while (padded.len() % 64) != 56 {
        padded.push(0);
    }
    padded.extend_from_slice(&bit_len.to_be_bytes());

    for chunk in padded.chunks_exact(64) {
        let mut w = [0u32; 64];
        for i in 0..16 {
            w[i] = u32::from_be_bytes([
                chunk[i * 4],
                chunk[i * 4 + 1],
                chunk[i * 4 + 2],
                chunk[i * 4 + 3],
            ]);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16]
                .wrapping_add(s0)
                .wrapping_add(w[i - 7])
                .wrapping_add(s1);
        }
        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut hh] = h;
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let temp1 = hh
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(K[i])
                .wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let temp2 = s0.wrapping_add(maj);

            hh = g;
            g = f;
            f = e;
            e = d.wrapping_add(temp1);
            d = c;
            c = b;
            b = a;
            a = temp1.wrapping_add(temp2);
        }
        h[0] = h[0].wrapping_add(a);
        h[1] = h[1].wrapping_add(b);
        h[2] = h[2].wrapping_add(c);
        h[3] = h[3].wrapping_add(d);
        h[4] = h[4].wrapping_add(e);
        h[5] = h[5].wrapping_add(f);
        h[6] = h[6].wrapping_add(g);
        h[7] = h[7].wrapping_add(hh);
    }

    let mut out = String::with_capacity(64);
    for word in h {
        out.push_str(&format!("{word:08x}"));
    }
    out
}

/// Preserve an immutable zstd-compressed copy of a dataset input under
/// `.cabinet-state/analysis/dataset-versions/<sha256>.zst` (deduplicated, size-capped).
pub fn hash_and_preserve_dataset(
    data_dir: &Path,
    virtual_path: &str,
    preserve: bool,
) -> CoreResult<(String, Option<String>)> {
    let resolved = resolve_content_path(data_dir, virtual_path)?;
    if !resolved.is_file() {
        return Err(CoreError::NotFound(format!(
            "Dataset not found at {virtual_path}"
        )));
    }
    let meta = fs::metadata(&resolved)?;
    let bytes = fs::read(&resolved)?;
    let hash = sha256_hex(&bytes);

    if !preserve || meta.len() > MAX_PRESERVED_DATASET_BYTES {
        return Ok((hash, None));
    }

    let versions_dir = data_dir
        .join(".cabinet-state")
        .join("analysis")
        .join("dataset-versions");
    fs::create_dir_all(&versions_dir)?;
    let file_name = format!("{hash}.zst");
    let target = versions_dir.join(&file_name);
    if !target.is_file() {
        let compressed = zstd::bulk::compress(&bytes, 3)
            .map_err(|e| CoreError::Internal(format!("Compress preserved dataset: {e}")))?;
        let tmp = versions_dir.join(format!(".{hash}-{}.tmp", Uuid::new_v4()));
        fs::write(&tmp, &compressed)?;
        fs::rename(&tmp, &target)?;
    }
    let rel = format!(".cabinet-state/analysis/dataset-versions/{file_name}");
    Ok((hash, Some(rel)))
}

fn slugify(raw: &str) -> String {
    let mut out = String::new();
    let mut prev_dash = false;
    for ch in raw.chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch.to_ascii_lowercase());
            prev_dash = false;
        } else if !prev_dash && !out.is_empty() {
            out.push('-');
            prev_dash = true;
        }
    }
    let trimmed = out.trim_matches('-');
    if trimmed.is_empty() {
        "analysis-notebook".to_string()
    } else {
        trimmed.chars().take(64).collect()
    }
}

fn lines_json(src: &str) -> Vec<String> {
    let split: Vec<&str> = src.split('\n').collect();
    let last = split.len().saturating_sub(1);
    split
        .into_iter()
        .enumerate()
        .map(|(i, line)| {
            if i < last {
                format!("{line}\n")
            } else {
                line.to_string()
            }
        })
        .collect()
}

fn markdown_cell(source: &str) -> Value {
    json!({
        "cell_type": "markdown",
        "id": format!("md-{}", &Uuid::new_v4().to_string()[..8]),
        "metadata": {},
        "source": lines_json(source),
    })
}

fn code_cell(source: &str, outputs: Vec<Value>) -> Value {
    json!({
        "cell_type": "code",
        "id": format!("code-{}", &Uuid::new_v4().to_string()[..8]),
        "execution_count": null,
        "metadata": {},
        "source": lines_json(source),
        "outputs": outputs,
    })
}

fn format_cell(c: &AnalysisCell) -> String {
    match c {
        AnalysisCell::Null => String::new(),
        AnalysisCell::Bool(b) => b.to_string(),
        AnalysisCell::Int(i) => i.to_string(),
        AnalysisCell::Float(f) => format!("{:.4}", f),
        AnalysisCell::String(s) => s.clone(),
    }
}

fn html_escape(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

fn table_preview_outputs(step: &AnalysisStep) -> Vec<Value> {
    let mut outputs = Vec::new();
    let Some(ref tbl) = step.table else {
        return outputs;
    };
    if tbl.columns.is_empty() {
        return outputs;
    }
    let preview_limit = 15usize;
    let mut html = String::from("<div style=\"overflow-x:auto\"><table border=\"1\" style=\"border-collapse:collapse;font-size:12px\"><thead><tr>");
    for col in &tbl.columns {
        html.push_str(&format!("<th style=\"padding:4px 8px\">{}</th>", html_escape(col)));
    }
    html.push_str("</tr></thead><tbody>");
    for row in tbl.rows.iter().take(preview_limit) {
        html.push_str("<tr>");
        for cell in row {
            html.push_str(&format!(
                "<td style=\"padding:4px 8px\">{}</td>",
                html_escape(&format_cell(cell))
            ));
        }
        html.push_str("</tr>");
    }
    html.push_str("</tbody></table>");
    if tbl.total_rows > preview_limit {
        html.push_str(&format!(
            "<p style=\"font-size:11px;color:#666\">Showing {} of {} total rows (precomputed by Cabinet {} engine).</p>",
            preview_limit.min(tbl.rows.len()),
            tbl.total_rows,
            html_escape(&step.engine)
        ));
    }
    html.push_str("</div>");

    let mut plain = tbl.columns.join(" | ");
    plain.push('\n');
    for row in tbl.rows.iter().take(preview_limit) {
        let line: Vec<String> = row.iter().map(format_cell).collect();
        plain.push_str(&line.join(" | "));
        plain.push('\n');
    }

    outputs.push(json!({
        "output_type": "display_data",
        "data": {
            "text/plain": lines_json(&plain),
            "text/html": lines_json(&html),
        },
        "metadata": {
            "cabinetPrecomputed": true,
            "stepId": step.id,
        }
    }));
    outputs
}

fn collect_provenance_inputs(
    data_dir: &Path,
    artifact: &AnalysisArtifact,
    snapshots: &GraphSnapshotStore,
    preserve_inputs: bool,
) -> CoreResult<Vec<NotebookInputProvenance>> {
    let mut out = Vec::new();
    let mut seen: HashSet<(String, String)> = HashSet::new();

    // 1. Explicit inputs attached to the artifact
    for inp in &artifact.inputs {
        if !seen.insert((inp.kind.clone(), inp.path.clone())) {
            continue;
        }
        if inp.kind == "dataset" {
            let (hash, preserved) = if let Some(ref existing_hash) = inp.content_hash {
                (existing_hash.clone(), inp.preserved_path.clone())
            } else {
                hash_and_preserve_dataset(data_dir, &inp.path, preserve_inputs)
                    .unwrap_or_else(|_| ("unavailable".into(), None))
            };
            out.push(NotebookInputProvenance {
                kind: inp.kind.clone(),
                path: inp.path.clone(),
                original_hash: hash,
                format: inp.format.clone(),
                snapshot_id: None,
                inventory_fingerprint: None,
                overrides_hash: None,
                preserved_path: preserved,
                subgraph_node_ids: Vec::new(),
            });
        } else if inp.kind == "wiki_graph" || inp.kind == "subgraph" {
            let mut snapshot_id = inp.snapshot_id.clone();
            let mut inv_fp = inp.fingerprint.clone();
            let mut ov_hash = inp.overrides_hash.clone();
            let mut preserved_path = inp.preserved_path.clone();
            let mut file_hash = inp.content_hash.clone().unwrap_or_default();

            if let Ok(resolved) = resolve_content_path(data_dir, &inp.path) {
                if file_hash.is_empty() {
                    if let Ok(bytes) = fs::read(&resolved) {
                        file_hash = sha256_hex(&bytes);
                    }
                }
            }
            if let Ok((g, current_ov)) = load_canonical_wiki_graph(data_dir, &inp.path) {
                if inv_fp.is_none() {
                    inv_fp = Some(g.inventory_fingerprint.clone());
                }
                if ov_hash.is_none() {
                    ov_hash = Some(current_ov);
                }
                if snapshot_id.is_none() || preserved_path.is_none() {
                    if let Ok(Some(latest)) = snapshots.latest(&g.cabinet_id) {
                        if snapshot_id.is_none() {
                            snapshot_id = Some(latest.snapshot_id.clone());
                        }
                        if preserved_path.is_none() {
                            preserved_path =
                                Some(snapshots.relative_payload_path(&g.cabinet_id, &latest.file_name));
                        }
                    }
                }
            }
            out.push(NotebookInputProvenance {
                kind: inp.kind.clone(),
                path: inp.path.clone(),
                original_hash: if file_hash.is_empty() {
                    "unavailable".into()
                } else {
                    file_hash
                },
                format: Some("wiki-graph-json".into()),
                snapshot_id,
                inventory_fingerprint: inv_fp,
                overrides_hash: ov_hash,
                preserved_path,
                subgraph_node_ids: inp.subgraph_node_ids.clone(),
            });
        }
    }

    // 2. Discover any datasets/graphs referenced directly in step params that weren't in `inputs`
    for step in &artifact.steps {
        if step.tool.starts_with("tabular_") {
            if let Some(p) = step
                .params
                .get("source")
                .and_then(|s| s.get("path"))
                .and_then(|v| v.as_str())
            {
                if !p.starts_with("step:") && seen.insert(("dataset".into(), p.to_string())) {
                    let (hash, preserved) = hash_and_preserve_dataset(data_dir, p, preserve_inputs)
                        .unwrap_or_else(|_| ("unavailable".into(), None));
                    out.push(NotebookInputProvenance {
                        kind: "dataset".into(),
                        path: p.to_string(),
                        original_hash: hash,
                        format: None,
                        snapshot_id: None,
                        inventory_fingerprint: None,
                        overrides_hash: None,
                        preserved_path: preserved,
                        subgraph_node_ids: Vec::new(),
                    });
                }
            }
        } else if step.tool.starts_with("graph_") {
            let gpath = step
                .params
                .get("graphPath")
                .and_then(|v| v.as_str())
                .unwrap_or("wiki/graph.json");
            if seen.insert(("wiki_graph".into(), gpath.to_string())) {
                let mut file_hash = "unavailable".to_string();
                if let Ok(resolved) = resolve_content_path(data_dir, gpath) {
                    if let Ok(bytes) = fs::read(&resolved) {
                        file_hash = sha256_hex(&bytes);
                    }
                }
                let mut snapshot_id = None;
                let mut inv_fp = None;
                let mut ov_hash = None;
                let mut preserved_path = None;
                if let Ok((g, current_ov)) = load_canonical_wiki_graph(data_dir, gpath) {
                    inv_fp = Some(g.inventory_fingerprint.clone());
                    ov_hash = Some(current_ov);
                    if let Ok(Some(latest)) = snapshots.latest(&g.cabinet_id) {
                        snapshot_id = Some(latest.snapshot_id.clone());
                        preserved_path =
                            Some(snapshots.relative_payload_path(&g.cabinet_id, &latest.file_name));
                    }
                }
                out.push(NotebookInputProvenance {
                    kind: "wiki_graph".into(),
                    path: gpath.to_string(),
                    original_hash: file_hash,
                    format: Some("wiki-graph-json".into()),
                    snapshot_id,
                    inventory_fingerprint: inv_fp,
                    overrides_hash: ov_hash,
                    preserved_path,
                    subgraph_node_ids: Vec::new(),
                });
            }
        }
    }

    Ok(out)
}

fn python_step_code(step: &AnalysisStep, idx: usize) -> String {
    let params_json = serde_json::to_string_pretty(&step.params).unwrap_or_else(|_| "{}".into());
    if step.tool.starts_with("tabular_") {
        let src_path = step
            .params
            .get("source")
            .and_then(|s| s.get("path"))
            .and_then(|v| v.as_str())
            .unwrap_or("");
        format!(
            "# Step {}: `{}` (engine: {}, precision: {})\n\
             step_{idx}_params = {params_json}\n\
             source_path = {src_path:?}\n\
             rows_{idx}, cols_{idx} = load_tabular_rows(source_path, step_{idx}_params.get('source'))\n\
             STEP_TABLES[{step_id:?}] = (rows_{idx}, cols_{idx})\n\
             summary_{idx} = compute_tabular_summary({tool:?}, rows_{idx}, cols_{idx}, step_{idx}_params)\n\
             print(f'Step {step_num} ({tool}): {{len(rows_{idx})}} rows, {{len(cols_{idx})}} cols')\n\
             print('CABINET_VERIFY_JSON:' + json.dumps({{'stepId': {step_id:?}, 'tool': {tool:?}, 'summary': summary_{idx}}}))\n\
             display_rows_preview(rows_{idx}, cols_{idx})",
            idx + 1,
            step.tool,
            step.engine,
            step.precision.as_deref().unwrap_or("exact"),
            step_num = idx + 1,
            step_id = step.id,
            tool = step.tool,
        )
    } else if step.tool.starts_with("graph_") {
        let gpath = step
            .params
            .get("graphPath")
            .and_then(|v| v.as_str())
            .unwrap_or("wiki/graph.json");
        format!(
            "# Step {}: `{}` (engine: {}, precision: {})\n\
             step_{idx}_params = {params_json}\n\
             graph_obj_{idx} = load_graph_input({gpath:?})\n\
             summary_{idx} = compute_graph_summary({tool:?}, graph_obj_{idx}, step_{idx}_params)\n\
             print(f'Step {step_num} ({tool}): {{summary_{idx}}}')\n\
             print('CABINET_VERIFY_JSON:' + json.dumps({{'stepId': {step_id:?}, 'tool': {tool:?}, 'summary': summary_{idx}}}))",
            idx + 1,
            step.tool,
            step.engine,
            step.precision.as_deref().unwrap_or("exact"),
            step_num = idx + 1,
            step_id = step.id,
            tool = step.tool,
        )
    } else {
        format!(
            "# Step {}: `{}` (engine: {})\n\
             step_{idx}_params = {params_json}\n\
             print('Document retrieval step parameters:', step_{idx}_params)\n\
             print('CABINET_VERIFY_JSON:' + json.dumps({{'stepId': {step_id:?}, 'tool': {tool:?}, 'summary': {{'kind': 'document'}}}}))",
            idx + 1,
            step.tool,
            step.engine,
            step_id = step.id,
            tool = step.tool,
        )
    }
}

/// Export an `AnalysisArtifact` to a reproducible Jupyter `.ipynb` notebook with embedded
/// input provenance hashes, graph snapshot IDs, drift-checking Python setup, deterministic
/// per-step code cells, precomputed preview outputs, and the evidence register.
pub fn export_jupyter_notebook(
    data_dir: &Path,
    artifact: &AnalysisArtifact,
    snapshots: &GraphSnapshotStore,
    req: &ExportNotebookRequest,
) -> CoreResult<ExportNotebookResponse> {
    let title = req
        .title
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&artifact.title)
        .to_string();

    let raw_target = if let Some(ref p) = req.target_path {
        p.trim().to_string()
    } else {
        let room_prefix = artifact.room_path.trim().trim_matches('/');
        let slug = slugify(&title);
        if room_prefix.is_empty() {
            format!("notebooks/{slug}.ipynb")
        } else {
            format!("{room_prefix}/notebooks/{slug}.ipynb")
        }
    };
    let target_rel = if raw_target.ends_with(".ipynb") {
        raw_target
    } else {
        format!("{raw_target}.ipynb")
    };

    // Enforce room path confinement via Cabinet's path policy
    let resolved_target = resolve_content_path(data_dir, &target_rel)?;

    let exported_at = Utc::now().to_rfc3339();
    let inputs = collect_provenance_inputs(data_dir, artifact, snapshots, req.preserve_inputs)?;

    let steps_meta: Vec<Value> = artifact
        .steps
        .iter()
        .map(|s| {
            json!({
                "id": s.id,
                "tool": s.tool,
                "engine": s.engine,
                "precision": s.precision.as_deref().unwrap_or("exact"),
                "approximationReason": s.approximation_reason,
                "params": s.params,
                "durationMs": s.duration_ms,
                "executedAt": s.executed_at,
            })
        })
        .collect();

    let provenance = NotebookProvenanceMetadata {
        schema_version: 1,
        artifact_id: artifact.id.clone(),
        room_path: artifact.room_path.clone(),
        title: title.clone(),
        exported_at: exported_at.clone(),
        inputs: inputs.clone(),
        step_count: artifact.steps.len(),
        steps: steps_meta,
    };

    let mut cells: Vec<Value> = Vec::new();

    // Cell 1: Title, Original Question, Provenance, and Separated Findings
    let question_block = artifact
        .question
        .as_deref()
        .map(str::trim)
        .filter(|q| !q.is_empty())
        .map(|q| format!("> **Research Question:** {q}\n>\n"))
        .unwrap_or_default();
    let mut header_md = format!(
        "# {title}\n\n\
         {question_block}\
         > **Cabinet Reproducible Research Notebook**\n\
         > - **AnalysisArtifact ID:** `{}`\n\
         > - **Exported At:** `{}`\n\
         > - **Room:** `{}`\n\n\
         ## Input Provenance\n\n\
         | Kind | Path | Original SHA-256 | Graph Snapshot ID | Preserved Copy |\n\
         | --- | --- | --- | --- | --- |\n",
        artifact.id,
        exported_at,
        if artifact.room_path.is_empty() {
            "."
        } else {
            &artifact.room_path
        }
    );
    for inp in &inputs {
        let short_hash: String = inp.original_hash.chars().take(16).collect();
        header_md.push_str(&format!(
            "| {} | `{}` | `{}…` | {} | {} |\n",
            inp.kind,
            inp.path,
            short_hash,
            inp.snapshot_id
                .as_deref()
                .map(|s| format!("`{s}`"))
                .unwrap_or_else(|| "—".into()),
            inp.preserved_path
                .as_deref()
                .map(|s| format!("`{s}`"))
                .unwrap_or_else(|| "Live only".into()),
        ));
    }

    if !artifact.conclusions.is_empty() {
        header_md.push_str("\n## AI Synthesis & Interpretations *(LLM-Generated)*\n\n");
        for (i, c) in artifact.conclusions.iter().enumerate() {
            header_md.push_str(&format!("{}. {}\n", i + 1, c.summary));
            if !c.supporting_step_ids.is_empty() {
                header_md.push_str(&format!(
                    "   - Supporting steps: `{}`\n",
                    c.supporting_step_ids.join("`, `")
                ));
            }
            if let Some(ref notes) = c.uncertainty_notes {
                header_md.push_str(&format!("   - Uncertainty: {notes}\n"));
            }
        }
    }

    if !artifact.observations.is_empty() {
        header_md.push_str("\n## Deterministic Engine Findings *(Observed)*\n\n");
        for obs in &artifact.observations {
            header_md.push_str(&format!("- **[{}]** {}\n", obs.category, obs.statement));
        }
    }
    cells.push(markdown_cell(&header_md));

    // Cell 2: Reproducibility & Drift Guard Setup Cell
    let expected_inputs_json =
        serde_json::to_string_pretty(&inputs).unwrap_or_else(|_| "[]".into());
    let setup_py = format!(
        "import csv, hashlib, io, json, math, pathlib, statistics, subprocess\n\
         try:\n\
         \x20   import polars as pl\n\
         except ImportError:\n\
         \x20   pl = None\n\
         try:\n\
         \x20   import pandas as pd\n\
         except ImportError:\n\
         \x20   pd = None\n\n\
         # Set True to reproduce from Cabinet's preserved immutable snapshots rather than modified live files.\n\
         USE_PRESERVED_INPUTS = True\n\n\
         def find_cabinet_root(start: pathlib.Path) -> pathlib.Path:\n\
         \x20   for p in [start, *start.parents]:\n\
         \x20       if (p / '.cabinet-state').is_dir():\n\
         \x20           return p\n\
         \x20   return start\n\n\
         CABINET_ROOT = find_cabinet_root(pathlib.Path.cwd())\n\
         EXPECTED_INPUTS = json.loads(r'''{expected_inputs_json}''')\n\
         STEP_TABLES = {{}}\n\n\
         def sha256_file(path: pathlib.Path) -> str:\n\
         \x20   h = hashlib.sha256()\n\
         \x20   with path.open('rb') as f:\n\
         \x20       for chunk in iter(lambda: f.read(65536), b''):\n\
         \x20           h.update(chunk)\n\
         \x20   return h.hexdigest()\n\n\
         def read_zst_bytes(path: pathlib.Path) -> bytes:\n\
         \x20   try:\n\
         \x20       import zstandard as zstd\n\
         \x20       return zstd.ZstdDecompressor().decompress(path.read_bytes())\n\
         \x20   except ImportError:\n\
         \x20       pass\n\
         \x20   try:\n\
         \x20       from compression import zstd as std_zstd\n\
         \x20       return std_zstd.decompress(path.read_bytes())\n\
         \x20   except ImportError:\n\
         \x20       return subprocess.check_output(['zstd', '-dc', str(path)])\n\n\
         # Verify reproducibility against live files\n\
         drift_warnings = []\n\
         for item in EXPECTED_INPUTS:\n\
         \x20   live = CABINET_ROOT / item['path']\n\
         \x20   if not live.is_file():\n\
         \x20       drift_warnings.append(f\"MISSING: {{item['path']}}\")\n\
         \x20   else:\n\
         \x20       cur = sha256_file(live)\n\
         \x20       if item.get('originalHash') and cur != item['originalHash']:\n\
         \x20           drift_warnings.append(f\"MODIFIED: {{item['path']}} (original={{item['originalHash'][:12]}}, current={{cur[:12]}})\")\n\
         if drift_warnings:\n\
         \x20   print('⚠️ INPUT DRIFT DETECTED since this notebook was exported:')\n\
         \x20   for w in drift_warnings:\n\
         \x20       print('  -', w)\n\
         \x20   print('Using preserved snapshots:', USE_PRESERVED_INPUTS)\n\
         else:\n\
         \x20   print('✅ All live inputs match original SHA-256 hashes.')\n\n\
         def load_tabular_rows(rel_path: str, source_meta=None):\n\
         \x20   if rel_path.startswith('step:'):\n\
         \x20       return STEP_TABLES.get(rel_path[5:], ([], []))\n\
         \x20   entry = next((i for i in EXPECTED_INPUTS if i['path'] == rel_path), None)\n\
         \x20   if USE_PRESERVED_INPUTS and entry and entry.get('preservedPath'):\n\
         \x20       raw = read_zst_bytes(CABINET_ROOT / entry['preservedPath'])\n\
         \x20   else:\n\
         \x20       raw = (CABINET_ROOT / rel_path).read_bytes()\n\
         \x20   lower = rel_path.lower()\n\
         \x20   if lower.endswith('.xlsx') or lower.endswith('.xlsm'):\n\
         \x20       src = source_meta or {{}}\n\
         \x20       sheet_sel = src.get('sheets') or ([src['sheet']] if src.get('sheet') else None)\n\
         \x20       if pd is not None:\n\
         \x20           if sheet_sel and len(sheet_sel) > 1:\n\
         \x20               frames = []\n\
         \x20               for sh in sheet_sel:\n\
         \x20                   sdf = pd.read_excel(io.BytesIO(raw), sheet_name=sh, engine='openpyxl')\n\
         \x20                   sdf.insert(0, '_sheet', str(sh))\n\
         \x20                   frames.append(sdf)\n\
         \x20               df = pd.concat(frames, ignore_index=True)\n\
         \x20           else:\n\
         \x20               sh = sheet_sel[0] if sheet_sel else 0\n\
         \x20               df = pd.read_excel(io.BytesIO(raw), sheet_name=sh, engine='openpyxl')\n\
         \x20           return df.where(pd.notnull(df), None).to_dict(orient='records'), list(df.columns)\n\
         \x20       import openpyxl\n\
         \x20       wb = openpyxl.load_workbook(io.BytesIO(raw), read_only=True, data_only=True)\n\
         \x20       ws = wb[sheet_sel[0]] if (sheet_sel and sheet_sel[0] in wb.sheetnames) else wb.active\n\
         \x20       it = ws.iter_rows(values_only=True)\n\
         \x20       headers = [str(c) if c is not None else f'col_{{i+1}}' for i, c in enumerate(next(it, ()))]\n\
         \x20       rows = [dict(zip(headers, r)) for r in it if any(v is not None for v in r)]\n\
         \x20       return rows, headers\n\
         \x20   if lower.endswith('.parquet'):\n\
         \x20       if pl is not None:\n\
         \x20           df = pl.read_parquet(io.BytesIO(raw))\n\
         \x20           return df.to_dicts(), list(df.columns)\n\
         \x20       if pd is not None:\n\
         \x20           df = pd.read_parquet(io.BytesIO(raw))\n\
         \x20           return df.to_dict(orient='records'), list(df.columns)\n\
         \x20   if rel_path.endswith('.json'):\n\
         \x20       data = json.loads(raw.decode('utf-8'))\n\
         \x20       rows = data if isinstance(data, list) else [data]\n\
         \x20       cols = list(rows[0].keys()) if rows else []\n\
         \x20       return rows, cols\n\
         \x20   if rel_path.endswith('.ndjson') or rel_path.endswith('.jsonl'):\n\
         \x20       rows = [json.loads(ln) for ln in raw.decode('utf-8').splitlines() if ln.strip()]\n\
         \x20       cols = list(rows[0].keys()) if rows else []\n\
         \x20       return rows, cols\n\
         \x20   delim = '\\t' if rel_path.endswith('.tsv') else ','\n\
         \x20   reader = csv.DictReader(io.StringIO(raw.decode('utf-8')), delimiter=delim)\n\
         \x20   rows = list(reader)\n\
         \x20   return rows, list(reader.fieldnames or [])\n\n\
         def display_rows_preview(rows, cols):\n\
         \x20   if pd is not None and rows:\n\
         \x20       return pd.DataFrame(rows[:10], columns=cols)\n\
         \x20   return rows[:10]\n\n\
         def to_float(v):\n\
         \x20   try:\n\
         \x20       f = float(v)\n\
         \x20       return f if math.isfinite(f) else None\n\
         \x20   except (TypeError, ValueError):\n\
         \x20       return None\n\n\
         def compute_tabular_summary(tool, rows, cols, params):\n\
         \x20   out = {{'rowCount': len(rows), 'columnCount': len(cols)}}\n\
         \x20   numeric_means = {{}}\n\
         \x20   for c in cols:\n\
         \x20       vals = [f for f in (to_float(r.get(c)) for r in rows) if f is not None]\n\
         \x20       if vals:\n\
         \x20           numeric_means[c] = round(sum(vals) / len(vals), 6)\n\
         \x20   out['numericMeans'] = numeric_means\n\
         \x20   if tool == 'tabular_anomalies' and params.get('column'):\n\
         \x20       c = params['column']\n\
         \x20       vals = [f for f in (to_float(r.get(c)) for r in rows) if f is not None]\n\
         \x20       if len(vals) >= 3:\n\
         \x20           med = statistics.median(vals)\n\
         \x20           mad = statistics.median([abs(v - med) for v in vals])\n\
         \x20           thresh = float(params.get('threshold') or 3.5)\n\
         \x20           anoms = [v for v in vals if mad > 1e-12 and abs(0.6745 * (v - med) / mad) >= thresh]\n\
         \x20           out['anomalyCount'] = len(anoms)\n\
         \x20           out['anomalyValues'] = anoms\n\
         \x20   return out\n\n\
         def load_graph_input(rel_path: str = 'wiki/graph.json') -> dict:\n\
         \x20   entry = next((i for i in EXPECTED_INPUTS if i['path'] == rel_path), None)\n\
         \x20   if USE_PRESERVED_INPUTS and entry and entry.get('preservedPath'):\n\
         \x20       payload = json.loads(read_zst_bytes(CABINET_ROOT / entry['preservedPath']))\n\
         \x20       return payload.get('graph', payload)\n\
         \x20   return json.loads((CABINET_ROOT / rel_path).read_text(encoding='utf-8'))\n\n\
         def compute_graph_summary(tool, graph_obj, params):\n\
         \x20   sub = set(params.get('subgraphNodeIds') or [])\n\
         \x20   nodes = [n for n in graph_obj.get('nodes', []) if not sub or n['id'] in sub]\n\
         \x20   allowed = {{n['id'] for n in nodes}}\n\
         \x20   inc_inf = params.get('includeInferred', True)\n\
         \x20   min_c = float(params.get('minConfidence', 0.0) or 0.0)\n\
         \x20   edges = [e for e in graph_obj.get('edges', []) if e['source'] in allowed and e['target'] in allowed and (inc_inf or e.get('provenance') == 'explicit') and float(e.get('confidence', 1.0)) >= min_c]\n\
         \x20   deg = {{n['id']: 0 for n in nodes}}\n\
         \x20   for e in edges:\n\
         \x20       if e['source'] != e['target']:\n\
         \x20           deg[e['source']] = deg.get(e['source'], 0) + 1\n\
         \x20           deg[e['target']] = deg.get(e['target'], 0) + 1\n\
         \x20   top_node = max(deg.items(), key=lambda kv: (kv[1], kv[0]))[0] if deg else None\n\
         \x20   return {{'nodes': len(nodes), 'edges': len(edges), 'topDegreeNode': top_node, 'topDegree': deg.get(top_node, 0) if top_node else 0}}"
    );
    cells.push(code_cell(&setup_py, Vec::new()));

    // Per-step cells with precomputed table previews
    for (idx, step) in artifact.steps.iter().enumerate() {
        let mut step_md = format!(
            "### Step {}: `{}` (`{}` · {} ms · precision: `{}`)\n",
            idx + 1,
            step.tool,
            step.engine,
            step.duration_ms,
            step.precision.as_deref().unwrap_or("exact")
        );
        if let Some(ref reason) = step.approximation_reason {
            step_md.push_str(&format!("> **Approximation / Limit Note:** {reason}\n"));
        }
        for obs in &step.observations {
            step_md.push_str(&format!("- {}\n", obs.statement));
        }
        cells.push(markdown_cell(&step_md));
        cells.push(code_cell(&python_step_code(step, idx), table_preview_outputs(step)));
    }

    // Evidence Register Cell
    if !artifact.evidence.is_empty() {
        let mut ev_md = String::from("## Traceable Evidence & Provenance Register\n\n");
        for ev in artifact.evidence.iter().take(60) {
            let loc = ev
                .page_path
                .as_deref()
                .or(ev.dataset_path.as_deref())
                .or(ev.node_id.as_deref())
                .unwrap_or(&ev.id);
            ev_md.push_str(&format!("- **`{}`** ({}) — `{loc}`", ev.id, ev.kind));
            if let Some(c) = ev.confidence {
                ev_md.push_str(&format!(" · confidence {:.2}", c));
            }
            if let Some(ref vs) = ev.validation_status {
                ev_md.push_str(&format!(" · `{vs}`"));
            }
            ev_md.push('\n');
            if let Some(ref q) = ev.quote {
                ev_md.push_str(&format!("  > \"{}\"\n", q.replace('\n', " ")));
            }
        }
        cells.push(markdown_cell(&ev_md));
    }

    let cell_count = cells.len();
    let notebook = json!({
        "nbformat": 4,
        "nbformat_minor": 5,
        "metadata": {
            "kernelspec": {
                "display_name": "Python 3",
                "language": "python",
                "name": "python3"
            },
            "language_info": {
                "name": "python",
                "version": "3.11"
            },
            "cabinetAnalysis": provenance,
        },
        "cells": cells,
    });

    let serialized = serde_json::to_string_pretty(&notebook)
        .map_err(|e| CoreError::Internal(format!("Serialize .ipynb notebook: {e}")))?;

    if let Some(parent) = resolved_target.parent() {
        fs::create_dir_all(parent)?;
    }
    let tmp = resolved_target.with_extension(format!("ipynb.{}.tmp", &Uuid::new_v4().to_string()[..8]));
    fs::write(&tmp, serialized.as_bytes())?;
    fs::rename(&tmp, &resolved_target)?;

    Ok(ExportNotebookResponse {
        path: target_rel,
        artifact_id: artifact.id.clone(),
        cell_count,
        bytes_written: serialized.len(),
        provenance,
    })
}

/// Inspect a room-confined `.ipynb` notebook's `metadata.cabinetAnalysis` against current
/// files on disk to detect input drift and report whether preserved immutable versions exist.
pub fn check_notebook_drift(
    data_dir: &Path,
    notebook_virtual_path: &str,
) -> CoreResult<NotebookDriftReport> {
    let resolved = resolve_content_path(data_dir, notebook_virtual_path)?;
    if !resolved.is_file() {
        return Err(CoreError::NotFound(format!(
            "Notebook not found at {notebook_virtual_path}"
        )));
    }
    let raw = fs::read_to_string(&resolved)?;
    let parsed: Value = serde_json::from_str(&raw)
        .map_err(|e| CoreError::InvalidPath(format!("Invalid .ipynb JSON: {e}")))?;

    let Some(meta_val) = parsed
        .get("metadata")
        .and_then(|m| m.get("cabinetAnalysis"))
    else {
        return Ok(NotebookDriftReport {
            path: notebook_virtual_path.to_string(),
            is_cabinet_analysis_notebook: false,
            artifact_id: None,
            exported_at: None,
            drifted: false,
            can_reproduce_from_preserved: false,
            inputs: Vec::new(),
        });
    };

    let provenance: NotebookProvenanceMetadata = serde_json::from_value(meta_val.clone())
        .map_err(|e| CoreError::InvalidPath(format!("Invalid cabinetAnalysis metadata: {e}")))?;

    let mut statuses = Vec::with_capacity(provenance.inputs.len());
    let mut any_drifted = false;
    let mut all_preserved = !provenance.inputs.is_empty();

    for inp in &provenance.inputs {
        let preserved_available = inp
            .preserved_path
            .as_deref()
            .map(|rel| data_dir.join(rel).is_file())
            .unwrap_or(false);
        if !preserved_available {
            all_preserved = false;
        }

        let live_path = resolve_content_path(data_dir, &inp.path).ok();
        let (status, current_hash, detail) = match live_path {
            Some(ref p) if p.is_file() => match fs::read(p) {
                Ok(bytes) => {
                    let cur_hash = sha256_hex(&bytes);
                    let mut modified = cur_hash != inp.original_hash;
                    let mut extra_detail: Option<String> = None;

                    // Also check graph overrides drift for knowledge graph inputs
                    if !modified && (inp.kind == "wiki_graph" || inp.kind == "subgraph") {
                        if let Ok((_, cur_ov)) = load_canonical_wiki_graph(data_dir, &inp.path) {
                            if inp.overrides_hash.as_deref() != Some(cur_ov.as_str()) {
                                modified = true;
                                extra_detail = Some(format!(
                                    "Entity overrides changed (original={}, current={cur_ov}).",
                                    inp.overrides_hash.as_deref().unwrap_or("none")
                                ));
                            }
                        }
                    }

                    if modified {
                        any_drifted = true;
                        (
                            "modified".to_string(),
                            Some(cur_hash),
                            extra_detail.or_else(|| {
                                Some("Live input file differs from original SHA-256 hash.".into())
                            }),
                        )
                    } else {
                        ("unchanged".to_string(), Some(cur_hash), None)
                    }
                }
                Err(err) => {
                    any_drifted = true;
                    ("missing".to_string(), None, Some(err.to_string()))
                }
            },
            _ => {
                any_drifted = true;
                (
                    "missing".to_string(),
                    None,
                    Some("Original input file no longer exists at this path.".into()),
                )
            }
        };

        let mut final_detail = detail;
        if !preserved_available {
            let loss_msg = "Preserved immutable snapshot/dataset copy is missing on disk; original-version reproduction is unavailable.";
            final_detail = Some(match final_detail {
                Some(prev) => format!("{prev} {loss_msg}"),
                None => loss_msg.into(),
            });
        }

        statuses.push(NotebookInputDriftStatus {
            kind: inp.kind.clone(),
            path: inp.path.clone(),
            status,
            original_hash: inp.original_hash.clone(),
            current_hash,
            snapshot_id: inp.snapshot_id.clone(),
            preserved_available,
            preserved_path: inp.preserved_path.clone(),
            detail: final_detail,
        });
    }

    Ok(NotebookDriftReport {
        path: notebook_virtual_path.to_string(),
        is_cabinet_analysis_notebook: true,
        artifact_id: Some(provenance.artifact_id),
        exported_at: Some(provenance.exported_at),
        drifted: any_drifted,
        can_reproduce_from_preserved: all_preserved,
        inputs: statuses,
    })
}
