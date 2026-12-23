use gcb_host::error::ErrorCode;
use gcb_host::rpc::HostServer;
use gcb_host::transport::RpcRequest;
use serde_json::{json, Value};
use tempfile::TempDir;

async fn setup_bound_server() -> (TempDir, TempDir, HostServer, String) {
    let data_dir = TempDir::new().unwrap();
    let ws_dir = TempDir::new().unwrap();
    std::env::set_var("GCB_ALLOW_EXPLICIT_WORKSPACE_PATH", "1");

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
    assert!(pick.ok);
    let ws_id = pick.result.unwrap()["workspace"]["workspaceId"]
        .as_str()
        .unwrap()
        .to_string();

    let bind = server
        .handle_request(RpcRequest {
            v: 1,
            id: "2".into(),
            method: "session.bind".into(),
            params: json!({
                "sessionId": "s1",
                "workspaceId": ws_id,
                "mode": "agent"
            }),
        })
        .await;
    assert!(bind.ok);
    (data_dir, ws_dir, server, ws_id)
}

async fn call_tool(
    server: &mut HostServer,
    ws_id: &str,
    op_id: &str,
    name: &str,
    args: Value,
) -> gcb_host::transport::RpcResponse {
    server
        .handle_request(RpcRequest {
            v: 1,
            id: format!("req-{op_id}"),
            method: "tool.call".into(),
            params: json!({
                "sessionId": "s1",
                "workspaceId": ws_id,
                "operationId": op_id,
                "name": name,
                "args": args
            }),
        })
        .await
}

#[tokio::test]
async fn blocks_symlink_escape_binary_files_and_respects_gcbignore() {
    let (_data_dir, ws_dir, mut server, ws_id) = setup_bound_server().await;
    let outside_dir = TempDir::new().unwrap();
    let outside_secret = outside_dir.path().join("outside.txt");
    std::fs::write(&outside_secret, "TOP_SECRET_OUTSIDE").unwrap();

    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(&outside_secret, ws_dir.path().join("escape_link.txt")).unwrap();
    }

    // Write .gcbignore, node_modules, binary file, and valid source file
    std::fs::write(ws_dir.path().join(".gcbignore"), "ignored_dir/\n").unwrap();
    std::fs::create_dir_all(ws_dir.path().join("ignored_dir")).unwrap();
    std::fs::write(ws_dir.path().join("ignored_dir/skip.ts"), "export const x = 1;").unwrap();
    std::fs::create_dir_all(ws_dir.path().join("node_modules/pkg")).unwrap();
    std::fs::write(ws_dir.path().join("node_modules/pkg/index.js"), "module.exports={};").unwrap();
    std::fs::create_dir_all(ws_dir.path().join("src")).unwrap();
    std::fs::write(ws_dir.path().join("src/app.ts"), "export function greet() {\n  return 'hi';\n}\n").unwrap();
    std::fs::write(ws_dir.path().join("src/logo.bin"), [0x89, 0x50, 0x4E, 0x00, 0x0D]).unwrap();

    // 1. Symlink escaping workspace root MUST fail
    #[cfg(unix)]
    {
        let sym_res = call_tool(
            &mut server,
            &ws_id,
            "op-sym",
            "read_files",
            json!({"files": [{"path": "escape_link.txt"}]}),
        )
        .await;
        assert!(!sym_res.ok);
        assert_eq!(sym_res.error.unwrap().code, ErrorCode::InvalidPath);
    }

    // 2. Binary file MUST fail cleanly
    let bin_res = call_tool(
        &mut server,
        &ws_id,
        "op-bin",
        "read_files",
        json!({"files": [{"path": "src/logo.bin"}]}),
    )
    .await;
    assert!(!bin_res.ok);
    assert_eq!(bin_res.error.unwrap().code, ErrorCode::InvalidArgs);

    // 3. list_files skips node_modules and .gcbignore directories
    let list_res = call_tool(
        &mut server,
        &ws_id,
        "op-list",
        "list_files",
        json!({"path": ".", "depth": 3}),
    )
    .await;
    assert!(list_res.ok);
    let entries = list_res.result.unwrap()["entries"].as_array().unwrap().clone();
    let paths: Vec<&str> = entries.iter().map(|e| e["path"].as_str().unwrap()).collect();
    assert!(
        paths.contains(&"src/app.ts"),
        "expected src/app.ts in list_files entries, got: {paths:?}"
    );
    assert!(!paths.iter().any(|p| p.contains("node_modules")));
    assert!(!paths.iter().any(|p| p.contains("ignored_dir")));

    // 4. project_info never leaks full absolute path
    std::fs::write(ws_dir.path().join("tsconfig.json"), "{}").unwrap();
    let info_res = call_tool(&mut server, &ws_id, "op-info", "project_info", json!({})).await;
    assert!(info_res.ok);
    let info_str = serde_json::to_string(&info_res.result.unwrap()).unwrap();
    assert!(info_str.contains("TypeScript"));
    assert!(!info_str.contains(&ws_dir.path().to_string_lossy().to_string()));
}

