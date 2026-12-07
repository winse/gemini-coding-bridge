use gcb_host::error::ErrorCode;
use gcb_host::filesystem::compute_sha256_prefixed;
use gcb_host::rpc::HostServer;
use gcb_host::transport::RpcRequest;
use serde_json::json;
use std::process::Command as StdCommand;
use std::time::{Duration, Instant};
use tempfile::TempDir;

#[tokio::test]
async fn multiplexed_host_completes_parallel_reads_without_head_of_line_blocking_during_slow_command() {
    let data_dir = TempDir::new().unwrap();
    let ws_dir = TempDir::new().unwrap();
    std::env::set_var("GCB_ALLOW_EXPLICIT_WORKSPACE_PATH", "1");

    std::fs::write(ws_dir.path().join("alpha.txt"), "alpha content\n").unwrap();
    std::fs::write(ws_dir.path().join("beta.txt"), "beta content\n").unwrap();

    let server = HostServer::new(data_dir.path().to_path_buf()).unwrap();
    let pick = server
        .handle_request(RpcRequest {
            v: 1,
            id: "pick".into(),
            method: "workspace.pick".into(),
            params: json!({
                "allowSendToGemini": true,
                "testDirectoryPath": ws_dir.path().to_string_lossy()
            }),
        })
        .await;
    let ws_id = pick.result.unwrap()["workspace"]["workspaceId"]
        .as_str()
        .unwrap()
        .to_string();

    server
        .handle_request(RpcRequest {
            v: 1,
            id: "bind-root".into(),
            method: "session.bind".into(),
            params: json!({
                "sessionId": "s-root",
                "workspaceId": ws_id,
                "mode": "edit"
            }),
        })
        .await;
    server
        .handle_request(RpcRequest {
            v: 1,
            id: "bind-sub".into(),
            method: "session.bind".into(),
            params: json!({
                "sessionId": "sub-explore-1",
                "parentSessionId": "s-root",
                "workspaceId": ws_id,
                "mode": "ask"
            }),
        })
        .await;

    let slow_args = json!({
        "program": "sh",
        "args": ["-c", "sleep 1.2 && echo DONE_BUILD"],
        "waitMs": 3000
    });
    let grant = server
        .handle_request(RpcRequest {
            v: 1,
            id: "apr-slow".into(),
            method: "tool.approve".into(),
            params: json!({
                "sessionId": "s-root",
                "workspaceId": ws_id,
                "operationId": "op-slow-1",
                "name": "run_command",
                "args": slow_args
            }),
        })
        .await;
    let approval_id = grant.result.unwrap()["approvalId"]
        .as_str()
        .unwrap()
        .to_string();

    // Launch a 1.2s slow command on s-root concurrently with 5 read_files calls on sub-explore-1
    let srv_slow = server.clone();
    let ws_slow = ws_id.clone();
    let slow_handle = tokio::spawn(async move {
        srv_slow
            .handle_request(RpcRequest {
                v: 1,
                id: "slow-cmd".into(),
                method: "tool.call".into(),
                params: json!({
                    "sessionId": "s-root",
                    "workspaceId": ws_slow,
                    "operationId": "op-slow-1",
                    "name": "run_command",
                    "args": slow_args,
                    "approvalId": approval_id
                }),
            })
            .await
    });

    // Give slow command 60ms to enter active process wait
    tokio::time::sleep(Duration::from_millis(60)).await;

    let read_start = Instant::now();
    let mut read_handles = Vec::new();
    for idx in 0..5 {
        let srv = server.clone();
        let ws = ws_id.clone();
        read_handles.push(tokio::spawn(async move {
            srv.handle_request(RpcRequest {
                v: 1,
                id: format!("fast-read-{idx}"),
                method: "tool.call".into(),
                params: json!({
                    "sessionId": "sub-explore-1",
                    "workspaceId": ws,
                    "operationId": format!("op-fast-{idx}"),
                    "name": "read_files",
                    "args": {
                        "files": [{ "path": if idx % 2 == 0 { "alpha.txt" } else { "beta.txt" } }]
                    }
                }),
            })
            .await
        }));
    }

    for h in read_handles {
        let resp = h.await.unwrap();
        assert!(resp.ok, "concurrent read failed: {:?}", resp.error);
    }
    let read_elapsed = read_start.elapsed();
    assert!(
        read_elapsed < Duration::from_millis(350),
        "Expected concurrent reads to finish in <350ms without head-of-line blocking, took {:?}",
        read_elapsed
    );

    let slow_resp = slow_handle.await.unwrap();
    assert!(slow_resp.ok, "slow_resp failed: {:?}", slow_resp.error);
    assert!(slow_resp.result.unwrap()["stdout"]
        .as_str()
        .unwrap()
        .contains("DONE_BUILD"));
}

