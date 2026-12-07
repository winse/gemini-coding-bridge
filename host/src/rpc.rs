use crate::error::{HostError, HostResult};
use crate::filesystem::compute_sha256_prefixed;
use crate::filesystem::edit::{commit_prepared_edits, prepare_edit_files, prepare_write_file};
use crate::filesystem::read::{
    execute_list_files, execute_project_info, execute_read_files, execute_search,
};
use crate::filesystem::safe_path::resolve_workspace_path;
use crate::jobs::{
    parse_and_validate_command, JobManager, DEFAULT_UI_WAIT_THRESHOLD_MS, SHELL_RETURN_BUDGET_BYTES,
};
use crate::journal::{OperationJournal, OperationState};
use crate::snapshots::SnapshotStore;
use crate::policy::{
    assess_command_risks, classify_tool, compute_json_digest, PermissionMode, PolicyEngine,
    ToolCategory,
};
use crate::transport::{RpcRequest, RpcResponse, MAX_FRAME_BYTES, PROTOCOL_VERSION};
use crate::workspace::{now_ms, pick_native_folder, WorkspaceRegistry};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::fs;
use std::path::PathBuf;

pub const HOST_VERSION: &str = env!("CARGO_PKG_VERSION");

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BoundSession {
    pub session_id: String,
    pub workspace_id: String,
    pub mode: PermissionMode,
    pub bound_at_ms: u64,
    pub modified_files: Vec<String>,
    pub last_test_status: String,
}

pub struct HostServer {
    data_dir: PathBuf,
    workspaces: WorkspaceRegistry,
    policy: PolicyEngine,
    journal: OperationJournal,
    snapshots: SnapshotStore,
    jobs: JobManager,
    sessions: HashMap<String, BoundSession>,
    started_at_ms: u64,
}

impl HostServer {
    pub fn new(data_dir: PathBuf) -> HostResult<Self> {
        let workspaces = WorkspaceRegistry::load(&data_dir)?;
        let journal = OperationJournal::load(&data_dir)?;
        let snapshots = SnapshotStore::new(&data_dir)?;
        Ok(Self {
            data_dir,
            workspaces,
            policy: PolicyEngine::new(),
            journal,
            snapshots,
            jobs: JobManager::new(),
            sessions: HashMap::new(),
            started_at_ms: now_ms(),
        })
    }

    pub async fn shutdown(&self) {
        self.jobs.shutdown_all().await;
    }

    pub async fn handle_request(&mut self, req: RpcRequest) -> RpcResponse {
        let id = req.id.clone();
        match self.dispatch(&req.method, &req.params).await {
            Ok(val) => RpcResponse::success(id, val),
            Err(err) => RpcResponse::failure(id, err),
        }
    }

    async fn dispatch(&mut self, method: &str, params: &Value) -> HostResult<Value> {
        match method {
            "hello" => self.handle_hello(params),
            "health" => self.handle_health(),
            "workspace.pick" => self.handle_workspace_pick(params).await,
            "workspace.list" => Ok(json!({ "workspaces": self.workspaces.list_active() })),
            "workspace.revoke" => self.handle_workspace_revoke(params).await,
            "workspace.list_checkpoints" => self.handle_list_checkpoints(params),
            "workspace.restore_checkpoint" => self.handle_restore_checkpoint(params),
            "session.bind" => self.handle_session_bind(params),
            "session.close" => self.handle_session_close(params).await,
            "tool.describe" => Ok(Self::describe_tools()),
            "tool.preview" => self.handle_tool_preview(params),
            "tool.approve" => self.handle_tool_approve(params),
            "tool.call" => self.handle_tool_call(params).await,
            "job.poll" => self.handle_job_poll(params).await,
            "job.stop" => self.handle_job_stop(params).await,
            "operation.status" => self.handle_operation_status(params),
            "logs.export" => self.handle_logs_export(params),
            "logs.clear" => self.handle_logs_clear(),
            other => Err(HostError::invalid_protocol(format!(
                "Unknown RPC method '{other}'"
            ))),
        }
    }

