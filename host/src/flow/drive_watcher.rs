use super::manifest::{
    load_manifest_from_dir, read_jobs_ledger, FlowBatchScope, FlowQueueState, ShotStageStatus,
};
use super::orchestrator::FlowOrchestrator;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::oneshot;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum DriveTransitionEvent {
    ApprovedFramesReady {
        project_id: String,
        project_dir: PathBuf,
        ready_shot_ids: Vec<String>,
        all_shots_approved: bool,
    },
    ClipsReadyForPostProd {
        project_id: String,
        project_dir: PathBuf,
        clip_count: usize,
    },
}

#[derive(Debug, Clone)]
struct WatchedProjectState {
    auto_trigger_videos: bool,
    last_triggered_approved_set: Vec<String>,
    notified_clips_complete: bool,
}

struct WatcherInner {
    projects: HashMap<PathBuf, WatchedProjectState>,
    shutdown_tx: Option<oneshot::Sender<()>>,
}

#[derive(Clone)]
pub struct FlowDriveWatcher {
    inner: Arc<Mutex<WatcherInner>>,
}

impl Default for FlowDriveWatcher {
    fn default() -> Self {
        Self::new()
    }
}

impl FlowDriveWatcher {
    pub fn new() -> Self {
        Self {
            inner: Arc::new(Mutex::new(WatcherInner {
                projects: HashMap::new(),
                shutdown_tx: None,
            })),
        }
    }

    pub fn watch_project(&self, project_dir: PathBuf, auto_trigger_videos: bool) {
        self.watch_project_opt(project_dir, Some(auto_trigger_videos));
    }

    /// Registers `project_dir` in the watcher. When `auto_trigger_videos` is `None`,
    /// preserves any previously configured `auto_trigger_videos` setting (defaults to `false` if new).
    pub fn watch_project_opt(&self, project_dir: PathBuf, auto_trigger_videos: Option<bool>) {
        let mut guard = self.inner.lock().unwrap();
        let entry = guard
            .projects
            .entry(project_dir)
            .or_insert_with(|| WatchedProjectState {
                auto_trigger_videos: auto_trigger_videos.unwrap_or(false),
                last_triggered_approved_set: Vec::new(),
                notified_clips_complete: false,
            });
        if let Some(flag) = auto_trigger_videos {
            if flag && !entry.auto_trigger_videos {
                // Re-arm transition detection so frames placed in `02_approved/` while disarmed
                // are not permanently swallowed by the dedup cache.
                entry.last_triggered_approved_set.clear();
            }
            entry.auto_trigger_videos = flag;
        }
    }

    pub fn unwatch_project(&self, project_dir: &Path) {
        self.inner.lock().unwrap().projects.remove(project_dir);
    }

