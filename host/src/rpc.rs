use crate::error::{HostError, HostResult};
use crate::filesystem::compute_sha256_prefixed;
use crate::filesystem::edit::{
    commit_prepared_edits, prepare_edit_files, prepare_write_file, rollback_prepared_edits,
};
use crate::filesystem::index::WorkspaceIndexManager;
use crate::filesystem::read::{
    collect_workspace_bootstrap, execute_list_files_with_index, execute_project_info,
    execute_read_files, execute_search_with_index,
};
use crate::filesystem::safe_path::resolve_workspace_path;
use crate::history::AccountHistoryStore;
use crate::jobs::{
    parse_and_validate_command_with_policy, CommandTimeoutPolicy, JobFilterOptions, JobManager,
    DEFAULT_COMMAND_TIMEOUT_MS, DEFAULT_UI_WAIT_THRESHOLD_MS, SHELL_RETURN_BUDGET_BYTES,
};
use crate::journal::{OperationJournal, OperationState};
use crate::leases::PathLeaseRegistry;
use crate::mcp::{McpHubManager, McpServerConfig, LOCAL_MCP_PREFIX};
use crate::dock::coordinator::DockCoordinator;
use crate::mcp_server::LoopbackMcpManager;
use crate::transport::OutboundNativeFrame;
use crate::output_filter::OutputFilterManager;
use crate::policy::{
    assess_command_risks, classify_tool, compute_json_digest, PermissionMode, PolicyEngine,
    ToolCategory,
};
use crate::snapshots::SnapshotStore;
use crate::transport::{RpcRequest, RpcResponse, MAX_FRAME_BYTES, PROTOCOL_VERSION};
use crate::workspace::{now_ms, pick_native_folder, WorkspaceRegistry};
use crate::worktree::{
    apply_worktree_changes, cleanup_git_worktree, create_git_worktree, inspect_worktree_diff,
    WorktreeRecord,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::fs;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, RwLock};

pub const HOST_VERSION: &str = env!("CARGO_PKG_VERSION");

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BoundSession {
    pub session_id: String,
    pub parent_session_id: Option<String>,
    pub workspace_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub effective_root: Option<PathBuf>,
    pub mode: PermissionMode,
    pub scope_paths: Option<Vec<String>>,
    pub bound_at_ms: u64,
    pub modified_files: Vec<String>,
    pub last_test_status: String,
}

struct HostInner {
    data_dir: PathBuf,
    workspaces: RwLock<WorkspaceRegistry>,
    policy: Mutex<PolicyEngine>,
    journal: Mutex<OperationJournal>,
    snapshots: SnapshotStore,
    history: AccountHistoryStore,
    leases: Mutex<PathLeaseRegistry>,
    worktrees: RwLock<HashMap<String, WorktreeRecord>>,
    jobs: JobManager,
    mcp: McpHubManager,
    loopback_mcp: LoopbackMcpManager,
    dock: DockCoordinator,
    output_filter: OutputFilterManager,
    search_index: WorkspaceIndexManager,
    sessions: RwLock<HashMap<String, BoundSession>>,
    started_at_ms: u64,
}

#[derive(Clone)]
pub struct HostServer {
    inner: Arc<HostInner>,
}

impl HostServer {
    pub fn new(data_dir: PathBuf) -> HostResult<Self> {
        let workspaces = WorkspaceRegistry::load(&data_dir)?;
        let journal = OperationJournal::load(&data_dir)?;
        let snapshots = SnapshotStore::new(&data_dir)?;
        let history = AccountHistoryStore::new(data_dir.join("accounts"));
        let mcp = McpHubManager::new(data_dir.clone())?;
        let output_filter = OutputFilterManager::new(data_dir.clone());
        Ok(Self {
            inner: Arc::new(HostInner {
                data_dir,
                workspaces: RwLock::new(workspaces),
                policy: Mutex::new(PolicyEngine::new()),
                journal: Mutex::new(journal),
                snapshots,
                history,
                leases: Mutex::new(PathLeaseRegistry::new()),
                worktrees: RwLock::new(HashMap::new()),
                jobs: JobManager::new(),
                mcp,
                loopback_mcp: LoopbackMcpManager::new(),
                dock: DockCoordinator::new(),
                output_filter,
                search_index: WorkspaceIndexManager::new(),
                sessions: RwLock::new(HashMap::new()),
                started_at_ms: now_ms(),
            }),
        })
    }

    pub fn attach_outbound_sender(
        &self,
        tx: tokio::sync::mpsc::UnboundedSender<OutboundNativeFrame>,
    ) {
        self.inner.dock.attach_outbound_sender(tx);
        self.inner.loopback_mcp.sync_daemon_extension_state(true);
    }

    pub fn detach_outbound_sender(&self) {
        self.inner.dock.detach_outbound_sender();
        self.inner.loopback_mcp.sync_daemon_extension_state(false);
    }

    pub fn is_extension_connected(&self) -> bool {
        self.inner.dock.is_extension_connected()
    }

    pub async fn ensure_loopback_mcp_started(&self) {
        let st = self.inner.loopback_mcp.status();
        if !st.enabled {
            let _ = self
                .inner
                .loopback_mcp
                .configure(self.clone(), true, None, false)
                .await;
        } else {
            self.inner
                .loopback_mcp
                .sync_daemon_extension_state(self.is_extension_connected());
        }
    }

    pub async fn shutdown(&self) {
        self.detach_outbound_sender();
        self.inner.jobs.shutdown_all().await;
        self.inner.mcp.shutdown_all().await;
        self.inner.loopback_mcp.shutdown();
        let active_wts: Vec<(PathBuf, PathBuf)> = {
            let wts = self.inner.worktrees.read().unwrap();
            let ws = self.inner.workspaces.read().unwrap();
            wts.values()
                .filter_map(|wt| {
                    ws.get_authorized(&wt.parent_workspace_id)
                        .ok()
                        .map(|p| (p.root_path.clone(), wt.root_path.clone()))
                })
                .collect()
        };
        for (parent_root, wt_root) in active_wts {
            let _ = cleanup_git_worktree(&parent_root, &wt_root).await;
        }
    }

    pub async fn handle_request(&self, req: RpcRequest) -> RpcResponse {
        let id = req.id.clone();
        match self.dispatch(&req.method, &req.params).await {
            Ok(val) => RpcResponse::success(id, val),
            Err(err) => RpcResponse::failure(id, err),
        }
    }

    fn sync_workspaces_from_disk(&self) {
        let needs = self.inner.workspaces.read().unwrap().needs_reload();
        if needs {
            let _ = self.inner.workspaces.write().unwrap().reload_from_disk();
        }
    }

