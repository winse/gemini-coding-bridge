use gcb_host::flow::asset_server::FlowAssetServer;
use gcb_host::flow::drive_watcher::{DriveTransitionEvent, FlowDriveWatcher};
use gcb_host::flow::manifest::{
    init_flow_project_on_disk, load_manifest_from_dir, load_or_init_jobs_ledger,
    match_approved_frame_in_project_asset_id, reconcile_ledger_with_disk, FlowManifest,
    FlowQueueState, ShotStageStatus,
};
use gcb_host::flow::orchestrator::{FlowBatchRunRequest, FlowOrchestrator, FlowPacingConfig};
use gcb_host::flow::resolve_target_project_dir;
use gcb_host::mcp_server::exposed_mcp_tools;
use gcb_host::rpc::HostServer;
use gcb_host::setup::{inspect_flow_studio_link, run_authorize_dir, setup_flow_studio_link};
use gcb_host::transport::OutboundNativeFrame;
use serde_json::{json, Value};
use std::fs;
use std::path::Path;
use std::process::Command;
use std::time::Duration;
use tempfile::tempdir;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::sync::mpsc;

/// Canonical 5-shot《清平乐·村居》manifest (with polyphonic "翁媪 wēng ǎo", "亡赖 wú lài", "卧剥莲蓬 wò bāo lián péng").
fn sample_qingpingle_manifest_json() -> Value {
    json!({
        "schema_version": "1.0",
        "project_id": "01_qingpingle_cunju",
        "title": "清平乐·村居",
        "author": "辛弃疾",
        "defaults": {
            "aspect_ratio": "16:9",
            "image_model": "nano-banana-2",
            "video_model": "veo-3.1-fast",
            "candidates_per_shot": 2
        },
        "style_lock": "Warm Chinese watercolor and gouache children's picture book illustration, soft rice-paper texture, gentle pastel palette.",
        "negative_constraints": "no speech, no dialogue, no singing, One continuous smooth shot, slow gentle motion, no text, no subtitles, no Chinese characters, no watermark.",
        "characters": [
            {
                "id": "song_toddler",
                "ref_path": "../_assets/char_song_boy.png",
                "prompt_desc": "a chubby 4-year-old Song-dynasty toddler boy in a soft green linen tunic"
            }
        ],
        "shots": [
            {
                "shot_id": "01",
                "line_cn": "茅檐低小，溪上青青草。",
                "pinyin_tokens": [
                    { "char": "茅", "py": "máo" }, { "char": "檐", "py": "yán" },
                    { "char": "低", "py": "dī" },  { "char": "小", "py": "xiǎo" },
                    { "char": "，", "py": "" },
                    { "char": "溪", "py": "xī" },  { "char": "上", "py": "shàng" },
                    { "char": "青", "py": "qīng" },{ "char": "青", "py": "qīng" },
                    { "char": "草", "py": "cǎo" }, { "char": "。", "py": "" }
                ],
                "target_duration_sec": 3.0,
                "character_refs": [],
                "image_prompt": "A cozy low thatched-roof cottage beside a crystal-clear winding stream with lush green grass.",
                "video_prompt": "Wide establishing shot, slow gentle horizontal pan across the stream.",
                "audio_prompt": "Audio: gentle babbling brook, soft breeze through grass."
            },
            {
                "shot_id": "02",
                "line_cn": "醉里吴音相媚好，白发谁家翁媪？",
                "pinyin_tokens": [
                    { "char": "醉", "py": "zuì" }, { "char": "里", "py": "lǐ" },
                    { "char": "吴", "py": "wú" },  { "char": "音", "py": "yīn" },
                    { "char": "相", "py": "xiāng" },{ "char": "媚", "py": "mèi" },
                    { "char": "好", "py": "hǎo" }, { "char": "，", "py": "" },
                    { "char": "白", "py": "bái" }, { "char": "发", "py": "fà" },
                    { "char": "谁", "py": "shuí" },{ "char": "家", "py": "jiā" },
                    { "char": "翁", "py": "wēng" },{ "char": "媪", "py": "ǎo" },
                    { "char": "？", "py": "" }
                ],
                "target_duration_sec": 3.2,
                "character_refs": [],
                "image_prompt": "An elderly Song-dynasty couple with silver hair smiling warmly under the thatched eaves.",
                "video_prompt": "Warm medium shot, elderly couple chatting fondly in golden afternoon light.",
                "audio_prompt": "Audio: warm breeze, distant sparrows."
            },
            {
                "shot_id": "03",
                "line_cn": "大儿锄豆溪东，",
                "pinyin_tokens": [
                    { "char": "大", "py": "dà" }, { "char": "儿", "py": "ér" },
                    { "char": "锄", "py": "chú" },{ "char": "豆", "py": "dòu" },
                    { "char": "溪", "py": "xī" }, { "char": "东", "py": "dōng" },
                    { "char": "，", "py": "" }
                ],
                "target_duration_sec": 2.6,
                "character_refs": [],
                "image_prompt": "A diligent teenage boy hoeing green bean sprouts on the eastern bank of the stream.",
                "video_prompt": "Gentle tracking shot of the eldest son tending bean plants.",
                "audio_prompt": "Audio: soft soil rustle, flowing stream."
            },
            {
                "shot_id": "04",
                "line_cn": "中儿正织鸡笼。",
                "pinyin_tokens": [
                    { "char": "中", "py": "zhōng" },{ "char": "儿", "py": "ér" },
                    { "char": "正", "py": "zhèng" },{ "char": "织", "py": "zhī" },
                    { "char": "鸡", "py": "jī" },   { "char": "笼", "py": "lóng" },
                    { "char": "。", "py": "" }
                ],
                "target_duration_sec": 2.6,
                "character_refs": [],
                "image_prompt": "A 10-year-old boy sitting on a wooden stool weaving a bamboo chicken coop in the courtyard.",
                "video_prompt": "Close-up of nimble hands weaving bamboo strips in warm sunlight.",
                "audio_prompt": "Audio: light bamboo tap, clucking chicks in distance."
            },
            {
                "shot_id": "05",
                "line_cn": "最喜小儿亡赖，溪头卧剥莲蓬。",
                "pinyin_tokens": [
                    { "char": "最", "py": "zuì" }, { "char": "喜", "py": "xǐ" },
                    { "char": "小", "py": "xiǎo" },{ "char": "儿", "py": "ér" },
                    { "char": "亡", "py": "wú" },  { "char": "赖", "py": "lài" },
                    { "char": "，", "py": "" },
                    { "char": "溪", "py": "xī" },  { "char": "头", "py": "tóu" },
                    { "char": "卧", "py": "wò" },  { "char": "剥", "py": "bāo" },
                    { "char": "莲", "py": "lián" },{ "char": "蓬", "py": "péng" },
                    { "char": "。", "py": "" }
                ],
                "target_duration_sec": 3.2,
                "character_refs": ["song_toddler"],
                "image_prompt": "Lying on his stomach on green grass beside the stream holding a fresh green lotus pod.",
                "video_prompt": "Medium close-up, playfully kicking his tiny feet while peeling a green lotus pod.",
                "audio_prompt": "Audio: soft flowing water, faint cicadas, light cheerful guzheng pluck."
            }
        ]
    })
}

