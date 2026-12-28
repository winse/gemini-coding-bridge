use gcb_host::flow::asset_server::FlowAssetServer;
use gcb_host::flow::drive_watcher::{DriveTransitionEvent, FlowDriveWatcher};
use gcb_host::flow::manifest::{
    init_flow_project_on_disk, load_manifest_from_dir, load_or_init_jobs_ledger,
    write_json_atomic, FlowManifest, FlowQueueState, ShotStageStatus,
};
use gcb_host::flow::orchestrator::{FlowBatchRunRequest, FlowOrchestrator, FlowPacingConfig};
use gcb_host::rpc::HostServer;
use gcb_host::setup::run_authorize_dir;
use gcb_host::transport::OutboundNativeFrame;
use serde_json::{json, Value};
use std::fs;
use std::time::Duration;
use tempfile::tempdir;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::sync::mpsc;

fn four_shot_manifest_json() -> Value {
    json!({
        "schema_version": "1.0",
        "project_id": "yong_e_stage2_parity",
        "title": "咏鹅",
        "author": "骆宾王",
        "defaults": {
            "aspect_ratio": "16:9",
            "image_model": "nano-banana-2",
            "video_model": "veo-3.1-fast",
            "candidates_per_shot": 1
        },
        "style_lock": "Traditional Chinese ink-wash animation on warm Xuan paper.",
        "negative_constraints": "no text, no subtitles, no Chinese characters, no watermark.",
        "characters": [],
        "shots": [
            {
                "shot_id": "01",
                "line_cn": "鹅，鹅，鹅，",
                "pinyin_tokens": [
                    { "char": "鹅", "py": "é" }, { "char": "，", "py": "" },
                    { "char": "鹅", "py": "é" }, { "char": "，", "py": "" },
                    { "char": "鹅", "py": "é" }, { "char": "，", "py": "" }
                ],
                "target_duration_sec": 3.0,
                "character_refs": [],
                "image_prompt": "Snow-white Chinese goose gliding on a tranquil pond at dawn.",
                "video_prompt": "Slow gentle pan as the goose glides smoothly across calm ripples.",
                "audio_prompt": "Audio: gentle water ripples."
            },
            {
                "shot_id": "02",
                "line_cn": "曲项向天歌。",
                "pinyin_tokens": [
                    { "char": "曲", "py": "qū" }, { "char": "项", "py": "xiàng" },
                    { "char": "向", "py": "xiàng" }, { "char": "天", "py": "tiān" },
                    { "char": "歌", "py": "gē" }, { "char": "。", "py": "" }
                ],
                "target_duration_sec": 3.0,
                "character_refs": [],
                "image_prompt": "Snow-white goose curving its neck gracefully toward the sky.",
                "video_prompt": "Gentle zoom as the goose arches its neck and calls skyward.",
                "audio_prompt": "Audio: soft morning breeze."
            },
            {
                "shot_id": "03",
                "line_cn": "白毛浮绿水，",
                "pinyin_tokens": [
                    { "char": "白", "py": "bái" }, { "char": "毛", "py": "máo" },
                    { "char": "浮", "py": "fú" }, { "char": "绿", "py": "lǜ" },
                    { "char": "水", "py": "shuǐ" }, { "char": "，", "py": "" }
                ],
                "target_duration_sec": 3.0,
                "character_refs": [],
                "image_prompt": "White feathers floating serenely on celadon-green pond water.",
                "video_prompt": "Slow floating camera following white feathers over green ripples.",
                "audio_prompt": "Audio: calm water."
            },
            {
                "shot_id": "04",
                "line_cn": "红掌拨清波。",
                "pinyin_tokens": [
                    { "char": "红", "py": "hóng" }, { "char": "掌", "py": "zhǎng" },
                    { "char": "拨", "py": "bō" }, { "char": "清", "py": "qīng" },
                    { "char": "波", "py": "bō" }, { "char": "。", "py": "" }
                ],
                "target_duration_sec": 3.0,
                "character_refs": [],
                "image_prompt": "Bright vermilion webbed feet paddling through crystal-clear ripples.",
                "video_prompt": "Close low-angle glide watching red webbed feet stir clear ripples.",
                "audio_prompt": "Audio: soft water splash."
            }
        ]
    })
}

