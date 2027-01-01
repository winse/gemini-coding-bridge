use super::events::{DockEventBus, DockStreamEvent, SequencedDockEvent};
use super::mailbox::{MailboxPollState, TaskMailbox};
use super::session_store::{DockSessionStore, PersistedDockSession};
use super::WebModelSelection;
use crate::error::{ErrorCode, HostError, HostResult};
use crate::policy::{
    normalize_dock_platform_key, DockGuardrailReservation, DockRateLimitGuard, DockRateLimitPolicy,
};
use crate::transport::{HostCommandFrame, OutboundNativeFrame};
use crate::workspace::now_ms;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::sync::{mpsc, Notify, OwnedSemaphorePermit, Semaphore};
use uuid::Uuid;

pub const DEFAULT_DOCK_TIMEOUT_SEC: u64 = 900;
/// Floor for caller-supplied `timeout_sec`. A browser worker tab needs time to boot, let the web
/// model think, and run at least one local tool round; callers (LLM agents) frequently pass tiny
/// values like 60s, which deterministically cancels the task mid-thought.
pub const MIN_DOCK_TIMEOUT_SEC: u64 = 180;
pub const MAX_DOCK_TIMEOUT_SEC: u64 = 3600;

/// Normalizes a caller-supplied Dock timeout into `[MIN_DOCK_TIMEOUT_SEC, MAX_DOCK_TIMEOUT_SEC]`.
pub fn normalize_dock_timeout_sec(requested: Option<u64>) -> u64 {
    requested
        .unwrap_or(DEFAULT_DOCK_TIMEOUT_SEC)
        .clamp(MIN_DOCK_TIMEOUT_SEC, MAX_DOCK_TIMEOUT_SEC)
}
const MAX_RECENT_TASKS: usize = 50;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum DockTaskState {
    Queued,
    BootingTab,
    Thinking,
    RunningTools,
    WritingResult,
    PausedNeedsHuman,
    Completed,
    Failed,
    Cancelled,
    Timeout,
}

