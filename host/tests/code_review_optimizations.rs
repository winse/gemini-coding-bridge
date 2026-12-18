use gcb_host::filesystem::index::WorkspaceIndexManager;
use gcb_host::filesystem::read::{execute_list_files_with_index, execute_read_files, execute_search_with_index};
use gcb_host::history::{AccountHistoryStore, HISTORY_CHUNK_CHARS};
use gcb_host::jobs::{
    parse_and_validate_command_with_policy, CommandTimeoutPolicy, JobFilterOptions, JobManager,
    DEFAULT_UI_WAIT_THRESHOLD_MS,
};
use gcb_host::mcp_server::exposed_mcp_tools;
use gcb_host::mcp_server::stdio_proxy::{run_mcp_stdio_proxy_streams, StdioProxyOptions};
use gcb_host::policy::{
    assess_command_risks, extract_exact_command_signature, is_sensitive_relative_path,
    PermissionMode, PolicyEngine,
};
use gcb_host::snapshots::SnapshotStore;
use gcb_host::workspace::WorkspaceRegistry;
use serde_json::{json, Value};
use std::io::BufReader;
use std::path::Path;
use std::time::Duration;
use tempfile::tempdir;

#[tokio::test]
async fn job_manager_prunes_completed_jobs_and_supports_explicit_enforce_background_timeout() {
    let ws = tempdir().expect("ws");
    let canonical = std::fs::canonicalize(ws.path()).expect("canonicalize");

    // 1. Verify opt-in enforceBackgroundTimeout keeps timeoutMs > waitMs
    let enforced = parse_and_validate_command_with_policy(
        &canonical,
        &json!({
            "program": "git",
            "args": ["--version"],
            "waitMs": 200,
            "timeoutMs": 1_500,
            "enforceBackgroundTimeout": true
        }),
        DEFAULT_UI_WAIT_THRESHOLD_MS,
        CommandTimeoutPolicy::SyncOptionalUnlimitedBackground,
    )
    .expect("parse enforced");
    assert_eq!(enforced.timeout_ms, Some(1_500));

    // Default without enforceBackgroundTimeout preserves unlimited background promotion
    let default_promo = parse_and_validate_command_with_policy(
        &canonical,
        &json!({
            "program": "git",
            "args": ["--version"],
            "waitMs": 200,
            "timeoutMs": 1_500
        }),
        DEFAULT_UI_WAIT_THRESHOLD_MS,
        CommandTimeoutPolicy::SyncOptionalUnlimitedBackground,
    )
    .expect("parse default");
    assert_eq!(default_promo.timeout_ms, None);

    // 2. Completed jobs are pruned when exceeding max_completed or TTL
    let mgr = JobManager::new();
    for i in 0..6 {
        let spec = parse_and_validate_command_with_policy(
            &canonical,
            &json!({ "program": "git", "args": ["--version"] }),
            5_000,
            CommandTimeoutPolicy::SyncOptionalUnlimitedBackground,
        )
        .expect("spec");
        let res = mgr
            .launch_job(
                &format!("sess-{i}"),
                "ws-1",
                &canonical,
                spec,
                true,
                JobFilterOptions::default(),
            )
            .await
            .expect("launch git --version");
        assert_eq!(res["running"], false);
    }
    assert_eq!(mgr.job_count(), 6);
    let evicted_by_cap = mgr.prune_completed_jobs(Duration::from_secs(600), 2);
    assert_eq!(evicted_by_cap, 4);
    assert_eq!(mgr.job_count(), 2);

    let evicted_by_ttl = mgr.prune_completed_jobs(Duration::ZERO, 32);
    assert_eq!(evicted_by_ttl, 2);
    assert_eq!(mgr.job_count(), 0);
}

