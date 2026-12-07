use crate::error::{HostError, HostResult};
use std::collections::HashMap;

/// File-level write lease registry and path scope guard for parallel subagents
/// sharing a single workspace (`isolation: "shared"`).
#[derive(Default)]
pub struct PathLeaseRegistry {
    /// Key: `(workspace_id, normalized_rel_path)` -> Value: `owner_session_id`
    leases: HashMap<(String, String), String>,
}

impl PathLeaseRegistry {
    pub fn new() -> Self {
        Self {
            leases: HashMap::new(),
        }
    }

    /// Read-only pre-flight check (used during `tool.preview`) that verifies `scope_paths`
    /// and ensures no sibling session currently holds an exclusive write lease on `rel_paths`,
    /// without permanently locking the path before user approval is granted.
    pub fn check_can_acquire(
        &self,
        workspace_id: &str,
        session_id: &str,
        rel_paths: &[String],
        scope_paths: Option<&[String]>,
    ) -> HostResult<Vec<String>> {
        let normalized: Vec<String> = rel_paths.iter().map(|p| normalize_rel(p)).collect();

        if let Some(scopes) = scope_paths {
            if !scopes.is_empty() {
                let norm_scopes: Vec<String> = scopes.iter().map(|s| normalize_rel(s)).collect();
                for path in &normalized {
                    let allowed = norm_scopes.iter().any(|sc| {
                        sc.is_empty()
                            || sc == "."
                            || path == sc
                            || path.starts_with(&format!("{sc}/"))
                    });
                    if !allowed {
                        return Err(HostError::permission_denied(format!(
                            "Subagent session '{session_id}' is restricted to scope {:?}, cannot modify '{path}'",
                            scopes
                        )));
                    }
                }
            }
        }

        for path in &normalized {
            let key = (workspace_id.to_string(), path.clone());
            if let Some(existing_owner) = self.leases.get(&key) {
                if existing_owner != session_id {
                    return Err(HostError::patch_conflict(format!(
                        "File '{path}' is currently locked by parallel session '{existing_owner}'; coordinate non-overlapping scopes or use worktree isolation"
                    )));
                }
            }
        }

        Ok(normalized)
    }

    /// Validates optional `scope_paths` restriction and commits exclusive write leases
    /// for `session_id` on all target `rel_paths`. Atomically aborts if any path fails
    /// validation or is locked by a sibling session.
    pub fn acquire_paths(
        &mut self,
        workspace_id: &str,
        session_id: &str,
        rel_paths: &[String],
        scope_paths: Option<&[String]>,
    ) -> HostResult<()> {
        let normalized =
            self.check_can_acquire(workspace_id, session_id, rel_paths, scope_paths)?;

        for path in normalized {
            self.leases
                .insert((workspace_id.to_string(), path), session_id.to_string());
        }
        Ok(())
    }

    pub fn release_session(&mut self, session_id: &str) {
        self.leases.retain(|_, owner| owner != session_id);
    }

    pub fn release_workspace(&mut self, workspace_id: &str) {
        self.leases.retain(|(ws, _), _| ws != workspace_id);
    }
}

fn normalize_rel(raw: &str) -> String {
    raw.replace('\\', "/")
        .trim()
        .trim_start_matches("./")
        .trim_matches('/')
        .to_string()
}
