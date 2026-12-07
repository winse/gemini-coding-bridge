use gcb_host::error::ErrorCode;
use gcb_host::journal::{OperationJournal, OperationState};
use gcb_host::rpc::HostServer;
use gcb_host::transport::RpcRequest;
use serde_json::json;
use std::collections::HashMap;
use tempfile::TempDir;

#[cfg(unix)]
fn is_non_zombie_process_running(pid: i32) -> bool {
    let signal_ok = unsafe { libc::kill(pid, 0) == 0 };
    if !signal_ok {
        return false;
    }
    if let Ok(stat) = std::fs::read_to_string(format!("/proc/{pid}/stat")) {
        if let Some(close_paren) = stat.rfind(')') {
            let rest = stat[close_paren + 1..].trim_start();
            if rest.starts_with('Z') || rest.starts_with('X') {
                return false;
            }
        }
    }
    true
}

#[tokio::test]
async fn enforces_three_tier_permissions_single_use_approvals_and_sensitive_filters() {
    let data_dir = TempDir::new().unwrap();
    let ws_dir = TempDir::new().unwrap();
    std::env::set_var("GCB_ALLOW_EXPLICIT_WORKSPACE_PATH", "1");

    std::fs::write(ws_dir.path().join(".env"), "DB_PASSWORD=supersecret\n").unwrap();
    std::fs::write(ws_dir.path().join("server.key"), "secret-key").unwrap();
    let fake_gh_token = format!("ghp_{}", "A1b2C3d4E5f6".repeat(3));
    std::fs::write(
        ws_dir.path().join("config.txt"),
        format!("token = {fake_gh_token}\n"),
    )
    .unwrap();
    std::fs::write(ws_dir.path().join("hello.txt"), "hello world\n").unwrap();

    let server = HostServer::new(data_dir.path().to_path_buf()).unwrap();
    let pick = server
        .handle_request(RpcRequest {
            v: 1,
            id: "1".into(),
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

    // 1. Ask mode forbids write_file & run_command
    server
        .handle_request(RpcRequest {
            v: 1,
            id: "bind-ask".into(),
            method: "session.bind".into(),
            params: json!({"sessionId": "s-ask", "workspaceId": ws_id, "mode": "ask"}),
        })
        .await;

    let ask_write = server
        .handle_request(RpcRequest {
            v: 1,
            id: "w1".into(),
            method: "tool.call".into(),
            params: json!({
                "sessionId": "s-ask",
                "workspaceId": ws_id,
                "operationId": "op-ask-w",
                "name": "write_file",
                "args": {"path": "new.txt", "content": "hi"}
            }),
        })
        .await;
    assert!(!ask_write.ok);
    assert_eq!(ask_write.error.unwrap().code, ErrorCode::PermissionDenied);

    // 2. Sensitive file (.env & embedded token) blocked even for read_files
    for (idx, blocked_file) in [".env", "server.key", "config.txt"].iter().enumerate() {
        let res = server
            .handle_request(RpcRequest {
                v: 1,
                id: format!("sens-{idx}"),
                method: "tool.call".into(),
                params: json!({
                    "sessionId": "s-ask",
                    "workspaceId": ws_id,
                    "operationId": format!("op-sens-{idx}"),
                    "name": "read_files",
                    "args": {"files": [{"path": blocked_file}]}
                }),
            })
            .await;
        assert!(!res.ok, "Expected {blocked_file} to be blocked");
        assert_eq!(res.error.unwrap().code, ErrorCode::SensitiveFile);
    }

    // 3. Edit mode requires single-use, non-expired approval matching exact args
    server
        .handle_request(RpcRequest {
            v: 1,
            id: "bind-edit".into(),
            method: "session.bind".into(),
            params: json!({"sessionId": "s-edit", "workspaceId": ws_id, "mode": "edit"}),
        })
        .await;

    let unapproved = server
        .handle_request(RpcRequest {
            v: 1,
            id: "unapp".into(),
            method: "tool.call".into(),
            params: json!({
                "sessionId": "s-edit",
                "workspaceId": ws_id,
                "operationId": "op-w-1",
                "name": "write_file",
                "args": {"path": "created.txt", "content": "v1"}
            }),
        })
        .await;
    assert!(!unapproved.ok);
    assert_eq!(unapproved.error.unwrap().code, ErrorCode::ApprovalRequired);

    // Expired approval (ttlMs = 0) rejected
    let exp_grant = server
        .handle_request(RpcRequest {
            v: 1,
            id: "app-exp".into(),
            method: "tool.approve".into(),
            params: json!({
                "sessionId": "s-edit",
                "workspaceId": ws_id,
                "operationId": "op-w-exp",
                "name": "write_file",
                "args": {"path": "created.txt", "content": "v1"},
                "ttlMs": 0
            }),
        })
        .await;
    tokio::time::sleep(std::time::Duration::from_millis(5)).await;
    let exp_id = exp_grant.result.unwrap()["approvalId"]
        .as_str()
        .unwrap()
        .to_string();
    let expired_call = server
        .handle_request(RpcRequest {
            v: 1,
            id: "call-exp".into(),
            method: "tool.call".into(),
            params: json!({
                "sessionId": "s-edit",
                "workspaceId": ws_id,
                "operationId": "op-w-exp",
                "name": "write_file",
                "args": {"path": "created.txt", "content": "v1"},
                "approvalId": exp_id
            }),
        })
        .await;
    assert!(!expired_call.ok);
    assert_eq!(expired_call.error.unwrap().code, ErrorCode::PermissionDenied);

    // Valid approval succeeds once and cannot be reused for another operationId
    let ok_grant = server
        .handle_request(RpcRequest {
            v: 1,
            id: "app-ok".into(),
            method: "tool.approve".into(),
            params: json!({
                "sessionId": "s-edit",
                "workspaceId": ws_id,
                "operationId": "op-w-ok",
                "name": "write_file",
                "args": {"path": "created.txt", "content": "v1"}
            }),
        })
        .await;
    let ok_id = ok_grant.result.unwrap()["approvalId"]
        .as_str()
        .unwrap()
        .to_string();

    let first_exec = server
        .handle_request(RpcRequest {
            v: 1,
            id: "exec-1".into(),
            method: "tool.call".into(),
            params: json!({
                "sessionId": "s-edit",
                "workspaceId": ws_id,
                "operationId": "op-w-ok",
                "name": "write_file",
                "args": {"path": "created.txt", "content": "v1"},
                "approvalId": ok_id
            }),
        })
        .await;
    assert!(first_exec.ok);

    // Reusing same consumed approvalId on a new operation MUST fail
    let replay_approval = server
        .handle_request(RpcRequest {
            v: 1,
            id: "exec-2".into(),
            method: "tool.call".into(),
            params: json!({
                "sessionId": "s-edit",
                "workspaceId": ws_id,
                "operationId": "op-w-2",
                "name": "write_file",
                "args": {"path": "created2.txt", "content": "v1"},
                "approvalId": ok_id
            }),
        })
        .await;
    assert!(!replay_approval.ok);
    assert_eq!(
        replay_approval.error.unwrap().code,
        ErrorCode::PermissionDenied
    );
}

#[tokio::test]
async fn shell_jobs_support_chinese_output_secret_redaction_long_poll_stop_and_crash_journal() {
    let data_dir = TempDir::new().unwrap();
    let ws_dir = TempDir::new().unwrap();
    std::env::set_var("GCB_ALLOW_EXPLICIT_WORKSPACE_PATH", "1");

    {
        let mut crashed_journal = OperationJournal::load(data_dir.path()).unwrap();
        crashed_journal
            .record_prepared(
                "op-crashed-shell",
                "s-jobs",
                "ws-any",
                "run_command",
                "sha256:abc",
                HashMap::new(),
            )
            .unwrap();
        crashed_journal.record_started("op-crashed-shell").unwrap();
    }

    let server = HostServer::new(data_dir.path().to_path_buf()).unwrap();

    let crashed_status = server
        .handle_request(RpcRequest {
            v: 1,
            id: "st-1".into(),
            method: "operation.status".into(),
            params: json!({"operationId": "op-crashed-shell"}),
        })
        .await;
    assert!(crashed_status.ok);
    assert_eq!(
        crashed_status.result.unwrap()["state"],
        serde_json::to_value(OperationState::Unknown).unwrap()
    );

    let pick = server
        .handle_request(RpcRequest {
            v: 1,
            id: "1".into(),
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
            id: "bind".into(),
            method: "session.bind".into(),
            params: json!({"sessionId": "s-jobs", "workspaceId": ws_id, "mode": "edit"}),
        })
        .await;

    // 1. Run UTF-8 Chinese output + secret redaction + non-zero exit code
    let fake_token = format!("ghp_{}", "Z9y8X7w6V5u4".repeat(3));
    let cmd_args = json!({
        "program": "sh",
        "args": ["-c", format!("printf '编译失败：测试中文输出 token={fake_token}\\n' && exit 7")]
    });
    let app = server
        .handle_request(RpcRequest {
            v: 1,
            id: "app-1".into(),
            method: "tool.approve".into(),
            params: json!({
                "sessionId": "s-jobs",
                "workspaceId": ws_id,
                "operationId": "op-cn-1",
                "name": "run_command",
                "args": cmd_args
            }),
        })
        .await;
    let app_id = app.result.unwrap()["approvalId"].as_str().unwrap().to_string();

    let exec = server
        .handle_request(RpcRequest {
            v: 1,
            id: "exec-cn".into(),
            method: "tool.call".into(),
            params: json!({
                "sessionId": "s-jobs",
                "workspaceId": ws_id,
                "operationId": "op-cn-1",
                "name": "run_command",
                "args": cmd_args,
                "approvalId": app_id
            }),
        })
        .await;
    assert!(exec.ok);
    let res = exec.result.unwrap();
    assert_eq!(res["exitCode"], 7);
    assert_eq!(res["redacted"], true);
    let stdout = res["stdout"].as_str().unwrap();
    assert!(stdout.contains("编译失败：测试中文输出"));
    assert!(stdout.contains("[REDACTED_GITHUB_TOKEN]"));
    assert!(!stdout.contains(&fake_token));

    // 2. Long-running job with child process tree -> poll incremental output -> stop_job cleans tree
    let pid_file = ws_dir.path().join("grandchild.pid");
    let long_args = json!({
        "program": "sh",
        "args": [
            "-c",
            format!(
                "sleep 60 & echo $! > '{}' && echo 'JOB_READY' && wait",
                pid_file.display()
            )
        ],
        "waitMs": 200,
        "timeoutMs": 60000
    });
    let app_long = server
        .handle_request(RpcRequest {
            v: 1,
            id: "app-long".into(),
            method: "tool.approve".into(),
            params: json!({
                "sessionId": "s-jobs",
                "workspaceId": ws_id,
                "operationId": "op-long-1",
                "name": "run_command",
                "args": long_args
            }),
        })
        .await;
    let app_long_id = app_long.result.unwrap()["approvalId"].as_str().unwrap().to_string();

    let launched = server
        .handle_request(RpcRequest {
            v: 1,
            id: "exec-long".into(),
            method: "tool.call".into(),
            params: json!({
                "sessionId": "s-jobs",
                "workspaceId": ws_id,
                "operationId": "op-long-1",
                "name": "run_command",
                "args": long_args,
                "approvalId": app_long_id
            }),
        })
        .await;
    assert!(launched.ok);
    let launch_res = launched.result.unwrap();
    assert_eq!(launch_res["running"], true);
    let job_id = launch_res["jobId"].as_str().unwrap().to_string();

    tokio::time::sleep(std::time::Duration::from_millis(150)).await;
    let polled = server
        .handle_request(RpcRequest {
            v: 1,
            id: "poll-1".into(),
            method: "job.poll".into(),
            params: json!({
                "sessionId": "s-jobs",
                "workspaceId": ws_id,
                "jobId": job_id,
                "stdoutCursor": 0,
                "stderrCursor": 0,
                "waitMs": 200
            }),
        })
        .await;
    assert!(polled.ok);

    let grandchild_pid: i32 = std::fs::read_to_string(&pid_file)
        .unwrap()
        .trim()
        .parse()
        .unwrap();

    let stopped = server
        .handle_request(RpcRequest {
            v: 1,
            id: "stop-1".into(),
            method: "job.stop".into(),
            params: json!({
                "sessionId": "s-jobs",
                "workspaceId": ws_id,
                "jobId": job_id
            }),
        })
        .await;
    assert!(stopped.ok);
    assert_eq!(stopped.result.unwrap()["stopped"], true);

    tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    #[cfg(unix)]
    {
        assert!(
            !is_non_zombie_process_running(grandchild_pid),
            "Grandchild process should be terminated by process-tree cleanup"
        );
    }
}
