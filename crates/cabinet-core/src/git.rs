use std::path::Path;
use std::process::Command;

use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use crate::error::{CoreError, CoreResult};
use crate::path_policy::{normalize_virtual_path, resolve_content_path};

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct GitStatusEntry {
    pub code: String,
    pub path: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct GitStatusResponse {
    pub is_repo: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    pub dirty_count: usize,
    pub entries: Vec<GitStatusEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct GitCommitEntry {
    pub hash: String,
    pub date: String,
    pub message: String,
    pub author_name: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct GitDiffResponse {
    pub hash: String,
    pub diff: String,
}

#[derive(Debug, Clone, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct GitCommitRequest {
    pub message: String,
    #[serde(default)]
    pub paths: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct GitCommitResponse {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hash: Option<String>,
    pub nothing_to_commit: bool,
}

fn validate_commit_hash(hash: &str) -> CoreResult<&str> {
    let trimmed = hash.trim();
    if trimmed.len() < 4
        || trimmed.len() > 64
        || !trimmed.bytes().all(|b| b.is_ascii_hexdigit())
    {
        return Err(CoreError::InvalidPath(format!(
            "invalid git commit hash: {hash}"
        )));
    }
    Ok(trimmed)
}

fn is_git_repo(data_dir: &Path) -> bool {
    Command::new("git")
        .arg("-C")
        .arg(data_dir)
        .args(["rev-parse", "--is-inside-work-tree"])
        .output()
        .map(|o| o.status.success() && String::from_utf8_lossy(&o.stdout).trim() == "true")
        .unwrap_or(false)
}

pub fn git_status(data_dir: &Path) -> CoreResult<GitStatusResponse> {
    if !is_git_repo(data_dir) {
        return Ok(GitStatusResponse {
            is_repo: false,
            branch: None,
            dirty_count: 0,
            entries: Vec::new(),
        });
    }

    let branch = Command::new("git")
        .arg("-C")
        .arg(data_dir)
        .args(["rev-parse", "--abbrev-ref", "HEAD"])
        .output()
        .ok()
        .filter(|o| o.status.success())
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .filter(|s| !s.is_empty());

    let out = Command::new("git")
        .arg("-C")
        .arg(data_dir)
        .args(["status", "--porcelain=v1", "-uall"])
        .output()?;

    let mut entries = Vec::new();
    for line in String::from_utf8_lossy(&out.stdout).lines() {
        if line.len() < 4 {
            continue;
        }
        let code = line[..2].trim().to_string();
        let path = line[3..].trim().to_string();
        if !path.is_empty() {
            entries.push(GitStatusEntry { code, path });
        }
    }

    Ok(GitStatusResponse {
        is_repo: true,
        branch,
        dirty_count: entries.len(),
        entries,
    })
}

pub fn git_log(
    data_dir: &Path,
    virtual_path: Option<&str>,
    limit: usize,
) -> CoreResult<Vec<GitCommitEntry>> {
    if !is_git_repo(data_dir) {
        return Ok(Vec::new());
    }
    let limit = limit.clamp(1, 200);
    let mut cmd = Command::new("git");
    cmd.arg("-C").arg(data_dir).args([
        "log",
        &format!("-n{limit}"),
        "--pretty=format:%H%x1f%aI%x1f%an%x1f%s%x1e",
    ]);

    if let Some(vp) = virtual_path.map(str::trim).filter(|s| !s.is_empty()) {
        // Confine path inside data_dir before passing after `--`.
        let _ = resolve_content_path(data_dir, vp)?;
        let norm = normalize_virtual_path(vp);
        cmd.arg("--").arg(norm);
    }

    let out = cmd.output()?;
    if !out.status.success() {
        return Ok(Vec::new());
    }

    let text = String::from_utf8_lossy(&out.stdout);
    let mut commits = Vec::new();
    for record in text.split('\x1e') {
        let rec = record.trim();
        if rec.is_empty() {
            continue;
        }
        let parts: Vec<&str> = rec.split('\x1f').collect();
        if parts.len() < 4 {
            continue;
        }
        commits.push(GitCommitEntry {
            hash: parts[0].to_string(),
            date: parts[1].to_string(),
            author_name: parts[2].to_string(),
            message: parts[3].to_string(),
        });
    }
    Ok(commits)
}

pub fn git_diff(
    data_dir: &Path,
    hash: &str,
    virtual_path: Option<&str>,
) -> CoreResult<GitDiffResponse> {
    let valid_hash = validate_commit_hash(hash)?;
    if !is_git_repo(data_dir) {
        return Err(CoreError::NotFound("not a git repository".into()));
    }
    let mut cmd = Command::new("git");
    cmd.arg("-C")
        .arg(data_dir)
        .args(["show", "--format=", valid_hash]);

    if let Some(vp) = virtual_path.map(str::trim).filter(|s| !s.is_empty()) {
        let _ = resolve_content_path(data_dir, vp)?;
        cmd.arg("--").arg(normalize_virtual_path(vp));
    }

    let out = cmd.output()?;
    if !out.status.success() {
        return Err(CoreError::NotFound(format!("commit {valid_hash} not found")));
    }

    Ok(GitDiffResponse {
        hash: valid_hash.to_string(),
        diff: String::from_utf8_lossy(&out.stdout).into_owned(),
    })
}

pub fn git_commit(
    data_dir: &Path,
    message: &str,
    paths: &[String],
) -> CoreResult<GitCommitResponse> {
    let msg = message.trim();
    if msg.is_empty() {
        return Err(CoreError::InvalidPath("commit message cannot be empty".into()));
    }
    if !is_git_repo(data_dir) {
        return Err(CoreError::InvalidPath("data directory is not a git repository".into()));
    }

    if paths.is_empty() {
        let add = Command::new("git")
            .arg("-C")
            .arg(data_dir)
            .args(["add", "-A"])
            .output()?;
        if !add.status.success() {
            return Err(CoreError::Internal(
                String::from_utf8_lossy(&add.stderr).trim().to_string(),
            ));
        }
    } else {
        let mut norm_paths = Vec::with_capacity(paths.len());
        for p in paths {
            let _ = resolve_content_path(data_dir, p)?;
            norm_paths.push(normalize_virtual_path(p));
        }
        let add = Command::new("git")
            .arg("-C")
            .arg(data_dir)
            .arg("add")
            .arg("--")
            .args(&norm_paths)
            .output()?;
        if !add.status.success() {
            return Err(CoreError::Internal(
                String::from_utf8_lossy(&add.stderr).trim().to_string(),
            ));
        }
    }

    // Check if anything is actually staged.
    let diff_cached = Command::new("git")
        .arg("-C")
        .arg(data_dir)
        .args(["diff", "--cached", "--quiet"])
        .status()?;
    if diff_cached.success() {
        return Ok(GitCommitResponse {
            ok: true,
            hash: None,
            nothing_to_commit: true,
        });
    }

    let commit = Command::new("git")
        .arg("-C")
        .arg(data_dir)
        .args(["commit", "-m", msg])
        .output()?;
    if !commit.status.success() {
        return Err(CoreError::Internal(
            String::from_utf8_lossy(&commit.stderr).trim().to_string(),
        ));
    }

    let head = Command::new("git")
        .arg("-C")
        .arg(data_dir)
        .args(["rev-parse", "HEAD"])
        .output()?;
    let hash = if head.status.success() {
        Some(String::from_utf8_lossy(&head.stdout).trim().to_string())
    } else {
        None
    };

    Ok(GitCommitResponse {
        ok: true,
        hash,
        nothing_to_commit: false,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use tempfile::TempDir;

    #[test]
    fn status_commit_log_and_diff_roundtrip() {
        let tmp = TempDir::new().unwrap();
        let root = tmp.path();

        assert!(!git_status(root).unwrap().is_repo);

        Command::new("git").arg("-C").arg(root).arg("init").output().unwrap();
        Command::new("git")
            .arg("-C")
            .arg(root)
            .args(["config", "user.email", "test@cabinet.local"])
            .output()
            .unwrap();
        Command::new("git")
            .arg("-C")
            .arg(root)
            .args(["config", "user.name", "Cabinet Test"])
            .output()
            .unwrap();

        fs::create_dir_all(root.join("work")).unwrap();
        fs::write(root.join("work/doc.md"), "# Hello\nVersion 1\n").unwrap();

        let st = git_status(root).unwrap();
        assert!(st.is_repo);
        assert_eq!(st.dirty_count, 1);

        let committed = git_commit(root, "Initial doc", &["work/doc.md".into()]).unwrap();
        assert!(committed.ok);
        assert!(!committed.nothing_to_commit);
        let hash = committed.hash.unwrap();

        let log = git_log(root, Some("work/doc.md"), 10).unwrap();
        assert_eq!(log.len(), 1);
        assert_eq!(log[0].message, "Initial doc");

        let diff = git_diff(root, &hash, Some("work/doc.md")).unwrap();
        assert!(diff.diff.contains("+Version 1"));

        // Flag injection via commit hash rejected.
        assert!(git_diff(root, "--exec=evil", None).is_err());
    }
}
