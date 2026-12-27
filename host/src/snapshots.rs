use crate::error::{HostError, HostResult};
use crate::filesystem::edit::{commit_with_receipts, PreparedFileEdit};
mod recovery;
use crate::filesystem::safe_path::resolve_workspace_path;
use crate::filesystem::{compute_sha256_prefixed, persist_temp_file_atomic, CrossProcessFileLock};
use crate::workspace::now_ms;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::Duration;
use tempfile::NamedTempFile;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotFileRecord {
    pub rel_path: String,
    pub existed_before: bool,
    pub backup_filename: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    before_hash: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
enum State {
    #[default]
    Legacy,
    Prepared,
    Committed,
    Restoring,
    Restored,
    Aborted,
    Uncertain,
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
    #[serde(default)]
    pub execution_session_id: Option<String>,
    #[serde(default)]
    pub effective_root: Option<PathBuf>,
    #[serde(default)]
    state: State,
    #[serde(default)]
    sequence: u64,
    #[serde(default)]
    after: HashMap<String, Option<String>>,
    #[serde(default)]
    applied: Vec<String>,
}

impl CheckpointRecord {
    pub fn needs_confirmation(&self) -> bool {
        self.state == State::Legacy
    }

    pub fn is_restored(&self) -> bool {
        self.state == State::Restored
    }

    fn check_root(&self, root: &Path) -> HostResult<()> {
        if let Some(expected) = &self.effective_root {
            if canonical(root)? != *expected {
                return Err(HostError::session_mismatch(
                    "Checkpoint workspace root has changed",
                ));
            }
        }
        Ok(())
    }
}

fn canonical(path: &Path) -> HostResult<PathBuf> {
    fs::canonicalize(path)
        .map_err(|e| HostError::invalid_path(format!("Cannot resolve snapshot workspace: {e}")))
}

fn read_optional(path: &Path) -> HostResult<Option<Vec<u8>>> {
    match fs::read(path) {
        Ok(bytes) => Ok(Some(bytes)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(HostError::permission_denied(format!(
            "Cannot inspect '{}': {e}",
            path.display()
        ))),
    }
}

fn write_atomic(path: &Path, contents: Option<&[u8]>) -> HostResult<()> {
    let failed = |e: std::io::Error| {
        HostError::permission_denied(format!("Cannot update '{}': {e}", path.display()))
    };
    if let Some(bytes) = contents {
        let parent = path
            .parent()
            .ok_or_else(|| HostError::invalid_path("Missing parent"))?;
        fs::create_dir_all(parent).map_err(failed)?;
        let mut tmp = NamedTempFile::new_in(parent).map_err(failed)?;
        tmp.write_all(bytes).map_err(failed)?;
        if let Ok(m) = fs::metadata(path) {
            tmp.as_file()
                .set_permissions(m.permissions())
                .map_err(failed)?;
        }
        tmp.as_file().sync_all().map_err(failed)?;
        persist_temp_file_atomic(tmp, path).map_err(|e| failed(e.error))?;
    } else {
        fs::remove_file(path).map_err(failed)?;
    }
    Ok(())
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

    fn lock(&self) -> HostResult<CrossProcessFileLock> {
        CrossProcessFileLock::acquire(&self.root_dir.join("commit.lock"), Duration::from_secs(8))
            .map_err(|e| HostError::file_changed(format!("Snapshot store busy: {e}")))
    }

    fn path(&self, session: &str, id: &str) -> HostResult<PathBuf> {
        // Old IDs were up to 81 characters. Validate the whole name, never truncate it.
        if !id.starts_with("cp-")
            || id.len() > 96
            || !id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
        {
            return Err(HostError::invalid_args("Invalid checkpoint ID"));
        }
        Ok(self.root_dir.join(sanitize_id(session)).join(id))
    }

    fn save(&self, rec: &CheckpointRecord) -> HostResult<()> {
        let dir = self.path(&rec.session_id, &rec.checkpoint_id)?;
        let data = serde_json::to_vec(rec).map_err(|e| {
            HostError::invalid_protocol(format!("Serialize checkpoint failed: {e}"))
        })?;
        write_atomic(&dir.join("manifest.json"), Some(&data))
    }

    pub fn lookup(&self, session: &str, id: &str) -> HostResult<CheckpointRecord> {
        let data = fs::read(self.path(session, id)?.join("manifest.json"))
            .map_err(|_| HostError::invalid_args(format!("Checkpoint '{id}' not found")))?;
        let record: CheckpointRecord = serde_json::from_slice(&data).map_err(|e| {
            HostError::invalid_protocol(format!("Corrupt checkpoint manifest: {e}"))
        })?;
        if record.checkpoint_id != id || record.session_id != session {
            return Err(HostError::session_mismatch(
                "Checkpoint identity does not match request",
            ));
        }
        Ok(record)
    }

    pub fn capture_before_edit(
        &self,
        session: &str,
        workspace: &str,
        operation: &str,
        root: &Path,
        paths: &[String],
    ) -> HostResult<CheckpointRecord> {
        let _guard = self.lock()?;
        self.capture(session, session, workspace, operation, root, paths, None)
    }

    fn capture(
        &self,
        task: &str,
        session: &str,
        workspace: &str,
        operation: &str,
        root: &Path,
        paths: &[String],
        after: Option<HashMap<String, Option<String>>>,
    ) -> HostResult<CheckpointRecord> {
        let id = format!("cp-{}", uuid::Uuid::new_v4().simple());
        let dir = self.path(task, &id)?;
        fs::create_dir_all(&dir).map_err(|e| {
            HostError::permission_denied(format!("Cannot create checkpoint dir: {e}"))
        })?;
        let mut files = Vec::new();
        for (idx, rel) in paths.iter().enumerate() {
            let path = resolve_workspace_path(root, rel, true, true, true)?;
            let bytes = read_optional(&path.absolute)?;
            let backup_filename = if let Some(data) = &bytes {
                let name = format!("f_{idx}.bak");
                write_atomic(&dir.join(&name), Some(data))?;
                Some(name)
            } else {
                None
            };
            files.push(SnapshotFileRecord {
                rel_path: path.relative,
                existed_before: bytes.is_some(),
                backup_filename,
                before_hash: bytes.as_deref().map(compute_sha256_prefixed),
            });
        }
        let rec = CheckpointRecord {
            checkpoint_id: id,
            session_id: task.to_owned(),
            workspace_id: workspace.to_owned(),
            operation_id: operation.to_owned(),
            created_at_ms: now_ms(),
            files,
            execution_session_id: Some(session.to_owned()),
            effective_root: Some(canonical(root)?),
            state: if after.is_some() {
                State::Prepared
            } else {
                State::Legacy
            },
            sequence: 0,
            after: after.unwrap_or_default(),
            applied: Vec::new(),
        };
        self.save(&rec)?;
        Ok(rec)
    }

    fn finish(&self, rec: &mut CheckpointRecord) -> HostResult<()> {
        // Serialized under commit.lock, including across independent Native Host processes.
        let counter = self.root_dir.join("sequence");
        let prev = read_optional(&counter)?
            .map(|v| {
                String::from_utf8_lossy(&v)
                    .parse::<u64>()
                    .map_err(|_| HostError::invalid_protocol("Invalid snapshot sequence"))
            })
            .transpose()?
            .unwrap_or(0);
        rec.sequence = prev
            .checked_add(1)
            .ok_or_else(|| HostError::invalid_protocol("Snapshot sequence exhausted"))?;
        write_atomic(&counter, Some(rec.sequence.to_string().as_bytes()))?;
        rec.state = State::Committed;
        self.save(rec)
    }

    pub fn commit_batch(
        &self,
        task: &str,
        session: &str,
        workspace: &str,
        operation: &str,
        root: &Path,
        edits: &[PreparedFileEdit],
    ) -> HostResult<(Value, HashMap<String, String>)> {
        self.commit_tracked(task, session, workspace, operation, root, edits, |_| Ok(()))
    }

    pub(crate) fn commit_tracked(
        &self,
        task: &str,
        session: &str,
        workspace: &str,
        operation: &str,
        root: &Path,
        edits: &[PreparedFileEdit],
        prepared: impl FnOnce(&str) -> HostResult<()>,
    ) -> HostResult<(Value, HashMap<String, String>)> {
        let _guard = self.lock()?;
        let mut after = HashMap::new();
        let mut paths = Vec::new();
        for edit in edits {
            let dest = edit.rename_to.as_ref().unwrap_or(&edit.relative_path);
            if dest != &edit.relative_path {
                paths.push(edit.relative_path.clone());
                after.insert(edit.relative_path.clone(), None);
            }
            paths.push(dest.clone());
            after.insert(
                dest.clone(),
                Some(compute_sha256_prefixed(&edit.final_bytes)),
            );
        }
        let mut rec = self.capture(
            task,
            session,
            workspace,
            operation,
            root,
            &paths,
            Some(after),
        )?;
        if let Err(err) = prepared(&rec.checkpoint_id) {
            rec.state = State::Aborted;
            self.save(&rec)?;
            return Err(err);
        }
        match commit_with_receipts(root, edits, |path| {
            rec.applied.push(path.to_owned());
            self.save(&rec)
        }) {
            Ok((mut result, hashes)) => {
                if let Err(err) = self.finish(&mut rec) {
                    return Err(HostError::unknown_outcome(format!(
                        "Changes written but checkpoint {} was not finalized: {err}",
                        rec.checkpoint_id
                    ))
                    .with_details(
                        json!({"checkpointId":rec.checkpoint_id,"residualPaths":paths}),
                    ));
                }
                result["checkpointId"] = json!(rec.checkpoint_id);
                Ok((result, hashes))
            }
            Err((err, mut partial)) => {
                rec.state = if err.code == crate::error::ErrorCode::UnknownOutcome {
                    State::Uncertain
                } else {
                    State::Aborted
                };
                let _ = self.save(&rec);
                partial["checkpointId"] = json!(rec.checkpoint_id);
                Err(err.with_details(partial))
            }
        }
    }

    pub fn list_session_checkpoints(&self, session: &str) -> HostResult<Vec<CheckpointRecord>> {
        let dir = self.root_dir.join(sanitize_id(session));
        if !dir.is_dir() {
            return Ok(vec![]);
        }
        let entries = fs::read_dir(&dir)
            .map_err(|e| HostError::permission_denied(format!("Cannot list snapshots: {e}")))?;
        let mut items = Vec::new();
        for entry in entries {
            let entry = entry
                .map_err(|e| HostError::permission_denied(format!("Cannot list snapshot: {e}")))?;
            if !entry.path().join("manifest.json").is_file() {
                continue;
            }
            let id = entry.file_name();
            let Some(id) = id.to_str() else {
                continue;
            };
            // Session directories historically used truncated names. Only accept exact identities.
            let rec = match self.lookup(session, id) {
                Err(e) if e.code == crate::error::ErrorCode::SessionMismatch => continue,
                other => other?,
            };
            if matches!(
                rec.state,
                State::Legacy
                    | State::Committed
                    | State::Uncertain
                    | State::Restoring
                    | State::Prepared
            ) {
                items.push(rec);
            }
        }
        items.sort_by(|a, b| {
            (a.created_at_ms, &a.checkpoint_id).cmp(&(b.created_at_ms, &b.checkpoint_id))
        });
        items.sort_by_key(|r| match r.state {
            State::Restoring | State::Uncertain | State::Prepared => u64::MAX,
            _ => r.sequence,
        });
        Ok(items)
    }

    pub fn restore_checkpoint(
        &self,
        session: &str,
        id: &str,
        root: &Path,
    ) -> HostResult<Vec<String>> {
        let _guard = self.lock()?;
        let mut record = self.lookup(session, id)?;
        record.check_root(root)?;
        self.restore_locked(&mut record, root, false)
    }

    fn restore_locked(
        &self,
        record: &mut CheckpointRecord,
        root: &Path,
        partial: bool,
    ) -> HostResult<Vec<String>> {
        let session = record.session_id.clone();
        let id = record.checkpoint_id.clone();
        if record.state == State::Restored {
            return Ok(record.files.iter().map(|f| f.rel_path.clone()).collect());
        }
        if !partial && !matches!(record.state, State::Legacy | State::Committed) {
            return Err(HostError::unknown_outcome(format!(
                "Checkpoint {id} not settled. Inspect the workspace before retrying."
            )));
        }
        let dir = self.path(&session, &id)?;
        let mut updates = Vec::new();
        for (idx, f) in record.files.iter().enumerate() {
            let path = resolve_workspace_path(root, &f.rel_path, true, true, true)?;
            let current = read_optional(&path.absolute)?;
            if partial && f.before_hash == current.as_deref().map(compute_sha256_prefixed) {
                continue;
            }
            if (record.state == State::Committed || partial)
                && record.after.get(&f.rel_path)
                    != Some(&current.as_deref().map(compute_sha256_prefixed))
            {
                return Err(HostError::file_changed(format!(
                    "File '{}' changed after this edit. Undo cancelled.",
                    f.rel_path
                )));
            }
            let target = if f.existed_before {
                let expected = format!("f_{idx}.bak");
                if f.backup_filename.as_deref() != Some(expected.as_str()) {
                    return Err(HostError::invalid_protocol("Invalid snapshot backup name"));
                }
                let backup = fs::read(dir.join(expected)).map_err(|e| {
                    HostError::invalid_args(format!(
                        "Snapshot backup missing for '{}': {e}",
                        f.rel_path
                    ))
                })?;
                if f.before_hash
                    .as_ref()
                    .is_some_and(|h| *h != compute_sha256_prefixed(&backup))
                {
                    return Err(HostError::invalid_args(format!(
                        "Snapshot backup damaged for '{}'",
                        f.rel_path
                    )));
                }
                Some(backup)
            } else {
                None
            };
            updates.push(Update {
                rel: f.rel_path.clone(),
                path: path.absolute,
                before: current,
                after: target,
            });
        }
        let previous = record.state;
        record.state = State::Restoring;
        self.save(&record)?;
        if let Err(err) = apply_updates(&updates, &id) {
            record.state = if err.code == crate::error::ErrorCode::UnknownOutcome {
                State::Uncertain
            } else {
                previous
            };
            self.save(&record)?;
            return Err(err);
        }
        record.state = State::Restored;
        self.save(&record).map_err(|e| {
            HostError::unknown_outcome(format!(
                "Checkpoint {id} restored but could not be marked complete: {e}"
            ))
        })?;
        Ok(updates.into_iter().map(|u| u.rel).collect())
    }

    pub(crate) fn apply_worktree(
        &self,
        session: &str,
        workspace: &str,
        operation: &str,
        root: &Path,
        changes: Vec<(String, Option<Vec<u8>>, Option<Vec<u8>>)>,
    ) -> HostResult<Vec<String>> {
        let _guard = self.lock()?;
        let mut updates = Vec::new();
        let mut after_hashes = HashMap::new();
        for (rel, expected, after) in changes {
            let path = resolve_workspace_path(root, &rel, true, true, true)?.absolute;
            let before = read_optional(&path)?;
            if before != expected {
                return Err(HostError::file_changed(format!(
                    "Parent changed while merging '{rel}'"
                )));
            }
            if before != after {
                after_hashes.insert(rel.clone(), after.as_deref().map(compute_sha256_prefixed));
                updates.push(Update {
                    rel,
                    path,
                    before,
                    after,
                });
            }
        }
        let paths: Vec<_> = updates.iter().map(|u| u.rel.clone()).collect();
        if paths.is_empty() {
            return Ok(paths);
        }
        let mut record = self.capture(
            session,
            session,
            workspace,
            operation,
            root,
            &paths,
            Some(after_hashes),
        )?;
        if let Err(e) = apply_updates(&updates, &record.checkpoint_id) {
            record.state = if e.code == crate::error::ErrorCode::UnknownOutcome {
                State::Uncertain
            } else {
                State::Aborted
            };
            let _ = self.save(&record);
            return Err(e);
        }
        self.finish(&mut record).map_err(|e| {
            HostError::unknown_outcome(format!(
                "Worktree applied but snapshot {} was not finalized: {e}",
                record.checkpoint_id
            ))
        })?;
        Ok(paths)
    }
}

struct Update {
    rel: String,
    path: PathBuf,
    before: Option<Vec<u8>>,
    after: Option<Vec<u8>>,
}

fn apply_updates(updates: &[Update], checkpoint: &str) -> HostResult<()> {
    let mut done: Vec<&Update> = Vec::new();
    for update in updates {
        let result = read_optional(&update.path).and_then(|contents| {
            if contents != update.before {
                return Err(HostError::file_changed(format!(
                    "File '{}' changed during restore",
                    update.rel
                )));
            }
            if update.before != update.after {
                write_atomic(&update.path, update.after.as_deref())?;
                done.push(update);
            }
            Ok(())
        });
        if let Err(err) = result {
            let mut residual = Vec::new();
            let mut restored = Vec::new();
            for step in done.iter().rev() {
                if read_optional(&step.path).is_ok_and(|v| v == step.after)
                    && write_atomic(&step.path, step.before.as_deref()).is_ok()
                {
                    restored.push(&step.rel);
                } else {
                    residual.push(&step.rel);
                }
            }
            let err = if residual.is_empty() {
                err
            } else {
                HostError::unknown_outcome(format!(
                    "Incomplete recovery for {checkpoint}: {}",
                    err.message
                ))
            };
            return Err(err.with_details(json!({"checkpointId":checkpoint,"restoredPaths":restored,"residualPaths":residual})));
        }
    }
    Ok(())
}

fn sanitize_id(raw: &str) -> String {
    raw.chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '_'
            }
        })
        .take(64)
        .collect()
}
