use gcb_host::error::ErrorCode;
use gcb_host::filesystem::safe_path::resolve_workspace_path;
use gcb_host::transport::{
    decode_rpc_request, frame_bytes, read_raw_frame, validate_json_depth, MAX_FRAME_BYTES,
    MAX_JSON_DEPTH,
};
use serde_json::{json, Value};
use std::path::PathBuf;
use std::process::Stdio;
use tempfile::TempDir;
use tokio::io::AsyncWriteExt;
use tokio::process::Command;

#[test]
fn framing_rejects_oversized_invalid_utf8_deep_and_wrong_version() {
    let huge = vec![b' '; MAX_FRAME_BYTES + 1];
    let err = decode_rpc_request(&huge).unwrap_err();
    assert_eq!(err.code, ErrorCode::OutputLimit);

    let bad_utf8 = [0xff, 0xfe, 0xfd];
    let err = decode_rpc_request(&bad_utf8).unwrap_err();
    assert_eq!(err.code, ErrorCode::InvalidProtocol);

    let deep = format!(
        "{}\"x\"{}",
        "[".repeat(MAX_JSON_DEPTH + 2),
        "]".repeat(MAX_JSON_DEPTH + 2)
    );
    let err = validate_json_depth(&deep, MAX_JSON_DEPTH).unwrap_err();
    assert_eq!(err.code, ErrorCode::InvalidProtocol);

    let truncated = br#"{"v":1,"id":"1","method":"hello""#;
    let err = decode_rpc_request(truncated).unwrap_err();
    assert_eq!(err.code, ErrorCode::InvalidProtocol);

    let wrong_ver = br#"{"v":2,"id":"1","method":"hello","params":{}}"#;
    let err = decode_rpc_request(wrong_ver).unwrap_err();
    assert_eq!(err.code, ErrorCode::VersionMismatch);
}

#[test]
fn shared_contract_fixtures_match_rust_definitions() {
    let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let fixture_path = manifest_dir.join("../shared/fixtures/contract-cases.json");
    let raw = std::fs::read_to_string(&fixture_path).expect("read shared contract-cases.json");
    let parsed: Value = serde_json::from_str(&raw).expect("valid fixture JSON");

    assert_eq!(
        parsed["maxFrameBytes"].as_u64(),
        Some(MAX_FRAME_BYTES as u64)
    );
    assert_eq!(parsed["maxJsonDepth"].as_u64(), Some(MAX_JSON_DEPTH as u64));

    let temp = TempDir::new().unwrap();
    let canonical_root = std::fs::canonicalize(temp.path()).unwrap();
    for bad_path in parsed["invalidPaths"].as_array().unwrap() {
        let p = bad_path.as_str().unwrap();
        let res = resolve_workspace_path(&canonical_root, p, false, false, true);
        assert!(res.is_err(), "Expected invalid path '{p}' to be rejected");
        assert_eq!(res.unwrap_err().code, ErrorCode::InvalidPath);
    }
}

