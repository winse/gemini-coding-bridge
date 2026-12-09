use gcb_host::history::HISTORY_CHUNK_CHARS;
use gcb_host::rpc::HostServer;
use gcb_host::transport::RpcRequest;
use serde_json::{json, Value};
use tempfile::TempDir;

async fn call(server: &HostServer, method: &str, params: Value) -> Option<Value> {
    server
        .handle_request(RpcRequest {
            v: 1,
            id: method.into(),
            method: method.into(),
            params,
        })
        .await
        .result
}

/// Uploads `doc` the same way the extension does (ordered chunks) and returns the last response.
async fn put(server: &HostServer, account: &str, session: &str, doc: &Value) -> Option<Value> {
    let text = serde_json::to_string(doc).unwrap();
    let chars: Vec<char> = text.chars().collect();
    let chunks: Vec<String> = chars
        .chunks(HISTORY_CHUNK_CHARS)
        .map(|c| c.iter().collect())
        .collect();
    let mut last = None;
    for (i, data) in chunks.iter().enumerate() {
        last = call(
            server,
            "history.put",
            json!({
                "accountKey": account,
                "accountLabel": "Alice <alice@gmail.com>",
                "sessionId": session,
                "uploadId": "up-1",
                "index": i,
                "count": chunks.len(),
                "data": data,
            }),
        )
        .await;
        last.as_ref()?;
    }
    last
}

async fn get_all(server: &HostServer, account: &str, session: &str) -> Option<Value> {
    let mut offset = 0usize;
    let mut text = String::new();
    loop {
        let r = call(
            server,
            "history.get",
            json!({ "accountKey": account, "sessionId": session, "offset": offset }),
        )
        .await?;
        if r["exists"] != json!(true) {
            return None;
        }
        let data = r["data"].as_str().unwrap();
        text.push_str(data);
        offset += data.chars().count();
        if r["done"] == json!(true) {
            break;
        }
    }
    serde_json::from_str(&text).ok()
}

fn checkpoint(session: &str, conv: &str, updated: u64, padding: usize) -> Value {
    json!({
        "sessionId": session,
        "platform": "gemini",
        "title": "会话标题 · 你好",
        "projectName": "gemini-coding-bridge",
        "round": 3,
        "state": "COMPLETED",
        "updatedAtMs": updated,
        "binding": { "conversationKey": conv, "tabId": 1, "documentId": "d", "workspaceId": "ws-1" },
        "messages": [{ "id": "m1", "role": "user", "parts": [{ "kind": "text", "text": "中".repeat(padding) }] }],
        "logs": [{ "summary": "x" }],
    })
}

#[tokio::test]
async fn large_checkpoint_roundtrips_through_chunks_and_survives_restart() {
    let dir = TempDir::new().unwrap();
    let a = HostServer::new(dir.path().to_path_buf()).unwrap();
    // ~300k CJK chars => multiple 40k-char chunks in both directions.
    let doc = checkpoint("s-abc-1", "conv:c1", 1000, 300_000);
    let r = put(&a, "alice@gmail.com", "s-abc-1", &doc).await.unwrap();
    assert_eq!(r["committed"], json!(true));

    // Another host process (browser restart / second profile) reads the same account DB.
    let b = HostServer::new(dir.path().to_path_buf()).unwrap();
    let got = get_all(&b, "alice@gmail.com", "s-abc-1").await.unwrap();
    assert_eq!(got, doc);

    let list = call(&b, "history.list", json!({ "accountKey": "alice@gmail.com" }))
        .await
        .unwrap();
    assert_eq!(list["total"], json!(1));
    assert_eq!(list["items"][0]["sessionId"], json!("s-abc-1"));
    assert_eq!(list["items"][0]["updatedAtMs"], json!(1000));
    assert_eq!(list["items"][0]["conversationKey"], json!("conv:c1"));
    assert_eq!(list["items"][0]["messageCount"], json!(1));
    assert_eq!(list["label"], json!("Alice <alice@gmail.com>"));
}

