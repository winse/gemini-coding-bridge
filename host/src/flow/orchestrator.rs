use super::revisions::{FlowBudget, ShotInputs};
use super::asset_server::{FlowAssetServer, LoopbackAssetTicket};
use super::manifest::{
    load_manifest_from_dir, read_jobs_ledger, match_approved_frame_in_project_asset_id,
    reconcile_ledger_with_disk, validate_character_ref_path_syntax, write_json_atomic,
    FlowBatchScope, FlowJobsLedger, FlowManifest, FlowQueueState, FlowShotAttempt, FlowShotDef,
    ShotStageStatus,
    SUBDIR_CANDIDATES, SUBDIR_CLIPS,
};
use crate::error::{ErrorCode, HostError, HostResult};
use crate::filesystem::CrossProcessFileLock;
use crate::transport::{HostCommandFrame, OutboundNativeFrame, MAX_FRAME_BYTES};
use crate::workspace::now_ms;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::{mpsc, oneshot, Notify, OwnedSemaphorePermit, Semaphore};
use uuid::Uuid;

/// Recover the last observed Flow project/chat route from a paused generation detail.
/// The route is only used as a same-origin navigation hint after the browser returns to Flow's
/// home page. Keep parsing deliberately strict so arbitrary detail text cannot become a URL.
fn extract_flow_route_hint(detail: &str) -> Option<String> {
    let route = detail
        .split("route=")
        .nth(1)?
        .split_whitespace()
        .next()?
        .trim_matches(|c: char| c == ')' || c == ',' || c == ';');
    if route.starts_with("/project/")
        && route
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || "/_-?=&.%".contains(c))
    {
        Some(route.to_string())
    } else {
        None
    }
}

pub const DEFAULT_MAX_CONCURRENT_FLOW_TASKS: usize = 1;
/// Hard-locked to 1 because the Chrome extension operates a single managed Flow tab and
/// single active `FlowDownloadRouter` expectation slot at a time.
pub const HARD_MAX_CONCURRENT_FLOW_TASKS: usize = 1;
pub const DEFAULT_SHOT_JITTER_MIN_MS: u64 = 6_000;
pub const DEFAULT_SHOT_JITTER_MAX_MS: u64 = 14_000;
pub const DEFAULT_BATCH_SIZE_BEFORE_COOLDOWN: usize = 4;
pub const DEFAULT_BATCH_COOLDOWN_MIN_MS: u64 = 25_000;
pub const DEFAULT_BATCH_COOLDOWN_MAX_MS: u64 = 40_000;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FlowPacingConfig {
    pub max_concurrent_flow_tasks: usize,
    pub shot_jitter_min_ms: u64,
    pub shot_jitter_max_ms: u64,
    pub batch_size_before_cooldown: usize,
    pub batch_cooldown_min_ms: u64,
    pub batch_cooldown_max_ms: u64,
    pub inspect_timeout_ms: u64,
    pub image_render_timeout_ms: u64,
    pub video_render_timeout_ms: u64,
}

impl Default for FlowPacingConfig {
    fn default() -> Self {
        Self {
            max_concurrent_flow_tasks: DEFAULT_MAX_CONCURRENT_FLOW_TASKS,
            shot_jitter_min_ms: DEFAULT_SHOT_JITTER_MIN_MS,
            shot_jitter_max_ms: DEFAULT_SHOT_JITTER_MAX_MS,
            batch_size_before_cooldown: DEFAULT_BATCH_SIZE_BEFORE_COOLDOWN,
            batch_cooldown_min_ms: DEFAULT_BATCH_COOLDOWN_MIN_MS,
            batch_cooldown_max_ms: DEFAULT_BATCH_COOLDOWN_MAX_MS,
            inspect_timeout_ms: 25_000,
            image_render_timeout_ms: 150_000,
            video_render_timeout_ms: 270_000,
        }
    }
}

impl FlowPacingConfig {
    pub fn normalized(mut self) -> Self {
        self.max_concurrent_flow_tasks = self
            .max_concurrent_flow_tasks
            .clamp(1, HARD_MAX_CONCURRENT_FLOW_TASKS);
        if self.shot_jitter_max_ms < self.shot_jitter_min_ms {
            self.shot_jitter_max_ms = self.shot_jitter_min_ms;
        }
        self.batch_size_before_cooldown = self.batch_size_before_cooldown.max(1);
        if self.batch_cooldown_max_ms < self.batch_cooldown_min_ms {
            self.batch_cooldown_max_ms = self.batch_cooldown_min_ms;
        }
        self
    }

    pub fn sample_shot_jitter_ms(&self) -> u64 {
        sample_uniform_range_ms(self.shot_jitter_min_ms, self.shot_jitter_max_ms)
    }

    pub fn sample_batch_cooldown_ms(&self) -> u64 {
        sample_uniform_range_ms(self.batch_cooldown_min_ms, self.batch_cooldown_max_ms)
    }
}

pub fn sample_uniform_range_ms(min_ms: u64, max_ms: u64) -> u64 {
    if max_ms <= min_ms {
        return min_ms;
    }
    let span = max_ms - min_ms + 1;
    let bytes = Uuid::new_v4().into_bytes();
    let sample = u64::from_le_bytes([
        bytes[0], bytes[1], bytes[2], bytes[3], bytes[4], bytes[5], bytes[6], bytes[7],
    ]);
    min_ms + (sample % span)
}

#[derive(Debug, Clone)]
pub struct FlowBatchRunRequest {
    pub project_dir: PathBuf,
    pub stage: String, // "images" | "videos"
    pub shot_ids: Option<Vec<String>>,
    pub dry_run: bool,
    pub force: bool,
    pub auto_advance_videos: Option<bool>,
    pub budget: Option<FlowBudget>,
}

enum BatchSource {
    Explicit,
    Resume(FlowBatchScope),
    ApprovedFrames,
}

enum ShotWaitOutcome {
    DryRunSubmitted {
        reused_assets: Vec<String>,
        uploaded_assets: Vec<String>,
    },
    Completed {
        saved_rel_paths: Vec<String>,
        in_project_asset_ids: Vec<String>,
        candidate_asset_ids: HashMap<String, String>,
        rpc_batch_id: Option<String>,
    },
    PausedNeedsHuman {
        reason: String,
        detail: String,
        preserve_submitted_status: bool,
        rpc_batch_id: Option<String>,
    },
}

enum ShotAttemptOutcome {
    Outcome(ShotWaitOutcome),
    TimedOut {
        submitted: bool,
        rpc_batch_id: Option<String>,
        partial_saved_rel_paths: Vec<String>,
        message: String,
    },
}

struct ActiveShotTracker {
    expected_paths: Vec<String>,
    dry_run: bool,
    submitted: bool,
    rpc_batch_id: Option<String>,
    reused_assets: Vec<String>,
    uploaded_assets: Vec<String>,
    saved_rel_paths: Vec<String>,
    in_project_asset_ids: Vec<String>,
    candidate_asset_ids: HashMap<String, String>,
    paused: Option<(String, String)>,
    notify: Arc<Notify>,
}

struct OrchestratorInner {
    pacing: FlowPacingConfig,
    outbound_tx: Option<mpsc::UnboundedSender<OutboundNativeFrame>>,
    adapter_enabled: bool,
    inspect_waiters: HashMap<String, oneshot::Sender<Value>>,
    restart_waiters: HashMap<String, oneshot::Sender<Value>>,
    shot_trackers: HashMap<String, ActiveShotTracker>,
    pause_requested: bool,
    preview_paused: bool,
    pause_reason: Option<String>,
    pause_notify: Arc<Notify>,
    last_active_project_dir: Option<PathBuf>,
    active_project_dir: Option<PathBuf>,
    active_session_id: Option<String>,
}

struct ActiveBatchGuard {
    inner: Arc<Mutex<OrchestratorInner>>,
}

impl Drop for ActiveBatchGuard {
    fn drop(&mut self) {
        let mut guard = self.inner.lock().unwrap();
        guard.active_project_dir = None;
        guard.active_session_id = None;
    }
}

#[derive(Clone)]
pub struct FlowOrchestrator {
    inner: Arc<Mutex<OrchestratorInner>>,
    concurrency_sem: Arc<Semaphore>,
    asset_server: FlowAssetServer,
}

impl FlowOrchestrator {
    pub fn new(asset_server: FlowAssetServer) -> Self {
        Self::with_pacing(asset_server, FlowPacingConfig::default())
    }

    pub fn with_pacing(asset_server: FlowAssetServer, pacing: FlowPacingConfig) -> Self {
        let norm = pacing.normalized();
        let sem = Arc::new(Semaphore::new(norm.max_concurrent_flow_tasks));
        Self {
            inner: Arc::new(Mutex::new(OrchestratorInner {
                pacing: norm,
                outbound_tx: None,
                adapter_enabled: true,
                inspect_waiters: HashMap::new(),
                restart_waiters: HashMap::new(),
                shot_trackers: HashMap::new(),
                pause_requested: false,
                preview_paused: false,
                pause_reason: None,
                pause_notify: Arc::new(Notify::new()),
                last_active_project_dir: None,
                active_project_dir: None,
                active_session_id: None,
            })),
            concurrency_sem: sem,
            asset_server,
        }
    }

    pub fn pacing_config(&self) -> FlowPacingConfig {
        self.inner.lock().unwrap().pacing.clone()
    }

    pub fn set_pacing_config(&self, next: FlowPacingConfig) {
        self.inner.lock().unwrap().pacing = next.normalized();
    }

    pub fn attach_outbound_sender(&self, tx: mpsc::UnboundedSender<OutboundNativeFrame>) {
        let mut guard = self.inner.lock().unwrap();
        guard.outbound_tx = Some(tx);
        // Capability belongs to a connection. Older extensions do not advertise it.
        guard.adapter_enabled = true;
    }

    pub fn detach_outbound_sender(&self) {
        self.inner.lock().unwrap().outbound_tx = None;
    }

    pub(crate) fn set_adapter_enabled(&self, enabled: bool) {
        self.inner.lock().unwrap().adapter_enabled = enabled;
    }

