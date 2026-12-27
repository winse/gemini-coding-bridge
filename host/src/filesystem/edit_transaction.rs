//! A rename is two independently reversible steps. Only compensate the steps
//! actually published, including writes whose read-back check failed.
use super::{compute_sha256_prefixed, resolve_workspace_path, PreparedFileEdit};
use crate::error::{HostError, HostResult};
use crate::filesystem::persist_temp_file_atomic;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::fs;
use std::io::{self, Seek, Write};
use std::path::{Path, PathBuf};
use tempfile::NamedTempFile;

fn destination(item: &PreparedFileEdit) -> &str {
    item.rename_to.as_deref().unwrap_or(&item.relative_path)
}

// The preparation pass has already coalesced sequential hunks on the same
// source. No two remaining file paths may coincide or be file/parent aliases.
pub(super) fn validate_layout(edits: &[PreparedFileEdit]) -> HostResult<()> {
    let mut reserved: Vec<(PathBuf, &str)> = Vec::new();
    for edit in edits {
        let src = edit.relative_path.as_str();
        let dst = destination(edit);
        if edit
            .before_bytes
            .as_deref()
            .map(compute_sha256_prefixed)
            .unwrap_or_default()
            != edit.expected_hash
        {
            return Err(HostError::file_changed(format!(
                "Prepared bytes for '{src}' do not match the expected file hash"
            )));
        }
        for rel in std::iter::once(src).chain((src != dst).then_some(dst)) {
            let key = rel.replace('\\', "/");
            #[cfg(windows)]
            let key = key
                .split('/')
                .map(|s| s.trim_end_matches([' ', '.']))
                .collect::<Vec<_>>()
                .join("/");
            #[cfg(any(windows, target_os = "macos"))]
            let key = key.to_lowercase();
            let path = PathBuf::from(key);
            if let Some((_, other)) = reserved
                .iter()
                .find(|(p, _)| p.starts_with(&path) || path.starts_with(p))
            {
                return Err(HostError::patch_conflict(format!(
                    "Batch paths '{other}' and '{rel}' overlap"
                )));
            }
            reserved.push((path, rel));
        }
    }
    Ok(())
}

#[derive(Clone, Copy)]
struct Step<'a> {
    index: usize,
    path: &'a str,
    before: Option<&'a [u8]>,
    after: Option<&'a [u8]>,
}

fn plan(edits: &[PreparedFileEdit]) -> Vec<Step<'_>> {
    let mut steps = Vec::with_capacity(edits.len());
    for (index, item) in edits.iter().enumerate() {
        let path = destination(item);
        let before = item.before_bytes.as_deref();
        let rename = path != item.relative_path;
        steps.push(Step {
            index,
            path,
            before: if rename { None } else { before },
            after: Some(&item.final_bytes),
        });
        if rename {
            steps.push(Step {
                index,
                path: &item.relative_path,
                before,
                after: None,
            });
        }
    }
    steps
}