#[tokio::test]
async fn each_account_has_an_isolated_database() {
    let dir = TempDir::new().unwrap();
    let h = HostServer::new(dir.path().to_path_buf()).unwrap();
    put(&h, "alice@gmail.com", "s-1", &checkpoint("s-1", "conv:a", 10, 5)).await.unwrap();
    put(&h, "Bob@Gmail.com", "s-2", &checkpoint("s-2", "conv:b", 20, 5)).await.unwrap();

    let alice = call(&h, "history.list", json!({ "accountKey": "alice@gmail.com" })).await.unwrap();
    let bob = call(&h, "history.list", json!({ "accountKey": "bob@gmail.com" })).await.unwrap();
    assert_eq!(alice["total"], json!(1));
    assert_eq!(alice["items"][0]["sessionId"], json!("s-1"));
    assert_eq!(bob["total"], json!(1));
    assert_eq!(bob["items"][0]["sessionId"], json!("s-2"));

    // Alice cannot read Bob's session through her own account key.
    assert!(get_all(&h, "alice@gmail.com", "s-2").await.is_none());

    assert!(dir.path().join("accounts").join("alice@gmail.com").join("checkpoints").join("s-1.json").exists());
    assert!(dir.path().join("accounts").join("bob@gmail.com").join("checkpoints").join("s-2.json").exists());

    let accounts = call(&h, "history.accounts", json!({})).await.unwrap();
    assert_eq!(accounts["accounts"].as_array().unwrap().len(), 2);
}

#[tokio::test]
async fn delete_removes_session_but_keeps_safety_copy_and_overwrite_keeps_daily_backup() {
    let dir = TempDir::new().unwrap();
    let h = HostServer::new(dir.path().to_path_buf()).unwrap();
    put(&h, "alice@gmail.com", "s-1", &checkpoint("s-1", "conv:a", 10, 5)).await.unwrap();
    // Overwrite with a "worse" checkpoint: previous version must survive in backups/.
    put(&h, "alice@gmail.com", "s-1", &checkpoint("s-1", "conv:a", 20, 1)).await.unwrap();
    let backups = dir.path().join("accounts").join("alice@gmail.com").join("backups");
    let n_backups = std::fs::read_dir(&backups)
        .unwrap()
        .filter(|e| e.as_ref().unwrap().file_name().to_string_lossy().starts_with("s-1.d"))
        .count();
    assert_eq!(n_backups, 1);

    let del = call(&h, "history.delete", json!({ "accountKey": "alice@gmail.com", "sessionId": "s-1" }))
        .await
        .unwrap();
    assert_eq!(del["deleted"], json!(true));
    assert!(get_all(&h, "alice@gmail.com", "s-1").await.is_none());
    assert!(backups.join("s-1.deleted.json").exists());
    let list = call(&h, "history.list", json!({ "accountKey": "alice@gmail.com" })).await.unwrap();
    assert_eq!(list["total"], json!(0));
}

#[tokio::test]
async fn rejects_unsafe_keys_and_broken_uploads() {
    let dir = TempDir::new().unwrap();
    let h = HostServer::new(dir.path().to_path_buf()).unwrap();
    for bad in ["../evil", "a/b", "", "..", "a\\b", ".hidden"] {
        assert!(
            call(&h, "history.list", json!({ "accountKey": bad })).await.is_none(),
            "accountKey {bad:?} must be rejected"
        );
    }
    for bad in ["../x", "a/b", ".x", ""] {
        assert!(
            call(&h, "history.get", json!({ "accountKey": "alice@gmail.com", "sessionId": bad }))
                .await
                .is_none(),
            "sessionId {bad:?} must be rejected"
        );
    }

    // Payload whose sessionId differs from the declared one is rejected.
    let wrong = checkpoint("s-other", "conv:a", 1, 1);
    assert!(put(&h, "alice@gmail.com", "s-1", &wrong).await.is_none());

    // Out-of-order chunk is rejected and nothing is committed.
    let r = call(
        &h,
        "history.put",
        json!({ "accountKey": "alice@gmail.com", "sessionId": "s-1", "uploadId": "u", "index": 1, "count": 2, "data": "{}" }),
    )
    .await;
    assert!(r.is_none());
    assert!(get_all(&h, "alice@gmail.com", "s-1").await.is_none());
}

#[tokio::test]
async fn index_is_rebuilt_from_checkpoints_when_missing() {
    let dir = TempDir::new().unwrap();
    let h = HostServer::new(dir.path().to_path_buf()).unwrap();
    put(&h, "alice@gmail.com", "s-1", &checkpoint("s-1", "conv:a", 10, 5)).await.unwrap();
    std::fs::remove_file(dir.path().join("accounts").join("alice@gmail.com").join("account.json")).unwrap();
    let list = call(&h, "history.list", json!({ "accountKey": "alice@gmail.com" })).await.unwrap();
    assert_eq!(list["total"], json!(1));
    assert_eq!(list["items"][0]["sessionId"], json!("s-1"));
}