    fn require_adapter(&self) -> HostResult<()> {
        if self.inner.lock().unwrap().adapter_enabled {
            return Ok(());
        }
        Err(HostError::new(
            ErrorCode::PlatformBlocked,
            "Google Flow adapter is disabled in this extension build. Load a Flow-enabled extension for online operations. Offline previews, project status and local assembly remain available.",
            false,
        ))
    }

    pub fn is_extension_connected(&self) -> bool {
        let guard = self.inner.lock().unwrap();
        guard.adapter_enabled && guard.outbound_tx.as_ref().is_some_and(|tx| !tx.is_closed())
    }

    fn send_host_command(&self, method: &str, params: Value) -> HostResult<String> {
        self.require_adapter()?;
        let cmd_id = format!("flow-cmd-{}", Uuid::new_v4());
        let frame = HostCommandFrame::new(cmd_id.clone(), method, params);
        // Enforce ADR-05 768 KiB frame cap strictly before enqueueing
        let encoded_len = serde_json::to_vec(&frame)
            .map_err(|e| HostError::invalid_protocol(format!("Flow frame encode error: {e}")))?
            .len();
        if encoded_len > MAX_FRAME_BYTES {
            return Err(HostError::output_limit(format!(
                "Flow control frame '{}' ({encoded_len} bytes) exceeds {} KiB ADR-05 limit",
                method,
                MAX_FRAME_BYTES / 1024
            )));
        }

        let tx = self
            .inner
            .lock()
            .unwrap()
            .outbound_tx
            .clone()
            .ok_or_else(|| {
                HostError::new(
                    ErrorCode::HostUnavailable,
                    "Chrome extension is not connected to gcb-host; open Chrome with the Flow-enabled GCB extension loaded",
                    true,
                )
            })?;
        tx.send(OutboundNativeFrame::Command(frame)).map_err(|_| {
            HostError::new(ErrorCode::HostUnavailable, "Failed sending Flow command: Chrome extension channel closed", true)
        })?;
        Ok(cmd_id)
    }

    fn broadcast_batch_status(
        &self,
        ledger: &FlowJobsLedger,
        stage: Option<&str>,
        active: bool,
    ) {
        let completed = count_completed_shots(ledger, stage.or(ledger.active_stage.as_deref()));
        let total = ledger.shots.len();
        let _ = self.send_host_command(
            "flow.batch_status",
            json!({
                "active": active,
                "projectId": ledger.project_id,
                "title": ledger.title,
                "stage": stage.or(ledger.active_stage.as_deref()).unwrap_or("idle"),
                "state": ledger.queue_state.as_str(),
                "completedShots": completed,
                "totalShots": total,
                "currentShotId": ledger.current_shot_id,
                "pauseReason": ledger.pause_reason,
                "pauseDetail": ledger.pause_detail,
            }),
        );
    }

    /// Processes an incoming `flow.event` RPC notification from the Chrome extension.
    pub fn handle_extension_event(&self, event: &Value) -> HostResult<Value> {
        let ev_type = event
            .get("type")
            .and_then(Value::as_str)
            .ok_or_else(|| HostError::invalid_args("Flow event missing 'type' field"))?;
        let req_id = event
            .get("requestId")
            .and_then(Value::as_str)
            .unwrap_or("");

        match ev_type {
            "flow.inspect_result" => {
                let tx = self.inner.lock().unwrap().inspect_waiters.remove(req_id);
                if let Some(tx) = tx {
                    let _ = tx.send(event.clone());
                }
            }
            "flow.tab_restarted" => {
                let tx = self.inner.lock().unwrap().restart_waiters.remove(req_id);
                if let Some(tx) = tx {
                    let _ = tx.send(event.clone());
                }
            }
            "flow.shot_submitted" => {
                let mut guard = self.inner.lock().unwrap();
                if let Some(tracker) = guard.shot_trackers.get_mut(req_id) {
                    tracker.submitted = true;
                    tracker.rpc_batch_id = event
                        .get("rpcBatchId")
                        .and_then(Value::as_str)
                        .map(str::to_string);
                    if let Some(arr) = event.get("reusedInProjectAssets").and_then(Value::as_array) {
                        tracker.reused_assets = arr
                            .iter()
                            .filter_map(Value::as_str)
                            .map(str::to_string)
                            .collect();
                    }
                    if let Some(arr) = event.get("uploadedLoopbackAssets").and_then(Value::as_array)
                    {
                        tracker.uploaded_assets = arr
                            .iter()
                            .filter_map(Value::as_str)
                            .map(str::to_string)
                            .collect();
                    }
                    if tracker.dry_run {
                        let n = Arc::clone(&tracker.notify);
                        drop(guard);
                        n.notify_waiters();
                    }
                }
            }
            "flow.asset_saved" => {
                let saved_rel = event
                    .get("savedRelPath")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let asset_id = event
                    .get("inProjectAssetId")
                    .and_then(Value::as_str)
                    .map(str::to_string);

                let mut guard = self.inner.lock().unwrap();
                if let Some(tracker) = guard.shot_trackers.get_mut(req_id) {
                    let expected_rel = tracker
                        .expected_paths
                        .iter()
                        .find(|expected| flow_saved_path_matches(expected, &saved_rel))
                        .cloned();
                    if tracker.dry_run || expected_rel.is_none() {
                        return Ok(json!({"ok":true,"ignored":true}));
                    }
                    if !tracker.saved_rel_paths.contains(&saved_rel) {
                        tracker.saved_rel_paths.push(saved_rel.clone());
                    }
                    if let Some(id) = asset_id {
                        if !id.is_empty() {
                            if !tracker.in_project_asset_ids.contains(&id) {
                                tracker.in_project_asset_ids.push(id.clone());
                            }
                            // Normalize `<project_dir>/01_candidates/...` -> `01_candidates/...`
                            let proj_rel = normalize_candidate_rel_path(&saved_rel);
                            if !proj_rel.is_empty() {
                                tracker.candidate_asset_ids.insert(proj_rel, id);
                            }
                        }
                    }
                    if tracker.saved_rel_paths.len() >= tracker.expected_paths.len() {
                        let n = Arc::clone(&tracker.notify);
                        drop(guard);
                        n.notify_waiters();
                    }
                }
            }
            "flow.paused_needs_human" => {
                let reason = event
                    .get("reason")
                    .and_then(Value::as_str)
                    .unwrap_or("SELECTOR_BROKEN")
                    .to_string();
                let detail = event
                    .get("detail")
                    .and_then(Value::as_str)
                    .unwrap_or("Google Flow paused awaiting human intervention")
                    .to_string();

                let mut to_notify: Vec<Arc<Notify>> = Vec::new();
                {
                    let mut guard = self.inner.lock().unwrap();
                    // A stale request or a preview must not pause another live batch.
                    if !req_id.is_empty() && !guard.shot_trackers.contains_key(req_id) {
                        return Ok(json!({ "ok": true, "ignored": true }));
                    }
                    let preview = guard.shot_trackers.get(req_id).is_some_and(|t| t.dry_run);
                    if preview {
                        guard.preview_paused = true;
                        if let Some(tracker) = guard.shot_trackers.get_mut(req_id) {
                            tracker.paused = Some((reason, detail));
                            tracker.notify.notify_one();
                        }
                        return Ok(json!({ "ok": true, "dryRun": true }));
                    }
                    guard.pause_requested = true;
                    guard.pause_reason = Some(reason.clone());
                    to_notify.push(Arc::clone(&guard.pause_notify));
                    if !req_id.is_empty() {
                        if let Some(tracker) = guard.shot_trackers.get_mut(req_id) {
                            tracker.paused = Some((reason.clone(), detail.clone()));
                            to_notify.push(Arc::clone(&tracker.notify));
                        }
                    } else {
                        for tracker in guard.shot_trackers.values_mut() {
                            tracker.paused = Some((reason.clone(), detail.clone()));
                            to_notify.push(Arc::clone(&tracker.notify));
                        }
                    }
                }
                for n in to_notify {
                    n.notify_waiters();
                }
            }
            _ => {}
        }

        Ok(json!({ "ok": true, "receivedType": ev_type }))
    }

    /// Zero-credit read-only probe (`flow_inspect`).
    pub async fn inspect(
        &self,
        ensure_tab_open: bool,
        auto_disable_agent_mode: bool,
    ) -> HostResult<Value> {
        let request_id = format!("flow-insp-{}", Uuid::new_v4());
        let timeout_ms = self.inner.lock().unwrap().pacing.inspect_timeout_ms;
        let (tx, rx) = oneshot::channel::<Value>();
        self.inner
            .lock()
            .unwrap()
            .inspect_waiters
            .insert(request_id.clone(), tx);

        if let Err(err) = self.send_host_command(
            "flow.inspect",
            json!({
                "requestId": request_id,
                "ensureTabOpen": ensure_tab_open,
                "autoDisableAgentMode": auto_disable_agent_mode,
            }),
        ) {
            self.inner
                .lock()
                .unwrap()
                .inspect_waiters
                .remove(&request_id);
            return Err(err);
        }

        match tokio::time::timeout(Duration::from_millis(timeout_ms), rx).await {
            Ok(Ok(val)) => Ok(val),
            _ => {
                self.inner
                    .lock()
                    .unwrap()
                    .inspect_waiters
                    .remove(&request_id);
                Err(HostError::timeout(format!(
                    "Timed out after {}ms waiting for flow.inspect_result from browser extension",
                    timeout_ms
                )))
            }
        }
    }

    pub async fn restart_tab(&self) -> HostResult<Value> {
        let request_id = format!("flow-rst-{}", Uuid::new_v4());
        let timeout_ms = self.inner.lock().unwrap().pacing.inspect_timeout_ms;
        let (tx, rx) = oneshot::channel::<Value>();
        self.inner
            .lock()
            .unwrap()
            .restart_waiters
            .insert(request_id.clone(), tx);

        if let Err(err) = self.send_host_command(
            "flow.restart_tab",
            json!({ "requestId": request_id }),
        ) {
            self.inner
                .lock()
                .unwrap()
                .restart_waiters
                .remove(&request_id);
            return Err(err);
        }

        match tokio::time::timeout(Duration::from_millis(timeout_ms), rx).await {
            Ok(Ok(val)) => Ok(val),
            _ => {
                self.inner
                    .lock()
                    .unwrap()
                    .restart_waiters
                    .remove(&request_id);
                Err(HostError::timeout("Timed out waiting for flow.restart_tab"))
            }
        }
    }

