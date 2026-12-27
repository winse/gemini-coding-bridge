use gcb_host::flow::{
    asset_server::FlowAssetServer,
    drive_watcher::{DriveTransitionEvent, FlowDriveWatcher},
    manifest::{init_flow_project_on_disk, write_json_atomic, FlowManifest, FlowQueueState},
    orchestrator::{FlowBatchRunRequest, FlowOrchestrator, FlowPacingConfig},
    FlowSubsystem,
};
use gcb_host::transport::OutboundNativeFrame;
use serde_json::{json, Value};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tempfile::tempdir;
use tokio::sync::mpsc;

fn project(root: &Path) -> PathBuf {
    let shots: Vec<_> = ["01", "02", "03"]
        .iter()
        .map(|id| {
            json!({
                "shot_id": id, "line_cn": "", "image_prompt": "moon", "video_prompt": "wind"
            })
        })
        .collect();
    let manifest: FlowManifest = serde_json::from_value(json!({
        "schema_version": "1.0", "project_id": "moon", "title": "Moon",
        "defaults": {"candidates_per_shot": 1}, "shots": shots
    }))
    .unwrap();
    init_flow_project_on_disk(&root.join("FlowStudio"), Some("moon"), &manifest, true)
        .unwrap()
        .0
}

fn request(dir: &Path) -> FlowBatchRunRequest {
    FlowBatchRunRequest {
        project_dir: dir.to_owned(),
        stage: "images".into(),
        shot_ids: Some(vec!["02".into()]),
        dry_run: false,
        force: false,
        budget: Some(gcb_host::flow::revisions::FlowBudget {
            image_requests: 6,
            candidates_per_shot: 2,
            video_requests: 5,
        }),
        auto_advance_videos: None,
    }
}

fn mock_browser(
    dir: &Path,
    signed_in: bool,
    drop_receipts: bool,
) -> (FlowOrchestrator, Arc<Mutex<Vec<String>>>) {
    let mut pacing = FlowPacingConfig::default();
    pacing.shot_jitter_min_ms = 0;
    pacing.shot_jitter_max_ms = 0;
    pacing.image_render_timeout_ms = 100;
    pacing.video_render_timeout_ms = 100;
    pacing.inspect_timeout_ms = 1_000;
    let orch = FlowOrchestrator::with_pacing(FlowAssetServer::default(), pacing);
    let (tx, mut rx) = mpsc::unbounded_channel();
    orch.attach_outbound_sender(tx);
    let calls = Arc::new(Mutex::new(Vec::new()));
    let seen = calls.clone();
    let bg = orch.clone();
    let studio = dir.parent().unwrap().to_owned();
    tokio::spawn(async move {
        while let Some(frame) = rx.recv().await {
            let OutboundNativeFrame::Command(cmd) = frame else {
                continue;
            };
            let id = &cmd.params["requestId"];
            match cmd.method.as_str() {
                "flow.inspect" => {
                    bg.handle_extension_event(&json!({
                        "type":"flow.inspect_result", "requestId":id,
                        "authenticated":signed_in, "creditsRemaining":100
                    }))
                    .unwrap();
                }
                "flow.restart_tab" => {
                    bg.handle_extension_event(&json!({"type":"flow.tab_restarted","requestId":id}))
                        .unwrap();
                }
                "flow.exec_shot" => {
                    let dry = cmd.params["dryRun"] == true;
                    if !dry {
                        let bytes = fs::read(studio.join("moon/jobs.json")).unwrap();
                        let ledger: Value = serde_json::from_slice(&bytes).unwrap();
                        let shot = ledger["shots"]
                            .as_array()
                            .unwrap()
                            .iter()
                            .find(|shot| shot["shotId"] == cmd.params["shotId"])
                            .unwrap();
                        let attempt = shot["attempts"].as_array().unwrap().last().unwrap();
                        assert_eq!(&attempt["requestId"], id);
                        assert_eq!(attempt["batchId"], ledger["batchScope"]["batchId"]);
                        assert_eq!(attempt["model"], cmd.params["model"]);
                        assert_eq!(attempt["outputCount"], cmd.params["outputCount"]);
                        seen.lock()
                            .unwrap()
                            .push(cmd.params["shotId"].as_str().unwrap().to_string());
                    }
                    if drop_receipts {
                        continue;
                    }
                    if dry && !signed_in {
                        bg.handle_extension_event(&json!({
                            "type":"flow.paused_needs_human","requestId":id,"reason":"AUTH_REQUIRED"
                        }))
                        .unwrap();
                        continue;
                    }
                    bg.handle_extension_event(
                        &json!({"type":"flow.shot_submitted","requestId":id}),
                    )
                    .unwrap();
                    if !dry {
                        let rel = cmd.params["targetRelPaths"][0].as_str().unwrap();
                        fs::write(studio.join(rel), b"rendered").unwrap();
                        bg.handle_extension_event(&json!({
                            "type":"flow.asset_saved","requestId":id,"savedRelPath":rel
                        }))
                        .unwrap();
                    }
                }
                _ => {}
            }
        }
    });
    (orch, calls)
}