async fn raw_http_request(port: u16, req: &str) -> (u16, String, Vec<u8>) {
    let mut stream = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    stream.write_all(req.as_bytes()).await.unwrap();
    let mut buf = Vec::new();
    stream.read_to_end(&mut buf).await.unwrap();
    let split = buf
        .windows(4)
        .position(|w| w == b"\r\n\r\n")
        .expect("HTTP header separator");
    let head = String::from_utf8_lossy(&buf[..split]).into_owned();
    let body = buf[split + 4..].to_vec();
    let status: u16 = head
        .lines()
        .next()
        .unwrap()
        .split_whitespace()
        .nth(1)
        .unwrap()
        .parse()
        .unwrap();
    (status, head, body)
}

#[test]
fn phase1_and_4_manifest_validation_rejects_misaligned_pinyin_and_initializes_5_layer_dirs() {
    let tmp = tempdir().unwrap();
    let studio_root = tmp.path().join("FlowStudio");

    let valid_val = sample_qingpingle_manifest_json();
    let manifest: FlowManifest = serde_json::from_value(valid_val.clone()).unwrap();
    manifest.validate().unwrap();

    // Verify character prompt lock & negative constraints composition
    let shot5 = &manifest.shots[4];
    let img_prompt = manifest.compose_image_prompt(shot5);
    assert!(img_prompt.contains("Song-dynasty toddler boy"));
    assert!(img_prompt.contains("No text, no subtitles, no Chinese characters"));

    let vid_prompt = manifest.compose_video_prompt(shot5);
    assert!(vid_prompt.contains("no speech, no dialogue, no singing"));
    assert!(vid_prompt.contains("guzheng pluck"));

    // Misaligned pinyin_tokens MUST be rejected at validation time
    let mut bad_val = valid_val;
    bad_val["shots"][0]["pinyin_tokens"][0]["char"] = json!("错");
    let bad_manifest: FlowManifest = serde_json::from_value(bad_val).unwrap();
    assert!(bad_manifest.validate().is_err());

    // Initialize 5-layer directory structure + atomic manifest.json & jobs.json
    let (proj_dir, ledger) =
        init_flow_project_on_disk(&studio_root, Some("01_清平乐_村居"), &manifest, true).unwrap();
    assert!(studio_root.join("_assets").is_dir());
    for sub in [
        "01_candidates",
        "02_approved",
        "03_clips",
        "04_audio_sub",
        "05_final",
    ] {
        assert!(proj_dir.join(sub).is_dir(), "missing {sub}");
    }
    assert_eq!(ledger.shots.len(), 5);
    assert_eq!(ledger.queue_state, FlowQueueState::Idle);
    assert_eq!(load_manifest_from_dir(&proj_dir).unwrap().title, "清平乐·村居");
}

#[tokio::test]
async fn phase3_loopback_asset_server_enforces_cors_pna_single_use_burn_and_ttl_expiry() {
    let tmp = tempdir().unwrap();
    let png_path = tmp.path().join("01.png");
    let png_bytes = b"\x89PNG\r\n\x1a\nFAKE_APPROVED_START_FRAME_BYTES";
    fs::write(&png_path, png_bytes).unwrap();

    let server = FlowAssetServer::new(Duration::from_secs(60));
    let ticket = server
        .issue_ticket(&png_path, Some("01.png"), "start_frame")
        .await
        .unwrap();
    assert!(ticket.port >= 1024);
    assert!(ticket.path.starts_with("/flow-asset/"));
    assert_eq!(ticket.mime_type, "image/png");

    // 1. OPTIONS preflight returns 204 with Private Network Access header for BOTH flow.google.com and legacy labs.google
    for origin in ["https://flow.google.com", "https://labs.google"] {
        let (opt_status, opt_head, _) = raw_http_request(
            ticket.port,
            &format!(
                "OPTIONS {} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nOrigin: {}\r\n\r\n",
                ticket.path, ticket.port, origin
            ),
        )
        .await;
        assert_eq!(opt_status, 204);
        let lower_head = opt_head.to_ascii_lowercase();
        assert!(lower_head.contains("access-control-allow-private-network: true"));
        assert!(lower_head.contains(&format!("access-control-allow-origin: {origin}")));
    }

    // 2. Spoofed cross-site Origin is rejected with 403 WITHOUT burning the valid ticket
    let (forbid_status, _, _) = raw_http_request(
        ticket.port,
        &format!(
            "GET {} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nOrigin: https://evil.attacker.example\r\n\r\n",
            ticket.path, ticket.port
        ),
    )
    .await;
    assert_eq!(forbid_status, 403);

    // 3. First authorized GET from https://flow.google.com streams exact bytes and burns the token immediately
    let (ok_status, ok_head, ok_body) = raw_http_request(
        ticket.port,
        &format!(
            "GET {} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nOrigin: https://flow.google.com\r\n\r\n",
            ticket.path, ticket.port
        ),
    )
    .await;
    assert_eq!(ok_status, 200);
    assert!(ok_head.to_ascii_lowercase().contains("content-type: image/png"));
    assert!(ok_head
        .to_ascii_lowercase()
        .contains("access-control-allow-origin: https://flow.google.com"));
    assert_eq!(ok_body.as_slice(), png_bytes);

    // 4. Immediate replay of the same one-time token MUST return 404 Not Found
    let (replay_status, _, _) = raw_http_request(
        ticket.port,
        &format!(
            "GET {} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nOrigin: https://labs.google\r\n\r\n",
            ticket.path, ticket.port
        ),
    )
    .await;
    assert_eq!(replay_status, 404);

    // 5. Expired TTL returns 410 Gone
    let short_ttl_server = FlowAssetServer::new(Duration::from_millis(25));
    let exp_ticket = short_ttl_server
        .issue_ticket(&png_path, Some("01.png"), "start_frame")
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_millis(50)).await;
    let (exp_status, _, _) = raw_http_request(
        exp_ticket.port,
        &format!(
            "GET {} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\n\r\n",
            exp_ticket.path, exp_ticket.port
        ),
    )
    .await;
    assert_eq!(exp_status, 410);

    server.shutdown();
    short_ttl_server.shutdown();
}