    pub fn is_batch_active_for_project(&self, project_dir: &Path) -> bool {
        let guard = self.inner.lock().unwrap();
        let Some(ref active_dir) = guard.active_project_dir else {
            return false;
        };
        if active_dir == project_dir {
            return true;
        }
        match (
            std::fs::canonicalize(active_dir),
            std::fs::canonicalize(project_dir),
        ) {
            (Ok(a), Ok(b)) => a == b,
            _ => false,
        }
    }

    pub fn pause_if_running_for_session(&self, session_id: &str, reason: &str) -> bool {
        let active_dir = {
            let guard = self.inner.lock().unwrap();
            if guard.active_session_id.as_deref() == Some(session_id) {
                guard.active_project_dir.clone()
            } else {
                None
            }
        };
        if let Some(dir) = active_dir {
            let _ = self.pause_queue(Some(&dir), Some(reason));
            return true;
        }
        false
    }

    pub fn pause_queue(
        &self,
        project_dir: Option<&Path>,
        reason: Option<&str>,
    ) -> HostResult<Value> {
        self.require_adapter()?;
        let effective_reason = reason
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("USER_PAUSED");
        let (resolved_dir, active_batch_running) = {
            let mut guard = self.inner.lock().unwrap();
            let active_dir = guard.active_project_dir.clone();
            if let (Some(target), Some(active)) = (project_dir, active_dir.as_deref()) {
                if !crate::setup::same_filesystem_path(target, active) {
                    return Err(HostError::invalid_args("A different Flow project is active"));
                }
            }
            let resolved = project_dir
                .map(Path::to_path_buf)
                .or_else(|| active_dir.clone())
                .or_else(|| guard.last_active_project_dir.clone());
            guard.pause_requested = true;
            guard.pause_reason = Some(effective_reason.to_string());
            guard.pause_notify.notify_waiters();
            for tracker in guard.shot_trackers.values_mut() {
                tracker.paused = Some((
                    effective_reason.to_string(),
                    format!("Flow batch paused ({effective_reason})."),
                ));
                tracker.notify.notify_waiters();
            }
            (resolved, active_dir.is_some())
        };

        let _ = self.send_host_command(
            "flow.pause_queue",
            json!({ "reason": effective_reason }),
        );

        if active_batch_running {
            return Ok(json!({
                "ok": true,
                "paused": true,
                "activeBatchSignaled": true,
                "reason": effective_reason,
            }));
        }

        if let Some(dir) = resolved_dir {
            let _lock = CrossProcessFileLock::acquire(&dir.join(".flow-batch.lock"), Duration::ZERO)
                .map_err(|e| HostError::unknown_outcome(format!("Cannot reserve Flow project: {e}")))?;
            if let Ok(manifest) = load_manifest_from_dir(&dir) {
                if let Ok(mut ledger) = read_jobs_ledger(&dir, &manifest) {
                    ledger.queue_state = FlowQueueState::PausedNeedsHuman;
                    ledger.pause_reason = Some(effective_reason.to_string());
                    ledger.pause_detail =
                        Some(format!("Flow batch paused ({effective_reason}); verify disk/Flow outputs before resuming."));
                    ledger.current_shot_id = None;
                    ledger.updated_at_ms = now_ms();
                    write_json_atomic(&dir.join("jobs.json"), &ledger)?;
                    self.broadcast_batch_status(&ledger, None, true);
                    return Ok(json!({
                        "ok": true,
                        "projectId": ledger.project_id,
                        "queueState": ledger.queue_state,
                    }));
                }
            }
        }
        Ok(json!({ "ok": true, "paused": true }))
    }

    pub async fn resume_queue(&self, project_dir: Option<&Path>) -> HostResult<Value> {
        self.require_adapter()?;
        let (req, scope, permit) = self.prepare_resume_target(project_dir)?;
        self.run_locked(req, None, BatchSource::Resume(scope), permit).await
    }

    /// Reserve the worker before returning to the UI. A double click cannot
    /// enqueue a second attempt behind the first one.
    pub fn spawn_resume_queue(&self, project_dir: Option<&Path>) -> HostResult<Value> {
        self.require_adapter()?;
        if !self.is_extension_connected() {
            return Err(HostError::new(
                ErrorCode::HostUnavailable,
                "Chrome extension is not connected to gcb-host; open Chrome with the Flow-enabled GCB extension loaded",
                true,
            ));
        }
        let (req, scope, permit) = self.prepare_resume_target(project_dir)?;
        let project_id = load_manifest_from_dir(&req.project_dir)?.project_id;
        let response = json!({
            "ok": true,
            "resumed": true,
            "async": true,
            "projectId": project_id,
            "stage": scope.stage,
            "batchId": scope.batch_id,
            "queueState": "running",
        });
        let orch = self.clone();
        tokio::spawn(async move {
            if let Err(err) = orch.run_locked(req, None, BatchSource::Resume(scope), permit).await {
                tracing::warn!("Flow resume stopped: {}", err.message);
            }
        });
        Ok(response)
    }

    fn prepare_resume_target(
        &self,
        project_dir: Option<&Path>,
    ) -> HostResult<(FlowBatchRunRequest, FlowBatchScope, OwnedSemaphorePermit)> {
        let permit = self.concurrency_sem.clone().try_acquire_owned()
            .map_err(|_| HostError::invalid_args("A Flow batch is already running"))?;
        let guard = self.inner.lock().unwrap();
        if guard.preview_paused {
            return Err(HostError::invalid_args(
                "Preview paused. Select a new batch explicitly; preview cannot resume as a real run",
            ));
        }
        let dir = project_dir.map(Path::to_path_buf)
            .or_else(|| guard.last_active_project_dir.clone())
            .ok_or_else(|| HostError::invalid_args("Select the Flow project to resume"))?;
        drop(guard);
        let manifest = load_manifest_from_dir(&dir)?;
        let ledger = read_jobs_ledger(&dir, &manifest)?;
        let scope = ledger.batch_scope.ok_or_else(|| HostError::invalid_args(
            "No saved Flow batch scope. Select shots explicitly before submitting",
        ))?;
        if !matches!(ledger.queue_state, FlowQueueState::PausedNeedsHuman | FlowQueueState::Running | FlowQueueState::CoolingDown)
            || scope.revision != FlowBatchScope::revision(&dir, &manifest)?
            || scope.batch_id.is_empty()
            || !matches!(scope.stage.as_str(), "images" | "videos")
            || scope.shot_ids.is_empty()
            || scope.shot_ids.len() != manifest.shots.iter()
                .filter(|shot| scope.shot_ids.contains(&shot.shot_id)).count()
            || ledger.active_stage.as_deref() != Some(&scope.stage)
            || ledger.project_id != manifest.project_id
        {
            return Err(HostError::invalid_args("Flow batch changed or is no longer paused; select shots again"));
        }
        Ok((FlowBatchRunRequest {
            project_dir: dir,
            stage: scope.stage.clone(),
            shot_ids: Some(scope.shot_ids.clone()),
            dry_run: false,
            force: false,
            auto_advance_videos: Some(ledger.auto_advance_videos),
            budget: None,
        }, scope, permit))
    }

    /// Runs a batch of Stage 1 (`images`) or Stage 2 (`videos`) shots with automatic >4 batch splitting,
    /// 6–14s random inter-shot jitter, 25–40s batch cooldown, and `paused_needs_human` circuit breaker.
    pub async fn run_batch(&self, req: FlowBatchRunRequest) -> HostResult<Value> {
        self.run_batch_for_session(req, None).await
    }

    pub async fn run_batch_for_session(
        &self,
        req: FlowBatchRunRequest,
        session_id: Option<String>,
    ) -> HostResult<Value> {
        if !matches!(req.stage.as_str(), "images" | "videos") {
            return Err(HostError::invalid_args(format!(
                "Invalid flow_batch_run stage '{}' (expected 'images' or 'videos')",
                req.stage
            )));
        }

        if !req.dry_run {
            self.require_adapter()?;
        }
        let sem = self.concurrency_sem.clone();
        let permit = if req.force && !req.dry_run {
            // A second forced click must not sit in the queue and redo the first.
            sem.try_acquire_owned()
                .map_err(|_| HostError::invalid_args("A Flow batch is already running"))?
        } else {
            sem.acquire_owned().await
                .map_err(|_| HostError::unknown_outcome("Flow concurrency semaphore closed"))?
        };
        self.run_locked(req, session_id, BatchSource::Explicit, permit).await
    }

    pub(super) async fn run_approved_frames(
        &self,
        project_dir: PathBuf,
        shot_ids: Vec<String>,
    ) -> HostResult<Value> {
        let permit = self.concurrency_sem.clone().acquire_owned().await
            .map_err(|_| HostError::unknown_outcome("Flow concurrency semaphore closed"))?;
        let req = FlowBatchRunRequest {
            project_dir,
            stage: "videos".to_string(),
            shot_ids: Some(shot_ids),
            dry_run: false,
            force: false,
            auto_advance_videos: None,
            budget: None,
        };
        self.run_locked(req, None, BatchSource::ApprovedFrames, permit).await
    }

