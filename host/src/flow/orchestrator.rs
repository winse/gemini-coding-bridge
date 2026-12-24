use super::asset_server::{FlowAssetServer, LoopbackAssetTicket};
use super::manifest::{
    load_manifest_from_dir, load_or_init_jobs_ledger, reconcile_ledger_with_disk,
    write_json_atomic, FlowJobsLedger, FlowManifest, FlowQueueState, FlowShotDef, ShotStageStatus,
    SUBDIR_CANDIDATES, SUBDIR_CLIPS,
};
use crate::error::{ErrorCode, HostError, HostResult};
use crate::transport::{HostCommandFrame, OutboundNativeFrame, MAX_FRAME_BYTES};
use crate::workspace::now_ms;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::{mpsc, oneshot, Notify, Semaphore};
use uuid::Uuid;

pub const DEFAULT_MAX_CONCURRENT_FLOW_TASKS: usize = 1;
pub const HARD_MAX_CONCURRENT_FLOW_TASKS: usize = 2;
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
}

enum ShotWaitOutcome {
    DryRunSubmitted {
        reused_assets: Vec<String>,
        uploaded_assets: Vec<String>,
    },
    Completed {
        saved_rel_paths: Vec<String>,
        in_project_asset_ids: Vec<String>,
        rpc_batch_id: Option<String>,
    },
    PausedNeedsHuman {
        reason: String,
        detail: String,
    },
}

struct ActiveShotTracker {
    expected_variants: usize,
    dry_run: bool,
    submitted: bool,
    rpc_batch_id: Option<String>,
    reused_assets: Vec<String>,
    uploaded_assets: Vec<String>,
    saved_rel_paths: Vec<String>,
    in_project_asset_ids: Vec<String>,
    paused: Option<(String, String)>,
    notify: Arc<Notify>,
}