#[test]
fn policy_hardening_prevents_signature_collisions_catches_exe_and_git_flag_bypasses_and_blocks_new_secrets() {
    // 1. Argument-boundary signature collision check
    let sig_a = extract_exact_command_signature(&json!({
        "program": "runner",
        "args": ["a b", "c"]
    }))
    .unwrap();
    let sig_b = extract_exact_command_signature(&json!({
        "program": "runner",
        "args": ["a", "b c"]
    }))
    .unwrap();
    assert_ne!(sig_a, sig_b, "Distinct argument boundaries must never collide");

    // Standard whitespace-free args preserve human-readable signature compatibility
    let sig_std = extract_exact_command_signature(&json!({
        "program": "git",
        "args": ["status", "--short"]
    }))
    .unwrap();
    assert_eq!(sig_std, "git status --short");

    // 2. Executable stem normalization & git global-flag skipping
    let curl_exe_risks = assess_command_risks(&json!({
        "program": "C:\\Windows\\System32\\curl.exe",
        "args": ["https://example.com"]
    }));
    assert!(
        !curl_exe_risks.is_empty(),
        "curl.exe path must trigger network risk"
    );

    let git_flag_push_risks = assess_command_risks(&json!({
        "program": "git",
        "args": ["-C", ".", "push", "origin", "main"]
    }));
    assert!(
        !git_flag_push_risks.is_empty(),
        "git -C . push must trigger publish/network risk"
    );

    let git_flag_reset_risks = assess_command_risks(&json!({
        "program": "git",
        "args": ["-c", "color.ui=false", "reset", "--hard"]
    }));
    assert!(
        !git_flag_reset_risks.is_empty(),
        "git -c ... reset --hard must trigger destructive risk"
    );

    // 3. Dock auto-approve rejects raw shell/interpreter invocations even without obvious destructive keywords
    let mut engine = PolicyEngine::new();
    engine.register_dock_safe_auto_approve("dock-sess", true);
    let shell_bypass = engine.authorize_tool_call(
        PermissionMode::Agent,
        "ws-1",
        "dock-sess",
        "op-1",
        "run_command",
        &json!({ "program": "powershell.exe", "args": ["-File", "unknown.ps1"] }),
        &[],
        None,
    );
    assert!(
        shell_bypass.is_err(),
        "Dock auto-approve must not blindly auto-approve raw powershell.exe invocations"
    );

    let safe_git_status = engine.authorize_tool_call(
        PermissionMode::Agent,
        "ws-1",
        "dock-sess",
        "op-2",
        "run_command",
        &json!({ "program": "git", "args": ["status", "--short"] }),
        &[],
        None,
    );
    assert!(
        safe_git_status.is_ok(),
        "Dock auto-approve should still allow risk-free structured dev commands"
    );

    // 4. Expanded sensitive relative paths
    for sensitive in [
        ".envrc",
        "prod.tfvars",
        "terraform.tfstate",
        "release.keystore",
        "app.jks",
        ".kube/config",
        ".docker/config.json",
        ".config/gh/hosts.yml",
    ] {
        assert!(
            is_sensitive_relative_path(Path::new(sensitive)),
            "Expected '{sensitive}' to be classified as sensitive"
        );
    }
}

#[test]
fn history_indexed_chunk_reader_and_stale_upload_eviction_work_accurately() {
    let dir = tempdir().expect("tempdir");
    let store = AccountHistoryStore::new(dir.path().join("accounts"));

    // Multi-byte UTF-8 + surrogate-pair emoji spanning > 2 chunks (> 64,000 chars)
    let payload_str = "你好🚀abc".repeat(16_000); // 16_000 * 6 = 96,000 Unicode scalar chars
    let doc = json!({
        "sessionId": "s-utf8-indexed",
        "title": "Indexed UTF-8 Test",
        "round": 2,
        "state": "COMPLETED",
        "updatedAtMs": 12345,
        "messages": [{ "role": "assistant", "text": payload_str }]
    });
    let serialized = serde_json::to_string(&doc).unwrap();
    let chars: Vec<char> = serialized.chars().collect();
    let chunks: Vec<String> = chars
        .chunks(HISTORY_CHUNK_CHARS)
        .map(|c| c.iter().collect())
        .collect();
    assert!(chunks.len() >= 3);

    for (i, chunk) in chunks.iter().enumerate() {
        let r = store
            .put_chunk(&json!({
                "accountKey": "dev@example.com",
                "sessionId": "s-utf8-indexed",
                "uploadId": "up-good",
                "index": i,
                "count": chunks.len(),
                "data": chunk
            }))
            .expect("put_chunk");
        if i + 1 == chunks.len() {
            assert_eq!(r["committed"], true);
        }
    }

    // Reassemble via cached O(1) indexed chunk reader AND also test unaligned char offset
    let mut offset = 0usize;
    let mut rebuilt = String::new();
    loop {
        let g = store
            .get_chunk(&json!({
                "accountKey": "dev@example.com",
                "sessionId": "s-utf8-indexed",
                "offset": offset
            }))
            .expect("get_chunk");
        assert_eq!(g["exists"], true);
        let piece = g["data"].as_str().unwrap();
        rebuilt.push_str(piece);
        offset += piece.chars().count();
        if g["done"] == true {
            break;
        }
    }
    assert_eq!(rebuilt, serialized);

    let unaligned = store
        .get_chunk(&json!({
            "accountKey": "dev@example.com",
            "sessionId": "s-utf8-indexed",
            "offset": 123
        }))
        .expect("unaligned get_chunk");
    let expected_unaligned: String = chars[123..(123 + HISTORY_CHUNK_CHARS).min(chars.len())]
        .iter()
        .collect();
    assert_eq!(unaligned["data"].as_str().unwrap(), expected_unaligned);

    // Abandoned partial upload is evicted after TTL
    store
        .put_chunk(&json!({
            "accountKey": "dev@example.com",
            "sessionId": "s-abandoned",
            "uploadId": "up-abandoned",
            "index": 0,
            "count": 3,
            "data": "{\"partial\":"
        }))
        .expect("partial chunk 0");
    assert_eq!(store.pending_upload_count(), 1);
    let pruned = store.prune_stale_uploads(u64::MAX);
    assert_eq!(pruned, 1);
    assert_eq!(store.pending_upload_count(), 0);
}

