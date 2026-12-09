use gcb_host::output_filter::rtk::{maybe_rewrite_for_rtk, strip_rtk_stderr_noise};
use gcb_host::output_filter::{clean_terminal_hygiene, process_command_output};
use gcb_host::rpc::HostServer;
use gcb_host::transport::RpcRequest;
use serde_json::{json, Value};
use std::fs;
use std::path::Path;
use tempfile::TempDir;

fn rpc(method: &str, params: Value) -> RpcRequest {
    RpcRequest {
        v: 1,
        id: "req-v5".to_string(),
        method: method.to_string(),
        params,
    }
}

#[test]
fn test_1000_line_test_suite_compaction_over_80_percent_and_zero_error_loss() {
    let ws = TempDir::new().unwrap();

    let mut lines = Vec::new();
    lines.push("\x1b[32m   Compiling\x1b[0m core-engine v0.1.0".to_string());
    lines.push("Downloading 10%\rDownloading 55%\r\x1b[36mDownloaded\x1b[0m 48 crates in 1.2s".to_string());

    for i in 1..=500 {
        lines.push(format!(
            "\x1b[32mtest\x1b[0m module_a::case_{i:04}_handles_valid_payload ... \x1b[32mok\x1b[0m"
        ));
    }

    lines.push("FAIL src/auth/token_validator.spec.ts > rejects expired refresh token".to_string());
    lines.push("AssertionError: expected 200 to deeply equal 401".to_string());
    lines.push("  --> src/auth/token_validator.ts:142:9".to_string());
    lines.push("    at validateRefreshToken (src/auth/token_validator.ts:142:9)".to_string());

    for i in 501..=1000 {
        lines.push(format!(" ✓ tests/suite_b/spec_{i:04}.test.ts (3ms)"));
    }

    lines.push("Test Files  1 failed | 124 passed (125)".to_string());
    lines.push("Tests  1 failed | 1000 passed (1001)".to_string());
    lines.push("test result: FAILED. 1000 passed; 1 failed; 0 ignored".to_string());

    let raw_stdout = lines.join("\n");
    let processed = process_command_output(
        Some(ws.path()),
        "op-1000",
        &raw_stdout,
        "",
        12 * 1024,
        true,
        false,
    );

    assert!(
        processed.metrics.saved_percent >= 80,
        "Expected >= 80% compression, got {}% (raw={} compacted={})",
        processed.metrics.saved_percent,
        processed.metrics.raw_bytes,
        processed.metrics.compacted_bytes
    );

    assert!(!processed.ai_stdout.contains("\x1b["));
    assert!(!processed.ai_stdout.contains("Downloading 10%"));

    assert!(processed.ai_stdout.contains("FAIL src/auth/token_validator.spec.ts"));
    assert!(processed.ai_stdout.contains("AssertionError: expected 200 to deeply equal 401"));
    assert!(processed.ai_stdout.contains("src/auth/token_validator.ts:142:9"));
    assert!(processed.ai_stdout.contains("Tests  1 failed | 1000 passed (1001)"));
    assert!(processed.ai_stdout.contains("test result: FAILED. 1000 passed; 1 failed"));

    let rel_log = processed.metrics.log_file.as_deref().expect("spilled log path");
    assert_eq!(rel_log, ".gcb/logs/cmd-op-1000.log");
    assert!(processed.ai_stdout.contains(rel_log));
    let on_disk = fs::read_to_string(ws.path().join(rel_log)).unwrap();
    assert!(on_disk.contains("case_0250_handles_valid_payload"));
    assert!(on_disk.contains("spec_0999.test.ts"));
}

#[test]
fn test_rtk_dangerous_commands_100_percent_blocked_and_safe_whitelisted() {
    let rtk_bin = Path::new("/usr/local/bin/rtk");

    let safe_git = maybe_rewrite_for_rtk(
        rtk_bin,
        "git",
        &["status".into(), "-sb".into()],
        false,
    );
    assert!(safe_git.is_some());
    let (prog, argv) = safe_git.unwrap();
    assert_eq!(prog, "/usr/local/bin/rtk");
    assert_eq!(argv, vec!["git", "status", "-sb"]);

    let safe_cargo = maybe_rewrite_for_rtk(rtk_bin, "cargo", &["test".into()], true);
    assert!(safe_cargo.is_some());

    let forbidden_cases: Vec<(&str, Vec<&str>, bool)> = vec![
        ("git", vec!["commit", "-m", "msg"], false),
        ("git", vec!["push", "origin", "main"], false),
        ("git", vec!["reset", "--hard"], false),
        ("git", vec!["status", "--porcelain"], false),
        ("git", vec!["diff", ">", "patch.diff"], false),
        ("cargo", vec!["test", "--message-format=json"], false),
        ("cargo", vec!["publish"], false),
        ("rg", vec!["foo", "--json"], false),
        ("rg", vec!["foo", "|", "head"], false),
        ("cat", vec!["<<EOF"], false),
        ("python3", vec!["-c", "open('x','w').write('1')"], false),
        ("node", vec!["-e", "fs.writeFileSync('a','b')"], false),
        ("bash", vec!["-c", "ls"], false),
        ("rm", vec!["-rf", "tmp"], false),
        ("tree", vec!["src"], true),
        ("ls", vec!["-la"], true),
        ("grep", vec!["-rn", "foo"], true),
    ];

    for (cmd, raw_args, is_win) in forbidden_cases {
        let owned: Vec<String> = raw_args.into_iter().map(String::from).collect();
        let res = maybe_rewrite_for_rtk(rtk_bin, cmd, &owned, is_win);
        assert!(
            res.is_none(),
            "Dangerous or incompatible command `{cmd} {owned:?}` (win={is_win}) MUST NOT be wrapped with rtk!"
        );
    }

    let noisy_err = "[rtk] /!\\ No hook installed — run 'rtk init -g' for automatic hook\nreal compiler warning: unused import";
    let stripped = strip_rtk_stderr_noise(noisy_err);
    assert_eq!(stripped, "real compiler warning: unused import");

    let messy = "\x1b[33mBuilding\x1b[0m [==>   ] 25%\rBuilding [=====>] 100%\r\nDone!";
    assert_eq!(clean_terminal_hygiene(messy), "Building [=====>] 100%\nDone!");
}

