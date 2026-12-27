pub mod asset_server;
pub mod drive_watcher;
pub mod manifest;
pub mod orchestrator;
pub mod post_prod;

use crate::error::{HostError, HostResult};
use crate::setup::{inspect_flow_studio_link, resolve_downloads_flow_dir, same_filesystem_path};
use crate::transport::OutboundNativeFrame;
use crate::workspace::WorkspaceRegistry;
use asset_server::FlowAssetServer;
use drive_watcher::FlowDriveWatcher;
use manifest::{
    init_flow_project_on_disk, is_safe_single_segment, load_manifest_from_dir,
    read_jobs_ledger, write_json_atomic, FlowManifest,
    FlowQueueState, ShotStageStatus,
};
use orchestrator::{FlowBatchRunRequest, FlowOrchestrator};
use post_prod::{run_assemble_video, AssembleVideoOptions};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::time::Duration;
use tokio::sync::mpsc;

pub const DEFAULT_DRIVE_POLL_INTERVAL: Duration = Duration::from_secs(3);

/// Invalid values must not be treated as omitted options: the defaults are
/// real execution and every shot in the project.
fn batch_option<T: serde::de::DeserializeOwned>(
    args: &Value,
    name: &str,
    alias: &str,
) -> HostResult<Option<T>> {
    let (primary, other) = (args.get(name), args.get(alias));
    if primary.is_some() && other.is_some() && primary != other {
        return Err(HostError::invalid_args(format!("Conflicting {name} and {alias}")));
    }
    primary.or(other).map(|value| {
        serde_json::from_value(value.clone())
            .map_err(|_| HostError::invalid_args(format!("Invalid Flow option '{name}'")))
    }).transpose()
}

#[derive(Clone)]
pub struct FlowSubsystem {
    pub asset_server: FlowAssetServer,
    pub orchestrator: FlowOrchestrator,
    pub drive_watcher: FlowDriveWatcher,
}

impl Default for FlowSubsystem {
    fn default() -> Self {
        Self::new()
    }
}

impl FlowSubsystem {
    pub fn new() -> Self {
        let asset_server = FlowAssetServer::default();
        let orchestrator = FlowOrchestrator::new(asset_server.clone());
        let drive_watcher = FlowDriveWatcher::new();
        Self {
            asset_server,
            orchestrator,
            drive_watcher,
        }
    }

    pub fn attach_outbound_sender(&self, tx: mpsc::UnboundedSender<OutboundNativeFrame>) {
        self.orchestrator.attach_outbound_sender(tx);
        self.drive_watcher
            .start_background_loop(self.orchestrator.clone(), DEFAULT_DRIVE_POLL_INTERVAL);
    }

    pub fn detach_outbound_sender(&self) {
        self.orchestrator.detach_outbound_sender();
    }

    pub fn shutdown(&self) {
        self.drive_watcher.shutdown();
        self.orchestrator.detach_outbound_sender();
        self.asset_server.shutdown();
    }

    /// Tool 1: `flow_inspect`
    pub async fn execute_flow_inspect(&self, args: &Value) -> HostResult<Value> {
        let ensure_tab_open = args
            .get("ensureTabOpen")
            .or_else(|| args.get("ensure_tab_open"))
            .and_then(Value::as_bool)
            .unwrap_or(true);
        let auto_disable_agent = args
            .get("autoDisableAgentMode")
            .or_else(|| args.get("auto_disable_agent_mode"))
            .and_then(Value::as_bool)
            .unwrap_or(true);
        self.orchestrator
            .inspect(ensure_tab_open, auto_disable_agent)
            .await
    }

    /// Tool 1 (`flow_inspect`) enriched with `Downloads/FlowStudio` zero-copy link diagnostics.
    pub async fn execute_flow_inspect_with_context(
        &self,
        args: &Value,
        target_studio_root: Option<&Path>,
        downloads_flow_dir: Option<&Path>,
        data_dir: Option<&Path>,
    ) -> HostResult<Value> {
        let mut val = self.execute_flow_inspect(args).await?;
        if let Some(obj) = val.as_object_mut() {
            if let Some(studio) = target_studio_root {
                obj.insert(
                    "resolvedFlowStudioRoot".to_string(),
                    json!(studio.to_string_lossy()),
                );
            }
            obj.insert(
                "flowStudioLink".to_string(),
                build_flow_studio_link_diagnostic(target_studio_root, downloads_flow_dir, data_dir),
            );
        }
        Ok(val)
    }

