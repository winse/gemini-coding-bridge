use gcb_host::error::ErrorCode;
use gcb_host::jobs::{
    parse_and_validate_command_with_policy, CommandTimeoutPolicy, DEFAULT_COMMAND_TIMEOUT_MS,
    DEFAULT_UI_WAIT_THRESHOLD_MS,
};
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

#[tokio::test]
async fn background_jobs_have_no_timeout_limit_while_sync_and_verify_timeouts_still_work() {
    let data_dir = TempDir::new().unwrap();
    let ws_dir = TempDir::new().unwrap();
    std::env::set_var("GCB_ALLOW_EXPLICIT_WORKSPACE_PATH", "1");
    let canonical_ws = std::fs::canonicalize(ws_dir.path()).unwrap();

    // 1. Policy parsing unit checks
    let bg_default = parse_and_validate_command_with_policy(
        &canonical_ws,
        &json!({ "program": "sh", "args": ["-c", "echo hi"] }),
        DEFAULT_UI_WAIT_THRESHOLD_MS,
        CommandTimeoutPolicy::UnlimitedBackground,
    )
    .unwrap();
    assert_eq!(bg_default.timeout_ms, None);

    let bg_with_timeout = parse_and_validate_command_with_policy(
        &canonical_ws,
        &json!({ "program": "sh", "args": ["-c", "echo hi"], "timeoutMs": 3_600_000 }),
        DEFAULT_UI_WAIT_THRESHOLD_MS,
        CommandTimeoutPolicy::UnlimitedBackground,
    )
    .unwrap();
    assert_eq!(bg_with_timeout.timeout_ms, None);

    let rc_default = parse_and_validate_command_with_policy(
        &canonical_ws,
        &json!({ "program": "sh", "args": ["-c", "echo hi"] }),
        DEFAULT_UI_WAIT_THRESHOLD_MS,
        CommandTimeoutPolicy::SyncOptionalUnlimitedBackground,
    )
    .unwrap();
    assert_eq!(rc_default.timeout_ms, None);

    let rc_over_wait = parse_and_validate_command_with_policy(
        &canonical_ws,
        &json!({ "program": "sh", "args": ["-c", "echo hi"], "timeoutMs": 86_400_000 }),
        DEFAULT_UI_WAIT_THRESHOLD_MS,
        CommandTimeoutPolicy::SyncOptionalUnlimitedBackground,
    )
    .unwrap();
    assert_eq!(rc_over_wait.timeout_ms, None);

    let rc_sync_timeout = parse_and_validate_command_with_policy(
        &canonical_ws,
        &json!({ "program": "sh", "args": ["-c", "echo hi"], "timeoutMs": 2_000 }),
        DEFAULT_UI_WAIT_THRESHOLD_MS,
        CommandTimeoutPolicy::SyncOptionalUnlimitedBackground,
    )
    .unwrap();
    assert_eq!(rc_sync_timeout.timeout_ms, Some(2_000));

    let verify_default = parse_and_validate_command_with_policy(
        &canonical_ws,
        &json!({ "program": "sh", "args": ["-c", "echo hi"] }),
        DEFAULT_UI_WAIT_THRESHOLD_MS,
        CommandTimeoutPolicy::Bounded {
            default_ms: DEFAULT_COMMAND_TIMEOUT_MS,
            max_ms: 300_000,
        },
    )
    .unwrap();
    assert_eq!(verify_default.timeout_ms, Some(DEFAULT_COMMAND_TIMEOUT_MS));

    let verify_capped = parse_and_validate_command_with_policy(
        &canonical_ws,
        &json!({ "program": "sh", "args": ["-c", "echo hi"], "timeoutMs": 900_000 }),
        DEFAULT_UI_WAIT_THRESHOLD_MS,
        CommandTimeoutPolicy::Bounded {
            default_ms: DEFAULT_COMMAND_TIMEOUT_MS,
            max_ms: 300_000,
        },
    )
    .unwrap();
    assert_eq!(verify_capped.timeout_ms, Some(300_000));

    // 2. Live RPC checks: start_job never times out even if timeoutMs is passed
    let server = HostServer::new(data_dir.path().to_path_buf()).unwrap();
    let pick = server
        .handle_request(RpcRequest {
            v: 1,
            id: "pick-unlim".into(),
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
            id: "bind-unlim".into(),
            method: "session.bind".into(),
            params: json!({"sessionId": "s-unlim", "workspaceId": ws_id, "mode": "edit"}),
        })
        .await;

    let bg_args = json!({
        "program": "sh",
        "args": ["-c", "sleep 1.0 && echo SURVIVED_PAST_TIMEOUT"],
        "timeoutMs": 500
    });
    let preview = server
        .handle_request(RpcRequest {
            v: 1,
            id: "prev-bg".into(),
            method: "tool.preview".into(),
            params: json!({
                "sessionId": "s-unlim",
                "workspaceId": ws_id,
                "operationId": "op-bg-unlim",
                "name": "start_job",
                "args": bg_args
            }),
        })
        .await;
    assert!(preview.ok);
    assert!(preview.result.unwrap()["timeoutMs"].is_null());

    let app_bg = server
        .handle_request(RpcRequest {
            v: 1,
            id: "app-bg".into(),
            method: "tool.approve".into(),
            params: json!({
                "sessionId": "s-unlim",
                "workspaceId": ws_id,
                "operationId": "op-bg-unlim",
                "name": "start_job",
                "args": bg_args
            }),
        })
        .await;
    let app_bg_id = app_bg.result.unwrap()["approvalId"]
        .as_str()
        .unwrap()
        .to_string();

    let started = server
        .handle_request(RpcRequest {
            v: 1,
            id: "call-bg".into(),
            method: "tool.call".into(),
            params: json!({
                "sessionId": "s-unlim",
                "workspaceId": ws_id,
                "operationId": "op-bg-unlim",
                "name": "start_job",
                "args": bg_args,
                "approvalId": app_bg_id
            }),
        })
        .await;
    assert!(started.ok);
    let bg_job_id = started.result.unwrap()["jobId"]
        .as_str()
        .unwrap()
        .to_string();

    let mut final_poll = json!({});
    let mut out_cur = 0u64;
    let mut err_cur = 0u64;
    let poll_deadline = std::time::Instant::now() + std::time::Duration::from_secs(8);
    let mut idx = 0usize;
    while std::time::Instant::now() < poll_deadline {
        idx += 1;
        let p = server
            .handle_request(RpcRequest {
                v: 1,
                id: format!("poll-bg-{idx}"),
                method: "job.poll".into(),
                params: json!({
                    "sessionId": "s-unlim",
                    "workspaceId": ws_id,
                    "jobId": bg_job_id,
                    "stdoutCursor": out_cur,
                    "stderrCursor": err_cur,
                    "waitMs": 250
                }),
            })
            .await;
        assert!(p.ok);
        let val = p.result.unwrap();
        out_cur = val["stdoutCursor"].as_u64().unwrap_or(out_cur);
        err_cur = val["stderrCursor"].as_u64().unwrap_or(err_cur);
        if val["running"] == false {
            final_poll = val;
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    assert_eq!(final_poll["running"], false);
    assert_eq!(final_poll["exitCode"], 0);
    assert_eq!(final_poll["timedOut"], false);
    assert!(final_poll["finalStdout"]
        .as_str()
        .unwrap_or("")
        .contains("SURVIVED_PAST_TIMEOUT"));

    // 3. run_command promoted to background also survives past timeoutMs
    let promo_args = json!({
        "program": "sh",
        "args": ["-c", "sleep 0.9 && echo BG_PROMOTED_SURVIVED"],
        "waitMs": 150,
        "timeoutMs": 500
    });
    let app_promo = server
        .handle_request(RpcRequest {
            v: 1,
            id: "app-promo".into(),
            method: "tool.approve".into(),
            params: json!({
                "sessionId": "s-unlim",
                "workspaceId": ws_id,
                "operationId": "op-promo-unlim",
                "name": "run_command",
                "args": promo_args
            }),
        })
        .await;
    let app_promo_id = app_promo.result.unwrap()["approvalId"]
        .as_str()
        .unwrap()
        .to_string();

    let promo = server
        .handle_request(RpcRequest {
            v: 1,
            id: "call-promo".into(),
            method: "tool.call".into(),
            params: json!({
                "sessionId": "s-unlim",
                "workspaceId": ws_id,
                "operationId": "op-promo-unlim",
                "name": "run_command",
                "args": promo_args,
                "approvalId": app_promo_id
            }),
        })
        .await;
    assert!(promo.ok);
    let promo_res = promo.result.unwrap();
    assert_eq!(promo_res["running"], true);
    assert_eq!(promo_res["promotedToBackground"], true);
    let promo_job_id = promo_res["jobId"].as_str().unwrap().to_string();

    let mut promo_final = json!({});
    let mut promo_out_cur = promo_res["stdoutCursor"].as_u64().unwrap_or(0);
    let mut promo_err_cur = promo_res["stderrCursor"].as_u64().unwrap_or(0);
    let promo_deadline = std::time::Instant::now() + std::time::Duration::from_secs(8);
    let mut pidx = 0usize;
    while std::time::Instant::now() < promo_deadline {
        pidx += 1;
        let p = server
            .handle_request(RpcRequest {
                v: 1,
                id: format!("poll-promo-{pidx}"),
                method: "job.poll".into(),
                params: json!({
                    "sessionId": "s-unlim",
                    "workspaceId": ws_id,
                    "jobId": promo_job_id,
                    "stdoutCursor": promo_out_cur,
                    "stderrCursor": promo_err_cur,
                    "waitMs": 250
                }),
            })
            .await;
        assert!(p.ok);
        let val = p.result.unwrap();
        promo_out_cur = val["stdoutCursor"].as_u64().unwrap_or(promo_out_cur);
        promo_err_cur = val["stderrCursor"].as_u64().unwrap_or(promo_err_cur);
        if val["running"] == false {
            promo_final = val;
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    assert_eq!(promo_final["running"], false);
    assert_eq!(promo_final["exitCode"], 0);
    assert_eq!(promo_final["timedOut"], false);
    assert!(promo_final["finalStdout"]
        .as_str()
        .unwrap_or("")
        .contains("BG_PROMOTED_SURVIVED"));

    // 4. Synchronous run_command with explicit timeoutMs <= waitMs still times out cleanly
    let sync_timeout_args = json!({
        "program": "sh",
        "args": ["-c", "sleep 10"],
        "waitMs": 5000,
        "timeoutMs": 500
    });
    let app_sync = server
        .handle_request(RpcRequest {
            v: 1,
            id: "app-sync-to".into(),
            method: "tool.approve".into(),
            params: json!({
                "sessionId": "s-unlim",
                "workspaceId": ws_id,
                "operationId": "op-sync-to",
                "name": "run_command",
                "args": sync_timeout_args
            }),
        })
        .await;
    let app_sync_id = app_sync.result.unwrap()["approvalId"]
        .as_str()
        .unwrap()
        .to_string();

    let sync_res = server
        .handle_request(RpcRequest {
            v: 1,
            id: "call-sync-to".into(),
            method: "tool.call".into(),
            params: json!({
                "sessionId": "s-unlim",
                "workspaceId": ws_id,
                "operationId": "op-sync-to",
                "name": "run_command",
                "args": sync_timeout_args,
                "approvalId": app_sync_id
            }),
        })
        .await;
    assert!(sync_res.ok);
    let sync_val = sync_res.result.unwrap();
    assert_eq!(sync_val["running"], false);
    assert_eq!(sync_val["timedOut"], true);
    assert_eq!(sync_val["exitCode"], -1);
}

#[tokio::test]
async fn job_poll_exposes_live_telemetry_and_exits_cleanly_despite_inherited_grandchild_pipes() {
    let data_dir = TempDir::new().unwrap();
    let ws_dir = TempDir::new().unwrap();
    std::env::set_var("GCB_ALLOW_EXPLICIT_WORKSPACE_PATH", "1");

    let server = HostServer::new(data_dir.path().to_path_buf()).unwrap();
    let pick = server
        .handle_request(RpcRequest {
            v: 1,
            id: "pick-telem".into(),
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
            id: "bind-telem".into(),
            method: "session.bind".into(),
            params: json!({"sessionId": "s-telem", "workspaceId": ws_id, "mode": "edit"}),
        })
        .await;

    // 1. Verify start_job + poll_job expose pid, totalStdoutBytes, totalStderrBytes, lastOutputAgeMs
    let bg_args = json!({
        "program": "sh",
        "args": ["-c", "echo TELEMETRY_LINE_1; sleep 0.6; echo TELEMETRY_LINE_2"]
    });
    let app = server
        .handle_request(RpcRequest {
            v: 1,
            id: "app-telem".into(),
            method: "tool.approve".into(),
            params: json!({
                "sessionId": "s-telem",
                "workspaceId": ws_id,
                "operationId": "op-telem",
                "name": "start_job",
                "args": bg_args
            }),
        })
        .await;
    let app_id = app.result.unwrap()["approvalId"].as_str().unwrap().to_string();

    let started = server
        .handle_request(RpcRequest {
            v: 1,
            id: "start-telem".into(),
            method: "tool.call".into(),
            params: json!({
                "sessionId": "s-telem",
                "workspaceId": ws_id,
                "operationId": "op-telem",
                "name": "start_job",
                "args": bg_args,
                "approvalId": app_id
            }),
        })
        .await;
    assert!(started.ok);
    let started_val = started.result.unwrap();
    assert!(started_val["pid"].as_u64().unwrap_or(0) > 0);
    let job_id = started_val["jobId"].as_str().unwrap().to_string();

    let mut out_cur = 0u64;
    let mut err_cur = 0u64;
    let mut saw_bytes = false;
    let mut final_val = json!({});
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(8);
    let mut seq = 0usize;
    while std::time::Instant::now() < deadline {
        seq += 1;
        let p = server
            .handle_request(RpcRequest {
                v: 1,
                id: format!("poll-telem-{seq}"),
                method: "job.poll".into(),
                params: json!({
                    "sessionId": "s-telem",
                    "workspaceId": ws_id,
                    "jobId": job_id,
                    "stdoutCursor": out_cur,
                    "stderrCursor": err_cur,
                    "waitMs": 200
                }),
            })
            .await;
        assert!(p.ok);
        let val = p.result.unwrap();
        assert!(val["pid"].as_u64().unwrap_or(0) > 0);
        if val["totalStdoutBytes"].as_u64().unwrap_or(0) > 0 {
            saw_bytes = true;
            assert!(val["lastOutputAgeMs"].is_u64());
        }
        out_cur = val["stdoutCursor"].as_u64().unwrap_or(out_cur);
        err_cur = val["stderrCursor"].as_u64().unwrap_or(err_cur);
        if val["running"] == false {
            final_val = val;
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(40)).await;
    }
    assert!(saw_bytes);
    assert_eq!(final_val["running"], false);
    assert_eq!(final_val["exitCode"], 0);
    assert!(final_val["finalStdout"]
        .as_str()
        .unwrap_or("")
        .contains("TELEMETRY_LINE_2"));

    // 2. Verify a command that spawns a long-sleeping grandchild inheriting stdout/stderr
    // still exits cleanly within the pipe-drain grace period (no infinite hang!)
    let leak_args = json!({
        "program": "sh",
        "args": ["-c", "echo PARENT_EXITED_OK; (sleep 12) &"],
        "waitMs": 5000
    });
    let app_leak = server
        .handle_request(RpcRequest {
            v: 1,
            id: "app-leak".into(),
            method: "tool.approve".into(),
            params: json!({
                "sessionId": "s-telem",
                "workspaceId": ws_id,
                "operationId": "op-leak",
                "name": "run_command",
                "args": leak_args
            }),
        })
        .await;
    let app_leak_id = app_leak.result.unwrap()["approvalId"]
        .as_str()
        .unwrap()
        .to_string();

    let t0 = std::time::Instant::now();
    let leak_res = server
        .handle_request(RpcRequest {
            v: 1,
            id: "call-leak".into(),
            method: "tool.call".into(),
            params: json!({
                "sessionId": "s-telem",
                "workspaceId": ws_id,
                "operationId": "op-leak",
                "name": "run_command",
                "args": leak_args,
                "approvalId": app_leak_id
            }),
        })
        .await;
    assert!(leak_res.ok);
    let leak_val = leak_res.result.unwrap();
    assert_eq!(leak_val["running"], false);
    assert_eq!(leak_val["exitCode"], 0);
    assert!(leak_val["stdout"]
        .as_str()
        .unwrap_or("")
        .contains("PARENT_EXITED_OK"));
    assert!(
        t0.elapsed() < std::time::Duration::from_secs(7),
        "Expected parent exit not to hang waiting for 12s grandchild pipe"
    );
}
