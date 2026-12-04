use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};

use chrono::Utc;
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;
use uuid::Uuid;

use crate::error::{CoreError, CoreResult};

const ROOT_CDP_METHODS: &[&str] = &[
    "Browser.getVersion",
    "Target.activateTarget",
    "Target.attachToTarget",
    "Target.closeTarget",
    "Target.createTarget",
    "Target.getTargets",
    "Target.setDiscoverTargets",
];

const PAGE_CDP_DOMAINS: &[&str] = &[
    "Accessibility",
    "CSS",
    "DOM",
    "Debugger",
    "Emulation",
    "IO",
    "Input",
    "Network",
    "Page",
    "Runtime",
    "Target",
];

#[derive(Debug, Clone, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ValidateTabUrlRequest {
    pub url: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub client_origin: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ValidateTabUrlResponse {
    pub allowed: bool,
    pub loopback_eligible: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

#[derive(Debug, Clone, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct CreateAutomationRunRequest {
    pub run_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hidden_origin: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct AutomationRunInfo {
    pub run_id: String,
    pub capability_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hidden_origin: Option<String>,
    pub owned_targets: Vec<String>,
    pub created_at: String,
}

#[derive(Debug, Clone, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct RegisterOwnedTargetRequest {
    pub target_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct TargetPolicyCheckResponse {
    pub run_id: String,
    pub target_id: String,
    pub can_close: bool,
}

/// Tab URL allowlist enforced by Cabinet's browser daemon (`docs/BROWSER.md`):
/// only `http:`, `https:`, `chrome-extension:`, and `about:blank` are permitted;
/// `javascript:`, `file:`, `data:`, and embedded credentials are rejected.
pub fn validate_tab_url(raw_url: &str) -> Result<(), &'static str> {
    let trimmed = raw_url.trim();
    if trimmed == "about:blank" {
        return Ok(());
    }
    let rest = if let Some(r) = trimmed.strip_prefix("https://") {
        r
    } else if let Some(r) = trimmed.strip_prefix("http://") {
        r
    } else if let Some(r) = trimmed.strip_prefix("chrome-extension://") {
        r
    } else {
        return Err("disallowed-scheme");
    };
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    if authority.is_empty() {
        return Err("missing-host");
    }
    if authority.contains('@') {
        return Err("credentials-not-allowed");
    }
    Ok(())
}

/// Loopback eligibility check (`docs/BROWSER.md`): absent origin (local CLI) or
/// `http(s)://127.0.0.1`, `localhost`, or `[::1]` is eligible; remote LAN clients are not.
pub fn is_loopback_origin(origin: Option<&str>) -> bool {
    let Some(raw) = origin.map(str::trim).filter(|s| !s.is_empty()) else {
        return true;
    };
    let Some(rest) = raw
        .strip_prefix("http://")
        .or_else(|| raw.strip_prefix("https://"))
    else {
        return false;
    };
    let authority = rest.split('/').next().unwrap_or("");
    if let Some(after_bracket) = authority.strip_prefix("[::1]") {
        return after_bracket.is_empty() || after_bracket.starts_with(':');
    }
    let host = authority.split(':').next().unwrap_or("");
    host.eq_ignore_ascii_case("localhost") || host == "127.0.0.1"
}

/// Verify whether a CDP method is permitted through the AlohaJet capability bridge.
pub fn is_allowed_bridge_cdp_method(method: &str, has_session: bool) -> bool {
    if !has_session {
        return ROOT_CDP_METHODS.contains(&method);
    }
    let Some((domain, _)) = method.split_once('.') else {
        return false;
    };
    PAGE_CDP_DOMAINS.contains(&domain)
}

/// Strip Chrome Web Store CRX2 or CRX3 headers to return the raw ZIP payload slice.
pub fn strip_crx_header(bytes: &[u8]) -> CoreResult<&[u8]> {
    if bytes.len() < 16 || &bytes[..4] != b"Cr24" {
        return Err(CoreError::InvalidPath("not a valid CRX2/CRX3 payload".into()));
    }
    let version = u32::from_le_bytes([bytes[4], bytes[5], bytes[6], bytes[7]]);
    match version {
        2 => {
            let pub_len = u32::from_le_bytes([bytes[8], bytes[9], bytes[10], bytes[11]]) as usize;
            let sig_len = u32::from_le_bytes([bytes[12], bytes[13], bytes[14], bytes[15]]) as usize;
            let offset = 16usize
                .checked_add(pub_len)
                .and_then(|v| v.checked_add(sig_len))
                .ok_or_else(|| CoreError::InvalidPath("CRX2 header overflow".into()))?;
            if offset > bytes.len() {
                return Err(CoreError::InvalidPath("truncated CRX2 payload".into()));
            }
            Ok(&bytes[offset..])
        }
        3 => {
            let header_len =
                u32::from_le_bytes([bytes[8], bytes[9], bytes[10], bytes[11]]) as usize;
            let offset = 12usize
                .checked_add(header_len)
                .ok_or_else(|| CoreError::InvalidPath("CRX3 header overflow".into()))?;
            if offset > bytes.len() {
                return Err(CoreError::InvalidPath("truncated CRX3 payload".into()));
            }
            Ok(&bytes[offset..])
        }
        _ => Err(CoreError::InvalidPath(format!(
            "unsupported CRX version: {version}"
        ))),
    }
}