impl DockTaskState {
    pub fn is_terminal(&self) -> bool {
        matches!(
            self,
            Self::Completed | Self::Failed | Self::Cancelled | Self::Timeout
        )
    }

    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Queued => "queued",
            Self::BootingTab => "booting_tab",
            Self::Thinking => "thinking",
            Self::RunningTools => "running_tools",
            Self::WritingResult => "writing_result",
            Self::PausedNeedsHuman => "paused_needs_human",
            Self::Completed => "completed",
            Self::Failed => "failed",
            Self::Cancelled => "cancelled",
            Self::Timeout => "timeout",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DockTaskSnapshot {
    pub task_id: String,
    pub conv_id: String,
    pub session_id: String,
    pub workspace_id: String,
    pub workspace_root: String,
    pub effective_root: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub worktree_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub worktree_workspace_id: Option<String>,
    pub caller_agent: String,
    pub target: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub platform: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tab_id: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model_selection: Option<WebModelSelection>,
    pub mode: String,
    pub state: DockTaskState,
    pub round: u32,
    pub followup_turn: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub thinking_summary: Option<String>,
    pub tool_calls_count: u32,
    pub brief_rel_path: String,
    pub result_rel_path: String,
    pub result_path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub final_reply: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub needs_human_kind: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub needs_human_hint: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rate_limit_warning: Option<String>,
    pub changed_files: Vec<String>,
    pub workspace_outside_client_roots: bool,
    pub created_at_ms: u64,
    pub updated_at_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DockPoolSlotInfo {
    pub tab_id: i64,
    pub conv_id: String,
    pub session_id: String,
    pub platform: String,
    pub workspace_root: String,
    pub state: String,
    pub turns_used: u32,
    pub last_active_at_ms: u64,
}

struct ActiveTaskEntry {
    snapshot: DockTaskSnapshot,
    workspace_root_buf: PathBuf,
    effective_root_buf: PathBuf,
    worktree_buf: Option<PathBuf>,
    mailbox: TaskMailbox,
    notify: Arc<Notify>,
    agent_finished_signal: bool,
}

struct CoordinatorState {
    outbound_tx: Option<mpsc::UnboundedSender<OutboundNativeFrame>>,
    tasks_by_id: HashMap<String, ActiveTaskEntry>,
    task_id_by_conv: HashMap<String, String>,
    task_id_by_session: HashMap<String, String>,
    recent_tasks: VecDeque<DockTaskSnapshot>,
    pool_slots: Vec<DockPoolSlotInfo>,
    rate_limit: DockRateLimitGuard,
    platform_semaphores: HashMap<String, Arc<Semaphore>>,
}

#[derive(Clone)]
pub struct DockCoordinator {
    state: Arc<Mutex<CoordinatorState>>,
    model_replies: tokio::sync::broadcast::Sender<Value>,
    events: DockEventBus,
    session_store: DockSessionStore,
}

pub struct DockPlatformGuardLease {
    pub reservation: DockGuardrailReservation,
    _permit: OwnedSemaphorePermit,
}

pub struct RegisterDockTaskInput {
    pub task_id: String,
    pub conv_id: String,
    pub session_id: String,
    pub workspace_id: String,
    pub workspace_root: PathBuf,
    pub effective_root: PathBuf,
    pub worktree_path: Option<PathBuf>,
    pub worktree_workspace_id: Option<String>,
    pub caller_agent: String,
    pub target: String,
    pub model: Option<String>,
    pub model_selection: Option<WebModelSelection>,
    pub mode: String,
    pub auto_approve_safe_edits: Option<bool>,
    pub timeout_sec: u64,
    pub workspace_outside_client_roots: bool,
    pub rate_limit_warning: Option<String>,
    pub mailbox: TaskMailbox,
}

impl DockCoordinator {
    pub fn new() -> Self {
        Self {
            state: Arc::new(Mutex::new(CoordinatorState {
                outbound_tx: None,
                tasks_by_id: HashMap::new(),
                task_id_by_conv: HashMap::new(),
                task_id_by_session: HashMap::new(),
                recent_tasks: VecDeque::new(),
                pool_slots: Vec::new(),
                rate_limit: DockRateLimitGuard::default(),
                platform_semaphores: HashMap::new(),
            })),
            events: DockEventBus::new(),
            model_replies: tokio::sync::broadcast::channel(32).0,
            session_store: DockSessionStore::new(),
        }
    }

    pub fn events(&self) -> &DockEventBus {
        &self.events
    }

    pub fn session_store(&self) -> &DockSessionStore {
        &self.session_store
    }

    pub fn lookup_task_by_session(&self, session_id: &str) -> Option<(String, String)> {
        let guard = self.state.lock().unwrap();
        let task_id = guard.task_id_by_session.get(session_id)?;
        let entry = guard.tasks_by_id.get(task_id)?;
        Some((entry.snapshot.task_id.clone(), entry.snapshot.conv_id.clone()))
    }

    pub fn emit_tool_start(
        &self,
        session_id: &str,
        operation_id: &str,
        tool: &str,
        summary: String,
        args_preview: Option<Value>,
    ) {
        if let Some((task_id, conv_id)) = self.lookup_task_by_session(session_id) {
            self.events.publish(DockStreamEvent::ToolStart {
                task_id,
                conv_id,
                operation_id: operation_id.to_string(),
                tool: tool.to_string(),
                summary,
                args_preview,
                timestamp_ms: now_ms(),
            });
        }
    }

    pub fn emit_tool_end(
        &self,
        session_id: &str,
        operation_id: &str,
        tool: &str,
        ok: bool,
        duration_ms: u64,
        summary: String,
    ) {
        if let Some((task_id, conv_id)) = self.lookup_task_by_session(session_id) {
            self.events.publish(DockStreamEvent::ToolEnd {
                task_id,
                conv_id,
                operation_id: operation_id.to_string(),
                tool: tool.to_string(),
                ok,
                duration_ms,
                summary,
                timestamp_ms: now_ms(),
            });
        }
    }

    pub fn emit_file_changed(&self, session_id: &str, path: &str, action: &str) {
        if let Some((task_id, conv_id)) = self.lookup_task_by_session(session_id) {
            self.events.publish(DockStreamEvent::FileChanged {
                task_id,
                conv_id,
                path: path.to_string(),
                action: action.to_string(),
                timestamp_ms: now_ms(),
            });
        }
    }

    pub fn subscribe_task_events(
        &self,
        task_id_or_conv: &str,
        after_seq: u64,
    ) -> HostResult<(String, Vec<SequencedDockEvent>, tokio::sync::broadcast::Receiver<SequencedDockEvent>)> {
        let task_id = {
            let guard = self.state.lock().unwrap();
            if guard.tasks_by_id.contains_key(task_id_or_conv) {
                task_id_or_conv.to_string()
            } else if let Some(tid) = guard.task_id_by_conv.get(task_id_or_conv) {
                tid.clone()
            } else {
                task_id_or_conv.to_string()
            }
        };
        let (backlog, rx) = self.events.subscribe(&task_id, after_seq);
        Ok((task_id, backlog, rx))
    }

    fn persist_snapshot(&self, snap: &DockTaskSnapshot, tab_url: Option<String>) {
        let previous = self.session_store.get(&snap.conv_id);
        let prev_url = previous.as_ref().and_then(|s| s.tab_url.clone());
        self.session_store.upsert(PersistedDockSession {
            conv_id: snap.conv_id.clone(),
            task_id: snap.task_id.clone(),
            session_id: snap.session_id.clone(),
            workspace_id: snap.workspace_id.clone(),
            workspace_root: snap.workspace_root.clone(),
            effective_root: snap.effective_root.clone(),
            worktree_path: snap.worktree_path.clone(),
            target: snap.target.clone(),
            platform: snap.platform.clone(),
            model: snap.model.clone(),
            model_selection: snap.model_selection.clone(),
            mode: snap.mode.clone(),
            tab_id: snap.tab_id,
            tab_url: tab_url.or(prev_url),
            caller_agent: snap.caller_agent.clone(),
            acp_session_id: previous.as_ref().and_then(|s| s.acp_session_id.clone()),
            acp_client_name: previous.as_ref().and_then(|s| s.acp_client_name.clone()),
            last_state: snap.state.as_str().to_string(),
            followup_turn: snap.followup_turn,
            created_at_ms: snap.created_at_ms,
            updated_at_ms: snap.updated_at_ms,
        });
    }

    pub fn rate_limit_policy(&self) -> DockRateLimitPolicy {
        self.state.lock().unwrap().rate_limit.policy()
    }

    pub fn set_rate_limit_policy(&self, policy: DockRateLimitPolicy) -> DockRateLimitPolicy {
        let mut guard = self.state.lock().unwrap();
        guard.rate_limit.set_policy(policy);
        // Reset per-platform semaphores so new dispatches pick up the updated concurrency limit.
        guard.platform_semaphores.clear();
        guard.rate_limit.policy()
    }

    /// Acquires a per-platform concurrency permit (`max_concurrent_per_platform`, default 1) and
    /// applies jittered same-platform cooldown pacing before dispatching to the browser worker tab.
    pub async fn acquire_platform_dispatch_guard(
        &self,
        raw_target: &str,
    ) -> HostResult<DockPlatformGuardLease> {
        let platform_key = normalize_dock_platform_key(raw_target);
        let semaphore = {
            let mut guard = self.state.lock().unwrap();
            let max_conc = guard.rate_limit.policy().max_concurrent_per_platform.max(1);
            guard
                .platform_semaphores
                .entry(platform_key.clone())
                .or_insert_with(|| Arc::new(Semaphore::new(max_conc)))
                .clone()
        };

        let permit = semaphore.acquire_owned().await.map_err(|_| {
            HostError::unknown_outcome("Dock platform concurrency semaphore closed unexpectedly")
        })?;

        let reservation = {
            let mut guard = self.state.lock().unwrap();
            guard.rate_limit.reserve_dispatch(&platform_key, now_ms())
        };

        if reservation.cooldown_wait_ms > 0 {
            tokio::time::sleep(Duration::from_millis(reservation.cooldown_wait_ms)).await;
        }

        Ok(DockPlatformGuardLease {
            reservation,
            _permit: permit,
        })
    }

    pub fn attach_outbound_sender(&self, tx: mpsc::UnboundedSender<OutboundNativeFrame>) {
        self.state.lock().unwrap().outbound_tx = Some(tx);
    }

    pub fn detach_outbound_sender(&self) {
        self.state.lock().unwrap().outbound_tx = None;
    }

    pub fn is_extension_connected(&self) -> bool {
        self.state
            .lock()
            .unwrap()
            .outbound_tx
            .as_ref()
            .map(|tx| !tx.is_closed())
            .unwrap_or(false)
    }

    pub fn send_host_command(&self, method: &str, params: Value) -> HostResult<String> {
        let tx = self
            .state
            .lock()
            .unwrap()
            .outbound_tx
            .clone()
            .filter(|tx| !tx.is_closed())
            .ok_or_else(|| {
                HostError::new(
                    ErrorCode::HostUnavailable,
                    "GCB_BROWSER_OFFLINE: Chrome extension Native Messaging channel is not connected; keep Chrome with Gemini Coding Bridge open.",
                    true,
                )
            })?;

        let cmd_id = format!("dock_cmd_{}", &Uuid::new_v4().simple().to_string()[..16]);
        let frame = HostCommandFrame::new(cmd_id.clone(), method, params);
        tx.send(OutboundNativeFrame::Command(frame)).map_err(|_| {
            HostError::new(
                ErrorCode::HostUnavailable,
                "GCB_BROWSER_OFFLINE: Failed sending host_command to Chrome extension (channel closed).",
                true,
            )
        })?;
        Ok(cmd_id)
    }

    pub fn handle_model_reply(&self, params: &Value) -> HostResult<Value> {
        let _ = self.model_replies.send(params.clone());
        Ok(json!({}))
    }

    pub async fn request_models(&self, probe_only: bool) -> HostResult<Value> {
        // Subscribe before writing the frame. A late reply cannot satisfy a newer request.
        let mut replies = self.model_replies.subscribe();
        let id = self.send_host_command("dock.models", json!({ "probeOnly": probe_only }))?;
        let deadline = Duration::from_secs(if probe_only { 2 } else { 6 });
        tokio::time::timeout(deadline, async {
            while let Ok(reply) = replies.recv().await {
                if reply["cmdId"] == id {
                    return Some(reply["catalog"].clone());
                }
            }
            None
        }).await.ok().flatten().ok_or_else(|| HostError::new(
            ErrorCode::HostUnavailable, "Gemini model picker unavailable in connected extension", true,
        ))
    }

    pub fn register_and_dispatch(
        &self,
        input: RegisterDockTaskInput,
    ) -> HostResult<(Arc<Notify>, String)> {
        let now = now_ms();
        let notify = Arc::new(Notify::new());
        let trigger_prompt = input.mailbox.build_short_trigger_prompt(&input.effective_root);

        let snap = DockTaskSnapshot {
            task_id: input.task_id.clone(),
            conv_id: input.conv_id.clone(),
            session_id: input.session_id.clone(),
            workspace_id: input.workspace_id.clone(),
            workspace_root: input.workspace_root.to_string_lossy().into_owned(),
            effective_root: input.effective_root.to_string_lossy().into_owned(),
            worktree_path: input
                .worktree_path
                .as_ref()
                .map(|p| p.to_string_lossy().into_owned()),
            worktree_workspace_id: input.worktree_workspace_id.clone(),
            caller_agent: input.caller_agent.clone(),
            target: input.target.clone(),
            platform: None,
            tab_id: None,
            model: input.model.clone(),
            model_selection: input.model_selection.clone(),
            mode: input.mode.clone(),
            state: DockTaskState::Queued,
            round: 0,
            followup_turn: 1,
            thinking_summary: None,
            tool_calls_count: 0,
            brief_rel_path: input.mailbox.brief_rel_path.clone(),
            result_rel_path: input.mailbox.result_rel_path.clone(),
            result_path: input.mailbox.result_path.to_string_lossy().into_owned(),
            final_reply: None,
            error_reason: None,
            needs_human_kind: None,
            needs_human_hint: None,
            rate_limit_warning: input.rate_limit_warning,
            changed_files: Vec::new(),
            workspace_outside_client_roots: input.workspace_outside_client_roots,
            created_at_ms: now,
            updated_at_ms: now,
        };

        let cmd_params = json!({
            "taskId": input.task_id,
            "convId": input.conv_id,
            "sessionId": input.session_id,
            "workspaceId": input.workspace_id,
            "workspaceRoot": snap.workspace_root,
            "effectiveRoot": snap.effective_root,
            "worktreePath": snap.worktree_path,
            "briefRelPath": snap.brief_rel_path,
            "resultRelPath": snap.result_rel_path,
            "triggerPrompt": trigger_prompt,
            "callerAgent": input.caller_agent,
            "target": input.target,
            "model": input.model,
            "modelSelection": input.model_selection,
            "mode": input.mode,
            "autoApproveSafeEdits": input.auto_approve_safe_edits,
            "timeoutSec": input.timeout_sec
        });

        let snap_for_persist = snap.clone();
        {
            let mut guard = self.state.lock().unwrap();
            guard
                .task_id_by_conv
                .insert(input.conv_id.clone(), input.task_id.clone());
            guard
                .task_id_by_session
                .insert(input.session_id.clone(), input.task_id.clone());
            guard.tasks_by_id.insert(
                input.task_id.clone(),
                ActiveTaskEntry {
                    snapshot: snap,
                    workspace_root_buf: input.workspace_root,
                    effective_root_buf: input.effective_root,
                    worktree_buf: input.worktree_path,
                    mailbox: input.mailbox,
                    notify: notify.clone(),
                    agent_finished_signal: false,
                },
            );
        }

        match self.send_host_command("dock.dispatch", cmd_params) {
            Ok(cmd_id) => {
                self.persist_snapshot(&snap_for_persist, None);
                self.events.publish(DockStreamEvent::SessionStarted {
                    task_id: snap_for_persist.task_id.clone(),
                    conv_id: snap_for_persist.conv_id.clone(),
                    session_id: snap_for_persist.session_id.clone(),
                    workspace_root: snap_for_persist.workspace_root.clone(),
                    effective_root: snap_for_persist.effective_root.clone(),
                    target: snap_for_persist.target.clone(),
                    model: snap_for_persist.model.clone(),
                    mode: snap_for_persist.mode.clone(),
                    timestamp_ms: now_ms(),
                });
                Ok((notify, cmd_id))
            }
            Err(err) => {
                let mut guard = self.state.lock().unwrap();
                guard.tasks_by_id.remove(&input.task_id);
                guard.task_id_by_conv.remove(&input.conv_id);
                guard.task_id_by_session.remove(&input.session_id);
                Err(err)
            }
        }
    }

    pub fn lookup_conv_binding(
        &self,
        conv_id: &str,
    ) -> Option<(String, String, String, PathBuf, PathBuf, Option<PathBuf>, u32)> {
        let guard = self.state.lock().unwrap();
        let task_id = guard.task_id_by_conv.get(conv_id)?;
        let entry = guard.tasks_by_id.get(task_id)?;
        Some((
            entry.snapshot.task_id.clone(),
            entry.snapshot.session_id.clone(),
            entry.snapshot.workspace_id.clone(),
            entry.workspace_root_buf.clone(),
            entry.effective_root_buf.clone(),
            entry.worktree_buf.clone(),
            entry.snapshot.followup_turn,
        ))
    }

    pub fn dispatch_followup(
        &self,
        conv_id: &str,
        mailbox: TaskMailbox,
        timeout_sec: u64,
        model_override: Option<(Option<String>, Option<WebModelSelection>)>,
    ) -> HostResult<(String, Arc<Notify>, String)> {
        let (task_id, notify, cmd_params) = {
            let mut guard = self.state.lock().unwrap();
            let task_id = guard
                .task_id_by_conv
                .get(conv_id)
                .cloned()
                .ok_or_else(|| {
                    HostError::invalid_args(format!("Unknown Dock conv_id '{conv_id}'"))
                })?;
            let entry = guard.tasks_by_id.get_mut(&task_id).ok_or_else(|| {
                HostError::invalid_args(format!("Dock task '{task_id}' is no longer available"))
            })?;

            if let Some((model, selection)) = model_override {
                if selection.is_some() && normalize_dock_platform_key(&entry.snapshot.target) != "gemini" {
                    return Err(HostError::invalid_args("Cannot use Gemini selection on another channel"));
                }
                entry.snapshot.model = model;
                entry.snapshot.model_selection = selection;
            }
            let next_turn = entry.snapshot.followup_turn + 1;
            let trigger_prompt = mailbox.build_short_trigger_prompt(&entry.effective_root_buf);

            entry.snapshot.followup_turn = next_turn;
            entry.snapshot.state = DockTaskState::Thinking;
            entry.snapshot.brief_rel_path = mailbox.brief_rel_path.clone();
            entry.snapshot.result_rel_path = mailbox.result_rel_path.clone();
            entry.snapshot.result_path = mailbox.result_path.to_string_lossy().into_owned();
            entry.snapshot.final_reply = None;
            entry.snapshot.error_reason = None;
            entry.snapshot.needs_human_kind = None;
            entry.snapshot.needs_human_hint = None;
            entry.snapshot.updated_at_ms = now_ms();
            entry.mailbox = mailbox;
            entry.agent_finished_signal = false;

            let params = json!({
                "taskId": entry.snapshot.task_id,
                "convId": entry.snapshot.conv_id,
                "sessionId": entry.snapshot.session_id,
                "workspaceId": entry.snapshot.workspace_id,
                "workspaceRoot": entry.snapshot.workspace_root,
                "effectiveRoot": entry.snapshot.effective_root,
                "briefRelPath": entry.snapshot.brief_rel_path,
                "resultRelPath": entry.snapshot.result_rel_path,
                "triggerPrompt": trigger_prompt,
                "followupTurn": next_turn,
                "model": entry.snapshot.model,
                "modelSelection": entry.snapshot.model_selection,
                "timeoutSec": timeout_sec
            });
            (task_id, entry.notify.clone(), params)
        };

        let cmd_id = self.send_host_command("dock.followup", cmd_params)?;
        let maybe_snap = {
            let guard = self.state.lock().unwrap();
            guard.tasks_by_id.get(&task_id).map(|e| e.snapshot.clone())
        };
        if let Some(snap) = maybe_snap {
            self.persist_snapshot(&snap, None);
            self.events.publish(DockStreamEvent::StageChanged {
                task_id: snap.task_id.clone(),
                conv_id: snap.conv_id.clone(),
                stage: "thinking".to_string(),
                round: snap.round,
                platform: snap.platform.clone(),
                tab_id: snap.tab_id,
                thinking_summary: None,
                queue_wait_ms: None,
                timestamp_ms: now_ms(),
            });
        }
        Ok((task_id, notify, cmd_id))
    }

    /// Waits for either Path 1 (`result.md` ends with `DONE`) or Path 2 (`dock.task.finish` RPC fallback).
    pub async fn wait_for_task_completion<F>(
        &self,
        task_id: &str,
        notify: Arc<Notify>,
        timeout_sec: u64,
        collect_changed_files: F,
    ) -> HostResult<Value>
    where
        F: Fn(&str, &Path, Option<&Path>) -> Vec<String>,
    {
        let start = Instant::now();
        let deadline = start + Duration::from_secs(timeout_sec.max(1));

        loop {
            // Check current task state + mailbox status
            let check_outcome = {
                let mut guard = self.state.lock().unwrap();
                let ext_alive = guard
                    .outbound_tx
                    .as_ref()
                    .map(|tx| !tx.is_closed())
                    .unwrap_or(false);
                let Some(entry) = guard.tasks_by_id.get_mut(task_id) else {
                    return Err(HostError::invalid_args(format!(
                        "Dock task '{task_id}' disappeared"
                    )));
                };

                match &entry.snapshot.state {
                    DockTaskState::Cancelled => {
                        let reason = entry
                            .snapshot
                            .error_reason
                            .clone()
                            .unwrap_or_else(|| "Dock task cancelled".to_string());
                        Some(Err(HostError::user_rejected(format!(
                            "DOCK_TASK_CANCELLED: {reason}"
                        ))))
                    }
                    DockTaskState::Failed => {
                        let reason = entry
                            .snapshot
                            .error_reason
                            .clone()
                            .unwrap_or_else(|| "Dock task failed in browser worker".to_string());
                        Some(Err(HostError::unknown_outcome(format!(
                            "DOCK_TASK_FAILED: {reason}"
                        ))))
                    }
                    DockTaskState::PausedNeedsHuman => {
                        let out = build_paused_needs_human_payload(
                            &entry.snapshot,
                            start.elapsed().as_secs_f64(),
                        );
                        let snap_copy = entry.snapshot.clone();
                        record_recent(&mut guard.recent_tasks, snap_copy);
                        Some(Ok(out))
                    }
                    DockTaskState::Timeout => Some(Err(HostError::timeout(format!(
                        "Dock task '{task_id}' timed out after {timeout_sec}s"
                    )))),
                    _ => {
                        // Path 1: Mailbox `result.md` has trailing `DONE`
                        if let Ok(MailboxPollState::Completed { final_text }) =
                            entry.mailbox.check_status()
                        {
                            let changed = collect_changed_files(
                                &entry.snapshot.session_id,
                                &entry.effective_root_buf,
                                entry.worktree_buf.as_deref(),
                            );
                            entry.snapshot.state = DockTaskState::Completed;
                            entry.snapshot.changed_files = changed.clone();
                            entry.snapshot.final_reply = Some(final_text.clone());
                            entry.snapshot.updated_at_ms = now_ms();
                            let out = build_task_completion_payload(
                                &entry.snapshot,
                                &final_text,
                                start.elapsed().as_secs_f64(),
                            );
                            let snap_copy = entry.snapshot.clone();
                            record_recent(&mut guard.recent_tasks, snap_copy.clone());
                            self.persist_snapshot(&snap_copy, None);
                            self.events.publish(DockStreamEvent::Completed {
                                task_id: snap_copy.task_id.clone(),
                                conv_id: snap_copy.conv_id.clone(),
                                final_reply: final_text,
                                changed_files: snap_copy.changed_files.clone(),
                                result_path: snap_copy.result_path.clone(),
                                elapsed_sec: (start.elapsed().as_secs_f64() * 100.0).round() / 100.0,
                                timestamp_ms: now_ms(),
                            });
                            Some(Ok(out))
                        } else if entry.agent_finished_signal
                            || entry.snapshot.state == DockTaskState::Completed
                        {
                            // Path 2: AgentRuntime reached terminal state without writing `DONE`
                            let changed = collect_changed_files(
                                &entry.snapshot.session_id,
                                &entry.effective_root_buf,
                                entry.worktree_buf.as_deref(),
                            );
                            let fallback_reply =
                                entry.snapshot.final_reply.clone().unwrap_or_default();
                            let sealed_text = entry
                                .mailbox
                                .finalize_from_agent_turn(&fallback_reply, &changed)
                                .unwrap_or(fallback_reply);
                            entry.snapshot.state = DockTaskState::Completed;
                            entry.snapshot.changed_files = changed;
                            entry.snapshot.final_reply = Some(sealed_text.clone());
                            entry.snapshot.updated_at_ms = now_ms();
                            let out = build_task_completion_payload(
                                &entry.snapshot,
                                &sealed_text,
                                start.elapsed().as_secs_f64(),
                            );
                            let snap_copy = entry.snapshot.clone();
                            record_recent(&mut guard.recent_tasks, snap_copy.clone());
                            self.persist_snapshot(&snap_copy, None);
                            self.events.publish(DockStreamEvent::Completed {
                                task_id: snap_copy.task_id.clone(),
                                conv_id: snap_copy.conv_id.clone(),
                                final_reply: sealed_text,
                                changed_files: snap_copy.changed_files.clone(),
                                result_path: snap_copy.result_path.clone(),
                                elapsed_sec: (start.elapsed().as_secs_f64() * 100.0).round() / 100.0,
                                timestamp_ms: now_ms(),
                            });
                            Some(Ok(out))
                        } else if !ext_alive {
                            entry.snapshot.state = DockTaskState::Failed;
                            entry.snapshot.error_reason = Some(
                                "GCB_BROWSER_OFFLINE: Chrome extension disconnected while task was in flight".to_string(),
                            );
                            entry.snapshot.updated_at_ms = now_ms();
                            Some(Err(HostError::new(
                                ErrorCode::HostUnavailable,
                                "GCB_BROWSER_OFFLINE: Chrome extension disconnected while Dock task was in flight.",
                                true,
                            )))
                        } else {
                            None
                        }
                    }
                }
            };

            if let Some(done) = check_outcome {
                return done;
            }

            let now_inst = Instant::now();
            if now_inst >= deadline {
                let mut last_state_hint = String::new();
                {
                    let mut guard = self.state.lock().unwrap();
                    if let Some(entry) = guard.tasks_by_id.get_mut(task_id) {
                        last_state_hint = format!(
                            " (last state: {}, round {}, {} tool calls{})",
                            entry.snapshot.state.as_str(),
                            entry.snapshot.round,
                            entry.snapshot.tool_calls_count,
                            entry
                                .snapshot
                                .thinking_summary
                                .as_deref()
                                .map(|s| format!(", thinking: {s}"))
                                .unwrap_or_default()
                        );
                        entry.snapshot.state = DockTaskState::Timeout;
                        entry.snapshot.error_reason =
                            Some(format!("Timed out after {timeout_sec}s"));
                        entry.snapshot.updated_at_ms = now_ms();
                        let snap_copy = entry.snapshot.clone();
                        record_recent(&mut guard.recent_tasks, snap_copy.clone());
                        self.persist_snapshot(&snap_copy, None);
                        self.events.publish(DockStreamEvent::Error {
                            task_id: snap_copy.task_id.clone(),
                            conv_id: snap_copy.conv_id.clone(),
                            code: "TIMEOUT".to_string(),
                            message: format!("Dock task '{task_id}' timed out after {timeout_sec}s{last_state_hint}"),
                            retryable: true,
                            timestamp_ms: now_ms(),
                        });
                    }
                }
                let _ = self.send_host_command(
                    "dock.cancel",
                    json!({ "taskId": task_id, "reason": "timeout" }),
                );
                return Err(HostError::timeout(format!(
                    "Dock task '{task_id}' timed out after {timeout_sec}s{last_state_hint}"
                )));
            }

            let remaining = deadline.saturating_duration_since(now_inst);
            let poll_step = remaining.min(Duration::from_millis(200));
            let _ = tokio::time::timeout(poll_step, notify.notified()).await;
        }
    }

    pub fn handle_task_ack(&self, params: &Value) -> HostResult<Value> {
        let task_id = resolve_task_key_from_params(&self.state, params)?;
        let tab_url = params
            .get("tabUrl")
            .or_else(|| params.get("conversationUrl"))
            .and_then(Value::as_str)
            .map(String::from);
        let snap_opt = {
            let mut guard = self.state.lock().unwrap();
            let mut out_snap = None;
            if let Some(entry) = guard.tasks_by_id.get_mut(&task_id) {
                if let Some(tab_id) = params.get("tabId").and_then(Value::as_i64) {
                    entry.snapshot.tab_id = Some(tab_id);
                }
                if let Some(platform) = params.get("platform").and_then(Value::as_str) {
                    entry.snapshot.platform = Some(platform.to_string());
                }
                if entry.snapshot.state == DockTaskState::Queued {
                    entry.snapshot.state = DockTaskState::BootingTab;
                }
                entry.snapshot.updated_at_ms = now_ms();
                entry.notify.notify_waiters();
                out_snap = Some(entry.snapshot.clone());
            }
            if let Some(pool) = params.get("pool") {
                if let Ok(parsed) = serde_json::from_value::<Vec<DockPoolSlotInfo>>(pool.clone()) {
                    guard.pool_slots = parsed;
                }
            }
            out_snap
        };
        if let Some(snap) = snap_opt {
            self.persist_snapshot(&snap, tab_url);
            self.events.publish(DockStreamEvent::StageChanged {
                task_id: snap.task_id.clone(),
                conv_id: snap.conv_id.clone(),
                stage: snap.state.as_str().to_string(),
                round: snap.round,
                platform: snap.platform.clone(),
                tab_id: snap.tab_id,
                thinking_summary: snap.thinking_summary.clone(),
                queue_wait_ms: None,
                timestamp_ms: now_ms(),
            });
        }
        Ok(json!({ "ok": true, "taskId": task_id }))
    }

    pub fn handle_task_progress(&self, params: &Value) -> HostResult<Value> {
        let task_id = resolve_task_key_from_params(&self.state, params)?;
        let text_delta = params
            .get("textDelta")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(String::from);
        let thinking_delta = params
            .get("thinkingDelta")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(String::from);
        let tab_url = params
            .get("tabUrl")
            .or_else(|| params.get("conversationUrl"))
            .and_then(Value::as_str)
            .map(String::from);
        let snap_opt = {
            let mut guard = self.state.lock().unwrap();
            let mut out_snap = None;
            if let Some(entry) = guard.tasks_by_id.get_mut(&task_id) {
                if let Some(stage_str) = params.get("stage").and_then(Value::as_str) {
                    if !entry.snapshot.state.is_terminal() {
                        entry.snapshot.state = match stage_str {
                            "queued" => DockTaskState::Queued,
                            "booting_tab" => DockTaskState::BootingTab,
                            "thinking" => DockTaskState::Thinking,
                            "running_tools" => DockTaskState::RunningTools,
                            "writing_result" => DockTaskState::WritingResult,
                            "paused_needs_human" => DockTaskState::PausedNeedsHuman,
                            _ => entry.snapshot.state.clone(),
                        };
                    }
                }
                if let Some(round) = params.get("round").and_then(Value::as_u64) {
                    entry.snapshot.round = round as u32;
                }
                if let Some(summary) = params.get("thinkingSummary").and_then(Value::as_str) {
                    entry.snapshot.thinking_summary = Some(summary.to_string());
                }
                if let Some(tc) = params.get("toolCallsCount").and_then(Value::as_u64) {
                    entry.snapshot.tool_calls_count = tc as u32;
                }
                if let Some(tab_id) = params.get("tabId").and_then(Value::as_i64) {
                    entry.snapshot.tab_id = Some(tab_id);
                }
                entry.snapshot.updated_at_ms = now_ms();
                entry.notify.notify_waiters();
                out_snap = Some(entry.snapshot.clone());
            }
            if let Some(pool) = params.get("pool") {
                if let Ok(parsed) = serde_json::from_value::<Vec<DockPoolSlotInfo>>(pool.clone()) {
                    guard.pool_slots = parsed;
                }
            }
            out_snap
        };
        if let Some(snap) = snap_opt {
            if tab_url.is_some() {
                self.persist_snapshot(&snap, tab_url);
            }
            if let Some(delta) = text_delta {
                self.events.publish(DockStreamEvent::TextDelta {
                    task_id: snap.task_id.clone(),
                    conv_id: snap.conv_id.clone(),
                    delta,
                    timestamp_ms: now_ms(),
                });
            }
            if let Some(delta) = thinking_delta {
                self.events.publish(DockStreamEvent::ThinkingDelta {
                    task_id: snap.task_id.clone(),
                    conv_id: snap.conv_id.clone(),
                    summary: snap.thinking_summary.clone().unwrap_or_default(),
                    delta: Some(delta),
                    timestamp_ms: now_ms(),
                });
            }
            self.events.publish(DockStreamEvent::StageChanged {
                task_id: snap.task_id.clone(),
                conv_id: snap.conv_id.clone(),
                stage: snap.state.as_str().to_string(),
                round: snap.round,
                platform: snap.platform.clone(),
                tab_id: snap.tab_id,
                thinking_summary: snap.thinking_summary.clone(),
                queue_wait_ms: None,
                timestamp_ms: now_ms(),
            });
        }
        Ok(json!({ "ok": true, "taskId": task_id }))
    }

    pub fn handle_task_finish(&self, params: &Value) -> HostResult<Value> {
        let task_id = resolve_task_key_from_params(&self.state, params)?;
        let status_str = params
            .get("status")
            .and_then(Value::as_str)
            .unwrap_or("completed");
        let final_reply = params
            .get("finalReply")
            .or_else(|| params.get("summary"))
            .and_then(Value::as_str)
            .map(String::from);
        let error_reason = params
            .get("error")
            .or_else(|| params.get("reason"))
            .and_then(Value::as_str)
            .map(String::from);
        let block_kind = params
            .get("blockKind")
            .or_else(|| params.get("reasonKind"))
            .and_then(Value::as_str)
            .map(String::from);
        let recovery_hint = params
            .get("recoveryHint")
            .and_then(Value::as_str)
            .map(String::from);

        let mut guard = self.state.lock().unwrap();
        if let Some(pool) = params.get("pool") {
            if let Ok(parsed) = serde_json::from_value::<Vec<DockPoolSlotInfo>>(pool.clone()) {
                guard.pool_slots = parsed;
            }
        }
        let mut recent_to_record: Option<DockTaskSnapshot> = None;
        if let Some(entry) = guard.tasks_by_id.get_mut(&task_id) {
            if let Some(tab_id) = params.get("tabId").and_then(Value::as_i64) {
                entry.snapshot.tab_id = Some(tab_id);
            }
            if let Some(platform) = params.get("platform").and_then(Value::as_str) {
                entry.snapshot.platform = Some(platform.to_string());
            }
            if let Some(reply) = final_reply {
                entry.snapshot.final_reply = Some(reply);
            }
            if let Some(reason) = error_reason {
                entry.snapshot.error_reason = Some(reason);
            }
            entry.snapshot.updated_at_ms = now_ms();
            match status_str {
                "completed" => {
                    entry.snapshot.needs_human_kind = None;
                    entry.snapshot.needs_human_hint = None;
                    entry.agent_finished_signal = true;
                }
                "paused_needs_human" => {
                    let kind = block_kind.unwrap_or_else(|| "platform_blocked".to_string());
                    let hint = recovery_hint.unwrap_or_else(|| {
                        default_needs_human_hint(&kind, entry.snapshot.platform.as_deref())
                    });
                    entry.snapshot.state = DockTaskState::PausedNeedsHuman;
                    entry.snapshot.needs_human_kind = Some(kind);
                    entry.snapshot.needs_human_hint = Some(hint);
                    recent_to_record = Some(entry.snapshot.clone());
                }
                "cancelled" | "stopped" => {
                    entry.snapshot.state = DockTaskState::Cancelled;
                    recent_to_record = Some(entry.snapshot.clone());
                }
                "timeout" => {
                    entry.snapshot.state = DockTaskState::Timeout;
                    recent_to_record = Some(entry.snapshot.clone());
                }
                _ => {
                    entry.snapshot.state = DockTaskState::Failed;
                    recent_to_record = Some(entry.snapshot.clone());
                }
            }
            entry.notify.notify_waiters();
        }
        let event_snap = recent_to_record.clone();
        if let Some(snap_copy) = recent_to_record {
            record_recent(&mut guard.recent_tasks, snap_copy);
        }
        drop(guard);
        if let Some(snap) = event_snap {
            self.persist_snapshot(&snap, None);
            match snap.state {
                DockTaskState::PausedNeedsHuman => {
                    self.events.publish(DockStreamEvent::NeedsApproval {
                        task_id: snap.task_id.clone(),
                        conv_id: snap.conv_id.clone(),
                        kind: snap
                            .needs_human_kind
                            .clone()
                            .unwrap_or_else(|| "platform_blocked".to_string()),
                        reason: snap
                            .error_reason
                            .clone()
                            .unwrap_or_else(|| "Human intervention required".to_string()),
                        recovery_hint: snap.needs_human_hint.clone(),
                        timestamp_ms: now_ms(),
                    });
                }
                DockTaskState::Cancelled => {
                    self.events.publish(DockStreamEvent::Cancelled {
                        task_id: snap.task_id.clone(),
                        conv_id: snap.conv_id.clone(),
                        reason: snap
                            .error_reason
                            .clone()
                            .unwrap_or_else(|| "Cancelled".to_string()),
                        timestamp_ms: now_ms(),
                    });
                }
                DockTaskState::Failed | DockTaskState::Timeout => {
                    self.events.publish(DockStreamEvent::Error {
                        task_id: snap.task_id.clone(),
                        conv_id: snap.conv_id.clone(),
                        code: if snap.state == DockTaskState::Timeout {
                            "TIMEOUT".to_string()
                        } else {
                            "DOCK_TASK_FAILED".to_string()
                        },
                        message: snap
                            .error_reason
                            .clone()
                            .unwrap_or_else(|| "Dock task failed".to_string()),
                        retryable: true,
                        timestamp_ms: now_ms(),
                    });
                }
                _ => {}
            }
        }
        Ok(json!({ "ok": true, "taskId": task_id }))
    }

    pub fn resume_paused_task(&self, task_id_or_conv: &str) -> HostResult<(String, String, String)> {
        let (task_id, conv_id, session_id) = {
            let mut guard = self.state.lock().unwrap();
            let resolved_id = if guard.tasks_by_id.contains_key(task_id_or_conv) {
                task_id_or_conv.to_string()
            } else if let Some(tid) = guard.task_id_by_conv.get(task_id_or_conv) {
                tid.clone()
            } else {
                return Err(HostError::invalid_args(format!(
                    "Unknown Dock task_id or conv_id '{task_id_or_conv}'"
                )));
            };

            let entry = guard.tasks_by_id.get_mut(&resolved_id).unwrap();
            entry.snapshot.state = DockTaskState::Thinking;
            entry.snapshot.needs_human_kind = None;
            entry.snapshot.needs_human_hint = None;
            entry.snapshot.error_reason = None;
            entry.snapshot.updated_at_ms = now_ms();
            entry.notify.notify_waiters();
            (
                entry.snapshot.task_id.clone(),
                entry.snapshot.conv_id.clone(),
                entry.snapshot.session_id.clone(),
            )
        };

        let _ = self.send_host_command(
            "dock.resume",
            json!({
                "taskId": task_id,
                "convId": conv_id,
                "sessionId": session_id
            }),
        )?;

        Ok((task_id, conv_id, session_id))
    }

    pub fn cancel_task(
        &self,
        task_id_or_conv: &str,
    ) -> HostResult<(String, String, String, String)> {
        let (task_id, conv_id, session_id, workspace_id) = {
            let mut guard = self.state.lock().unwrap();
            let resolved_id = if guard.tasks_by_id.contains_key(task_id_or_conv) {
                task_id_or_conv.to_string()
            } else if let Some(tid) = guard.task_id_by_conv.get(task_id_or_conv) {
                tid.clone()
            } else {
                return Err(HostError::invalid_args(format!(
                    "Unknown Dock task_id or conv_id '{task_id_or_conv}'"
                )));
            };

            let entry = guard.tasks_by_id.get_mut(&resolved_id).unwrap();
            entry.snapshot.state = DockTaskState::Cancelled;
            entry.snapshot.error_reason = Some("Cancelled via gcb_cancel".to_string());
            entry.snapshot.updated_at_ms = now_ms();
            entry.notify.notify_waiters();
            let snap_copy = entry.snapshot.clone();
            let out = (
                snap_copy.task_id.clone(),
                snap_copy.conv_id.clone(),
                snap_copy.session_id.clone(),
                snap_copy.workspace_id.clone(),
            );
            record_recent(&mut guard.recent_tasks, snap_copy);
            out
        };

        let _ = self.send_host_command(
            "dock.cancel",
            json!({
                "taskId": task_id,
                "convId": conv_id,
                "sessionId": session_id
            }),
        );
        self.events.publish(DockStreamEvent::Cancelled {
            task_id: task_id.clone(),
            conv_id: conv_id.clone(),
            reason: "Cancelled via gcb_cancel".to_string(),
            timestamp_ms: now_ms(),
        });

        Ok((task_id, conv_id, session_id, workspace_id))
    }

    pub fn approve_task(
        &self,
        task_id_or_conv: &str,
        decision: &str,
        operation_id: Option<&str>,
    ) -> HostResult<(String, String, String)> {
        let (task_id, conv_id, session_id) = {
            let guard = self.state.lock().unwrap();
            let resolved_id = if guard.tasks_by_id.contains_key(task_id_or_conv) {
                task_id_or_conv.to_string()
            } else if let Some(tid) = guard.task_id_by_conv.get(task_id_or_conv) {
                tid.clone()
            } else {
                return Err(HostError::invalid_args(format!(
                    "Unknown Dock task_id or conv_id '{task_id_or_conv}'"
                )));
            };
            let entry = guard.tasks_by_id.get(&resolved_id).unwrap();
            (
                entry.snapshot.task_id.clone(),
                entry.snapshot.conv_id.clone(),
                entry.snapshot.session_id.clone(),
            )
        };
        let _ = self.send_host_command(
            "dock.approve",
            json!({
                "taskId": task_id,
                "convId": conv_id,
                "sessionId": session_id,
                "decision": decision,
                "operationId": operation_id
            }),
        )?;
        Ok((task_id, conv_id, session_id))
    }

    pub fn status_report(&self, filter_task_id: Option<&str>, include_all: bool) -> Value {
        let ext_connected = self.is_extension_connected();
        let mut guard = self.state.lock().unwrap();
        let guardrail_snap = guard.rate_limit.snapshot(now_ms());

        if let Some(tid) = filter_task_id.map(str::trim).filter(|s| !s.is_empty()) {
            let matched = guard
                .tasks_by_id
                .get(tid)
                .map(|e| e.snapshot.clone())
                .or_else(|| {
                    guard
                        .task_id_by_conv
                        .get(tid)
                        .and_then(|id| guard.tasks_by_id.get(id).map(|e| e.snapshot.clone()))
                });
            return json!({
                "daemon_ok": true,
                "extension_connected": ext_connected,
                "rate_limit_guardrails": guardrail_snap,
                "task": matched
            });
        }

        let mut active_tasks: Vec<DockTaskSnapshot> = guard
            .tasks_by_id
            .values()
            .filter(|e| !e.snapshot.state.is_terminal())
            .map(|e| e.snapshot.clone())
            .collect();
        active_tasks.sort_by_key(|t| t.created_at_ms);

        let recent_tasks: Vec<DockTaskSnapshot> = if include_all {
            guard.recent_tasks.iter().cloned().collect()
        } else {
            guard.recent_tasks.iter().take(10).cloned().collect()
        };

        json!({
            "daemon_ok": true,
            "extension_connected": ext_connected,
            "rate_limit_guardrails": guardrail_snap,
            "pool": guard.pool_slots,
            "active_tasks": active_tasks,
            "recent_tasks": recent_tasks
        })
    }
}

impl Default for DockCoordinator {
    fn default() -> Self {
        Self::new()
    }
}

fn resolve_task_key_from_params(
    state: &Arc<Mutex<CoordinatorState>>,
    params: &Value,
) -> HostResult<String> {
    if let Some(tid) = params
        .get("taskId")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
    {
        return Ok(tid.to_string());
    }
    if let Some(cid) = params
        .get("convId")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
    {
        let guard = state.lock().unwrap();
        if let Some(tid) = guard.task_id_by_conv.get(cid) {
            return Ok(tid.clone());
        }
    }
    Err(HostError::invalid_args(
        "Missing valid 'taskId' or 'convId' in dock.task.* RPC",
    ))
}

fn record_recent(queue: &mut VecDeque<DockTaskSnapshot>, snap: DockTaskSnapshot) {
    queue.retain(|item| item.task_id != snap.task_id);
    queue.push_front(snap);
    while queue.len() > MAX_RECENT_TASKS {
        queue.pop_back();
    }
}

fn default_needs_human_hint(block_kind: &str, platform: Option<&str>) -> String {
    let plat = platform.unwrap_or("the web model");
    match block_kind {
        "captcha" => format!(
            "Human verification (Captcha / security challenge) detected on {plat}. Complete the challenge in the Chrome tab (use Take Over in GCB Workbench), then click Resume or call gcb_followup with this conv_id."
        ),
        "auth_expired" => format!(
            "Web session login expired on {plat}. Sign in again in the Chrome tab (use Take Over in GCB Workbench), then click Resume or call gcb_followup with this conv_id."
        ),
        "rate_limit" => format!(
            "Rate limit or quota cap detected on {plat}. Wait briefly, switch model/platform, or solve any prompt in the Chrome tab, then resume via Workbench or gcb_followup."
        ),
        _ => format!(
            "Human intervention required on {plat}. Inspect the Chrome tab via GCB Workbench, resolve the prompt, and resume."
        ),
    }
}

fn build_paused_needs_human_payload(snap: &DockTaskSnapshot, elapsed_sec: f64) -> Value {
    let kind = snap
        .needs_human_kind
        .as_deref()
        .unwrap_or("platform_blocked");
    let reason = snap
        .error_reason
        .as_deref()
        .unwrap_or("Web platform requires human intervention (Captcha / login / rate limit)");
    let hint = snap
        .needs_human_hint
        .clone()
        .unwrap_or_else(|| default_needs_human_hint(kind, snap.platform.as_deref()));
    let mut out = json!({
        "status": "paused_needs_human",
        "paused_needs_human": true,
        "task_id": snap.task_id,
        "conv_id": snap.conv_id,
        "session_id": snap.session_id,
        "workspace_root": snap.workspace_root,
        "effective_root": snap.effective_root,
        "worktree_path": snap.worktree_path,
        "target": snap.platform.as_deref().unwrap_or(&snap.target),
        "tab_id": snap.tab_id,
        "reason_kind": kind,
        "reason": reason,
        "recovery_hint": hint,
        "result_path": snap.result_path,
        "elapsed_sec": (elapsed_sec * 100.0).round() / 100.0
    });
    if let Some(ref warn) = snap.rate_limit_warning {
        out["rate_limit_warning"] = Value::String(warn.clone());
    }
    out
}

fn build_task_completion_payload(
    snap: &DockTaskSnapshot,
    result_text: &str,
    elapsed_sec: f64,
) -> Value {
    let mut out = json!({
        "status": "completed",
        "task_id": snap.task_id,
        "conv_id": snap.conv_id,
        "session_id": snap.session_id,
        "workspace_root": snap.workspace_root,
        "effective_root": snap.effective_root,
        "worktree_path": snap.worktree_path,
        "worktree_workspace_id": snap.worktree_workspace_id,
        "target": snap.platform.as_deref().unwrap_or(&snap.target),
        "result_path": snap.result_path,
        "result": result_text,
        "changed_files": snap.changed_files,
        "workspace_outside_client_roots": snap.workspace_outside_client_roots,
        "elapsed_sec": (elapsed_sec * 100.0).round() / 100.0
    });
    if let Some(ref warn) = snap.rate_limit_warning {
        out["rate_limit_warning"] = Value::String(warn.clone());
    }
    out
}