#[tokio::test]
async fn phase4_orchestrator_splits_batches_over_4_shots_pauses_on_429_and_resumes_without_rebilling() {
    let pacing = FlowPacingConfig {
        max_concurrent_flow_tasks: 1,
        shot_jitter_min_ms: 5,
        shot_jitter_max_ms: 10,
        batch_size_before_cooldown: 4,
        batch_cooldown_min_ms: 15,
        batch_cooldown_max_ms: 25,
        inspect_timeout_ms: 2_000,
        image_render_timeout_ms: 2_000,
        video_render_timeout_ms: 2_000,
    };
    // Verify production default pacing bounds (6..=14s jitter, 4-shot batch split, 25..=40s cooldown)
    let prod_default = FlowPacingConfig::default();
    assert_eq!(prod_default.max_concurrent_flow_tasks, 1);
    assert_eq!(prod_default.batch_size_before_cooldown, 4);
    for _ in 0..16 {
        let j = prod_default.sample_shot_jitter_ms();
        assert!((6_000..=14_000).contains(&j));
        let c = prod_default.sample_batch_cooldown_ms();
        assert!((25_000..=40_000).contains(&c));
    }

    let tmp = tempdir().unwrap();
    let studio_root = tmp.path().join("FlowStudio");
    let manifest: FlowManifest = serde_json::from_value(sample_qingpingle_manifest_json()).unwrap();
    let (proj_dir, _) =
        init_flow_project_on_disk(&studio_root, Some("01_清平乐_村居"), &manifest, true).unwrap();
    // Seed shared character reference sheet
    fs::write(studio_root.join("_assets/char_song_boy.png"), b"PNG_CHAR").unwrap();

    let asset_server = FlowAssetServer::default();
    let orchestrator = FlowOrchestrator::with_pacing(asset_server.clone(), pacing);
    let (tx, mut rx) = mpsc::unbounded_channel::<OutboundNativeFrame>();
    orchestrator.attach_outbound_sender(tx);

    // Spawn mock Chrome extension responder:
    // Pass 1: Shots 01, 02, 03 succeed & write candidate files to disk; Shot 04 hits HTTP 429 (`RATE_LIMITED_429`)!
    let orch_for_ext = orchestrator.clone();
    let studio_for_ext = studio_root.clone();
    let fail_shot_04_once = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(true));
    let fail_flag = fail_shot_04_once.clone();
    let exec_calls_by_shot =
        std::sync::Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
    let exec_log = exec_calls_by_shot.clone();

    let ext_task = tokio::spawn(async move {
        while let Some(frame) = rx.recv().await {
            let OutboundNativeFrame::Command(cmd) = frame else {
                continue;
            };
            match cmd.method.as_str() {
                "flow.inspect" => {
                    let req_id = cmd.params["requestId"].as_str().unwrap();
                    let _ = orch_for_ext.handle_extension_event(&json!({
                        "type": "flow.inspect_result",
                        "requestId": req_id,
                        "authenticated": true,
                        "activeRoute": "/fx/tools/flow",
                        "agentModeDisabled": true,
                        "creditsRemaining": 980,
                        "availableModels": ["nano-banana-2", "veo-3.1-fast"],
                        "degradedAnchors": [],
                        "brokenAnchors": []
                    }));
                }
                "flow.exec_shot" => {
                    let req_id = cmd.params["requestId"].as_str().unwrap().to_string();
                    let shot_id = cmd.params["shotId"].as_str().unwrap().to_string();
                    exec_log.lock().unwrap().push(shot_id.clone());

                    if shot_id == "04"
                        && fail_flag.swap(false, std::sync::atomic::Ordering::SeqCst)
                    {
                        let _ = orch_for_ext.handle_extension_event(&json!({
                            "type": "flow.paused_needs_human",
                            "requestId": req_id,
                            "reason": "RATE_LIMITED_429",
                            "detail": "HTTP 429 Too Many Requests on batchexecute"
                        }));
                        continue;
                    }

                    let _ = orch_for_ext.handle_extension_event(&json!({
                        "type": "flow.shot_submitted",
                        "requestId": req_id,
                        "shotId": shot_id,
                        "rpcBatchId": format!("rpc_{shot_id}")
                    }));

                    let rels = cmd.params["targetRelPaths"].as_array().unwrap();
                    for (idx, rel_val) in rels.iter().enumerate() {
                        let rel = rel_val.as_str().unwrap();
                        let abs = studio_for_ext.join(rel);
                        fs::create_dir_all(abs.parent().unwrap()).unwrap();
                        fs::write(&abs, b"GENERATED_MEDIA_BYTES").unwrap();
                        let _ = orch_for_ext.handle_extension_event(&json!({
                            "type": "flow.asset_saved",
                            "requestId": req_id,
                            "shotId": shot_id,
                            "variantIndex": idx + 1,
                            "savedRelPath": rel,
                            "inProjectAssetId": format!("flow_asset_{shot_id}_{idx}")
                        }));
                    }
                }
                _ => {}
            }
        }
    });

    // Run 1: Hits 429 on shot 04 -> enters `paused_needs_human` with shots 01..03 safely committed
    let first_run = orchestrator
        .run_batch(FlowBatchRunRequest {
            project_dir: proj_dir.clone(),
            stage: "images".to_string(),
            shot_ids: None,
            dry_run: false,
            force: false,
            budget: Some(gcb_host::flow::revisions::FlowBudget {image_requests: 6, candidates_per_shot: 2, video_requests: 5}),
            auto_advance_videos: Some(true),
        })
        .await
        .unwrap();

    assert_eq!(first_run["ok"], false);
    assert_eq!(first_run["pausedNeedsHuman"], true);
    assert_eq!(first_run["reason"], "RATE_LIMITED_429");
    assert_eq!(first_run["submittedShots"], json!(["01", "02", "03"]));

    let paused_ledger = load_or_init_jobs_ledger(&proj_dir, &manifest).unwrap();
    assert_eq!(paused_ledger.queue_state, FlowQueueState::PausedNeedsHuman);
    assert_eq!(paused_ledger.pause_reason.as_deref(), Some("RATE_LIMITED_429"));

    // Run 2 (`resume_queue`): Skips already-completed shots 01..03 (ZERO double billing!) and finishes 04..05!
    let resumed_run = orchestrator
        .resume_queue(Some(&proj_dir))
        .await
        .unwrap();
    assert_eq!(resumed_run["ok"], true);
    assert_eq!(resumed_run["skippedCompletedShots"], json!(["01", "02", "03"]));
    assert_eq!(resumed_run["submittedShots"], json!(["04", "05"]));

    // Run 3: Full 5-shot forced Stage 2 video batch verifies >4 shots automatically inserts 1 batch cooldown!
    for sid in ["01", "02", "03", "04", "05"] {
        fs::write(
            proj_dir.join("02_approved").join(format!("{sid}.png")),
            b"APPROVED_FRAME",
        )
        .unwrap();
    }

    let watcher = FlowDriveWatcher::new();
    watcher.watch_project(proj_dir.clone(), false);
    let transitions = watcher.poll_transitions_once();
    assert!(transitions.iter().any(|ev| matches!(
        ev,
        DriveTransitionEvent::ApprovedFramesReady {
            all_shots_approved: true,
            ..
        }
    )));

    let video_run = orchestrator
        .run_batch(FlowBatchRunRequest {
            project_dir: proj_dir.clone(),
            stage: "videos".to_string(),
            shot_ids: None,
            dry_run: false,
            force: false,
            budget: Some(gcb_host::flow::revisions::FlowBudget {image_requests: 6, candidates_per_shot: 2, video_requests: 5}),
            auto_advance_videos: Some(false),
        })
        .await
        .unwrap();
    assert_eq!(video_run["ok"], true);
    assert_eq!(video_run["submittedShots"], json!(["01", "02", "03", "04", "05"]));
    assert_eq!(video_run["batchCooldownsInserted"], 1);

    // Watcher now detects all 5 clips ready for post-production
    let post_transitions = watcher.poll_transitions_once();
    assert!(post_transitions.iter().any(|ev| matches!(
        ev,
        DriveTransitionEvent::ClipsReadyForPostProd { clip_count: 5, .. }
    )));

    orchestrator.detach_outbound_sender();
    asset_server.shutdown();
    ext_task.abort();
}

