use gcb_host::mcp_server::LoopbackClientContext;
use gcb_host::policy::DockRateLimitPolicy;
use gcb_host::rpc::HostServer;
use gcb_host::setup::{
    detect_installed_agents, run_init_chrome_profile, run_setup_doctor_with_options,
    run_setup_register, DoctorOptions, InitProfileOptions, RegisterOptions,
    BUILTIN_ALL_EXTENSION_ID, BUILTIN_CHATGPT_EXTENSION_ID, BUILTIN_FIXED_EXTENSION_IDS,
    BUILTIN_GOOGLE_EXTENSION_ID, HOST_MANIFEST_FILENAME,
};
use gcb_host::transport::{OutboundNativeFrame, RpcRequest};
use serde_json::{json, Value};
use std::fs;
use std::process::Command;
use std::sync::{
    atomic::{AtomicUsize, Ordering},
    Arc,
};
use tempfile::tempdir;
use tokio::sync::mpsc;

async fn rpc_ok(server: &HostServer, id: &str, method: &str, params: Value) -> Value {
    let resp = server
        .handle_request(RpcRequest {
            v: 1,
            id: id.to_string(),
            method: method.to_string(),
            params,
        })
        .await;
    assert!(resp.ok, "RPC '{method}' failed: {:?}", resp.error);
    resp.result.expect("missing result")
}