    /// Tool 2 (`flow_init_project`) enriched with `Downloads/FlowStudio` alignment diagnostics.
    pub fn execute_flow_init_project_with_context(
        &self,
        workspace_root: &Path,
        args: &Value,
        downloads_flow_dir: Option<&Path>,
        data_dir: Option<&Path>,
    ) -> HostResult<Value> {
        let mut val = self.execute_flow_init_project(workspace_root, args)?;
        let studio_root = resolve_flow_studio_root(workspace_root);
        if let Some(obj) = val.as_object_mut() {
            obj.insert(
                "flowStudioLink".to_string(),
                build_flow_studio_link_diagnostic(Some(&studio_root), downloads_flow_dir, data_dir),
            );
        }
        Ok(val)
    }

    /// Tool 2: `flow_init_project` (pure offline Rust file setup, zero credits, zero browser popup)
    pub fn execute_flow_init_project(
        &self,
        workspace_root: &Path,
        args: &Value,
    ) -> HostResult<Value> {
        let manifest_val = args
            .get("manifest")
            .ok_or_else(|| HostError::invalid_args("flow_init_project requires 'manifest' object"))?;
        let manifest: FlowManifest = if let Some(s) = manifest_val.as_str() {
            serde_json::from_str(s).map_err(|e| {
                HostError::invalid_args(format!("Invalid manifest JSON string: {e}"))
            })?
        } else {
            serde_json::from_value(manifest_val.clone()).map_err(|e| {
                HostError::invalid_args(format!("Invalid Flow manifest schema: {e}"))
            })?
        };

        let project_dir_name = args
            .get("projectDirName")
            .or_else(|| args.get("project_dir_name"))
            .and_then(Value::as_str);
        let overwrite = args
            .get("overwriteManifest")
            .or_else(|| args.get("overwrite_manifest"))
            .and_then(Value::as_bool)
            .unwrap_or(true);

        let flow_studio_root = resolve_flow_studio_root(workspace_root);
        let (project_dir, mut ledger) =
            init_flow_project_on_disk(&flow_studio_root, project_dir_name, &manifest, overwrite)?;

        let auto_advance = args
            .get("autoAdvanceVideos")
            .or_else(|| args.get("auto_advance_videos"))
            .and_then(Value::as_bool)
            .unwrap_or(false);
        if ledger.auto_advance_videos != auto_advance {
            ledger.auto_advance_videos = auto_advance;
            write_json_atomic(&project_dir.join("jobs.json"), &ledger)?;
        }
        self.drive_watcher
            .watch_project(project_dir.clone(), auto_advance);

        Ok(json!({
            "ok": true,
            "projectId": manifest.project_id,
            "title": manifest.title,
            "flowStudioRoot": flow_studio_root.to_string_lossy(),
            "projectDir": project_dir.to_string_lossy(),
            "shotCount": manifest.shots.len(),
            "ledger": ledger,
        }))
    }

    /// Tool 3: `flow_batch_run`
    pub async fn execute_flow_batch_run(
        &self,
        workspace_root: &Path,
        args: &Value,
    ) -> HostResult<Value> {
        self.execute_flow_batch_run_for_session(workspace_root, args, None)
            .await
    }