#[test]
fn phase2_setup_flow_studio_link_creates_and_verifies_zero_copy_drive_link() {
    let tmp = tempdir().unwrap();
    let data_dir = tmp.path().join("data");
    let fake_home = tmp.path().join("My User Home");
    let drive_flow = tmp.path().join("My Google Drive").join("FlowStudio");

    let before = inspect_flow_studio_link(None, Some(&drive_flow), Some(&fake_home), Some(&data_dir));
    assert!(!before.ok);
    assert!(!before.exists);

    let linked =
        setup_flow_studio_link(None, &drive_flow, Some(&fake_home), Some(&data_dir), false).unwrap();
    assert!(linked.ok);
    assert!(linked.created);
    assert!(linked.is_link_or_junction);
    assert!(linked.points_to_drive_target);
    assert!(linked.authorized_in_gcb);
    assert!(drive_flow.join("_assets").is_dir());

    // Zero-copy verification: file written through `Downloads/FlowStudio/` appears directly inside `GoogleDrive/FlowStudio/`!
    let dl_flow = fake_home.join("Downloads").join("FlowStudio");
    fs::write(dl_flow.join("_assets/char_song_boy.png"), b"SYNCED").unwrap();
    assert_eq!(
        fs::read(drive_flow.join("_assets/char_song_boy.png")).unwrap(),
        b"SYNCED"
    );
}

fn generate_test_mp4_clip(path: &Path, duration_sec: f32, freq_hz: u32) -> bool {
    let status = Command::new("ffmpeg")
        .args([
            "-y",
            "-hide_banner",
            "-loglevel",
            "error",
            "-f",
            "lavfi",
            "-i",
            &format!("color=c=#E8DFD1:s=640x360:r=30:d={duration_sec}"),
            "-f",
            "lavfi",
            "-i",
            &format!("sine=frequency={freq_hz}:sample_rate=48000:duration={duration_sec}"),
            "-c:v",
            "libx264",
            "-preset",
            "ultrafast",
            "-pix_fmt",
            "yuv420p",
            "-c:a",
            "aac",
            &path.to_string_lossy(),
        ])
        .status();
    matches!(status, Ok(s) if s.success() && path.is_file())
}

