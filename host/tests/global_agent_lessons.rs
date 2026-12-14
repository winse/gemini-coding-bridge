use gcb_host::lessons::{
    init_lessons_store, match_lessons_for_command_failure, mount_antigravity_lessons_plugin,
    GLOBAL_LESSONS_MAX_BYTES,
};
use gcb_host::mcp_server::stdio_proxy::{run_mcp_stdio_proxy_streams, StdioProxyOptions};
use gcb_host::rpc::HostServer;
use gcb_host::transport::RpcRequest;
use gcb_host::workspace::WorkspaceRegistry;
use serde_json::{json, Value};
use std::fs;
use std::io::Cursor;
use std::process::Command;
use tempfile::TempDir;

fn make_req(id: &str, method: &str, params: Value) -> RpcRequest {
    RpcRequest {
        v: 1,
        id: id.to_string(),
        method: method.to_string(),
        params,
    }
}

#[test]
fn init_lessons_store_and_antigravity_plugin_mount_end_to_end() {
    let temp_home = TempDir::new().unwrap();
    let lessons_dir = temp_home.path().join(".gcb").join("lessons");

    let report = init_lessons_store(&lessons_dir, true, true, false).expect("init store");
    assert!(report.ok);
    assert_eq!(report.seeded_items, 3);
    assert!(report.git_initialized);

    let agents_md = fs::read_to_string(lessons_dir.join("AGENTS.md")).expect("read AGENTS.md");
    assert!(agents_md.len() <= GLOBAL_LESSONS_MAX_BYTES);
    assert!(agents_md.contains("二次失败即熔断"));
    assert!(agents_md.contains("[L001]"));
    assert!(agents_md.contains("git-push-safe.ps1"));

    let script =
        fs::read_to_string(lessons_dir.join("scripts").join("git-push-safe.ps1")).unwrap();
    assert!(script.contains("BatchMode=yes"));
    assert!(script.contains("GIT_TERMINAL_PROMPT"));
    assert!(script.contains("ssh.github.com:443"));

    assert!(lessons_dir
        .join("skills")
        .join("record-lesson")
        .join("SKILL.md")
        .is_file());
    assert!(lessons_dir
        .join("items")
        .join("L001-git-push-hang-windows-ssh.md")
        .is_file());

    let mount =
        mount_antigravity_lessons_plugin(&lessons_dir, temp_home.path(), false).expect("mount");
    assert!(mount.ok);

    let plugin_root = temp_home
        .path()
        .join(".gemini")
        .join("config")
        .join("plugins")
        .join("agent-lessons");
    assert!(plugin_root.join("plugin.json").is_file());
    let mounted_rules = fs::read_to_string(plugin_root.join("rules").join("AGENTS.md")).unwrap();
    assert_eq!(mounted_rules, agents_md);
    assert!(plugin_root
        .join("skills")
        .join("record-lesson")
        .join("SKILL.md")
        .is_file());

    // Verify CLI subcommand `gcb-host init-lessons --home-dir <dir>` works cleanly
    let cli_home = TempDir::new().unwrap();
    let exe_path = env!("CARGO_BIN_EXE_gcb-host");
    let out = Command::new(exe_path)
        .args([
            "init-lessons",
            "--home-dir",
            &cli_home.path().to_string_lossy(),
        ])
        .output()
        .expect("run gcb-host init-lessons");
    assert!(
        out.status.success(),
        "stderr: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    let cli_json: Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(cli_json["ok"], true);
    assert!(cli_home
        .path()
        .join(".gcb/lessons/AGENTS.md")
        .is_file());
    assert!(cli_home
        .path()
        .join(".gemini/config/plugins/agent-lessons/plugin.json")
        .is_file());
}

#[tokio::test]
async fn l1_round_one_bootstrap_enforces_4kib_cap_and_redacts_secrets_while_preserving_local_paths()
{
    let data_dir = TempDir::new().unwrap();
    let project_dir = TempDir::new().unwrap();
    let lessons_dir = TempDir::new().unwrap();

    fs::write(project_dir.path().join("README.md"), "# Demo\n").unwrap();

    // Build an AGENTS.md > 4 KiB containing a fake GitHub token AND a legitimate Windows local tool path
    let fake_token = format!("ghp_{}", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8");
    let mut big_lessons = format!(
        "# 全局错题集\n- PortableGit SSH: `E:\\local\\PortableGit\\usr\\bin\\ssh.exe`\n- Leak: {fake_token}\n"
    );
    big_lessons.push_str(&"- **[L999]** Filler lesson entry line for budget verification.\n".repeat(120));
    assert!(big_lessons.len() > GLOBAL_LESSONS_MAX_BYTES);
    fs::write(lessons_dir.path().join("AGENTS.md"), &big_lessons).unwrap();

    let mut reg = WorkspaceRegistry::load(data_dir.path()).unwrap();
    let ws = reg.register_directory(project_dir.path(), true).unwrap();

    let server =
        HostServer::new_with_lessons_dir(data_dir.path().to_path_buf(), Some(lessons_dir.path().to_path_buf()))
            .unwrap();

    let bind_resp = server
        .handle_request(make_req(
            "b1",
            "session.bind",
            json!({
                "sessionId": "s-l1",
                "workspaceId": ws.workspace_id,
                "mode": "edit",
                "includeBootstrap": true
            }),
        ))
        .await;
    assert!(bind_resp.ok);
    let res = bind_resp.result.unwrap();
    let gl = &res["bootstrap"]["globalLessons"];
    assert_eq!(gl["path"], "~/.gcb/lessons/AGENTS.md");
    assert_eq!(gl["truncated"], true);
    assert_eq!(gl["redacted"], true);

    let content = gl["content"].as_str().unwrap();
    assert!(content.len() <= GLOBAL_LESSONS_MAX_BYTES);
    assert!(content.contains(r"E:\local\PortableGit\usr\bin\ssh.exe"));
    assert!(!content.contains(&fake_token));
}

#[tokio::test]
async fn l2_command_failure_auto_attaches_lesson_hints_and_triggers_2_strike_circuit_breaker() {
    let data_dir = TempDir::new().unwrap();
    let project_dir = TempDir::new().unwrap();
    let lessons_dir = TempDir::new().unwrap();

    init_lessons_store(lessons_dir.path(), true, false, false).unwrap();

    // Verify L001 empty-stderr timeout matching directly
    let timeout_hints = match_lessons_for_command_failure(
        lessons_dir.path(),
        "git push origin main",
        Some(124),
        true,
        "",
        "",
    );
    assert!(!timeout_hints.is_empty());
    assert_eq!(timeout_hints[0].id, "L001");

    let mut reg = WorkspaceRegistry::load(data_dir.path()).unwrap();
    let ws = reg.register_directory(project_dir.path(), true).unwrap();

    let server = HostServer::new_with_lessons_dir(
        data_dir.path().to_path_buf(),
        Some(lessons_dir.path().to_path_buf()),
    )
    .unwrap();

    // Pre-approve exact python3 command in Agent mode so we can run twice without manual approval tokens
    let py_args = json!({
        "program": "python3",
        "args": ["-c", "import sys; sys.stderr.write('SSH_EXIT=255\\n'); sys.exit(255)"]
    });
    let bind = server
        .handle_request(make_req(
            "b1",
            "session.bind",
            json!({
                "sessionId": "s-l2",
                "workspaceId": ws.workspace_id,
                "mode": "agent",
                "agentAllowedCommands": [
                    "python3\u{1f}-c\u{1f}import sys; sys.stderr.write('SSH_EXIT=255\\n'); sys.exit(255)",
                    "python3\u{1f}-c\u{1f}import sys; sys.exit(0)"
                ]
            }),
        ))
        .await;
    assert!(bind.ok);

    // 1st failure: auto-matches L001 via `SSH_EXIT=255`, circuit breaker NOT triggered yet
    let apr1 = server
        .handle_request(make_req(
            "a1",
            "tool.approve",
            json!({
                "sessionId": "s-l2",
                "workspaceId": ws.workspace_id,
                "operationId": "op-fail-1",
                "name": "run_command",
                "args": py_args,
                "decision": "allow_once"
            }),
        ))
        .await
        .result
        .unwrap()["approvalId"]
        .as_str()
        .unwrap()
        .to_string();
    let call1 = server
        .handle_request(make_req(
            "c1",
            "tool.call",
            json!({
                "sessionId": "s-l2",
                "workspaceId": ws.workspace_id,
                "operationId": "op-fail-1",
                "name": "run_command",
                "args": py_args,
                "approvalId": apr1
            }),
        ))
        .await;
    assert!(call1.ok, "err: {:?}", call1.error);
    let r1 = call1.result.unwrap();
    assert_eq!(r1["exitCode"], 255);
    assert!(r1.get("circuitBreaker").is_none());
    let hints1 = r1["lessonHints"].as_array().expect("lessonHints present");
    assert_eq!(hints1[0]["id"], "L001");
    let ai_stderr1 = r1["stderr"].as_str().unwrap();
    assert!(ai_stderr1.contains("[错题集命中 L001]"));
    assert!(ai_stderr1.contains("git-push-safe.ps1"));
    // UI raw stderr remains clean without advisory block duplication
    let ui_stderr1 = r1["uiStderr"].as_str().unwrap();
    assert!(!ui_stderr1.contains("[错题集命中 L001]"));

    // 2nd identical failure: triggers 2-strike circuit breaker + L001 hint!
    let apr2 = server
        .handle_request(make_req(
            "a2",
            "tool.approve",
            json!({
                "sessionId": "s-l2",
                "workspaceId": ws.workspace_id,
                "operationId": "op-fail-2",
                "name": "run_command",
                "args": py_args,
                "decision": "allow_once"
            }),
        ))
        .await
        .result
        .unwrap()["approvalId"]
        .as_str()
        .unwrap()
        .to_string();
    let call2 = server
        .handle_request(make_req(
            "c2",
            "tool.call",
            json!({
                "sessionId": "s-l2",
                "workspaceId": ws.workspace_id,
                "operationId": "op-fail-2",
                "name": "run_command",
                "args": py_args,
                "approvalId": apr2
            }),
        ))
        .await;
    assert!(call2.ok);
    let r2 = call2.result.unwrap();
    assert_eq!(r2["circuitBreaker"]["triggered"], true);
    assert_eq!(r2["circuitBreaker"]["consecutiveFailures"], 2);
    assert!(r2["stderr"].as_str().unwrap().contains("[熔断警告] 同一命令已连续失败 2 次"));
}

#[tokio::test]
async fn l3_lesson_search_and_record_penetrate_sandbox_safely_deduplicate_and_work_in_offline_mcp_stdio()
{
    let data_dir = TempDir::new().unwrap();
    let project_dir = TempDir::new().unwrap();
    let lessons_dir = TempDir::new().unwrap();

    init_lessons_store(lessons_dir.path(), true, true, false).unwrap();

    let mut reg = WorkspaceRegistry::load(data_dir.path()).unwrap();
    let ws = reg.register_directory(project_dir.path(), true).unwrap();

    let server = HostServer::new_with_lessons_dir(
        data_dir.path().to_path_buf(),
        Some(lessons_dir.path().to_path_buf()),
    )
    .unwrap();

    // 1. Ask mode: lesson_search allowed, lesson_record forbidden
    let _ = server
        .handle_request(make_req(
            "b-ask",
            "session.bind",
            json!({
                "sessionId": "s-ask",
                "workspaceId": ws.workspace_id,
                "mode": "ask"
            }),
        ))
        .await;

    let search_ask = server
        .handle_request(make_req(
            "s1",
            "tool.call",
            json!({
                "sessionId": "s-ask",
                "workspaceId": ws.workspace_id,
                "operationId": "op-s1",
                "name": "lesson_search",
                "args": { "query": "SSH_EXIT=255" }
            }),
        ))
        .await;
    assert!(search_ask.ok);
    assert_eq!(search_ask.result.unwrap()["matches"][0]["id"], "L001");

    let record_ask = server
        .handle_request(make_req(
            "r-ask",
            "tool.call",
            json!({
                "sessionId": "s-ask",
                "workspaceId": ws.workspace_id,
                "operationId": "op-r-ask",
                "name": "lesson_record",
                "args": {
                    "title": "Should fail in ask mode",
                    "fingerprints": ["ERR_ASK_MODE"],
                    "rootCause": "test",
                    "solution": "test"
                }
            }),
        ))
        .await;
    assert!(!record_ask.ok);
    assert_eq!(record_ask.error.unwrap().code.as_str(), "PERMISSION_DENIED");

    // 2. Edit mode: lesson_record requiresApproval == false, creates L004, updates AGENTS.md <= 4 KiB & git commits
    let _ = server
        .handle_request(make_req(
            "b-edit",
            "session.bind",
            json!({
                "sessionId": "s-edit",
                "workspaceId": ws.workspace_id,
                "mode": "edit"
            }),
        ))
        .await;

    let preview = server
        .handle_request(make_req(
            "p1",
            "tool.preview",
            json!({
                "sessionId": "s-edit",
                "workspaceId": ws.workspace_id,
                "operationId": "op-rec-1",
                "name": "lesson_record",
                "args": {
                    "title": "Rust 交叉编译缺少 mingw-w64 链接器",
                    "slug": "rust-mingw-linker-missing",
                    "commands": ["cargo build", "cargo test"],
                    "fingerprints": ["linker `x86_64-w64-mingw32-gcc` not found"],
                    "rootCause": "未安装 mingw-w64 工具链却跑了 cargo build 而非 cargo check",
                    "solution": "跨平台仅做类型检查时运行 `cargo check --target x86_64-pc-windows-gnu --all-targets`",
                    "tags": ["rust", "windows"]
                }
            }),
        ))
        .await;
    assert!(preview.ok);
    assert_eq!(preview.result.unwrap()["requiresApproval"], false);

    let rec1 = server
        .handle_request(make_req(
            "rec1",
            "tool.call",
            json!({
                "sessionId": "s-edit",
                "workspaceId": ws.workspace_id,
                "operationId": "op-rec-1",
                "name": "lesson_record",
                "args": {
                    "title": "Rust 交叉编译缺少 mingw-w64 链接器",
                    "slug": "rust-mingw-linker-missing",
                    "commands": ["cargo build", "cargo test"],
                    "fingerprints": ["linker `x86_64-w64-mingw32-gcc` not found"],
                    "rootCause": "未安装 mingw-w64 工具链却跑了 cargo build 而非 cargo check",
                    "solution": "跨平台仅做类型检查时运行 `cargo check --target x86_64-pc-windows-gnu --all-targets`",
                    "tags": ["rust", "windows"]
                }
            }),
        ))
        .await;
    assert!(rec1.ok);
    let rec1_val = rec1.result.unwrap();
    assert_eq!(rec1_val["action"], "created");
    assert_eq!(rec1_val["id"], "L004");
    assert_eq!(rec1_val["occurrences"], 1);
    assert_eq!(rec1_val["gitCommitted"], true);
    assert!(rec1_val["agentsIndexBytes"].as_u64().unwrap() as usize <= GLOBAL_LESSONS_MAX_BYTES);

    // 3. Deduplication: recording same fingerprint + command increments occurrences to 2 instead of creating L005
    let rec2 = server
        .handle_request(make_req(
            "rec2",
            "tool.call",
            json!({
                "sessionId": "s-edit",
                "workspaceId": ws.workspace_id,
                "operationId": "op-rec-2",
                "name": "lesson_record",
                "args": {
                    "title": "Windows GNU target 缺少 mingw 链接器",
                    "commands": ["cargo build"],
                    "fingerprints": ["linker `x86_64-w64-mingw32-gcc` not found"],
                    "rootCause": "本机无 mingw 链接器",
                    "solution": "改用 `cargo check --target x86_64-pc-windows-gnu --all-targets`"
                }
            }),
        ))
        .await;
    assert!(rec2.ok);
    let rec2_val = rec2.result.unwrap();
    assert_eq!(rec2_val["action"], "updated");
    assert_eq!(rec2_val["id"], "L004");
    assert_eq!(rec2_val["occurrences"], 2);

    // Path traversal via invalid id must be rejected
    let bad_id = server
        .handle_request(make_req(
            "bad1",
            "tool.call",
            json!({
                "sessionId": "s-edit",
                "workspaceId": ws.workspace_id,
                "operationId": "op-bad-1",
                "name": "lesson_search",
                "args": { "id": "../passwd" }
            }),
        ))
        .await;
    assert!(!bad_id.ok);
    assert_eq!(bad_id.error.unwrap().code.as_str(), "INVALID_ARGS");

    // 4. Offline `mcp-stdio` local execution (daemon asleep, `--no-auto-launch`)
    std::env::set_var("GCB_LESSONS_DIR", lessons_dir.path());
    let mut proxy_opts = StdioProxyOptions::default();
    proxy_opts.daemon_json_override = Some(data_dir.path().join("nonexistent-daemon.json"));
    proxy_opts.browser_launch.disable_auto_launch = true;

    let input_lines = [
        json!({"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}).to_string(),
        json!({
            "jsonrpc":"2.0",
            "id":2,
            "method":"tools/call",
            "params":{
                "name":"lesson_search",
                "arguments":{"query":"x86_64-w64-mingw32-gcc"}
            }
        })
        .to_string(),
    ]
    .join("\n")
        + "\n";

    let mut output_buf: Vec<u8> = Vec::new();
    run_mcp_stdio_proxy_streams(Cursor::new(input_lines), &mut output_buf, proxy_opts).unwrap();
    std::env::remove_var("GCB_LESSONS_DIR");

    let out_str = String::from_utf8(output_buf).unwrap();
    let lines: Vec<Value> = out_str
        .lines()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect();
    assert_eq!(lines.len(), 2);
    let tools = lines[0]["result"]["tools"].as_array().unwrap();
    assert!(tools.iter().any(|t| t["name"] == "lesson_search"));
    assert!(tools.iter().any(|t| t["name"] == "lesson_record"));
    assert_eq!(lines[1]["result"]["isError"], false);
    assert_eq!(
        lines[1]["result"]["structuredContent"]["matches"][0]["id"],
        "L004"
    );
}
