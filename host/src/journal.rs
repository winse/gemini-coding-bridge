use crate::error::{HostError, HostResult};
use crate::workspace::now_ms;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;
use std::fs::{self, OpenOptions};
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum OperationState {
    Prepared,
    Started,
    Succeeded,
    Failed,
    Unknown,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OperationRecord {
    pub operation_id: String,
    pub session_id: String,
    pub workspace_id: String,
    pub tool_name: String,
    pub args_digest: String,
    pub state: OperationState,
    pub updated_at_ms: u64,
    #[serde(default)]
    pub before_hashes: HashMap<String, Option<String>>,
    #[serde(default)]
    pub after_hashes: HashMap<String, String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cached_result: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<HostError>,
}

pub struct OperationJournal {
    journal_path: PathBuf,
    records: HashMap<String, OperationRecord>,
}

impl OperationJournal {
    pub fn load(data_dir: &Path) -> HostResult<Self> {
        fs::create_dir_all(data_dir)
            .map_err(|e| HostError::permission_denied(format!("Cannot create journal dir: {e}")))?;
        let journal_path = data_dir.join("journal.jsonl");
        let mut records: HashMap<String, OperationRecord> = HashMap::new();

        if journal_path.exists() {
            let file = fs::File::open(&journal_path)
                .map_err(|e| HostError::invalid_protocol(format!("Open journal failed: {e}")))?;
            let reader = BufReader::new(file);
            for line in reader.lines().map_while(Result::ok) {
                let trimmed = line.trim();
                if trimmed.is_empty() {
                    continue;
                }
                if let Ok(rec) = serde_json::from_str::<OperationRecord>(trimmed) {
                    records.insert(rec.operation_id.clone(), rec);
                }
            }
        }

        let mut transitioned = Vec::new();
        for rec in records.values_mut() {
            if rec.state == OperationState::Started {
                rec.state = OperationState::Unknown;
                rec.updated_at_ms = now_ms();
                rec.error = Some(HostError::unknown_outcome(
                    "Host disconnected while operation was STARTED; inspect workspace before continuing",
                ));
                transitioned.push(rec.clone());
            }
        }

        let journal = Self {
            journal_path,
            records,
        };
        for rec in transitioned {
            let _ = journal.append_disk(&rec);
        }
        Ok(journal)
    }

    fn append_disk(&self, record: &OperationRecord) -> HostResult<()> {
        let mut file = OpenOptions::new()
            .create(true)
            .append(true)
            .open(&self.journal_path)
            .map_err(|e| HostError::permission_denied(format!("Append journal failed: {e}")))?;
        let line = serde_json::to_string(record)
            .map_err(|e| HostError::invalid_protocol(format!("Serialize journal failed: {e}")))?;
        writeln!(file, "{line}")
            .map_err(|e| HostError::permission_denied(format!("Write journal failed: {e}")))?;
        file.sync_data()
            .map_err(|e| HostError::permission_denied(format!("Sync journal failed: {e}")))?;
        Ok(())
    }

    pub fn check_replay(
        &self,
        operation_id: &str,
        session_id: &str,
        workspace_id: &str,
        args_digest: &str,
    ) -> HostResult<Option<&OperationRecord>> {
        if let Some(existing) = self.records.get(operation_id) {
            if existing.session_id != session_id
                || existing.workspace_id != workspace_id
                || existing.args_digest != args_digest
            {
                return Err(HostError::session_mismatch(format!(
                    "Operation '{operation_id}' already exists with different session, workspace, or arguments"
                )));
            }
            match existing.state {
                OperationState::Succeeded | OperationState::Failed => return Ok(Some(existing)),
                OperationState::Started | OperationState::Unknown => {
                    return Err(HostError::unknown_outcome(format!(
                        "Operation '{operation_id}' outcome is {:?}; refusing automatic replay",
                        existing.state
                    )));
                }
                OperationState::Prepared => return Ok(None),
            }
        }
        Ok(None)
    }

    pub fn record_prepared(
        &mut self,
        operation_id: &str,
        session_id: &str,
        workspace_id: &str,
        tool_name: &str,
        args_digest: &str,
        before_hashes: HashMap<String, Option<String>>,
    ) -> HostResult<()> {
        let rec = OperationRecord {
            operation_id: operation_id.to_string(),
            session_id: session_id.to_string(),
            workspace_id: workspace_id.to_string(),
            tool_name: tool_name.to_string(),
            args_digest: args_digest.to_string(),
            state: OperationState::Prepared,
            updated_at_ms: now_ms(),
            before_hashes,
            after_hashes: HashMap::new(),
            cached_result: None,
            error: None,
        };
        self.append_disk(&rec)?;
        self.records.insert(rec.operation_id.clone(), rec);
        Ok(())
    }

    pub fn record_started(&mut self, operation_id: &str) -> HostResult<()> {
        let rec = self
            .records
            .get_mut(operation_id)
            .ok_or_else(|| HostError::invalid_protocol("Missing PREPARED record"))?;
        rec.state = OperationState::Started;
        rec.updated_at_ms = now_ms();
        let snapshot = rec.clone();
        self.append_disk(&snapshot)?;
        Ok(())
    }

    pub fn record_succeeded(
        &mut self,
        operation_id: &str,
        after_hashes: HashMap<String, String>,
        result: Value,
    ) -> HostResult<()> {
        let rec = self
            .records
            .get_mut(operation_id)
            .ok_or_else(|| HostError::invalid_protocol("Missing STARTED record"))?;
        rec.state = OperationState::Succeeded;
        rec.updated_at_ms = now_ms();
        rec.after_hashes = after_hashes;
        rec.cached_result = Some(result);
        rec.error = None;
        let snapshot = rec.clone();
        self.append_disk(&snapshot)?;
        Ok(())
    }

    pub fn record_failed(&mut self, operation_id: &str, error: HostError) -> HostResult<()> {
        let rec = self
            .records
            .get_mut(operation_id)
            .ok_or_else(|| HostError::invalid_protocol("Missing STARTED record"))?;
        rec.state = OperationState::Failed;
        rec.updated_at_ms = now_ms();
        rec.error = Some(error);
        let snapshot = rec.clone();
        self.append_disk(&snapshot)?;
        Ok(())
    }

    pub fn get(&self, operation_id: &str) -> Option<&OperationRecord> {
        self.records.get(operation_id)
    }

    pub fn list_session_operations(&self, session_id: &str) -> Vec<&OperationRecord> {
        let mut ops: Vec<&OperationRecord> = self
            .records
            .values()
            .filter(|r| r.session_id == session_id)
            .collect();
        ops.sort_by_key(|r| r.updated_at_ms);
        ops
    }

    pub fn clear_completed(&mut self, active_sessions: &[String]) -> HostResult<usize> {
        let before = self.records.len();
        self.records
            .retain(|_, r| active_sessions.contains(&r.session_id));
        let removed = before.saturating_sub(self.records.len());

        let mut file = OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(true)
            .open(&self.journal_path)
            .map_err(|e| HostError::permission_denied(format!("Truncate journal failed: {e}")))?;
        for rec in self.records.values() {
            let line = serde_json::to_string(rec).unwrap_or_default();
            if !line.is_empty() {
                writeln!(file, "{line}").ok();
            }
        }
        file.sync_data().ok();
        Ok(removed)
    }
}
