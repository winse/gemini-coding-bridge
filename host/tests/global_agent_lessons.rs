use gcb_host::lessons::{
    execute_lesson_record, execute_lesson_record_with_git_bin, execute_lesson_search,
    match_lessons_for_command_failure, GLOBAL_LESSONS_MAX_BYTES,
};
use gcb_host::mcp_server::stdio_proxy::{run_mcp_stdio_proxy_streams, StdioProxyOptions};
use gcb_host::rpc::HostServer;
use gcb_host::transport::RpcRequest;
use gcb_host::workspace::WorkspaceRegistry;
use serde_json::{json, Value};
use std::fs;
use std::io::Cursor;
use tempfile::TempDir;

fn make_req(id: &str, method: &str, params: Value) -> RpcRequest {
    RpcRequest {
        v: 1,
        id: id.to_string(),
        method: method.to_string(),
        params,
    }
}

#[tokio::test]
async fn lessons_store_stays_empty_by_default_and_creates_lazily_on_first_record() {
    let data_dir = TempDir::new().unwrap();
    let project_dir = TempDir::new().unwrap();
    let temp_home = TempDir::new().unwrap();
    let lessons_dir = temp_home.path().join(".gcb").join("lessons");

    fs::write(project_dir.path().join("README.md"), "# Demo\n").unwrap();

    let mut reg = WorkspaceRegistry::load(data_dir.path()).unwrap();
    let ws = reg.register_directory(project_dir.path(), true).unwrap();
    let server =
        HostServer::new_with_lessons_dir(data_dir.path().to_path_buf(), Some(lessons_dir.clone()))
            .unwrap();

    // Before any lesson is recorded, ~/.gcb/lessons is NOT pre-created and no globalLessons are injected
    assert!(!lessons_dir.exists());
    let bind_resp = server
        .handle_request(make_req(
            "b-empty",
            "session.bind",
            json!({
                "sessionId": "s-empty",
                "workspaceId": ws.workspace_id,
                "mode": "edit",
                "includeBootstrap": true
            }),
        ))
        .await;
    assert!(bind_resp.ok);
    assert!(bind_resp.result.unwrap()["bootstrap"]["globalLessons"].is_null());
    assert!(!lessons_dir.exists());
    assert!(!temp_home.path().join(".gemini").exists());

    // First lesson_record lazily initializes ~/.gcb/lessons/items, AGENTS.md, and local .git
    let rec = server
        .handle_request(make_req(
            "rec-first",
            "tool.call",
            json!({
                "sessionId": "s-empty",
                "workspaceId": ws.workspace_id,
                "operationId": "op-first",
                "name": "lesson_record",
                "args": {
                    "title": "Vitest 默认 watch 模式阻塞退出",
                    "slug": "vitest-watch-hang",
                    "commands": ["npx vitest"],
                    "fingerprints": ["Waiting for file changes"],
                    "rootCause": "未传 run 子命令导致进入交互式 watch 模式",
                    "solution": "执行 `npx vitest run --minWorkers=1 --maxWorkers=2`",
                    "tags": ["vitest", "test"]
                }
            }),
        ))
        .await;
    assert!(rec.ok);
    let rec_val = rec.result.unwrap();
    assert_eq!(rec_val["action"], "created");
    assert_eq!(rec_val["id"], "L001");
    assert_eq!(rec_val["gitCommitted"], true);

    assert!(lessons_dir.join(".git").exists());
    assert!(lessons_dir
        .join("items")
        .join("L001-vitest-watch-hang.md")
        .is_file());
    assert!(!lessons_dir.join("scripts").exists());
    assert!(!lessons_dir.join("skills").exists());

    let agents_md = fs::read_to_string(lessons_dir.join("AGENTS.md")).unwrap();
    assert!(agents_md.len() <= GLOBAL_LESSONS_MAX_BYTES);
    assert!(agents_md.contains("全局经验库"));
    assert!(agents_md.contains("[L001]"));

    // When `git` is NOT installed on the machine, lesson_record silently skips .git / .gitignore and still succeeds
    let no_git_lessons_dir = temp_home.path().join(".gcb").join("lessons-no-git");
    let no_git_res = execute_lesson_record_with_git_bin(
        Some(&no_git_lessons_dir),
        None,
        &json!({
            "title": "无 Git 环境照常记录经验",
            "slug": "works-without-git",
            "commands": ["npm test"],
            "fingerprints": ["ERR_NO_GIT_ENV"],
            "rootCause": "精简容器或便携环境未安装 git",
            "solution": "经验库在无 git 环境下自动跳过版本库初始化，直接落盘 Markdown 与索引"
        }),
        Some("s-no-git"),
        "__gcb_nonexistent_git_binary__",
    )
    .unwrap();
    assert_eq!(no_git_res["ok"], true);
    assert_eq!(no_git_res["action"], "created");
    assert_eq!(no_git_res["id"], "L001");
    assert_eq!(no_git_res["gitCommitted"], false);
    assert!(!no_git_lessons_dir.join(".git").exists());
    assert!(!no_git_lessons_dir.join(".gitignore").exists());
    assert!(no_git_lessons_dir.join("AGENTS.md").is_file());
    assert!(no_git_lessons_dir
        .join("items")
        .join("L001-works-without-git.md")
        .is_file());
    let search_no_git =
        execute_lesson_search(Some(&no_git_lessons_dir), None, &json!({ "query": "ERR_NO_GIT_ENV" }))
            .unwrap();
    assert_eq!(search_no_git["total"], 1);
}