fn generate_test_custom_wav(path: &Path, duration_sec: f32) -> bool {
    let status = Command::new("ffmpeg")
        .args([
            "-y",
            "-hide_banner",
            "-loglevel",
            "error",
            "-f",
            "lavfi",
            "-i",
            &format!("sine=frequency=440:sample_rate=48000:duration={duration_sec}"),
            &path.to_string_lossy(),
        ])
        .status();
    matches!(status, Ok(s) if s.success() && path.is_file())
}

#[tokio::test]
async fn phase5_mcp_tools_and_full_qingpingle_postprod_pipeline_produce_accurate_pinyin_mp4() {
    // 1. Verify all 5 atomic Flow tools are registered in Loopback MCP `exposed_mcp_tools()`
    let tools = exposed_mcp_tools();
    let names: Vec<&str> = tools
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|t| t["name"].as_str())
        .collect();
    for expected in [
        "flow_inspect",
        "flow_init_project",
        "flow_batch_run",
        "flow_get_status",
        "flow_assemble_video",
    ] {
        assert!(names.contains(&expected), "missing MCP tool {expected}");
    }

    // 2. Authorize FlowStudio workspace in HostServer and run `flow_init_project` + `flow_get_status` via MCP
    let tmp = tempdir().unwrap();
    let data_dir = tmp.path().join("gcb_data");
    let ws_root = tmp.path().join("FlowStudio");
    fs::create_dir_all(&ws_root).unwrap();
    let _ = run_authorize_dir(&data_dir, &ws_root, true).unwrap();

    let host = HostServer::new(data_dir).unwrap();
    let init_res = host
        .execute_loopback_mcp_tool(
            None,
            "flow_init_project",
            &json!({
                "project_dir_name": "01_清平乐_村居",
                "manifest": sample_qingpingle_manifest_json()
            }),
        )
        .await
        .unwrap();
    assert_eq!(init_res["ok"], true);
    let proj_dir = ws_root.join("01_清平乐_村居");

    // 3. Preview returns dual-layer ASS without changing the user's subtitles.
    let ass_path = proj_dir.join("04_audio_sub/subtitles.ass");
    fs::write(&ass_path, b"user edited").unwrap();
    let before = fs::read(proj_dir.join("jobs.json")).unwrap();
    let dry_res = host
        .execute_loopback_mcp_tool(
            None,
            "flow_assemble_video",
            &json!({
                "project_id": "01_qingpingle_cunju",
                "dry_run": true
            }),
        )
        .await
        .unwrap();
    assert_eq!(dry_res["ok"], true);

    assert_eq!(fs::read(&ass_path).unwrap(), b"user edited");
    assert_eq!(fs::read(proj_dir.join("jobs.json")).unwrap(), before);
    let ass_text = dry_res["report"]["assSubtitleContent"].as_str().unwrap();
    assert!(ass_text.contains("Style: Pinyin,"));
    assert!(ass_text.contains("Style: Hanzi,"));
    assert!(ass_text.contains("《清平乐·村居》 · 辛弃疾"));
    // Polyphonic accuracy check: "亡" MUST carry `wú` (never `wáng`), "剥" MUST carry `bāo` (never `bō`), "媪" `ǎo`
    assert!(ass_text.contains("}亡"));
    assert!(ass_text.contains("}wú"));
    assert!(!ass_text.contains("}wáng"));
    assert!(ass_text.contains("}剥"));
    assert!(ass_text.contains("}bāo"));
    assert!(ass_text.contains("}ǎo"));

    // 4. Full real FFmpeg assembly when `ffmpeg` is available on the test machine!
    let ffmpeg_available = Command::new("ffmpeg").arg("-version").output().is_ok();
    if ffmpeg_available {
        // Make shot 01 clip slightly shorter (`2.4s`) than its custom parent-child recording (`3.0s`)
        // to exercise smooth `0.90x` slowdown + `tpad=stop_mode=clone` alignment!
        assert!(generate_test_mp4_clip(
            &proj_dir.join("03_clips/01.mp4"),
            2.4,
            220
        ));
        assert!(generate_test_custom_wav(
            &proj_dir.join("04_audio_sub/01_custom.wav"),
            3.0
        ));
        for (idx, sid) in ["02", "03", "04", "05"].iter().enumerate() {
            // Every shot has a local recording. Never enter the online TTS path in CI.
            assert!(generate_test_custom_wav(
                &proj_dir.join("04_audio_sub").join(format!("{sid}_custom.wav")),
                1.0,
            ));
            assert!(generate_test_mp4_clip(
                &proj_dir.join("03_clips").join(format!("{sid}.mp4")),
                4.2,
                260 + (idx as u32) * 30,
            ));
        }

        let status_before = host
            .execute_loopback_mcp_tool(
                None,
                "flow_get_status",
                &json!({ "project_id": "01_qingpingle_cunju" }),
            )
            .await
            .unwrap();
        assert_eq!(status_before["summary"]["videosSucceeded"], 5);
        assert_eq!(status_before["summary"]["readyForAssemble"], true);

        let full_res = host
            .execute_loopback_mcp_tool(
                None,
                "flow_assemble_video",
                &json!({
                    "project_id": "01_qingpingle_cunju",
                    "allow_silent_tts_fallback": true
                }),
            )
            .await
            .unwrap();
        assert_eq!(full_res["ok"], true);
        assert_eq!(
            full_res["finalVideoRelPath"],
            "05_final/清平乐·村居_启蒙版.mp4"
        );
        assert_eq!(full_res["report"]["shots"][0]["narrationSource"], "custom");
        assert!(
            full_res["report"]["shots"][0]["speedFactor"]
                .as_f64()
                .unwrap()
                <= 0.9001
        );
        assert!(
            full_res["report"]["shots"][0]["clonePadSec"]
                .as_f64()
                .unwrap()
                > 0.0
        );

        let final_mp4 = proj_dir.join("05_final/清平乐·村居_启蒙版.mp4");
        let meta = fs::metadata(&final_mp4).expect("final rendered MP4 exists");
        assert!(
            meta.len() > 10_000,
            "expected valid non-empty H.264+AAC MP4, got {} bytes",
            meta.len()
        );

        // Also verify `crossfade_sec: 0.0` (direct concat path without xfade=0 error)
        let zero_xfade_res = host
            .execute_loopback_mcp_tool(
                None,
                "flow_assemble_video",
                &json!({
                    "project_id": "01_qingpingle_cunju",
                    "output_filename": "qingpingle_no_xfade.mp4",
                    "crossfade_sec": 0.0,
                    "allow_silent_tts_fallback": true
                }),
            )
            .await
            .unwrap();
        assert_eq!(zero_xfade_res["ok"], true);
        assert!(proj_dir.join("05_final/qingpingle_no_xfade.mp4").is_file());
    }

    host.shutdown().await;
}

