use crate::error::{HostError, HostResult};
use crate::filesystem::safe_path::resolve_workspace_path;
use crate::workspace::now_ms;
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotFileRecord {
    pub rel_path: String,
    pub existed_before: bool,
    pub backup_filename: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckpointRecord {
    pub checkpoint_id: String,
    pub session_id: String,
    pub workspace_id: String,
    pub operation_id: String,
    pub created_at_ms: u64,
    pub files: Vec<SnapshotFileRecord>,
}

pub struct SnapshotStore {
    root_dir: PathBuf,
}

impl SnapshotStore {
    pub fn new(data_dir: &Path) -> HostResult<Self> {
        let root_dir = data_dir.join("snapshots");
        fs::create_dir_all(&root_dir).map_err(|e| {
            HostError::permission_denied(format!("Cannot initialize snapshots directory: {e}"))
        })?;
        Ok(Self { root_dir })
    }

    pub fn capture_before_edit(
        &self,
        session_id: &str,
        workspace_id: &str,
        operation_id: &str,
        workspace_root: &Path,
        rel_paths: &[String],
    ) -> HostResult<CheckpointRecord> {
        let safe_session = sanitize_id(session_id);
        let checkpoint_id = format!("cp-{}-{}", now_ms(), sanitize_id(operation_id));
        let cp_dir = self.root_dir.join(&safe_session).join(&checkpoint_id);
        fs::create_dir_all(&cp_dir).map_err(|e| {
            HostError::permission_denied(format!("Cannot create checkpoint dir: {e}"))
        })?;

        let mut records = Vec::new();
        for (idx, rel) in rel_paths.iter().enumerate() {
            let resolved = resolve_workspace_path(workspace_root, rel, true, true, true)?;
            if resolved.absolute.is_file() {
                let bytes = fs::read(&resolved.absolute).map_err(|e| {
                    HostError::permission_denied(format!(
                        "Failed reading file for snapshot '{rel}': {e}"
                    ))
                })?;
                let backup_name = format!("f_{idx}.bak");
                fs::write(cp_dir.join(&backup_name), &bytes).map_err(|e| {
                    HostError::permission_denied(format!("Failed writing snapshot backup: {e}"))
                })?;
                records.push(SnapshotFileRecord {
                    rel_path: resolved.relative,
                    existed_before: true,
                    backup_filename: Some(backup_name),
                });
            } else {
                records.push(SnapshotFileRecord {
                    rel_path: resolved.relative,
                    existed_before: false,
                    backup_filename: None,
                });
            }
        }

        let record = CheckpointRecord {
            checkpoint_id: checkpoint_id.clone(),
            session_id: session_id.to_string(),
            workspace_id: workspace_id.to_string(),
            operation_id: operation_id.to_string(),
            created_at_ms: now_ms(),
            files: records,
        };

        let meta_json = serde_json::to_string_pretty(&record)
            .map_err(|e| HostError::invalid_protocol(format!("Serialize checkpoint failed: {e}")))?;
        fs::write(cp_dir.join("manifest.json"), meta_json).map_err(|e| {
            HostError::permission_denied(format!("Failed writing checkpoint manifest: {e}"))
        })?;

        Ok(record)
    }

    pub fn list_session_checkpoints(&self, session_id: &str) -> HostResult<Vec<CheckpointRecord>> {
        let sess_dir = self.root_dir.join(sanitize_id(session_id));
        if !sess_dir.is_dir() {
            return Ok(Vec::new());
        }
        let mut items = Vec::new();
        let entries = fs::read_dir(&sess_dir).map_err(|e| {
            HostError::permission_denied(format!("Cannot read snapshots dir: {e}"))
        })?;
        for entry in entries.flatten() {
            let meta_path = entry.path().join("manifest.json");
            if let Ok(raw) = fs::read_to_string(&meta_path) {
                if let Ok(rec) = serde_json::from_str::<CheckpointRecord>(&raw) {
                    items.push(rec);
                }
            }
        }
        items.sort_by_key(|c| c.created_at_ms);
        Ok(items)
    }

    pub fn restore_checkpoint(
        &self,
        session_id: &str,
        checkpoint_id: &str,
        workspace_root: &Path,
    ) -> HostResult<Vec<String>> {
        let cp_dir = self
            .root_dir
            .join(sanitize_id(session_id))
            .join(sanitize_id(checkpoint_id));
        let meta_path = cp_dir.join("manifest.json");
        let raw = fs::read_to_string(&meta_path).map_err(|_| {
            HostError::invalid_args(format!("Checkpoint '{checkpoint_id}' not found"))
        })?;
        let record: CheckpointRecord = serde_json::from_str(&raw).map_err(|e| {
            HostError::invalid_protocol(format!("Corrupt checkpoint manifest: {e}"))
        })?;

        let mut restored_paths = Vec::new();
        for f in &record.files {
            let resolved = resolve_workspace_path(workspace_root, &f.rel_path, true, true, true)?;
            if f.existed_before {
                let bak = f.backup_filename.as_deref().ok_or_else(|| {
                    HostError::invalid_protocol("Checkpoint entry missing backup filename")
                })?;
                let bytes = fs::read(cp_dir.join(bak)).map_err(|e| {
                    HostError::invalid_args(format!("Snapshot backup missing for '{}': {e}", f.rel_path))
                })?;
                if let Some(parent) = resolved.absolute.parent() {
                    fs::create_dir_all(parent).map_err(|e| {
                        HostError::permission_denied(format!("Cannot recreate parent dir: {e}"))
                    })?;
                }
                fs::write(&resolved.absolute, bytes).map_err(|e| {
                    HostError::permission_denied(format!(
                        "Failed restoring '{}': {e}",
                        f.rel_path
                    ))
                })?;
            } else if resolved.absolute.is_file() {
                fs::remove_file(&resolved.absolute).map_err(|e| {
                    HostError::permission_denied(format!(
                        "Failed removing newly created file '{}': {e}",
                        f.rel_path
                    ))
                })?;
            }
            restored_paths.push(f.rel_path.clone());
        }

        Ok(restored_paths)
    }
}

fn sanitize_id(raw: &str) -> String {
    raw.chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '_' })
        .take(64)
        .collect()
}