#[tokio::test]
async fn stage2_videos_dry_run_matches_real_approval_and_completion_gates() {
    let tmp = tempdir().unwrap();
    let data_dir = tmp.path().join("gcb_data");
    let studio_root = tmp.path().join("FlowStudio");
    fs::create_dir_all(&studio_root).unwrap();
    let _ = run_authorize_dir(&data_dir, &studio_root, true).unwrap();

    let manifest_val = four_shot_manifest_json();

    // 0. Main 4-shot parity project: Stage 1 candidates (01_v1.jpg..04_v1.jpg) are on disk, 02_approved/ is EMPTY
    let manifest: FlowManifest = serde_json::from_value(manifest_val.clone()).unwrap();
    let (proj_dir, _) =
        init_flow_project_on_disk(&studio_root, Some("yong_e_stage2_parity"), &manifest, true)
            .unwrap();
    for sid in ["01", "02", "03", "04"] {
        let mut bytes = b"\xFF\xD8\xFF\xE0CANDIDATE_".to_vec();
        bytes.extend_from_slice(sid.as_bytes());
        fs::write(
            proj_dir.join("01_candidates").join(format!("{sid}_v1.jpg")),
            bytes,
        )
        .unwrap();
    }

    let pacing = FlowPacingConfig {
        max_concurrent_flow_tasks: 1,
        shot_jitter_min_ms: 0,
        shot_jitter_max_ms: 0,
        batch_size_before_cooldown: 4,
        batch_cooldown_min_ms: 0,
        batch_cooldown_max_ms: 0,
        inspect_timeout_ms: 2_000,
        image_render_timeout_ms: 2_000,
        video_render_timeout_ms: 2_000,
    };
    let asset_server = FlowAssetServer::default();
    let orchestrator = FlowOrchestrator::with_pacing(asset_server.clone(), pacing);
    let (tx, mut rx) = mpsc::unbounded_channel::<OutboundNativeFrame>();
    orchestrator.attach_outbound_sender(tx);

    let recorded_exec_shots = std::sync::Arc::new(std::sync::Mutex::new(Vec::<Value>::new()));
    let exec_log = recorded_exec_shots.clone();
    let orch_bg = orchestrator.clone();
    let studio_bg = studio_root.clone();

    let ext_task = tokio::spawn(async move {
        while let Some(frame) = rx.recv().await {
            let OutboundNativeFrame::Command(cmd) = frame else {
                continue;
            };
            match cmd.method.as_str() {
                "flow.inspect" => {
                    let _ = orch_bg.handle_extension_event(&json!({
                        "type": "flow.inspect_result",
                        "requestId": cmd.params["requestId"],
                        "authenticated": true,
                        "activeRoute": "/project/test-direct",
                        "agentModeDisabled": true,
                        "creditsRemaining": 500,
                        "availableModels": ["nano-banana-2", "veo-3.1-fast"],
                        "degradedAnchors": [],
                        "brokenAnchors": []
                    }));
                }
                "flow.exec_shot" => {
                    exec_log.lock().unwrap().push(cmd.params.clone());
                    let req_id = cmd.params["requestId"].as_str().unwrap().to_string();
                    let shot_id = cmd.params["shotId"].as_str().unwrap().to_string();
                    let is_dry = cmd.params["dryRun"].as_bool().unwrap_or(false);
                    let _ = orch_bg.handle_extension_event(&json!({
                        "type": "flow.shot_submitted",
                        "requestId": req_id,
                        "shotId": shot_id,
                        "dryRun": is_dry,
                        "rpcBatchId": if is_dry { Value::Null } else { json!(format!("rpc_vid_{shot_id}")) }
                    }));
                    if !is_dry {
                        let rels = cmd.params["targetRelPaths"].as_array().unwrap();
                        for (idx, rel_val) in rels.iter().enumerate() {
                            let rel = rel_val.as_str().unwrap();
                            let abs = studio_bg.join(rel);
                            fs::create_dir_all(abs.parent().unwrap()).unwrap();
                            fs::write(&abs, b"FAKE_MP4_CLIP").unwrap();
                            let _ = orch_bg.handle_extension_event(&json!({
                                "type": "flow.asset_saved",
                                "requestId": req_id,
                                "shotId": shot_id,
                                "variantIndex": idx + 1,
                                "savedRelPath": rel
                            }));
                        }
                    }
                }
                _ => {}
            }
        }
    });

    // Scenario A: 02_approved/ is EMPTY -> dryRun=true MUST match dryRun=false (no false-green pass!)
    let dry_missing = orchestrator
        .run_batch(FlowBatchRunRequest {
            project_dir: proj_dir.clone(),
            stage: "videos".to_string(),
            shot_ids: None,
            dry_run: true,
            force: false,
            budget: Some(gcb_host::flow::revisions::FlowBudget {image_requests: 6, candidates_per_shot: 2, video_requests: 5}),
            auto_advance_videos: Some(true),
        })
        .await
        .unwrap();
    assert_eq!(
        dry_missing["missingApprovalShots"],
        json!(["01", "02", "03", "04"]),
        "Stage-2 dryRun must report missingApprovalShots identically to real run; got: {dry_missing}"
    );
    assert_eq!(dry_missing["submittedShots"], json!([]));
    assert_eq!(dry_missing["skippedCompletedShots"], json!([]));
    assert_eq!(
        dry_missing["ok"], false,
        "dryRun must fail when all requested shots lack 02_approved/"
    );
    assert_eq!(dry_missing["dryRun"], true);
    assert_eq!(dry_missing["approvalRequired"], true);
    assert_eq!(dry_missing["blockedReason"], "MISSING_APPROVED_FRAMES");
    assert!(
        dry_missing["detail"]
            .as_str()
            .unwrap_or("")
            .contains("02_approved"),
        "missing approval detail should guide user to 02_approved/: {dry_missing}"
    );
    assert!(
        recorded_exec_shots.lock().unwrap().is_empty(),
        "dryRun=true must NOT dispatch flow.exec_shot for shots missing 02_approved/"
    );
    let ledger_after_dry = load_or_init_jobs_ledger(&proj_dir, &manifest).unwrap();
    assert!(
        !ledger_after_dry.auto_advance_videos,
        "dryRun=true must NOT mutate ledger.auto_advance_videos on disk"
    );
    assert_eq!(ledger_after_dry.queue_state, FlowQueueState::Idle);
    assert!(ledger_after_dry
        .shots
        .iter()
        .all(|s| s.video_attempts == 0 && s.video_status == ShotStageStatus::AwaitingApproval));

    // Real run (dryRun=false) with autoAdvanceVideos=true while 02_approved/ is empty:
    // MUST return identical missingApprovalShots & submittedShots, persist auto_advance_videos=true,
    // and keep queue_state=Idle (NOT PausedNeedsHuman) so FlowDriveWatcher stays armed.
    let real_missing = orchestrator
        .run_batch(FlowBatchRunRequest {
            project_dir: proj_dir.clone(),
            stage: "videos".to_string(),
            shot_ids: None,
            dry_run: false,
            force: false,
            budget: Some(gcb_host::flow::revisions::FlowBudget {image_requests: 6, candidates_per_shot: 2, video_requests: 5}),
            auto_advance_videos: Some(true),
        })
        .await
        .unwrap();
    assert_eq!(real_missing["ok"], false);
    assert_eq!(real_missing["dryRun"], false);
    assert_eq!(real_missing["approvalRequired"], true);
    assert_eq!(real_missing["blockedReason"], "MISSING_APPROVED_FRAMES");
    assert_eq!(
        real_missing["missingApprovalShots"],
        dry_missing["missingApprovalShots"]
    );
    assert_eq!(real_missing["submittedShots"], dry_missing["submittedShots"]);
    assert_eq!(
        real_missing["skippedCompletedShots"],
        dry_missing["skippedCompletedShots"]
    );
    assert!(recorded_exec_shots.lock().unwrap().is_empty());
    let ledger_after_real_missing = load_or_init_jobs_ledger(&proj_dir, &manifest).unwrap();
    assert!(ledger_after_real_missing.auto_advance_videos);
    assert_eq!(ledger_after_real_missing.queue_state, FlowQueueState::Idle);
    assert!(ledger_after_real_missing
        .shots
        .iter()
        .all(|s| s.video_attempts == 0));

    // Scenario B: Partial approval (02_approved/01.jpg & 02.jpg added; 03 & 04 still missing)
    fs::write(
        proj_dir.join("02_approved/01.jpg"),
        b"\xFF\xD8\xFF\xE0CANDIDATE_01",
    )
    .unwrap();
    fs::write(
        proj_dir.join("02_approved/02.jpg"),
        b"\xFF\xD8\xFF\xE0CANDIDATE_02",
    )
    .unwrap();

    let dry_partial = orchestrator
        .run_batch(FlowBatchRunRequest {
            project_dir: proj_dir.clone(),
            stage: "videos".to_string(),
            shot_ids: None,
            dry_run: true,
            force: false,
            budget: Some(gcb_host::flow::revisions::FlowBudget {image_requests: 6, candidates_per_shot: 2, video_requests: 5}),
            auto_advance_videos: None,
        })
        .await
        .unwrap();
    assert_eq!(dry_partial["ok"], true);
    assert_eq!(dry_partial["approvalRequired"], true);
    assert_eq!(dry_partial["submittedShots"], json!(["01", "02"]));
    assert_eq!(dry_partial["missingApprovalShots"], json!(["03", "04"]));
    assert_eq!(dry_partial["skippedCompletedShots"], json!([]));
    {
        let cmds = recorded_exec_shots.lock().unwrap();
        assert_eq!(cmds.len(), 2);
        for (idx, expected_sid) in ["01", "02"].iter().enumerate() {
            assert_eq!(cmds[idx]["shotId"], *expected_sid);
            assert_eq!(cmds[idx]["dryRun"], true);
            let tickets = cmds[idx]["loopbackAssetTickets"].as_array().unwrap();
            assert_eq!(
                tickets.len(),
                1,
                "Stage-2 dryRun must attach real start_frame ticket for approved shot {expected_sid}"
            );
            assert_eq!(tickets[0]["role"], "start_frame");
            assert_eq!(tickets[0]["filename"], format!("{expected_sid}.jpg"));
        }
    }
    let ledger_after_dry_partial = load_or_init_jobs_ledger(&proj_dir, &manifest).unwrap();
    assert!(ledger_after_dry_partial
        .shots
        .iter()
        .all(|s| s.video_attempts == 0));

    // Real run submits the EXACT same partial set ["01", "02"] and renders 03_clips/01.mp4 & 02.mp4
    recorded_exec_shots.lock().unwrap().clear();
    let real_partial = orchestrator
        .run_batch(FlowBatchRunRequest {
            project_dir: proj_dir.clone(),
            stage: "videos".to_string(),
            shot_ids: None,
            dry_run: false,
            force: false,
            budget: Some(gcb_host::flow::revisions::FlowBudget {image_requests: 6, candidates_per_shot: 2, video_requests: 5}),
            auto_advance_videos: None,
        })
        .await
        .unwrap();
    assert_eq!(real_partial["ok"], true);
    assert_eq!(real_partial["submittedShots"], json!(["01", "02"]));
    assert_eq!(real_partial["missingApprovalShots"], json!(["03", "04"]));
    let ledger_after_real_partial = load_or_init_jobs_ledger(&proj_dir, &manifest).unwrap();
    assert_eq!(ledger_after_real_partial.shots[0].video_attempts, 1);
    assert_eq!(ledger_after_real_partial.shots[1].video_attempts, 1);
    assert_eq!(ledger_after_real_partial.shots[2].video_attempts, 0);
    assert_eq!(ledger_after_real_partial.shots[3].video_attempts, 0);

    // Scenario C: Completed-shot skip parity (01 & 02 already succeeded; 03 now approved; 04 still missing)
    fs::write(
        proj_dir.join("02_approved/03.jpg"),
        b"\xFF\xD8\xFF\xE0CANDIDATE_03",
    )
    .unwrap();
    recorded_exec_shots.lock().unwrap().clear();
    let dry_with_completed = orchestrator
        .run_batch(FlowBatchRunRequest {
            project_dir: proj_dir.clone(),
            stage: "videos".to_string(),
            shot_ids: None,
            dry_run: true,
            force: false,
            budget: Some(gcb_host::flow::revisions::FlowBudget {image_requests: 6, candidates_per_shot: 2, video_requests: 5}),
            auto_advance_videos: None,
        })
        .await
        .unwrap();
    assert_eq!(dry_with_completed["ok"], true);
    assert_eq!(
        dry_with_completed["skippedCompletedShots"],
        json!(["01", "02"])
    );
    assert_eq!(dry_with_completed["submittedShots"], json!(["03"]));
    assert_eq!(dry_with_completed["missingApprovalShots"], json!(["04"]));
    assert_eq!(recorded_exec_shots.lock().unwrap().len(), 1);
    assert_eq!(recorded_exec_shots.lock().unwrap()[0]["shotId"], "03");

    // force=true + dryRun=true still allows re-testing an already-completed shot without mutating ledger
    recorded_exec_shots.lock().unwrap().clear();
    let dry_forced = orchestrator
        .run_batch(FlowBatchRunRequest {
            project_dir: proj_dir.clone(),
            stage: "videos".to_string(),
            shot_ids: Some(vec!["01".to_string()]),
            dry_run: true,
            force: true,
            budget: Some(gcb_host::flow::revisions::FlowBudget {image_requests: 6, candidates_per_shot: 2, video_requests: 5}),
            auto_advance_videos: None,
        })
        .await
        .unwrap();
    assert_eq!(dry_forced["ok"], true);
    assert_eq!(dry_forced["skippedCompletedShots"], json!([]));
    assert_eq!(dry_forced["submittedShots"], json!(["01"]));
    let ledger_after_forced_dry = load_or_init_jobs_ledger(&proj_dir, &manifest).unwrap();
    assert_eq!(
        ledger_after_forced_dry.shots[0].video_status,
        ShotStageStatus::Succeeded
    );
    assert_eq!(ledger_after_forced_dry.shots[0].video_attempts, 1);

    // Scenario D: FlowDriveWatcher re-arms cleanly when autoAdvanceVideos flips false -> true
    // even if 02_approved/ was already polled while disarmed, and flow_init_project persists autoAdvanceVideos.
    fs::write(
        proj_dir.join("02_approved/04.jpg"),
        b"\xFF\xD8\xFF\xE0CANDIDATE_04",
    )
    .unwrap();
    let watcher = FlowDriveWatcher::new();
    watcher.watch_project(proj_dir.clone(), false);
    let first_ev = watcher.poll_transitions_once();
    assert!(first_ev.iter().any(|ev| matches!(
        ev,
        DriveTransitionEvent::ApprovedFramesReady { ready_shot_ids, .. }
            if ready_shot_ids == &vec!["03".to_string(), "04".to_string()]
    )));
    // Second poll while still false is deduped
    assert!(watcher.poll_transitions_once().is_empty());
    // Enabling autoAdvanceVideos (false -> true) clears dedup cache so the watcher emits again
    watcher.watch_project_opt(proj_dir.clone(), Some(true));
    let rearmed_ev = watcher.poll_transitions_once();
    assert!(rearmed_ev.iter().any(|ev| matches!(
        ev,
        DriveTransitionEvent::ApprovedFramesReady { ready_shot_ids, .. }
            if ready_shot_ids == &vec!["03".to_string(), "04".to_string()]
    )));

    let host = HostServer::new(data_dir).unwrap();
    let init_auto = host
        .execute_loopback_mcp_tool(
            None,
            "flow_init_project",
            &json!({
                "project_dir_name": "yong_e_auto_init",
                "auto_advance_videos": true,
                "manifest": manifest_val
            }),
        )
        .await
        .unwrap();
    assert_eq!(init_auto["ok"], true);
    assert_eq!(init_auto["ledger"]["autoAdvanceVideos"], true);
    let auto_init_manifest = load_manifest_from_dir(&studio_root.join("yong_e_auto_init")).unwrap();
    let auto_init_ledger =
        load_or_init_jobs_ledger(&studio_root.join("yong_e_auto_init"), &auto_init_manifest)
            .unwrap();
    assert!(
        auto_init_ledger.auto_advance_videos,
        "flow_init_project(autoAdvanceVideos=true) must persist auto_advance_videos=true to jobs.json"
    );
    host.shutdown().await;

    orchestrator.detach_outbound_sender();
    asset_server.shutdown();
    ext_task.abort();
}