    pub async fn execute_flow_batch_run_for_session(
        &self,
        workspace_root: &Path,
        args: &Value,
        session_id: Option<String>,
    ) -> HostResult<Value> {
        let stage = args
            .get("stage")
            .and_then(Value::as_str)
            .ok_or_else(|| {
                HostError::invalid_args("flow_batch_run requires 'stage' ('images' | 'videos')")
            })?
            .to_string();
        let project_dir = resolve_target_project_dir(workspace_root, args)?;
        let shot_ids = batch_option(args, "shotIds", "shot_ids")?;
        let dry_run = batch_option(args, "dryRun", "dry_run")?.unwrap_or(false);
        let force = batch_option(args, "force", "force")?.unwrap_or(false);
        let auto_advance_videos = batch_option(args, "autoAdvanceVideos", "auto_advance_videos")?;

        let result = self.orchestrator
            .run_batch_for_session(
                FlowBatchRunRequest {
                    project_dir: project_dir.clone(),
                    stage,
                    shot_ids,
                    dry_run,
                    force,
                    auto_advance_videos,
                },
                session_id,
            )
            .await?;
        if !dry_run {
            self.drive_watcher.watch_project_opt(project_dir, auto_advance_videos);
        }
        Ok(result)
    }

    /// Tool 4: `flow_get_status` (pure offline Rust ledger & disk reconciliation)
    pub fn execute_flow_get_status(
        &self,
        workspace_root: &Path,
        args: &Value,
    ) -> HostResult<Value> {
        let project_dir = resolve_target_project_dir(workspace_root, args)?;
        let manifest = load_manifest_from_dir(&project_dir)?;
        let ledger = read_jobs_ledger(&project_dir, &manifest)?;

        let live_batch_active = self.orchestrator.is_batch_active_for_project(&project_dir);
        let stale_running_state = !live_batch_active
            && matches!(
                ledger.queue_state,
                FlowQueueState::Running | FlowQueueState::CoolingDown
            );
        let unconfirmed_submitted_shots: Vec<String> = if live_batch_active {
            Vec::new()
        } else {
            ledger
                .shots
                .iter()
                .filter(|s| {
                    s.image_status == ShotStageStatus::Submitted
                        || s.video_status == ShotStageStatus::Submitted
                })
                .map(|s| s.shot_id.clone())
                .collect()
        };

        let total = ledger.shots.len();
        let images_done = ledger
            .shots
            .iter()
            .filter(|s| s.image_status == ShotStageStatus::Succeeded)
            .count();
        let approved_done = ledger
            .shots
            .iter()
            .filter(|s| s.approved_frame_rel_path.is_some())
            .count();
        let videos_done = ledger
            .shots
            .iter()
            .filter(|s| s.video_status == ShotStageStatus::Succeeded)
            .count();

        let stale_warning = if stale_running_state || !unconfirmed_submitted_shots.is_empty() {
            Some(format!(
                "No live Flow batch is running in gcb-host (jobs.json queueState='{}', unconfirmedSubmittedShots={:?}). Inspect Google Flow & local folders before resuming or forcing re-submission.",
                ledger.queue_state.as_str(),
                unconfirmed_submitted_shots
            ))
        } else {
            None
        };

        Ok(json!({
            "ok": true,
            "projectId": ledger.project_id,
            "title": ledger.title,
            "projectDir": project_dir.to_string_lossy(),
            "queueState": ledger.queue_state,
            "liveBatchActive": live_batch_active,
            "staleRunningState": stale_running_state,
            "unconfirmedSubmittedShots": unconfirmed_submitted_shots,
            "staleWarning": stale_warning,
            "activeStage": ledger.active_stage,
            "pauseReason": ledger.pause_reason,
            "pauseDetail": ledger.pause_detail,
            "summary": {
                "totalShots": total,
                "imagesSucceeded": images_done,
                "approvedFramesReady": approved_done,
                "videosSucceeded": videos_done,
                "readyForAssemble": total > 0 && videos_done == total,
                "finalVideoRelPath": ledger.final_video_rel_path,
            },
            "ledger": ledger,
        }))
    }

