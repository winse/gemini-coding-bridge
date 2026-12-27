use gcb_host::mcp_server::LoopbackClientContext;
use gcb_host::rpc::HostServer;
use gcb_host::transport::{OutboundNativeFrame, RpcRequest};
use serde_json::{json, Value};
use std::fs;
use std::process::Command;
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
    assert!(
        resp.ok,
        "RPC '{method}' failed unexpectedly: {:?}",
        resp.error
    );
    resp.result.expect("missing result")
}

#[tokio::test]
async fn concurrent_dock_sessions_isolate_workspaces_and_reject_followup_cross_repo_mismatch() {
    let data_dir = tempdir().unwrap();
    let parent_projects = tempdir().unwrap();
    let repo_a = parent_projects.path().join("repo-a");
    let repo_b = parent_projects.path().join("repo-b");
    fs::create_dir_all(&repo_a).unwrap();
    fs::create_dir_all(&repo_b).unwrap();

    fs::write(repo_a.join("app.txt"), "value = from_repo_a\n").unwrap();
    fs::write(repo_b.join("app.txt"), "value = from_repo_b\n").unwrap();

    // Authorize only the top-level parent directory `parent_projects` (allowSubdirectoryDispatch=true)
    std::env::set_var("GCB_ALLOW_EXPLICIT_WORKSPACE_PATH", "1");
    let server = HostServer::new(data_dir.path().to_path_buf()).unwrap();
    let _ = rpc_ok(
        &server,
        "auth-parent",
        "workspace.pick",
        json!({
            "allowSendToGemini": true,
            "testDirectoryPath": parent_projects.path().to_string_lossy()
        }),
    )
    .await;

    // Attach mock extension Native Messaging channel to intercept reverse `host_command` frames
    let (out_tx, mut out_rx) = mpsc::unbounded_channel::<OutboundNativeFrame>();
    server.attach_outbound_sender(out_tx);

    let srv_worker = server.clone();
    let worker = tokio::spawn(async move {
        while let Some(frame) = out_rx.recv().await {
            if let OutboundNativeFrame::Command(cmd) = frame {
                if cmd.method == "dock.dispatch" {
                    let task_id = cmd.params["taskId"].as_str().unwrap().to_string();
                    let conv_id = cmd.params["convId"].as_str().unwrap().to_string();
                    let session_id = cmd.params["sessionId"].as_str().unwrap().to_string();
                    let ws_id = cmd.params["workspaceId"].as_str().unwrap().to_string();
                    let eff_root = cmd.params["effectiveRoot"].as_str().unwrap().to_string();

                    // Acknowledge slot assignment
                    let _ = rpc_ok(
                        &srv_worker,
                        "ack",
                        "dock.task.ack",
                        json!({ "taskId": task_id, "tabId": 101, "platform": "gemini" }),
                    )
                    .await;

                    // 1. Read app.txt inside bound session -> MUST only see its own repo's app.txt
                    let read_res = rpc_ok(
                        &srv_worker,
                        "read-1",
                        "tool.call",
                        json!({
                            "sessionId": session_id,
                            "workspaceId": ws_id,
                            "operationId": format!("op-read-{task_id}"),
                            "name": "read_files",
                            "args": { "files": [{ "path": "app.txt" }] }
                        }),
                    )
                    .await;
                    let file_content = read_res["files"][0]["text"].as_str().unwrap().to_string();

                    // 2. Attempt sibling directory traversal (`../repo-b/app.txt` or `../repo-a/app.txt`) -> MUST fail!
                    let traversal_resp = srv_worker
                        .handle_request(RpcRequest {
                            v: 1,
                            id: "traverse".to_string(),
                            method: "tool.call".to_string(),
                            params: json!({
                                "sessionId": session_id,
                                "workspaceId": ws_id,
                                "operationId": format!("op-trav-{task_id}"),
                                "name": "read_files",
                                "args": { "files": [{ "path": "../repo-b/app.txt" }] }
                            }),
                        })
                        .await;
                    if traversal_resp.ok {
                        let inner_ok = traversal_resp.result.unwrap()["files"][0]["ok"]
                            .as_bool()
                            .unwrap_or(false);
                        assert!(!inner_ok, "sibling traversal via scoped child session must be blocked");
                    }

                    // 3. Edit app.txt & run shell command (`pwd` / `python3`) -> cwd MUST equal effective_root
                    let tag = if eff_root.ends_with("repo-a") {
                        "edited_by_a"
                    } else {
                        "edited_by_b"
                    };
                    let old_val = if eff_root.ends_with("repo-a") {
                        "from_repo_a"
                    } else {
                        "from_repo_b"
                    };

                    let _ = rpc_ok(
                        &srv_worker,
                        "edit-1",
                        "tool.call",
                        json!({
                            "sessionId": session_id,
                            "workspaceId": ws_id,
                            "operationId": format!("op-edit-{task_id}"),
                            "name": "edit_files",
                            "args": {
                                "edits": [{
                                    "path": "app.txt",
                                    "oldText": old_val,
                                    "newText": tag
                                }]
                            }
                        }),
                    )
                    .await;

                    let cmd_res = rpc_ok(
                        &srv_worker,
                        "cmd-1",
                        "tool.call",
                        json!({
                            "sessionId": session_id,
                            "workspaceId": ws_id,
                            "operationId": format!("op-cmd-{task_id}"),
                            "name": "run_command",
                            "args": {
                                "program": if cfg!(windows) { "python" } else { "python3" },
                                "args": ["-c", "import os, pathlib; pathlib.Path('cwd_marker.txt').write_text(os.getcwd())"]
                            }
                        }),
                    )
                    .await;
                    assert_eq!(cmd_res["exitCode"], 0);

                    // Finish via Agent turn completion
                    let _ = rpc_ok(
                        &srv_worker,
                        "fin",
                        "dock.task.finish",
                        json!({
                            "taskId": task_id,
                            "convId": conv_id,
                            "status": "completed",
                            "finalReply": format!("Read: {} -> Edited to {tag}", file_content.trim())
                        }),
                    )
                    .await;
                } else if cmd.method == "dock.followup" {
                    let task_id = cmd.params["taskId"].as_str().unwrap().to_string();
                    let _ = rpc_ok(
                        &srv_worker,
                        "fin-fu",
                        "dock.task.finish",
                        json!({
                            "taskId": task_id,
                            "status": "completed",
                            "finalReply": "Follow-up in same repo succeeded"
                        }),
                    )
                    .await;
                }
            }
        }
    });

    // Launch two concurrent gcb_dispatch calls targeting repo-a and repo-b simultaneously
    let ctx_a = LoopbackClientContext {
        client_name: Some("cursor".to_string()),
        ..Default::default()
    };
    let ctx_b = LoopbackClientContext {
        client_name: Some("antigravity".to_string()),
        ..Default::default()
    };

    let args_a = json!({
        "workspace_dir": repo_a.to_string_lossy(),
        "brief_text": "Edit app.txt in repo-a",
        "auto_approve_safe_edits": true,
        "timeout_sec": 15
    });
    let args_b = json!({
        "workspace_dir": repo_b.to_string_lossy(),
        "brief_text": "Edit app.txt in repo-b",
        "auto_approve_safe_edits": true,
        "timeout_sec": 15
    });
    let (res_a, res_b) = tokio::join!(
        server.execute_loopback_mcp_tool_with_context(&ctx_a, "gcb_dispatch", &args_a),
        server.execute_loopback_mcp_tool_with_context(&ctx_b, "gcb_dispatch", &args_b)
    );

    let out_a = res_a.expect("repo-a dispatch failed");
    let out_b = res_b.expect("repo-b dispatch failed");
    assert_eq!(out_b["changed_files"], json!(["app.txt"]));

    assert!(fs::read_to_string(repo_a.join("app.txt"))
        .unwrap()
        .contains("edited_by_a"));
    assert!(fs::read_to_string(repo_b.join("app.txt"))
        .unwrap()
        .contains("edited_by_b"));

    let marker_a = fs::read_to_string(repo_a.join("cwd_marker.txt")).unwrap();
    let marker_b = fs::read_to_string(repo_b.join("cwd_marker.txt")).unwrap();
    assert!(marker_a.ends_with("repo-a"), "got cwd marker_a: {marker_a}");
    assert!(marker_b.ends_with("repo-b"), "got cwd marker_b: {marker_b}");

    let conv_a = out_a["conv_id"].as_str().unwrap();

    // Cross-repo followup attack: passing `repo-b` path to `repo-a`'s `conv_id` MUST return WORKSPACE_MISMATCH
    let mismatch_err = server
        .execute_loopback_mcp_tool_with_context(
            &ctx_a,
            "gcb_followup",
            &json!({
                "conv_id": conv_a,
                "workspace_dir": repo_b.to_string_lossy(),
                "text": "Try switching directory mid-session"
            }),
        )
        .await
        .unwrap_err();
    assert!(
        mismatch_err.message.contains("WORKSPACE_MISMATCH"),
        "expected WORKSPACE_MISMATCH, got: {}",
        mismatch_err.message
    );

    // Valid followup with matching `repo-a` workspace_dir succeeds cleanly
    let valid_fu = server
        .execute_loopback_mcp_tool_with_context(
            &ctx_a,
            "gcb_followup",
            &json!({
                "conv_id": conv_a,
                "workspace_dir": repo_a.to_string_lossy(),
                "text": "Continue in repo-a"
            }),
        )
        .await
        .expect("matching followup should succeed");
    assert!(valid_fu["result"]
        .as_str()
        .unwrap()
        .contains("Follow-up in same repo succeeded"));

    server.detach_outbound_sender();
    worker.abort();
    server.shutdown().await;
}

