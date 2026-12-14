use gcb_host::rpc::HostServer;
use gcb_host::transport::RpcRequest;
use serde_json::{json, Value};
use std::fs;
use tempfile::tempdir;

async fn rpc_ok(server: &HostServer, id: &str, method: &str, params: Value) -> Value {
    let resp = server
        .handle_request(RpcRequest {
            v: 1,
            id: id.to_string(),
            method: method.to_string(),
            params,
        })
        .await;
    assert!(
        resp.ok,
        "RPC '{method}' failed unexpectedly: {:?}",
        resp.error
    );
    resp.result.expect("missing result")
}

#[tokio::test]
async fn rpc_suggest_resolve_and_chunk_across_multifolder_and_revoked_workspaces() {
    std::env::set_var("GCB_ALLOW_EXPLICIT_WORKSPACE_PATH", "1");
    let data_dir = tempdir().unwrap();
    let root_wrap = tempdir().unwrap();
    let app_dir = root_wrap.path().join("frontend-app");
    let lib_dir = root_wrap.path().join("shared-sdk");
    let revoked_dir = root_wrap.path().join("revoked-dir");
    fs::create_dir_all(app_dir.join("src/components")).unwrap();
    fs::create_dir_all(lib_dir.join("src")).unwrap();
    fs::create_dir_all(&revoked_dir).unwrap();

    fs::write(
        app_dir.join("src/components/ComposerBox.tsx"),
        "export function ComposerBox() {\n  return <textarea />;\n}\n",
    )
    .unwrap();
    fs::write(
        lib_dir.join("src/protocol.ts"),
        "export const VERSION = 9;\nexport interface MentionRef { path: string; }\n",
    )
    .unwrap();
    fs::write(revoked_dir.join("secret.txt"), "private\n").unwrap();

    let server = HostServer::new(data_dir.path().to_path_buf()).unwrap();
    let ws_app = rpc_ok(
        &server,
        "pick-1",
        "workspace.pick",
        json!({
            "allowSendToGemini": true,
            "testDirectoryPath": app_dir.to_string_lossy()
        }),
    )
    .await;
    let ws_lib = rpc_ok(
        &server,
        "pick-2",
        "workspace.pick",
        json!({
            "allowSendToGemini": true,
            "testDirectoryPath": lib_dir.to_string_lossy()
        }),
    )
    .await;
    let ws_revoked = rpc_ok(
        &server,
        "pick-3",
        "workspace.pick",
        json!({
            "allowSendToGemini": true,
            "testDirectoryPath": revoked_dir.to_string_lossy()
        }),
    )
    .await;

    let app_id = ws_app["workspace"]["workspaceId"].as_str().unwrap();
    let lib_id = ws_lib["workspace"]["workspaceId"].as_str().unwrap();
    let revoked_id = ws_revoked["workspace"]["workspaceId"].as_str().unwrap();

    let _ = rpc_ok(
        &server,
        "revoke-3",
        "workspace.revoke",
        json!({ "workspaceId": revoked_id }),
    )
    .await;

    // 1. Multi-folder suggest with folder prefix `shared-sdk/proto`
    let sug = rpc_ok(
        &server,
        "sug-1",
        "workspace.suggest_files",
        json!({
            "workspaceIds": [app_id, lib_id],
            "query": "shared-sdk/proto"
        }),
    )
    .await;
    let items = sug["items"].as_array().unwrap();
    assert_eq!(items.len(), 1);
    assert_eq!(items[0]["folderName"], "shared-sdk");
    assert_eq!(items[0]["relativePath"], "src/protocol.ts");
    assert_eq!(items[0]["isPrimaryWorkspace"], false);

    // 2. Resolve mentions across primary + secondary folder + edit_files compatible sha256
    let resolved = rpc_ok(
        &server,
        "res-1",
        "workspace.resolve_mentions",
        json!({
            "workspaceIds": [app_id, lib_id],
            "mentions": [
                { "rawToken": "@src/components/ComposerBox.tsx", "relativePath": "src/components/ComposerBox.tsx" },
                { "rawToken": "@shared-sdk/src/protocol.ts:1-1", "relativePath": "shared-sdk/src/protocol.ts", "startLine": 1, "endLine": 1 }
            ]
        }),
    )
    .await;
    let r_items = resolved["items"].as_array().unwrap();
    assert_eq!(r_items[0]["kind"], "inline_text");
    assert_eq!(r_items[0]["folderName"], "frontend-app");
    assert!(r_items[0]["hash"].as_str().unwrap().starts_with("sha256:"));
    assert_eq!(r_items[1]["kind"], "line_slice");
    assert_eq!(r_items[1]["folderName"], "shared-sdk");
    assert!(r_items[1]["text"].as_str().unwrap().contains("1 | export const VERSION = 9;"));

    // 3. Chunked read works on authorized workspace
    let chunk = rpc_ok(
        &server,
        "chunk-1",
        "workspace.read_file_chunk",
        json!({
            "workspaceId": app_id,
            "relativePath": "src/components/ComposerBox.tsx",
            "offsetBytes": 0
        }),
    )
    .await;
    assert_eq!(chunk["eof"], true);
    assert!(!chunk["base64Data"].as_str().unwrap().is_empty());

    // 4. Revoked / unauthorized workspace is strictly rejected across all 3 endpoints
    for (method, extra) in [
        ("workspace.suggest_files", json!({ "workspaceIds": [revoked_id], "query": "" })),
        ("workspace.resolve_mentions", json!({ "workspaceIds": [revoked_id], "mentions": [] })),
        ("workspace.read_file_chunk", json!({ "workspaceId": revoked_id, "relativePath": "secret.txt", "offsetBytes": 0 })),
    ] {
        let resp = server
            .handle_request(RpcRequest {
                v: 1,
                id: format!("deny-{method}"),
                method: method.to_string(),
                params: extra,
            })
            .await;
        assert!(!resp.ok, "Expected {method} to reject revoked workspace");
    }
}