#[tokio::test]
async fn atomic_edit_preserves_bom_crlf_and_enforces_optimistic_hash_lock() {
    let (_data_dir, ws_dir, mut server, ws_id) = setup_bound_server().await;
    std::fs::create_dir_all(ws_dir.path().join("src")).unwrap();

    // Write UTF-8 with BOM + CRLF line endings
    let mut raw = vec![0xEF, 0xBB, 0xBF];
    raw.extend_from_slice(b"public class Calc {\r\n    public int add(int a, int b) {\r\n        return a - b;\r\n    }\r\n}\r\n");
    let target = ws_dir.path().join("src/Calc.java");
    std::fs::write(&target, &raw).unwrap();

    let read_res = call_tool(
        &mut server,
        &ws_id,
        "op-r1",
        "read_files",
        json!({"files": [{"path": "src/Calc.java"}]}),
    )
    .await;
    assert!(read_res.ok);
    let file_obj = &read_res.result.unwrap()["files"][0];
    assert_eq!(file_obj["encoding"], "utf-8-bom");
    assert_eq!(file_obj["lineEnding"], "CRLF");
    let initial_hash = file_obj["hash"].as_str().unwrap().to_string();

    // 1. Stale expectedHash -> FILE_CHANGED
    let stale_edit = call_tool(
        &mut server,
        &ws_id,
        "op-e-stale",
        "edit_files",
        json!({
            "edits": [{
                "path": "src/Calc.java",
                "oldText": "return a - b;",
                "newText": "return a + b;",
                "expectedHash": "sha256:0000000000"
            }]
        }),
    )
    .await;
    assert!(!stale_edit.ok);
    assert_eq!(stale_edit.error.unwrap().code, ErrorCode::FileChanged);

    // 2. Valid edit -> preserves UTF-8 BOM and CRLF!
    let ok_edit = call_tool(
        &mut server,
        &ws_id,
        "op-e-ok",
        "edit_files",
        json!({
            "edits": [{
                "path": "src/Calc.java",
                "oldText": "return a - b;",
                "newText": "return a + b;",
                "expectedHash": initial_hash
            }]
        }),
    )
    .await;
    assert!(ok_edit.ok);
    let ok_edit_res = ok_edit.result.unwrap();
    let ui_diff = ok_edit_res["uiDiff"].as_str().expect("edit_files must return uiDiff");
    assert!(ui_diff.contains("-return a - b;"), "uiDiff={ui_diff}");
    assert!(ui_diff.contains("+return a + b;"), "uiDiff={ui_diff}");

    let exported = server
        .handle_request(RpcRequest {
            v: 1,
            id: "export-diff".to_string(),
            method: "logs.export".to_string(),
            params: json!({ "sessionId": "s1" }),
        })
        .await;
    assert!(exported.ok);
    let ops = exported.result.unwrap()["operations"].as_array().unwrap().clone();
    let edit_op = ops
        .iter()
        .rev()
        .find(|o| o["operationId"] == "op-e-ok" && o["state"] == "SUCCEEDED")
        .expect("succeeded op-e-ok in journal");
    assert!(
        edit_op["cachedResult"]["uiDiff"]
            .as_str()
            .unwrap_or("")
            .contains("+return a + b;"),
        "journal cachedResult must retain uiDiff for history restore"
    );

    let updated_bytes = std::fs::read(&target).unwrap();
    assert!(updated_bytes.starts_with(&[0xEF, 0xBB, 0xBF]), "BOM must be preserved");
    let updated_text = std::str::from_utf8(&updated_bytes[3..]).unwrap();
    assert!(updated_text.contains("\r\n"), "CRLF must be preserved");
    assert!(updated_text.contains("return a + b;\r\n"));

    // 3. write_file without expectedHash on existing file -> PATCH_CONFLICT (no silent overwrite)
    let silent_overwrite = call_tool(
        &mut server,
        &ws_id,
        "op-w-conflict",
        "write_file",
        json!({
            "path": "src/Calc.java",
            "content": "overwritten"
        }),
    )
    .await;
    assert!(!silent_overwrite.ok);
    assert_eq!(silent_overwrite.error.unwrap().code, ErrorCode::PatchConflict);
}

