use gcb_host::filesystem::compute_sha256_prefixed;
use gcb_host::rpc::HostServer;
use gcb_host::transport::RpcRequest;
use serde_json::json;
use tempfile::TempDir;

#[test]
fn checkpoint_ids_round_trip_and_old_long_ids_remain_distinct() {
    use gcb_host::snapshots::SnapshotStore;
    use std::fs;
    let data = TempDir::new().unwrap();
    let ws = TempDir::new().unwrap();
    let root = fs::canonicalize(ws.path()).unwrap();
    let store = SnapshotStore::new(data.path()).unwrap();
    let file = root.join("sample.txt");
    let original = b"\xEF\xBB\xBFbefore\r\n";
    for length in [47, 48, 51, 64, 128] {
        fs::write(&file, original).unwrap();
        let op = "x".repeat(length);
        let cp = store
            .capture_before_edit("s", "ws", &op, &root, &["sample.txt".into()])
            .unwrap();
        let list = store.list_session_checkpoints("s").unwrap();
        let saved = list.iter().find(|c| c.operation_id == op).unwrap();
        assert_eq!(saved.checkpoint_id, cp.checkpoint_id);
        fs::write(&file, "changed").unwrap();
        store
            .restore_checkpoint("s", &saved.checkpoint_id, &root)
            .unwrap_or_else(|e| panic!("operation length {length}: {e}"));
        assert_eq!(fs::read(&file).unwrap(), original);
        assert!(saved.checkpoint_id.len() <= 64);
    }

    // Existing installations can have directories up to 81 characters long.
    let prefix = format!("cp-1798369489451-{}", "a".repeat(47));
    for suffix in ["", "A", "B", "CDEFGHIJKLMNOPQRS"] {
        let id = format!("{prefix}{suffix}");
        let dir = data.path().join("snapshots").join("old").join(&id);
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("f_0.bak"), format!("old-{suffix}")).unwrap();
        fs::write(
            dir.join("manifest.json"),
            json!({
                "checkpointId":id, "workspaceId":"ws", "sessionId":"old",
                "createdAtMs":1798369489451u64, "operationId":suffix,
                "files":[{"relPath":"sample.txt","existedBefore":true,"backupFilename":"f_0.bak"}]
            })
            .to_string(),
        )
        .unwrap();
    }
    let list = store.list_session_checkpoints("old").unwrap();
    assert_eq!(list.len(), 4);
    for cp in list {
        store
            .restore_checkpoint("old", &cp.checkpoint_id, &root)
            .unwrap();
        assert_eq!(
            fs::read_to_string(&file).unwrap(),
            format!("old-{}", cp.operation_id)
        );
    }
}

#[test]
fn missing_second_backup_prevents_any_restore_write() {
    use gcb_host::snapshots::SnapshotStore;
    use std::fs;
    let data = TempDir::new().unwrap();
    let ws = TempDir::new().unwrap();
    let root = fs::canonicalize(ws.path()).unwrap();
    let store = SnapshotStore::new(data.path()).unwrap();
    for file in ["a", "b"] {
        fs::write(root.join(file), "before").unwrap();
    }
    let cp = store
        .capture_before_edit("s", "ws", "op", &root, &["a".into(), "b".into()])
        .unwrap();
    for file in ["a", "b"] {
        fs::write(root.join(file), "after").unwrap();
    }
    fs::remove_file(
        data.path()
            .join("snapshots/s")
            .join(&cp.checkpoint_id)
            .join("f_1.bak"),
    )
    .unwrap();
    assert!(store
        .restore_checkpoint("s", &cp.checkpoint_id, &root)
        .is_err());
    for file in ["a", "b"] {
        assert_eq!(fs::read_to_string(root.join(file)).unwrap(), "after");
    }
}

#[tokio::test]
async fn captures_pre_edit_checkpoint_and_restores_exact_original_file() {
    let data_dir = TempDir::new().unwrap();
    let ws_dir = TempDir::new().unwrap();
    let target_file = ws_dir.path().join("hello.txt");
    let original_bytes = b"\xEF\xBB\xBFline1\r\nline2\r\n";
    std::fs::write(&target_file, original_bytes).unwrap();

    std::env::set_var("GCB_TEST_PICKER_PATH", ws_dir.path());
    let server = HostServer::new(data_dir.path().to_path_buf()).unwrap();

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
    let ws_id = res["workspace"]["workspaceId"]
        .as_str()
        .or_else(|| res["workspaceId"].as_str())
        .unwrap()
        .to_string();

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
    assert!(std::fs::read_to_string(&target_file)
        .unwrap()
        .contains("MODIFIED"));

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
    let cps = list_resp.result.unwrap()["checkpoints"]
        .as_array()
        .unwrap()
        .clone();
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