#[tokio::test]
async fn dock_dispatch_with_use_worktree_isolates_main_working_tree() {
    let data_dir = tempdir().unwrap();
    let git_repo = tempdir().unwrap();

    // Initialize a real Git repo
    for args in [
        &["init"][..],
        &["config", "user.email", "test@example.com"][..],
        &["config", "user.name", "Test"][..],
    ] {
        let st = Command::new("git")
            .arg("-C")
            .arg(git_repo.path())
            .args(args)
            .status()
            .unwrap();
        assert!(st.success());
    }
    fs::write(git_repo.path().join("lib.rs"), "pub fn v() -> i32 { 1 }\n").unwrap();
    assert!(Command::new("git")
        .arg("-C")
        .arg(git_repo.path())
        .args(["add", "."])
        .status()
        .unwrap()
        .success());
    assert!(Command::new("git")
        .arg("-C")
        .arg(git_repo.path())
        .args(["commit", "-m", "init"])
        .status()
        .unwrap()
        .success());

    std::env::set_var("GCB_ALLOW_EXPLICIT_WORKSPACE_PATH", "1");
    let server = HostServer::new(data_dir.path().to_path_buf()).unwrap();
    let _ = rpc_ok(
        &server,
        "pick",
        "workspace.pick",
        json!({
            "allowSendToGemini": true,
            "testDirectoryPath": git_repo.path().to_string_lossy()
        }),
    )
    .await;

    let (out_tx, mut out_rx) = mpsc::unbounded_channel::<OutboundNativeFrame>();
    server.attach_outbound_sender(out_tx);

    let srv_worker = server.clone();
    let worker = tokio::spawn(async move {
        if let Some(OutboundNativeFrame::Command(cmd)) = out_rx.recv().await {
            let task_id = cmd.params["taskId"].as_str().unwrap().to_string();
            let session_id = cmd.params["sessionId"].as_str().unwrap().to_string();
            let ws_id = cmd.params["workspaceId"].as_str().unwrap().to_string();

            let _ = rpc_ok(
                &srv_worker,
                "wt-edit",
                "tool.call",
                json!({
                    "sessionId": session_id,
                    "workspaceId": ws_id,
                    "operationId": "op-wt-1",
                    "name": "edit_files",
                    "args": {
                        "edits": [{
                            "path": "lib.rs",
                            "oldText": "1",
                            "newText": "42"
                        }]
                    }
                }),
            )
            .await;

            let _ = rpc_ok(
                &srv_worker,
                "wt-fin",
                "dock.task.finish",
                json!({
                    "taskId": task_id,
                    "status": "completed",
                    "finalReply": "Edited lib.rs in isolated worktree"
                }),
            )
            .await;
        }
    });

    let ctx = LoopbackClientContext::default();
    let res = server
        .execute_loopback_mcp_tool_with_context(
            &ctx,
            "gcb_dispatch",
            &json!({
                "workspace_dir": git_repo.path().to_string_lossy(),
                "brief_text": "Update v() to 42 in worktree",
                "use_worktree": true,
                "auto_approve_safe_edits": true,
        "timeout_sec": 15
            }),
        )
        .await
        .unwrap();

    let wt_path = res["worktree_path"].as_str().expect("missing worktree_path");
    assert!(fs::read_to_string(std::path::Path::new(wt_path).join("lib.rs"))
        .unwrap()
        .contains("42"));
    // Main working tree remains untouched (`1`)!
    assert_eq!(
        fs::read_to_string(git_repo.path().join("lib.rs")).unwrap(),
        "pub fn v() -> i32 { 1 }\n"
    );
    assert_eq!(res["changed_files"], json!(["lib.rs"]));

    worker.abort();
    server.shutdown().await;
    assert!(fs::read_to_string(std::path::Path::new(wt_path).join("lib.rs"))
        .unwrap().contains("42"), "shutdown discarded unpublished worktree edits");
}

