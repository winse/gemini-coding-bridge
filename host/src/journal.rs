use crate::error::{HostError, HostResult};
use crate::workspace::now_ms;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;
use std::fs::{self, OpenOptions};
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use tempfile::NamedTempFile;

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
    /// PID of the `gcb-host` process that last wrote this record, so a second concurrent browser
    /// process sharing the same data directory never misclassifies another live host's `STARTED`
    /// operation as crashed `UNKNOWN`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub host_pid: Option<u32>,
    #[serde(default,skip_serializing_if = "Option::is_none")]
    pub(crate) edit: Option<EditCheckpoint>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct EditCheckpoint {
    pub task: String,
    pub checkpoint_id: String,
    pub verify_requested: bool,
}

pub struct OperationJournal {
    journal_path: PathBuf,
    owner_pid: u32,
    records: HashMap<String, OperationRecord>,
}

fn read_journal_file(path: &Path) -> HostResult<HashMap<String, OperationRecord>> {
    let mut records: HashMap<String, OperationRecord> = HashMap::new();
    if path.exists() {
        let file = fs::File::open(path)
            .map_err(|e| HostError::invalid_protocol(format!("Open journal failed: {e}")))?;
        let reader = BufReader::new(file);
        for line in reader.lines().map_while(Result::ok) {
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            if let Ok(mut rec) = serde_json::from_str::<OperationRecord>(trimmed) {
                // Older hosts accepted a valid JSON-RPC envelope even when the tool failed.
                if rec.state == OperationState::Succeeded
                    && rec.tool_name.starts_with("local_mcp__")
                    && rec.cached_result.as_ref().is_some_and(|v| v["isError"] == true)
                {
                    let details = rec.cached_result.take().unwrap_or_default();
                    let summary = details["text"].as_str().unwrap_or("MCP tool reported an error");
                    rec.error = Some(HostError::new(crate::error::ErrorCode::McpToolError, summary, false)
                        .with_details(details));
                    rec.state = OperationState::Failed;
                }
                records.insert(rec.operation_id.clone(), rec);
            }
        }
    }
    Ok(records)
}

fn is_other_live_host(record_pid: Option<u32>, self_pid: u32) -> bool {
    match record_pid {
        Some(pid) if pid != 0 && pid != self_pid => is_process_alive(pid),
        _ => false,
    }
}

#[cfg(windows)]
fn is_process_alive(pid: u32) -> bool {
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::Threading::{
        GetExitCodeProcess, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
    };
    const STILL_ACTIVE_CODE: u32 = 259;
    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if handle.is_null() {
            return false;
        }
        let mut exit_code: u32 = 0;
        let ok = GetExitCodeProcess(handle, &mut exit_code);
        CloseHandle(handle);
        ok != 0 && exit_code == STILL_ACTIVE_CODE
    }
}

#[cfg(unix)]
fn is_process_alive(pid: u32) -> bool {
    unsafe {
        if libc::kill(pid as libc::pid_t, 0) == 0 {
            return true;
        }
        std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
    }
}

#[cfg(not(any(windows, unix)))]
fn is_process_alive(_pid: u32) -> bool {
    false
}

impl OperationJournal {
    pub fn load(data_dir: &Path) -> HostResult<Self> {
        Self::load_with_pid(data_dir, std::process::id())
    }