#[tokio::test]
async fn resume_after_restart_replays_only_the_explicit_subset_and_watcher_respects_it() {
    let tmp = tempdir().unwrap();
    let dir = project(tmp.path());
    let (first, _) = mock_browser(&dir, false, false);
    let mut req = request(&dir);
    req.auto_advance_videos = Some(true);
    let paused = first.run_batch(req).await.unwrap();
    assert_eq!(paused["reason"], "AUTH_REQUIRED");
    first.detach_outbound_sender();
    let (next, seen) = mock_browser(&dir, true, false);
    let result = next.resume_queue(Some(&dir)).await.unwrap();
    assert_eq!(result["submittedShots"], json!(["02"]));
    assert_eq!(*seen.lock().unwrap(), ["02"]);
    for id in ["01", "02", "03"] {
        fs::write(dir.join(format!("02_approved/{id}.png")), b"frame").unwrap();
    }
    let watcher = FlowDriveWatcher::new();
    watcher.watch_project(dir.clone(), true);
    let transitions = watcher.poll_transitions_once();
    assert!(
        matches!(&transitions[..], [DriveTransitionEvent::ApprovedFramesReady { ready_shot_ids, .. }] if ready_shot_ids == &["02"])
    );
    let auto = FlowDriveWatcher::new();
    auto.watch_project(dir.clone(), true);
    auto.start_background_loop(next.clone(), Duration::from_millis(10));
    tokio::time::timeout(Duration::from_secs(4), async {
        while !dir.join("03_clips/02.mp4").is_file() || next.is_batch_active_for_project(&dir) {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    auto.shutdown();
    assert_eq!(*seen.lock().unwrap(), ["02", "02"]);
    next.detach_outbound_sender();
}

#[tokio::test]
async fn async_resume_cannot_double_start_or_resume_an_outdated_or_legacy_scope() {
    let tmp = tempdir().unwrap();
    let dir = project(tmp.path());
    let (first, _) = mock_browser(&dir, false, false);
    first.run_batch(request(&dir)).await.unwrap();
    first.detach_outbound_sender();
    let (next, seen) = mock_browser(&dir, true, false);
    let jobs = dir.join("jobs.json");
    let original = fs::read(&jobs).unwrap();
    let mut old: Value = serde_json::from_slice(&original).unwrap();
    old.as_object_mut().unwrap().remove("batchScope");
    write_json_atomic(&jobs, &old).unwrap();
    assert!(next.spawn_resume_queue(Some(&dir)).is_err());
    fs::write(&jobs, &original).unwrap();
    let m = dir.join("manifest.json");
    let saved = fs::read(&m).unwrap();
    let mut changed: Value = serde_json::from_slice(&saved).unwrap();
    changed["shots"][1]["image_prompt"] = json!("new scene");
    write_json_atomic(&m, &changed).unwrap();
    assert!(next.spawn_resume_queue(Some(&dir)).is_err());
    assert!(next.resume_queue(Some(&dir)).await.is_err());
    fs::write(&m, &saved).unwrap();
    next.spawn_resume_queue(Some(&dir)).unwrap();
    assert!(next.spawn_resume_queue(Some(&dir)).is_err());
    tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            let current: Value = serde_json::from_slice(&fs::read(&jobs).unwrap()).unwrap();
            if current["shots"][1]["imageStatus"] == "succeeded"
                && current["queueState"] == FlowQueueState::Idle.as_str()
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(*seen.lock().unwrap(), ["02"]);
    next.detach_outbound_sender();
}

#[tokio::test]
async fn preview_status_and_bad_inputs_have_no_effect_on_the_real_project() {
    let tmp = tempdir().unwrap();
    let dir = project(tmp.path());
    let (orch, seen) = mock_browser(&dir, false, false);
    let flow = FlowSubsystem {
        orchestrator: orch,
        ..FlowSubsystem::new()
    };
    let path = dir.join("jobs.json");
    fs::write(dir.join("01_candidates/01_v1.png"), b"manual").unwrap();
    let before = fs::read(&path).unwrap();
    let status = flow
        .execute_flow_get_status(tmp.path(), &json!({"projectId":"moon"}))
        .unwrap();
    assert_eq!(status["summary"]["imagesSucceeded"], 1);
    assert_eq!(
        fs::read(&path).unwrap(),
        before,
        "status rewrote the real ledger"
    );
    let preview = flow
        .execute_flow_batch_run(
            tmp.path(),
            &json!({
                "projectId":"moon","stage":"images","shotIds":["02"],"dryRun":true
            }),
        )
        .await
        .unwrap();
    assert_eq!(preview["pausedNeedsHuman"], true);
    assert_eq!(preview["dryRun"], true);
    assert!(flow.orchestrator.resume_queue(Some(&dir)).await.is_err());
    for extra in [
        json!({"shotIds":[]}),
        json!({"budget":{}}),
        json!({"budget":{"imageRequests":1,"videoRequests":1,"candidatesPerShot":3}}),
        json!({"budget":{"imageRequests":-1,"videoRequests":1,"candidatesPerShot":1}}),
        json!({"shotIds":"02"}),
        json!({"shotIds":["02",3]}),
        json!({"shotIds":["02","missing"]}),
        json!({"shotIds":["02","02"]}),
        json!({"dryRun":"true"}),
        json!({"dryRun":true,"dry_run":false}),
        json!({"force":"false"}),
        json!({"autoAdvanceVideos":42}),
        json!({"shotIds":["02"],"shot_ids":["01"]}),
        json!({"projectId":null}),
    ] {
        let mut args = json!({"stage":"images","projectId":"moon"});
        args.as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        assert!(
            flow.execute_flow_batch_run(tmp.path(), &args)
                .await
                .is_err(),
            "{args}"
        );
    }
    assert_eq!(fs::read(&path).unwrap(), before);
    assert!(seen.lock().unwrap().is_empty());
    flow.shutdown();
}

#[tokio::test]
async fn missing_submission_receipt_never_retries_or_mistakes_an_old_clip_for_success() {
    let tmp = tempdir().unwrap();
    let dir = project(tmp.path());
    fs::write(dir.join("02_approved/02.png"), b"ok").unwrap();
    fs::write(dir.join("03_clips/02.mp4"), b"previous").unwrap();
    let (orch, seen) = mock_browser(&dir, true, true);
    let mut req = request(&dir);
    req.stage = "videos".into();
    req.force = true;
    let result = orch.run_batch(req).await.unwrap();
    assert_eq!(result["pausedNeedsHuman"], true);
    assert_eq!(result["preserveSubmittedStatus"], true);
    assert_eq!(fs::read(dir.join("03_clips/02.mp4")).unwrap(), b"previous");
    let again = orch.resume_queue(Some(&dir)).await.unwrap();
    assert_eq!(again["unconfirmedSubmittedShots"], json!(["02"]));
    assert_eq!(*seen.lock().unwrap(), ["02"]);
    orch.detach_outbound_sender();
}

#[tokio::test]
async fn user_pause_before_a_receipt_keeps_the_in_flight_attempt_reserved() {
    let tmp = tempdir().unwrap();
    let dir = project(tmp.path());
    let other = project(&tmp.path().join("other"));
    let (orch, seen) = mock_browser(&dir, true, true);
    let mut pacing = orch.pacing_config();
    pacing.image_render_timeout_ms = 2_000;
    orch.set_pacing_config(pacing);
    let pending = {
        let bg = orch.clone();
        let req = request(&dir);
        tokio::spawn(async move { bg.run_batch(req).await })
    };
    tokio::time::timeout(Duration::from_secs(1), async {
        while seen.lock().unwrap().is_empty() {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    assert!(orch.pause_queue(Some(&other), None).is_err());
    let mut duplicate_click = request(&dir);
    duplicate_click.force = true;
    assert!(orch.run_batch(duplicate_click).await.is_err());
    let (second, duplicate) = mock_browser(&dir, true, false);
    assert!(second.run_batch(request(&dir)).await.is_err());
    assert!(duplicate.lock().unwrap().is_empty());
    second.detach_outbound_sender();
    orch.pause_queue(Some(&dir), None).unwrap();
    let result = pending.await.unwrap().unwrap();
    assert_eq!(result["reason"], "USER_PAUSED");
    assert_eq!(result["preserveSubmittedStatus"], true);
    let again = orch.resume_queue(Some(&dir)).await.unwrap();
    assert_eq!(again["unconfirmedSubmittedShots"], json!(["02"]));
    assert_eq!(*seen.lock().unwrap(), ["02"]);
    orch.detach_outbound_sender();
}

#[tokio::test]
async fn offline_poem_tracks_per_shot_changes_and_project_limits_across_restarts() {
    let tmp = tempdir().unwrap();
    let root = tmp.path();
    let mut manifest: Value =
        serde_json::from_str(include_str!("../../docs/examples/v13-jing-ye-si.json")).unwrap();
    manifest["project_id"] = json!("moon");
    let dir = root.join("FlowStudio/moon");
    let (orch, calls) = mock_browser(&dir, true, false);
    let flow = FlowSubsystem {
        orchestrator: orch,
        ..FlowSubsystem::new()
    };
    flow.execute_flow_init_project(root, &json!({"manifest":manifest}))
        .unwrap();
    let jobs = dir.join("jobs.json");
    let before = fs::read(&jobs).unwrap();
    assert!(flow.execute_flow_init_project(root, &json!({"manifest":manifest})).is_err());
    let mut args = json!({"projectId":"moon","stage":"images","dryRun":true});
    let preview = flow.execute_flow_batch_run(root, &args).await.unwrap();
    assert_eq!(preview["plannedShots"], json!(["01", "02", "03", "04"]));
    assert_eq!(preview["actualSubmissionCount"], 0);
    args["dryRun"] = json!(false);
    args["shotIds"] = json!(["02"]);
    let blocked = flow.execute_flow_batch_run(root, &args).await.unwrap();
    assert_eq!(blocked["blockedReason"], "BUDGET_REQUIRED");
    assert_eq!(fs::read(&jobs).unwrap(), before);
    assert!(calls.lock().unwrap().is_empty());
    args["budget"] = json!({"imageRequests":1,"candidatesPerShot":1,"videoRequests":0});
    assert_eq!(
        flow.execute_flow_batch_run(root, &args).await.unwrap()["submittedShots"],
        json!(["02"])
    );
    args["stage"] = json!("videos");
    assert_eq!(
        flow.execute_flow_batch_run(root, &args).await.unwrap()["missingApprovalShots"],
        json!(["02"])
    );
    let approve = |id: &str| {
        fs::copy(
            dir.join(format!("01_candidates/{id}_v1.png")),
            dir.join(format!("02_approved/{id}.png")),
        )
        .unwrap()
    };
    approve("02");
    assert_eq!(
        flow.execute_flow_batch_run(root, &args).await.unwrap()["blockedReason"],
        "BUDGET_EXCEEDED"
    );
    args["budget"]["videoRequests"] = json!(1);
    assert_eq!(
        flow.execute_flow_batch_run(root, &args).await.unwrap()["submittedShots"],
        json!(["02"])
    );
    assert_eq!(*calls.lock().unwrap(), ["02", "02"]);
    flow.shutdown();

    let (orch, calls) = mock_browser(&dir, true, false);
    let flow = FlowSubsystem {
        orchestrator: orch,
        ..FlowSubsystem::new()
    };
    args = json!({"projectId":"moon","stage":"images"});
    assert_eq!(
        flow.execute_flow_batch_run(root, &args).await.unwrap()["blockedReason"],
        "BUDGET_EXCEEDED"
    );
    args["budget"] = json!({"imageRequests":4,"candidatesPerShot":1,"videoRequests":4});
    assert_eq!(
        flow.execute_flow_batch_run(root, &args).await.unwrap()["submittedShots"],
        json!(["01", "03", "04"])
    );
    for id in ["01", "03", "04"] {
        approve(id);
    }
    args["stage"] = json!("videos");
    assert_eq!(
        flow.execute_flow_batch_run(root, &args).await.unwrap()["submittedShots"],
        json!(["01", "03", "04"])
    );
    let status = || {
        flow.execute_flow_get_status(root, &json!({"projectId":"moon"}))
            .unwrap()
    };
    assert_eq!(status()["summary"]["readyForAssemble"], true);
    manifest["shots"][2]["video_prompt"] = json!("move camera");
    flow.execute_flow_init_project(root, &json!({"manifest":manifest,"overwriteManifest":true}))
        .unwrap();
    let stale = flow.execute_flow_batch_run(root, &args).await.unwrap();
    assert_eq!(stale["staleShots"], json!(["03"]));
    assert_eq!(status()["summary"]["videosSucceeded"], 3);
    args["shotIds"] = json!(["03"]);
    args["force"] = json!(true);
    assert_eq!(
        flow.execute_flow_batch_run(root, &args).await.unwrap()["blockedReason"],
        "BUDGET_EXCEEDED"
    );
    args["budget"]["videoRequests"] = json!(5);
    assert_eq!(
        flow.execute_flow_batch_run(root, &args).await.unwrap()["submittedShots"],
        json!(["03"])
    );
    manifest["shots"][1]["pinyin_tokens"][0]["py"] = json!("yi");
    write_json_atomic(&dir.join("manifest.json"), &manifest).unwrap();
    fs::write(dir.join("04_audio_sub/02_custom.wav"), b"local recording").unwrap();
    args = json!({"projectId":"moon","stage":"videos"});
    for stage in ["images", "videos"] {
        args["stage"] = json!(stage);
        let done = flow.execute_flow_batch_run(root, &args).await.unwrap();
        assert_eq!(
            done["skippedCompletedShots"],
            json!(["01", "02", "03", "04"])
        );
        assert_eq!(done["budgetUsage"]["imageRequests"], 4);
        assert_eq!(done["budgetUsage"]["videoRequests"], 5);
    }
    fs::write(dir.join("02_approved/02.png"), b"new first frame").unwrap();
    assert_eq!(
        flow.execute_flow_batch_run(root, &args).await.unwrap()["staleShots"],
        json!(["02"])
    );
    assert_eq!(
        *calls.lock().unwrap(),
        ["01", "03", "04", "01", "03", "04", "03"]
    );
    flow.shutdown();
}

#[test]
fn changing_caps_or_forcing_a_redo_requires_a_matching_single_use_grant() {
    use gcb_host::policy::{PermissionMode, PolicyEngine};
    let mut policy = PolicyEngine::new();
    let name = "flow_batch_run";
    for args in [
        json!({"stage":"images","budget":{"imageRequests":1,"candidatesPerShot":1,"videoRequests":0}}),
        json!({"stage":"videos","force":true}),
    ] {
        let grant = policy.issue_approval("w", "s", "op", name, &args, vec![], None);
        let mut authorize = |a: &Value, id: Option<&str>| {
            policy.authorize_tool_call(PermissionMode::Agent, "w", "s", "op", name, a, &[], id)
        };
        assert!(authorize(&args, None).is_err());
        assert!(authorize(&args, Some(&grant.approval_id)).is_ok());
        assert!(authorize(&args, Some(&grant.approval_id)).is_err());
    }
}

#[tokio::test]
async fn removing_shots_or_raising_candidate_count_cannot_evade_limits() {
    let tmp = tempdir().unwrap();
    let dir = project(tmp.path());
    let (orch, calls) = mock_browser(&dir, true, false);
    let mut req = request(&dir);
    let mut budget = req.budget.take().unwrap();
    budget.image_requests = 1;
    budget.candidates_per_shot = 1;
    req.budget = Some(budget);
    assert_eq!(
        orch.run_batch(req).await.unwrap()["submittedShots"],
        json!(["02"])
    );
    let path = dir.join("manifest.json");
    let mut m: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    m["shots"].as_array_mut().unwrap().remove(1);
    write_json_atomic(&path, &m).unwrap();
    for candidates in [1, 2] {
        m["defaults"]["candidates_per_shot"] = json!(candidates);
        write_json_atomic(&path, &m).unwrap();
        let mut next = request(&dir);
        next.shot_ids = Some(vec!["01".into()]);
        next.budget = None;
        if candidates == 2 {
            budget.image_requests = 3;
            next.budget = Some(budget);
        }
        let result = orch.run_batch(next).await.unwrap();
        assert_eq!(result["blockedReason"], "BUDGET_EXCEEDED");
        assert_eq!(result["budgetUsage"]["imageRequests"], 1);
    }
    assert_eq!(*calls.lock().unwrap(), ["02"]);
    orch.detach_outbound_sender();
}

#[tokio::test]
async fn hello_without_flow_blocks_online_operations_and_keeps_offline_previews_read_only() {
    use gcb_host::{error::ErrorCode, rpc::HostServer, transport::RpcRequest};

    let root = tempdir().unwrap();
    let dir = project(root.path());
    let jobs = dir.join("jobs.json");
    let before = fs::read(&jobs).unwrap();
    let lock = dir.join(".flow-batch.lock");
    let previous_lock = fs::read(&lock).ok();
    let server = HostServer::new(root.path().join("data")).unwrap();
    let (tx, mut rx) = mpsc::unbounded_channel();
    server.attach_outbound_sender(tx);
    let orch = &server.flow().orchestrator;
    let hello = |params| {
        server.handle_request(RpcRequest {
            v: 1,
            id: "hello".into(),
            method: "hello".into(),
            params,
        })
    };
    assert!(hello(json!({"protocolVersion":1})).await.ok);
    assert!(
        orch.is_extension_connected(),
        "legacy hello remains compatible"
    );
    assert!(
        hello(json!({"protocolVersion":1, "flowAdapterEnabled":false}))
            .await
            .ok
    );
    assert!(server.is_extension_connected(), "Dock is still available");
    assert!(!orch.is_extension_connected());
    assert!(
        hello(json!({"protocolVersion":1})).await.ok,
        "version probe"
    );
    assert!(
        !hello(json!({"protocolVersion":2,"flowAdapterEnabled":true}))
            .await
            .ok
    );
    assert!(!hello(json!({"flowAdapterEnabled":"true"})).await.ok);
    assert!(!orch.is_extension_connected());

    tokio::time::timeout(Duration::from_secs(2), async {
        for result in [
            orch.inspect(false, false).await,
            orch.restart_tab().await,
            orch.pause_queue(Some(&dir), None),
            orch.resume_queue(Some(&dir)).await,
            orch.spawn_resume_queue(Some(&dir)),
            orch.run_batch(request(&dir)).await,
        ] {
            let err = result.unwrap_err();
            assert_eq!(err.code, ErrorCode::PlatformBlocked);
            assert!(!err.retryable);
            assert!(err.message.contains("Flow adapter is disabled"));
        }
        let mut req = request(&dir);
        req.dry_run = true;
        let preview = orch.run_batch(req).await.unwrap();
        assert_eq!(preview["offline"], true);
        assert_eq!(preview["plannedShots"], json!(["02"]));
        assert_eq!(preview["submittedShots"], json!([]));
        assert_eq!(preview["actualSubmissionCount"], 0);
        let status = server
            .flow()
            .execute_flow_get_status(root.path(), &json!({"projectId":"moon"}))
            .unwrap();
        assert_eq!(status["projectId"], "moon");
    })
    .await
    .expect("disabled adapter must not wait on a browser response");
    assert!(matches!(
        rx.try_recv(),
        Err(mpsc::error::TryRecvError::Empty)
    ));
    assert_eq!(fs::read(jobs).unwrap(), before);
    assert_eq!(fs::read(lock).ok(), previous_lock);
    assert!(hello(json!({"flowAdapterEnabled":true})).await.ok);
    assert!(orch.is_extension_connected());
    assert!(hello(json!({"flowAdapterEnabled":false})).await.ok);
    server.detach_outbound_sender();
    let (tx, _rx) = mpsc::unbounded_channel();
    server.attach_outbound_sender(tx);
    assert!(orch.is_extension_connected(), "new legacy connection");
    server.shutdown().await;
}