    fn handle_hello(&self, params: &Value) -> HostResult<Value> {
        if let Some(client_protocol) = params.get("protocolVersion").and_then(|v| v.as_u64()) {
            if client_protocol != PROTOCOL_VERSION as u64 {
                return Err(HostError::version_mismatch(format!(
                    "Extension protocolVersion {client_protocol} != Host {PROTOCOL_VERSION}"
                )));
            }
        }
        Ok(json!({
            "hostName": "com.geminicoding.bridge",
            "hostVersion": HOST_VERSION,
            "protocolVersion": PROTOCOL_VERSION,
            "os": std::env::consts::OS,
            "arch": std::env::consts::ARCH,
            "maxFrameBytes": MAX_FRAME_BYTES,
            "privilegeNotice": "以当前用户权限运行（无系统级容器隔离）",
            "capabilities": [
                "workspace.nativePicker",
                "filesystem.safeRead",
                "filesystem.atomicEdit",
                "jobs.boundedProcessTree",
                "journal.durableReplayGuard",
                "policy.threeTier"
            ]
        }))
    }

    fn handle_health(&self) -> HostResult<Value> {
        Ok(json!({
            "status": "ok",
            "uptimeMs": now_ms().saturating_sub(self.started_at_ms),
            "activeSessions": self.sessions.len(),
            "authorizedWorkspaces": self.workspaces.list_active().len()
        }))
    }

    async fn handle_workspace_pick(&mut self, params: &Value) -> HostResult<Value> {
        let allow_send = params
            .get("allowSendToGemini")
            .and_then(|v| v.as_bool())
            .unwrap_or(true);
        if !allow_send {
            return Err(HostError::user_rejected(
                "Workspace cannot be bound without consenting to send selected code/output to Gemini Web",
            ));
        }

        let prompt_title = params.get("title").and_then(|v| v.as_str());
        let chosen_path = if let Some(explicit_test_path) = params
            .get("testDirectoryPath")
            .and_then(|v| v.as_str())
            .filter(|_| std::env::var("GCB_ALLOW_EXPLICIT_WORKSPACE_PATH").as_deref() == Ok("1"))
        {
            PathBuf::from(explicit_test_path)
        } else {
            pick_native_folder(prompt_title).await?
        };

        let summary = self.workspaces.register_directory(&chosen_path, allow_send)?;
        Ok(json!({ "workspace": summary }))
    }

    async fn handle_workspace_revoke(&mut self, params: &Value) -> HostResult<Value> {
        let workspace_id = required_str(params, "workspaceId")?;
        let affected_sessions: Vec<String> = self
            .sessions
            .values()
            .filter(|s| s.workspace_id == workspace_id)
            .map(|s| s.session_id.clone())
            .collect();
        for sid in affected_sessions {
            self.jobs.stop_all_for_session(&sid).await;
            self.policy.revoke_session(&sid);
            self.sessions.remove(&sid);
        }
        self.workspaces.revoke(workspace_id)?;
        Ok(json!({ "revoked": true, "workspaceId": workspace_id }))
    }

    fn handle_session_bind(&mut self, params: &Value) -> HostResult<Value> {
        let session_id = required_str(params, "sessionId")?;
        let workspace_id = required_str(params, "workspaceId")?;
        let ws = self.workspaces.get_authorized(workspace_id)?;
        let mode: PermissionMode = params
            .get("mode")
            .cloned()
            .and_then(|v| serde_json::from_value(v).ok())
            .unwrap_or(PermissionMode::Edit);

        if let Some(allowed_cmds) = params
            .get("agentAllowedCommands")
            .and_then(|v| v.as_array())
        {
            let sigs: Vec<String> = allowed_cmds
                .iter()
                .filter_map(|x| x.as_str().map(str::to_string))
                .collect();
            self.policy
                .register_agent_command_signatures(session_id, sigs);
        }

        let session = BoundSession {
            session_id: session_id.to_string(),
            workspace_id: workspace_id.to_string(),
            mode,
            bound_at_ms: now_ms(),
            modified_files: Vec::new(),
            last_test_status: "not_run".to_string(),
        };
        self.sessions.insert(session_id.to_string(), session.clone());
        Ok(json!({
            "session": session,
            "projectName": ws.name
        }))
    }