#[tokio::test]
async fn enforces_file_path_leases_scope_paths_and_permission_ceiling_across_subagents() {
    let data_dir = TempDir::new().unwrap();
    let ws_dir = TempDir::new().unwrap();
    std::env::set_var("GCB_ALLOW_EXPLICIT_WORKSPACE_PATH", "1");

    std::fs::create_dir_all(ws_dir.path().join("src/api")).unwrap();
    std::fs::create_dir_all(ws_dir.path().join("src/ui")).unwrap();
    let api_bytes = b"fn handler() {}\n";
    let ui_bytes = b"fn render() {}\n";
    std::fs::write(ws_dir.path().join("src/api/mod.rs"), api_bytes).unwrap();
    std::fs::write(ws_dir.path().join("src/ui/mod.rs"), ui_bytes).unwrap();

    let server = HostServer::new(data_dir.path().to_path_buf()).unwrap();
    let pick = server
        .handle_request(RpcRequest {
            v: 1,
            id: "pick".into(),
            method: "workspace.pick".into(),
            params: json!({
                "allowSendToGemini": true,
                "testDirectoryPath": ws_dir.path().to_string_lossy()
            }),
        })
        .await;
    let ws_id = pick.result.unwrap()["workspace"]["workspaceId"]
        .as_str()
        .unwrap()
        .to_string();

    server
        .handle_request(RpcRequest {
            v: 1,
            id: "b-root".into(),
            method: "session.bind".into(),
            params: json!({ "sessionId": "root-1", "workspaceId": ws_id, "mode": "agent" }),
        })
        .await;

    server
        .handle_request(RpcRequest {
            v: 1,
            id: "b-sub-a".into(),
            method: "session.bind".into(),
            params: json!({
                "sessionId": "sub-a",
                "parentSessionId": "root-1",
                "workspaceId": ws_id,
                "mode": "agent",
                "scopePaths": ["src/api"]
            }),
        })
        .await;

    server
        .handle_request(RpcRequest {
            v: 1,
            id: "b-sub-b".into(),
            method: "session.bind".into(),
            params: json!({
                "sessionId": "sub-b",
                "parentSessionId": "root-1",
                "workspaceId": ws_id,
                "mode": "agent"
            }),
        })
        .await;

    // 1. Subagent A blocked from editing out-of-scope src/ui/mod.rs
    let out_of_scope = server
        .handle_request(RpcRequest {
            v: 1,
            id: "e-oos".into(),
            method: "tool.call".into(),
            params: json!({
                "sessionId": "sub-a",
                "workspaceId": ws_id,
                "operationId": "op-oos",
                "name": "edit_files",
                "args": {
                    "edits": [{
                        "path": "src/ui/mod.rs",
                        "oldText": "fn render() {}",
                        "newText": "fn render() { /* hijacked */ }",
                        "expectedHash": compute_sha256_prefixed(ui_bytes)
                    }]
                }
            }),
        })
        .await;
    assert!(!out_of_scope.ok);
    assert_eq!(out_of_scope.error.unwrap().code, ErrorCode::PermissionDenied);

    // 1b. Previewing an edit and rejecting approval does NOT leak a permanent path lease!
    let prev_b = server
        .handle_request(RpcRequest {
            v: 1,
            id: "prev-b-reject".into(),
            method: "tool.preview".into(),
            params: json!({
                "sessionId": "sub-b",
                "workspaceId": ws_id,
                "operationId": "op-prev-reject",
                "name": "edit_files",
                "args": {
                    "edits": [{
                        "path": "src/api/mod.rs",
                        "oldText": "fn handler() {}",
                        "newText": "fn handler() { /* abandoned */ }",
                        "expectedHash": compute_sha256_prefixed(api_bytes)
                    }]
                }
            }),
        })
        .await;
    assert!(prev_b.ok);
    let rej_b = server
        .handle_request(RpcRequest {
            v: 1,
            id: "apr-b-reject".into(),
            method: "tool.approve".into(),
            params: json!({
                "sessionId": "sub-b",
                "workspaceId": ws_id,
                "operationId": "op-prev-reject",
                "name": "edit_files",
                "decision": "reject"
            }),
        })
        .await;
    assert!(!rej_b.ok);

    // 2. Subagent A acquires lease and edits src/api/mod.rs
    let ok_edit_a = server
        .handle_request(RpcRequest {
            v: 1,
            id: "e-a".into(),
            method: "tool.call".into(),
            params: json!({
                "sessionId": "sub-a",
                "workspaceId": ws_id,
                "operationId": "op-a1",
                "name": "edit_files",
                "args": {
                    "edits": [{
                        "path": "src/api/mod.rs",
                        "oldText": "fn handler() {}",
                        "newText": "pub fn handler() {}",
                        "expectedHash": compute_sha256_prefixed(api_bytes)
                    }]
                }
            }),
        })
        .await;
    assert!(ok_edit_a.ok);

    // 3. Subagent B attempting to edit src/api/mod.rs while sub-a holds lease hits PatchConflict!
    let updated_api = std::fs::read(ws_dir.path().join("src/api/mod.rs")).unwrap();
    let conflict_b = server
        .handle_request(RpcRequest {
            v: 1,
            id: "e-b-conflict".into(),
            method: "tool.call".into(),
            params: json!({
                "sessionId": "sub-b",
                "workspaceId": ws_id,
                "operationId": "op-b1",
                "name": "edit_files",
                "args": {
                    "edits": [{
                        "path": "src/api/mod.rs",
                        "oldText": "pub fn handler() {}",
                        "newText": "pub fn handler() { /* b */ }",
                        "expectedHash": compute_sha256_prefixed(&updated_api)
                    }]
                }
            }),
        })
        .await;
    assert!(!conflict_b.ok);
    assert_eq!(conflict_b.error.unwrap().code, ErrorCode::PatchConflict);

    // 4. Once sub-a closes, lease is released and sub-b can edit src/api/mod.rs!
    server
        .handle_request(RpcRequest {
            v: 1,
            id: "close-a".into(),
            method: "session.close".into(),
            params: json!({ "sessionId": "sub-a" }),
        })
        .await;

    let retry_b = server
        .handle_request(RpcRequest {
            v: 1,
            id: "e-b-ok".into(),
            method: "tool.call".into(),
            params: json!({
                "sessionId": "sub-b",
                "workspaceId": ws_id,
                "operationId": "op-b2",
                "name": "edit_files",
                "args": {
                    "edits": [{
                        "path": "src/api/mod.rs",
                        "oldText": "pub fn handler() {}",
                        "newText": "pub fn handler() { /* b after release */ }",
                        "expectedHash": compute_sha256_prefixed(&updated_api)
                    }]
                }
            }),
        })
        .await;
    assert!(retry_b.ok);
}