#[test]
fn p02_zero_input_register_binds_all_three_fixed_flavor_ids_and_preserves_custom_id() {
    std::env::set_var("GCB_SKIP_WIN_REG_CHECK", "1");
    let install_dir = tempdir().unwrap();
    let data_dir = tempdir().unwrap();
    let exe_path = env!("CARGO_BIN_EXE_gcb-host");

    // 1. Zero-input `gcb-host register` (no `--extension-id`) auto-binds all 3 built-in flavor IDs
    let out = Command::new(exe_path)
        .env("GCB_SKIP_WIN_REG_CHECK", "1")
        .args([
            "register",
            "--install-dir",
            &install_dir.path().to_string_lossy(),
            "--data-dir",
            &data_dir.path().to_string_lossy(),
        ])
        .output()
        .expect("run zero-input gcb-host register");
    assert!(
        out.status.success(),
        "stderr: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    let report: Value = serde_json::from_slice(&out.stdout).expect("json report");
    assert_eq!(report["ok"], true);
    assert_eq!(report["extensionId"], BUILTIN_GOOGLE_EXTENSION_ID);

    let manifest: Value = serde_json::from_str(
        &fs::read_to_string(install_dir.path().join(HOST_MANIFEST_FILENAME)).unwrap(),
    )
    .unwrap();
    let origins = manifest["allowed_origins"].as_array().unwrap();
    assert_eq!(origins.len(), 3);
    assert_eq!(
        origins[0],
        format!("chrome-extension://{BUILTIN_GOOGLE_EXTENSION_ID}/")
    );
    assert_eq!(
        origins[1],
        format!("chrome-extension://{BUILTIN_CHATGPT_EXTENSION_ID}/")
    );
    assert_eq!(
        origins[2],
        format!("chrome-extension://{BUILTIN_ALL_EXTENSION_ID}/")
    );

    // 2. Explicit custom ID is placed first while keeping all 3 built-in IDs
    let custom_id = "ponmlkjihgfedcbaponmlkjihgfedcba";
    let custom_report = run_setup_register(RegisterOptions {
        extension_id: custom_id.to_string(),
        install_dir: install_dir.path().to_path_buf(),
        data_dir: data_dir.path().to_path_buf(),
        host_exe_path: Some(exe_path.into()),
        initial_workspace: None,
        allow_send_to_gemini: true,
    })
    .unwrap();
    assert_eq!(custom_report.extension_id, custom_id);
    assert_eq!(custom_report.allowed_extension_ids.len(), 4);
    assert_eq!(custom_report.allowed_extension_ids[0], custom_id);
    for builtin in BUILTIN_FIXED_EXTENSION_IDS {
        assert!(custom_report
            .allowed_extension_ids
            .iter()
            .any(|id| id == builtin));
    }

    // 3. Invalid non-empty extension ID (e.g. wildcard) is still strictly rejected
    let bad = run_setup_register(RegisterOptions {
        extension_id: "*".to_string(),
        install_dir: install_dir.path().to_path_buf(),
        data_dir: data_dir.path().to_path_buf(),
        host_exe_path: Some(exe_path.into()),
        initial_workspace: None,
        allow_send_to_gemini: true,
    });
    assert!(bad.is_err());
}

#[test]
fn p03_doctor_fix_repairs_broken_manifest_cleans_anti_recursion_and_auto_connects_detected_ides() {
    std::env::set_var("GCB_SKIP_WIN_REG_CHECK", "1");
    let install_dir = tempdir().unwrap();
    let data_dir = tempdir().unwrap();
    let fake_home = tempdir().unwrap();
    let fake_host_exe = install_dir
        .path()
        .join(if cfg!(windows) { "gcb-host.exe" } else { "gcb-host" });
    fs::write(&fake_host_exe, b"fake-host-binary").unwrap();

    // Seed a broken manifest with a stale missing exe path AND a single custom legacy extension ID
    let custom_legacy_id = "abcdefghijklmnopabcdefghijklmnop";
    fs::write(
        install_dir.path().join(HOST_MANIFEST_FILENAME),
        serde_json::to_string_pretty(&json!({
            "name": "com.geminicoding.bridge",
            "description": "stale",
            "path": "/nonexistent/stale/gcb-host",
            "type": "stdio",
            "allowed_origins": [format!("chrome-extension://{custom_legacy_id}/")]
        }))
        .unwrap(),
    )
    .unwrap();

    // Seed forbidden anti-recursion directory + Cursor and Codex local IDE markers ONLY
    let forbidden_dir = fake_home
        .path()
        .join(".gemini")
        .join("config")
        .join("skills")
        .join("gcb-dock");
    fs::create_dir_all(&forbidden_dir).unwrap();
    fs::write(forbidden_dir.join("SKILL.md"), "forbidden").unwrap();
    fs::create_dir_all(fake_home.path().join(".cursor")).unwrap();
    fs::create_dir_all(fake_home.path().join(".codex")).unwrap();

    // Detection should find Cursor + Codex (and Antigravity because ~/.gemini/config exists), NOT Claude
    let detected = detect_installed_agents(Some(fake_home.path()));
    let cursor = detected.iter().find(|a| a.agent == "cursor").unwrap();
    let codex = detected.iter().find(|a| a.agent == "codex").unwrap();
    let claude = detected.iter().find(|a| a.agent == "claude").unwrap();
    assert!(cursor.detected && !cursor.configured);
    assert!(codex.detected && !codex.configured);
    assert!(!claude.detected && !claude.configured);

    // Run unified doctor --fix --connect-agents (auto)
    let report = run_setup_doctor_with_options(DoctorOptions {
        install_dir: install_dir.path().to_path_buf(),
        data_dir: data_dir.path().to_path_buf(),
        home_override: Some(fake_home.path().to_path_buf()),
        host_exe_path: Some(fake_host_exe.clone()),
        extension_id: String::new(),
        fix: true,
        connect_agents: Some("auto".to_string()),
    });

    assert!(report.doctor.healthy, "issues: {:?}", report.doctor.issues);
    assert!(report.fixed);
    assert!(!report.repaired_actions.is_empty());
    assert!(!forbidden_dir.exists(), "anti-recursion path should be cleaned");
    assert_eq!(report.skill["antiRecursionClean"], true);
    assert_eq!(report.skill["installed"], true);

    // Repaired manifest preserved custom legacy ID AND added all 3 built-in flavor IDs
    let fixed_manifest: Value = serde_json::from_str(
        &fs::read_to_string(install_dir.path().join(HOST_MANIFEST_FILENAME)).unwrap(),
    )
    .unwrap();
    let origins = fixed_manifest["allowed_origins"].as_array().unwrap();
    assert_eq!(origins[0], format!("chrome-extension://{custom_legacy_id}/"));
    for builtin in BUILTIN_FIXED_EXTENSION_IDS {
        assert!(origins
            .iter()
            .any(|v| v.as_str() == Some(&format!("chrome-extension://{builtin}/"))));
    }

    // Connected agents should include cursor & codex, and skip undetected claude
    let connected = report.connected_agents.expect("connected agents report");
    assert!(connected.agents.iter().any(|a| a.agent == "cursor"));
    assert!(connected.agents.iter().any(|a| a.agent == "codex"));
    assert!(!connected.agents.iter().any(|a| a.agent == "claude"));
    assert!(fake_home.path().join(".cursor").join("mcp.json").is_file());
    assert!(fake_home.path().join(".codex").join("config.toml").is_file());
    assert!(!fake_home.path().join(".claude.json").exists());
}

#[test]
fn p22_init_profile_creates_isolated_chrome_dir_launcher_and_binds_agent_env() {
    let fake_home = tempdir().unwrap();
    let install_dir = tempdir().unwrap();
    let fake_host_exe = install_dir
        .path()
        .join(if cfg!(windows) { "gcb-host.exe" } else { "gcb-host" });
    fs::write(&fake_host_exe, b"fake-host").unwrap();

    let report = run_init_chrome_profile(InitProfileOptions {
        profile_dir: None,
        home_override: Some(fake_home.path().to_path_buf()),
        install_dir: install_dir.path().to_path_buf(),
        host_exe_path: Some(fake_host_exe),
        chrome_bin: None,
        start_url: None,
        bind_agent_target: Some("cursor".to_string()),
        create_desktop_shortcut: false,
        dry_run: false,
    })
    .expect("init-profile succeeds");

    assert!(report.ok);
    assert!(report.created);
    let expected_profile = fake_home.path().join(".gcb").join("chrome-profile");
    assert_eq!(report.profile_dir, expected_profile.to_string_lossy());
    assert!(expected_profile.is_dir());
    assert!(expected_profile.join("First Run").is_file());

    let launcher = std::path::Path::new(&report.launcher_script_path);
    assert!(launcher.is_file());
    let launcher_content = fs::read_to_string(launcher).unwrap();
    assert!(launcher_content.contains("--user-data-dir="));
    assert!(launcher_content.contains("chrome-profile"));
    assert!(report.install_agent_command.contains("--chrome-user-data-dir"));

    let cursor_cfg: Value = serde_json::from_str(
        &fs::read_to_string(fake_home.path().join(".cursor").join("mcp.json")).unwrap(),
    )
    .unwrap();
    assert_eq!(
        cursor_cfg["mcpServers"]["gcb-dock"]["env"]["GCB_CHROME_USER_DATA_DIR"],
        report.profile_dir
    );
}

#[tokio::test]
async fn p21_dock_rate_limit_guardrails_serialize_per_platform_and_emit_hourly_soft_warning() {
    let data_dir = tempdir().unwrap();
    let repo_dir = tempdir().unwrap();
    fs::write(repo_dir.path().join("main.rs"), "fn main() {}\n").unwrap();

    std::env::set_var("GCB_ALLOW_EXPLICIT_WORKSPACE_PATH", "1");
    let server = HostServer::new(data_dir.path().to_path_buf()).unwrap();
    // Configure tight test policy: max_concurrent_per_platform=1, 60ms cooldown, soft warning at 2 dispatches/hour
    server.set_dock_rate_limit_policy(DockRateLimitPolicy {
        max_concurrent_per_platform: 1,
        dispatch_cooldown_ms: 60,
        dispatch_jitter_ms: 10,
        hourly_dispatch_soft_limit: 2,
    });

    let _ = rpc_ok(
        &server,
        "pick",
        "workspace.pick",
        json!({
            "allowSendToGemini": true,
            "testDirectoryPath": repo_dir.path().to_string_lossy()
        }),
    )
    .await;

    let (out_tx, mut out_rx) = mpsc::unbounded_channel::<OutboundNativeFrame>();
    server.attach_outbound_sender(out_tx);

    let inflight = Arc::new(AtomicUsize::new(0));
    let max_observed_inflight = Arc::new(AtomicUsize::new(0));
    let inflight_worker = Arc::clone(&inflight);
    let max_worker = Arc::clone(&max_observed_inflight);
    let srv_worker = server.clone();

    let worker = tokio::spawn(async move {
        while let Some(OutboundNativeFrame::Command(cmd)) = out_rx.recv().await {
            if cmd.method == "dock.dispatch" {
                let task_id = cmd.params["taskId"].as_str().unwrap().to_string();
                let cur = inflight_worker.fetch_add(1, Ordering::SeqCst) + 1;
                max_worker.fetch_max(cur, Ordering::SeqCst);
                let srv = srv_worker.clone();
                let inflight_done = Arc::clone(&inflight_worker);
                tokio::spawn(async move {
                    tokio::time::sleep(std::time::Duration::from_millis(80)).await;
                    inflight_done.fetch_sub(1, Ordering::SeqCst);
                    let _ = rpc_ok(
                        &srv,
                        "fin",
                        "dock.task.finish",
                        json!({
                            "taskId": task_id,
                            "status": "completed",
                            "finalReply": "Done cleanly"
                        }),
                    )
                    .await;
                });
            }
        }
    });

    let ctx = LoopbackClientContext::default();
    let args = json!({
        "workspace_dir": repo_dir.path().to_string_lossy(),
        "brief_text": "Audit module",
        "target": "gemini-web",
        "mode": "read_only"
    });
    let (r1, r2) = tokio::join!(
        server.execute_loopback_mcp_tool_with_context(&ctx, "gcb_dispatch", &args),
        server.execute_loopback_mcp_tool_with_context(&ctx, "gcb_dispatch", &args)
    );
    let out1 = r1.expect("first dispatch succeeds");
    let out2 = r2.expect("second dispatch succeeds");

    // Per-platform semaphore with max_concurrent_per_platform = 1 strictly prevented simultaneous in-flight execution
    assert_eq!(max_observed_inflight.load(Ordering::SeqCst), 1);
    // At least the 2nd dispatch hit the hourly soft limit (2/2) and surfaced structured warning
    let warned = out1.get("rate_limit_warning").is_some() || out2.get("rate_limit_warning").is_some();
    assert!(warned, "expected hourly soft warning on 2nd dispatch");

    let status = server
        .execute_loopback_mcp_tool_with_context(&ctx, "gcb_status", &json!({}))
        .await
        .unwrap();
    assert_eq!(
        status["rate_limit_guardrails"]["maxConcurrentPerPlatform"],
        1
    );
    assert_eq!(status["rate_limit_guardrails"]["dispatchesLastHour"], 2);
    assert!(status["rate_limit_guardrails"]["softWarning"]
        .as_str()
        .unwrap_or("")
        .contains("2/2"));

    worker.abort();
    server.shutdown().await;
}

#[tokio::test]
async fn p23_captcha_paused_needs_human_returns_structured_status_and_resumes_cleanly() {
    let data_dir = tempdir().unwrap();
    let repo_dir = tempdir().unwrap();
    fs::write(repo_dir.path().join("README.md"), "# demo\n").unwrap();

    std::env::set_var("GCB_ALLOW_EXPLICIT_WORKSPACE_PATH", "1");
    let server = HostServer::new(data_dir.path().to_path_buf()).unwrap();
    server.set_dock_rate_limit_policy(DockRateLimitPolicy {
        max_concurrent_per_platform: 1,
        dispatch_cooldown_ms: 0,
        dispatch_jitter_ms: 0,
        hourly_dispatch_soft_limit: 50,
    });
    let _ = rpc_ok(
        &server,
        "pick",
        "workspace.pick",
        json!({
            "allowSendToGemini": true,
            "testDirectoryPath": repo_dir.path().to_string_lossy()
        }),
    )
    .await;

    let (out_tx, mut out_rx) = mpsc::unbounded_channel::<OutboundNativeFrame>();
    server.attach_outbound_sender(out_tx);

    let srv_worker = server.clone();
    let worker = tokio::spawn(async move {
        while let Some(OutboundNativeFrame::Command(cmd)) = out_rx.recv().await {
            match cmd.method.as_str() {
                "dock.dispatch" => {
                    let task_id = cmd.params["taskId"].as_str().unwrap().to_string();
                    let _ = rpc_ok(
                        &srv_worker,
                        "pause-captcha",
                        "dock.task.finish",
                        json!({
                            "taskId": task_id,
                            "status": "paused_needs_human",
                            "blockKind": "captcha",
                            "tabId": 77,
                            "platform": "chatgpt",
                            "error": "Cloudflare Turnstile human verification required"
                        }),
                    )
                    .await;
                }
                "dock.followup" => {
                    let task_id = cmd.params["taskId"].as_str().unwrap().to_string();
                    let _ = rpc_ok(
                        &srv_worker,
                        "resume-complete",
                        "dock.task.finish",
                        json!({
                            "taskId": task_id,
                            "status": "completed",
                            "finalReply": "Completed after human solved Captcha!"
                        }),
                    )
                    .await;
                }
                _ => {}
            }
        }
    });

    let ctx = LoopbackClientContext::default();
    let paused = server
        .execute_loopback_mcp_tool_with_context(
            &ctx,
            "gcb_dispatch",
            &json!({
                "workspace_dir": repo_dir.path().to_string_lossy(),
                "brief_text": "Review README",
                "target": "chatgpt",
                "mode": "read_only"
            }),
        )
        .await
        .expect("paused_needs_human returns structured Ok payload instead of timing out");

    assert_eq!(paused["status"], "paused_needs_human");
    assert_eq!(paused["paused_needs_human"], true);
    assert_eq!(paused["reason_kind"], "captcha");
    assert_eq!(paused["tab_id"], 77);
    assert!(paused["recovery_hint"]
        .as_str()
        .unwrap_or("")
        .contains("Captcha"));

    let conv_id = paused["conv_id"].as_str().unwrap().to_string();
    let status = server
        .execute_loopback_mcp_tool_with_context(&ctx, "gcb_status", &json!({ "task_id": conv_id }))
        .await
        .unwrap();
    assert_eq!(status["task"]["state"], "paused_needs_human");
    assert_eq!(status["task"]["needsHumanKind"], "captcha");

    // Resume via gcb_followup after human solves Captcha
    let resumed = server
        .execute_loopback_mcp_tool_with_context(
            &ctx,
            "gcb_followup",
            &json!({
                "conv_id": conv_id,
                "workspace_dir": repo_dir.path().to_string_lossy(),
                "text": "Captcha solved, please continue."
            }),
        )
        .await
        .expect("followup resumes paused task");
    assert_eq!(resumed["status"], "completed");
    assert_eq!(resumed["result"], "Completed after human solved Captcha!");

    worker.abort();
    server.shutdown().await;
}

#[tokio::test]
async fn p32_hello_handshake_delivers_local_selector_overrides_json() {
    let data_dir = tempdir().unwrap();
    let overrides_dir = tempdir().unwrap();
    let overrides_file = overrides_dir.path().join("selector-overrides.json");
    fs::write(
        &overrides_file,
        r#"{
          "gemini": {
            "composerInputs": ["div.v12-hotfix-composer[contenteditable='true']"]
          }
        }"#,
    )
    .unwrap();
    std::env::set_var("GCB_SELECTOR_OVERRIDES_PATH", &overrides_file);

    let server = HostServer::new(data_dir.path().to_path_buf()).unwrap();
    let hello = rpc_ok(&server, "h1", "hello", json!({ "protocolVersion": 1 })).await;
    assert_eq!(hello["selectorOverrides"]["exists"], true);
    assert_eq!(hello["selectorOverrides"]["valid"], true);
    assert_eq!(
        hello["selectorOverrides"]["overrides"]["gemini"]["composerInputs"]["primary"],
        json!(["div.v12-hotfix-composer[contenteditable='true']"])
    );
    assert!(hello["capabilities"]
        .as_array()
        .unwrap()
        .iter()
        .any(|c| c == "selectors.hotOverrides"));

    std::env::remove_var("GCB_SELECTOR_OVERRIDES_PATH");
    server.shutdown().await;
}