    /// Tool 5: `flow_assemble_video`
    pub async fn execute_flow_assemble_video(
        &self,
        workspace_root: &Path,
        args: &Value,
    ) -> HostResult<Value> {
        let project_dir = resolve_target_project_dir(workspace_root, args)?;
        let opts = AssembleVideoOptions {
            output_filename: args
                .get("outputFilename")
                .or_else(|| args.get("output_filename"))
                .and_then(Value::as_str)
                .map(str::to_string),
            tts_voice: args
                .get("ttsVoice")
                .or_else(|| args.get("tts_voice"))
                .and_then(Value::as_str)
                .map(str::to_string),
            bgm_duck_db: args
                .get("bgmDuckDb")
                .or_else(|| args.get("bgm_duck_db"))
                .and_then(Value::as_f64),
            crossfade_sec: args
                .get("crossfadeSec")
                .or_else(|| args.get("crossfade_sec"))
                .and_then(Value::as_f64),
            dry_run: args
                .get("dryRun")
                .or_else(|| args.get("dry_run"))
                .and_then(Value::as_bool)
                .unwrap_or(false),
            allow_silent_tts_fallback: args
                .get("allowSilentTtsFallback")
                .or_else(|| args.get("allow_silent_tts_fallback"))
                .and_then(Value::as_bool)
                .unwrap_or(false),
            script_override: None,
        };
        run_assemble_video(&project_dir, opts).await
    }
}

/// Resolves the `FlowStudio/` root inside an authorized workspace:
/// - If `workspace_root` itself is already named `FlowStudio` (or contains `_assets`/`manifest.json`), uses it directly;
/// - Otherwise uses `workspace_root/FlowStudio`.
pub fn resolve_flow_studio_root(workspace_root: &Path) -> PathBuf {
    let dir_name = workspace_root
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("");
    if dir_name.eq_ignore_ascii_case("FlowStudio") {
        return workspace_root.to_path_buf();
    }
    let nested = workspace_root.join("FlowStudio");
    if nested.is_dir() {
        return nested;
    }
    // If workspace_root itself already contains Flow projects or `_assets`, respect it; otherwise create/use `FlowStudio`
    if workspace_root.join("_assets").is_dir() {
        return workspace_root.to_path_buf();
    }
    nested
}