    async fn handle_session_close(&mut self, params: &Value) -> HostResult<Value> {
        let session_id = required_str(params, "sessionId")?;
        self.jobs.stop_all_for_session(session_id).await;
        self.policy.revoke_session(session_id);
        let removed = self.sessions.remove(session_id);
        Ok(json!({
            "closed": removed.is_some(),
            "sessionId": session_id
        }))
    }

    fn describe_tools() -> Value {
        json!({
            "protocol": "GCB/1",
            "maxCallsPerRound": 4,
            "tools": [
                { "name": "project_info", "mutating": false, "signature": "project_info()" },
                { "name": "list_files", "mutating": false, "signature": "list_files(path='.', depth=2, limit=200, cursor?)" },
                { "name": "search", "mutating": false, "signature": "search(query, mode='literal'|'regex'|'name', glob?, limit=50, cursor?)" },
                { "name": "read_files", "mutating": false, "signature": "read_files(files:[{path, startLine?, endLine?}])" },
                { "name": "edit_files", "mutating": true, "signature": "edit_files(edits:[{path, oldText, newText, expectedHash}])" },
                { "name": "write_file", "mutating": true, "signature": "write_file(path, content, expectedHash?)" },
                { "name": "run_command", "mutating": true, "signature": "run_command(program, args?, cwd='.', timeoutMs=120000) | (shell, script)" },
                { "name": "start_job", "mutating": true, "signature": "start_job(program, args?, cwd='.', timeoutMs=600000)" },
                { "name": "poll_job", "mutating": false, "signature": "poll_job(jobId, stdoutCursor=0, stderrCursor=0, waitMs?)" },
                { "name": "stop_job", "mutating": false, "signature": "stop_job(jobId)" }
            ]
        })
    }

    fn verify_bound_session(&self, session_id: &str, workspace_id: &str) -> HostResult<(&BoundSession, PathBuf, String)> {
        let sess = self.sessions.get(session_id).ok_or_else(|| {
            HostError::session_mismatch(format!("Session '{session_id}' is not bound"))
        })?;
        if sess.workspace_id != workspace_id {
            return Err(HostError::session_mismatch(
                "Session workspaceId does not match request workspaceId",
            ));
        }
        let ws = self.workspaces.get_authorized(workspace_id)?;
        Ok((sess, ws.root_path.clone(), ws.name.clone()))
    }