struct RunRecord {
    info: AutomationRunInfo,
    owned_set: HashSet<String>,
}

/// Per-run AlohaJet capability & target ownership registry (`docs/BROWSER.md`):
/// ensures automation runs can only close tabs they created and isolates internal targets.
#[derive(Clone, Default)]
pub struct AutomationRunRegistry {
    runs: Arc<Mutex<HashMap<String, RunRecord>>>,
}

impl AutomationRunRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn list(&self) -> Vec<AutomationRunInfo> {
        let map = self.runs.lock().unwrap();
        let mut out: Vec<AutomationRunInfo> = map.values().map(|r| r.info.clone()).collect();
        out.sort_by(|a, b| a.created_at.cmp(&b.created_at));
        out
    }

    pub fn create(&self, req: CreateAutomationRunRequest) -> CoreResult<AutomationRunInfo> {
        let run_id = req.run_id.trim().to_string();
        if run_id.is_empty() {
            return Err(CoreError::InvalidPath("runId cannot be empty".into()));
        }
        let capability_id = format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
        let info = AutomationRunInfo {
            run_id: run_id.clone(),
            capability_id,
            hidden_origin: req.hidden_origin,
            owned_targets: Vec::new(),
            created_at: Utc::now().to_rfc3339(),
        };
        self.runs.lock().unwrap().insert(
            run_id,
            RunRecord {
                info: info.clone(),
                owned_set: HashSet::new(),
            },
        );
        Ok(info)
    }

    pub fn register_owned_target(
        &self,
        run_id: &str,
        target_id: &str,
    ) -> CoreResult<AutomationRunInfo> {
        let mut map = self.runs.lock().unwrap();
        let rec = map
            .get_mut(run_id)
            .ok_or_else(|| CoreError::NotFound(format!("automation run {run_id}")))?;
        let tid = target_id.trim().to_string();
        if tid.is_empty() {
            return Err(CoreError::InvalidPath("targetId cannot be empty".into()));
        }
        if rec.owned_set.insert(tid.clone()) {
            rec.info.owned_targets.push(tid);
        }
        Ok(rec.info.clone())
    }

    pub fn can_close_target(&self, run_id: &str, target_id: &str) -> CoreResult<bool> {
        let map = self.runs.lock().unwrap();
        let rec = map
            .get(run_id)
            .ok_or_else(|| CoreError::NotFound(format!("automation run {run_id}")))?;
        Ok(rec.owned_set.contains(target_id))
    }

    pub fn release(&self, run_id: &str) -> CoreResult<()> {
        let removed = self.runs.lock().unwrap().remove(run_id);
        if removed.is_none() {
            return Err(CoreError::NotFound(format!("automation run {run_id}")));
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn enforces_tab_url_allowlist_and_loopback_origin() {
        assert!(validate_tab_url("https://example.com/docs").is_ok());
        assert!(validate_tab_url("chrome-extension://abcdef/options.html").is_ok());
        assert!(validate_tab_url("about:blank").is_ok());
        assert!(validate_tab_url("javascript:alert(1)").is_err());
        assert!(validate_tab_url("file:///etc/passwd").is_err());
        assert!(validate_tab_url("data:text/html,<script>").is_err());

        assert!(is_loopback_origin(None));
        assert!(is_loopback_origin(Some("http://127.0.0.1:4000")));
        assert!(is_loopback_origin(Some("http://localhost:3000")));
        assert!(is_loopback_origin(Some("http://[::1]:3000")));
        assert!(!is_loopback_origin(Some("https://192.168.1.50:3000")));
    }

    #[test]
    fn strips_crx3_header_and_enforces_cdp_allowlist_and_run_ownership() {
        let mut crx3 = Vec::new();
        crx3.extend_from_slice(b"Cr24");
        crx3.extend_from_slice(&3u32.to_le_bytes());
        crx3.extend_from_slice(&4u32.to_le_bytes());
        crx3.extend_from_slice(&[1, 2, 3, 4]); // dummy protobuf header
        crx3.extend_from_slice(b"PK\x03\x04zipdata");
        assert_eq!(strip_crx_header(&crx3).unwrap(), b"PK\x03\x04zipdata");

        assert!(is_allowed_bridge_cdp_method("Target.getTargets", false));
        assert!(!is_allowed_bridge_cdp_method("Extensions.loadUnpacked", false));
        assert!(is_allowed_bridge_cdp_method("Page.navigate", true));
        assert!(!is_allowed_bridge_cdp_method("Browser.close", true));

        let reg = AutomationRunRegistry::new();
        reg.create(CreateAutomationRunRequest {
            run_id: "run-1".into(),
            hidden_origin: Some("http://127.0.0.1:4000".into()),
        })
        .unwrap();
        reg.register_owned_target("run-1", "tab-created").unwrap();
        assert!(reg.can_close_target("run-1", "tab-created").unwrap());
        assert!(!reg.can_close_target("run-1", "user-tab").unwrap());
        reg.release("run-1").unwrap();
    }
}