    async fn dispatch(&self, method: &str, params: &Value) -> HostResult<Value> {
        match method {
            "hello" => self.handle_hello(params),
            "health" => self.handle_health(),
            "output.get_config" => Ok(serde_json::to_value(self.inner.output_filter.snapshot()).unwrap_or_else(|_| json!({}))),
            "output.set_config" => self.handle_output_set_config(params),
            "workspace.pick" => self.handle_workspace_pick(params).await,
            "workspace.list" => {
                self.sync_workspaces_from_disk();
                let list = self.inner.workspaces.read().unwrap().list_active();
                Ok(json!({ "workspaces": list }))
            }
            "workspace.revoke" => self.handle_workspace_revoke(params).await,
            "projects.get" => self.handle_projects_get(),
            "projects.set" => self.handle_projects_set(params),
            "history.put" => self.inner.history.put_chunk(params),
            "history.get" => self.inner.history.get_chunk(params),
            "history.list" => self.inner.history.list(params),
            "history.delete" => self.inner.history.delete(params),
            "history.accounts" => self.inner.history.list_accounts(),
            "workspace.list_checkpoints" => self.handle_list_checkpoints(params),
            "workspace.restore_checkpoint" => self.handle_restore_checkpoint(params),
            "worktree.create" => self.handle_worktree_create(params).await,
            "worktree.diff" => self.handle_worktree_diff(params).await,
            "worktree.apply" => self.handle_worktree_apply(params).await,
            "worktree.cleanup" => self.handle_worktree_cleanup(params).await,
            "mcp.list_servers" => self.handle_mcp_list_servers(params).await,
            "mcp.save_server" => self.handle_mcp_save_server(params).await,
            "mcp.import_json" => self.handle_mcp_import_json(params).await,
            "mcp.remove_server" => self.handle_mcp_remove_server(params).await,
            "mcp.toggle_server" => self.handle_mcp_toggle_server(params).await,
            "mcp.update_tool" => self.handle_mcp_update_tool(params).await,
            "mcp.refresh_tools" => self.handle_mcp_refresh_tools(params).await,
            "mcp.import_candidates" => self.handle_mcp_import_candidates(params),
            "mcp.set_project_trust" => self.handle_mcp_set_project_trust(params).await,
            "session.bind" => self.handle_session_bind(params),
            "session.close" => self.handle_session_close(params).await,
            "lease.list" => self.handle_lease_list(params),
            "lease.release" => self.handle_lease_release(params),
            "tool.describe" => Ok(Self::describe_tools()),
            "tool.preview" => self.handle_tool_preview(params).await,
            "tool.approve" => self.handle_tool_approve(params).await,
            "tool.call" => self.handle_tool_call(params).await,
            "job.poll" => self.handle_job_poll(params).await,
            "job.stop" => self.handle_job_stop(params).await,
            "operation.status" => self.handle_operation_status(params),
            "logs.export" => self.handle_logs_export(params),
            "logs.clear" => self.handle_logs_clear(),
            "mcp_server.status" => self.handle_mcp_server_status(),
            "mcp_server.configure" => self.handle_mcp_server_configure(params).await,
            "dock.task.ack" => self.inner.dock.handle_task_ack(params),
            "dock.task.progress" => self.inner.dock.handle_task_progress(params),
            "dock.task.finish" => self.inner.dock.handle_task_finish(params),
            "dock.status" => Ok(self.inner.dock.status_report(
                params.get("taskId").and_then(|v| v.as_str()),
                params.get("all").and_then(|v| v.as_bool()).unwrap_or(false),
            )),
            "dock.cancel" => {
                let target = params
                    .get("taskId")
                    .or_else(|| params.get("convId"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                self.cancel_dock_task_and_resources(target).await
            }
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
            "outputFilter": self.inner.output_filter.snapshot(),
            "capabilities": [
                "workspace.nativePicker",
                "filesystem.safeRead",
                "filesystem.atomicEdit",
                "filesystem.pathLeases",
                "filesystem.pathLeaseControl",
                "worktree.gitIsolation",
                "mcp.nativeClientHub",
                "mcp.loopbackServer",
                "dock.reverseControl",
                "output.dualLayerCompactor",
                "rpc.asyncMultiplexed",
                "jobs.boundedProcessTree",
                "journal.durableReplayGuard",
                "history.perAccountStore",
                "policy.threeTier"
            ]
        }))
    }

    fn handle_health(&self) -> HostResult<Value> {
        self.sync_workspaces_from_disk();
        self.inner.output_filter.refresh_probe();
        let active_sessions = self.inner.sessions.read().unwrap().len();
        let auth_ws = self.inner.workspaces.read().unwrap().list_active().len();
        Ok(json!({
            "status": "ok",
            "uptimeMs": now_ms().saturating_sub(self.inner.started_at_ms),
            "activeSessions": active_sessions,
            "authorizedWorkspaces": auth_ws,
            "outputFilter": self.inner.output_filter.snapshot()
        }))
    }

    fn handle_mcp_server_status(&self) -> HostResult<Value> {
        let st = self.inner.loopback_mcp.status();
        Ok(serde_json::to_value(st).unwrap_or_else(|_| json!({})))
    }

    async fn handle_mcp_server_configure(&self, params: &Value) -> HostResult<Value> {
        let enabled = params
            .get("enabled")
            .and_then(|v| v.as_bool())
            .ok_or_else(|| HostError::invalid_args("Missing boolean 'enabled'"))?;
        let port = params
            .get("port")
            .and_then(|v| v.as_u64())
            .and_then(|p| u16::try_from(p).ok());
        let rotate_token = params
            .get("rotateToken")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        let st = self
            .inner
            .loopback_mcp
            .configure(self.clone(), enabled, port, rotate_token)
            .await?;
        Ok(serde_json::to_value(st).unwrap_or_else(|_| json!({})))
    }


    fn handle_output_set_config(&self, params: &Value) -> HostResult<Value> {
        let enable_builtin = params.get("enableBuiltinCompactor").and_then(|v| v.as_bool());
        let enable_rtk = params.get("enableRtk").and_then(|v| v.as_bool());
        let snap = self
            .inner
            .output_filter
            .update_settings(enable_builtin, enable_rtk)?;
        Ok(serde_json::to_value(snap).unwrap_or_else(|_| json!({})))
    }

    fn resolve_optional_workspace(&self, params: &Value) -> (Option<String>, Option<PathBuf>) {
        self.sync_workspaces_from_disk();
        let ws_id = params
            .get("workspaceId")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let root = ws_id.as_deref().and_then(|id| {
            self.inner
                .workspaces
                .read()
                .unwrap()
                .get_authorized(id)
                .ok()
                .map(|w| w.root_path.clone())
        });
        (ws_id, root)
    }

    async fn handle_mcp_list_servers(&self, params: &Value) -> HostResult<Value> {
        let (ws_id, root) = self.resolve_optional_workspace(params);
        self.inner
            .mcp
            .list_servers_and_tools(ws_id.as_deref(), root.as_deref(), false)
            .await
    }

    async fn handle_mcp_refresh_tools(&self, params: &Value) -> HostResult<Value> {
        let (ws_id, root) = self.resolve_optional_workspace(params);
        self.inner
            .mcp
            .list_servers_and_tools(ws_id.as_deref(), root.as_deref(), true)
            .await
    }

    async fn handle_mcp_save_server(&self, params: &Value) -> HostResult<Value> {
        let server_id = required_str(params, "serverId")?;
        let raw_cfg = params
            .get("config")
            .cloned()
            .ok_or_else(|| HostError::invalid_args("Missing 'config' object"))?;
        let cfg: McpServerConfig = serde_json::from_value(raw_cfg)
            .map_err(|e| HostError::invalid_args(format!("Invalid MCP server config: {e}")))?;
        let (ws_id, root) = self.resolve_optional_workspace(params);
        self.inner
            .mcp
            .save_server(server_id, cfg, ws_id.as_deref(), root.as_deref())
            .await
    }

