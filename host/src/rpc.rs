use crate::error::{HostError, HostResult};
use crate::filesystem::compute_sha256_prefixed;
use crate::filesystem::edit::{
    prepare_edit_files, prepare_write_file,
};
use crate::filesystem::index::WorkspaceIndexManager;
use crate::filesystem::read::{
    collect_workspace_bootstrap_with_lessons_dir, execute_list_files_with_index,
    execute_project_info, execute_read_files, execute_search_with_index,
};
use crate::lessons::{
    enrich_command_output_with_lessons, execute_lesson_record, execute_lesson_search,
    resolve_lessons_dir, CommandFailureTracker,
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
use crate::browser::{preview_browser_mutation, BrowserCoordinator};
use crate::dock::coordinator::DockCoordinator;
use crate::flow::FlowSubsystem;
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
    #[serde(skip)]
    isolated_worktree: bool,
}

impl BoundSession {
    fn task_id(&self) -> &str {
        if self.isolated_worktree {
            &self.session_id
        } else {
            self.parent_session_id.as_deref().unwrap_or(&self.session_id)
        }
    }
}

struct HostInner {
    data_dir: PathBuf,
    lessons_dir_override: Option<PathBuf>,
    flow_downloads_dir_override: RwLock<Option<PathBuf>>,
    workspaces: RwLock<WorkspaceRegistry>,
    policy: Mutex<PolicyEngine>,
    journal: Mutex<OperationJournal>,
    snapshots: SnapshotStore,
    history: AccountHistoryStore,
    leases: Mutex<PathLeaseRegistry>,
    worktrees: RwLock<HashMap<String, WorktreeRecord>>,
    jobs: JobManager,
    failure_tracker: Mutex<CommandFailureTracker>,
    mcp: McpHubManager,
    loopback_mcp: LoopbackMcpManager,
    dock: DockCoordinator,
    flow: FlowSubsystem,
    browser: BrowserCoordinator,
    output_filter: OutputFilterManager,
    search_index: WorkspaceIndexManager,
    sessions: RwLock<HashMap<String, BoundSession>>,
    verification: Mutex<crate::verification::VerificationTracker>,
    started_at_ms: u64,
}

#[derive(Clone)]
pub struct HostServer {
    inner: Arc<HostInner>,
}

impl HostServer {
    pub fn new(data_dir: PathBuf) -> HostResult<Self> {
        Self::new_with_lessons_dir(data_dir, None)
    }

    pub fn new_with_lessons_dir(
        data_dir: PathBuf,
        lessons_dir_override: Option<PathBuf>,
    ) -> HostResult<Self> {
        let workspaces = WorkspaceRegistry::load(&data_dir)?;
        let mut journal = OperationJournal::load(&data_dir)?;
        let snapshots = SnapshotStore::new(&data_dir)?;
        for rec in journal.interrupted_edits() {
            let Ok(ws) = workspaces.get_authorized(&rec.workspace_id) else { continue };
            snapshots.reconcile_edit(&rec, &ws.root_path, &mut journal)?;
        }
        let history = AccountHistoryStore::new(data_dir.join("accounts"));
        let mcp = McpHubManager::new(data_dir.clone())?;
        let output_filter = OutputFilterManager::new(data_dir.clone());
        Ok(Self {
            inner: Arc::new(HostInner {
                data_dir,
                lessons_dir_override,
                flow_downloads_dir_override: RwLock::new(None),
                workspaces: RwLock::new(workspaces),
                policy: Mutex::new(PolicyEngine::new()),
                journal: Mutex::new(journal),
                snapshots,
                history,
                leases: Mutex::new(PathLeaseRegistry::new()),
                worktrees: RwLock::new(HashMap::new()),
                jobs: JobManager::new(),
                failure_tracker: Mutex::new(CommandFailureTracker::new()),
                mcp,
                loopback_mcp: LoopbackMcpManager::new(),
                dock: DockCoordinator::new(),
                flow: FlowSubsystem::new(),
                browser: BrowserCoordinator::new(),
                output_filter,
                search_index: WorkspaceIndexManager::new(),
                sessions: RwLock::new(HashMap::new()),
                verification: Mutex::new(crate::verification::VerificationTracker::default()),
                started_at_ms: now_ms(),
            }),
        })
    }