#[tokio::test]
async fn security_and_state_machine_hardening_boundaries() {
    let tmp = tempdir().unwrap();
    let data_dir = tmp.path().join("gcb_data");
    let ws_root = tmp.path().join("Workspace");
    let studio_root = ws_root.join("FlowStudio");
    fs::create_dir_all(&studio_root).unwrap();
    // Seed an unrelated manifest.json at workspace root (e.g. browser extension repo) to ensure
    // `resolve_target_project_dir` does NOT hijack explicit `projectId` lookup!
    fs::write(ws_root.join("manifest.json"), r#"{"manifest_version": 3}"#).unwrap();

    // 1. Reject absolute / traversal / sensitive / non-image `characters[].ref_path`
    for bad_ref in [
        "/etc/passwd",
        r"C:\Windows\win.ini",
        "../../outside_secret.png",
        "../.env",
        "../_assets/notes.txt",
    ] {
        let mut bad_val = sample_qingpingle_manifest_json();
        bad_val["characters"][0]["ref_path"] = json!(bad_ref);
        let bad_manifest: FlowManifest = serde_json::from_value(bad_val).unwrap();
        assert!(
            bad_manifest.validate().is_err(),
            "expected manifest.validate() to reject ref_path '{bad_ref}'"
        );
    }

    // 2. Reject spoofed localhost origins (`http://localhost.evil.com`, `http://127.0.0.1.evil.com`)
    let png_path = tmp.path().join("safe.png");
    fs::write(&png_path, b"\x89PNG\r\n\x1a\nOK").unwrap();
    let server = FlowAssetServer::new(Duration::from_secs(60));
    let ticket = server
        .issue_ticket(&png_path, Some("safe.png"), "start_frame")
        .await
        .unwrap();
    for bad_origin in [
        "http://localhost.evil.com",
        "http://127.0.0.1.evil.com",
        "chrome-extension://not-a-valid-id/evil",
    ] {
        let (st, _, _) = raw_http_request(
            ticket.port,
            &format!(
                "GET {} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nOrigin: {}\r\n\r\n",
                ticket.path, ticket.port, bad_origin
            ),
        )
        .await;
        assert_eq!(st, 403, "origin '{bad_origin}' must be forbidden");
    }
    let (ok_st, _, _) = raw_http_request(
        ticket.port,
        &format!(
            "GET {} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nOrigin: http://localhost:5173\r\n\r\n",
            ticket.path, ticket.port
        ),
    )
    .await;
    assert_eq!(ok_st, 200);
    server.shutdown();

    // 3. Reject `outputFilename` path traversal & absolute paths in `flow_assemble_video`
    let _ = run_authorize_dir(&data_dir, &ws_root, true).unwrap();
    let host = HostServer::new(data_dir).unwrap();
    let init_res = host
        .execute_loopback_mcp_tool(
            None,
            "flow_init_project",
            &json!({
                "project_dir_name": "01_清平乐_村居",
                "manifest": sample_qingpingle_manifest_json()
            }),
        )
        .await
        .unwrap();
    assert_eq!(init_res["ok"], true);
    let proj_dir = studio_root.join("01_清平乐_村居");
    assert_eq!(
        resolve_target_project_dir(&ws_root, &json!({ "projectId": "01_qingpingle_cunju" }))
            .unwrap()
            .file_name(),
        proj_dir.file_name()
    );

    for bad_out in ["../../escape.mp4", "/tmp/evil.mp4", r"C:\Temp\evil.mp4", "script.bat"] {
        let err = host
            .execute_loopback_mcp_tool(
                None,
                "flow_assemble_video",
                &json!({
                    "project_id": "01_qingpingle_cunju",
                    "output_filename": bad_out,
                    "dry_run": true
                }),
            )
            .await
            .unwrap_err();
        assert_eq!(
            err.code.as_str(),
            "INVALID_PATH",
            "expected INVALID_PATH for output_filename '{bad_out}', got {err}"
        );
    }

    // 4. Stage 2 approved-frame SHA-256 matching & candidate deletion reset
    let manifest = load_manifest_from_dir(&proj_dir).unwrap();
    fs::write(proj_dir.join("01_candidates/01_v1.png"), b"CANDIDATE_ONE_REJECTED").unwrap();
    fs::write(proj_dir.join("01_candidates/01_v2.png"), b"CANDIDATE_TWO_APPROVED").unwrap();
    fs::write(proj_dir.join("02_approved/01.png"), b"CANDIDATE_TWO_APPROVED").unwrap();

    let mut ledger = load_or_init_jobs_ledger(&proj_dir, &manifest).unwrap();
    {
        let rec = ledger.shot_mut("01").unwrap();
        rec.in_project_asset_ids = vec!["card_v1".to_string(), "card_v2".to_string()];
        rec.candidate_asset_ids
            .insert("01_candidates/01_v1.png".to_string(), "card_v1".to_string());
        rec.candidate_asset_ids
            .insert("01_candidates/01_v2.png".to_string(), "card_v2".to_string());
    }
    assert_eq!(
        match_approved_frame_in_project_asset_id(&proj_dir, &ledger.shots[0]).as_deref(),
        Some("card_v2")
    );
    // Human edits `02_approved/01.png` externally -> MUST NOT reuse either old card
    fs::write(proj_dir.join("02_approved/01.png"), b"HUMAN_EDITED_FRAME").unwrap();
    assert_eq!(
        match_approved_frame_in_project_asset_id(&proj_dir, &ledger.shots[0]),
        None
    );

    // Deleting a candidate resets `image_status` from `Succeeded` back to `Pending`
    assert_eq!(ledger.shots[0].image_status, ShotStageStatus::Succeeded);
    fs::remove_file(proj_dir.join("01_candidates/01_v2.png")).unwrap();
    assert!(reconcile_ledger_with_disk(&proj_dir, &manifest, &mut ledger));
    assert_eq!(ledger.shots[0].image_status, ShotStageStatus::Pending);

    // 5. Pausing during cooldown interrupts immediately and preserves `PausedNeedsHuman`
    let asset_server = FlowAssetServer::default();
    let pacing = FlowPacingConfig {
        max_concurrent_flow_tasks: 1,
        shot_jitter_min_ms: 5,
        shot_jitter_max_ms: 5,
        batch_size_before_cooldown: 1,
        batch_cooldown_min_ms: 10_000,
        batch_cooldown_max_ms: 10_000,
        inspect_timeout_ms: 2_000,
        image_render_timeout_ms: 2_000,
        video_render_timeout_ms: 2_000,
    };
    let orch = FlowOrchestrator::with_pacing(asset_server.clone(), pacing);
    let (tx, mut rx) = mpsc::unbounded_channel::<OutboundNativeFrame>();
    orch.attach_outbound_sender(tx);

    let orch_bg = orch.clone();
    let studio_bg = studio_root.clone();
    let submitted_count = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let sub_counter = submitted_count.clone();
    let ext_mock = tokio::spawn(async move {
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
                        "activeRoute": "/fx/tools/flow",
                        "agentModeDisabled": true,
                        "creditsRemaining": 500,
                        "availableModels": ["nano-banana-2"],
                        "degradedAnchors": [],
                        "brokenAnchors": []
                    }));
                }
                "flow.exec_shot" => {
                    sub_counter.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                    let req_id = cmd.params["requestId"].as_str().unwrap().to_string();
                    let shot_id = cmd.params["shotId"].as_str().unwrap().to_string();
                    let rels = cmd.params["targetRelPaths"].as_array().unwrap();
                    for (idx, rel_val) in rels.iter().enumerate() {
                        let rel = rel_val.as_str().unwrap();
                        let abs = studio_bg.join(rel);
                        fs::create_dir_all(abs.parent().unwrap()).unwrap();
                        fs::write(&abs, b"IMG").unwrap();
                        let _ = orch_bg.handle_extension_event(&json!({
                            "type": "flow.asset_saved",
                            "requestId": req_id,
                            "shotId": shot_id,
                            "variantIndex": idx + 1,
                            "savedRelPath": rel
                        }));
                    }
                }
                "flow.batch_status" => {
                    if cmd.params["state"] == "cooling_down" {
                        let _ = orch_bg.pause_queue(None, Some("USER_PAUSED"));
                    }
                }
                _ => {}
            }
        }
    });

    let start = std::time::Instant::now();
    let paused_res = orch
        .run_batch(FlowBatchRunRequest {
            project_dir: proj_dir.clone(),
            stage: "images".to_string(),
            shot_ids: Some(vec!["01".to_string(), "02".to_string()]),
            dry_run: false,
            force: true,
            budget: Some(gcb_host::flow::revisions::FlowBudget {image_requests: 6, candidates_per_shot: 2, video_requests: 5}),
            auto_advance_videos: None,
        })
        .await
        .unwrap();
    assert!(
        start.elapsed() < Duration::from_secs(3),
        "pause during 10s cooldown must interrupt immediately, took {:?}",
        start.elapsed()
    );
    assert_eq!(paused_res["pausedNeedsHuman"], true);
    assert_eq!(paused_res["reason"], "USER_PAUSED");
    assert_eq!(submitted_count.load(std::sync::atomic::Ordering::SeqCst), 1);
    let after_pause = load_or_init_jobs_ledger(&proj_dir, &manifest).unwrap();
    assert_eq!(after_pause.queue_state, FlowQueueState::PausedNeedsHuman);

    orch.detach_outbound_sender();
    asset_server.shutdown();
    ext_mock.abort();
    host.shutdown().await;
}