    async fn run_locked(
        &self,
        req: FlowBatchRunRequest,
        session_id: Option<String>,
        source: BatchSource,
        _permit: OwnedSemaphorePermit,
    ) -> HostResult<Value> {
        // Recheck after waiting for the worker, before creating a lock file or
        // touching the ledger. Resume and watched approvals enter here as well.
        if !req.dry_run {
            self.require_adapter()?;
        }
        let _project_lock = if req.dry_run {
            None
        } else {
            Some(CrossProcessFileLock::acquire(
                &req.project_dir.join(".flow-batch.lock"), Duration::ZERO,
            ).map_err(|err| HostError::unknown_outcome(format!("Cannot reserve Flow project: {err}")))?)
        };
        let manifest = load_manifest_from_dir(&req.project_dir)?;
        let mut ledger = read_jobs_ledger(&req.project_dir, &manifest)?;
        if let Some(budget) = req.budget {
            if !(1..=2).contains(&budget.candidates_per_shot) {
                return Err(HostError::invalid_args("budget.candidatesPerShot must be 1 or 2"));
            }
            ledger.budget = Some(budget);
        }
        let mut scope_changed = false;
        if !req.dry_run {
            if let Some(auto_adv) = req.auto_advance_videos {
                if ledger.auto_advance_videos != auto_adv {
                    ledger.auto_advance_videos = auto_adv;
                    scope_changed = true;
                }
            }
        }

        // Determine target shot list before touching browser/ledger state
        let selected_shots: Vec<&FlowShotDef> = manifest
            .shots
            .iter()
            .filter(|s| {
                req.shot_ids
                    .as_ref()
                    .map(|ids| ids.iter().any(|id| id == &s.shot_id))
                    .unwrap_or(true)
            })
            .collect();

        if selected_shots.is_empty()
            || req.shot_ids.as_ref().is_some_and(|ids| ids.len() != selected_shots.len())
        {
            return Err(HostError::invalid_args(
                "Flow shot IDs must be a non-empty list of distinct, known shots",
            ));
        }

        if !req.dry_run {
            let revision = FlowBatchScope::revision(&req.project_dir, &manifest)?;
            if let BatchSource::Resume(scope) = &source {
                if ledger.batch_scope.as_ref() != Some(scope) || scope.revision != revision
                    || !matches!(ledger.queue_state, FlowQueueState::PausedNeedsHuman | FlowQueueState::Running | FlowQueueState::CoolingDown)
                {
                    return Err(HostError::invalid_args("Flow batch was replaced before resume"));
                }
            } else {
                if matches!(source, BatchSource::ApprovedFrames) {
                    // The watcher may have polled before a different batch ran.
                    // Revalidate after acquiring both the worker and project locks.
                    let in_scope = match ledger.batch_scope.as_ref() {
                        Some(scope) => scope.revision == revision && selected_shots.iter()
                            .all(|shot| scope.shot_ids.contains(&shot.shot_id)),
                        None => false,
                    };
                    if !ledger.auto_advance_videos || !in_scope
                        || !matches!(ledger.queue_state, FlowQueueState::Idle | FlowQueueState::Completed)
                    {
                        return Err(HostError::invalid_args("Automatic Flow selection is no longer valid"));
                    }
                }
                ledger.batch_scope = Some(FlowBatchScope {
                    batch_id: Uuid::new_v4().to_string(),
                    stage: req.stage.clone(),
                    shot_ids: selected_shots.iter().map(|shot| shot.shot_id.clone()).collect(),
                    revision,
                });
                ledger.active_stage = Some(req.stage.clone());
                scope_changed = true;
            }
            self.inner.lock().unwrap().preview_paused = false;
        }

        // Apply IDENTICAL shot-eligibility gates for BOTH `dryRun: true` and `dryRun: false`:
        // 1. Skip already-completed shots unless `force: true`
        // 2. Refuse blind re-submission of previously `Submitted` shots whose outputs have not yet
        //    landed on disk unless caller explicitly confirms with `force: true`
        // 3. Stage 2 (`videos`) ALWAYS requires an approved start frame in `02_approved/{shot_id}.*`
        let mut skipped_completed_shots: Vec<String> = Vec::new();
        let mut unconfirmed_submitted_shots: Vec<String> = Vec::new();
        let mut missing_approval_shots: Vec<String> = Vec::new();
        let mut runnable_shots: Vec<&FlowShotDef> = Vec::new();

        let mut stale_shots = Vec::new();
        for shot in selected_shots {
            let rec_snapshot = ledger.shots.iter().find(|r| r.shot_id == shot.shot_id);
            if let Some(record) = rec_snapshot {
                let status = if req.stage == "images" {record.image_status} else {record.video_status};
                if status == ShotStageStatus::Stale && !req.force {
                    stale_shots.push(shot.shot_id.clone());
                    continue;
                }
            }
            if req.stage == "images" {
                let status = rec_snapshot.map(|r| r.image_status);
                if !req.force && status == Some(ShotStageStatus::Succeeded) {
                    skipped_completed_shots.push(shot.shot_id.clone());
                    continue;
                }
                if !req.force && status == Some(ShotStageStatus::Submitted) {
                    unconfirmed_submitted_shots.push(shot.shot_id.clone());
                    continue;
                }
            } else {
                let status = rec_snapshot.map(|r| r.video_status);
                if !req.force && status == Some(ShotStageStatus::Succeeded) {
                    skipped_completed_shots.push(shot.shot_id.clone());
                    continue;
                }
                if !req.force && status == Some(ShotStageStatus::Submitted) {
                    unconfirmed_submitted_shots.push(shot.shot_id.clone());
                    continue;
                }
                let has_approved = rec_snapshot
                    .and_then(|r| r.approved_frame_rel_path.as_ref())
                    .is_some();
                if !has_approved {
                    missing_approval_shots.push(shot.shot_id.clone());
                    continue;
                }
            }
            runnable_shots.push(shot);
        }

        let mut submitted_shots: Vec<String> = Vec::new();
        let mut cooldowns_inserted: usize = 0;
        let mut total_jitter_slept_ms: u64 = 0;

        // Allocate only under the project lock. Check the whole selection before
        // waking the browser. Replays and watcher transitions use the same ledger.
        let planned: Vec<_> = runnable_shots.iter().map(|s| &s.shot_id).collect();
        let limit = ledger.budget_block(&req.stage, planned.len(), manifest.defaults.candidates_per_shot);
        let blocked = if !stale_shots.is_empty() {
            Some("STALE_INPUTS")
        } else if !req.dry_run {
            limit
        } else { None };
        if let Some(reason) = blocked {
            return Ok(json!({
                "ok":false,"blockedReason":reason,"dryRun":req.dry_run,
                "projectId":manifest.project_id,"stage":req.stage,
                "staleShots":stale_shots,"plannedShots":planned,"actualSubmissionCount":0,
                "skippedCompletedShots":skipped_completed_shots,
                "missingApprovalShots":missing_approval_shots,
                "unconfirmedSubmittedShots":unconfirmed_submitted_shots,
                "submittedShots":[],"budgetUsage":ledger.budget_usage(),"budget":ledger.budget,
                "detail": if reason == "STALE_INPUTS" {
                    "Inputs changed. Review the affected shots and explicitly select them with force=true to regenerate."
                } else {
                    "Confirm cumulative project limits for imageRequests, candidatesPerShot and videoRequests before submitting. No shots were sent."
                }
            }));
        }

        // A stripped extension cannot run the browser-side preview. Return the
        // same disk eligibility and budget information without sending a frame.
        if req.dry_run && !self.inner.lock().unwrap().adapter_enabled {
            let ids: Vec<String> = planned.into_iter().cloned().collect();
            let mut preview = build_batch_result_json(
                &ledger,
                &req.stage,
                true,
                &ids,
                &skipped_completed_shots,
                &missing_approval_shots,
                &unconfirmed_submitted_shots,
                0,
                0,
            );
            preview["offline"] = json!(true);
            preview["submittedShots"] = json!([]);
            return Ok(preview);
        }

        // If no shots are eligible to submit (e.g., all skipped, unconfirmed-submitted, or awaiting `02_approved/`),
        // return immediately without waking Flow or flashing `Running` state.
        if runnable_shots.is_empty() {
            if !req.dry_run {
                let all_stage_done = is_all_stage_done(&ledger, &req.stage);
                let next_state = if all_stage_done {
                    FlowQueueState::Completed
                } else if !unconfirmed_submitted_shots.is_empty() {
                    FlowQueueState::PausedNeedsHuman
                } else {
                    FlowQueueState::Idle
                };
                if scope_changed
                    || ledger.current_shot_id.is_some()
                    || ledger.queue_state != next_state
                {
                    ledger.current_shot_id = None;
                    ledger.queue_state = next_state;
                    if !unconfirmed_submitted_shots.is_empty() {
                        ledger.pause_reason = Some("UNCONFIRMED_SUBMITTED_SHOTS".to_string());
                        ledger.pause_detail = Some(format!(
                            "Refusing to blindly re-submit previously submitted shots ({}) without confirmed disk outputs. Check Google Flow or pass force=true only after verifying no render/billing occurred.",
                            unconfirmed_submitted_shots.join(", ")
                        ));
                    } else {
                        ledger.pause_reason = None;
                        ledger.pause_detail = None;
                    }
                    ledger.updated_at_ms = now_ms();
                    write_json_atomic(&req.project_dir.join("jobs.json"), &ledger)?;
                }
                self.broadcast_batch_status(&ledger, Some(&req.stage), all_stage_done);
            }
            return Ok(build_batch_result_json(
                &ledger,
                &req.stage,
                req.dry_run,
                &submitted_shots,
                &skipped_completed_shots,
                &missing_approval_shots,
                &unconfirmed_submitted_shots,
                cooldowns_inserted,
                total_jitter_slept_ms,
            ));
        }

        let _active_guard = if !req.dry_run {
            let mut guard = self.inner.lock().unwrap();
            guard.pause_requested = false;
            guard.pause_reason = None;
            guard.last_active_project_dir = Some(req.project_dir.clone());
            guard.active_project_dir = Some(req.project_dir.clone());
            guard.active_session_id = session_id;
            Some(ActiveBatchGuard {
                inner: Arc::clone(&self.inner),
            })
        } else {
            None
        };

        // Pre-flight zero-credit safety check before spending any credits
        if !req.dry_run {
            // A prior process may have exited mid-shot. A failed inspection
            // must not release that attempt as though we had just rejected it.
            ledger.current_shot_id = None;
            let inspect_val = match self.inspect(true, true).await {
                Ok(value) => value,
                Err(err) => {
                    self.persist_paused_and_return(
                        &req.project_dir, &mut ledger, &req.stage, err.code.as_str(), &err.message,
                        &[], &skipped_completed_shots,
                    )?;
                    return Err(err);
                }
            };
            let authenticated = inspect_val
                .get("authenticated")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let broken_anchors: Vec<String> = inspect_val
                .get("brokenAnchors")
                .and_then(Value::as_array)
                .map(|a| {
                    a.iter()
                        .filter_map(Value::as_str)
                        .map(str::to_string)
                        .collect()
                })
                .unwrap_or_default();
            let credits = inspect_val.get("creditsRemaining").and_then(Value::as_u64);

            if !authenticated {
                return self.persist_paused_and_return(
                    &req.project_dir,
                    &mut ledger,
                    &req.stage,
                    "AUTH_REQUIRED",
                    "Google Flow is not signed in. Sign in within the Flow browser window and resume.",
                    &[],
                    &skipped_completed_shots,
                );
            }
            if !broken_anchors.is_empty() {
                return self.persist_paused_and_return(
                    &req.project_dir,
                    &mut ledger,
                    &req.stage,
                    "SELECTOR_BROKEN",
                    &format!(
                        "Required Flow DOM anchors missing: {}. Hot-patch ~/.gcb/selector-overrides.json if upstream UI changed.",
                        broken_anchors.join(", ")
                    ),
                    &[],
                    &skipped_completed_shots,
                );
            }
            if credits == Some(0) {
                return self.persist_paused_and_return(
                    &req.project_dir,
                    &mut ledger,
                    &req.stage,
                    "QUOTA_EXHAUSTED",
                    "Google Flow AI credits remaining is 0.",
                    &[],
                    &skipped_completed_shots,
                );
            }

            ledger.queue_state = FlowQueueState::Running;
            ledger.active_stage = Some(req.stage.clone());
            ledger.pause_reason = None;
            ledger.pause_detail = None;
            ledger.updated_at_ms = now_ms();
            write_json_atomic(&req.project_dir.join("jobs.json"), &ledger)?;
            self.broadcast_batch_status(&ledger, Some(&req.stage), true);
        }

        let mut consecutive_submitted: usize = 0;

        let pause_notify = Arc::clone(&self.inner.lock().unwrap().pause_notify);

        for shot in runnable_shots {
            if !req.dry_run {
                if let Some(reason) = self.take_pause_request_reason() {
                    return self.persist_paused_and_return(
                        &req.project_dir,
                        &mut ledger,
                        &req.stage,
                        &reason,
                        "Flow batch paused before starting next shot.",
                        &submitted_shots,
                        &skipped_completed_shots,
                    );
                }
            }

            // Apply batch cooldown after every `batch_size_before_cooldown` (4) consecutive submissions,
            // or apply 6–14s uniform random jitter between shots within a batch.
            // Both sleeps are immediately interruptible by `pause_queue` so pausing never submits another shot.
            if consecutive_submitted > 0 && !req.dry_run {
                let pacing = self.pacing_config();
                if consecutive_submitted % pacing.batch_size_before_cooldown == 0 {
                    let cooldown_ms = pacing.sample_batch_cooldown_ms();
                    cooldowns_inserted += 1;
                    ledger.queue_state = FlowQueueState::CoolingDown;
                    ledger.updated_at_ms = now_ms();
                    write_json_atomic(&req.project_dir.join("jobs.json"), &ledger)?;
                    self.broadcast_batch_status(&ledger, Some(&req.stage), true);
                    if cooldown_ms > 0 {
                        let notified = pause_notify.notified();
                        if !self.inner.lock().unwrap().pause_requested {
                            let _ = tokio::time::timeout(
                                Duration::from_millis(cooldown_ms),
                                notified,
                            )
                            .await;
                        }
                    }
                    if let Some(reason) = self.take_pause_request_reason() {
                        return self.persist_paused_and_return(
                            &req.project_dir,
                            &mut ledger,
                            &req.stage,
                            &reason,
                            "Flow batch paused during batch cooldown.",
                            &submitted_shots,
                            &skipped_completed_shots,
                        );
                    }
                    ledger.queue_state = FlowQueueState::Running;
                } else {
                    let jitter_ms = pacing.sample_shot_jitter_ms();
                    total_jitter_slept_ms += jitter_ms;
                    if jitter_ms > 0 {
                        let notified = pause_notify.notified();
                        if !self.inner.lock().unwrap().pause_requested {
                            let _ = tokio::time::timeout(
                                Duration::from_millis(jitter_ms),
                                notified,
                            )
                            .await;
                        }
                    }
                    if let Some(reason) = self.take_pause_request_reason() {
                        return self.persist_paused_and_return(
                            &req.project_dir,
                            &mut ledger,
                            &req.stage,
                            &reason,
                            "Flow batch paused during inter-shot jitter.",
                            &submitted_shots,
                            &skipped_completed_shots,
                        );
                    }
                }
            }

            let mut dispatched_inputs = None;
            if !req.dry_run {
                let current_manifest = load_manifest_from_dir(&req.project_dir)?;
                if current_manifest != manifest {
                    return self.persist_paused_and_return(&req.project_dir, &mut ledger, &req.stage,
                        "MANIFEST_CHANGED","Manifest changed during batch. Review shots before continuing.",
                        &submitted_shots,&skipped_completed_shots);
                }
                ledger.current_shot_id = Some(shot.shot_id.clone());
                let scope = ledger.batch_scope.as_ref()
                    .ok_or_else(|| HostError::invalid_protocol("Flow batch scope missing"))?;
                let attempt = FlowShotAttempt {
                    request_id: format!("flow-shot-{}-{}", shot.shot_id, Uuid::new_v4()),
                    batch_id: scope.batch_id.clone(),
                    stage: req.stage.clone(),
                    model: if req.stage == "images" {
                        manifest.defaults.image_model.clone()
                    } else {
                        manifest.defaults.video_model.clone()
                    },
                    output_count: if req.stage == "images" {
                        manifest.defaults.candidates_per_shot.clamp(1, 2)
                    } else {
                        1
                    },
                    reserved_at_ms: now_ms(),
                };
                if let Some(rec) = ledger.shot_mut(&shot.shot_id) {
                    let inputs = ShotInputs::capture(&req.project_dir,&manifest,shot,rec);
                    dispatched_inputs = Some(inputs);
                    rec.attempts.push(attempt);
                    rec.last_rpc_batch_id = None;
                    if req.stage == "images" {
                        rec.image_status = ShotStageStatus::Submitted;
                        rec.image_attempts += 1;
                    } else {
                        rec.video_status = ShotStageStatus::Submitted;
                        rec.video_attempts += 1;
                    }
                    rec.updated_at_ms = now_ms();
                }
                write_json_atomic(&req.project_dir.join("jobs.json"), &ledger)?;
                self.broadcast_batch_status(&ledger, Some(&req.stage), true);
            }

            let outcome = match self
                .execute_single_shot_with_self_heal(
                    &req.project_dir,
                    &manifest,
                    &ledger,
                    shot,
                    &req.stage,
                    req.dry_run,
                )
                .await
            {
                Ok(out) => out,
                Err(err) => {
                    if !req.dry_run {
                        // Never leave `jobs.json` wedged in `Running` on fatal error / timeout / disconnect
                        if let Some(rec) = ledger.shot_mut(&shot.shot_id) {
                            if req.stage == "images"
                                && rec.image_status == ShotStageStatus::Submitted
                            {
                                rec.image_status = ShotStageStatus::Failed;
                            } else if req.stage == "videos"
                                && rec.video_status == ShotStageStatus::Submitted
                            {
                                rec.video_status = ShotStageStatus::Failed;
                            }
                            rec.last_error = Some(err.message.clone());
                            rec.updated_at_ms = now_ms();
                        }
                        ledger.current_shot_id = None;
                        ledger.queue_state = if err.code == ErrorCode::HostUnavailable {
                            FlowQueueState::PausedNeedsHuman
                        } else {
                            FlowQueueState::Failed
                        };
                        ledger.pause_reason = Some(err.code.as_str().to_string());
                        ledger.pause_detail = Some(err.message.clone());
                        ledger.updated_at_ms = now_ms();
                        let _ = write_json_atomic(&req.project_dir.join("jobs.json"), &ledger);
                        self.broadcast_batch_status(&ledger, Some(&req.stage), false);
                    }
                    return Err(err);
                }
            };

            match outcome {
                ShotWaitOutcome::DryRunSubmitted {
                    reused_assets,
                    uploaded_assets,
                } => {
                    let _ = (&reused_assets, &uploaded_assets);
                    submitted_shots.push(shot.shot_id.clone());
                    consecutive_submitted += 1;
                }
                ShotWaitOutcome::Completed {
                    saved_rel_paths,
                    in_project_asset_ids,
                    candidate_asset_ids,
                    rpc_batch_id,
                } => {
                    let prefix = format!("{}/", ledger.project_dir_name);
                    let verified = saved_rel_paths.iter().all(|rel| {
                        let path = req.project_dir.join(rel.strip_prefix(&prefix).unwrap_or(rel));
                        std::fs::symlink_metadata(path).is_ok_and(|meta|meta.is_file() && meta.len() > 0)
                    });
                    if !verified || saved_rel_paths.is_empty() {
                        return self.persist_paused_and_return_ex(
                            &req.project_dir, &mut ledger, &req.stage, "DELIVERY_UNVERIFIED",
                            "Saved receipt has no matching non-empty file. Inspect the output before retrying.",
                            &submitted_shots, &skipped_completed_shots, true, rpc_batch_id.as_deref(),
                        );
                    }
                    submitted_shots.push(shot.shot_id.clone());
                    consecutive_submitted += 1;
                    if let Some(rec) = ledger.shot_mut(&shot.shot_id) {
                        if let (Some(prior), Some(current)) = (rec.inputs.as_mut(), dispatched_inputs) {
                            if req.stage == "images" { prior.image = current.image; }
                            else { prior.video = current.video; }
                        }
                        if req.stage == "images" {
                            rec.image_status = ShotStageStatus::Succeeded;
                            rec.candidate_rel_paths = saved_rel_paths;
                            if !in_project_asset_ids.is_empty() {
                                rec.in_project_asset_ids = in_project_asset_ids;
                            }
                            if !candidate_asset_ids.is_empty() {
                                rec.candidate_asset_ids.extend(candidate_asset_ids);
                            }
                        } else {
                            rec.video_status = ShotStageStatus::Succeeded;
                            rec.clip_rel_path = saved_rel_paths.into_iter().next();
                        }
                        if rpc_batch_id.is_some() {
                            rec.last_rpc_batch_id = rpc_batch_id;
                        }
                        rec.last_error = None;
                        rec.updated_at_ms = now_ms();
                    }
                    reconcile_ledger_with_disk(&req.project_dir, &manifest, &mut ledger);
                    write_json_atomic(&req.project_dir.join("jobs.json"), &ledger)?;
                    self.broadcast_batch_status(&ledger, Some(&req.stage), true);
                }
                ShotWaitOutcome::PausedNeedsHuman {
                    reason,
                    detail,
                    preserve_submitted_status,
                    rpc_batch_id,
                } => {
                    if req.dry_run {
                        return Ok(json!({
                            "ok": false,
                            "pausedNeedsHuman": true,
                            "reason": reason,
                            "detail": detail,
                            "projectId": ledger.project_id,
                            "stage": req.stage,
                            "dryRun": true,
                            "queueState": ledger.queue_state,
                            "submittedShots": submitted_shots,
                            "skippedCompletedShots": skipped_completed_shots,
                            "missingApprovalShots": missing_approval_shots,
                            "unconfirmedSubmittedShots": unconfirmed_submitted_shots,
                            "ledger": ledger,
                        }));
                    }
                    return self.persist_paused_and_return_ex(
                        &req.project_dir,
                        &mut ledger,
                        &req.stage,
                        &reason,
                        &detail,
                        &submitted_shots,
                        &skipped_completed_shots,
                        preserve_submitted_status,
                        rpc_batch_id.as_deref(),
                    );
                }
            }
        }

        if !req.dry_run {
            ledger.current_shot_id = None;
            reconcile_ledger_with_disk(&req.project_dir, &manifest, &mut ledger);
            let all_stage_done = is_all_stage_done(&ledger, &req.stage);
            ledger.queue_state = if all_stage_done {
                FlowQueueState::Completed
            } else {
                FlowQueueState::Idle
            };
            ledger.updated_at_ms = now_ms();
            write_json_atomic(&req.project_dir.join("jobs.json"), &ledger)?;
            self.broadcast_batch_status(&ledger, Some(&req.stage), all_stage_done);
        }

        Ok(build_batch_result_json(
            &ledger,
            &req.stage,
            req.dry_run,
            &submitted_shots,
            &skipped_completed_shots,
            &missing_approval_shots,
            &unconfirmed_submitted_shots,
            cooldowns_inserted,
            total_jitter_slept_ms,
        ))
    }