    async fn handle_mcp_import_json(&self, params: &Value) -> HostResult<Value> {
        let json_text = required_str(params, "jsonText")?;
        let (ws_id, root) = self.resolve_optional_workspace(params);
        self.inner
            .mcp
            .import_json_snippet(json_text, ws_id.as_deref(), root.as_deref())
            .await
    }

    async fn handle_mcp_remove_server(&self, params: &Value) -> HostResult<Value> {
        let server_id = required_str(params, "serverId")?;
        let (ws_id, root) = self.resolve_optional_workspace(params);
        self.inner
            .mcp
            .remove_server(server_id, ws_id.as_deref(), root.as_deref())
            .await
    }

    async fn handle_mcp_toggle_server(&self, params: &Value) -> HostResult<Value> {
        let server_id = required_str(params, "serverId")?;
        let enabled = params
            .get("enabled")
            .and_then(|v| v.as_bool())
            .ok_or_else(|| HostError::invalid_args("Missing boolean 'enabled'"))?;
        let (ws_id, root) = self.resolve_optional_workspace(params);
        self.inner
            .mcp
            .toggle_server(server_id, enabled, ws_id.as_deref(), root.as_deref())
            .await
    }

    async fn handle_mcp_update_tool(&self, params: &Value) -> HostResult<Value> {
        let server_id = required_str(params, "serverId")?;
        let tool_name = required_str(params, "toolName")?;
        let enabled = params.get("enabled").and_then(|v| v.as_bool());
        let read_only = params.get("readOnlyOverride").and_then(|v| v.as_bool());
        let (ws_id, root) = self.resolve_optional_workspace(params);
        self.inner
            .mcp
            .update_tool_policy(
                server_id,
                tool_name,
                enabled,
                read_only,
                ws_id.as_deref(),
                root.as_deref(),
            )
            .await
    }