    pub fn load_with_pid(data_dir: &Path, owner_pid: u32) -> HostResult<Self> {
        fs::create_dir_all(data_dir)
            .map_err(|e| HostError::permission_denied(format!("Cannot create journal dir: {e}")))?;
        let journal_path = data_dir.join("journal.jsonl");
        let mut records = read_journal_file(&journal_path)?;

        let mut transitioned = Vec::new();
        for rec in records.values_mut() {
            if rec.state == OperationState::Started && !is_other_live_host(rec.host_pid, owner_pid)
            {
                rec.state = OperationState::Unknown;
                rec.updated_at_ms = now_ms();
                rec.host_pid = Some(owner_pid);
                rec.error = Some(HostError::unknown_outcome(
                    "Host disconnected while operation was STARTED; inspect workspace before continuing",
                ));
                transitioned.push(rec.clone());
            }
        }

        let journal = Self {
            journal_path,
            owner_pid,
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
        tool_name: &str,
        args_digest: &str,
    ) -> HostResult<Option<&OperationRecord>> {
        if let Some(existing) = self.records.get(operation_id) {
            if existing.session_id != session_id
                || existing.workspace_id != workspace_id
                || existing.tool_name != tool_name
                || existing.args_digest != args_digest
            {
                return Err(HostError::session_mismatch(format!(
                    "Operation '{operation_id}' already exists with different session, workspace, tool, or arguments"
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
        if self.records.contains_key(operation_id) {
            // Preview can race with execution. Never downgrade a terminal receipt to PREPARED.
            self.check_replay(operation_id, session_id, workspace_id, tool_name, args_digest)?;
            return Ok(());
        }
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
            host_pid: Some(self.owner_pid),
            edit: None,
        };
        self.append_disk(&rec)?;
        self.records.insert(rec.operation_id.clone(), rec);
        Ok(())
    }

    pub fn record_started(&mut self, operation_id: &str) -> HostResult<()> {
        let mut rec = self
            .records
            .get(operation_id).cloned()
            .ok_or_else(|| HostError::invalid_protocol("Missing PREPARED record"))?;
        if rec.state != OperationState::Prepared {
            return Err(HostError::unknown_outcome("Operation was already started; query its status"));
        }
        rec.state = OperationState::Started;
        rec.updated_at_ms = now_ms();
        rec.host_pid = Some(self.owner_pid);
        self.append_disk(&rec)?;
        self.records.insert(operation_id.into(), rec);
        Ok(())
    }

    pub(crate) fn link_edit(&mut self, operation: &str, task: &str, checkpoint: &str,
                            verify_requested: bool) -> HostResult<()> {
        let mut rec = self.records.get(operation).cloned()
            .filter(|r| r.state == OperationState::Started && r.edit.is_none())
            .ok_or_else(|| HostError::unknown_outcome("Missing unique edit intent"))?;
        rec.edit = Some(EditCheckpoint {
            task: task.into(), checkpoint_id: checkpoint.into(), verify_requested,
        });
        self.append_disk(&rec)?;
        self.records.insert(operation.to_owned(), rec);
        Ok(())
    }

    pub(crate) fn interrupted_edits(&self) -> Vec<OperationRecord> {
        self.records.values().filter(|r| r.state == OperationState::Unknown && r.edit.is_some())
            .cloned().collect()
    }

    pub fn record_succeeded(
        &mut self,
        operation_id: &str,
        after_hashes: HashMap<String, String>,
        result: Value,
    ) -> HostResult<()> {
        let mut rec = self
            .records
            .get(operation_id).cloned()
            .ok_or_else(|| HostError::invalid_protocol("Missing STARTED record"))?;
        rec.state = OperationState::Succeeded;
        rec.updated_at_ms = now_ms();
        rec.after_hashes = after_hashes;
        rec.cached_result = Some(result);
        rec.error = None;
        rec.host_pid = Some(self.owner_pid);
        self.append_disk(&rec).map_err(|e| HostError::unknown_outcome(
            format!("Operation {operation_id} finished but its receipt could not be persisted: {e}")
        ))?;
        self.records.insert(operation_id.into(), rec);
        Ok(())
    }

    pub fn record_failed(&mut self, operation_id: &str, error: HostError) -> HostResult<()> {
        self.record_error(operation_id, error, OperationState::Failed)
    }

    pub(crate) fn record_unknown(&mut self, operation_id: &str, error: HostError) -> HostResult<()> {
        self.record_error(operation_id, error, OperationState::Unknown)
    }

    fn record_error(&mut self, operation_id: &str, error: HostError, state: OperationState) -> HostResult<()> {
        let mut rec = self
            .records
            .get(operation_id).cloned()
            .ok_or_else(|| HostError::invalid_protocol("Missing STARTED record"))?;
        rec.state = state;
        rec.updated_at_ms = now_ms();
        rec.error = Some(error);
        rec.host_pid = Some(self.owner_pid);
        self.append_disk(&rec)?;
        self.records.insert(operation_id.into(), rec);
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
        if let Ok(disk_records) = read_journal_file(&self.journal_path) {
            for (op_id, disk_rec) in disk_records {
                if is_other_live_host(disk_rec.host_pid, self.owner_pid)
                    && !self.records.contains_key(&op_id)
                {
                    self.records.insert(op_id, disk_rec);
                }
            }
        }
        let before = self.records.len();
        let owner_pid = self.owner_pid;
        self.records.retain(|_, r| {
            active_sessions.contains(&r.session_id) || is_other_live_host(r.host_pid, owner_pid)
        });
        let removed = before.saturating_sub(self.records.len());

        let parent = self
            .journal_path
            .parent()
            .filter(|p| !p.as_os_str().is_empty())
            .unwrap_or_else(|| Path::new("."));
        let mut tmp = NamedTempFile::new_in(parent).map_err(|e| {
            HostError::permission_denied(format!("Create temp journal failed: {e}"))
        })?;
        for rec in self.records.values() {
            let line = serde_json::to_string(rec).unwrap_or_default();
            if !line.is_empty() {
                writeln!(tmp, "{line}").ok();
            }
        }
        let _ = tmp.as_file().sync_data();
        crate::filesystem::persist_temp_file_atomic(tmp, &self.journal_path).map_err(|e| {
            HostError::permission_denied(format!("Persist journal failed: {}", e.error))
        })?;
        Ok(removed)
    }
}