    fn handle_tool_preview(&mut self, params: &Value) -> HostResult<Value> {
        let session_id = required_str(params, "sessionId")?;
        let workspace_id = required_str(params, "workspaceId")?;
        let operation_id = required_str(params, "operationId")?;
        let tool_name = required_str(params, "name")?;
        let args = params.get("args").cloned().unwrap_or_else(|| json!({}));

        let (sess, root, _) = self.verify_bound_session(session_id, workspace_id)?;
        let mode = sess.mode;
        let args_digest = compute_json_digest(&args);
        let _ = self
            .journal
            .check_replay(operation_id, session_id, workspace_id, &args_digest)?;

        let category = classify_tool(tool_name)?;
        if mode == PermissionMode::Ask
            && matches!(category, ToolCategory::FileMutate | ToolCategory::ShellCommand)
        {
            return Err(HostError::permission_denied(format!(
                "Tool '{tool_name}' is not allowed in 'Ask' mode"
            )));
        }

        match tool_name {
            "edit_files" => {
                let (_, preview) = prepare_edit_files(&root, &args)?;
                self.journal.record_prepared(
                    operation_id,
                    session_id,
                    workspace_id,
                    tool_name,
                    &args_digest,
                    preview.before_hashes.clone(),
                )?;
                let requires_approval = mode != PermissionMode::Agent;
                Ok(json!({
                    "operationId": operation_id,
                    "tool": tool_name,
                    "requiresApproval": requires_approval,
                    "summary": preview.summary,
                    "diff": preview.diff,
                    "files": preview.files,
                    "expectedHashes": preview.expected_hashes,
                    "risks": []
                }))
            }
            "write_file" => {
                let (_, preview) = prepare_write_file(&root, &args)?;
                self.journal.record_prepared(
                    operation_id,
                    session_id,
                    workspace_id,
                    tool_name,
                    &args_digest,
                    preview.before_hashes.clone(),
                )?;
                let requires_approval = mode != PermissionMode::Agent;
                Ok(json!({
                    "operationId": operation_id,
                    "tool": tool_name,
                    "requiresApproval": requires_approval,
                    "summary": preview.summary,
                    "diff": preview.diff,
                    "files": preview.files,
                    "expectedHashes": preview.expected_hashes,
                    "risks": []
                }))
            }
            "run_command" | "start_job" => {
                let spec =
                    parse_and_validate_command(&root, &args, DEFAULT_UI_WAIT_THRESHOLD_MS)?;
                let risks = assess_command_risks(&args);
                self.journal.record_prepared(
                    operation_id,
                    session_id,
                    workspace_id,
                    tool_name,
                    &args_digest,
                    HashMap::new(),
                )?;
                let requires_approval = self
                    .policy
                    .authorize_tool_call(
                        mode,
                        workspace_id,
                        session_id,
                        operation_id,
                        tool_name,
                        &args,
                        &[],
                        None,
                    )
                    .is_err();

                Ok(json!({
                    "operationId": operation_id,
                    "tool": tool_name,
                    "requiresApproval": requires_approval,
                    "summary": format!("执行 {}", spec.label),
                    "command": spec.label,
                    "cwd": spec.cwd_rel,
                    "timeoutMs": spec.timeout_ms,
                    "expectedHashes": [],
                    "risks": risks,
                    "privilegeNotice": "以当前用户权限运行（无系统级容器隔离）"
                }))
            }
            _ => Ok(json!({
                "operationId": operation_id,
                "tool": tool_name,
                "requiresApproval": false,
                "summary": format!("只读调用 {tool_name}"),
                "expectedHashes": [],
                "risks": []
            })),
        }
    }

    fn handle_tool_approve(&mut self, params: &Value) -> HostResult<Value> {
        let session_id = required_str(params, "sessionId")?;
        let workspace_id = required_str(params, "workspaceId")?;
        let operation_id = required_str(params, "operationId")?;
        let tool_name = required_str(params, "name")?;
        let decision = params
            .get("decision")
            .and_then(|v| v.as_str())
            .unwrap_or("allow_once");

        let (_, root, _) = self.verify_bound_session(session_id, workspace_id)?;
        if decision == "reject" {
            return Err(HostError::user_rejected("User rejected tool execution"));
        }

        let args = params.get("args").cloned().unwrap_or_else(|| json!({}));
        let expected_hashes = match tool_name {
            "edit_files" => prepare_edit_files(&root, &args)?.1.expected_hashes,
            "write_file" => prepare_write_file(&root, &args)?.1.expected_hashes,
            "run_command" | "start_job" => {
                let _ = parse_and_validate_command(&root, &args, DEFAULT_UI_WAIT_THRESHOLD_MS)?;
                Vec::new()
            }
            _ => Vec::new(),
        };

        let ttl_ms = params.get("ttlMs").and_then(|v| v.as_u64());
        let grant = self.policy.issue_approval(
            workspace_id,
            session_id,
            operation_id,
            tool_name,
            &args,
            expected_hashes,
            ttl_ms,
        );
        Ok(json!({
            "approvalId": grant.approval_id,
            "expiresAtMs": grant.expires_at_ms
        }))
    }