    fn persist_paused_and_return(
        &self,
        project_dir: &Path,
        ledger: &mut FlowJobsLedger,
        stage: &str,
        reason: &str,
        detail: &str,
        submitted_shots: &[String],
        skipped_shots: &[String],
    ) -> HostResult<Value> {
        self.persist_paused_and_return_ex(
            project_dir,
            ledger,
            stage,
            reason,
            detail,
            submitted_shots,
            skipped_shots,
            false,
            None,
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn persist_paused_and_return_ex(
        &self,
        project_dir: &Path,
        ledger: &mut FlowJobsLedger,
        stage: &str,
        reason: &str,
        detail: &str,
        submitted_shots: &[String],
        skipped_shots: &[String],
        preserve_submitted_status: bool,
        rpc_batch_id: Option<&str>,
    ) -> HostResult<Value> {
        ledger.queue_state = FlowQueueState::PausedNeedsHuman;
        ledger.active_stage = Some(stage.to_string());
        ledger.pause_reason = Some(reason.to_string());
        ledger.pause_detail = Some(detail.to_string());
        if let Some(ref cur_id) = ledger.current_shot_id.clone() {
            if let Some(rec) = ledger.shot_mut(cur_id) {
                if !preserve_submitted_status {
                    if stage == "images" && rec.image_status == ShotStageStatus::Submitted {
                        rec.image_status = ShotStageStatus::Pending;
                        if rec.attempts.last().is_some_and(|a| a.stage == "images") {
                            rec.attempts.pop();
                            rec.image_attempts = rec.image_attempts.saturating_sub(1);
                        }
                    } else if stage == "videos" && rec.video_status == ShotStageStatus::Submitted {
                        rec.video_status = if rec.approved_frame_rel_path.is_some() {
                            ShotStageStatus::Pending
                        } else {
                            ShotStageStatus::AwaitingApproval
                        };
                        if rec.attempts.last().is_some_and(|a| a.stage == "videos") {
                            rec.attempts.pop();
                            rec.video_attempts = rec.video_attempts.saturating_sub(1);
                        }
                    }
                }
                if let Some(batch_id) = rpc_batch_id {
                    rec.last_rpc_batch_id = Some(batch_id.to_string());
                }
                rec.last_error = Some(format!("[{reason}] {detail}"));
                rec.updated_at_ms = now_ms();
            }
        }
        ledger.current_shot_id = None;
        ledger.updated_at_ms = now_ms();
        write_json_atomic(&project_dir.join("jobs.json"), ledger)?;
        let _ = self.send_host_command("flow.pause_queue", json!({ "reason": reason }));
        self.broadcast_batch_status(ledger, Some(stage), true);

        Ok(json!({
            "ok": false,
            "pausedNeedsHuman": true,
            "reason": reason,
            "detail": detail,
            "preserveSubmittedStatus": preserve_submitted_status,
            "budgetUsage": ledger.budget_usage(),
            "projectId": ledger.project_id,
            "stage": stage,
            "queueState": ledger.queue_state,
            "submittedShots": submitted_shots,
            "skippedCompletedShots": skipped_shots,
            "ledger": ledger,
        }))
    }

    fn take_pause_request_reason(&self) -> Option<String> {
        let guard = self.inner.lock().unwrap();
        if guard.pause_requested {
            Some(
                guard
                    .pause_reason
                    .clone()
                    .unwrap_or_else(|| "USER_PAUSED".to_string()),
            )
        } else {
            None
        }
    }

    async fn execute_single_shot_with_self_heal(
        &self,
        project_dir: &Path,
        manifest: &FlowManifest,
        ledger: &FlowJobsLedger,
        shot: &FlowShotDef,
        stage: &str,
        dry_run: bool,
    ) -> HostResult<ShotWaitOutcome> {
        match self
            .execute_single_shot_once(project_dir, manifest, ledger, shot, stage, dry_run)
            .await
        {
            Ok(ShotAttemptOutcome::Outcome(outcome)) => Ok(outcome),
            Ok(ShotAttemptOutcome::TimedOut {
                submitted,
                rpc_batch_id,
                partial_saved_rel_paths,
                message,
            }) => {
                if dry_run {
                    return Err(HostError::timeout(message));
                }
                // 1. Before anything else, check disk so already-landed outputs are NEVER double-billed!
                let mut probe_ledger = ledger.clone();
                reconcile_ledger_with_disk(project_dir, manifest, &mut probe_ledger);
                if let Some(rec) = probe_ledger.shots.iter().find(|r| r.shot_id == shot.shot_id) {
                    let already_landed = if stage == "images" {
                        rec.image_status == ShotStageStatus::Succeeded
                    } else {
                        rec.video_status == ShotStageStatus::Succeeded
                    };
                    if already_landed {
                        let saved = if stage == "images" {
                            rec.candidate_rel_paths.clone()
                        } else {
                            rec.clip_rel_path.clone().into_iter().collect()
                        };
                        return Ok(ShotWaitOutcome::Completed {
                            saved_rel_paths: saved,
                            in_project_asset_ids: rec.in_project_asset_ids.clone(),
                            candidate_asset_ids: rec.candidate_asset_ids.clone(),
                            rpc_batch_id: rpc_batch_id.or_else(|| rec.last_rpc_batch_id.clone()),
                        });
                    }
                }
                let already_submitted_in_flow =
                    submitted || rpc_batch_id.is_some() || !partial_saved_rel_paths.is_empty();
                if let Some(reason) = self.take_pause_request_reason() {
                    return Ok(ShotWaitOutcome::PausedNeedsHuman {
                        reason,
                        detail: "Paused before retrying timed-out shot.".to_string(),
                        preserve_submitted_status: true,
                        rpc_batch_id,
                    });
                }
                // 2. CRITICAL ANTI-DOUBLE-SUBMIT GUARD:
                // Once `flow.shot_submitted` (or an RPC batch ID / partial saved file) has been received,
                // Flow may already have billed credits and rendered the media in the tab.
                // NEVER restart the tab and NEVER re-submit the shot automatically!
                if already_submitted_in_flow {
                    let batch_note = rpc_batch_id
                        .as_deref()
                        .map(|id| format!(" (rpcBatchId={id})"))
                        .unwrap_or_default();
                    return Ok(ShotWaitOutcome::PausedNeedsHuman {
                        reason: "SUBMITTED_DELIVERY_TIMEOUT".to_string(),
                        detail: format!(
                            "Shot '{}' ({}) was already submitted to Google Flow{} before timing out ({}). Refusing automatic tab restart & re-submission to prevent duplicate generation/billing; check the Flow window or Downloads and save the output into the project folder before resuming.",
                            shot.shot_id, stage, batch_note, message
                        ),
                        preserve_submitted_status: true,
                        rpc_batch_id,
                    });
                }
                // Missing acknowledgement does not prove the browser never clicked.
                // A lost receipt must not turn into another billed submission.
                Ok(ShotWaitOutcome::PausedNeedsHuman {
                    reason: "SUBMISSION_UNCONFIRMED".to_string(),
                    detail: format!(
                        "No acknowledgement for shot '{}' ({}). Check the Flow tab before retrying. {}",
                        shot.shot_id, stage, message
                    ),
                    preserve_submitted_status: true,
                    rpc_batch_id: None,
                })
            }
            Err(e) => Err(e),
        }
    }

    async fn execute_single_shot_once(
        &self,
        project_dir: &Path,
        manifest: &FlowManifest,
        ledger: &FlowJobsLedger,
        shot: &FlowShotDef,
        stage: &str,
        dry_run: bool,
    ) -> HostResult<ShotAttemptOutcome> {
        let dir_name = &ledger.project_dir_name;
        let rec = ledger.shots.iter().find(|r| r.shot_id == shot.shot_id);
        let request_id = if dry_run {
            format!("flow-preview-{}-{}", shot.shot_id, Uuid::new_v4())
        } else {
            rec.and_then(|r| r.attempts.last())
                .map(|attempt| attempt.request_id.clone())
                .ok_or_else(|| HostError::invalid_protocol("Flow attempt not reserved"))?
        };

        let (flow_stage, mode, composed_prompt, model, output_count, target_rel_paths, in_proj_ids, tickets) =
            if stage == "images" {
                let count = manifest.defaults.candidates_per_shot.clamp(1, 2);
                let mut rels = Vec::with_capacity(count as usize);
                for idx in 1..=count {
                    rels.push(format!(
                        "{dir_name}/{SUBDIR_CANDIDATES}/{}_v{idx}.png",
                        shot.shot_id
                    ));
                }
                let tickets = self
                    .issue_character_tickets(project_dir, manifest, shot, dry_run)
                    .await?;
                (
                    "image",
                    "text_to_image",
                    manifest.compose_image_prompt(shot),
                    manifest.defaults.image_model.clone(),
                    count,
                    rels,
                    Vec::<String>::new(),
                    tickets,
                )
            } else {
                let rel = format!("{dir_name}/{SUBDIR_CLIPS}/{}.mp4", shot.shot_id);
                let mut tickets = Vec::new();
                if let Some(approved_rel) = rec.and_then(|r| r.approved_frame_rel_path.as_deref()) {
                    let approved_abs = project_dir.join(approved_rel);
                    if approved_abs.is_file() {
                        let fname = approved_abs
                            .file_name()
                            .and_then(|s| s.to_str())
                            .unwrap_or("01.png");
                        let ticket = self
                            .asset_server
                            .issue_ticket(&approved_abs, Some(fname), "start_frame")
                            .await?;
                        tickets.push(ticket);
                    }
                }
                let char_tickets = self
                    .issue_character_tickets(project_dir, manifest, shot, dry_run)
                    .await?;
                let use_ingredients_mode = !char_tickets.is_empty();
                tickets.extend(char_tickets);

                // Only reuse an in-project asset card if `02_approved/{shot_id}.*` SHA-256 matches
                // that exact Stage-1 candidate (prevents reusing a rejected candidate or ignoring edits).
                let in_proj: Vec<String> = rec
                    .and_then(|r| match_approved_frame_in_project_asset_id(project_dir, r))
                    .into_iter()
                    .collect();
                let video_mode = if use_ingredients_mode && tickets.len() > 1 {
                    "ingredients_to_video"
                } else {
                    "frames_to_video"
                };
                (
                    "video",
                    video_mode,
                    manifest.compose_video_prompt(shot),
                    manifest.defaults.video_model.clone(),
                    1u8,
                    vec![rel],
                    in_proj,
                    tickets,
                )
            };

        let pacing = self.pacing_config();
        let timeout_ms = if flow_stage == "video" {
            pacing.video_render_timeout_ms
        } else {
            pacing.image_render_timeout_ms
        };

        // Issue single-use loopback PUT upload tickets so the extension can save generated
        // Flow media directly into the project directory WITHOUT triggering Chrome's "Save As" popup.
        let mut output_upload_tickets = Vec::new();
        if !dry_run {
            let upload_ttl = Duration::from_millis(timeout_ms.saturating_add(240_000));
            let dir_prefix = format!("{dir_name}/");
            for (idx, saved_rel) in target_rel_paths.iter().enumerate() {
                let project_rel = saved_rel
                    .strip_prefix(&dir_prefix)
                    .unwrap_or(saved_rel.as_str());
                let ticket = self
                    .asset_server
                    .issue_upload_ticket(
                        project_dir,
                        project_rel,
                        saved_rel,
                        idx + 1,
                        flow_stage,
                        Some(upload_ttl),
                    )
                    .await?;
                output_upload_tickets.push(ticket);
            }
        }

        let route_hint = ledger
            .pause_detail
            .as_deref()
            .and_then(extract_flow_route_hint)
            .or_else(|| {
                rec.and_then(|record| record.last_error.as_deref())
                    .and_then(extract_flow_route_hint)
            });

        let notify = Arc::new(Notify::new());
        {
            let mut guard = self.inner.lock().unwrap();
            guard.shot_trackers.insert(
                request_id.clone(),
                ActiveShotTracker {
                    expected_paths: target_rel_paths.clone(),
                    dry_run,
                    submitted: false,
                    rpc_batch_id: None,
                    reused_assets: Vec::new(),
                    uploaded_assets: Vec::new(),
                    saved_rel_paths: Vec::new(),
                    in_project_asset_ids: Vec::new(),
                    candidate_asset_ids: HashMap::new(),
                    paused: None,
                    notify: Arc::clone(&notify),
                },
            );
        }

        if let Err(send_err) = self.send_host_command(
            "flow.exec_shot",
            json!({
                "requestId": request_id,
                "projectId": manifest.project_id,
                "shotId": shot.shot_id,
                "stage": flow_stage,
                "mode": mode,
                "composedPrompt": composed_prompt,
                "routeHint": route_hint,
                "model": model,
                "aspectRatio": manifest.defaults.aspect_ratio,
                "outputCount": output_count,
                "dryRun": dry_run,
                "inProjectAssetIds": in_proj_ids,
                "loopbackAssetTickets": tickets,
                "outputUploadTickets": output_upload_tickets,
                "targetRelPaths": target_rel_paths,
                "timeoutMs": timeout_ms,
            }),
        ) {
            self.inner
                .lock()
                .unwrap()
                .shot_trackers
                .remove(&request_id);
            return Err(send_err);
        }

        // Allow generous wait budget above `timeout_ms` in production so human-click handoff (for 0-credit
        // `event.isTrusted` actions) plus generation render never prematurely times out in Rust,
        // while keeping small test timeouts responsive.
        let handoff_headroom_ms = if timeout_ms >= 30_000 {
            110_000
        } else {
            timeout_ms.min(50)
        };
        let deadline =
            tokio::time::Instant::now() + Duration::from_millis(timeout_ms + handoff_headroom_ms);
        loop {
            let snapshot_outcome = {
                let mut guard = self.inner.lock().unwrap();
                if let Some(tracker) = guard.shot_trackers.get(&request_id) {
                    if let Some((ref reason, ref detail)) = tracker.paused {
                        let out = ShotWaitOutcome::PausedNeedsHuman {
                            reason: reason.clone(),
                            detail: detail.clone(),
                            // Pausing the local worker cannot retract a click.
                            // Only a confirmed pre-submission rejection (before `flow.shot_submitted`,
                            // with no RPC batch ID and no saved files) permits releasing the reservation.
                            preserve_submitted_status: !tracker.dry_run
                                && (!matches!(
                                    reason.as_str(),
                                    "START_FRAME_ATTACH_FAILED"
                                        | "SELECTOR_BROKEN"
                                        | "RATE_LIMITED_429"
                                        | "AUTH_REQUIRED"
                                        | "QUOTA_EXHAUSTED"
                                        | "CAPTCHA_DETECTED"
                                )
                                    || tracker.submitted
                                    || tracker.rpc_batch_id.is_some()
                                    || !tracker.saved_rel_paths.is_empty()),
                            rpc_batch_id: tracker.rpc_batch_id.clone(),
                        };
                        guard.shot_trackers.remove(&request_id);
                        Some(out)
                    } else if tracker.dry_run && tracker.submitted {
                        let out = ShotWaitOutcome::DryRunSubmitted {
                            reused_assets: tracker.reused_assets.clone(),
                            uploaded_assets: tracker.uploaded_assets.clone(),
                        };
                        guard.shot_trackers.remove(&request_id);
                        Some(out)
                    } else if !tracker.dry_run
                        && tracker.saved_rel_paths.len() >= tracker.expected_paths.len()
                    {
                        let out = ShotWaitOutcome::Completed {
                            saved_rel_paths: tracker.saved_rel_paths.clone(),
                            in_project_asset_ids: tracker.in_project_asset_ids.clone(),
                            candidate_asset_ids: tracker.candidate_asset_ids.clone(),
                            rpc_batch_id: tracker.rpc_batch_id.clone(),
                        };
                        guard.shot_trackers.remove(&request_id);
                        Some(out)
                    } else {
                        None
                    }
                } else {
                    None
                }
            };

            if let Some(done) = snapshot_outcome {
                return Ok(ShotAttemptOutcome::Outcome(done));
            }

            if tokio::time::Instant::now() >= deadline {
                let removed = self
                    .inner
                    .lock()
                    .unwrap()
                    .shot_trackers
                    .remove(&request_id);
                let (submitted, rpc_batch_id, partial_saved_rel_paths) = match removed {
                    Some(t) => (t.submitted, t.rpc_batch_id, t.saved_rel_paths),
                    None => (false, None, Vec::new()),
                };
                return Ok(ShotAttemptOutcome::TimedOut {
                    submitted,
                    rpc_batch_id,
                    partial_saved_rel_paths,
                    message: format!(
                        "Timed out waiting {}ms for Flow shot '{}' ({})",
                        timeout_ms, shot.shot_id, flow_stage
                    ),
                });
            }

            let wait_fut = notify.notified();
            let _ = tokio::time::timeout_at(deadline, wait_fut).await;
        }
    }

    async fn issue_character_tickets(
        &self,
        project_dir: &Path,
        manifest: &FlowManifest,
        shot: &FlowShotDef,
        dry_run: bool,
    ) -> HostResult<Vec<LoopbackAssetTicket>> {
        let mut tickets = Vec::new();
        if shot.character_refs.is_empty() {
            return Ok(tickets);
        }
        let cmap = manifest.character_map();
        for cref in &shot.character_refs {
            let Some(ch) = cmap.get(cref.as_str()) else {
                continue;
            };
            let candidate_path = resolve_safe_character_ref_path(project_dir, &ch.id, &ch.ref_path)?;
            if candidate_path.is_file() {
                let fname = candidate_path
                    .file_name()
                    .and_then(|s| s.to_str())
                    .unwrap_or("character.png");
                let ticket = self
                    .asset_server
                    .issue_ticket(&candidate_path, Some(fname), "ingredient")
                    .await?;
                tickets.push(ticket);
            } else if !dry_run {
                // Character ref image is optional if not yet created on disk; prompt_desc still locks appearance
                tracing::debug!(
                    "Character reference image '{}' not found on disk; relying on prompt_desc",
                    candidate_path.display()
                );
            }
        }
        Ok(tickets)
    }
}

fn normalize_candidate_rel_path(saved_rel: &str) -> String {
    let norm = saved_rel.trim().replace('\\', "/");
    if let Some(idx) = norm.find(SUBDIR_CANDIDATES) {
        return norm[idx..].to_string();
    }
    norm
}

fn flow_saved_path_matches(expected: &str, saved: &str) -> bool {
    let expected = expected.trim().replace('\\', "/");
    let saved = saved.trim().replace('\\', "/");
    if expected == saved {
        return true;
    }

    let expected_path = Path::new(&expected);
    let saved_path = Path::new(&saved);
    let Some(expected_parent) = expected_path.parent() else {
        return false;
    };
    let Some(saved_parent) = saved_path.parent() else {
        return false;
    };
    if expected_parent != saved_parent
        || expected_path.file_stem() != saved_path.file_stem()
        || flow_media_extension_kind(expected_path.extension())
            != flow_media_extension_kind(saved_path.extension())
        || flow_media_extension_kind(expected_path.extension()).is_none()
    {
        return false;
    }
    true
}

fn flow_media_extension_kind(ext: Option<&std::ffi::OsStr>) -> Option<&'static str> {
    ext.and_then(|value| value.to_str())
        .and_then(|value| match value.to_ascii_lowercase().as_str() {
            "png" | "jpg" | "jpeg" | "webp" => Some("image"),
            "mp4" | "webm" => Some("video"),
            _ => None,
        })
}

/// Resolves a character reference image path while strictly enforcing the FlowStudio directory boundary
/// (rejecting absolute paths, `../../` escapes, symlinks pointing outside FlowStudio, sensitive files,
/// and non-image extensions).
pub(super) fn resolve_safe_character_ref_path(
    project_dir: &Path,
    char_id: &str,
    ref_path: &str,
) -> HostResult<PathBuf> {
    validate_character_ref_path_syntax(char_id, ref_path)?;
    let joined = project_dir.join(ref_path.trim());
    let allowed_root = project_dir.parent().unwrap_or(project_dir);
    let canon_root = std::fs::canonicalize(allowed_root).map_err(|e| {
        HostError::invalid_path(format!(
            "Cannot canonicalize FlowStudio boundary '{}': {e}",
            allowed_root.display()
        ))
    })?;
    if joined.exists() || std::fs::symlink_metadata(&joined).is_ok() {
        let canon_cand = std::fs::canonicalize(&joined).map_err(|e| {
            HostError::invalid_path(format!(
                "Cannot canonicalize character ref '{}': {e}",
                joined.display()
            ))
        })?;
        if !canon_cand.starts_with(&canon_root) {
            return Err(HostError::permission_denied(format!(
                "Character '{char_id}' ref_path '{ref_path}' escapes authorized FlowStudio directory '{}'",
                canon_root.display()
            )));
        }
        return Ok(canon_cand);
    }
    Ok(joined)
}

fn is_all_stage_done(ledger: &FlowJobsLedger, stage: &str) -> bool {
    if stage == "images" {
        ledger
            .shots
            .iter()
            .all(|s| s.image_status == ShotStageStatus::Succeeded)
    } else {
        ledger
            .shots
            .iter()
            .all(|s| s.video_status == ShotStageStatus::Succeeded)
    }
}

#[allow(clippy::too_many_arguments)]
fn build_batch_result_json(
    ledger: &FlowJobsLedger,
    stage: &str,
    dry_run: bool,
    submitted_shots: &[String],
    skipped_completed_shots: &[String],
    missing_approval_shots: &[String],
    unconfirmed_submitted_shots: &[String],
    cooldowns_inserted: usize,
    total_jitter_slept_ms: u64,
) -> Value {
    let blocked_by_unconfirmed =
        submitted_shots.is_empty() && !unconfirmed_submitted_shots.is_empty();
    let blocked_by_missing_approvals =
        submitted_shots.is_empty() && !missing_approval_shots.is_empty();
    let mut payload = json!({
        "ok": !blocked_by_missing_approvals && !blocked_by_unconfirmed,
        "projectId": ledger.project_id,
        "stage": stage,
        "dryRun": dry_run,
        "queueState": ledger.queue_state,
        "autoAdvanceVideos": ledger.auto_advance_videos,
        "budgetUsage":ledger.budget_usage(),
        "budget":ledger.budget,
        "plannedShots":submitted_shots,
        "actualSubmissionCount": if dry_run {0} else {submitted_shots.len()},
        "staleShots":[],
        "submittedShots": submitted_shots,
        "skippedCompletedShots": skipped_completed_shots,
        "missingApprovalShots": missing_approval_shots,
        "unconfirmedSubmittedShots": unconfirmed_submitted_shots,
        "batchCooldownsInserted": cooldowns_inserted,
        "totalJitterSleptMs": total_jitter_slept_ms,
        "ledger": ledger,
    });
    if let Some(obj) = payload.as_object_mut() {
        let mut details: Vec<String> = Vec::new();
        if !unconfirmed_submitted_shots.is_empty() {
            if blocked_by_unconfirmed {
                obj.insert(
                    "blockedReason".to_string(),
                    json!("UNCONFIRMED_SUBMITTED_SHOTS"),
                );
            }
            details.push(format!(
                "Refusing to blindly re-submit previously submitted shots ({}) whose outputs have not yet landed on disk. Verify the Flow window/Downloads and place finished outputs into the project folder, or pass force=true only after confirming Flow did not render/bill them.",
                unconfirmed_submitted_shots.join(", ")
            ));
        }
        if !missing_approval_shots.is_empty() {
            obj.insert("approvalRequired".to_string(), json!(true));
            if blocked_by_missing_approvals && !blocked_by_unconfirmed {
                obj.insert(
                    "blockedReason".to_string(),
                    json!("MISSING_APPROVED_FRAMES"),
                );
            }
            details.push(format!(
                "Stage 2 ('videos') requires approved start frames in 02_approved/{{shot_id}}.{{png,jpg,jpeg,webp}} for shots: {}. Copy/rename selected frames from 01_candidates/ into 02_approved/ before running Stage 2 (autoAdvanceVideos only watches 02_approved/ and does not auto-copy 01_candidates/).",
                missing_approval_shots.join(", ")
            ));
        }
        if !details.is_empty() {
            obj.insert("detail".to_string(), json!(details.join(" ")));
        }
    }
    payload
}

fn count_completed_shots(ledger: &FlowJobsLedger, stage: Option<&str>) -> usize {
    match stage {
        Some("videos") => ledger
            .shots
            .iter()
            .filter(|s| s.video_status == ShotStageStatus::Succeeded)
            .count(),
        _ => ledger
            .shots
            .iter()
            .filter(|s| s.image_status == ShotStageStatus::Succeeded)
            .count(),
    }
}

#[cfg(test)]
mod tests {
    use super::{flow_saved_path_matches, ActiveShotTracker, FlowAssetServer, FlowOrchestrator};
    use serde_json::json;
    use std::sync::Arc;
    use std::time::Duration;
    use tokio::sync::Notify;