#[tokio::test]
async fn isolates_parallel_edits_in_git_worktree_and_applies_patch_with_parent_rollback_snapshot() {
    let data_dir = TempDir::new().unwrap();
    let ws_dir = TempDir::new().unwrap();
    std::env::set_var("GCB_ALLOW_EXPLICIT_WORKSPACE_PATH", "1");

    StdCommand::new("git")
        .arg("init")
        .current_dir(ws_dir.path())
        .output()
        .unwrap();
    StdCommand::new("git")
        .args(["config", "user.email", "test@example.com"])
        .current_dir(ws_dir.path())
        .output()
        .unwrap();
    StdCommand::new("git")
        .args(["config", "user.name", "Tester"])
        .current_dir(ws_dir.path())
        .output()
        .unwrap();

    let orig_main = b"pub fn calc(x: i32) -> i32 { x + 1 }\n";
    std::fs::write(ws_dir.path().join("lib.rs"), orig_main).unwrap();
    StdCommand::new("git")
        .args(["add", "."])
        .current_dir(ws_dir.path())
        .output()
        .unwrap();
    StdCommand::new("git")
        .args(["commit", "-m", "init"])
        .current_dir(ws_dir.path())
        .output()
        .unwrap();

    let server = HostServer::new(data_dir.path().to_path_buf()).unwrap();
    let pick = server
        .handle_request(RpcRequest {
            v: 1,
            id: "pick".into(),
            method: "workspace.pick".into(),
            params: json!({
                "allowSendToGemini": true,
                "testDirectoryPath": ws_dir.path().to_string_lossy()
            }),
        })
        .await;
    let parent_ws_id = pick.result.unwrap()["workspace"]["workspaceId"]
        .as_str()
        .unwrap()
        .to_string();

    server
        .handle_request(RpcRequest {
            v: 1,
            id: "bind-root".into(),
            method: "session.bind".into(),
            params: json!({ "sessionId": "s-wt-root", "workspaceId": parent_ws_id, "mode": "agent" }),
        })
        .await;

    let wt_resp = server
        .handle_request(RpcRequest {
            v: 1,
            id: "wt-create".into(),
            method: "worktree.create".into(),
            params: json!({
                "parentWorkspaceId": parent_ws_id,
                "parentSessionId": "s-wt-root",
                "subagentId": "coder-1"
            }),
        })
        .await;
    assert!(wt_resp.ok, "worktree.create failed: {:?}", wt_resp.error);
    let wt_ws_id = wt_resp.result.unwrap()["worktreeWorkspaceId"]
        .as_str()
        .unwrap()
        .to_string();

    server
        .handle_request(RpcRequest {
            v: 1,
            id: "bind-wt".into(),
            method: "session.bind".into(),
            params: json!({
                "sessionId": "sub-coder-1",
                "parentSessionId": "s-wt-root",
                "workspaceId": wt_ws_id,
                "mode": "agent"
            }),
        })
        .await;

    let wt_edit = server
        .handle_request(RpcRequest {
            v: 1,
            id: "wt-e1".into(),
            method: "tool.call".into(),
            params: json!({
                "sessionId": "sub-coder-1",
                "workspaceId": wt_ws_id,
                "operationId": "op-wt-e1",
                "name": "edit_files",
                "args": {
                    "edits": [{
                        "path": "lib.rs",
                        "oldText": "x + 1",
                        "newText": "x * 10",
                        "expectedHash": compute_sha256_prefixed(orig_main)
                    }]
                }
            }),
        })
        .await;
    assert!(wt_edit.ok);

    let wt_write = server
        .handle_request(RpcRequest {
            v: 1,
            id: "wt-w1".into(),
            method: "tool.call".into(),
            params: json!({
                "sessionId": "sub-coder-1",
                "workspaceId": wt_ws_id,
                "operationId": "op-wt-w1",
                "name": "write_file",
                "args": { "path": "new_helper.rs", "content": "pub const K: i32 = 10;\n" }
            }),
        })
        .await;
    assert!(wt_write.ok);

    assert_eq!(std::fs::read(ws_dir.path().join("lib.rs")).unwrap(), orig_main);
    assert!(!ws_dir.path().join("new_helper.rs").exists());

    let diff_resp = server
        .handle_request(RpcRequest {
            v: 1,
            id: "wt-diff".into(),
            method: "worktree.diff".into(),
            params: json!({ "worktreeWorkspaceId": wt_ws_id }),
        })
        .await;
    assert!(diff_resp.ok);
    let diff_val = diff_resp.result.unwrap();
    assert!(diff_val["diff"].as_str().unwrap().contains("+pub fn calc(x: i32) -> i32 { x * 10 }"));

    let apply_resp = server
        .handle_request(RpcRequest {
            v: 1,
            id: "wt-apply".into(),
            method: "worktree.apply".into(),
            params: json!({ "worktreeWorkspaceId": wt_ws_id }),
        })
        .await;
    assert!(apply_resp.ok);
    assert!(std::fs::read_to_string(ws_dir.path().join("lib.rs"))
        .unwrap()
        .contains("x * 10"));
    assert!(ws_dir.path().join("new_helper.rs").exists());

    let clean_resp = server
        .handle_request(RpcRequest {
            v: 1,
            id: "wt-clean".into(),
            method: "worktree.cleanup".into(),
            params: json!({ "worktreeWorkspaceId": wt_ws_id }),
        })
        .await;
    assert!(clean_resp.ok);

    let cps = server
        .handle_request(RpcRequest {
            v: 1,
            id: "cp-list".into(),
            method: "workspace.list_checkpoints".into(),
            params: json!({ "sessionId": "s-wt-root" }),
        })
        .await
        .result
        .unwrap()["checkpoints"]
        .as_array()
        .unwrap()
        .clone();
    assert_eq!(cps.len(), 1);
    let cp_id = cps[0]["checkpointId"].as_str().unwrap().to_string();

    let restore = server
        .handle_request(RpcRequest {
            v: 1,
            id: "cp-restore".into(),
            method: "workspace.restore_checkpoint".into(),
            params: json!({
                "sessionId": "s-wt-root",
                "workspaceId": parent_ws_id,
                "checkpointId": cp_id
            }),
        })
        .await;
    assert!(restore.ok);
    assert_eq!(std::fs::read(ws_dir.path().join("lib.rs")).unwrap(), orig_main);
    assert!(!ws_dir.path().join("new_helper.rs").exists());
}
