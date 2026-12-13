use gcb_host::mcp_server::LoopbackClientContext;
use gcb_host::rpc::HostServer;
use gcb_host::setup::run_install_agent;
use gcb_host::transport::{OutboundNativeFrame, RpcRequest};
use serde_json::{json, Value};
use std::fs;
use std::path::Path;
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
    assert!(resp.ok, "RPC {method} failed: {:?}", resp.error);
    resp.result.unwrap()
}

#[tokio::test]
async fn mailbox_git_cleanliness_fast_done_return_and_terminal_fallback_persistence() {
    let data_dir = tempdir().unwrap();
    let repo_dir = tempdir().unwrap();

    // Initialize git repository to verify `.gcb-task/.gitignore` prevents `git status` pollution
    assert!(Command::new("git")
        .arg("-C")
        .arg(repo_dir.path())
        .arg("init")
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
            "testDirectoryPath": repo_dir.path().to_string_lossy()
        }),
    )
    .await;

    let (out_tx, mut out_rx) = mpsc::unbounded_channel::<OutboundNativeFrame>();
    server.attach_outbound_sender(out_tx);

    // Case 1: Model writes `result.md` with trailing `DONE` -> returns immediately without waiting for timeout
    let repo_path_1 = repo_dir.path().to_path_buf();
    let worker_1 = tokio::spawn(async move {
        if let Some(OutboundNativeFrame::Command(cmd)) = out_rx.recv().await {
            let result_rel = cmd.params["resultRelPath"].as_str().unwrap();
            let full_result = repo_path_1.join(result_rel);
            tokio::time::sleep(std::time::Duration::from_millis(40)).await;
            fs::write(
                &full_result,
                "### Audit Complete\nAll checks passed.\nDONE\n",
            )
            .unwrap();
        }
        out_rx
    });

    let ctx = LoopbackClientContext::default();
    let res1 = server
        .execute_loopback_mcp_tool_with_context(
            &ctx,
            "gcb_dispatch",
            &json!({
                "workspace_dir": repo_dir.path().to_string_lossy(),
                "brief_text": "# Task 1\nWrite result.md with DONE",
                "mode": "read_only",
                "timeout_sec": 15
            }),
        )
        .await
        .unwrap();

    assert_eq!(res1["result"], "### Audit Complete\nAll checks passed.");

    // Verify `git status --porcelain` is 100% clean (zero untracked `.gcb-task` pollution!)
    let git_status = Command::new("git")
        .arg("-C")
        .arg(repo_dir.path())
        .args(["status", "--porcelain"])
        .output()
        .unwrap();
    assert_eq!(
        String::from_utf8_lossy(&git_status.stdout).trim(),
        "",
        ".gcb-task/.gitignore must keep git status clean"
    );

    // Case 2: Model finishes turn (`dock.task.finish(completed)`) WITHOUT writing `result.md` -> dual-safety fallback seals `result.md`
    let mut out_rx = worker_1.await.unwrap();
    let srv_worker_2 = server.clone();
    let worker_2 = tokio::spawn(async move {
        if let Some(OutboundNativeFrame::Command(cmd)) = out_rx.recv().await {
            let task_id = cmd.params["taskId"].as_str().unwrap().to_string();
            let _ = rpc_ok(
                &srv_worker_2,
                "fin-fallback",
                "dock.task.finish",
                json!({
                    "taskId": task_id,
                    "status": "completed",
                    "finalReply": "Direct model prose answer without writing result.md"
                }),
            )
            .await;
        }
    });

    let res2 = server
        .execute_loopback_mcp_tool_with_context(
            &ctx,
            "gcb_dispatch",
            &json!({
                "workspace_dir": repo_dir.path().to_string_lossy(),
                "brief_text": "# Task 2\nFallback persistence test",
                "mode": "read_only",
                "timeout_sec": 15
            }),
        )
        .await
        .unwrap();

    assert_eq!(
        res2["result"],
        "Direct model prose answer without writing result.md"
    );
    let persisted_file = fs::read_to_string(Path::new(res2["result_path"].as_str().unwrap())).unwrap();
    assert!(persisted_file.ends_with("DONE\n"));

    worker_2.abort();
    server.shutdown().await;
}

#[test]
fn install_agent_merges_configs_with_backups_and_enforces_anti_recursion_skill_path() {
    let fake_home = tempdir().unwrap();
    let install_dir = tempdir().unwrap();
    let fake_exe = install_dir.path().join("gcb-host");
    fs::write(&fake_exe, "binary").unwrap();

    // Seed pre-existing MCP server in Cursor config to verify idempotent non-destructive merge + `.bak`
    let cursor_dir = fake_home.path().join(".cursor");
    fs::create_dir_all(&cursor_dir).unwrap();
    fs::write(
        cursor_dir.join("mcp.json"),
        r#"{"mcpServers":{"existing-db":{"command":"db-mcp","args":[]}}}"#,
    )
    .unwrap();

    let report = run_install_agent(
        "all",
        install_dir.path(),
        Some(&fake_exe),
        Some(fake_home.path()),
        false,
    )
    .unwrap();
    assert!(report.ok);
    assert!(report.skill_written);

    // 1. Skill installed ONLY at `~/.agents/skills/gcb-dock/SKILL.md`, NEVER under `~/.gemini/config/skills/`
    let skill_file = fake_home
        .path()
        .join(".agents/skills/gcb-dock/SKILL.md");
    assert!(skill_file.is_file());
    assert!(!fake_home
        .path()
        .join(".gemini/config/skills/gcb-dock")
        .exists());

    // 2. Cursor config preserved `existing-db`, added `gcb-dock`, and created `mcp.json.bak`
    assert!(cursor_dir.join("mcp.json.bak").is_file());
    let merged_cursor: Value =
        serde_json::from_str(&fs::read_to_string(cursor_dir.join("mcp.json")).unwrap()).unwrap();
    assert!(merged_cursor["mcpServers"]["existing-db"].is_object());
    assert_eq!(
        merged_cursor["mcpServers"]["gcb-dock"]["args"],
        json!(["mcp-stdio"])
    );

    // 3. Antigravity & Codex configs written cleanly
    assert!(fake_home
        .path()
        .join(".gemini/config/mcp_config.json")
        .is_file());
    let codex_toml =
        fs::read_to_string(fake_home.path().join(".codex/config.toml")).unwrap();
    assert!(codex_toml.contains("[mcp_servers.gcb-dock]"));
    assert!(codex_toml.contains("args = [\"mcp-stdio\"]"));
}