    #[test]
    fn accepts_actual_flow_image_extension_change_for_same_variant() {
        assert!(flow_saved_path_matches(
            "jing-ye-si-shot02/01_candidates/02_v1.png",
            "jing-ye-si-shot02/01_candidates/02_v1.webp",
        ));
        assert!(flow_saved_path_matches(
            "jing-ye-si-shot02\\01_candidates\\02_v1.png",
            "jing-ye-si-shot02/01_candidates/02_v1.JPG",
        ));
        assert!(flow_saved_path_matches(
            "jing-ye-si-shot02/03_clips/02.mp4",
            "jing-ye-si-shot02/03_clips/02.webm",
        ));
    }

    #[test]
    fn does_not_match_a_different_variant_or_stage() {
        assert!(!flow_saved_path_matches(
            "jing-ye-si-shot02/01_candidates/02_v1.png",
            "jing-ye-si-shot02/01_candidates/02_v2.webp",
        ));
        assert!(!flow_saved_path_matches(
            "jing-ye-si-shot02/01_candidates/02_v1.png",
            "jing-ye-si-shot02/03_clips/02_v1.mp4",
        ));
        assert!(!flow_saved_path_matches(
            "jing-ye-si-shot02/01_candidates/02_v1.png",
            "other-project/01_candidates/02_v1.webp",
        ));
    }