#[tokio::test]
async fn dedicated_flow_studio_auto_routing_and_link_diagnostics() {
    let tmp = tempdir().unwrap();
    let data_dir = tmp.path().join("gcb_data");
    let fake_home = tmp.path().join("home");
    let code_repo = tmp.path().join("CodeRepo");
    let dedicated_flow = tmp.path().join("DedicatedFlowStudio");
    fs::create_dir_all(&code_repo).unwrap();

    // 1. Authorize an unrelated code repo first, and link + authorize a dedicated FlowStudio directory.
    let _ = run_authorize_dir(&data_dir, &code_repo, true).unwrap();
    let link_report = setup_flow_studio_link(
        None,
        &dedicated_flow,
        Some(&fake_home),
        Some(&data_dir),
        false,
    )
    .unwrap();
    assert!(link_report.ok);
    let dl_flow = fake_home.join("Downloads").join("FlowStudio");

    let host = HostServer::new(data_dir.clone()).unwrap();
    host.set_flow_downloads_dir_override(Some(dl_flow.clone()));

    // 2. Calling `flow_init_project` with NO `folder` (even with 2 authorized workspaces and `CodeRepo` as CWD)
    //    MUST auto-route into the authorized `Downloads/FlowStudio` target (`dedicated_flow`) and keep `code_repo` clean!
    let init_res = host
        .execute_loopback_mcp_tool(
            None,
            "flow_init_project",
            &json!({
                "project_dir_name": "02_yong_e",
                "manifest": sample_qingpingle_manifest_json()
            }),
        )
        .await
        .unwrap();
    assert_eq!(init_res["ok"], true);
    assert_eq!(init_res["flowStudioLink"]["ok"], true);
    assert_eq!(init_res["flowStudioLink"]["aligned"], true);
    assert!(dedicated_flow.join("02_yong_e/manifest.json").is_file());
    assert!(
        !code_repo.join("FlowStudio").exists(),
        "CodeRepo must NOT be polluted when a dedicated FlowStudio workspace is linked & authorized"
    );

    // 3. Explicit `folder` selector overrides auto-routing and reports `flowStudioLink.aligned = false`
    let explicit_res = host
        .execute_loopback_mcp_tool(
            None,
            "flow_init_project",
            &json!({
                "folder": "CodeRepo",
                "project_dir_name": "03_explicit_local",
                "manifest": sample_qingpingle_manifest_json()
            }),
        )
        .await
        .unwrap();
    assert_eq!(explicit_res["ok"], true);
    assert_eq!(explicit_res["flowStudioLink"]["aligned"], false);
    assert!(code_repo
        .join("FlowStudio/03_explicit_local/manifest.json")
        .is_file());

    // 4. Unauthorized Downloads/FlowStudio target MUST NEVER be routed to (strict authorization boundary)
    let tmp2 = tempdir().unwrap();
    let data_dir2 = tmp2.path().join("gcb_data");
    let fake_home2 = tmp2.path().join("home");
    let only_ws = tmp2.path().join("OnlyRepo");
    let unauth_flow = tmp2.path().join("UnauthorizedFlow");
    fs::create_dir_all(&only_ws).unwrap();
    let _ = run_authorize_dir(&data_dir2, &only_ws, true).unwrap();
    let _ = setup_flow_studio_link(None, &unauth_flow, Some(&fake_home2), None, false).unwrap();

    let host2 = HostServer::new(data_dir2).unwrap();
    host2.set_flow_downloads_dir_override(Some(fake_home2.join("Downloads").join("FlowStudio")));
    let fallback_res = host2
        .execute_loopback_mcp_tool(
            None,
            "flow_init_project",
            &json!({
                "project_dir_name": "04_stay_in_authorized",
                "manifest": sample_qingpingle_manifest_json()
            }),
        )
        .await
        .unwrap();
    assert_eq!(fallback_res["ok"], true);
    assert_eq!(fallback_res["flowStudioLink"]["aligned"], false);
    assert!(only_ws
        .join("FlowStudio/04_stay_in_authorized/manifest.json")
        .is_file());
    assert!(!unauth_flow.join("04_stay_in_authorized").exists());

    host.shutdown().await;
    host2.shutdown().await;
}