    async fn handle_tool_call(&mut self, params: &Value) -> HostResult<Value> {
        let session_id = required_str(params, "sessionId")?;
        let workspace_id = required_str(params, "workspaceId")?;
        let operation_id = required_str(params, "operationId")?;
        let tool_name = required_str(params, "name")?;
        let args = params.get("args").cloned().unwrap_or_else(|| json!({}));
        let approval_id = params.get("approvalId").and_then(|v| v.as_str());

        let (sess, root, project_name) = self.verify_bound_session(session_id, workspace_id)?;
        let mode = sess.mode;
        let args_digest = compute_json_digest(&args);

        if let Some(cached) =
            self.journal
                .check_replay(operation_id, session_id, workspace_id, &args_digest)?
        {
            return match cached.state {
                OperationState::Succeeded => Ok(cached.cached_result.clone().unwrap_or_else(|| json!({}))),
                OperationState::Failed => Err(cached
                    .error
                    .clone()
                    .unwrap_or_else(|| HostError::invalid_protocol("Cached operation failed"))),
                _ => Err(HostError::unknown_outcome(
                    "Operation state is indeterminate; manual inspection required",
                )),
            };
        }

        let category = classify_tool(tool_name)?;
        match category {
            ToolCategory::ReadSearch => match tool_name {
                "project_info" => execute_project_info(&root, &project_name),
                "list_files" => execute_list_files(&root, &args),
                "search" => execute_search(&root, &args),
                "read_files" => execute_read_files(&root, &args),
                _ => Err(HostError::tool_not_found(format!("Unknown tool '{tool_name}'"))),
            },
            ToolCategory::JobControl => match tool_name {
                "poll_job" => {
                    let job_id = required_str(&args, "jobId")?;
                    let stdout_cursor = args
                        .get("stdoutCursor")
                        .or_else(|| args.get("cursor"))
                        .and_then(|v| v.as_u64())
                        .unwrap_or(0) as usize;
                    let stderr_cursor = args
                        .get("stderrCursor")
                        .and_then(|v| v.as_u64())
                        .unwrap_or(0) as usize;
                    let limit_bytes = args
                        .get("limitBytes")
                        .and_then(|v| v.as_u64())
                        .unwrap_or(SHELL_RETURN_BUDGET_BYTES as u64)
                        as usize;
                    let wait_ms = args.get("waitMs").and_then(|v| v.as_u64()).unwrap_or(1_500);
                    self.jobs
                        .poll_job(
                            session_id,
                            workspace_id,
                            job_id,
                            stdout_cursor,
                            stderr_cursor,
                            limit_bytes,
                            wait_ms,
                        )
                        .await
                }
                "stop_job" => {
                    let job_id = required_str(&args, "jobId")?;
                    self.jobs.stop_job(session_id, workspace_id, job_id).await
                }
                _ => Err(HostError::tool_not_found(format!("Unknown tool '{tool_name}'"))),
            },
            ToolCategory::FileMutate => {
                let (prepared_edits, preview) = if tool_name == "edit_files" {
                    prepare_edit_files(&root, &args)?
                } else {
                    let (single, prev) = prepare_write_file(&root, &args)?;
                    (vec![single], prev)
                };

                self.policy.authorize_tool_call(
                    mode,
                    workspace_id,
                    session_id,
                    operation_id,
                    tool_name,
                    &args,
                    &preview.expected_hashes,
                    approval_id,
                )?;

                if self.journal.get(operation_id).is_none() {
                    self.journal.record_prepared(
                        operation_id,
                        session_id,
                        workspace_id,
                        tool_name,
                        &args_digest,
                        preview.before_hashes,
                    )?;
                }
                self.journal.record_started(operation_id)?;

                let rel_paths: Vec<String> = prepared_edits
                    .iter()
                    .map(|e| e.relative_path.clone())
                    .collect();
                let _ = self.snapshots.capture_before_edit(
                    session_id,
                    workspace_id,
                    operation_id,
                    &root,
                    &rel_paths,
                );

                match commit_prepared_edits(&root, &prepared_edits) {
                    Ok((res_val, after_hashes)) => {
                        if let Some(sess_mut) = self.sessions.get_mut(session_id) {
                            for path in after_hashes.keys() {
                                if !sess_mut.modified_files.contains(path) {
                                    sess_mut.modified_files.push(path.clone());
                                }
                            }
                            sess_mut.last_test_status = "pending_retest".to_string();
                        }
                        self.journal
                            .record_succeeded(operation_id, after_hashes, res_val.clone())?;
                        Ok(res_val)
                    }
                    Err((err, _partial)) => {
                        let _ = self.journal.record_failed(operation_id, err.clone());
                        Err(err)
                    }
                }
            }
            ToolCategory::ShellCommand => {
                let spec =
                    parse_and_validate_command(&root, &args, DEFAULT_UI_WAIT_THRESHOLD_MS)?;
                self.policy.authorize_tool_call(
                    mode,
                    workspace_id,
                    session_id,
                    operation_id,
                    tool_name,
                    &args,
                    &[],
                    approval_id,
                )?;

                if self.journal.get(operation_id).is_none() {
                    self.journal.record_prepared(
                        operation_id,
                        session_id,
                        workspace_id,
                        tool_name,
                        &args_digest,
                        HashMap::new(),
                    )?;
                }
                self.journal.record_started(operation_id)?;

                let wait_for_completion = tool_name == "run_command";
                match self
                    .jobs
                    .launch_job(session_id, workspace_id, &root, spec.clone(), wait_for_completion)
                    .await
                {
                    Ok(res_val) => {
                        if is_test_command_label(&spec.label) {
                            if let Some(sess_mut) = self.sessions.get_mut(session_id) {
                                let running = res_val
                                    .get("running")
                                    .and_then(|v| v.as_bool())
                                    .unwrap_or(false);
                                if !running {
                                    let code = res_val
                                        .get("exitCode")
                                        .and_then(|v| v.as_i64())
                                        .unwrap_or(-1);
                                    sess_mut.last_test_status = if code == 0 {
                                        "passed".to_string()
                                    } else {
                                        "failed".to_string()
                                    };
                                }
                            }
                        }
                        self.journal
                            .record_succeeded(operation_id, HashMap::new(), res_val.clone())?;
                        Ok(res_val)
                    }
                    Err(err) => {
                        let _ = self.journal.record_failed(operation_id, err.clone());
                        Err(err)
                    }
                }
            }
        }
    }