    #[test]
    fn asset_saved_event_completes_tracker_with_actual_webp_path() {
        let orchestrator = FlowOrchestrator::new(FlowAssetServer::new(Duration::from_secs(30)));
        let request_id = "flow-shot-02-test";
        orchestrator.inner.lock().unwrap().shot_trackers.insert(
            request_id.to_string(),
            ActiveShotTracker {
                expected_paths: vec!["jing-ye-si-shot02/01_candidates/02_v1.png".to_string()],
                dry_run: false,
                submitted: true,
                rpc_batch_id: None,
                reused_assets: Vec::new(),
                uploaded_assets: Vec::new(),
                saved_rel_paths: Vec::new(),
                in_project_asset_ids: Vec::new(),
                candidate_asset_ids: std::collections::HashMap::new(),
                paused: None,
                notify: Arc::new(Notify::new()),
            },
        );

        let response = orchestrator
            .handle_extension_event(&json!({
                "type": "flow.asset_saved",
                "requestId": request_id,
                "shotId": "02",
                "variantIndex": 1,
                "savedRelPath": "jing-ye-si-shot02/01_candidates/02_v1.webp"
            }))
            .unwrap();

        assert_eq!(response["receivedType"], "flow.asset_saved");
        let guard = orchestrator.inner.lock().unwrap();
        let tracker = guard.shot_trackers.get(request_id).unwrap();
        assert_eq!(
            tracker.saved_rel_paths,
            vec!["jing-ye-si-shot02/01_candidates/02_v1.webp"]
        );
    }
}