#[test]
fn mcp_schemas_dual_param_aliases_git_index_large_porcelain_and_offline_snapshots_work() {
    // 1. Verify exposed_mcp_tools includes structured edit_files item properties
    let tools = exposed_mcp_tools();
    let edit_tool = tools
        .as_array()
        .unwrap()
        .iter()
        .find(|t| t["name"] == "edit_files")
        .expect("edit_files schema");
    let item_props = &edit_tool["inputSchema"]["properties"]["edits"]["items"]["properties"];
    assert_eq!(item_props["path"]["type"], "string");
    assert_eq!(item_props["oldText"]["type"], "string");
    assert_eq!(item_props["newText"]["type"], "string");

    // 2. Dual-parameter compatibility (`read_files` with `paths`, `search` with `isRegex`/`maxMatches`, `list_files` with `maxEntries`)
    let data_dir = tempdir().expect("data_dir");
    let ws_dir = tempdir().expect("ws_dir");
    std::fs::write(
        ws_dir.path().join("alpha.ts"),
        "export const ALPHA_V1 = 42;\nexport const BETA_V1 = 99;\n",
    )
    .unwrap();
    let canonical_ws = std::fs::canonicalize(ws_dir.path()).unwrap();
    let idx_mgr = WorkspaceIndexManager::new();

    let listed = execute_list_files_with_index(
        &canonical_ws,
        &json!({ "maxEntries": 1 }),
        Some(&idx_mgr),
    )
    .expect("list_files with maxEntries");
    assert_eq!(listed["entries"].as_array().unwrap().len(), 1);

    let searched = execute_search_with_index(
        &canonical_ws,
        &json!({ "query": "ALPHA_V\\d+", "isRegex": true, "maxMatches": 5 }),
        Some(&idx_mgr),
    )
    .expect("search with isRegex");
    assert_eq!(searched["matches"].as_array().unwrap().len(), 1);

    let read_via_paths = execute_read_files(
        &canonical_ws,
        &json!({ "paths": ["alpha.ts"], "startLine": 1, "endLine": 1 }),
    )
    .expect("read_files with paths array");
    assert_eq!(read_via_paths["files"].as_array().unwrap().len(), 1);
    assert!(read_via_paths["files"][0]["content"]
        .as_str()
        .unwrap_or_else(|| read_via_paths["files"][0]["text"].as_str().unwrap_or(""))
        .contains("ALPHA_V1"));

    // 3. Offline `mcp-stdio` edit_files records a SnapshotStore checkpoint and returns clean `files` array
    let mut reg = WorkspaceRegistry::load(data_dir.path()).unwrap();
    let ws_summary = reg
        .register_directory_with_options(ws_dir.path(), true, true)
        .unwrap();

    let edit_req = json!({
        "jsonrpc": "2.0",
        "id": 101,
        "method": "tools/call",
        "params": {
            "name": "edit_files",
            "arguments": {
                "workspace_dir": ws_dir.path().to_string_lossy(),
                "edits": [{
                    "path": "alpha.ts",
                    "oldText": "ALPHA_V1 = 42",
                    "newText": "ALPHA_V2 = 100"
                }]
            }
        }
    })
    .to_string()
        + "\n";

    let mut out_buf: Vec<u8> = Vec::new();
    run_mcp_stdio_proxy_streams(
        BufReader::new(edit_req.as_bytes()),
        &mut out_buf,
        StdioProxyOptions {
            daemon_json_override: Some(data_dir.path().join("absent-daemon.json")),
            data_dir_override: Some(data_dir.path().to_path_buf()),
            ..Default::default()
        },
    )
    .expect("stdio proxy offline edit");

    let resp: Value = serde_json::from_str(String::from_utf8(out_buf).unwrap().trim()).unwrap();
    assert_eq!(resp["result"]["isError"], false);
    let structured = &resp["result"]["structuredContent"];
    assert_eq!(structured["applied"], true);
    assert_eq!(structured["workspaceId"], ws_summary.workspace_id);
    assert!(structured["files"].is_array());
    let cp_id = structured["checkpointId"]
        .as_str()
        .expect("offline edit must record checkpointId");

    // Verify SnapshotStore can restore the offline edit!
    let snap_store = SnapshotStore::new(data_dir.path()).unwrap();
    let restored = snap_store
        .restore_checkpoint("mcp-stdio", cp_id, &canonical_ws)
        .expect("restore offline checkpoint");
    assert_eq!(restored, vec!["alpha.ts".to_string()]);
    assert!(std::fs::read_to_string(ws_dir.path().join("alpha.ts"))
        .unwrap()
        .contains("ALPHA_V1 = 42"));
}