    async fn handle_job_poll(&mut self, params: &Value) -> HostResult<Value> {
        let session_id = required_str(params, "sessionId")?;
        let workspace_id = required_str(params, "workspaceId")?;
        let job_id = required_str(params, "jobId")?;
        let _ = self.verify_bound_session(session_id, workspace_id)?;

        let stdout_cursor = params
            .get("stdoutCursor")
            .or_else(|| params.get("cursor"))
            .and_then(|v| v.as_u64())
            .unwrap_or(0) as usize;
        let stderr_cursor = params
            .get("stderrCursor")
            .and_then(|v| v.as_u64())
            .unwrap_or(0) as usize;
        let limit_bytes = params
            .get("limitBytes")
            .and_then(|v| v.as_u64())
            .unwrap_or(SHELL_RETURN_BUDGET_BYTES as u64) as usize;
        let wait_ms = params.get("waitMs").and_then(|v| v.as_u64()).unwrap_or(1_500);

        let res = self
            .jobs
            .poll_job(
                session_id,
                workspace_id,
                job_id,
                stdout_cursor,
                stderr_cursor,
                limit_bytes,
                wait_ms,
            )
            .await?;

        let running = res.get("running").and_then(|v| v.as_bool()).unwrap_or(false);
        if !running {
            if let Some(code) = res.get("exitCode").and_then(|v| v.as_i64()) {
                if let Some(sess_mut) = self.sessions.get_mut(session_id) {
                    if sess_mut.last_test_status == "not_run"
                        || sess_mut.last_test_status == "pending_retest"
                    {
                        sess_mut.last_test_status = if code == 0 {
                            "passed".to_string()
                        } else {
                            "failed".to_string()
                        };
                    }
                }
            }
        }

        Ok(res)
    }