#[tokio::test]
async fn phase_2_loopback_output_upload_saves_silently_burns_token_and_enforces_origin() {
    let tmp = tempdir().unwrap();
    let project_dir = tmp.path().join("yong-e-upload");
    fs::create_dir_all(project_dir.join("01_candidates")).unwrap();

    let server = FlowAssetServer::new(Duration::from_secs(60));

    // Path traversal rejected immediately
    assert!(server
        .issue_upload_ticket(
            &project_dir,
            "../escape.png",
            "yong-e-upload/01_candidates/01_v1.png",
            1,
            "image",
            None,
        )
        .await
        .is_err());

    let ticket = server
        .issue_upload_ticket(
            &project_dir,
            "01_candidates/01_v1.png",
            "yong-e-upload/01_candidates/01_v1.png",
            1,
            "image",
            None,
        )
        .await
        .unwrap();
    assert!(ticket.path.starts_with("/flow-upload/"));

    // Cross-site Origin is rejected with 403 Forbidden (without burning the ticket)
    let forbidden_req = format!(
        "PUT {} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nOrigin: https://evil.example\r\nContent-Length: 4\r\n\r\nTEST",
        ticket.path, ticket.port
    );
    let (status_403, _, _) = raw_http_request(ticket.port, &forbidden_req).await;
    assert_eq!(status_403, 403);

    // Valid JPEG payload uploaded via PUT -> magic bytes align extension to `.jpg` and write atomically
    let jpeg_payload = b"\xFF\xD8\xFF\xE0FAKE_JPEG_DATA_FOR_TEST";
    let mut put_bytes = format!(
        "PUT {} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nContent-Type: image/jpeg\r\nContent-Length: {}\r\n\r\n",
        ticket.path,
        ticket.port,
        jpeg_payload.len()
    )
    .into_bytes();
    put_bytes.extend_from_slice(jpeg_payload);

    let mut stream = TcpStream::connect(("127.0.0.1", ticket.port)).await.unwrap();
    stream.write_all(&put_bytes).await.unwrap();
    stream.flush().await.unwrap();
    let mut resp_buf = Vec::new();
    stream.read_to_end(&mut resp_buf).await.unwrap();
    let resp_str = String::from_utf8_lossy(&resp_buf);
    assert!(resp_str.starts_with("HTTP/1.1 200 OK"), "got: {resp_str}");
    assert!(resp_str.contains("yong-e-upload/01_candidates/01_v1.jpg"));

    let saved_file = project_dir.join("01_candidates/01_v1.jpg");
    assert!(saved_file.is_file());
    assert_eq!(fs::read(&saved_file).unwrap(), jpeg_payload);

    // Second PUT with the same token MUST fail with 404 (burn-on-write!)
    let replay_req = format!(
        "PUT {} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nContent-Length: 4\r\n\r\nTEST",
        ticket.path, ticket.port
    );
    let (status_404, _, _) = raw_http_request(ticket.port, &replay_req).await;
    assert_eq!(status_404, 404);

    server.shutdown();
}