#[tokio::test]
async fn test_e2e_host_run_command_spills_log_readable_by_read_files_and_supports_mock_rtk() {
    std::env::set_var("GCB_ALLOW_EXPLICIT_WORKSPACE_PATH", "1");

    let data_dir = TempDir::new().unwrap();
    let ws_dir = TempDir::new().unwrap();

    // Place executable mock `rtk` inside cargo's executable target directory (avoids `/tmp` noexec mounts!)
    #[cfg(unix)]
    let exec_test_dir = {
        use std::os::unix::fs::PermissionsExt;
        let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("target").join("test-mock-bin");
        fs::create_dir_all(&dir).unwrap();
        let mock_rtk = dir.join("rtk");
        fs::write(
            &mock_rtk,
            "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then\n  echo \"rtk 0.49.2\"\n  exit 0\nfi\necho \"[rtk] /!\\\\ No hook installed\" >&2\necho \"rtk-accelerated: $*\"\n",
        )
        .unwrap();
        let mut perms = fs::metadata(&mock_rtk).unwrap().permissions();
        perms.set_mode(0o755);
        fs::set_permissions(&mock_rtk, perms).unwrap();
        std::env::set_var("GCB_RTK_BIN", mock_rtk.to_string_lossy().as_ref());
        dir
    };

    fs::write(
        ws_dir.path().join("emit_tests.py"),
        "for i in range(1, 301):\n    print(f'test suite::t_{i:03d} ... ok')\nprint('test result: ok. 300 passed; 0 failed')\n",
    )
    .unwrap();

    let py_bin = ["python3", "python"]
        .into_iter()
        .find(|bin| {
            std::process::Command::new(bin)
                .arg("--version")
                .output()
                .map(|o| o.status.success())
                .unwrap_or(false)
        })
        .unwrap_or(if cfg!(windows) { "python" } else { "python3" });

    let host = HostServer::new(data_dir.path().to_path_buf()).unwrap();
    let _hello = host
        .handle_request(rpc("hello", json!({ "protocolVersion": 1 })))
        .await
        .result
        .unwrap();
    #[cfg(unix)]
    {
        assert_eq!(_hello["outputFilter"]["rtk"]["available"], true);
        assert_eq!(_hello["outputFilter"]["rtk"]["version"], "rtk 0.49.2");
    }

    let ws_id = host
        .handle_request(rpc(
            "workspace.pick",
            json!({
                "testDirectoryPath": ws_dir.path().to_string_lossy(),
                "allowSendToGemini": true
            }),
        ))
        .await
        .result
        .unwrap()["workspace"]["workspaceId"]
        .as_str()
        .unwrap()
        .to_string();

    let _ = host
        .handle_request(rpc(
            "session.bind",
            json!({
                "sessionId": "s-v5-1",
                "workspaceId": ws_id,
                "mode": "agent",
                "agentAllowedCommands": [format!("{py_bin} emit_tests.py"), "git status".to_string()]
            }),
        ))
        .await;

    let py_res = host
        .handle_request(rpc(
            "tool.call",
            json!({
                "sessionId": "s-v5-1",
                "workspaceId": ws_id,
                "operationId": "op-py-300",
                "name": "run_command",
                "args": { "program": py_bin, "args": ["emit_tests.py"] }
            }),
        ))
        .await
        .result
        .unwrap();

    assert_eq!(py_res["compaction"]["rtkUsed"], false);
    assert_eq!(py_res["compaction"]["omittedLines"], 300);
    assert!(py_res["stdout"]
        .as_str()
        .unwrap()
        .contains("test result: ok. 300 passed; 0 failed"));
    assert!(py_res["uiStdout"].as_str().unwrap().contains("suite::t_150"));

    let spilled_log = py_res["compaction"]["logFile"].as_str().unwrap().to_string();
    let read_back = host
        .handle_request(rpc(
            "tool.call",
            json!({
                "sessionId": "s-v5-1",
                "workspaceId": ws_id,
                "operationId": "op-read-spilled",
                "name": "read_files",
                "args": { "files": [{ "path": spilled_log, "startLine": 148, "endLine": 152 }] }
            }),
        ))
        .await
        .result
        .unwrap();
    assert!(read_back["files"][0]["text"]
        .as_str()
        .unwrap()
        .contains("test suite::t_150 ... ok"));

    #[cfg(unix)]
    {
        let git_res = host
            .handle_request(rpc(
                "tool.call",
                json!({
                    "sessionId": "s-v5-1",
                    "workspaceId": ws_id,
                    "operationId": "op-rtk-git",
                    "name": "run_command",
                    "args": { "program": "git", "args": ["status"] }
                }),
            ))
            .await
            .result
            .unwrap();
        assert_eq!(git_res["compaction"]["rtkUsed"], true);
        assert!(git_res["stdout"]
            .as_str()
            .unwrap()
            .contains("rtk-accelerated: git status"));
        assert!(!git_res["stderr"]
            .as_str()
            .unwrap()
            .contains("No hook installed"));
        let _ = fs::remove_dir_all(exec_test_dir);
    }

    std::env::remove_var("GCB_RTK_BIN");
    host.shutdown().await;
}
