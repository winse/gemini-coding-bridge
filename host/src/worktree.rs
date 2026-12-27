use crate::error::{HostError, HostResult};
use crate::filesystem::safe_path::resolve_workspace_path;
use crate::snapshots::SnapshotStore;
use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use tokio::process::Command;

// The host owns stdin for Native Messaging. On Windows even a noninteractive
// Git command can block inspecting an inherited pipe with a pending read.
fn git_command() -> Command {
    let mut cmd = Command::new("git");
    cmd.stdin(Stdio::null());
    cmd
}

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
    let check = git_command()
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

    // Reusing an agent ID must never discard an earlier branch's pending work.
    let target_dir = wt_base.join(format!(
        "{}-{}",
        sanitize_token(subagent_id),
        uuid::Uuid::new_v4().simple()
    ));

    let add_out = git_command()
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
    let status_out = git_command()
        .arg("-C")
        .arg(worktree_root)
        .args(["status", "--porcelain", "-z", "--no-renames", "-uall"])
        .output()
        .await
        .map_err(|e| HostError::invalid_args(format!("git status failed: {e}")))?;

    if !status_out.status.success() {
        return Err(HostError::invalid_args("git status failed in worktree"));
    }

    let mut modified_files = BTreeSet::new();
    let mut deleted_files = BTreeSet::new();
    let mut untracked_files = Vec::new();

    let status_str = String::from_utf8(status_out.stdout)
        .map_err(|_| HostError::invalid_path("Worktree contains a non-UTF-8 path"))?;
    for line in status_str.split('\0') {
        if line.len() < 4 {
            continue;
        }
        let code = &line[..2];
        let raw_path = line[3..].to_owned();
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

    let diff_out = git_command()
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

    // Pin the detached baseline. Read all source and parent bytes before any mutation.
    let base = git_command()
        .arg("-C")
        .arg(worktree_root)
        .args(["rev-parse", "--verify", "HEAD"])
        .output()
        .await
        .map_err(|e| HostError::invalid_args(format!("Cannot inspect isolated HEAD: {e}")))?;
    if !base.status.success() {
        return Err(HostError::invalid_args("Cannot verify isolated HEAD"));
    }
    let base = String::from_utf8_lossy(&base.stdout).trim().to_owned();
    let mut changes = Vec::new();
    for rel in all_targets {
        let bytes = if report.deleted_files.contains(&rel) {
            None
        } else {
            let src = resolve_workspace_path(worktree_root, &rel, false, false, false)?;
            Some(fs::read(&src.absolute).map_err(|e| {
                HostError::invalid_path(format!("Failed reading worktree file '{rel}': {e}"))
            })?)
        };
        let parent_path = resolve_workspace_path(parent_root, &rel, true, true, true)?.absolute;
        let prior = match fs::read(&parent_path) {
            Ok(data) => Some(data),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
            Err(e) => {
                return Err(HostError::invalid_path(format!(
                    "Cannot inspect parent file '{rel}': {e}"
                )))
            }
        };
        if prior != bytes {
            changes.push((rel, prior, bytes));
        }
    }
    if changes.is_empty() {
        return Ok(vec![]);
    }
    let paths: Vec<_> = changes.iter().map(|(rel, _, _)| rel.as_str()).collect();
    let git = |args: &[&str]| {
        let mut cmd = git_command();
        cmd.arg("--literal-pathspecs")
            .arg("--no-optional-locks")
            .arg("-C")
            .arg(parent_root)
            .args(args)
            .arg(&base)
            .arg("--")
            .args(&paths);
        cmd
    };
    let git_error = |e| HostError::invalid_args(format!("Cannot compare parent worktree: {e}"));
    // git diff ignores untracked paths. Check new destinations against the base tree too.
    let tree = git(&["ls-tree", "-r", "-z", "--name-only"])
        .output()
        .await
        .map_err(git_error)?;
    if !tree.status.success() {
        return Err(HostError::invalid_args(
            "Cannot verify parent worktree baseline",
        ));
    }
    let names: BTreeSet<_> = tree.stdout.split(|b| *b == 0).collect();
    for (rel, prior, _) in &changes {
        if prior.is_some() && !names.contains(rel.as_bytes()) {
            return Err(HostError::file_changed(format!(
                "Parent already contains '{rel}'"
            )));
        }
    }
    for cached in [true, false] {
        let mut args = vec!["diff", "--quiet", "--no-ext-diff"];
        if cached {
            args.push("--cached");
        }
        let diff = git(&args).output().await.map_err(git_error)?;
        if !diff.status.success() {
            return Err(HostError::file_changed(
                "Parent changes overlap this worktree. Merge cancelled.",
            ));
        }
    }
    let op_id = format!("wt-apply-{}", sanitize_token(subagent_id));
    snapshots.apply_worktree(
        parent_session_id,
        parent_workspace_id,
        &op_id,
        parent_root,
        changes,
    )
}

pub async fn cleanup_git_worktree(parent_root: &Path, worktree_root: &Path) -> HostResult<()> {
    let removed = git_command()
        .arg("-C")
        .arg(parent_root)
        .args(["worktree", "remove", "--force"])
        .arg(worktree_root)
        .output()
        .await
        .map_err(|e| HostError::invalid_args(format!("Cannot remove isolated worktree: {e}")))?;
    if !removed.status.success() {
        return Err(HostError::invalid_args(format!(
            "Git refused worktree removal: {}",
            String::from_utf8_lossy(&removed.stderr)
        )));
    }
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