#[tokio::test]
async fn batch_read_water_filling_partial_resilience_scoped_search_and_multi_hunk_edits() {
    let (_data_dir, ws_dir, mut server, ws_id) = setup_bound_server().await;
    std::fs::create_dir_all(ws_dir.path().join("src/sub")).unwrap();
    std::fs::create_dir_all(ws_dir.path().join("other")).unwrap();

    // 1. Create 10 small files + 2 large files (100 KiB each) to verify 12-file read_files water-filling
    let mut big_lines = String::new();
    for i in 1..=2000 {
        big_lines.push_str(&format!("export const big_line_{i:04} = \"{}\";\n", "a".repeat(42)));
    }
    std::fs::write(ws_dir.path().join("src/big1.ts"), &big_lines).unwrap();
    std::fs::write(ws_dir.path().join("src/big2.ts"), &big_lines).unwrap();
    for i in 0..10 {
        std::fs::write(
            ws_dir.path().join(format!("src/small_{i}.ts")),
            format!("export const small_{i} = {i};\n"),
        )
        .unwrap();
    }

    let mut req_files = vec![json!({"path": "src/big1.ts"}), json!({"path": "src/big2.ts"})];
    for i in 0..10 {
        req_files.push(json!({"path": format!("src/small_{i}.ts")}));
    }

    let read_res = call_tool(
        &mut server,
        &ws_id,
        "op-read-12",
        "read_files",
        json!({"files": req_files}),
    )
    .await;
    assert!(read_res.ok, "12-file read_files should succeed: {:?}", read_res.error);
    let files = read_res.result.unwrap()["files"].as_array().unwrap().clone();
    assert_eq!(files.len(), 12);
    // Both huge files get generous chunks (> 50 KiB each), and all 10 small files stay 100% intact
    assert!(files[0]["text"].as_str().unwrap().len() > 50_000);
    assert!(files[1]["text"].as_str().unwrap().len() > 50_000);
    for i in 0..10 {
        let f = &files[i + 2];
        assert_eq!(f["truncated"], false);
        assert!(f["text"].as_str().unwrap().contains(&format!("small_{i}")));
    }

    // 2. Multi-file partial-failure resilience: missing file doesn't throw away valid sibling files
    let partial_res = call_tool(
        &mut server,
        &ws_id,
        "op-read-partial",
        "read_files",
        json!({
            "files": [
                {"path": "src/small_0.ts"},
                {"path": "src/does_not_exist.ts"}
            ]
        }),
    )
    .await;
    assert!(partial_res.ok);
    let pfiles = partial_res.result.unwrap()["files"].as_array().unwrap().clone();
    assert_eq!(pfiles.len(), 2);
    assert!(pfiles[0]["text"].as_str().unwrap().contains("small_0"));
    assert_eq!(pfiles[1]["ok"], false);
    assert_eq!(pfiles[1]["error"]["code"], "INVALID_PATH");

    // 3. Scoped search with `path` + `contextLines` skips outside directories & includes context
    std::fs::write(
        ws_dir.path().join("src/sub/target.ts"),
        "line1\nline2\nconst TARGET_NEEDLE = 123;\nline4\nline5\n",
    )
    .unwrap();
    std::fs::write(
        ws_dir.path().join("other/noise.ts"),
        "const TARGET_NEEDLE = 999;\n",
    )
    .unwrap();

    let search_res = call_tool(
        &mut server,
        &ws_id,
        "op-search-ctx",
        "search",
        json!({
            "query": "TARGET_NEEDLE",
            "path": "src/sub",
            "contextLines": 1
        }),
    )
    .await;
    assert!(search_res.ok);
    let matches = search_res.result.unwrap()["matches"].as_array().unwrap().clone();
    assert_eq!(matches.len(), 1);
    assert_eq!(matches[0]["path"], "src/sub/target.ts");
    assert_eq!(matches[0]["line"], 3);
    let ctx = matches[0]["context"].as_array().unwrap();
    assert_eq!(ctx.len(), 3);
    assert_eq!(ctx[0], "2: line2");
    assert_eq!(ctx[1], "3: const TARGET_NEEDLE = 123;");
    assert_eq!(ctx[2], "4: line4");

    // 4. Multi-hunk same-file edit_files applies sequentially and atomically
    let read_target = call_tool(
        &mut server,
        &ws_id,
        "op-read-target",
        "read_files",
        json!({"files": [{"path": "src/sub/target.ts"}]}),
    )
    .await;
    let target_hash = read_target.result.unwrap()["files"][0]["hash"]
        .as_str()
        .unwrap()
        .to_string();

    let multi_hunk = call_tool(
        &mut server,
        &ws_id,
        "op-edit-multihunk",
        "edit_files",
        json!({
            "edits": [
                {
                    "path": "src/sub/target.ts",
                    "oldText": "line1",
                    "newText": "LINE_ONE",
                    "expectedHash": target_hash
                },
                {
                    "path": "src/sub/target.ts",
                    "oldText": "line5",
                    "newText": "LINE_FIVE",
                    "expectedHash": target_hash
                }
            ]
        }),
    )
    .await;
    assert!(multi_hunk.ok, "multi-hunk same-file edit failed: {:?}", multi_hunk.error);
    let edited_content = std::fs::read_to_string(ws_dir.path().join("src/sub/target.ts")).unwrap();
    assert!(edited_content.contains("LINE_ONE"));
    assert!(edited_content.contains("LINE_FIVE"));

    // 5. PATCH_CONFLICT returns nearest-line diagnostic excerpt + currentHash
    let new_hash = multi_hunk.result.unwrap()["files"][0]["newHash"]
        .as_str()
        .unwrap()
        .to_string();
    let bad_edit = call_tool(
        &mut server,
        &ws_id,
        "op-edit-conflict-hint",
        "edit_files",
        json!({
            "edits": [{
                "path": "src/sub/target.ts",
                "oldText": "const TARGET_NEEDLE = 123;\nline4_typo",
                "newText": "const TARGET_NEEDLE = 456;",
                "expectedHash": new_hash
            }]
        }),
    )
    .await;
    assert!(!bad_edit.ok);
    let err = bad_edit.error.unwrap();
    assert_eq!(err.code, ErrorCode::PatchConflict);
    assert!(err.message.contains("Nearest lines:"), "msg={}", err.message);
    assert!(err.message.contains("L3: const TARGET_NEEDLE = 123;"), "msg={}", err.message);
}