struct OrchestratorInner {
    pacing: FlowPacingConfig,
    outbound_tx: Option<mpsc::UnboundedSender<OutboundNativeFrame>>,
    inspect_waiters: HashMap<String, oneshot::Sender<Value>>,
    restart_waiters: HashMap<String, oneshot::Sender<Value>>,
    shot_trackers: HashMap<String, ActiveShotTracker>,
    pause_requested: bool,
    last_active_project_dir: Option<PathBuf>,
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
                inspect_waiters: HashMap::new(),
                restart_waiters: HashMap::new(),
                shot_trackers: HashMap::new(),
                pause_requested: false,
                last_active_project_dir: None,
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
        self.inner.lock().unwrap().outbound_tx = Some(tx);
    }

    pub fn detach_outbound_sender(&self) {
        self.inner.lock().unwrap().outbound_tx = None;
    }

    pub fn is_extension_connected(&self) -> bool {
        self.inner
            .lock()
            .unwrap()
            .outbound_tx
            .as_ref()
            .map(|tx| !tx.is_closed())
            .unwrap_or(false)
    }

    fn send_host_command(&self, method: &str, params: Value) -> HostResult<String> {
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
                    if !saved_rel.is_empty() && !tracker.saved_rel_paths.contains(&saved_rel) {
                        tracker.saved_rel_paths.push(saved_rel);
                    }
                    if let Some(id) = asset_id {
                        if !id.is_empty() && !tracker.in_project_asset_ids.contains(&id) {
                            tracker.in_project_asset_ids.push(id);
                        }
                    }
                    if tracker.saved_rel_paths.len() >= tracker.expected_variants {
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
                    guard.pause_requested = true;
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

    pub fn pause_queue(
        &self,
        project_dir: Option<&Path>,
        reason: Option<&str>,
    ) -> HostResult<Value> {
        let resolved_dir = project_dir
            .map(Path::to_path_buf)
            .or_else(|| self.inner.lock().unwrap().last_active_project_dir.clone());

        {
            let mut guard = self.inner.lock().unwrap();
            guard.pause_requested = true;
            for tracker in guard.shot_trackers.values_mut() {
                tracker.paused = Some((
                    "USER_PAUSED".to_string(),
                    reason.unwrap_or("Paused by user").to_string(),
                ));
                tracker.notify.notify_waiters();
            }
        }

        let _ = self.send_host_command(
            "flow.pause_queue",
            json!({ "reason": reason.unwrap_or("USER_PAUSED") }),
        );

        if let Some(dir) = resolved_dir {
            if let Ok(manifest) = load_manifest_from_dir(&dir) {
                if let Ok(mut ledger) = load_or_init_jobs_ledger(&dir, &manifest) {
                    ledger.queue_state = FlowQueueState::PausedNeedsHuman;
                    ledger.pause_reason = Some(reason.unwrap_or("USER_PAUSED").to_string());
                    ledger.pause_detail = Some("Flow batch paused; call resume to continue.".to_string());
                    ledger.updated_at_ms = now_ms();
                    let _ = write_json_atomic(&dir.join("jobs.json"), &ledger);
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
        let dir = project_dir
            .map(Path::to_path_buf)
            .or_else(|| self.inner.lock().unwrap().last_active_project_dir.clone())
            .ok_or_else(|| {
                HostError::invalid_args("No active or remembered Flow project directory to resume")
            })?;

        let manifest = load_manifest_from_dir(&dir)?;
        let ledger = load_or_init_jobs_ledger(&dir, &manifest)?;
        let stage = ledger
            .active_stage
            .clone()
            .unwrap_or_else(|| "images".to_string());

        self.run_batch(FlowBatchRunRequest {
            project_dir: dir,
            stage,
            shot_ids: None,
            dry_run: false,
            force: false,
            auto_advance_videos: Some(ledger.auto_advance_videos),
        })
        .await
    }

    /// Runs a batch of Stage 1 (`images`) or Stage 2 (`videos`) shots with automatic >4 batch splitting,
    /// 6–14s random inter-shot jitter, 25–40s batch cooldown, and `paused_needs_human` circuit breaker.
    pub async fn run_batch(&self, req: FlowBatchRunRequest) -> HostResult<Value> {
        if !matches!(req.stage.as_str(), "images" | "videos") {
            return Err(HostError::invalid_args(format!(
                "Invalid flow_batch_run stage '{}' (expected 'images' or 'videos')",
                req.stage
            )));
        }

        let _permit = self
            .concurrency_sem
            .clone()
            .acquire_owned()
            .await
            .map_err(|_| HostError::unknown_outcome("Flow concurrency semaphore closed"))?;

        let manifest = load_manifest_from_dir(&req.project_dir)?;
        let mut ledger = load_or_init_jobs_ledger(&req.project_dir, &manifest)?;
        if let Some(auto_adv) = req.auto_advance_videos {
            ledger.auto_advance_videos = auto_adv;
        }

        {
            let mut guard = self.inner.lock().unwrap();
            guard.pause_requested = false;
            guard.last_active_project_dir = Some(req.project_dir.clone());
        }

        // Pre-flight zero-credit safety check before spending any credits
        if !req.dry_run {
            let inspect_val = self.inspect(true, true).await?;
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
                    &[],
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
                    &[],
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
                    &[],
                );
            }
        }

        // Determine target shot list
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

        if selected_shots.is_empty() {
            return Err(HostError::invalid_args(
                "No matching shots found in manifest.json for requested shot_ids",
            ));
        }

        reconcile_ledger_with_disk(&req.project_dir, &manifest, &mut ledger);
        ledger.queue_state = FlowQueueState::Running;
        ledger.active_stage = Some(req.stage.clone());
        ledger.pause_reason = None;
        ledger.pause_detail = None;
        ledger.updated_at_ms = now_ms();
        write_json_atomic(&req.project_dir.join("jobs.json"), &ledger)?;
        self.broadcast_batch_status(&ledger, Some(&req.stage), true);

        let mut submitted_shots: Vec<String> = Vec::new();
        let mut skipped_completed_shots: Vec<String> = Vec::new();
        let mut missing_approval_shots: Vec<String> = Vec::new();
        let mut consecutive_submitted: usize = 0;
        let mut cooldowns_inserted: usize = 0;
        let mut total_jitter_slept_ms: u64 = 0;

        for shot in selected_shots {
            if self.inner.lock().unwrap().pause_requested {
                break;
            }

            let rec_snapshot = ledger
                .shots
                .iter()
                .find(|r| r.shot_id == shot.shot_id)
                .cloned();

            if req.stage == "images" {
                if !req.force
                    && !req.dry_run
                    && rec_snapshot
                        .as_ref()
                        .map(|r| r.image_status == ShotStageStatus::Succeeded)
                        .unwrap_or(false)
                {
                    skipped_completed_shots.push(shot.shot_id.clone());
                    continue;
                }
            } else {
                // Stage 2 ("videos"): skip already-rendered clips on disk; require `02_approved/{shot_id}.png`
                if !req.force
                    && !req.dry_run
                    && rec_snapshot
                        .as_ref()
                        .map(|r| r.video_status == ShotStageStatus::Succeeded)
                        .unwrap_or(false)
                {
                    skipped_completed_shots.push(shot.shot_id.clone());
                    continue;
                }
                let has_approved = rec_snapshot
                    .as_ref()
                    .and_then(|r| r.approved_frame_rel_path.as_ref())
                    .is_some();
                if !has_approved && !req.dry_run {
                    missing_approval_shots.push(shot.shot_id.clone());
                    continue;
                }
            }

            // Apply batch cooldown after every `batch_size_before_cooldown` (4) consecutive submissions,
            // or apply 6–14s uniform random jitter between shots within a batch.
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
                        tokio::time::sleep(Duration::from_millis(cooldown_ms)).await;
                    }
                    ledger.queue_state = FlowQueueState::Running;
                } else {
                    let jitter_ms = pacing.sample_shot_jitter_ms();
                    total_jitter_slept_ms += jitter_ms;
                    if jitter_ms > 0 {
                        tokio::time::sleep(Duration::from_millis(jitter_ms)).await;
                    }
                }
            }

            ledger.current_shot_id = Some(shot.shot_id.clone());
            if let Some(rec) = ledger.shot_mut(&shot.shot_id) {
                if req.stage == "images" {
                    rec.image_status = ShotStageStatus::Submitted;
                    if !req.dry_run {
                        rec.image_attempts += 1;
                    }
                } else {
                    rec.video_status = ShotStageStatus::Submitted;
                    if !req.dry_run {
                        rec.video_attempts += 1;
                    }
                }
                rec.updated_at_ms = now_ms();
            }
            write_json_atomic(&req.project_dir.join("jobs.json"), &ledger)?;
            self.broadcast_batch_status(&ledger, Some(&req.stage), true);

            let outcome = self
                .execute_single_shot_with_self_heal(
                    &req.project_dir,
                    &manifest,
                    &ledger,
                    shot,
                    &req.stage,
                    req.dry_run,
                )
                .await?;

            match outcome {
                ShotWaitOutcome::DryRunSubmitted { reused_assets, uploaded_assets } => {
                    let _ = (&reused_assets, &uploaded_assets);
                    submitted_shots.push(shot.shot_id.clone());
                    consecutive_submitted += 1;
                    if let Some(rec) = ledger.shot_mut(&shot.shot_id) {
                        // Restore pre-dryRun status so dryRun doesn't mark unrendered files as Succeeded
                        rec.image_status = rec_snapshot
                            .as_ref()
                            .map(|r| r.image_status)
                            .unwrap_or(ShotStageStatus::Pending);
                        rec.video_status = rec_snapshot
                            .as_ref()
                            .map(|r| r.video_status)
                            .unwrap_or(ShotStageStatus::AwaitingApproval);
                    }
                }
                ShotWaitOutcome::Completed {
                    saved_rel_paths,
                    in_project_asset_ids,
                    rpc_batch_id,
                } => {
                    submitted_shots.push(shot.shot_id.clone());
                    consecutive_submitted += 1;
                    if let Some(rec) = ledger.shot_mut(&shot.shot_id) {
                        if req.stage == "images" {
                            rec.image_status = ShotStageStatus::Succeeded;
                            rec.candidate_rel_paths = saved_rel_paths;
                            if !in_project_asset_ids.is_empty() {
                                rec.in_project_asset_ids = in_project_asset_ids;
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
                ShotWaitOutcome::PausedNeedsHuman { reason, detail } => {
                    return self.persist_paused_and_return(
                        &req.project_dir,
                        &mut ledger,
                        &req.stage,
                        &reason,
                        &detail,
                        &submitted_shots,
                        &skipped_completed_shots,
                    );
                }
            }
        }

        ledger.current_shot_id = None;
        reconcile_ledger_with_disk(&req.project_dir, &manifest, &mut ledger);
        let all_stage_done = if req.stage == "images" {
            ledger
                .shots
                .iter()
                .all(|s| s.image_status == ShotStageStatus::Succeeded)
        } else {
            ledger
                .shots
                .iter()
                .all(|s| s.video_status == ShotStageStatus::Succeeded)
        };
        ledger.queue_state = if req.dry_run {
            FlowQueueState::Idle
        } else if all_stage_done {
            FlowQueueState::Completed
        } else {
            FlowQueueState::Idle
        };
        ledger.updated_at_ms = now_ms();
        write_json_atomic(&req.project_dir.join("jobs.json"), &ledger)?;
        self.broadcast_batch_status(&ledger, Some(&req.stage), !req.dry_run && all_stage_done);

        Ok(json!({
            "ok": true,
            "projectId": ledger.project_id,
            "stage": req.stage,
            "dryRun": req.dry_run,
            "queueState": ledger.queue_state,
            "submittedShots": submitted_shots,
            "skippedCompletedShots": skipped_completed_shots,
            "missingApprovalShots": missing_approval_shots,
            "batchCooldownsInserted": cooldowns_inserted,
            "totalJitterSleptMs": total_jitter_slept_ms,
            "ledger": ledger,
        }))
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
        ledger.queue_state = FlowQueueState::PausedNeedsHuman;
        ledger.active_stage = Some(stage.to_string());
        ledger.pause_reason = Some(reason.to_string());
        ledger.pause_detail = Some(detail.to_string());
        if let Some(ref cur_id) = ledger.current_shot_id.clone() {
            if let Some(rec) = ledger.shot_mut(cur_id) {
                if stage == "images" && rec.image_status == ShotStageStatus::Submitted {
                    rec.image_status = ShotStageStatus::Pending;
                } else if stage == "videos" && rec.video_status == ShotStageStatus::Submitted {
                    rec.video_status = ShotStageStatus::Pending;
                }
                rec.last_error = Some(format!("[{reason}] {detail}"));
            }
        }
        ledger.updated_at_ms = now_ms();
        write_json_atomic(&project_dir.join("jobs.json"), ledger)?;
        let _ = self.send_host_command("flow.pause_queue", json!({ "reason": reason }));
        self.broadcast_batch_status(ledger, Some(stage), true);

        Ok(json!({
            "ok": false,
            "pausedNeedsHuman": true,
            "reason": reason,
            "detail": detail,
            "projectId": ledger.project_id,
            "stage": stage,
            "queueState": ledger.queue_state,
            "submittedShots": submitted_shots,
            "skippedCompletedShots": skipped_shots,
            "ledger": ledger,
        }))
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
            Ok(outcome) => Ok(outcome),
            Err(first_err) if !dry_run => {
                // Tab self-healing (`/flow-restart`): reload unresponsive Flow tab once and retry shot
                let _ = self.restart_tab().await;
                self.execute_single_shot_once(project_dir, manifest, ledger, shot, stage, dry_run)
                    .await
                    .map_err(|retry_err| {
                        HostError::timeout(format!(
                            "Shot '{}' failed after Flow tab self-heal restart (initial: {}; retry: {})",
                            shot.shot_id, first_err.message, retry_err.message
                        ))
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
    ) -> HostResult<ShotWaitOutcome> {
        let request_id = format!("flow-shot-{}-{}", shot.shot_id, Uuid::new_v4());
        let dir_name = &ledger.project_dir_name;
        let rec = ledger.shots.iter().find(|r| r.shot_id == shot.shot_id);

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

                let in_proj = rec
                    .map(|r| r.in_project_asset_ids.clone())
                    .unwrap_or_default();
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

        let notify = Arc::new(Notify::new());
        {
            let mut guard = self.inner.lock().unwrap();
            guard.shot_trackers.insert(
                request_id.clone(),
                ActiveShotTracker {
                    expected_variants: target_rel_paths.len(),
                    dry_run,
                    submitted: false,
                    rpc_batch_id: None,
                    reused_assets: Vec::new(),
                    uploaded_assets: Vec::new(),
                    saved_rel_paths: Vec::new(),
                    in_project_asset_ids: Vec::new(),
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
                "model": model,
                "aspectRatio": manifest.defaults.aspect_ratio,
                "outputCount": output_count,
                "dryRun": dry_run,
                "inProjectAssetIds": in_proj_ids,
                "loopbackAssetTickets": tickets,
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

        let deadline = tokio::time::Instant::now() + Duration::from_millis(timeout_ms + 5_000);
        loop {
            let snapshot_outcome = {
                let mut guard = self.inner.lock().unwrap();
                if let Some(tracker) = guard.shot_trackers.get(&request_id) {
                    if let Some((ref reason, ref detail)) = tracker.paused {
                        let out = ShotWaitOutcome::PausedNeedsHuman {
                            reason: reason.clone(),
                            detail: detail.clone(),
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
                        && tracker.saved_rel_paths.len() >= tracker.expected_variants
                    {
                        let out = ShotWaitOutcome::Completed {
                            saved_rel_paths: tracker.saved_rel_paths.clone(),
                            in_project_asset_ids: tracker.in_project_asset_ids.clone(),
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
                return Ok(done);
            }

            if tokio::time::Instant::now() >= deadline {
                self.inner
                    .lock()
                    .unwrap()
                    .shot_trackers
                    .remove(&request_id);
                return Err(HostError::timeout(format!(
                    "Timed out waiting {}ms for Flow shot '{}' ({})",
                    timeout_ms, shot.shot_id, flow_stage
                )));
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
            let candidate_path = resolve_character_ref_path(project_dir, &ch.ref_path);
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

fn resolve_character_ref_path(project_dir: &Path, ref_path: &str) -> PathBuf {
    let rel = Path::new(ref_path);
    if rel.is_absolute() {
        rel.to_path_buf()
    } else {
        project_dir.join(rel)
    }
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