#[tokio::test]
async fn unauthorized_workspace_triggers_on_demand_popup_and_persists_authorization() {
    let data_dir = tempdir().unwrap();
    let fresh_repo = tempdir().unwrap();
    fs::write(fresh_repo.path().join("hello.rs"), "pub const OK: bool = true;\n").unwrap();

    let server = HostServer::new(data_dir.path().to_path_buf()).unwrap();
    let ctx = LoopbackClientContext {
        client_name: Some("cursor".to_string()),
        ..Default::default()
    };

    // 1. User clicks "Deny" on native popup -> returns WORKSPACE_NOT_AUTHORIZED cleanly
    std::env::set_var("GCB_TEST_AUTO_AUTHORIZE_DECISION", "deny");
    let denied = server
        .execute_loopback_mcp_tool_with_context(
            &ctx,
            "project_info",
            &json!({ "workspace_dir": fresh_repo.path().to_string_lossy() }),
        )
        .await
        .unwrap_err();
    assert!(
        denied.message.contains("WORKSPACE_NOT_AUTHORIZED"),
        "expected WORKSPACE_NOT_AUTHORIZED when popup denied, got: {}",
        denied.message
    );

    // 2. User clicks "Allow" on native popup -> automatically registers workspace (with allowSubdirectoryDispatch=true) and succeeds!
    std::env::set_var("GCB_TEST_AUTO_AUTHORIZE_DECISION", "allow");
    let approved = server
        .execute_loopback_mcp_tool_with_context(
            &ctx,
            "project_info",
            &json!({ "workspace_dir": fresh_repo.path().to_string_lossy() }),
        )
        .await
        .expect("on-demand popup approval should register workspace and proceed");
    assert!(approved["topEntries"]
        .as_array()
        .unwrap()
        .iter()
        .any(|e| e["name"] == "hello.rs" || e == "hello.rs"));

    // 3. Subsequent calls (even on a subdirectory) succeed immediately WITHOUT prompting again!
    std::env::set_var("GCB_TEST_AUTO_AUTHORIZE_DECISION", "deny");
    let sub_dir = fresh_repo.path().join("sub_crate");
    fs::create_dir_all(&sub_dir).unwrap();
    fs::write(sub_dir.join("sub.rs"), "pub fn sub_fn() {}\n").unwrap();

    let sub_res = server
        .execute_loopback_mcp_tool_with_context(
            &ctx,
            "search",
            &json!({
                "workspace_dir": sub_dir.to_string_lossy(),
                "query": "sub_fn"
            }),
        )
        .await
        .expect("persisted on-demand authorization should cover subdirectories without re-prompting");
    assert_eq!(sub_res["matches"].as_array().unwrap().len(), 1);

    std::env::remove_var("GCB_TEST_AUTO_AUTHORIZE_DECISION");
    server.shutdown().await;
}

