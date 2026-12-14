use std::fs;
use std::path::Path;

use serde::{Deserialize, Serialize};
use serde_json::json;
use utoipa::ToSchema;
use uuid::Uuid;

use cabinet_core::error::{CoreError, CoreResult};
use cabinet_core::path_policy::resolve_content_path;
use cabinet_core::search::{SearchEngine, SearchScope};

use crate::artifact::{AnalysisCell, AnalysisTable, EvidenceRef, StructuralObservation};

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct DocSearchRequest {
    pub query: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cabinet: Option<String>,
    #[serde(default = "default_doc_limit")]
    pub limit: usize,
}

fn default_doc_limit() -> usize {
    15
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct DocReadExcerptRequest {
    pub page_path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub needle: Option<String>,
    #[serde(default = "default_start_line")]
    pub start_line: usize,
    #[serde(default = "default_max_lines")]
    pub max_lines: usize,
}

fn default_start_line() -> usize {
    1
}

fn default_max_lines() -> usize {
    80
}

pub struct RetrievalOutput {
    pub table: AnalysisTable,
    pub data: serde_json::Value,
    pub observations: Vec<StructuralObservation>,
    pub evidence: Vec<EvidenceRef>,
}

pub fn execute_doc_search(
    search: &SearchEngine,
    req: &DocSearchRequest,
) -> CoreResult<RetrievalOutput> {
    let query = req.query.trim();
    if query.is_empty() {
        return Err(CoreError::InvalidPath("doc_search requires a non-empty query".into()));
    }
    let cap = req.limit.clamp(1, 50);
    let response = search.search(query, SearchScope::Pages, cap, req.cabinet.as_deref(), false)?;

    let mut rows = Vec::with_capacity(response.pages.len());
    let mut evidence = Vec::with_capacity(response.pages.len());
    for hit in &response.pages {
        let quote = hit
            .matches
            .first()
            .map(|m| m.context.clone())
            .unwrap_or_default();
        let ev_id = format!("ev:doc:{}", hit.path);
        evidence.push(EvidenceRef {
            id: ev_id,
            kind: "document".into(),
            node_id: None,
            edge_key: None,
            page_path: Some(hit.path.clone()),
            dataset_path: None,
            source_id: None,
            version_id: None,
            quote: if quote.is_empty() { None } else { Some(quote.clone()) },
            confidence: Some(1.0),
            provenance: Some("explicit".into()),
            validation_status: Some("deterministic".into()),
            extractor: Some("fts5".into()),
            timestamp: None,
        });
        rows.push(vec![
            AnalysisCell::String(hit.path.clone()),
            AnalysisCell::String(hit.title.clone()),
            AnalysisCell::Int(hit.match_count as i64),
            AnalysisCell::String(quote),
        ]);
    }

    let table = AnalysisTable {
        columns: vec!["path".into(), "title".into(), "match_count".into(), "excerpt".into()],
        column_types: vec!["String".into(), "String".into(), "Int64".into(), "String".into()],
        total_rows: rows.len(),
        rows,
        truncated: false,
    };

    let obs = StructuralObservation {
        id: format!("obs:{}", Uuid::new_v4()),
        category: "document_match".into(),
        statement: format!(
            "Document search for '{}' matched {} pages.",
            query,
            response.pages.len()
        ),
        metrics: Some(json!({ "hitCount": response.pages.len() })),
        evidence_ids: evidence.iter().map(|e| e.id.clone()).collect(),
    };

    Ok(RetrievalOutput {
        table,
        data: serde_json::to_value(&response.pages).unwrap_or(serde_json::Value::Null),
        observations: vec![obs],
        evidence,
    })
}

pub fn execute_doc_read_excerpt(
    data_dir: &Path,
    req: &DocReadExcerptRequest,
) -> CoreResult<RetrievalOutput> {
    let resolved = resolve_content_path(data_dir, &req.page_path)?;
    if !resolved.is_file() {
        return Err(CoreError::NotFound(format!(
            "Document not found: {}",
            req.page_path
        )));
    }
    let content = fs::read_to_string(&resolved)?;
    let lines: Vec<&str> = content.lines().collect();
    let max_lines = req.max_lines.clamp(1, 200);

    let start_idx = if let Some(ref needle) = req.needle {
        let lower_needle = needle.to_ascii_lowercase();
        lines
            .iter()
            .position(|l| l.to_ascii_lowercase().contains(&lower_needle))
            .map(|pos| pos.saturating_sub(3))
            .unwrap_or_else(|| req.start_line.saturating_sub(1))
    } else {
        req.start_line.saturating_sub(1)
    };

    let end_idx = (start_idx + max_lines).min(lines.len());
    let excerpt = if start_idx < lines.len() {
        lines[start_idx..end_idx].join("\n")
    } else {
        String::new()
    };

    let quote_preview = if excerpt.chars().count() > 300 {
        let clipped: String = excerpt.chars().take(300).collect();
        format!("{clipped}...")
    } else {
        excerpt.clone()
    };

    let ev = EvidenceRef {
        id: format!("ev:doc:{}:L{}-L{}", req.page_path, start_idx + 1, end_idx),
        kind: "document".into(),
        node_id: None,
        edge_key: None,
        page_path: Some(req.page_path.clone()),
        dataset_path: None,
        source_id: None,
        version_id: None,
        quote: Some(quote_preview),
        confidence: Some(1.0),
        provenance: Some("explicit".into()),
        validation_status: Some("deterministic".into()),
        extractor: Some("file_read".into()),
        timestamp: None,
    };

    let table = AnalysisTable {
        columns: vec![
            "page_path".into(),
            "start_line".into(),
            "end_line".into(),
            "excerpt".into(),
        ],
        column_types: vec![
            "String".into(),
            "Int64".into(),
            "Int64".into(),
            "String".into(),
        ],
        rows: vec![vec![
            AnalysisCell::String(req.page_path.clone()),
            AnalysisCell::Int((start_idx + 1) as i64),
            AnalysisCell::Int(end_idx as i64),
            AnalysisCell::String(excerpt.clone()),
        ]],
        total_rows: 1,
        truncated: end_idx < lines.len(),
    };

    let obs = StructuralObservation {
        id: format!("obs:{}", Uuid::new_v4()),
        category: "document_match".into(),
        statement: format!(
            "Read lines {}-{} of '{}' ({} total lines).",
            start_idx + 1,
            end_idx,
            req.page_path,
            lines.len()
        ),
        metrics: Some(json!({
            "startLine": start_idx + 1,
            "endLine": end_idx,
            "totalLines": lines.len(),
        })),
        evidence_ids: vec![ev.id.clone()],
    };

    Ok(RetrievalOutput {
        table,
        data: json!({
            "pagePath": req.page_path,
            "startLine": start_idx + 1,
            "endLine": end_idx,
            "totalLines": lines.len(),
            "excerpt": excerpt,
        }),
        observations: vec![obs],
        evidence: vec![ev],
    })
}