    async fn handle_job_stop(&self, params: &Value) -> HostResult<Value> {
        let session_id = required_str(params, "sessionId")?;
        let workspace_id = required_str(params, "workspaceId")?;
        let job_id = required_str(params, "jobId")?;
        let _ = self.verify_bound_session(session_id, workspace_id)?;
        self.jobs.stop_job(session_id, workspace_id, job_id).await
    }

    fn handle_operation_status(&self, params: &Value) -> HostResult<Value> {
        let operation_id = required_str(params, "operationId")?;
        let Some(rec) = self.journal.get(operation_id) else {
            return Ok(json!({
                "operationId": operation_id,
                "found": false,
                "state": "NOT_FOUND"
            }));
        };

        let mut current_hashes = HashMap::new();
        if let Ok(ws) = self.workspaces.get_authorized(&rec.workspace_id) {
            for rel in rec.before_hashes.keys() {
                if let Ok(resolved) =
                    resolve_workspace_path(&ws.root_path, rel, false, false, false)
                {
                    if let Ok(bytes) = fs::read(&resolved.absolute) {
                        current_hashes.insert(rel.clone(), Some(compute_sha256_prefixed(&bytes)));
                    } else {
                        current_hashes.insert(rel.clone(), None);
                    }
                }
            }
        }

        let session_summary = self.sessions.get(&rec.session_id).map(|s| {
            json!({
                "modifiedFiles": s.modified_files,
                "lastTestStatus": s.last_test_status
            })
        });

        Ok(json!({
            "operationId": rec.operation_id,
            "found": true,
            "toolName": rec.tool_name,
            "state": rec.state,
            "beforeHashes": rec.before_hashes,
            "afterHashes": rec.after_hashes,
            "currentHashes": current_hashes,
            "cachedResult": rec.cached_result,
            "error": rec.error,
            "sessionSummary": session_summary
        }))
    }

    fn handle_logs_export(&self, params: &Value) -> HostResult<Value> {
        let session_id = params.get("sessionId").and_then(|v| v.as_str());
        let ops = if let Some(sid) = session_id {
            self.journal
                .list_session_operations(sid)
                .into_iter()
                .cloned()
                .collect::<Vec<_>>()
        } else {
            Vec::new()
        };
        let sess_info = session_id.and_then(|sid| self.sessions.get(sid)).cloned();
        Ok(json!({
            "dataDirHint": self.data_dir.file_name().and_then(|s| s.to_str()).unwrap_or("GeminiCodingBridge"),
            "session": sess_info,
            "operations": ops
        }))
    }

    fn handle_list_checkpoints(&self, params: &Value) -> HostResult<Value> {
        let session_id = required_str(params, "sessionId")?;
        let checkpoints = self.snapshots.list_session_checkpoints(session_id)?;
        Ok(json!({ "checkpoints": checkpoints }))
    }

    fn handle_restore_checkpoint(&mut self, params: &Value) -> HostResult<Value> {
        let session_id = required_str(params, "sessionId")?;
        let workspace_id = required_str(params, "workspaceId")?;
        let checkpoint_id = required_str(params, "checkpointId")?;
        let root = PathBuf::from(&self.workspaces.get_authorized(workspace_id)?.root_path);
        let restored = self
            .snapshots
            .restore_checkpoint(session_id, checkpoint_id, &root)?;
        Ok(json!({ "ok": true, "restoredFiles": restored }))
    }

    fn handle_logs_clear(&mut self) -> HostResult<Value> {
        let active: Vec<String> = self.sessions.keys().cloned().collect();
        let removed = self.journal.clear_completed(&active)?;
        Ok(json!({
            "clearedOperations": removed,
            "preservedActiveSessions": active.len()
        }))
    }
}

fn required_str<'a>(obj: &'a Value, key: &str) -> HostResult<&'a str> {
    obj.get(key)
        .and_then(|v| v.as_str())
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| HostError::invalid_args(format!("Missing required string parameter '{key}'")))
}

fn is_test_command_label(label: &str) -> bool {
    let lower = label.to_ascii_lowercase();
    lower.contains("test")
        || lower.contains("pytest")
        || lower.contains("vitest")
        || lower.contains("jest")
        || lower.contains("cargo check")
}