#[tokio::test]
async fn binary_stdio_handshake_workspace_pick_and_git_status_e2e() {
    let data_dir = TempDir::new().unwrap();
    let project_dir = TempDir::new().unwrap();

    let init_status = std::process::Command::new("git")
        .args(["init", "-b", "main"])
        .current_dir(project_dir.path())
        .status()
        .expect("git init");
    assert!(init_status.success());
    std::fs::write(project_dir.path().join("README.md"), "# Test Repo\n").unwrap();

    let exe_path = env!("CARGO_BIN_EXE_gcb-host");
    let mut child = Command::new(exe_path)
        .env("GCB_DATA_DIR", data_dir.path())
        .env("GCB_DISABLE_AUTO_DOCK_DAEMON", "1")
        .env("GCB_TEST_PICKER_PATH", project_dir.path())
        .kill_on_drop(true)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn gcb-host");

    let mut stdin = child.stdin.take().unwrap();
    let mut stdout = child.stdout.take().unwrap();

    async fn rpc_call(
        stdin: &mut tokio::process::ChildStdin,
        stdout: &mut tokio::process::ChildStdout,
        req: Value,
    ) -> Value {
        let bytes = serde_json::to_vec(&req).unwrap();
        stdin.write_all(&frame_bytes(&bytes)).await.unwrap();
        stdin.flush().await.unwrap();
        let resp_bytes =
            tokio::time::timeout(std::time::Duration::from_secs(20), read_raw_frame(stdout))
                .await
                .expect("RPC must complete without another native message")
                .expect("valid frame")
                .expect("non-eof");
        serde_json::from_slice(&resp_bytes).unwrap()
    }

    let hello = rpc_call(
        &mut stdin,
        &mut stdout,
        json!({"v": 1, "id": "rpc-1", "method": "hello", "params": {"protocolVersion": 1}}),
    )
    .await;
    assert_eq!(hello["ok"], true);
    assert_eq!(hello["result"]["hostName"], "com.geminicoding.bridge");
    assert_eq!(hello["result"]["protocolVersion"], 1);

    let pick = rpc_call(
        &mut stdin,
        &mut stdout,
        json!({"v": 1, "id": "rpc-2", "method": "workspace.pick", "params": {"allowSendToGemini": true}}),
    )
    .await;
    assert_eq!(pick["ok"], true);
    let ws_id = pick["result"]["workspace"]["workspaceId"]
        .as_str()
        .unwrap()
        .to_string();

    let bind = rpc_call(
        &mut stdin,
        &mut stdout,
        json!({
            "v": 1,
            "id": "rpc-3",
            "method": "session.bind",
            "params": {
                "sessionId": "sess-poc",
                "workspaceId": ws_id,
                "mode": "edit"
            }
        }),
    )
    .await;
    assert_eq!(bind["ok"], true);

    let read_res = rpc_call(
        &mut stdin,
        &mut stdout,
        json!({
            "v": 1,
            "id": "rpc-4",
            "method": "tool.call",
            "params": {
                "sessionId": "sess-poc",
                "workspaceId": ws_id,
                "operationId": "op-read-1",
                "name": "read_files",
                "args": { "files": [{ "path": "README.md" }] }
            }
        }),
    )
    .await;
    assert_eq!(read_res["ok"], true);
    assert_eq!(read_res["result"]["files"][0]["text"], "# Test Repo\n");

    let git_args = json!({"program": "git", "args": ["status", "--short"]});
    let approve = rpc_call(
        &mut stdin,
        &mut stdout,
        json!({
            "v": 1,
            "id": "rpc-5",
            "method": "tool.approve",
            "params": {
                "sessionId": "sess-poc",
                "workspaceId": ws_id,
                "operationId": "op-git-1",
                "name": "run_command",
                "args": git_args
            }
        }),
    )
    .await;
    assert_eq!(approve["ok"], true);
    let approval_id = approve["result"]["approvalId"].as_str().unwrap();

    let git_status = rpc_call(
        &mut stdin,
        &mut stdout,
        json!({
            "v": 1,
            "id": "rpc-6",
            "method": "tool.call",
            "params": {
                "sessionId": "sess-poc",
                "workspaceId": ws_id,
                "operationId": "op-git-1",
                "name": "run_command",
                "args": git_args,
                "approvalId": approval_id
            }
        }),
    )
    .await;
    assert_eq!(git_status["ok"], true);
    assert_eq!(git_status["result"]["exitCode"], 0);
    assert!(git_status["result"]["stdout"]
        .as_str()
        .unwrap()
        .contains("README.md"));

    // Keep the native input pipe open and idle while the host runs Git.
    // A child inheriting this pipe can stall until an unrelated frame arrives.
    let commit = std::process::Command::new("git")
        .args([
            "-c",
            "user.name=Fixture",
            "-c",
            "user.email=fixture@example.invalid",
            "commit",
            "--quiet",
            "--no-gpg-sign",
            "--allow-empty",
            "-m",
            "fixture",
        ])
        .current_dir(project_dir.path())
        .status()
        .unwrap();
    assert!(commit.success());
    let created = rpc_call(
        &mut stdin,
        &mut stdout,
        json!({"v":1, "id":"rpc-7", "method":"worktree.create", "params":{
            "parentWorkspaceId":ws_id, "parentSessionId":"sess-poc", "subagentId":"isolated"
        }}),
    )
    .await;
    assert_eq!(created["ok"], true, "{created}");
    let wt = &created["result"]["worktreeWorkspaceId"];
    let diff = rpc_call(
        &mut stdin,
        &mut stdout,
        json!({"v":1, "id":"rpc-8", "method":"worktree.diff", "params":{"worktreeWorkspaceId":wt}}),
    )
    .await;
    assert_eq!(diff["result"]["diff"], "", "{diff}");
    let removed = rpc_call(
        &mut stdin,
        &mut stdout,
        json!({"v":1, "id":"rpc-9", "method":"worktree.cleanup", "params":{"worktreeWorkspaceId":wt}}),
    )
    .await;
    assert_eq!(removed["result"]["cleaned"], true, "{removed}");

    drop(stdin);
    let status = child.wait().await.unwrap();
    assert!(status.success());
}