    fn handle_mcp_import_candidates(&self, params: &Value) -> HostResult<Value> {
        let extra: Vec<PathBuf> = params
            .get("extraPaths")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|x| x.as_str().map(PathBuf::from))
                    .collect()
            })
            .unwrap_or_default();
        let candidates = self.inner.mcp.list_import_candidates(&extra);
        Ok(json!({ "candidates": candidates }))
    }

    async fn handle_mcp_set_project_trust(&self, params: &Value) -> HostResult<Value> {
        let workspace_id = required_str(params, "workspaceId")?;
        let trusted = params
            .get("trusted")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        let root = self
            .inner
            .workspaces
            .read()
            .unwrap()
            .get_authorized(workspace_id)
            .ok()
            .map(|w| w.root_path.clone());
        self.inner
            .mcp
            .set_project_trust(workspace_id, root.as_deref(), trusted)
            .await
    }

    async fn handle_workspace_pick(&self, params: &Value) -> HostResult<Value> {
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

        let summary = self
            .inner
            .workspaces
            .write()
            .unwrap()
            .register_directory(&chosen_path, allow_send)?;
        Ok(json!({ "workspace": summary }))
    }

    async fn handle_workspace_revoke(&self, params: &Value) -> HostResult<Value> {
        let workspace_id = required_str(params, "workspaceId")?;
        let affected_sessions: Vec<String> = {
            let sess_map = self.inner.sessions.read().unwrap();
            sess_map
                .values()
                .filter(|s| s.workspace_id == workspace_id)
                .map(|s| s.session_id.clone())
                .collect()
        };
        for sid in affected_sessions {
            let _ = self.inner.jobs.stop_all_for_session(&sid).await;
            self.inner.policy.lock().unwrap().revoke_session(&sid);
            self.inner.leases.lock().unwrap().release_session(&sid);
            self.inner.sessions.write().unwrap().remove(&sid);
        }
        let child_wts: Vec<(PathBuf, PathBuf, String)> = {
            let mut wts = self.inner.worktrees.write().unwrap();
            let ws = self.inner.workspaces.read().unwrap();
            let p_root = ws.get_authorized(workspace_id).ok().map(|p| p.root_path.clone());
            let keys: Vec<String> = wts
                .values()
                .filter(|r| r.parent_workspace_id == workspace_id)
                .map(|r| r.worktree_workspace_id.clone())
                .collect();
            let mut out = Vec::new();
            for k in keys {
                if let Some(rec) = wts.remove(&k) {
                    if let Some(ref pr) = p_root {
                        out.push((pr.clone(), rec.root_path, k));
                    }
                }
            }
            out
        };
        for (p_root, wt_root, wt_id) in child_wts {
            self.inner.workspaces.write().unwrap().remove_ephemeral(&wt_id);
            let _ = cleanup_git_worktree(&p_root, &wt_root).await;
        }
        self.inner
            .leases
            .lock()
            .unwrap()
            .release_workspace(workspace_id);
        self.inner.workspaces.write().unwrap().revoke(workspace_id)?;
        Ok(json!({ "revoked": true, "workspaceId": workspace_id }))
    }

    fn handle_session_bind(&self, params: &Value) -> HostResult<Value> {
        let session_id = required_str(params, "sessionId")?;
        let workspace_id = required_str(params, "workspaceId")?;
        let parent_session_id = params
            .get("parentSessionId")
            .and_then(|v| v.as_str())
            .map(str::to_string);

        self.sync_workspaces_from_disk();
        let (project_name, canonical_root) = {
            let ws = self.inner.workspaces.read().unwrap();
            let auth = ws.get_authorized(workspace_id)?;
            (auth.name.clone(), auth.root_path.clone())
        };
        let include_bootstrap = parent_session_id.is_none()
            || params
                .get("includeBootstrap")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);

        let mut requested_mode: PermissionMode = params
            .get("mode")
            .cloned()
            .and_then(|v| serde_json::from_value(v).ok())
            .unwrap_or(PermissionMode::Edit);

        if let Some(ref pid) = parent_session_id {
            if let Some(parent_sess) = self.inner.sessions.read().unwrap().get(pid) {
                requested_mode = intersect_permission_mode(parent_sess.mode, requested_mode);
            }
        }

        let scope_paths = params
            .get("scopePaths")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|x| x.as_str().map(str::to_string))
                    .collect::<Vec<_>>()
            });

        if let Some(allowed_cmds) = params
            .get("agentAllowedCommands")
            .and_then(|v| v.as_array())
        {
            let sigs: Vec<String> = allowed_cmds
                .iter()
                .filter_map(|x| x.as_str().map(str::to_string))
                .collect();
            self.inner
                .policy
                .lock()
                .unwrap()
                .register_agent_command_signatures(session_id, sigs);
        }

        // Preserve any pre-bound Dock session effective_root if re-binding the same session_id & workspace_id,
        // otherwise lock irreversibly to this workspace's canonical_root.
        let locked_root = self
            .inner
            .sessions
            .read()
            .unwrap()
            .get(session_id)
            .filter(|prev| prev.workspace_id == workspace_id)
            .and_then(|prev| prev.effective_root.clone())
            .unwrap_or_else(|| canonical_root.clone());

        let session = BoundSession {
            session_id: session_id.to_string(),
            parent_session_id,
            workspace_id: workspace_id.to_string(),
            effective_root: Some(locked_root.clone()),
            mode: requested_mode,
            scope_paths,
            bound_at_ms: now_ms(),
            modified_files: Vec::new(),
            last_test_status: "not_run".to_string(),
        };
        self.inner
            .sessions
            .write()
            .unwrap()
            .insert(session_id.to_string(), session.clone());
        let mut out = json!({
            "session": session,
            "projectName": project_name
        });
        self.inner.search_index.warm_workspace_async(locked_root.clone());
        if include_bootstrap {
            out["bootstrap"] = collect_workspace_bootstrap(&locked_root, &project_name);
        }
        Ok(out)
    }

    async fn handle_session_close(&self, params: &Value) -> HostResult<Value> {
        let session_id = required_str(params, "sessionId")?;
        let to_close: Vec<String> = {
            let sess_map = self.inner.sessions.read().unwrap();
            let mut ids = vec![session_id.to_string()];
            for s in sess_map.values() {
                if s.parent_session_id.as_deref() == Some(session_id) {
                    ids.push(s.session_id.clone());
                }
            }
            ids
        };

        let mut closed_any = false;
        for sid in to_close {
            let _ = self.inner.jobs.stop_all_for_session(&sid).await;
            self.inner.policy.lock().unwrap().revoke_session(&sid);
            self.inner.leases.lock().unwrap().release_session(&sid);
            if self.inner.sessions.write().unwrap().remove(&sid).is_some() {
                closed_any = true;
            }
        }

        Ok(json!({
            "closed": closed_any,
            "sessionId": session_id
        }))
    }

    fn handle_lease_list(&self, params: &Value) -> HostResult<Value> {
        let workspace_id = required_str(params, "workspaceId")?;
        let leases: Vec<Value> = self
            .inner
            .leases
            .lock()
            .unwrap()
            .list_workspace_leases(workspace_id)
            .into_iter()
            .map(|(path, owner_session_id)| {
                json!({
                    "path": path,
                    "ownerSessionId": owner_session_id,
                })
            })
            .collect();
        Ok(json!({
            "workspaceId": workspace_id,
            "leases": leases,
        }))
    }

    fn handle_lease_release(&self, params: &Value) -> HostResult<Value> {
        let workspace_id = required_str(params, "workspaceId")?;
        let paths: Option<Vec<String>> = params.get("paths").and_then(|v| v.as_array()).map(|arr| {
            arr.iter()
                .filter_map(|item| item.as_str().map(str::to_string))
                .filter(|s| !s.trim().is_empty())
                .collect()
        });
        let owner_session_id = params
            .get("ownerSessionId")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty());
        if paths.as_ref().map(|v| v.is_empty()).unwrap_or(true) && owner_session_id.is_none() {
            return Err(HostError::invalid_args(
                "lease.release requires non-empty 'paths' or 'ownerSessionId'",
            ));
        }
        let released: Vec<Value> = self
            .inner
            .leases
            .lock()
            .unwrap()
            .release_paths(workspace_id, paths.as_deref(), owner_session_id)
            .into_iter()
            .map(|(path, owner)| {
                json!({
                    "path": path,
                    "ownerSessionId": owner,
                })
            })
            .collect();
        let released_count = released.len();
        Ok(json!({
            "workspaceId": workspace_id,
            "released": released,
            "releasedCount": released_count,
        }))
    }

    async fn handle_worktree_create(&self, params: &Value) -> HostResult<Value> {
        let parent_workspace_id = required_str(params, "parentWorkspaceId")?;
        let parent_session_id = required_str(params, "parentSessionId")?;
        let subagent_id = required_str(params, "subagentId")?;

        let parent_root = {
            let ws = self.inner.workspaces.read().unwrap();
            ws.get_authorized(parent_workspace_id)?.root_path.clone()
        };

        let wt_path = create_git_worktree(
            &self.inner.data_dir,
            &parent_root,
            parent_session_id,
            subagent_id,
        )
        .await?;

        let summary = self
            .inner
            .workspaces
            .write()
            .unwrap()
            .register_ephemeral_worktree(parent_workspace_id, subagent_id, &wt_path)?;

        let rec = WorktreeRecord {
            worktree_workspace_id: summary.workspace_id.clone(),
            parent_workspace_id: parent_workspace_id.to_string(),
            parent_session_id: parent_session_id.to_string(),
            subagent_id: subagent_id.to_string(),
            root_path: wt_path,
        };
        self.inner
            .worktrees
            .write()
            .unwrap()
            .insert(summary.workspace_id.clone(), rec);

        Ok(json!({
            "worktreeWorkspaceId": summary.workspace_id,
            "workspace": summary
        }))
    }

    async fn handle_worktree_diff(&self, params: &Value) -> HostResult<Value> {
        let wt_ws_id = required_str(params, "worktreeWorkspaceId")?;
        let wt_root = {
            let wts = self.inner.worktrees.read().unwrap();
            wts.get(wt_ws_id)
                .map(|r| r.root_path.clone())
                .ok_or_else(|| HostError::invalid_args(format!("Unknown worktree '{wt_ws_id}'")))?
        };
        let report = inspect_worktree_diff(&wt_root).await?;
        Ok(serde_json::to_value(report).unwrap_or_else(|_| json!({})))
    }

    async fn handle_worktree_apply(&self, params: &Value) -> HostResult<Value> {
        let wt_ws_id = required_str(params, "worktreeWorkspaceId")?;
        let filter_paths = params.get("paths").and_then(|v| v.as_array()).map(|arr| {
            arr.iter()
                .filter_map(|x| x.as_str().map(str::to_string))
                .collect::<Vec<_>>()
        });

        let expected_parent_ws = params.get("parentWorkspaceId").and_then(|v| v.as_str());
        let (wt_rec, parent_root) = {
            let wts = self.inner.worktrees.read().unwrap();
            let rec = wts
                .get(wt_ws_id)
                .cloned()
                .ok_or_else(|| HostError::invalid_args(format!("Unknown worktree '{wt_ws_id}'")))?;
            if let Some(exp) = expected_parent_ws {
                if exp != rec.parent_workspace_id {
                    return Err(HostError::session_mismatch(format!(
                        "Worktree parentWorkspaceId '{}' != expected '{}'",
                        rec.parent_workspace_id, exp
                    )));
                }
            }
            let ws = self.inner.workspaces.read().unwrap();
            let p_root = ws.get_authorized(&rec.parent_workspace_id)?.root_path.clone();
            (rec, p_root)
        };

        let applied = apply_worktree_changes(
            &wt_rec.root_path,
            &parent_root,
            &self.inner.snapshots,
            &wt_rec.parent_session_id,
            &wt_rec.parent_workspace_id,
            &wt_rec.subagent_id,
            filter_paths.as_deref(),
        )
        .await?;

        if !applied.is_empty() {
            self.inner.search_index.invalidate(&parent_root);
            let mut sessions = self.inner.sessions.write().unwrap();
            if let Some(parent_sess) = sessions.get_mut(&wt_rec.parent_session_id) {
                for p in &applied {
                    if !parent_sess.modified_files.contains(p) {
                        parent_sess.modified_files.push(p.clone());
                    }
                }
                parent_sess.last_test_status = "pending_retest".to_string();
            }
        }

        Ok(json!({ "ok": true, "appliedFiles": applied }))
    }

    async fn handle_worktree_cleanup(&self, params: &Value) -> HostResult<Value> {
        let wt_ws_id = required_str(params, "worktreeWorkspaceId")?;
        let removed = self.inner.worktrees.write().unwrap().remove(wt_ws_id);
        let Some(wt_rec) = removed else {
            return Ok(json!({ "cleaned": false }));
        };
        self.inner
            .workspaces
            .write()
            .unwrap()
            .remove_ephemeral(wt_ws_id);

        let parent_root = {
            let ws = self.inner.workspaces.read().unwrap();
            ws.get_authorized(&wt_rec.parent_workspace_id)
                .map(|p| p.root_path.clone())
                .ok()
        };
        if let Some(p_root) = parent_root {
            cleanup_git_worktree(&p_root, &wt_rec.root_path).await?;
        }
        Ok(json!({ "cleaned": true, "worktreeWorkspaceId": wt_ws_id }))
    }

    fn describe_tools() -> Value {
        json!({
            "protocol": "GCB/1",
            "maxCallsPerRound": 8,
            "tools": [
                { "name": "project_info", "mutating": false, "signature": "project_info()" },
                { "name": "list_files", "mutating": false, "signature": "list_files(path='.', depth=3, limit=500, cursor?)" },
                { "name": "search", "mutating": false, "signature": "search(query, mode='literal'|'regex'|'name', path?, glob?, contextLines=0, limit=100, cursor?)" },
                { "name": "read_files", "mutating": false, "signature": "read_files(files:[{path, startLine?, endLine?}])" },
                { "name": "edit_files", "mutating": true, "signature": "edit_files(edits:[{path, oldText, newText, expectedHash}])" },
                { "name": "write_file", "mutating": true, "signature": "write_file(path, content, expectedHash?)" },
                { "name": "run_command", "mutating": true, "signature": "run_command(program, args?, cwd='.', waitMs=25000, timeoutMs?) | (shell, script)" },
                { "name": "start_job", "mutating": true, "signature": "start_job(program, args?, cwd='.') | (shell, script)" },
                { "name": "poll_job", "mutating": false, "signature": "poll_job(jobId, stdoutCursor=0, stderrCursor=0, waitMs?)" },
                { "name": "stop_job", "mutating": false, "signature": "stop_job(jobId)" }
            ]
        })
    }

    fn verify_bound_session(&self, session_id: &str, workspace_id: &str) -> HostResult<(BoundSession, PathBuf, String)> {
        let sess = self
            .inner
            .sessions
            .read()
            .unwrap()
            .get(session_id)
            .cloned()
            .ok_or_else(|| {
                HostError::session_mismatch(format!("Session '{session_id}' is not bound"))
            })?;
        if sess.workspace_id != workspace_id {
            return Err(HostError::session_mismatch(
                "Session workspaceId does not match request workspaceId",
            ));
        }
        self.sync_workspaces_from_disk();
        let ws_guard = self.inner.workspaces.read().unwrap();
        let ws = ws_guard.get_authorized(workspace_id)?;
        let effective_root = sess
            .effective_root
            .clone()
            .unwrap_or_else(|| ws.root_path.clone());
        Ok((sess, effective_root, ws.name.clone()))
    }

    async fn handle_tool_preview(&self, params: &Value) -> HostResult<Value> {
        let session_id = required_str(params, "sessionId")?;
        let workspace_id = required_str(params, "workspaceId")?;
        let operation_id = required_str(params, "operationId")?;
        let tool_name = required_str(params, "name")?;
        let args = params.get("args").cloned().unwrap_or_else(|| json!({}));

        let (sess, root, _) = self.verify_bound_session(session_id, workspace_id)?;
        let mode = sess.mode;
        let args_digest = compute_json_digest(&args);
        let _ = self
            .inner
            .journal
            .lock()
            .unwrap()
            .check_replay(operation_id, session_id, workspace_id, &args_digest)?;

        let category = classify_tool(tool_name)?;
        if category == ToolCategory::ExternalMcp {
            let (desc, _trust, requires_approval) = self
                .inner
                .mcp
                .evaluate_tool_policy(tool_name, mode, Some(workspace_id), Some(&root))
                .await?;
            self.inner.journal.lock().unwrap().record_prepared(
                operation_id,
                session_id,
                workspace_id,
                tool_name,
                &args_digest,
                HashMap::new(),
            )?;
            let pretty_args = serde_json::to_string_pretty(&args).unwrap_or_else(|_| "{}".to_string());
            let mut risks = Vec::new();
            if desc.destructive_hint {
                risks.push("该外部 MCP 工具声明为破坏性操作 (destructiveHint)".to_string());
            } else if !desc.effective_read_only {
                risks.push("外部 MCP 工具调用（可能修改外部服务或本机状态）".to_string());
            }
            return Ok(json!({
                "operationId": operation_id,
                "tool": tool_name,
                "requiresApproval": requires_approval,
                "summary": format!("调用本地 MCP [{}/{}]", desc.server_id, desc.raw_name),
                "command": format!("{} ({})\n{}", tool_name, desc.description, pretty_args),
                "expectedHashes": [],
                "risks": risks,
            }));
        }

        if mode == PermissionMode::Ask
            && matches!(category, ToolCategory::FileMutate | ToolCategory::ShellCommand)
        {
            return Err(HostError::permission_denied(format!(
                "Tool '{tool_name}' is not allowed in 'Ask' mode"
            )));
        }

        match tool_name {
            "edit_files" => {
                let (prepared, preview) = prepare_edit_files(&root, &args)?;
                let rel_paths: Vec<String> = prepared.iter().map(|e| e.relative_path.clone()).collect();
                self.inner.leases.lock().unwrap().check_can_acquire(
                    workspace_id,
                    session_id,
                    &rel_paths,
                    sess.scope_paths.as_deref(),
                )?;
                self.inner.journal.lock().unwrap().record_prepared(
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
                let (single, preview) = prepare_write_file(&root, &args)?;
                let rel_paths = vec![single.relative_path];
                self.inner.leases.lock().unwrap().check_can_acquire(
                    workspace_id,
                    session_id,
                    &rel_paths,
                    sess.scope_paths.as_deref(),
                )?;
                self.inner.journal.lock().unwrap().record_prepared(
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
                let timeout_policy = if tool_name == "start_job" {
                    CommandTimeoutPolicy::UnlimitedBackground
                } else {
                    CommandTimeoutPolicy::SyncOptionalUnlimitedBackground
                };
                let spec = parse_and_validate_command_with_policy(
                    &root,
                    &args,
                    DEFAULT_UI_WAIT_THRESHOLD_MS,
                    timeout_policy,
                )?;
                let risks = assess_command_risks(&args);
                self.inner.journal.lock().unwrap().record_prepared(
                    operation_id,
                    session_id,
                    workspace_id,
                    tool_name,
                    &args_digest,
                    HashMap::new(),
                )?;
                let requires_approval = self
                    .inner
                    .policy
                    .lock()
                    .unwrap()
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

    async fn handle_tool_approve(&self, params: &Value) -> HostResult<Value> {
        let session_id = required_str(params, "sessionId")?;
        let workspace_id = required_str(params, "workspaceId")?;
        let operation_id = required_str(params, "operationId")?;
        let tool_name = required_str(params, "name")?;
        let decision = params
            .get("decision")
            .and_then(|v| v.as_str())
            .unwrap_or("allow_once");

        let (sess, root, _) = self.verify_bound_session(session_id, workspace_id)?;
        if decision == "reject" {
            return Err(HostError::user_rejected("User rejected tool execution"));
        }

        let args = params.get("args").cloned().unwrap_or_else(|| json!({}));
        let expected_hashes = if tool_name.starts_with(LOCAL_MCP_PREFIX) {
            let _ = self
                .inner
                .mcp
                .evaluate_tool_policy(tool_name, sess.mode, Some(workspace_id), Some(&root))
                .await?;
            Vec::new()
        } else {
            match tool_name {
                "edit_files" => prepare_edit_files(&root, &args)?.1.expected_hashes,
                "write_file" => prepare_write_file(&root, &args)?.1.expected_hashes,
                "run_command" | "start_job" => {
                    let timeout_policy = if tool_name == "start_job" {
                        CommandTimeoutPolicy::UnlimitedBackground
                    } else {
                        CommandTimeoutPolicy::SyncOptionalUnlimitedBackground
                    };
                    let _ = parse_and_validate_command_with_policy(
                        &root,
                        &args,
                        DEFAULT_UI_WAIT_THRESHOLD_MS,
                        timeout_policy,
                    )?;
                    Vec::new()
                }
                _ => Vec::new(),
            }
        };

        let ttl_ms = params.get("ttlMs").and_then(|v| v.as_u64());
        let grant = self.inner.policy.lock().unwrap().issue_approval(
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

    async fn handle_tool_call(&self, params: &Value) -> HostResult<Value> {
        let session_id = required_str(params, "sessionId")?;
        let workspace_id = required_str(params, "workspaceId")?;
        let operation_id = required_str(params, "operationId")?;
        let tool_name = required_str(params, "name")?;
        let args = params.get("args").cloned().unwrap_or_else(|| json!({}));
        let approval_id = params.get("approvalId").and_then(|v| v.as_str());

        let (sess, root, project_name) = self.verify_bound_session(session_id, workspace_id)?;
        let mode = sess.mode;
        let args_digest = compute_json_digest(&args);

        let cached = self
            .inner
            .journal
            .lock()
            .unwrap()
            .check_replay(operation_id, session_id, workspace_id, &args_digest)?
            .cloned();

        if let Some(cached) = cached {
            return match cached.state {
                OperationState::Succeeded => {
                    Ok(cached.cached_result.unwrap_or_else(|| json!({})))
                }
                OperationState::Failed => Err(cached
                    .error
                    .unwrap_or_else(|| HostError::invalid_protocol("Cached operation failed"))),
                _ => Err(HostError::unknown_outcome(
                    "Operation state is indeterminate; manual inspection required",
                )),
            };
        }

        let category = classify_tool(tool_name)?;
        match category {
            ToolCategory::ReadSearch => {
                let tool_owned = tool_name.to_string();
                let root_owned = root.clone();
                let project_owned = project_name.clone();
                let args_owned = args.clone();
                let index_mgr = self.inner.search_index.clone();
                tokio::task::spawn_blocking(move || match tool_owned.as_str() {
                    "project_info" => execute_project_info(&root_owned, &project_owned),
                    "list_files" => execute_list_files_with_index(&root_owned, &args_owned, Some(&index_mgr)),
                    "search" => execute_search_with_index(&root_owned, &args_owned, Some(&index_mgr)),
                    "read_files" => {
                        let res = execute_read_files(&root_owned, &args_owned)?;
                        if let Some(files) = res.get("files").and_then(|v| v.as_array()) {
                            for f in files {
                                if f.get("ok").and_then(|v| v.as_bool()) == Some(true) {
                                    if let Some(p) = f.get("path").and_then(|v| v.as_str()) {
                                        index_mgr.record_access(&root_owned, p, 1.0, false);
                                    }
                                }
                            }
                        }
                        Ok(res)
                    }
                    _ => Err(HostError::tool_not_found(format!("Unknown tool '{tool_owned}'"))),
                })
                .await
                .map_err(|e| {
                    HostError::invalid_protocol(format!("Read/search worker task failed: {e}"))
                })?
            }
            ToolCategory::ExternalMcp => {
                let (_desc, _trust, requires_approval) = self
                    .inner
                    .mcp
                    .evaluate_tool_policy(tool_name, mode, Some(workspace_id), Some(&root))
                    .await?;

                if requires_approval {
                    self.inner
                        .policy
                        .lock()
                        .unwrap()
                        .consume_external_mcp_approval(
                            workspace_id,
                            session_id,
                            operation_id,
                            tool_name,
                            &args,
                            approval_id,
                        )?;
                }

                {
                    let mut j = self.inner.journal.lock().unwrap();
                    if j.get(operation_id).is_none() {
                        j.record_prepared(
                            operation_id,
                            session_id,
                            workspace_id,
                            tool_name,
                            &args_digest,
                            HashMap::new(),
                        )?;
                    }
                    j.record_started(operation_id)?;
                }

                match self
                    .inner
                    .mcp
                    .execute_tool_call(tool_name, &args, operation_id, &root)
                    .await
                {
                    Ok(outcome) => {
                        self.inner.journal.lock().unwrap().record_succeeded(
                            operation_id,
                            HashMap::new(),
                            outcome.payload.clone(),
                        )?;
                        Ok(outcome.payload)
                    }
                    Err(err) => {
                        let _ = self
                            .inner
                            .journal
                            .lock()
                            .unwrap()
                            .record_failed(operation_id, err.clone());
                        Err(err)
                    }
                }
            }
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
                    self.inner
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
                        .await
                }
                "stop_job" => {
                    let job_id = required_str(&args, "jobId")?;
                    self.inner
                        .jobs
                        .stop_job(session_id, workspace_id, job_id)
                        .await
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

                let verify_spec_and_rollback = if let Some(v_obj) = args.get("verify") {
                    let v_spec = parse_and_validate_command_with_policy(
                        &root,
                        v_obj,
                        DEFAULT_UI_WAIT_THRESHOLD_MS,
                        CommandTimeoutPolicy::Bounded {
                            default_ms: DEFAULT_COMMAND_TIMEOUT_MS,
                            max_ms: 300_000,
                        },
                    )?;
                    let rollback_on_fail = v_obj
                        .get("rollbackOnFail")
                        .and_then(|v| v.as_bool())
                        .unwrap_or(false);
                    Some((v_spec, rollback_on_fail))
                } else {
                    None
                };

                let mut rel_paths: Vec<String> = Vec::with_capacity(prepared_edits.len());
                for e in &prepared_edits {
                    if !rel_paths.contains(&e.relative_path) {
                        rel_paths.push(e.relative_path.clone());
                    }
                    if let Some(ref dest) = e.rename_to {
                        if !rel_paths.contains(dest) {
                            rel_paths.push(dest.clone());
                        }
                    }
                }

                // Preserve Ask-mode PERMISSION_DENIED and missing-token APPROVAL_REQUIRED ordering,
                // while checking path leases before consuming a single-use approval token.
                if mode == PermissionMode::Agent
                    || (mode == PermissionMode::Edit && approval_id.is_some())
                {
                    self.inner.leases.lock().unwrap().check_can_acquire(
                        workspace_id,
                        session_id,
                        &rel_paths,
                        sess.scope_paths.as_deref(),
                    )?;
                }

                self.inner.policy.lock().unwrap().authorize_tool_call(
                    mode,
                    workspace_id,
                    session_id,
                    operation_id,
                    tool_name,
                    &args,
                    &preview.expected_hashes,
                    approval_id,
                )?;

                self.inner.leases.lock().unwrap().acquire_paths(
                    workspace_id,
                    session_id,
                    &rel_paths,
                    sess.scope_paths.as_deref(),
                )?;

                {
                    let mut j = self.inner.journal.lock().unwrap();
                    if j.get(operation_id).is_none() {
                        j.record_prepared(
                            operation_id,
                            session_id,
                            workspace_id,
                            tool_name,
                            &args_digest,
                            preview.before_hashes,
                        )?;
                    }
                    j.record_started(operation_id)?;
                }

                let _ = self.inner.snapshots.capture_before_edit(
                    session_id,
                    workspace_id,
                    operation_id,
                    &root,
                    &rel_paths,
                );

                match commit_prepared_edits(&root, &prepared_edits) {
                    Ok((mut res_val, after_hashes)) => {
                        // Write-through search index update
                        for pe in &prepared_edits {
                            if let Some(ref dest) = pe.rename_to {
                                if dest != &pe.relative_path {
                                    self.inner.search_index.remove_path(&root, &pe.relative_path);
                                }
                                self.inner.search_index.record_access(&root, dest, 2.5, true);
                            } else {
                                self.inner
                                    .search_index
                                    .record_access(&root, &pe.relative_path, 2.5, true);
                            }
                        }

                        let mut final_test_status = "pending_retest".to_string();
                        let mut rolled_back = false;

                        if let Some((verify_spec, rollback_on_fail)) = verify_spec_and_rollback {
                            let filter_opts = JobFilterOptions {
                                operation_id: Some(format!("{operation_id}:verify")),
                                enable_builtin_compactor: self
                                    .inner
                                    .output_filter
                                    .builtin_compactor_enabled(),
                                rtk_binary: self.inner.output_filter.active_rtk_binary(),
                            };
                            match self
                                .inner
                                .jobs
                                .launch_job(
                                    session_id,
                                    workspace_id,
                                    &root,
                                    verify_spec,
                                    true,
                                    filter_opts,
                                )
                                .await
                            {
                                Ok(verify_res) => {
                                    let exit_code =
                                        verify_res.get("exitCode").and_then(|v| v.as_i64());
                                    let passed = exit_code == Some(0);
                                    let mut verify_obj = verify_res;
                                    verify_obj["passed"] = json!(passed);
                                    res_val["verify"] = verify_obj;
                                    if passed {
                                        final_test_status = "passed".to_string();
                                    } else {
                                        final_test_status = "failed".to_string();
                                        if rollback_on_fail {
                                            if let Ok(restored) =
                                                rollback_prepared_edits(&root, &prepared_edits)
                                            {
                                                rolled_back = true;
                                                res_val["rolledBack"] = json!(true);
                                                res_val["restoredFiles"] = json!(restored);
                                                for pe in &prepared_edits {
                                                    if let Some(ref dest) = pe.rename_to {
                                                        if dest != &pe.relative_path {
                                                            self.inner
                                                                .search_index
                                                                .remove_path(&root, dest);
                                                        }
                                                    }
                                                    self.inner.search_index.record_access(
                                                        &root,
                                                        &pe.relative_path,
                                                        1.0,
                                                        true,
                                                    );
                                                }
                                            }
                                        }
                                    }
                                }
                                Err(verr) => {
                                    final_test_status = "failed".to_string();
                                    res_val["verify"] = json!({
                                        "ok": false,
                                        "error": verr.message
                                    });
                                    if rollback_on_fail {
                                        if let Ok(restored) =
                                            rollback_prepared_edits(&root, &prepared_edits)
                                        {
                                            rolled_back = true;
                                            res_val["rolledBack"] = json!(true);
                                            res_val["restoredFiles"] = json!(restored);
                                        }
                                    }
                                }
                            }
                        }

                        {
                            let mut sessions = self.inner.sessions.write().unwrap();
                            if let Some(sess_mut) = sessions.get_mut(session_id) {
                                if !rolled_back {
                                    for path in after_hashes.keys() {
                                        if !sess_mut.modified_files.contains(path) {
                                            sess_mut.modified_files.push(path.clone());
                                        }
                                    }
                                }
                                sess_mut.last_test_status = final_test_status.clone();
                            }
                            if let Some(ref pid) = sess.parent_session_id {
                                if let Some(parent_mut) = sessions.get_mut(pid) {
                                    if !rolled_back {
                                        for path in after_hashes.keys() {
                                            if !parent_mut.modified_files.contains(path) {
                                                parent_mut.modified_files.push(path.clone());
                                            }
                                        }
                                    }
                                    parent_mut.last_test_status = final_test_status;
                                }
                            }
                        }
                        self.inner.journal.lock().unwrap().record_succeeded(
                            operation_id,
                            after_hashes,
                            res_val.clone(),
                        )?;
                        Ok(res_val)
                    }
                    Err((err, _partial)) => {
                        let _ = self
                            .inner
                            .journal
                            .lock()
                            .unwrap()
                            .record_failed(operation_id, err.clone());
                        Err(err)
                    }
                }
            }
            ToolCategory::ShellCommand => {
                let timeout_policy = if tool_name == "start_job" {
                    CommandTimeoutPolicy::UnlimitedBackground
                } else {
                    CommandTimeoutPolicy::SyncOptionalUnlimitedBackground
                };
                let spec = parse_and_validate_command_with_policy(
                    &root,
                    &args,
                    DEFAULT_UI_WAIT_THRESHOLD_MS,
                    timeout_policy,
                )?;
                self.inner.policy.lock().unwrap().authorize_tool_call(
                    mode,
                    workspace_id,
                    session_id,
                    operation_id,
                    tool_name,
                    &args,
                    &[],
                    approval_id,
                )?;

                {
                    let mut j = self.inner.journal.lock().unwrap();
                    if j.get(operation_id).is_none() {
                        j.record_prepared(
                            operation_id,
                            session_id,
                            workspace_id,
                            tool_name,
                            &args_digest,
                            HashMap::new(),
                        )?;
                    }
                    j.record_started(operation_id)?;
                }

                let wait_for_completion = tool_name == "run_command";
                let filter_opts = JobFilterOptions {
                    operation_id: Some(operation_id.to_string()),
                    enable_builtin_compactor: self.inner.output_filter.builtin_compactor_enabled(),
                    rtk_binary: self.inner.output_filter.active_rtk_binary(),
                };
                match self
                    .inner
                    .jobs
                    .launch_job(
                        session_id,
                        workspace_id,
                        &root,
                        spec.clone(),
                        wait_for_completion,
                        filter_opts,
                    )
                    .await
                {
                    Ok(res_val) => {
                        let running = res_val
                            .get("running")
                            .and_then(|v| v.as_bool())
                            .unwrap_or(false);
                        if !running {
                            self.inner.search_index.invalidate(&root);
                        }
                        if is_test_command_label(&spec.label) {
                            if !running {
                                let code = res_val
                                    .get("exitCode")
                                    .and_then(|v| v.as_i64())
                                    .unwrap_or(-1);
                                let status_str = if code == 0 { "passed" } else { "failed" };
                                let mut sessions = self.inner.sessions.write().unwrap();
                                if let Some(sess_mut) = sessions.get_mut(session_id) {
                                    sess_mut.last_test_status = status_str.to_string();
                                }
                                if let Some(ref pid) = sess.parent_session_id {
                                    if let Some(parent_mut) = sessions.get_mut(pid) {
                                        parent_mut.last_test_status = status_str.to_string();
                                    }
                                }
                            }
                        }
                        self.inner.journal.lock().unwrap().record_succeeded(
                            operation_id,
                            HashMap::new(),
                            res_val.clone(),
                        )?;
                        Ok(res_val)
                    }
                    Err(err) => {
                        let _ = self
                            .inner
                            .journal
                            .lock()
                            .unwrap()
                            .record_failed(operation_id, err.clone());
                        Err(err)
                    }
                }
            }
        }
    }

    async fn handle_job_poll(&self, params: &Value) -> HostResult<Value> {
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
            .inner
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
            let sess_root = self
                .inner
                .sessions
                .read()
                .unwrap()
                .get(session_id)
                .and_then(|s| s.effective_root.clone());
            if let Some(root) = sess_root.or_else(|| {
                self.inner
                    .workspaces
                    .read()
                    .unwrap()
                    .get_authorized(workspace_id)
                    .ok()
                    .map(|w| w.root_path.clone())
            }) {
                self.inner.search_index.invalidate(&root);
            }
            if let Some(code) = res.get("exitCode").and_then(|v| v.as_i64()) {
                let cmd_label = res.get("command").and_then(|v| v.as_str()).unwrap_or("");
                let mut sessions = self.inner.sessions.write().unwrap();
                if let Some(sess_mut) = sessions.get_mut(session_id) {
                    if is_test_command_label(cmd_label)
                        || sess_mut.last_test_status == "not_run"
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
        self.inner
            .jobs
            .stop_job(session_id, workspace_id, job_id)
            .await
    }

    fn handle_operation_status(&self, params: &Value) -> HostResult<Value> {
        let operation_id = required_str(params, "operationId")?;
        let rec = {
            let j = self.inner.journal.lock().unwrap();
            j.get(operation_id).cloned()
        };
        let Some(rec) = rec else {
            return Ok(json!({
                "operationId": operation_id,
                "found": false,
                "state": "NOT_FOUND"
            }));
        };

        let mut current_hashes = HashMap::new();
        if let Ok(ws) = self
            .inner
            .workspaces
            .read()
            .unwrap()
            .get_authorized(&rec.workspace_id)
        {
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

        let session_summary = self
            .inner
            .sessions
            .read()
            .unwrap()
            .get(&rec.session_id)
            .map(|s| {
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
            self.inner
                .journal
                .lock()
                .unwrap()
                .list_session_operations(sid)
                .into_iter()
                .cloned()
                .collect::<Vec<_>>()
        } else {
            Vec::new()
        };
        let sess_info =
            session_id.and_then(|sid| self.inner.sessions.read().unwrap().get(sid).cloned());
        Ok(json!({
            "dataDirHint": self.inner.data_dir.file_name().and_then(|s| s.to_str()).unwrap_or("GeminiCodingBridge"),
            "session": sess_info,
            "operations": ops
        }))
    }

    fn handle_list_checkpoints(&self, params: &Value) -> HostResult<Value> {
        let session_id = required_str(params, "sessionId")?;
        let checkpoints = self.inner.snapshots.list_session_checkpoints(session_id)?;
        Ok(json!({ "checkpoints": checkpoints }))
    }

    fn handle_restore_checkpoint(&self, params: &Value) -> HostResult<Value> {
        let session_id = required_str(params, "sessionId")?;
        let workspace_id = required_str(params, "workspaceId")?;
        let checkpoint_id = required_str(params, "checkpointId")?;
        let root = {
            let ws = self.inner.workspaces.read().unwrap();
            ws.get_authorized(workspace_id)?.root_path.clone()
        };
        let restored = self
            .inner
            .snapshots
            .restore_checkpoint(session_id, checkpoint_id, &root)?;
        if !restored.is_empty() {
            self.inner.search_index.invalidate(&root);
        }
        Ok(json!({ "ok": true, "restoredFiles": restored }))
    }

    /// Cross-browser shared project definitions (multi-folder projects). The extension stores these
    /// in `chrome.storage.local`, which is per browser profile; the host mirrors them so that every
    /// browser connected to the same host sees identical projects.
    fn projects_file(&self) -> PathBuf {
        self.inner.data_dir.join("projects.json")
    }

    fn handle_projects_get(&self) -> HostResult<Value> {
        let path = self.projects_file();
        let Ok(text) = fs::read_to_string(&path) else {
            return Ok(json!({ "exists": false, "projects": [] }));
        };
        let parsed: Value = serde_json::from_str(&text).unwrap_or_else(|_| json!([]));
        let projects = if parsed.is_array() { parsed } else { json!([]) };
        Ok(json!({ "exists": true, "projects": projects }))
    }

    fn handle_projects_set(&self, params: &Value) -> HostResult<Value> {
        let projects = params
            .get("projects")
            .filter(|v| v.is_array())
            .ok_or_else(|| HostError::invalid_args("projects.set requires a 'projects' array"))?;
        let serialized = serde_json::to_string_pretty(projects)
            .map_err(|e| HostError::invalid_args(format!("serialize projects: {e}")))?;
        let path = self.projects_file();
        let tmp = path.with_extension("json.tmp");
        fs::write(&tmp, serialized).map_err(|e| {
            HostError::invalid_args(format!("write projects file failed: {e}"))
        })?;
        fs::rename(&tmp, &path).map_err(|e| {
            HostError::invalid_args(format!("commit projects file failed: {e}"))
        })?;
        Ok(json!({ "ok": true }))
    }



    fn handle_logs_clear(&self) -> HostResult<Value> {
        let active: Vec<String> = self.inner.sessions.read().unwrap().keys().cloned().collect();
        let removed = self.inner.journal.lock().unwrap().clear_completed(&active)?;
        Ok(json!({
            "clearedOperations": removed,
            "preservedActiveSessions": active.len()
        }))
    }
}

fn intersect_permission_mode(parent: PermissionMode, requested: PermissionMode) -> PermissionMode {
    match (parent, requested) {
        (PermissionMode::Ask, _) | (_, PermissionMode::Ask) => PermissionMode::Ask,
        (PermissionMode::Edit, _) | (_, PermissionMode::Edit) => PermissionMode::Edit,
        (PermissionMode::Agent, PermissionMode::Agent) => PermissionMode::Agent,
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

#[path = "rpc_dock.rs"]
mod rpc_dock;