#[tokio::test]
async fn self_heal_never_restarts_or_resubmits_after_shot_submitted_timeout() {
    let tmp = tempdir().unwrap();
    let studio_root = tmp.path().join("FlowStudio");
    let manifest: FlowManifest = serde_json::from_value(four_shot_manifest_json()).unwrap();
    let (proj_dir, _) =
        init_flow_project_on_disk(&studio_root, Some("yong_e_no_resubmit"), &manifest, true)
            .unwrap();
    for sid in ["01", "02"] {
        fs::write(
            proj_dir.join("02_approved").join(format!("{sid}.jpg")),
            b"\xFF\xD8\xFF\xE0APPROVED",
        )
        .unwrap();
    }

    let pacing = FlowPacingConfig {
        max_concurrent_flow_tasks: 1,
        shot_jitter_min_ms: 0,
        shot_jitter_max_ms: 0,
        batch_size_before_cooldown: 4,
        batch_cooldown_min_ms: 0,
        batch_cooldown_max_ms: 0,
        inspect_timeout_ms: 2_000,
        image_render_timeout_ms: 80,
        video_render_timeout_ms: 80,
    };
    let asset_server = FlowAssetServer::default();
    let orchestrator = FlowOrchestrator::with_pacing(asset_server.clone(), pacing);
    let (tx, mut rx) = mpsc::unbounded_channel::<OutboundNativeFrame>();
    orchestrator.attach_outbound_sender(tx);

    let exec_shots_seen = std::sync::Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
    let restart_count = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let exec_log = exec_shots_seen.clone();
    let rst_counter = restart_count.clone();
    let orch_bg = orchestrator.clone();
    let studio_bg = studio_root.clone();
    let shot2_attempt = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let shot2_counter = shot2_attempt.clone();

    let ext_task = tokio::spawn(async move {
        while let Some(frame) = rx.recv().await {
            let OutboundNativeFrame::Command(cmd) = frame else {
                continue;
            };
            match cmd.method.as_str() {
                "flow.inspect" => {
                    let _ = orch_bg.handle_extension_event(&json!({
                        "type": "flow.inspect_result",
                        "requestId": cmd.params["requestId"],
                        "authenticated": true,
                        "activeRoute": "/project/test-direct",
                        "agentModeDisabled": true,
                        "creditsRemaining": 500,
                        "availableModels": ["veo-3.1-fast"],
                        "degradedAnchors": [],
                        "brokenAnchors": []
                    }));
                }
                "flow.restart_tab" => {
                    rst_counter.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                    let _ = orch_bg.handle_extension_event(&json!({
                        "type": "flow.tab_restarted",
                        "requestId": cmd.params["requestId"],
                        "tabId": 99,
                        "authenticated": true
                    }));
                }
                "flow.exec_shot" => {
                    let req_id = cmd.params["requestId"].as_str().unwrap().to_string();
                    let shot_id = cmd.params["shotId"].as_str().unwrap().to_string();
                    exec_log.lock().unwrap().push(shot_id.clone());
                    if shot_id == "01" {
                        // Shot 01 emits `flow.shot_submitted` with an RPC batch ID, then delivery stalls!
                        let _ = orch_bg.handle_extension_event(&json!({
                            "type": "flow.shot_submitted",
                            "requestId": req_id,
                            "shotId": "01",
                            "rpcBatchId": "rpc_video_01_billed"
                        }));
                    } else if shot_id == "02" {
                        // Shot 02 loses its first receipt, then succeeds on an explicit retry.
                        let attempt = shot2_counter.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                        if attempt >= 1 {
                            let _ = orch_bg.handle_extension_event(&json!({
                                "type": "flow.shot_submitted",
                                "requestId": req_id,
                                "shotId": "02",
                                "rpcBatchId": "rpc_video_02_ok"
                            }));
                            let rel = cmd.params["targetRelPaths"][0].as_str().unwrap();
                            let abs = studio_bg.join(rel);
                            fs::create_dir_all(abs.parent().unwrap()).unwrap();
                            fs::write(&abs, b"\x00\x00\x00\x18ftypmp42VIDEO02").unwrap();
                            let _ = orch_bg.handle_extension_event(&json!({
                                "type": "flow.asset_saved",
                                "requestId": req_id,
                                "shotId": "02",
                                "variantIndex": 1,
                                "savedRelPath": rel
                            }));
                        }
                    }
                }
                _ => {}
            }
        }
    });

    // 1. Timeout AFTER `flow.shot_submitted` MUST NOT call `flow.restart_tab` and MUST NOT re-submit shot 01!
    let res1 = orchestrator
        .run_batch(FlowBatchRunRequest {
            project_dir: proj_dir.clone(),
            stage: "videos".to_string(),
            shot_ids: Some(vec!["01".to_string()]),
            dry_run: false,
            force: false,
            budget: Some(gcb_host::flow::revisions::FlowBudget {image_requests: 6, candidates_per_shot: 2, video_requests: 5}),
            auto_advance_videos: None,
        })
        .await
        .unwrap();
    assert_eq!(res1["ok"], false);
    assert_eq!(res1["pausedNeedsHuman"], true);
    assert_eq!(res1["reason"], "SUBMITTED_DELIVERY_TIMEOUT");
    assert_eq!(res1["preserveSubmittedStatus"], true);
    assert_eq!(
        restart_count.load(std::sync::atomic::Ordering::SeqCst),
        0,
        "must NEVER restart Flow tab after flow.shot_submitted was already confirmed"
    );
    assert_eq!(
        *exec_shots_seen.lock().unwrap(),
        vec!["01".to_string()],
        "must NEVER re-submit shot 01 after flow.shot_submitted timed out waiting for delivery"
    );

    let ledger_after_timeout = load_or_init_jobs_ledger(&proj_dir, &manifest).unwrap();
    assert_eq!(ledger_after_timeout.queue_state, FlowQueueState::PausedNeedsHuman);
    assert_eq!(ledger_after_timeout.shots[0].video_status, ShotStageStatus::Submitted);
    assert_eq!(
        ledger_after_timeout.shots[0].last_rpc_batch_id.as_deref(),
        Some("rpc_video_01_billed")
    );
    assert_eq!(ledger_after_timeout.shots[0].video_attempts, 1);

    // 2. Subsequent `run_batch(force: false)` (both dryRun=true and dryRun=false) MUST refuse blind re-submit!
    exec_shots_seen.lock().unwrap().clear();
    for is_dry in [true, false] {
        let blocked = orchestrator
            .run_batch(FlowBatchRunRequest {
                project_dir: proj_dir.clone(),
                stage: "videos".to_string(),
                shot_ids: Some(vec!["01".to_string()]),
                dry_run: is_dry,
                force: false,
                budget: Some(gcb_host::flow::revisions::FlowBudget {image_requests: 6, candidates_per_shot: 2, video_requests: 5}),
                auto_advance_videos: None,
            })
            .await
            .unwrap();
        assert_eq!(blocked["ok"], false);
        assert_eq!(blocked["blockedReason"], "UNCONFIRMED_SUBMITTED_SHOTS");
        assert_eq!(blocked["unconfirmedSubmittedShots"], json!(["01"]));
        assert_eq!(blocked["submittedShots"], json!([]));
        assert!(exec_shots_seen.lock().unwrap().is_empty());
    }

    // 3. Once the already-rendered MP4 is placed in `03_clips/01.mp4`, reconcile marks it Succeeded and skips!
    fs::write(proj_dir.join("03_clips/01.mp4"), b"\x00\x00\x00\x18ftypmp42RECOVERED").unwrap();
    let after_recover = orchestrator
        .run_batch(FlowBatchRunRequest {
            project_dir: proj_dir.clone(),
            stage: "videos".to_string(),
            shot_ids: Some(vec!["01".to_string()]),
            dry_run: false,
            force: false,
            budget: Some(gcb_host::flow::revisions::FlowBudget {image_requests: 6, candidates_per_shot: 2, video_requests: 5}),
            auto_advance_videos: None,
        })
        .await
        .unwrap();
    assert_eq!(after_recover["ok"], true);
    assert_eq!(after_recover["skippedCompletedShots"], json!(["01"]));
    assert_eq!(after_recover["unconfirmedSubmittedShots"], json!([]));

    // 4. V13: Losing the receipt cannot distinguish "not clicked" from "already charged".
    // Pause until the user verifies the first attempt, then allow an explicit force retry.
    exec_shots_seen.lock().unwrap().clear();
    let res2 = orchestrator
        .run_batch(FlowBatchRunRequest {
            project_dir: proj_dir.clone(),
            stage: "videos".to_string(),
            shot_ids: Some(vec!["02".to_string()]),
            dry_run: false,
            force: false,
            budget: Some(gcb_host::flow::revisions::FlowBudget {image_requests: 6, candidates_per_shot: 2, video_requests: 5}),
            auto_advance_videos: None,
        })
        .await
        .unwrap();
    assert_eq!(res2["ok"], false);
    assert_eq!(res2["reason"], "SUBMISSION_UNCONFIRMED");
    assert_eq!(res2["preserveSubmittedStatus"], true);
    assert_eq!(restart_count.load(std::sync::atomic::Ordering::SeqCst), 0);
    assert_eq!(*exec_shots_seen.lock().unwrap(), vec!["02".to_string()]);
    let verified_retry = orchestrator.run_batch(FlowBatchRunRequest {
        project_dir: proj_dir.clone(),
        stage: "videos".to_string(),
        shot_ids: Some(vec!["02".to_string()]),
        dry_run: false,
        force: true,
        budget: Some(gcb_host::flow::revisions::FlowBudget {image_requests: 6, candidates_per_shot: 2, video_requests: 5}),
        auto_advance_videos: None,
    }).await.unwrap();
    assert_eq!(verified_retry["ok"], true);
    assert_eq!(verified_retry["submittedShots"], json!(["02"]));
    assert_eq!(restart_count.load(std::sync::atomic::Ordering::SeqCst), 0);
    assert_eq!(*exec_shots_seen.lock().unwrap(), vec!["02".to_string(), "02".to_string()]);

    orchestrator.detach_outbound_sender();
    asset_server.shutdown();
    ext_task.abort();
}