/// Builds a concise diagnostic JSON describing whether `Downloads/FlowStudio` is linked and
/// aligned with the resolved `FlowStudio` directory so Chrome downloads land where `gcb-host` reads.
pub fn build_flow_studio_link_diagnostic(
    target_studio_root: Option<&Path>,
    downloads_flow_dir: Option<&Path>,
    data_dir: Option<&Path>,
) -> Value {
    let report = inspect_flow_studio_link(downloads_flow_dir, target_studio_root, None, data_dir);
    let aligned = target_studio_root
        .map(|_| report.points_to_drive_target)
        .unwrap_or(report.ok);
    let recommended_command = target_studio_root
        .map(|p| format!(r#"gcb-setup init-flow-studio --drive-dir "{}""#, p.display()))
        .unwrap_or_else(|| report.recommended_command.clone());
    let note = if aligned {
        "Downloads/FlowStudio is linked and aligned with the target FlowStudio directory for zero-copy media delivery."
            .to_string()
    } else if let Some(target) = target_studio_root {
        if !report.exists {
            format!(
                "Downloads/FlowStudio ('{}') is not linked yet; Chrome Flow downloads will not land in '{}'. Run `{}`.",
                report.downloads_flow_path,
                target.display(),
                recommended_command
            )
        } else {
            format!(
                "Downloads/FlowStudio ('{}') points to a different directory than '{}'. Run `{}` or use the linked FlowStudio workspace.",
                report.downloads_flow_path,
                target.display(),
                recommended_command
            )
        }
    } else {
        report.note.clone()
    };

    json!({
        "ok": report.ok && aligned,
        "aligned": aligned,
        "downloadsFlowPath": report.downloads_flow_path,
        "targetFlowStudioRoot": target_studio_root.map(|p| p.to_string_lossy().into_owned()),
        "exists": report.exists,
        "isLinkOrJunction": report.is_link_or_junction,
        "authorizedInGcb": report.authorized_in_gcb,
        "recommendedCommand": recommended_command,
        "note": note,
    })
}

/// Finds an already-authorized workspace in `WorkspaceRegistry` whose root (or nested `FlowStudio/`)
/// points to the same filesystem directory as `Downloads/FlowStudio`.
/// Strictly honors workspace authorization: never returns an unauthorized path.
pub fn find_authorized_linked_flow_workspace(
    registry: &WorkspaceRegistry,
    downloads_flow_dir: Option<&Path>,
) -> Option<(String, PathBuf, String)> {
    let dl_flow = downloads_flow_dir
        .map(Path::to_path_buf)
        .unwrap_or_else(|| resolve_downloads_flow_dir(None));
    if std::fs::metadata(&dl_flow).is_err() {
        return None;
    }

    let mut nested_match: Option<(String, PathBuf, String)> = None;
    for summary in registry.list_active() {
        let Ok(rec) = registry.get_authorized(&summary.workspace_id) else {
            continue;
        };
        if same_filesystem_path(&rec.root_path, &dl_flow) {
            return Some((
                rec.workspace_id.clone(),
                rec.root_path.clone(),
                rec.name.clone(),
            ));
        }
        if nested_match.is_none() {
            let nested = rec.root_path.join("FlowStudio");
            if nested.is_dir() && same_filesystem_path(&nested, &dl_flow) {
                nested_match = Some((
                    rec.workspace_id.clone(),
                    rec.root_path.clone(),
                    rec.name.clone(),
                ));
            }
        }
    }
    nested_match
}

fn has_explicit_workspace_selector(args: &Value) -> bool {
    for key in ["folder", "workspace", "workspaceId", "workspace_dir", "dir", "cwd"] {
        if args
            .get(key)
            .and_then(Value::as_str)
            .map(|s| !s.trim().is_empty())
            .unwrap_or(false)
        {
            return true;
        }
    }
    false
}

/// Resolves the effective authorized workspace root for Flow tools:
/// - If the caller explicitly selected a workspace/folder, or the active workspace already aligns
///   with `Downloads/FlowStudio`, uses `active_root` directly.
/// - Otherwise, if a dedicated `Downloads/FlowStudio` workspace is linked AND authorized in GCB,
///   automatically routes Flow tools there so code repositories are never polluted and Chrome
///   downloads land in the exact directory `gcb-host` reads.
pub fn resolve_preferred_flow_workspace_root(
    active_root: &Path,
    registry: &WorkspaceRegistry,
    args: &Value,
    tool_name: &str,
    downloads_flow_dir: Option<&Path>,
) -> PathBuf {
    if has_explicit_workspace_selector(args) {
        return active_root.to_path_buf();
    }
    let dl_flow = downloads_flow_dir
        .map(Path::to_path_buf)
        .unwrap_or_else(|| resolve_downloads_flow_dir(None));
    let active_studio = resolve_flow_studio_root(active_root);
    if std::fs::metadata(&dl_flow).is_ok() && same_filesystem_path(&active_studio, &dl_flow) {
        return active_root.to_path_buf();
    }

    let Some((_, linked_root, _)) =
        find_authorized_linked_flow_workspace(registry, downloads_flow_dir)
    else {
        return active_root.to_path_buf();
    };

    if matches!(tool_name, "flow_init_project" | "flow_inspect") {
        return linked_root;
    }

    // For read/batch/assemble calls targeting an existing project, prefer the dedicated linked
    // FlowStudio workspace if the project exists there (or if it doesn't exist under `active_root`),
    // while preserving access to an already-created project under `active_root/FlowStudio`.
    if resolve_target_project_dir(&linked_root, args).is_ok() {
        return linked_root;
    }
    if resolve_target_project_dir(active_root, args).is_ok() {
        return active_root.to_path_buf();
    }
    linked_root
}

/// Resolves a safe Flow project directory inside the authorized `workspace_root`, preventing path traversal.
pub fn resolve_target_project_dir(workspace_root: &Path, args: &Value) -> HostResult<PathBuf> {
    let canon_ws = std::fs::canonicalize(workspace_root).map_err(|e| {
        HostError::invalid_path(format!("Cannot canonicalize workspace root: {e}"))
    })?;
    let studio_root = resolve_flow_studio_root(workspace_root);
    let project_dir = batch_option::<String>(args, "projectDir", "project_dir")?;
    let project_id = batch_option::<String>(args, "projectId", "project_id")?;
    if [project_dir.as_deref(), project_id.as_deref()]
        .into_iter().flatten().any(|s| s.trim().is_empty())
    {
        return Err(HostError::invalid_args("Empty Flow project selector"));
    }
    if let (Some(dir), Some(id)) = (&project_dir, &project_id) {
        let dir = resolve_target_project_dir(workspace_root, &json!({"projectDir": dir}))?;
        if load_manifest_from_dir(&dir)?.project_id != id.trim() {
            return Err(HostError::invalid_args("Flow projectDir and projectId do not match"));
        }
        return Ok(dir);
    }
    let selector = project_dir.as_deref().or(project_id.as_deref()).map(str::trim);

    let verify_inside_workspace = |p: &Path| -> HostResult<PathBuf> {
        let canon = std::fs::canonicalize(p).map_err(|e| {
            HostError::invalid_path(format!(
                "Flow project directory '{}' does not exist: {e}",
                p.display()
            ))
        })?;
        if !canon.starts_with(&canon_ws) {
            return Err(HostError::permission_denied(format!(
                "Flow project directory '{}' is outside authorized workspace '{}'",
                canon.display(),
                canon_ws.display()
            )));
        }
        Ok(canon)
    };

    if let Some(raw_sel) = selector {
        // Check workspace_root itself only if it is already a Flow project whose dir name or project_id matches `raw_sel`
        if workspace_root.join("manifest.json").is_file() {
            let dir_matches = workspace_root
                .file_name()
                .and_then(|s| s.to_str())
                .map(|n| n == raw_sel)
                .unwrap_or(false);
            if dir_matches {
                return Ok(workspace_root.to_path_buf());
            }
            if let Ok(m) = load_manifest_from_dir(workspace_root) {
                if m.project_id == raw_sel {
                    return Ok(workspace_root.to_path_buf());
                }
            }
        }

        // Allow either a single directory name under `FlowStudio/` or `workspace_root/`, or a canonicalized child path
        if is_safe_single_segment(raw_sel) {
            let cand_studio = studio_root.join(raw_sel);
            if cand_studio.join("manifest.json").is_file() {
                return verify_inside_workspace(&cand_studio);
            }
            let cand_ws = workspace_root.join(raw_sel);
            if cand_ws.join("manifest.json").is_file() {
                return verify_inside_workspace(&cand_ws);
            }
            // Also scan immediate subdirectories whose `manifest.json` has `project_id == raw_sel`
            for base in [&studio_root, workspace_root] {
                if let Ok(entries) = std::fs::read_dir(base) {
                    for entry in entries.flatten() {
                        let p = entry.path();
                        if p.join("manifest.json").is_file() {
                            if let Ok(m) = load_manifest_from_dir(&p) {
                                if m.project_id == raw_sel {
                                    return verify_inside_workspace(&p);
                                }
                            }
                        }
                    }
                }
            }
            return Err(HostError::invalid_path(format!(
                "Flow project '{raw_sel}' not found under '{}'",
                studio_root.display()
            )));
        }

        let candidate = if Path::new(raw_sel).is_absolute() {
            PathBuf::from(raw_sel)
        } else {
            workspace_root.join(raw_sel)
        };
        let canon_cand = verify_inside_workspace(&candidate)?;
        if !canon_cand.join("manifest.json").is_file() {
            return Err(HostError::invalid_path(format!(
                "Directory '{}' does not contain a Flow manifest.json",
                canon_cand.display()
            )));
        }
        return Ok(canon_cand);
    }

    if workspace_root.join("manifest.json").is_file() {
        return Ok(workspace_root.to_path_buf());
    }

    // If no project selector was passed and exactly 1 Flow project exists under `studio_root`, select it
    let mut discovered = Vec::new();
    if let Ok(entries) = std::fs::read_dir(&studio_root) {
        for entry in entries.flatten() {
            let p = entry.path();
            if p.is_dir() && p.join("manifest.json").is_file() {
                discovered.push(p);
            }
        }
    }
    if discovered.len() == 1 {
        return verify_inside_workspace(&discovered.remove(0));
    }

    Err(HostError::invalid_args(
        "Specify 'projectId' or 'projectDir' (multiple or zero Flow projects found in FlowStudio/)",
    ))
}
