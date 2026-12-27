//! Reconcile interrupted RPC writes using a durable per-path receipt.
//! A plausible file hash alone never authorizes an automatic overwrite.
use super::*;
use crate::journal::{OperationJournal, OperationRecord};

impl SnapshotStore {
    pub(crate) fn reconcile_edit(
        &self,
        op: &OperationRecord,
        authorized: &Path,
        journal: &mut OperationJournal,
    ) -> HostResult<()> {
        let Some(link) = &op.edit else { return Ok(()) };
        let _guard = match self.lock() {
            Ok(guard) => guard,
            Err(_) => return Ok(()), // A live writer owns the lock. Leave UNKNOWN untouched.
        };
        match self.check_interrupted(op, authorized) {
            Ok((hashes, result)) => journal.record_succeeded(&op.operation_id, hashes, result),
            Err(mut err) => {
                let mut details = err
                    .details
                    .take()
                    .or_else(|| op.error.as_ref().and_then(|e| e.details.clone()))
                    .unwrap_or_else(|| json!({}));
                details["checkpointId"] = json!(link.checkpoint_id);
                details["testStatus"] = json!("pending_retest");
                err.retryable = false;
                if details["finalizationPending"] == true
                    && err.code != crate::error::ErrorCode::UnknownOutcome
                {
                    return journal.record_unknown(&op.operation_id, err.with_details(details));
                }
                journal.record_failed(&op.operation_id, err.with_details(details))
            }
        }
    }

    fn check_interrupted(
        &self,
        op: &OperationRecord,
        authorized: &Path,
    ) -> HostResult<(HashMap<String, String>, Value)> {
        let link = op
            .edit
            .as_ref()
            .ok_or_else(|| HostError::invalid_args("No edit receipt"))?;
        let mut cp = self.lookup(&link.task, &link.checkpoint_id)?;
        let root = cp
            .effective_root
            .clone()
            .ok_or_else(|| HostError::invalid_args("Missing original root"))?;
        cp.check_root(&root)?;
        if cp.operation_id != op.operation_id
            || cp.execution_session_id.as_deref() != Some(op.session_id.as_str())
            || cp.workspace_id != op.workspace_id
            || !root.starts_with(canonical(authorized)?)
            || !matches!(cp.state, State::Prepared | State::Committed)
        {
            return Err(HostError::unknown_outcome(
                "Interrupted edit requires manual review",
            ));
        }

        let mut conflicts = Vec::new();
        let mut changed = Vec::new();
        let mut complete = !cp.files.is_empty();
        for file in &cp.files {
            let rel = &file.rel_path;
            let target = resolve_workspace_path(&root, rel, true, true, true)?;
            let hash = read_optional(&target.absolute)?
                .as_deref()
                .map(compute_sha256_prefixed);
            let ours = cp.after.get(rel) == Some(&hash) && cp.applied.contains(rel);
            complete &= ours;
            if hash != file.before_hash {
                if ours {
                    changed.push(rel.clone());
                } else {
                    conflicts.push(rel.clone());
                }
            }
        }
        if !conflicts.is_empty() || (!complete && cp.state == State::Committed) {
            return Err(
                HostError::unknown_outcome("Disk no longer matches the interrupted edit")
                    .with_details(json!({"residualPaths":changed, "unverifiedPaths":conflicts})),
            );
        }
        if !complete {
            // Only restore steps whose read-back was durably recorded. Check all backup
            // bytes before any write, including both sides of a completed rename.
            let restored = self.restore_locked(&mut cp, &root, true)?;
            return Err(
                HostError::file_changed("Interrupted edit was rolled back").with_details(
                    json!({"rolledBack":true, "restoredPaths":restored,"residualPaths":[]}),
                ),
            );
        }
        if cp.state == State::Prepared {
            self.finish(&mut cp).map_err(|e| {
                e.with_details(json!({
                    "finalizationPending":true, "residualPaths":changed
                }))
            })?;
        }
        if link.verify_requested {
            return Err(HostError::unknown_outcome(
                "Files committed but verification was interrupted",
            )
            .with_details(json!({"editedPaths":changed, "verificationUnknown":true})));
        }
        let hashes: HashMap<_, _> = cp
            .after
            .into_iter()
            .filter_map(|(rel, hash)| Some((rel, hash?)))
            .collect();
        let files: Vec<_> = cp
            .files
            .iter()
            .filter_map(|file| {
                let hash = hashes.get(&file.rel_path)?;
                Some(json!({"path":file.rel_path, "newHash":hash, "status":"applied"}))
            })
            .collect();
        Ok((
            hashes,
            json!({"checkpointId":cp.checkpoint_id, "files":files,
            "recovered":true, "testStatus":"pending_retest"}),
        ))
    }
}