#[tokio::test]
async fn session_close_cancels_live_flow_batch_and_status_detects_stale_running_ledger() {
    let tmp = tempdir().unwrap();
    let data_dir = tmp.path().join("gcb_data");
    let studio_root = tmp.path().join("FlowStudio");
    fs::create_dir_all(&studio_root).unwrap();
    let _ = run_authorize_dir(&data_dir, &studio_root, true).unwrap();

    let manifest: FlowManifest = serde_json::from_value(four_shot_manifest_json()).unwrap();
    let (proj_dir, _) =
        init_flow_project_on_disk(&studio_root, Some("yong_e_stop_cancel"), &manifest, true)
            .unwrap();
    fs::write(proj_dir.join("02_approved/01.jpg"), b"\xFF\xD8\xFF\xE0APPROVED").unwrap();

    let pacing = FlowPacingConfig {
        max_concurrent_flow_tasks: 1,
        shot_jitter_min_ms: 0,
        shot_jitter_max_ms: 0,
        batch_size_before_cooldown: 4,
        batch_cooldown_min_ms: 0,
        batch_cooldown_max_ms: 0,
        inspect_timeout_ms: 2_000,
        image_render_timeout_ms: 10_000,
        video_render_timeout_ms: 10_000,
    };
    let asset_server = FlowAssetServer::default();
    let orchestrator = FlowOrchestrator::with_pacing(asset_server.clone(), pacing);
    let (tx, mut rx) = mpsc::unbounded_channel::<OutboundNativeFrame>();
    orchestrator.attach_outbound_sender(tx);

    let submitted_notify = std::sync::Arc::new(tokio::sync::Notify::new());
    let sub_n = submitted_notify.clone();
    let pause_cmd_seen = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let pause_seen = pause_cmd_seen.clone();
    let orch_bg = orchestrator.clone();

    let ext_task = tokio::spawn(async move {
        while let Some(frame) = rx.recv().await {
            let OutboundNativeFrame::Command(cmd) = frame else {
                continue;
            };
            match cmd.method.as_str() {
                "flow.inspect" => {
                    let _ = orch_bg.handle_extension_event(&json!({
                        "type": "flow.inspect_result",
                        "requestId": cmd.params["requestId"],
                        "authenticated": true,
                        "activeRoute": "/project/test-direct",
                        "agentModeDisabled": true,
                        "creditsRemaining": 500,
                        "availableModels": ["veo-3.1-fast"],
                        "degradedAnchors": [],
                        "brokenAnchors": []
                    }));
                }
                "flow.exec_shot" => {
                    let _ = orch_bg.handle_extension_event(&json!({
                        "type": "flow.shot_submitted",
                        "requestId": cmd.params["requestId"],
                        "shotId": cmd.params["shotId"],
                        "rpcBatchId": "rpc_live_01"
                    }));
                    sub_n.notify_waiters();
                }
                "flow.pause_queue" => {
                    pause_seen.store(true, std::sync::atomic::Ordering::SeqCst);
                }
                _ => {}
            }
        }
    });

    let orch_run = orchestrator.clone();
    let proj_run = proj_dir.clone();
    let batch_handle = tokio::spawn(async move {
        orch_run
            .run_batch_for_session(
                FlowBatchRunRequest {
                    project_dir: proj_run,
                    stage: "videos".to_string(),
                    shot_ids: Some(vec!["01".to_string()]),
                    dry_run: false,
                    force: false,
                    budget: Some(gcb_host::flow::revisions::FlowBudget {image_requests: 6, candidates_per_shot: 2, video_requests: 5}),
                    auto_advance_videos: Some(true),
                },
                Some("sess-stop-01".to_string()),
            )
            .await
    });

    // Wait until shot 01 is submitted & actively running, then close the session
    tokio::time::timeout(Duration::from_secs(3), submitted_notify.notified())
        .await
        .expect("shot 01 submitted");
    assert!(orchestrator.is_batch_active_for_project(&proj_dir));
    assert!(!orchestrator.pause_if_running_for_session("unrelated-session", "SESSION_CLOSED"));
    assert!(orchestrator.pause_if_running_for_session("sess-stop-01", "SESSION_CLOSED"));

    let stop_res = tokio::time::timeout(Duration::from_secs(3), batch_handle)
        .await
        .expect("batch unwinds promptly on session close")
        .unwrap()
        .unwrap();
    assert_eq!(stop_res["ok"], false);
    assert_eq!(stop_res["pausedNeedsHuman"], true);
    assert_eq!(stop_res["reason"], "SESSION_CLOSED");
    assert_eq!(stop_res["preserveSubmittedStatus"], true);
    assert!(!orchestrator.is_batch_active_for_project(&proj_dir));
    assert!(pause_cmd_seen.load(std::sync::atomic::Ordering::SeqCst));

    let persisted = load_or_init_jobs_ledger(&proj_dir, &manifest).unwrap();
    assert_eq!(persisted.queue_state, FlowQueueState::PausedNeedsHuman);
    assert_eq!(persisted.current_shot_id, None);
    assert_eq!(persisted.shots[0].video_status, ShotStageStatus::Submitted);

    // Simulate a crashed/stale `jobs.json` stuck in `running` with shot 01 `submitted`
    let mut stale_ledger = persisted;
    stale_ledger.queue_state = FlowQueueState::Running;
    stale_ledger.current_shot_id = Some("01".to_string());
    write_json_atomic(&proj_dir.join("jobs.json"), &stale_ledger).unwrap();

    let host = HostServer::new(data_dir).unwrap();
    let status = host
        .execute_loopback_mcp_tool(
            None,
            "flow_get_status",
            &json!({ "project_id": "yong_e_stage2_parity" }),
        )
        .await
        .unwrap();
    assert_eq!(status["liveBatchActive"], false);
    assert_eq!(status["staleRunningState"], true);
    assert_eq!(status["unconfirmedSubmittedShots"], json!(["01"]));
    assert!(status["staleWarning"].as_str().unwrap_or("").contains("No live Flow batch"));

    host.shutdown().await;
    orchestrator.detach_outbound_sender();
    asset_server.shutdown();
    ext_task.abort();
}