#[tokio::test]
async fn l1_round_one_bootstrap_enforces_4kib_cap_and_redacts_secrets_while_preserving_local_paths()
{
    let data_dir = TempDir::new().unwrap();
    let project_dir = TempDir::new().unwrap();
    let lessons_dir = TempDir::new().unwrap();

    fs::write(project_dir.path().join("README.md"), "# Demo\n").unwrap();

    // Build an AGENTS.md > 4 KiB containing a fake GitHub token AND a legitimate local tool path
    let fake_token = format!("ghp_{}", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8");
    let mut big_lessons = format!(
        "# 全局经验库\n- Local SSH: `E:\\local\\PortableGit\\usr\\bin\\ssh.exe`\n- Leak: {fake_token}\n"
    );
    big_lessons
        .push_str(&"- **[L999]** Filler lesson entry line for budget verification.\n".repeat(120));
    assert!(big_lessons.len() > GLOBAL_LESSONS_MAX_BYTES);
    fs::write(lessons_dir.path().join("AGENTS.md"), &big_lessons).unwrap();

    let mut reg = WorkspaceRegistry::load(data_dir.path()).unwrap();
    let ws = reg.register_directory(project_dir.path(), true).unwrap();

    let server = HostServer::new_with_lessons_dir(
        data_dir.path().to_path_buf(),
        Some(lessons_dir.path().to_path_buf()),
    )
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

    // Record a user lesson first
    execute_lesson_record(
        Some(lessons_dir.path()),
        None,
        &json!({
            "title": "SSH 非交互连接失败或超时",
            "slug": "ssh-batchmode-timeout",
            "commands": ["git push", "python3"],
            "fingerprints": ["SSH_EXIT=255", "Connection timed out"],
            "rootCause": "SSH 未启用非交互参数或端口不通",
            "solution": "显式添加 `-o BatchMode=yes -o ConnectTimeout=10` 或切换代理端口"
        }),
        Some("test-seed"),
    )
    .unwrap();

    // Verify empty-stderr timeout matching on matched command directly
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

    let python = if cfg!(windows) { "python" } else { "python3" };
    let py_args = json!({
        "program": python,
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
                    format!("{python}\u{1f}-c\u{1f}import sys; sys.stderr.write('SSH_EXIT=255\\n'); sys.exit(255)"),
                    format!("{python}\u{1f}-c\u{1f}import sys; sys.exit(0)")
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
    assert!(ai_stderr1.contains("[经验库命中 L001]"));
    assert!(ai_stderr1.contains("BatchMode=yes"));
    // UI raw stderr remains clean without advisory block duplication
    let ui_stderr1 = r1["uiStderr"].as_str().unwrap();
    assert!(!ui_stderr1.contains("[经验库命中 L001]"));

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
    assert!(r2["stderr"]
        .as_str()
        .unwrap()
        .contains("[熔断警告] 同一命令已连续失败 2 次"));
}

#[tokio::test]
async fn l3_lesson_search_and_record_penetrate_sandbox_safely_deduplicate_and_work_in_offline_mcp_stdio()
{
    let data_dir = TempDir::new().unwrap();
    let project_dir = TempDir::new().unwrap();
    let lessons_dir = TempDir::new().unwrap();

    let mut reg = WorkspaceRegistry::load(data_dir.path()).unwrap();
    let ws = reg.register_directory(project_dir.path(), true).unwrap();

    let server = HostServer::new_with_lessons_dir(
        data_dir.path().to_path_buf(),
        Some(lessons_dir.path().to_path_buf()),
    )
    .unwrap();

    // 1. Edit mode: lesson_record requiresApproval == false, creates L001, updates AGENTS.md <= 4 KiB & git commits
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
    assert_eq!(rec1_val["id"], "L001");
    assert_eq!(rec1_val["occurrences"], 1);
    assert_eq!(rec1_val["gitCommitted"], true);
    assert!(rec1_val["agentsIndexBytes"].as_u64().unwrap() as usize <= GLOBAL_LESSONS_MAX_BYTES);

    // 2. Ask mode: lesson_search allowed, lesson_record forbidden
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
                "args": { "query": "x86_64-w64-mingw32-gcc" }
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

    // 3. Deduplication: recording same fingerprint + command increments occurrences to 2 instead of creating L002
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
    assert_eq!(rec2_val["id"], "L001");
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
        "L001"
    );
}
