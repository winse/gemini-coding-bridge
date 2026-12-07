use crate::error::{HostError, HostResult};
use crate::filesystem::safe_path::resolve_workspace_path;
use crate::snapshots::SnapshotStore;
use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;
use std::fs;
use std::path::{Path, PathBuf};
use tokio::process::Command;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeRecord {
    pub worktree_workspace_id: String,
    pub parent_workspace_id: String,
    pub parent_session_id: String,
    pub subagent_id: String,
    pub root_path: PathBuf,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeDiffReport {
    pub modified_files: Vec<String>,
    pub deleted_files: Vec<String>,
    pub diff: String,
}

pub async fn create_git_worktree(
    data_dir: &Path,
    parent_root: &Path,
    parent_session_id: &str,
    subagent_id: &str,
) -> HostResult<PathBuf> {
    let check = Command::new("git")
        .arg("-C")
        .arg(parent_root)
        .args(["rev-parse", "--is-inside-work-tree"])
        .output()
        .await
        .map_err(|e| HostError::invalid_args(format!("Failed invoking git: {e}")))?;

    if !check.status.success() {
        return Err(HostError::invalid_args(
            "Workspace is not a Git repository; cannot create isolated git worktree (use shared isolation instead)",
        ));
    }

    let wt_base = data_dir
        .join("worktrees")
        .join(sanitize_token(parent_session_id));
    fs::create_dir_all(&wt_base).map_err(|e| {
        HostError::permission_denied(format!("Cannot create worktrees base dir: {e}"))
    })?;

    let target_dir = wt_base.join(sanitize_token(subagent_id));
    if target_dir.exists() {
        let _ = cleanup_git_worktree(parent_root, &target_dir).await;
    }

    let add_out = Command::new("git")
        .arg("-C")
        .arg(parent_root)
        .args(["worktree", "add", "--detach"])
        .arg(&target_dir)
        .arg("HEAD")
        .output()
        .await
        .map_err(|e| HostError::invalid_args(format!("Failed running git worktree add: {e}")))?;

    if !add_out.status.success() {
        let stderr = String::from_utf8_lossy(&add_out.stderr);
        return Err(HostError::invalid_args(format!(
            "git worktree add failed: {}",
            stderr.trim()
        )));
    }

    fs::canonicalize(&target_dir).map_err(|e| {
        HostError::invalid_path(format!("Cannot canonicalize created worktree path: {e}"))
    })
}

pub async fn inspect_worktree_diff(worktree_root: &Path) -> HostResult<WorktreeDiffReport> {
    let status_out = Command::new("git")
        .arg("-C")
        .arg(worktree_root)
        .args(["status", "--porcelain", "-uall"])
        .output()
        .await
        .map_err(|e| HostError::invalid_args(format!("git status failed: {e}")))?;

    if !status_out.status.success() {
        return Err(HostError::invalid_args("git status failed in worktree"));
    }

    let mut modified_files = BTreeSet::new();
    let mut deleted_files = BTreeSet::new();
    let mut untracked_files = Vec::new();

    let status_str = String::from_utf8_lossy(&status_out.stdout);
    for line in status_str.lines() {
        if line.len() < 4 {
            continue;
        }
        let code = &line[..2];
        let raw_path = line[3..].trim().trim_matches('"').replace('\\', "/");
        if raw_path.is_empty() {
            continue;
        }
        if code.contains('D') {
            deleted_files.insert(raw_path);
        } else if code == "??" {
            modified_files.insert(raw_path.clone());
            untracked_files.push(raw_path);
        } else {
            modified_files.insert(raw_path);
        }
    }

    let diff_out = Command::new("git")
        .arg("-C")
        .arg(worktree_root)
        .args(["diff", "HEAD"])
        .output()
        .await
        .map_err(|e| HostError::invalid_args(format!("git diff failed: {e}")))?;

    let mut full_diff = String::from_utf8_lossy(&diff_out.stdout).to_string();
    for rel in untracked_files {
        if let Ok(resolved) = resolve_workspace_path(worktree_root, &rel, false, false, false) {
            if let Ok(content) = fs::read_to_string(&resolved.absolute) {
                full_diff.push_str(&format!("\n--- /dev/null\n+++ b/{rel}\n"));
                let lines: Vec<&str> = content.lines().collect();
                full_diff.push_str(&format!("@@ -0,0 +1,{} @@\n", lines.len()));
                for l in lines {
                    full_diff.push_str(&format!("+{l}\n"));
                }
            }
        }
    }

    Ok(WorktreeDiffReport {
        modified_files: modified_files.into_iter().collect(),
        deleted_files: deleted_files.into_iter().collect(),
        diff: full_diff,
    })
}

pub async fn apply_worktree_changes(
    worktree_root: &Path,
    parent_root: &Path,
    snapshots: &SnapshotStore,
    parent_session_id: &str,
    parent_workspace_id: &str,
    subagent_id: &str,
    filter_paths: Option<&[String]>,
) -> HostResult<Vec<String>> {
    let report = inspect_worktree_diff(worktree_root).await?;
    let mut all_targets: Vec<String> = report
        .modified_files
        .iter()
        .chain(report.deleted_files.iter())
        .cloned()
        .collect();

    if let Some(allowed) = filter_paths {
        if !allowed.is_empty() {
            all_targets.retain(|p| allowed.iter().any(|a| a == p));
        }
    }

    if all_targets.is_empty() {
        return Ok(Vec::new());
    }

    // Capture byte-for-byte pre-merge snapshot on parent workspace so /undo works seamlessly!
    let op_id = format!("wt-apply-{}", sanitize_token(subagent_id));
    let _ = snapshots.capture_before_edit(
        parent_session_id,
        parent_workspace_id,
        &op_id,
        parent_root,
        &all_targets,
    )?;

    let mut applied = Vec::new();
    for rel in &report.modified_files {
        if !all_targets.contains(rel) {
            continue;
        }
        let src = resolve_workspace_path(worktree_root, rel, false, false, false)?;
        let dst = resolve_workspace_path(parent_root, rel, true, true, true)?;
        let bytes = fs::read(&src.absolute).map_err(|e| {
            HostError::invalid_path(format!("Failed reading worktree file '{rel}': {e}"))
        })?;
        if let Some(parent) = dst.absolute.parent() {
            fs::create_dir_all(parent).map_err(|e| {
                HostError::permission_denied(format!("Failed creating parent directory: {e}"))
            })?;
        }
        fs::write(&dst.absolute, bytes).map_err(|e| {
            HostError::permission_denied(format!("Failed applying worktree file '{rel}': {e}"))
        })?;
        applied.push(rel.clone());
    }

    for rel in &report.deleted_files {
        if !all_targets.contains(rel) {
            continue;
        }
        let dst = resolve_workspace_path(parent_root, rel, true, true, true)?;
        if dst.absolute.is_file() {
            fs::remove_file(&dst.absolute).map_err(|e| {
                HostError::permission_denied(format!(
                    "Failed removing deleted worktree file '{rel}': {e}"
                ))
            })?;
        }
        applied.push(rel.clone());
    }

    Ok(applied)
}

pub async fn cleanup_git_worktree(parent_root: &Path, worktree_root: &Path) -> HostResult<()> {
    let _ = Command::new("git")
        .arg("-C")
        .arg(parent_root)
        .args(["worktree", "remove", "--force"])
        .arg(worktree_root)
        .output()
        .await;

    if worktree_root.exists() {
        let _ = fs::remove_dir_all(worktree_root);
    }
    let _ = Command::new("git")
        .arg("-C")
        .arg(parent_root)
        .args(["worktree", "prune"])
        .output()
        .await;
    Ok(())
}

fn sanitize_token(raw: &str) -> String {
    raw.chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '_'
            }
        })
        .take(48)
        .collect()
}