#[tokio::test]
async fn video_upload_ticket_rejects_jpeg_cover_poster_with_415_and_preserves_ticket_for_mp4() {
    let tmp = tempdir().unwrap();
    let project_dir = tmp.path().join("yong-e-video-upload");
    fs::create_dir_all(project_dir.join("03_clips")).unwrap();

    let server = FlowAssetServer::new(Duration::from_secs(60));
    let ticket = server
        .issue_upload_ticket(
            &project_dir,
            "03_clips/01.mp4",
            "yong-e-video-upload/03_clips/01.mp4",
            1,
            "video",
            None,
        )
        .await
        .unwrap();

    // 1. Attempting to upload a 512x288 JPEG poster to a stage=video ticket MUST fail with HTTP 415
    let jpeg_cover = b"\xFF\xD8\xFF\xE0FAKE_VIDEO_COVER_POSTER_JPG";
    let mut bad_put = format!(
        "PUT {} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nContent-Type: image/jpeg\r\nContent-Length: {}\r\n\r\n",
        ticket.path,
        ticket.port,
        jpeg_cover.len()
    )
    .into_bytes();
    bad_put.extend_from_slice(jpeg_cover);

    let mut s1 = TcpStream::connect(("127.0.0.1", ticket.port)).await.unwrap();
    s1.write_all(&bad_put).await.unwrap();
    s1.flush().await.unwrap();
    let mut r1 = Vec::new();
    s1.read_to_end(&mut r1).await.unwrap();
    let r1_str = String::from_utf8_lossy(&r1);
    assert!(
        r1_str.starts_with("HTTP/1.1 415"),
        "expected HTTP 415 rejecting JPEG cover for video ticket, got: {r1_str}"
    );
    assert!(
        !project_dir.join("03_clips/01.mp4").exists(),
        "03_clips/01.mp4 must NOT be written from a JPEG cover image"
    );

    // 2. The ticket MUST remain intact so the real ISO BMFF MP4 upload succeeds with HTTP 200
    let mp4_payload = b"\x00\x00\x00\x18ftypmp42\x00\x00\x00\x00mp42isomFAKE_VIDEO_STREAM";
    let mut good_put = format!(
        "PUT {} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nContent-Type: video/mp4\r\nContent-Length: {}\r\n\r\n",
        ticket.path,
        ticket.port,
        mp4_payload.len()
    )
    .into_bytes();
    good_put.extend_from_slice(mp4_payload);

    let mut s2 = TcpStream::connect(("127.0.0.1", ticket.port)).await.unwrap();
    s2.write_all(&good_put).await.unwrap();
    s2.flush().await.unwrap();
    let mut r2 = Vec::new();
    s2.read_to_end(&mut r2).await.unwrap();
    let r2_str = String::from_utf8_lossy(&r2);
    assert!(
        r2_str.starts_with("HTTP/1.1 200 OK"),
        "expected HTTP 200 for real MP4 upload, got: {r2_str}"
    );
    assert_eq!(
        fs::read(project_dir.join("03_clips/01.mp4")).unwrap(),
        mp4_payload
    );

    server.shutdown();
}

