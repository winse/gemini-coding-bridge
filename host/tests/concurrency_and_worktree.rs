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
async fn lists_and_selectively_releases_file_leases_and_reports_multi_file_conflicts() {
    let data_dir = TempDir::new().unwrap();
    let ws_dir = TempDir::new().unwrap();
    std::env::set_var("GCB_ALLOW_EXPLICIT_WORKSPACE_PATH", "1");

    std::fs::create_dir_all(ws_dir.path().join("src")).unwrap();
    let a_bytes = b"pub fn a() {}\n";
    let b_bytes = b"pub fn b() {}\n";
    std::fs::write(ws_dir.path().join("src/a.rs"), a_bytes).unwrap();
    std::fs::write(ws_dir.path().join("src/b.rs"), b_bytes).unwrap();

    let server = HostServer::new(data_dir.path().to_path_buf()).unwrap();
    let pick = server
        .handle_request(RpcRequest {
            v: 1,
            id: "pick-lease".into(),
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

    for sid in ["sess-a", "sess-b"] {
        let bound = server
            .handle_request(RpcRequest {
                v: 1,
                id: format!("bind-{sid}"),
                method: "session.bind".into(),
                params: json!({
                    "sessionId": sid,
                    "workspaceId": ws_id,
                    "mode": "agent"
                }),
            })
            .await;
        assert!(bound.ok);
    }

    // sess-a edits both src/a.rs and src/b.rs, acquiring both leases
    let edit_a = server
        .handle_request(RpcRequest {
            v: 1,
            id: "edit-both".into(),
            method: "tool.call".into(),
            params: json!({
                "sessionId": "sess-a",
                "workspaceId": ws_id,
                "operationId": "op-a-both",
                "name": "edit_files",
                "args": {
                    "edits": [
                        {
                            "path": "src/a.rs",
                            "oldText": "pub fn a() {}",
                            "newText": "pub fn a() { /* 1 */ }",
                            "expectedHash": compute_sha256_prefixed(a_bytes)
                        },
                        {
                            "path": "src/b.rs",
                            "oldText": "pub fn b() {}",
                            "newText": "pub fn b() { /* 1 */ }",
                            "expectedHash": compute_sha256_prefixed(b_bytes)
                        }
                    ]
                }
            }),
        })
        .await;
    assert!(edit_a.ok);

    // lease.list returns both active leases for workspace
    let list_res = server
        .handle_request(RpcRequest {
            v: 1,
            id: "list-1".into(),
            method: "lease.list".into(),
            params: json!({ "workspaceId": ws_id }),
        })
        .await;
    assert!(list_res.ok);
    let leases = list_res.result.unwrap()["leases"].as_array().unwrap().clone();
    assert_eq!(leases.len(), 2);

    // sess-b previewing edits to both locked files receives PATCH_CONFLICT naming both files
    let new_a = std::fs::read(ws_dir.path().join("src/a.rs")).unwrap();
    let new_b = std::fs::read(ws_dir.path().join("src/b.rs")).unwrap();
    let conflict_preview = server
        .handle_request(RpcRequest {
            v: 1,
            id: "prev-conflict".into(),
            method: "tool.preview".into(),
            params: json!({
                "sessionId": "sess-b",
                "workspaceId": ws_id,
                "operationId": "op-b-both",
                "name": "edit_files",
                "args": {
                    "edits": [
                        {
                            "path": "src/a.rs",
                            "oldText": "pub fn a() { /* 1 */ }",
                            "newText": "pub fn a() { /* 2 */ }",
                            "expectedHash": compute_sha256_prefixed(&new_a)
                        },
                        {
                            "path": "src/b.rs",
                            "oldText": "pub fn b() { /* 1 */ }",
                            "newText": "pub fn b() { /* 2 */ }",
                            "expectedHash": compute_sha256_prefixed(&new_b)
                        }
                    ]
                }
            }),
        })
        .await;
    assert!(!conflict_preview.ok);
    let err = conflict_preview.error.unwrap();
    assert_eq!(err.code, ErrorCode::PatchConflict);
    assert!(err.message.contains("src/a.rs"));
    assert!(err.message.contains("src/b.rs"));

    // Reject unscoped lease.release without paths or ownerSessionId
    let bad_release = server
        .handle_request(RpcRequest {
            v: 1,
            id: "rel-bad".into(),
            method: "lease.release".into(),
            params: json!({ "workspaceId": ws_id }),
        })
        .await;
    assert!(!bad_release.ok);
    assert_eq!(bad_release.error.unwrap().code, ErrorCode::InvalidArgs);

    // Selectively release ONLY src/a.rs owned by sess-a
    let rel_a = server
        .handle_request(RpcRequest {
            v: 1,
            id: "rel-a".into(),
            method: "lease.release".into(),
            params: json!({
                "workspaceId": ws_id,
                "paths": ["src/a.rs"],
                "ownerSessionId": "sess-a"
            }),
        })
        .await;
    assert!(rel_a.ok);
    assert_eq!(rel_a.result.unwrap()["releasedCount"], 1);

    // sess-b can now edit src/a.rs, while src/b.rs remains locked by sess-a
    let edit_b_on_a = server
        .handle_request(RpcRequest {
            v: 1,
            id: "edit-b-a".into(),
            method: "tool.call".into(),
            params: json!({
                "sessionId": "sess-b",
                "workspaceId": ws_id,
                "operationId": "op-b-a",
                "name": "edit_files",
                "args": {
                    "edits": [{
                        "path": "src/a.rs",
                        "oldText": "pub fn a() { /* 1 */ }",
                        "newText": "pub fn a() { /* 2 */ }",
                        "expectedHash": compute_sha256_prefixed(&new_a)
                    }]
                }
            }),
        })
        .await;
    assert!(edit_b_on_a.ok);

    let still_locked_b = server
        .handle_request(RpcRequest {
            v: 1,
            id: "prev-b-locked".into(),
            method: "tool.preview".into(),
            params: json!({
                "sessionId": "sess-b",
                "workspaceId": ws_id,
                "operationId": "op-b-b",
                "name": "edit_files",
                "args": {
                    "edits": [{
                        "path": "src/b.rs",
                        "oldText": "pub fn b() { /* 1 */ }",
                        "newText": "pub fn b() { /* 2 */ }",
                        "expectedHash": compute_sha256_prefixed(&new_b)
                    }]
                }
            }),
        })
        .await;
    assert!(!still_locked_b.ok);
    assert_eq!(still_locked_b.error.unwrap().code, ErrorCode::PatchConflict);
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
        .args(["config", "core.autocrlf", "false"])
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

    // A parent edit or a newly created untracked destination must block the entire merge.
    for conflicting in ["lib.rs", "new_helper.rs"] {
        let target = ws_dir.path().join(conflicting);
        std::fs::write(&target, "parent changes").unwrap();
        let conflict = server.handle_request(RpcRequest {
            v: 1, id: "wt-conflict".into(), method: "worktree.apply".into(),
            params: json!({"worktreeWorkspaceId":wt_ws_id}),
        }).await;
        assert_eq!(conflict.error.unwrap().code.as_str(), "FILE_CHANGED");
        assert_eq!(std::fs::read(&target).unwrap(), b"parent changes");
        if conflicting == "lib.rs" {
            assert!(!ws_dir.path().join("new_helper.rs").exists());
            std::fs::write(target, orig_main).unwrap();
        } else {
            assert_eq!(std::fs::read(ws_dir.path().join("lib.rs")).unwrap(), orig_main);
            std::fs::remove_file(target).unwrap();
        }
    }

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

#[tokio::test]
async fn multiple_host_instances_share_workspaces_json_without_overwriting() {
    let data_dir = TempDir::new().unwrap();
    let ws_a_dir = TempDir::new().unwrap();
    let ws_b_dir = TempDir::new().unwrap();
    std::env::set_var("GCB_ALLOW_EXPLICIT_WORKSPACE_PATH", "1");

    let host_browser_1 = HostServer::new(data_dir.path().to_path_buf()).unwrap();
    let host_browser_2 = HostServer::new(data_dir.path().to_path_buf()).unwrap();

    // Browser 1 authorizes Workspace A
    let pick_a = host_browser_1
        .handle_request(RpcRequest {
            v: 1,
            id: "pick-a".into(),
            method: "workspace.pick".into(),
            params: json!({
                "allowSendToGemini": true,
                "testDirectoryPath": ws_a_dir.path().to_string_lossy()
            }),
        })
        .await;
    assert!(pick_a.ok);
    let ws_a_id = pick_a.result.unwrap()["workspace"]["workspaceId"]
        .as_str()
        .unwrap()
        .to_string();

    // Browser 2 immediately sees Workspace A via reload-on-change
    let list_b2 = host_browser_2
        .handle_request(RpcRequest {
            v: 1,
            id: "list-b2".into(),
            method: "workspace.list".into(),
            params: json!({}),
        })
        .await;
    let ids_b2: Vec<String> = list_b2.result.unwrap()["workspaces"]
        .as_array()
        .unwrap()
        .iter()
        .map(|w| w["workspaceId"].as_str().unwrap().to_string())
        .collect();
    assert_eq!(ids_b2, vec![ws_a_id.clone()]);

    // Browser 2 authorizes Workspace B without wiping Workspace A
    let pick_b = host_browser_2
        .handle_request(RpcRequest {
            v: 1,
            id: "pick-b".into(),
            method: "workspace.pick".into(),
            params: json!({
                "allowSendToGemini": true,
                "testDirectoryPath": ws_b_dir.path().to_string_lossy()
            }),
        })
        .await;
    assert!(pick_b.ok);
    let ws_b_id = pick_b.result.unwrap()["workspace"]["workspaceId"]
        .as_str()
        .unwrap()
        .to_string();

    // Browser 1 now sees BOTH A and B
    let list_b1 = host_browser_1
        .handle_request(RpcRequest {
            v: 1,
            id: "list-b1".into(),
            method: "workspace.list".into(),
            params: json!({}),
        })
        .await;
    let ids_b1: Vec<String> = list_b1.result.unwrap()["workspaces"]
        .as_array()
        .unwrap()
        .iter()
        .map(|w| w["workspaceId"].as_str().unwrap().to_string())
        .collect();
    assert_eq!(ids_b1.len(), 2);
    assert!(ids_b1.contains(&ws_a_id));
    assert!(ids_b1.contains(&ws_b_id));

    // Browser 2 revokes Workspace A -> Browser 1 immediately rejects binding A
    let revoke_a = host_browser_2
        .handle_request(RpcRequest {
            v: 1,
            id: "rev-a".into(),
            method: "workspace.revoke".into(),
            params: json!({ "workspaceId": ws_a_id }),
        })
        .await;
    assert!(revoke_a.ok);

    let bind_revoked = host_browser_1
        .handle_request(RpcRequest {
            v: 1,
            id: "bind-rev".into(),
            method: "session.bind".into(),
            params: json!({
                "sessionId": "s-after-revoke",
                "workspaceId": ws_a_id,
                "mode": "ask"
            }),
        })
        .await;
    assert!(!bind_revoked.ok);
}

#[test]
fn journal_recovery_and_clear_preserve_other_live_host_operations() {
    use gcb_host::journal::{OperationJournal, OperationState};
    use std::collections::HashMap;

    let data_dir = TempDir::new().unwrap();
    let live_pid = std::process::id();
    let peer_pid = live_pid.wrapping_add(1).max(1);
    let dead_pid = u32::MAX - 3;

    // Live host records a STARTED operation
    let mut j_live = OperationJournal::load_with_pid(data_dir.path(), live_pid).unwrap();
    j_live
        .record_prepared("op-live", "s-live", "ws-1", "edit_files", "sha256:aaa", HashMap::new())
        .unwrap();
    j_live.record_started("op-live").unwrap();

    // Dead crashed host left a STARTED operation behind
    let mut j_dead = OperationJournal::load_with_pid(data_dir.path(), dead_pid).unwrap();
    j_dead
        .record_prepared("op-dead", "s-dead", "ws-1", "run_command", "sha256:bbb", HashMap::new())
        .unwrap();
    j_dead.record_started("op-dead").unwrap();

    // A second concurrent browser host starts up: must keep `op-live` STARTED and mark `op-dead` UNKNOWN
    let mut j_peer = OperationJournal::load_with_pid(data_dir.path(), peer_pid).unwrap();
    assert_eq!(j_peer.get("op-live").unwrap().state, OperationState::Started);
    assert_eq!(j_peer.get("op-dead").unwrap().state, OperationState::Unknown);

    // Clearing completed logs in peer browser must preserve `op-live` owned by the live host PID
    let removed = j_peer.clear_completed(&[]).unwrap();
    assert_eq!(removed, 1);
    assert!(j_peer.get("op-live").is_some());
    assert!(j_peer.get("op-dead").is_none());
}

#[tokio::test]
async fn session_close_rejects_tools_with_non_retryable_session_mismatch_until_rebound_and_describes_flow_tools() {
    let data_dir = TempDir::new().unwrap();
    let ws_dir = TempDir::new().unwrap();
    std::env::set_var("GCB_ALLOW_EXPLICIT_WORKSPACE_PATH", "1");
    std::fs::write(ws_dir.path().join("README.md"), "# FlowStudio\n").unwrap();

    let server = HostServer::new(data_dir.path().to_path_buf()).unwrap();

    // 1. Verify Host `tool.describe` exposes all 5 built-in Flow tools
    let desc = server
        .handle_request(RpcRequest {
            v: 1,
            id: "desc-1".into(),
            method: "tool.describe".into(),
            params: json!({}),
        })
        .await;
    assert!(desc.ok);
    let described_names: Vec<String> = desc.result.unwrap()["tools"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|t| t.get("name").and_then(|v| v.as_str()).map(str::to_string))
        .collect();
    for flow_tool in [
        "flow_inspect",
        "flow_init_project",
        "flow_batch_run",
        "flow_get_status",
        "flow_assemble_video",
    ] {
        assert!(
            described_names.iter().any(|n| n == flow_tool),
            "Host tool.describe missing {flow_tool}"
        );
    }

    // 2. Authorize workspace & bind session
    let picked = server
        .handle_request(RpcRequest {
            v: 1,
            id: "pick-1".into(),
            method: "workspace.pick".into(),
            params: json!({
                "allowSendToGemini": true,
                "testDirectoryPath": ws_dir.path().to_string_lossy()
            }),
        })
        .await;
    assert!(picked.ok, "workspace.pick failed: {:?}", picked.error);
    let ws_id = picked.result.unwrap()["workspace"]["workspaceId"]
        .as_str()
        .unwrap()
        .to_string();

    let bind1 = server
        .handle_request(RpcRequest {
            v: 1,
            id: "bind-1".into(),
            method: "session.bind".into(),
            params: json!({
                "sessionId": "s-rebind-check",
                "workspaceId": ws_id,
                "mode": "agent"
            }),
        })
        .await;
    assert!(bind1.ok);

    // 3. Initial list_files succeeds while bound
    let ok_list = server
        .handle_request(RpcRequest {
            v: 1,
            id: "list-ok-1".into(),
            method: "tool.call".into(),
            params: json!({
                "sessionId": "s-rebind-check",
                "workspaceId": ws_id,
                "operationId": "op-list-1",
                "name": "list_files",
                "args": {}
            }),
        })
        .await;
    assert!(ok_list.ok);

    // 4. Close session (mirrors Extension `stop()` calling `host.closeSession`)
    let closed = server
        .handle_request(RpcRequest {
            v: 1,
            id: "close-1".into(),
            method: "session.close".into(),
            params: json!({ "sessionId": "s-rebind-check" }),
        })
        .await;
    assert!(closed.ok);

    // 5. Without rebinding, read-only & mutating tools all return SESSION_MISMATCH (retryable=false)
    for (req_id, method, tool_name, args) in [
        ("u-1", "tool.call", "list_files", json!({})),
        ("u-2", "tool.call", "read_files", json!({ "files": [{ "path": "README.md" }] })),
        ("u-3", "tool.call", "lesson_search", json!({ "query": "flow" })),
        ("u-4", "tool.preview", "run_command", json!({ "program": "git", "args": ["status"] })),
    ] {
        let resp = server
            .handle_request(RpcRequest {
                v: 1,
                id: req_id.into(),
                method: method.into(),
                params: json!({
                    "sessionId": "s-rebind-check",
                    "workspaceId": ws_id,
                    "operationId": format!("op-{req_id}"),
                    "name": tool_name,
                    "args": args
                }),
            })
            .await;
        assert!(!resp.ok, "{tool_name} should fail after session.close");
        let err = resp.error.unwrap();
        assert_eq!(err.code, ErrorCode::SessionMismatch);
        assert!(!err.retryable);
        assert!(err.message.contains("is not bound"));
    }

    // 6. Re-binding the exact same sessionId restores tool execution cleanly
    let bind2 = server
        .handle_request(RpcRequest {
            v: 1,
            id: "bind-2".into(),
            method: "session.bind".into(),
            params: json!({
                "sessionId": "s-rebind-check",
                "workspaceId": ws_id,
                "mode": "agent",
                "includeBootstrap": false
            }),
        })
        .await;
    assert!(bind2.ok);

    let ok_list_after = server
        .handle_request(RpcRequest {
            v: 1,
            id: "list-ok-2".into(),
            method: "tool.call".into(),
            params: json!({
                "sessionId": "s-rebind-check",
                "workspaceId": ws_id,
                "operationId": "op-list-2",
                "name": "list_files",
                "args": {}
            }),
        })
        .await;
    assert!(ok_list_after.ok);
}