#[test]
fn install_agent_writes_multi_account_chrome_env_into_json_and_codex_toml() {
    let home = tempdir().unwrap();
    let install_dir = tempdir().unwrap();
    let fake_exe = install_dir.path().join("gcb-host");
    fs::write(&fake_exe, b"fake").unwrap();

    let chrome_opts = gcb_host::setup::AgentChromeEnvOptions {
        chrome_user_data_dir: Some("D:\\chrome-profiles\\gemini-pro-2".to_string()),
        chrome_profile_directory: Some("Profile 2".to_string()),
        chrome_bin: None,
    };

    let report = gcb_host::setup::run_install_agent_with_chrome_opts(
        "all",
        install_dir.path(),
        Some(&fake_exe),
        Some(home.path()),
        false,
        &chrome_opts,
    )
    .unwrap();
    assert!(report.ok);

    let cursor_cfg: Value =
        serde_json::from_str(&fs::read_to_string(home.path().join(".cursor/mcp.json")).unwrap())
            .unwrap();
    assert_eq!(
        cursor_cfg["mcpServers"]["gcb-dock"]["env"]["GCB_CHROME_USER_DATA_DIR"],
        "D:\\chrome-profiles\\gemini-pro-2"
    );
    assert_eq!(
        cursor_cfg["mcpServers"]["gcb-dock"]["env"]["GCB_CHROME_PROFILE_DIRECTORY"],
        "Profile 2"
    );

    let codex_toml = fs::read_to_string(home.path().join(".codex/config.toml")).unwrap();
    assert!(codex_toml.contains("[mcp_servers.gcb-dock.env]"));
    assert!(codex_toml.contains("GCB_CHROME_USER_DATA_DIR = \"D:\\\\chrome-profiles\\\\gemini-pro-2\""));
    assert!(codex_toml.contains("GCB_CHROME_PROFILE_DIRECTORY = \"Profile 2\""));
}