#[tokio::test]
async fn pre_submit_start_frame_attach_failure_releases_reservation_and_legacy_ledger_reclaims_safely() {
    let tmp = tempdir().unwrap();
    let data_dir = tmp.path().join("gcb_data");
    let studio_root = tmp.path().join("FlowStudio");
    fs::create_dir_all(&studio_root).unwrap();
    let _ = run_authorize_dir(&data_dir, &studio_root, true).unwrap();

    let manifest: FlowManifest = serde_json::from_value(four_shot_manifest_json()).unwrap();
    let (proj_dir, _) =
        init_flow_project_on_disk(&studio_root, Some("jing_ye_si_reclaim"), &manifest, true)
            .unwrap();
    fs::write(proj_dir.join("01_candidates/02_v1.png"), b"CAND").unwrap();
    fs::write(proj_dir.join("01_candidates/02_v2.png"), b"CAND").unwrap();
    fs::write(proj_dir.join("02_approved/02.webp"), b"APPROVED_WEBP").unwrap();

    let asset_server = FlowAssetServer::default();
    let mut pacing = FlowPacingConfig::default();
    pacing.shot_jitter_min_ms = 0;
    pacing.shot_jitter_max_ms = 0;
    pacing.video_render_timeout_ms = 500;
    pacing.inspect_timeout_ms = 500;
    let orchestrator = FlowOrchestrator::with_pacing(asset_server.clone(), pacing);

    let (tx, mut rx) = mpsc::unbounded_channel();
    orchestrator.attach_outbound_sender(tx);

    let attempt_no = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let attempt_bg = std::sync::Arc::clone(&attempt_no);
    let orch_bg = orchestrator.clone();
    let studio_bg = studio_root.clone();
    let ext_task = tokio::spawn(async move {
        while let Some(frame) = rx.recv().await {
            let OutboundNativeFrame::Command(cmd) = frame else {
                continue;
            };
            let req_id = cmd.params["requestId"].as_str().unwrap_or("").to_string();
            match cmd.method.as_str() {
                "flow.inspect" => {
                    let _ = orch_bg.handle_extension_event(&json!({
                        "type": "flow.inspect_result",
                        "requestId": req_id,
                        "authenticated": true,
                        "activeRoute": "/project/p2",
                        "agentModeDisabled": true,
                        "creditsRemaining": 100,
                        "availableModels": ["veo-3.1-fast"],
                        "degradedAnchors": [],
                        "brokenAnchors": []
                    }));
                }
                "flow.exec_shot" => {
                    let n = attempt_bg.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                    if n == 0 {
                        // Pre-submission failure: NO flow.shot_submitted emitted
                        let _ = orch_bg.handle_extension_event(&json!({
                            "type": "flow.paused_needs_human",
                            "requestId": req_id,
                            "reason": "START_FRAME_ATTACH_FAILED",
                            "detail": "Approved start frame (02.webp) could not be verified as attached"
                        }));
                    } else {
                        let _ = orch_bg.handle_extension_event(&json!({
                            "type": "flow.shot_submitted",
                            "requestId": req_id,
                            "shotId": "02",
                            "rpcBatchId": "rpc_vid_02_ok"
                        }));
                        let rel = cmd.params["targetRelPaths"][0].as_str().unwrap();
                        let abs = studio_bg.join(rel);
                        fs::create_dir_all(abs.parent().unwrap()).unwrap();
                        fs::write(&abs, b"\x00\x00\x00\x18ftypmp42VIDEO02_OK").unwrap();
                        let _ = orch_bg.handle_extension_event(&json!({
                            "type": "flow.asset_saved",
                            "requestId": req_id,
                            "shotId": "02",
                            "variantIndex": 1,
                            "savedRelPath": rel
                        }));
                    }
                }
                _ => {}
            }
        }
    });

    // 1. First run fails with START_FRAME_ATTACH_FAILED before submission -> reservation is cleanly released
    let res1 = orchestrator
        .run_batch(FlowBatchRunRequest {
            project_dir: proj_dir.clone(),
            stage: "videos".to_string(),
            shot_ids: Some(vec!["02".to_string()]),
            dry_run: false,
            force: false,
            budget: Some(gcb_host::flow::revisions::FlowBudget {
                image_requests: 1,
                candidates_per_shot: 2,
                video_requests: 1,
            }),
            auto_advance_videos: Some(false),
        })
        .await
        .unwrap();
    assert_eq!(res1["ok"], false);
    assert_eq!(res1["pausedNeedsHuman"], true);
    assert_eq!(res1["reason"], "START_FRAME_ATTACH_FAILED");
    assert_eq!(res1["preserveSubmittedStatus"], false);
    assert_eq!(res1["budgetUsage"]["videoRequests"], 0);

    let ledger_after_pause = load_or_init_jobs_ledger(&proj_dir, &manifest).unwrap();
    let shot2 = ledger_after_pause.shots.iter().find(|s| s.shot_id == "02").unwrap();
    assert_eq!(shot2.video_status, ShotStageStatus::Pending);
    assert_eq!(shot2.video_attempts, 0);
    assert!(shot2.attempts.is_empty());

    // 2. Retrying with tight budget (videoRequests=1, force=false) succeeds without BUDGET_EXCEEDED or UNCONFIRMED_SUBMITTED_SHOTS
    let res2 = orchestrator
        .run_batch(FlowBatchRunRequest {
            project_dir: proj_dir.clone(),
            stage: "videos".to_string(),
            shot_ids: Some(vec!["02".to_string()]),
            dry_run: false,
            force: false,
            budget: Some(gcb_host::flow::revisions::FlowBudget {
                image_requests: 1,
                candidates_per_shot: 2,
                video_requests: 1,
            }),
            auto_advance_videos: Some(false),
        })
        .await
        .unwrap();
    assert_eq!(res2["ok"], true);
    assert_eq!(res2["submittedShots"], json!(["02"]));
    assert_eq!(res2["budgetUsage"]["videoRequests"], 1);

    // 3. Legacy ledger saved by an older host (paused on START_FRAME_ATTACH_FAILED with videoStatus=submitted & no rpcBatchId)
    //    is safely reclaimed on read, while a submitted shot with lastRpcBatchId is NEVER reclaimed.
    let (legacy_dir, mut legacy_ledger) =
        init_flow_project_on_disk(&studio_root, Some("jing_ye_si_legacy"), &manifest, true)
            .unwrap();
    fs::write(legacy_dir.join("02_approved/02.webp"), b"APPROVED_WEBP").unwrap();
    fs::write(legacy_dir.join("02_approved/03.webp"), b"APPROVED_WEBP").unwrap();
    legacy_ledger.queue_state = FlowQueueState::PausedNeedsHuman;
    legacy_ledger.active_stage = Some("videos".to_string());
    legacy_ledger.pause_reason = Some("START_FRAME_ATTACH_FAILED".to_string());
    legacy_ledger.pause_detail = Some("Approved start frame could not be verified".to_string());
    if let Some(s2) = legacy_ledger.shots.iter_mut().find(|s| s.shot_id == "02") {
        s2.approved_frame_rel_path = Some("02_approved/02.webp".to_string());
        s2.video_status = ShotStageStatus::Submitted;
        s2.video_attempts = 1;
        s2.last_rpc_batch_id = None;
        s2.last_error = Some("[START_FRAME_ATTACH_FAILED] Approved start frame could not be verified".to_string());
        s2.attempts.push(gcb_host::flow::manifest::FlowShotAttempt {
            request_id: "legacy-req-02".to_string(),
            batch_id: "legacy-batch".to_string(),
            stage: "videos".to_string(),
            model: "veo-3.1-fast".to_string(),
            output_count: 1,
            reserved_at_ms: 1,
        });
    }
    if let Some(s3) = legacy_ledger.shots.iter_mut().find(|s| s.shot_id == "03") {
        s3.approved_frame_rel_path = Some("02_approved/03.webp".to_string());
        s3.video_status = ShotStageStatus::Submitted;
        s3.video_attempts = 1;
        s3.last_rpc_batch_id = Some("rpc_already_billed".to_string());
        s3.last_error = Some("[START_FRAME_ATTACH_FAILED] should not reclaim when rpc exists".to_string());
        s3.attempts.push(gcb_host::flow::manifest::FlowShotAttempt {
            request_id: "legacy-req-03".to_string(),
            batch_id: "legacy-batch".to_string(),
            stage: "videos".to_string(),
            model: "veo-3.1-fast".to_string(),
            output_count: 1,
            reserved_at_ms: 1,
        });
    }
    gcb_host::flow::manifest::write_json_atomic(&legacy_dir.join("jobs.json"), &legacy_ledger)
        .unwrap();

    let reclaimed = load_or_init_jobs_ledger(&legacy_dir, &manifest).unwrap();
    let rs2 = reclaimed.shots.iter().find(|s| s.shot_id == "02").unwrap();
    assert_eq!(rs2.video_status, ShotStageStatus::Pending);
    assert_eq!(rs2.video_attempts, 0);
    assert!(rs2.attempts.is_empty());
    let rs3 = reclaimed.shots.iter().find(|s| s.shot_id == "03").unwrap();
    assert_eq!(rs3.video_status, ShotStageStatus::Submitted);
    assert_eq!(rs3.video_attempts, 1);
    assert_eq!(rs3.attempts.len(), 1);

    orchestrator.detach_outbound_sender();
    asset_server.shutdown();
    ext_task.abort();
}