    /// Deterministically polls watched `FlowStudio/<project>/` directories once, reconciling
    /// `02_approved/` and `03_clips/` changes with `jobs.json` and returning any stage transitions.
    pub fn poll_transitions_once(&self) -> Vec<DriveTransitionEvent> {
        let project_dirs: Vec<PathBuf> = {
            let guard = self.inner.lock().unwrap();
            guard.projects.keys().cloned().collect()
        };

        let mut events = Vec::new();
        for dir in project_dirs {
            let Ok(manifest) = load_manifest_from_dir(&dir) else {
                continue;
            };
            let Ok(ledger) = read_jobs_ledger(&dir, &manifest) else {
                continue;
            };

            // Skip auto-transitions while an active batch is running or paused awaiting human resolution
            if matches!(
                ledger.queue_state,
                FlowQueueState::Running
                    | FlowQueueState::CoolingDown
                    | FlowQueueState::PausedNeedsHuman
            ) {
                continue;
            }

            let scope = ledger.batch_scope.as_ref();
            if let Some(batch) = scope {
                if FlowBatchScope::revision(&dir, &manifest).ok().as_ref() != Some(&batch.revision) {
                    continue;
                }
            } else if ledger.active_stage.is_some() {
                // No reliable scope for a legacy batch. Require a fresh selection.
                continue;
            }
            let in_scope = |s: &super::manifest::FlowShotJobRecord| {
                scope.map(|b| b.shot_ids.contains(&s.shot_id)).unwrap_or(true)
            };
            let mut ready_video_shots: Vec<String> = ledger
                .shots
                .iter()
                .filter(|s| {
                    in_scope(s) && s.approved_frame_rel_path.is_some()
                        && !matches!(s.video_status, ShotStageStatus::Succeeded | ShotStageStatus::Submitted | ShotStageStatus::Stale)
                })
                .map(|s| s.shot_id.clone())
                .collect();
            ready_video_shots.sort();

            let all_approved_or_done = ledger.shots.iter().all(|s| {
                !in_scope(s) || s.approved_frame_rel_path.is_some() || s.video_status == ShotStageStatus::Succeeded
            });

            let all_clips_done = !ledger.shots.is_empty()
                && ledger
                    .shots
                    .iter()
                    .all(|s| s.video_status == ShotStageStatus::Succeeded && s.clip_rel_path.is_some());

            let mut guard = self.inner.lock().unwrap();
            let Some(st) = guard.projects.get_mut(&dir) else {
                continue;
            };

            if !ready_video_shots.is_empty()
                && all_approved_or_done
                && st.last_triggered_approved_set != ready_video_shots
            {
                st.last_triggered_approved_set = ready_video_shots.clone();
                events.push(DriveTransitionEvent::ApprovedFramesReady {
                    project_id: ledger.project_id.clone(),
                    project_dir: dir.clone(),
                    ready_shot_ids: ready_video_shots,
                    all_shots_approved: all_approved_or_done,
                });
            }

            if all_clips_done
                && ledger.final_video_rel_path.is_none()
                && !st.notified_clips_complete
            {
                st.notified_clips_complete = true;
                events.push(DriveTransitionEvent::ClipsReadyForPostProd {
                    project_id: ledger.project_id.clone(),
                    project_dir: dir.clone(),
                    clip_count: ledger.shots.len(),
                });
            }
        }

        events
    }

    /// Starts the background polling loop (`interval`, e.g. 3s) that automatically triggers Stage 2
    /// video generation whenever all approved frames arrive in `02_approved/` for an armed project.
    pub fn start_background_loop(&self, orchestrator: FlowOrchestrator, interval: Duration) {
        let mut guard = self.inner.lock().unwrap();
        if guard.shutdown_tx.is_some() {
            return;
        }
        let (tx, mut rx) = oneshot::channel::<()>();
        guard.shutdown_tx = Some(tx);
        drop(guard);

        let watcher = self.clone();
        tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = &mut rx => break,
                    _ = tokio::time::sleep(interval) => {
                        let poll_watcher = watcher.clone();
                        let transitions = tokio::task::spawn_blocking(move || {
                            poll_watcher.poll_transitions_once()
                        })
                        .await
                        .unwrap_or_default();
                        for ev in transitions {
                            if let DriveTransitionEvent::ApprovedFramesReady {
                                project_dir,
                                ready_shot_ids,
                                ..
                            } = ev
                            {
                                let should_auto_run = {
                                    let g = watcher.inner.lock().unwrap();
                                    g.projects
                                        .get(&project_dir)
                                        .map(|p| p.auto_trigger_videos)
                                        .unwrap_or(false)
                                };
                                if should_auto_run && orchestrator.is_extension_connected() {
                                    let orch = orchestrator.clone();
                                    tokio::spawn(async move {
                                        let _ = orch
                                            .run_approved_frames(project_dir, ready_shot_ids)
                                            .await;
                                    });
                                }
                            }
                        }
                    }
                }
            }
        });
    }

    pub fn shutdown(&self) {
        let tx = self.inner.lock().unwrap().shutdown_tx.take();
        if let Some(tx) = tx {
            let _ = tx.send(());
        }
    }
}