impl Step<'_> {
    fn inverse(self) -> Self {
        Self {
            before: self.after,
            after: self.before,
            ..self
        }
    }

    fn check(&self, root: &Path, expected: Option<&[u8]>) -> HostResult<PathBuf> {
        let target = resolve_workspace_path(root, self.path, false, true, true)?.absolute;
        let matches = match (expected, fs::metadata(&target)) {
            (None, Err(err)) if err.kind() == io::ErrorKind::NotFound => true,
            (Some(bytes), Ok(meta)) if meta.is_file() && meta.len() == bytes.len() as u64 => {
                super::read_verified_bytes(root, &target, self.path)? == bytes
            }
            _ => false,
        };
        if !matches {
            return Err(HostError::file_changed(format!(
                "File '{}' does not match expected disk state",
                self.path
            )));
        }
        Ok(target)
    }

    fn stage(&self, root: &Path, new_dirs: &mut Vec<PathBuf>) -> HostResult<Option<fs::File>> {
        let target = self.check(root, self.before)?;
        let Some(bytes) = self.after else {
            return Ok(None);
        };
        let parent = target
            .parent()
            .ok_or_else(|| HostError::invalid_path("Invalid file parent"))?;
        let stage_error = |e: io::Error| {
            HostError::permission_denied(format!("Failed staging '{}': {e}", self.path))
        };
        let missing: Vec<_> = parent
            .ancestors()
            .take_while(|p| *p != root && !p.exists())
            .collect();
        for dir in missing.into_iter().rev() {
            match fs::create_dir(dir) {
                Ok(()) => new_dirs.push(dir.to_owned()),
                Err(e) if e.kind() == io::ErrorKind::AlreadyExists && dir.is_dir() => {}
                Err(e) => return Err(stage_error(e)),
            }
        }
        // Hold the entire batch as anonymous files. The OS reclaims unpublished
        // data on process death too. Never scan or unlink .tmp* paths at startup:
        // even a byte-identical file may belong to someone else.
        let mut temp = tempfile::tempfile_in(parent).map_err(stage_error)?;
        temp.write_all(bytes).map_err(stage_error)?;
        temp.sync_all().map_err(stage_error)?;
        temp.rewind().map_err(stage_error)?;
        Ok(Some(temp))
    }

    fn publish(&self, root: &Path, staged: Option<fs::File>) -> HostResult<()> {
        // Re-check after staging the entire batch, including before removing a
        // rename source. Creating a new file must never replace a late arrival.
        let target = self.check(root, self.before)?;
        if let Some(mut staged) = staged {
            // Only the active atomic replacement needs a name. Resolve the
            // destination again after copying, before replacing anything.
            let parent = target
                .parent()
                .ok_or_else(|| HostError::invalid_path("Invalid file parent"))?;
            let publish_error = |e: io::Error| {
                HostError::permission_denied(format!("Failed publishing '{}': {e}", self.path))
            };
            let mut temp = NamedTempFile::new_in(parent).map_err(publish_error)?;
            let copied = io::copy(&mut staged, temp.as_file_mut()).map_err(publish_error)?;
            if self.after.map(|b| b.len() as u64) != Some(copied) {
                return Err(HostError::file_changed("Staged file length changed"));
            }
            drop(staged);
            if let Ok(meta) = fs::metadata(&target) {
                if !meta.permissions().readonly() {
                    temp.as_file()
                        .set_permissions(meta.permissions())
                        .map_err(publish_error)?;
                }
            }
            temp.as_file().sync_all().map_err(publish_error)?;
            if self.check(root, self.before)? != target {
                return Err(HostError::file_changed(
                    "Edit destination changed during publication",
                ));
            }
            super::verify_opened_regular_file(temp.as_file(), temp.path(), root)?;
            let result = if self.before.is_none() {
                temp.persist_noclobber(&target)
            } else {
                persist_temp_file_atomic(temp, &target)
            };
            result.map_err(|err| {
                if err.error.kind() == io::ErrorKind::AlreadyExists {
                    HostError::file_changed(format!(
                        "File '{}' was created concurrently",
                        self.path
                    ))
                } else {
                    HostError::permission_denied(format!(
                        "Failed writing '{}': {}",
                        self.path, err.error
                    ))
                }
            })?;
        } else {
            fs::remove_file(target).map_err(|e| {
                HostError::permission_denied(format!("Failed removing '{}': {e}", self.path))
            })?;
        }
        Ok(())
    }

    fn verify(&self, root: &Path) -> HostResult<()> {
        self.check(root, self.after).map(|_| ()).map_err(|e| {
            HostError::unknown_outcome(format!("Read-back verification failed: {}", e.message))
        })
    }
}

struct Failure {
    error: HostError,
    details: Value,
    completed: usize,
}

