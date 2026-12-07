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
    assert!(paths.contains(&"src/app.ts"));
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