    pub(crate) fn effective_lessons_dir(&self) -> Option<PathBuf> {
        resolve_lessons_dir(self.inner.lessons_dir_override.as_deref(), None).ok()
    }

    pub fn flow(&self) -> &FlowSubsystem {
        &self.inner.flow
    }

    pub fn browser(&self) -> &BrowserCoordinator {
        &self.inner.browser
    }

    pub fn attach_outbound_sender(
        &self,
        tx: tokio::sync::mpsc::UnboundedSender<OutboundNativeFrame>,
    ) {
        self.inner.dock.attach_outbound_sender(tx.clone());
        self.inner.flow.attach_outbound_sender(tx.clone());
        self.inner.browser.attach_outbound_sender(tx);
        self.inner.loopback_mcp.sync_daemon_extension_state(true);
    }

    pub fn detach_outbound_sender(&self) {
        self.inner.dock.detach_outbound_sender();
        self.inner.flow.detach_outbound_sender();
        self.inner.browser.detach_outbound_sender();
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
        self.inner.flow.shutdown();
        self.inner.loopback_mcp.shutdown();
        // A browser disconnect is not consent to discard an isolated checkout.
        // The directory remains recoverable with "git worktree list".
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
            "workspace.update_options" => self.handle_workspace_update_options(params),
            "setup.dock_status" => self.handle_setup_dock_status(),
            "setup.install_agent" => self.handle_setup_install_agent(params),
            "setup.init_profile" => self.handle_setup_init_profile(params),
            "setup.pick_host_dir" => self.handle_setup_pick_host_dir().await,
            "setup.set_host_dir" => self.handle_setup_set_host_dir(params),
            "selectors.get_overrides" => {
                let snap = crate::selector_overrides::load_selector_overrides_snapshot(None);
                Ok(serde_json::to_value(snap).unwrap_or_else(|_| json!({})))
            }
            "projects.get" => {
                let srv = self.clone();
                tokio::task::spawn_blocking(move || srv.handle_projects_get())
                    .await
                    .map_err(|e| HostError::unknown_outcome(format!("projects.get panicked: {e}")))?
            }
            "projects.set" => {
                let srv = self.clone();
                let p = params.clone();
                tokio::task::spawn_blocking(move || srv.handle_projects_set(&p))
                    .await
                    .map_err(|e| HostError::unknown_outcome(format!("projects.set panicked: {e}")))?
            }
            "history.put" => {
                let srv = self.clone();
                let p = params.clone();
                tokio::task::spawn_blocking(move || srv.inner.history.put_chunk(&p))
                    .await
                    .map_err(|e| HostError::unknown_outcome(format!("history.put panicked: {e}")))?
            }
            "history.get" => {
                let srv = self.clone();
                let p = params.clone();
                tokio::task::spawn_blocking(move || srv.inner.history.get_chunk(&p))
                    .await
                    .map_err(|e| HostError::unknown_outcome(format!("history.get panicked: {e}")))?
            }
            "history.list" => {
                let srv = self.clone();
                let p = params.clone();
                tokio::task::spawn_blocking(move || srv.inner.history.list(&p))
                    .await
                    .map_err(|e| HostError::unknown_outcome(format!("history.list panicked: {e}")))?
            }
            "history.delete" => {
                let srv = self.clone();
                let p = params.clone();
                tokio::task::spawn_blocking(move || srv.inner.history.delete(&p))
                    .await
                    .map_err(|e| HostError::unknown_outcome(format!("history.delete panicked: {e}")))?
            }
            "history.accounts" => {
                let srv = self.clone();
                tokio::task::spawn_blocking(move || srv.inner.history.list_accounts())
                    .await
                    .map_err(|e| HostError::unknown_outcome(format!("history.accounts panicked: {e}")))?
            }
            "workspace.list_checkpoints" => {
                let srv = self.clone();
                let p = params.clone();
                tokio::task::spawn_blocking(move || srv.handle_list_checkpoints(&p))
                    .await
                    .map_err(|e| HostError::unknown_outcome(format!("list_checkpoints panicked: {e}")))?
            }
            "workspace.restore_checkpoint" => {
                let srv = self.clone();
                let p = params.clone();
                tokio::task::spawn_blocking(move || srv.handle_restore_checkpoint(&p))
                    .await
                    .map_err(|e| HostError::unknown_outcome(format!("restore_checkpoint panicked: {e}")))?
            }
            "workspace.suggest_files" => self.handle_workspace_suggest_files(params).await,
            "workspace.resolve_mentions" => self.handle_workspace_resolve_mentions(params).await,
            "workspace.read_file_chunk" => self.handle_workspace_read_file_chunk(params).await,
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
            "dock.models.result" => self.inner.dock.handle_model_reply(params),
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
            "dock.resume" => self.handle_dock_resume(params),
            "dock.set_rate_limit_policy" => self.handle_dock_set_rate_limit_policy(params),
            "browser.result" => self.inner.browser.handle_extension_result(params),
            m if m.starts_with("flow.") => self.dispatch_flow_rpc(m, params).await,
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
        // Legacy clients and read-only version probes omit this field. A probe
        // must not re-enable an adapter that the extension compiled out.
        if let Some(enabled) = params.get("flowAdapterEnabled") {
            let enabled = enabled.as_bool().ok_or_else(|| {
                HostError::invalid_args("flowAdapterEnabled must be a boolean")
            })?;
            self.inner.flow.orchestrator.set_adapter_enabled(enabled);
        }
        if let Some(enabled) = params.get("browserControlEnabled") {
            let enabled = enabled.as_bool().ok_or_else(|| {
                HostError::invalid_args("browserControlEnabled must be a boolean")
            })?;
            self.inner.browser.set_enabled(enabled);
        }
        let selector_overrides = crate::selector_overrides::load_selector_overrides_snapshot(None);
        let current_exe = std::env::current_exe()
            .ok()
            .map(|p| crate::setup::normalize_manifest_exe_path(&p));
        let host_dir = current_exe
            .as_deref()
            .and_then(|p| p.parent())
            .map(|p| p.to_path_buf());
        let default_host_dir = crate::setup::normalize_manifest_exe_path(&self.inner.data_dir);
        let manifest_path = default_host_dir.join(crate::setup::HOST_MANIFEST_FILENAME);
        let using_default_host_dir = host_dir
            .as_deref()
            .map(|d| crate::setup::same_filesystem_path(d, &default_host_dir))
            .unwrap_or(true);
        Ok(json!({
            "hostName": "com.geminicoding.bridge",
            "hostVersion": HOST_VERSION,
            "buildCommit": option_env!("GCB_BUILD_COMMIT").or(option_env!("GITHUB_SHA")),
            "protocolVersion": PROTOCOL_VERSION,
            "os": std::env::consts::OS,
            "arch": std::env::consts::ARCH,
            "maxFrameBytes": MAX_FRAME_BYTES,
            "privilegeNotice": "以当前用户权限运行（无系统级容器隔离）",
            "hostExePath": current_exe.as_ref().map(|p| p.to_string_lossy().to_string()),
            "hostDir": host_dir.as_ref().map(|p| p.to_string_lossy().to_string()),
            "defaultHostDir": default_host_dir.to_string_lossy().to_string(),
            "manifestPath": manifest_path.to_string_lossy().to_string(),
            "usingDefaultHostDir": using_default_host_dir,
            "outputFilter": self.inner.output_filter.snapshot(),
            "selectorOverrides": selector_overrides,
            "capabilities": [
                "workspace.nativePicker",
                "setup.hostDirSwitch",
                "filesystem.safeRead",
                "filesystem.atomicEdit",
                "filesystem.pathLeases",
                "selectors.hotOverrides",
                "dock.rateLimitGuardrails",
                "dock.pausedNeedsHuman",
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
                "policy.threeTier",
                "lessons.globalCircuitBreaker",
                "workspace.suggestFiles",
                "workspace.mentionHydration",
                "browser.visionControl"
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



    fn handle_output_set_config(&self, params: &Value) -> HostResult<Value> {
        let enable_builtin = params.get("enableBuiltinCompactor").and_then(|v| v.as_bool());
        let enable_rtk = params.get("enableRtk").and_then(|v| v.as_bool());
        let snap = self
            .inner
            .output_filter
            .update_settings(enable_builtin, enable_rtk)?;
        Ok(serde_json::to_value(snap).unwrap_or_else(|_| json!({})))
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
        let include_bootstrap = params
            .get("includeBootstrap")
            .and_then(|v| v.as_bool())
            .unwrap_or(parent_session_id.is_none());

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
        let previous = self
            .inner
            .sessions
            .read()
            .unwrap()
            .get(session_id)
            .filter(|prev| prev.workspace_id == workspace_id)
            .cloned();
        let locked_root = previous.as_ref()
            .and_then(|prev| prev.effective_root.clone())
            .unwrap_or_else(|| canonical_root.clone());

        let session = BoundSession {
            session_id: session_id.to_string(),
            isolated_worktree: self.inner.worktrees.read().unwrap().contains_key(workspace_id),
            parent_session_id,
            workspace_id: workspace_id.to_string(),
            effective_root: Some(locked_root.clone()),
            mode: requested_mode,
            scope_paths,
            bound_at_ms: now_ms(),
            modified_files: previous.as_ref().map(|s| s.modified_files.clone()).unwrap_or_default(),
            last_test_status: previous.map(|s| s.last_test_status).unwrap_or_else(|| "not_run".into()),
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
            out["bootstrap"] = collect_workspace_bootstrap_with_lessons_dir(
                &locked_root,
                &project_name,
                self.inner.lessons_dir_override.as_deref(),
            );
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
            let _ = self
                .inner
                .flow
                .orchestrator
                .pause_if_running_for_session(&sid, "SESSION_CLOSED");
            self.inner.policy.lock().unwrap().revoke_session(&sid);
            self.inner.leases.lock().unwrap().release_session(&sid);
            self.inner.failure_tracker.lock().unwrap().clear_session(&sid);
            self.inner.verification.lock().unwrap().close(&sid);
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
                { "name": "stop_job", "mutating": false, "signature": "stop_job(jobId)" },
                { "name": "lesson_search", "mutating": false, "signature": "lesson_search(query?, id?, command?, tags?, limit=5)" },
                { "name": "lesson_record", "mutating": false, "signature": "lesson_record(title, fingerprints, rootCause, solution, id?, commands?, forbiddenAttempts?, verification?, tags?)" },
                { "name": "flow_inspect", "mutating": false, "signature": "flow_inspect(ensureTabOpen=true, autoDisableAgentMode=true)" },
                { "name": "flow_init_project", "mutating": true, "signature": "flow_init_project(manifest, projectDirName?, overwriteManifest=false)" },
                { "name": "flow_batch_run", "mutating": true, "signature": "flow_batch_run(stage='images'|'videos', projectId?, shotIds?, budget?, dryRun=false, force=false)" },
                { "name": "flow_get_status", "mutating": false, "signature": "flow_get_status(projectId?, projectDir?)" },
                { "name": "flow_assemble_video", "mutating": true, "signature": "flow_assemble_video(projectId?, outputFilename?, ttsVoice?, bgmDuckDb=-16, crossfadeSec=0.35, dryRun=false)" },
                { "name": "browser_list_tabs", "mutating": false, "signature": "browser_list_tabs(urlContains?, includeInternal=false)" },
                { "name": "browser_screenshot", "mutating": false, "signature": "browser_screenshot(tabId?, urlMatch?, selector?, fullPage=false, annotate=false, format='jpeg'|'png', quality=72, maxWidth=1280, savePath?)" },
                { "name": "browser_read_page", "mutating": false, "signature": "browser_read_page(tabId?, urlMatch?, selector?, includeText=true, includeInteractive=true, includeHtml=false, includeConsole=true, maxElements=80, maxTextChars=8000)" },
                { "name": "browser_act", "mutating": true, "signature": "browser_act(action, tabId?, urlMatch?, ref?, selector?, x?, y?, text?, clearFirst?, key?, modifiers?, deltaX?, deltaY?, url?, openNewTab?, waitMs?, timeoutMs?)" },
                { "name": "browser_eval", "mutating": true, "signature": "browser_eval(expression, tabId?, urlMatch?, awaitPromise=true)" }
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
            .check_replay(operation_id, session_id, workspace_id, tool_name, &args_digest)?;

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
            && matches!(
                category,
                ToolCategory::FileMutate
                    | ToolCategory::ShellCommand
                    | ToolCategory::LessonWrite
                    | ToolCategory::FlowMutate
            )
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
            "lesson_record" => {
                self.inner.journal.lock().unwrap().record_prepared(
                    operation_id,
                    session_id,
                    workspace_id,
                    tool_name,
                    &args_digest,
                    HashMap::new(),
                )?;
                Ok(json!({
                    "operationId": operation_id,
                    "tool": tool_name,
                    "requiresApproval": false,
                    "summary": "记录全局经验库 (~/.gcb/lessons)",
                    "expectedHashes": [],
                    "risks": []
                }))
            }
            "flow_init_project" | "flow_batch_run" | "flow_assemble_video" => {
                self.inner.journal.lock().unwrap().record_prepared(
                    operation_id,
                    session_id,
                    workspace_id,
                    tool_name,
                    &args_digest,
                    HashMap::new(),
                )?;
                Ok(Self::preview_flow_mutation(operation_id, mode, tool_name, &args))
            }
            "browser_act" | "browser_eval" => {
                self.inner.journal.lock().unwrap().record_prepared(
                    operation_id,
                    session_id,
                    workspace_id,
                    tool_name,
                    &args_digest,
                    HashMap::new(),
                )?;
                Ok(preview_browser_mutation(operation_id, mode, tool_name, &args))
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
        let operation_id = required_str(params, "operationId")?;
        let tool_name = required_str(params, "name")?;
        let args = params.get("args").cloned().unwrap_or_else(|| json!({}));
        let started = std::time::Instant::now();
        let summary = summarize_tool_call_for_stream(tool_name, &args);
        self.inner.dock.emit_tool_start(
            session_id,
            operation_id,
            tool_name,
            summary.clone(),
            Some(compact_tool_args_preview(&args)),
        );
        let outcome = self.handle_tool_call_inner(params).await;
        let elapsed_ms = started.elapsed().as_millis() as u64;
        match &outcome {
            Ok(val) => {
                if matches!(tool_name, "edit_files" | "write_file") {
                    if let Some(files) = val.get("files").and_then(|v| v.as_array()) {
                        for f in files {
                            if let Some(p) = f.get("path").and_then(|v| v.as_str()) {
                                let act = f
                                    .get("appliedStrategy")
                                    .or_else(|| f.get("status"))
                                    .and_then(|v| v.as_str())
                                    .unwrap_or("modified");
                                self.inner.dock.emit_file_changed(session_id, p, act);
                            }
                        }
                    }
                }
                self.inner.dock.emit_tool_end(
                    session_id,
                    operation_id,
                    tool_name,
                    true,
                    elapsed_ms,
                    summary,
                );
            }
            Err(err) => {
                self.inner.dock.emit_tool_end(
                    session_id,
                    operation_id,
                    tool_name,
                    false,
                    elapsed_ms,
                    format!("{summary}: {}", err.message),
                );
            }
        }
        outcome
    }

    async fn handle_tool_call_inner(&self, params: &Value) -> HostResult<Value> {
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
            .check_replay(operation_id, session_id, workspace_id, tool_name, &args_digest)?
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
                let lessons_ovr = self.inner.lessons_dir_override.clone();
                tokio::task::spawn_blocking(move || match tool_owned.as_str() {
                    "project_info" => execute_project_info(&root_owned, &project_owned),
                    "list_files" => execute_list_files_with_index(&root_owned, &args_owned, Some(&index_mgr)),
                    "search" => execute_search_with_index(&root_owned, &args_owned, Some(&index_mgr)),
                    "lesson_search" => execute_lesson_search(lessons_ovr.as_deref(), None, &args_owned),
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
                    Ok(outcome) if outcome.is_error => {
                        let err = HostError::new(
                            crate::error::ErrorCode::McpToolError,
                            outcome.payload.get("text").and_then(Value::as_str)
                                .filter(|s| !s.trim().is_empty()).unwrap_or("MCP tool reported an error"),
                            false,
                        ).with_details(outcome.payload);
                        self.inner.journal.lock().unwrap().record_failed(operation_id, err.clone())?;
                        Err(err)
                    }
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
            ToolCategory::LessonWrite => {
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
                let lessons_ovr = self.inner.lessons_dir_override.clone();
                let args_owned = args.clone();
                let sess_owned = session_id.to_string();
                let outcome = tokio::task::spawn_blocking(move || {
                    execute_lesson_record(
                        lessons_ovr.as_deref(),
                        None,
                        &args_owned,
                        Some(&sess_owned),
                    )
                })
                .await
                .map_err(|e| HostError::invalid_protocol(format!("Lesson worker panicked: {e}")))?;

                match outcome {
                    Ok(res_val) => {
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
            ToolCategory::FlowRead => self.execute_flow_read(&root, tool_name, &args).await,
            ToolCategory::BrowserRead => {
                let wants_save = tool_name == "browser_screenshot"
                    && args
                        .get("savePath")
                        .or_else(|| args.get("save_path"))
                        .and_then(Value::as_str)
                        .is_some_and(|s| !s.trim().is_empty());
                if wants_save && mode == PermissionMode::Ask {
                    return Err(HostError::permission_denied(
                        "Saving screenshots to workspace via 'savePath' is forbidden in 'Ask' mode",
                    ));
                }
                self.inner
                    .browser
                    .execute_tool(tool_name, &args, Some(&root))
                    .await
            }
            ToolCategory::BrowserMutate => {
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
                let outcome = self
                    .inner
                    .browser
                    .execute_tool(tool_name, &args, Some(&root))
                    .await;
                match outcome {
                    Ok(res_val) => {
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
            ToolCategory::FlowMutate => {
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
                let flow_outcome = self
                    .execute_flow_mutation(&root, session_id, tool_name, &args)
                    .await;
                match flow_outcome {
                    Ok(res_val) => {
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
            ToolCategory::JobControl => {
                let mut request = args;
                required_str(&request, "jobId")?;
                request["sessionId"] = json!(session_id);
                request["workspaceId"] = json!(workspace_id);
                match tool_name {
                    "poll_job" => self.handle_job_poll(&request).await,
                    "stop_job" => self.handle_job_stop(&request).await,
                    _ => Err(HostError::tool_not_found(format!("Unknown tool '{tool_name}'"))),
                }
            }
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

                let task = sess.task_id();
                let verify_requested = verify_spec_and_rollback.is_some();
                match self.inner.snapshots.commit_tracked(
                    task, session_id, workspace_id, operation_id, &root, &prepared_edits,
                    |cp| self.inner.journal.lock().unwrap()
                        .link_edit(operation_id, task, cp, verify_requested),
                ) {
                    Ok((mut res_val, mut after_hashes)) => {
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

                        self.inner.verification.lock().unwrap().changed(task, &root);
                        let mut rolled_back = false;

                        if let Some((mut verify_spec, rollback_on_fail)) = verify_spec_and_rollback {
                            // Inline verification must not roll back on the short UI wait threshold.
                            verify_spec.wait_ms = verify_spec.timeout_ms.unwrap_or(DEFAULT_COMMAND_TIMEOUT_MS);
                            let attempt = self.inner.verification.lock().unwrap().start(task, &root, &verify_spec);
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
                                    self.inner.verification.lock().unwrap().note(attempt, &verify_res);
                                    let exit_code =
                                        verify_res.get("exitCode").and_then(|v| v.as_i64());
                                    let passed = exit_code == Some(0);
                                    let verify_lbl = verify_res
                                        .get("command")
                                        .and_then(Value::as_str)
                                        .unwrap_or("verify")
                                        .to_string();
                                    let lessons_dir = self.effective_lessons_dir();
                                    let mut verify_obj = {
                                        let mut tracker =
                                            self.inner.failure_tracker.lock().unwrap();
                                        enrich_command_output_with_lessons(
                                            &mut tracker,
                                            lessons_dir.as_deref(),
                                            session_id,
                                            &verify_lbl,
                                            verify_res,
                                        )
                                    };
                                    verify_obj["passed"] = json!(passed);
                                    res_val["verify"] = verify_obj;
                                }
                                Err(verr) => {
                                    res_val["verify"] = json!({
                                        "ok": false,
                                        "passed": false,
                                        "error": verr.message
                                    });
                                }
                            }
                            if rollback_on_fail
                                && res_val["verify"]["passed"] == false
                                && res_val["verify"]["running"] != true
                            {
                                let cp = res_val["checkpointId"].as_str().ok_or_else(|| {
                                    HostError::unknown_outcome("Missing checkpoint after edit")
                                })?.to_owned();
                                match self.inner.snapshots.restore_checkpoint(task, &cp, &root) {
                                    Ok(restored) => {
                                        rolled_back = true;
                                        res_val["rolledBack"] = json!(true);
                                        res_val["restoredFiles"] = json!(restored);
                                    }
                                    Err(mut err) => {
                                        self.inner.search_index.invalidate(&root);
                                        let mut tracker = self.inner.verification.lock().unwrap();
                                        tracker.changed(task, &root);
                                        self.sync_test_status(&sess, tracker.status(task), &mut res_val);
                                        drop(tracker);
                                        let mut details = err.details.take().unwrap_or_else(|| json!({}));
                                        details["checkpointId"] = res_val["checkpointId"].clone();
                                        details["verify"] = res_val["verify"].clone();
                                        details["rolledBack"] = json!(false);
                                        details["testStatus"] = res_val["testStatus"].clone();
                                        details["editedPaths"] = json!(after_hashes.keys().collect::<Vec<_>>());
                                        err.message = format!("Verification failed and rollback was blocked ({}): {}", cp, err.message);
                                        err.retryable = false;
                                        err.details = Some(details);
                                        self.inner.journal.lock().unwrap().record_failed(operation_id, err.clone())?;
                                        return Err(err);
                                    }
                                }
                            }
                        }
                        {
                            let mut tracker = self.inner.verification.lock().unwrap();
                            if rolled_back {
                                tracker.changed(task, &root);
                            }
                            let final_test_status = tracker.status(task).unwrap_or("pending_retest").to_owned();
                            res_val["testStatus"] = json!(final_test_status);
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
                            if task != session_id {
                                if let Some(parent_mut) = sessions.get_mut(task) {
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
                        if rolled_back {
                            self.inner.search_index.invalidate(&root);
                            res_val["files"] = json!([]);
                            after_hashes = prepared_edits.iter().filter_map(|pe| {
                                pe.before_bytes.as_ref().map(|bytes| (pe.relative_path.clone(), compute_sha256_prefixed(bytes)))
                            }).collect();
                        }
                        if !rolled_back && !preview.diff.is_empty() {
                            res_val["uiDiff"] =
                                json!(truncate_ui_diff(&preview.diff, MAX_UI_DIFF_BYTES));
                        }
                        self.inner.journal.lock().unwrap().record_succeeded(
                            operation_id,
                            after_hashes,
                            res_val.clone(),
                        )?;
                        Ok(res_val)
                    }
                    Err(mut err) => {
                        self.inner.search_index.invalidate(&root);
                        let uncertain = err.code == crate::error::ErrorCode::UnknownOutcome;
                        if uncertain {
                            let mut details = err.details.take().unwrap_or_else(|| json!({}));
                            let mut tracker = self.inner.verification.lock().unwrap();
                            tracker.changed(task, &root);
                            self.sync_test_status(&sess, tracker.status(task), &mut details);
                            err.details = Some(details);
                        }
                        let mut journal = self.inner.journal.lock().unwrap();
                        if uncertain {
                            journal.record_unknown(operation_id, err.clone())?;
                        } else {
                            journal.record_failed(operation_id, err.clone())?;
                        }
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
                let task = sess.task_id();
                let attempt = self.inner.verification.lock().unwrap().start(task, &root, &spec);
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
                    Ok(mut res_val) => {
                        let running = res_val
                            .get("running")
                            .and_then(|v| v.as_bool())
                            .unwrap_or(false);
                        if !running {
                            self.inner.search_index.invalidate(&root);
                            let lessons_dir = self.effective_lessons_dir();
                            let mut tracker = self.inner.failure_tracker.lock().unwrap();
                            res_val = enrich_command_output_with_lessons(
                                &mut tracker,
                                lessons_dir.as_deref(),
                                session_id,
                                &spec.label,
                                res_val,
                            );
                        }
                        {
                            let mut tracker = self.inner.verification.lock().unwrap();
                            tracker.note(attempt, &res_val);
                            self.sync_test_status(&sess, tracker.status(task), &mut res_val);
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

    fn sync_test_status(&self, session: &BoundSession, status: Option<&str>, result: &mut Value) {
        let Some(status) = status else { return };
        result["testStatus"] = json!(status);
        let mut sessions = self.inner.sessions.write().unwrap();
        for entry in sessions.values_mut().filter(|s| s.task_id() == session.task_id()) {
            entry.last_test_status = status.to_owned();
        }
    }

    async fn handle_job_poll(&self, params: &Value) -> HostResult<Value> {
        let session_id = required_str(params, "sessionId")?;
        let workspace_id = required_str(params, "workspaceId")?;
        let job_id = required_str(params, "jobId")?;
        let (session, _, _) = self.verify_bound_session(session_id, workspace_id)?;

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

        let mut res = self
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
            let cmd_lbl = res
                .get("command")
                .and_then(Value::as_str)
                .unwrap_or("job")
                .to_string();
            let lessons_dir = self.effective_lessons_dir();
            {
                let mut tracker = self.inner.failure_tracker.lock().unwrap();
                res = enrich_command_output_with_lessons(
                    &mut tracker,
                    lessons_dir.as_deref(),
                    session_id,
                    &cmd_lbl,
                    res,
                );
            }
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
            let task = session.task_id();
            let mut tracker = self.inner.verification.lock().unwrap();
            tracker.poll(job_id, &res);
            self.sync_test_status(&session, tracker.status(task), &mut res);
        }

        Ok(res)
    }

    async fn handle_job_stop(&self, params: &Value) -> HostResult<Value> {
        let session_id = required_str(params, "sessionId")?;
        let workspace_id = required_str(params, "workspaceId")?;
        let job_id = required_str(params, "jobId")?;
        let _ = self.verify_bound_session(session_id, workspace_id)?;
        let result = self.inner
            .jobs
            .stop_job(session_id, workspace_id, job_id)
            .await?;
        self.inner.verification.lock().unwrap().cancel(job_id);
        Ok(result)
    }
}

fn intersect_permission_mode(parent: PermissionMode, requested: PermissionMode) -> PermissionMode {
    match (parent, requested) {
        (PermissionMode::Ask, _) | (_, PermissionMode::Ask) => PermissionMode::Ask,
        (PermissionMode::Edit, _) | (_, PermissionMode::Edit) => PermissionMode::Edit,
        (PermissionMode::Agent, PermissionMode::Agent) => PermissionMode::Agent,
    }
}

fn summarize_tool_call_for_stream(tool: &str, args: &Value) -> String {
    match tool {
        "read_files" => {
            let count = args
                .get("files")
                .and_then(Value::as_array)
                .map(|a| a.len())
                .or_else(|| args.get("paths").and_then(Value::as_array).map(|a| a.len()))
                .unwrap_or(1);
            format!("read_files ({count})")
        }
        "edit_files" => {
            let count = args
                .get("edits")
                .and_then(Value::as_array)
                .map(|a| a.len())
                .unwrap_or(1);
            format!("edit_files ({count})")
        }
        "write_file" => {
            let p = args.get("path").and_then(Value::as_str).unwrap_or("file");
            format!("write_file {p}")
        }
        "run_command" | "start_job" => {
            let prog = args
                .get("program")
                .or_else(|| args.get("shell"))
                .and_then(Value::as_str)
                .unwrap_or(tool);
            format!("{tool} ({prog})")
        }
        "search" => {
            let q = args.get("query").and_then(Value::as_str).unwrap_or("");
            let short: String = q.chars().take(48).collect();
            format!("search \"{short}\"")
        }
        _ => tool.to_string(),
    }
}

fn compact_tool_args_preview(args: &Value) -> Value {
    let s = serde_json::to_string(args).unwrap_or_else(|_| "{}".to_string());
    if s.len() <= 512 {
        return args.clone();
    }
    let mut cut = 512;
    while cut > 0 && !s.is_char_boundary(cut) {
        cut -= 1;
    }
    json!({ "preview": format!("{}...", &s[..cut]) })
}

fn required_str<'a>(obj: &'a Value, key: &str) -> HostResult<&'a str> {
    obj.get(key)
        .and_then(|v| v.as_str())
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| HostError::invalid_args(format!("Missing required string parameter '{key}'")))
}

const MAX_UI_DIFF_BYTES: usize = 16_384;

fn truncate_ui_diff(diff: &str, max_bytes: usize) -> String {
    if diff.len() <= max_bytes {
        return diff.to_string();
    }
    let mut cut = max_bytes;
    while cut > 0 && !diff.is_char_boundary(cut) {
        cut -= 1;
    }
    let mut out = diff[..cut].to_string();
    out.push_str("\n... (diff truncated)");
    out
}

#[path = "rpc_dock.rs"]
mod rpc_dock;

#[path = "rpc_flow.rs"]
mod rpc_flow;

#[path = "rpc_hub_worktree.rs"]
mod rpc_hub_worktree;

#[path = "rpc_suggest.rs"]
mod rpc_suggest;
