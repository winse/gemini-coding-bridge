use gcb_host::filesystem::compute_sha256_prefixed;
use gcb_host::rpc::HostServer;
use gcb_host::transport::RpcRequest;
use serde_json::json;
use tempfile::TempDir;

#[tokio::test]
async fn captures_pre_edit_checkpoint_and_restores_exact_original_file() {
    let data_dir = TempDir::new().unwrap();
    let ws_dir = TempDir::new().unwrap();
    let target_file = ws_dir.path().join("hello.txt");
    let original_bytes = b"\xEF\xBB\xBFline1\r\nline2\r\n";
    std::fs::write(&target_file, original_bytes).unwrap();

    std::env::set_var("GCB_TEST_PICKER_PATH", ws_dir.path());
    let mut server = HostServer::new(data_dir.path().to_path_buf()).unwrap();

    // 1. Pick workspace & bind session in agent mode
    let pick = server
        .handle_request(RpcRequest {
            v: 1,
            id: "1".into(),
            method: "workspace.pick".into(),
            params: json!({ "allowSendToGemini": true }),
        })
        .await;
    let res = pick.result.unwrap();
    let ws_id = res["workspace"]["workspaceId"].as_str().or_else(|| res["workspaceId"].as_str()).unwrap().to_string();

    let _ = server
        .handle_request(RpcRequest {
            v: 1,
            id: "2".into(),
            method: "session.bind".into(),
            params: json!({ "sessionId": "s-cp-1", "workspaceId": ws_id, "mode": "agent" }),
        })
        .await;

    // 2. Apply edit_files (should automatically snapshot original_bytes first!)
    let edit_resp = server
        .handle_request(RpcRequest {
            v: 1,
            id: "3".into(),
            method: "tool.call".into(),
            params: json!({
                "sessionId": "s-cp-1",
                "workspaceId": ws_id,
                "operationId": "op-edit-1",
                "name": "edit_files",
                "args": {
                    "edits": [{ "path": "hello.txt", "oldText": "line2", "newText": "MODIFIED", "expectedHash": compute_sha256_prefixed(original_bytes) }]
                }
            }),
        })
        .await;
    assert!(edit_resp.ok, "edit failed: {:?}", edit_resp.error);
    assert!(std::fs::read_to_string(&target_file).unwrap().contains("MODIFIED"));

    // 3. List checkpoints & restore!
    let list_resp = server
        .handle_request(RpcRequest {
            v: 1,
            id: "4".into(),
            method: "workspace.list_checkpoints".into(),
            params: json!({ "sessionId": "s-cp-1" }),
        })
        .await;
    assert!(list_resp.ok);
    let cps = list_resp.result.unwrap()["checkpoints"].as_array().unwrap().clone();
    assert_eq!(cps.len(), 1);
    let cp_id = cps[0]["checkpointId"].as_str().unwrap().to_string();

    let restore_resp = server
        .handle_request(RpcRequest {
            v: 1,
            id: "5".into(),
            method: "workspace.restore_checkpoint".into(),
            params: json!({
                "sessionId": "s-cp-1",
                "workspaceId": ws_id,
                "checkpointId": cp_id
            }),
        })
        .await;
    assert!(restore_resp.ok, "restore failed: {:?}", restore_resp.error);
    assert_eq!(std::fs::read(&target_file).unwrap(), original_bytes);
}