fn failure(root: &Path, applied: &[Step<'_>], completed: usize, mut err: HostError) -> Failure {
    let mut restored = Vec::new();
    let mut residual = Vec::new();
    let mut errors = Vec::new();
    let mut failed_index = None;
    for step in applied.iter().rev().copied().map(Step::inverse) {
        let result = if failed_index == Some(step.index) {
            // Never remove the destination if restoring the rename source failed.
            Err(HostError::unknown_outcome(
                "Kept the other side of an incomplete rename",
            ))
        } else {
            step.stage(root, &mut Vec::new())
                .and_then(|temp| step.publish(root, temp))
                .and_then(|_| step.verify(root))
        };
        match result {
            Ok(()) => restored.push(step.path),
            Err(e) => {
                failed_index = Some(step.index);
                residual.push(step.path);
                errors.push(json!({"path": step.path, "message": e.message}));
            }
        }
    }
    if !residual.is_empty() {
        err = HostError::unknown_outcome(format!(
            "Incomplete rollback, inspect {}: {}",
            residual.join(", "),
            err.message
        ));
    }
    let details = json!({
        "appliedPaths": applied.iter().map(|s| s.path).collect::<Vec<_>>(),
        "restoredPaths": restored,
        "residualPaths": residual,
        "rollbackErrors": errors,
        "rolledBack": !applied.is_empty() && residual.is_empty(),
    });
    Failure {
        error: err,
        details,
        completed,
    }
}

fn execute(
    root: &Path,
    steps: &[Step<'_>],
    record: impl FnMut(&str) -> HostResult<()>,
) -> Result<(), Failure> {
    let mut new_dirs = Vec::new();
    let result = stage_and_publish(root, steps, &mut new_dirs, record);
    if result.is_err() {
        // Staged files have been dropped. Only prune our own empty directories,
        // never directories that already existed or now contain other files.
        for dir in new_dirs.iter().rev() {
            let _ = fs::remove_dir(dir);
        }
    }
    result
}

fn stage_and_publish(
    root: &Path,
    steps: &[Step<'_>],
    new_dirs: &mut Vec<PathBuf>,
    mut record: impl FnMut(&str) -> HostResult<()>,
) -> Result<(), Failure> {
    // Check and sync every output before changing any of the original files.
    let staged = steps
        .iter()
        .map(|s| s.stage(root, new_dirs))
        .collect::<HostResult<Vec<_>>>()
        .map_err(|err| failure(root, &[], 0, err))?;
    for (n, (step, temp)) in steps.iter().zip(staged).enumerate() {
        step.publish(root, temp)
            .map_err(|err| failure(root, &steps[..n], step.index, err))?;
        step.verify(root)
            .and_then(|_| record(step.path))
            .map_err(|err| failure(root, &steps[..=n], step.index, err))?;
    }
    Ok(())
}

/// Inline verification uses the same checked transaction in reverse. If a
/// later edit changed a file, preflight rejects rollback without touching it.
pub fn rollback_prepared_edits(root: &Path, edits: &[PreparedFileEdit]) -> HostResult<Vec<Value>> {
    validate_layout(edits)?;
    let steps: Vec<_> = plan(edits).into_iter().rev().map(Step::inverse).collect();
    execute(root, &steps, |_| Ok(())).map_err(|failure| failure.error)?;
    Ok(edits.iter().rev().map(|item| match &item.before_bytes {
        Some(bytes) => json!({"path":item.relative_path, "restored":true, "currentHash":compute_sha256_prefixed(bytes)}),
        None => json!({"path":item.relative_path, "removed":true}),
    }).collect())
}

fn file_entry(item: &PreparedFileEdit, hash: &str) -> Value {
    let path = destination(item);
    let mut entry = json!({
        "path": path,
        "status": "applied",
        "newHash": hash,
        "appliedStrategy": item.applied_strategy,
        "addedLines": item.added_lines,
        "removedLines": item.removed_lines
    });
    if path != item.relative_path {
        entry["renamedFrom"] = json!(item.relative_path);
    }
    entry
}

pub fn commit_prepared_edits(
    root: &Path,
    edits: &[PreparedFileEdit],
) -> Result<(Value, HashMap<String, String>), (HostError, Value)> {
    commit_with_receipts(root, edits, |_| Ok(()))
}

pub(crate) fn commit_with_receipts(
    root: &Path,
    edits: &[PreparedFileEdit],
    record: impl FnMut(&str) -> HostResult<()>,
) -> Result<(Value, HashMap<String, String>), (HostError, Value)> {
    let steps = plan(edits);
    let result = validate_layout(edits)
        .map_err(|err| failure(root, &[], 0, err))
        .and_then(|_| execute(root, &steps, record));
    if let Err(Failure {
        error,
        details: mut partial,
        completed,
    }) = result
    {
        partial["completed"] = json!(edits[..completed]
            .iter()
            .map(|e| file_entry(e, &compute_sha256_prefixed(&e.final_bytes)))
            .collect::<Vec<_>>());
        partial["remaining"] = json!(edits[completed..]
            .iter()
            .map(|e| &e.relative_path)
            .collect::<Vec<_>>());
        return Err((error, partial));
    }
    let mut after_hashes = HashMap::new();
    let files: Vec<_> = edits
        .iter()
        .map(|item| {
            let hash = compute_sha256_prefixed(&item.final_bytes);
            let entry = file_entry(item, &hash);
            after_hashes.insert(destination(item).to_owned(), hash);
            entry
        })
        .collect();
    Ok((json!({"files":files}), after_hashes))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exiting_after_first_receipt_leaves_no_unpublished_files() {
        const DIR: &str = "GCB_TRANSACTION_CRASH_FIXTURE";
        const INTERRUPTED: i32 = 87;
        if let Some(dir) = std::env::var_os(DIR) {
            let root = PathBuf::from(dir);
            let steps = [
                Step {
                    index: 0,
                    path: "one",
                    before: Some(b"old"),
                    after: Some(b"new"),
                },
                Step {
                    index: 1,
                    path: "nested/two",
                    before: Some(b"old"),
                    after: Some(b"unpublished"),
                },
            ];
            let _ = execute(&root, &steps, |path| {
                assert_eq!(path, "one");
                // Simulate a killed host. No Rust destructors will be called.
                std::process::exit(INTERRUPTED)
            });
            panic!("fixture never reached the first receipt");
        }
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        let sub = root.join("nested");
        fs::create_dir(&sub).unwrap();
        fs::write(root.join("one"), "old").unwrap();
        fs::write(sub.join("two"), "old").unwrap();
        fs::write(sub.join(".tmpABCDEF"), "unpublished").unwrap();
        let status = std::process::Command::new(std::env::current_exe().unwrap())
            .arg("exiting_after_first_receipt_leaves_no_unpublished_files")
            .env(DIR, &root)
            .status()
            .unwrap();
        assert_eq!(status.code(), Some(INTERRUPTED));
        assert_eq!(fs::read(root.join("one")).unwrap(), b"new");
        assert_eq!(fs::read(sub.join("two")).unwrap(), b"old");
        assert_eq!(fs::read(sub.join(".tmpABCDEF")).unwrap(), b"unpublished");
        assert_eq!(fs::read_dir(&sub).unwrap().count(), 2);
        assert_eq!(fs::read_dir(root).unwrap().count(), 2);
    }

    #[test]
    fn compensation_keeps_a_rename_target_when_source_has_been_recreated() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        let applied = [
            Step {
                index: 0,
                path: "old",
                before: Some(b"old"),
                after: Some(b"new"),
            },
            Step {
                index: 1,
                path: "target",
                before: None,
                after: Some(b"file"),
            },
            Step {
                index: 1,
                path: "source",
                before: Some(b"file"),
                after: None,
            },
        ];
        fs::write(root.join("old"), "new").unwrap();
        fs::write(root.join("target"), "file").unwrap();
        // A third-party process recreated the source before the next write failed.
        fs::write(root.join("source"), "external").unwrap();
        let failure = failure(
            &root,
            &applied,
            2,
            HostError::file_changed("next file changed"),
        );
        assert_eq!(failure.error.code, crate::error::ErrorCode::UnknownOutcome);
        assert!(!failure.error.retryable);
        assert_eq!(failure.details["rolledBack"], false);
        assert_eq!(failure.details["restoredPaths"], json!(["old"]));
        assert_eq!(
            failure.details["residualPaths"],
            json!(["source", "target"])
        );
        assert_eq!(fs::read(root.join("source")).unwrap(), b"external");
        assert_eq!(fs::read(root.join("target")).unwrap(), b"file");
        assert_eq!(fs::read(root.join("old")).unwrap(), b"old");
    }
}
