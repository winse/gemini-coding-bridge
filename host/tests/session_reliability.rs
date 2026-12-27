use gcb_host::rpc::HostServer;
use gcb_host::transport::{RpcRequest, RpcResponse};
use serde_json::{json, Value};
use std::fs;
use tempfile::TempDir;

async fn rpc(server: &HostServer, method: &str, params: Value) -> RpcResponse {
    server
        .handle_request(RpcRequest {
            v: 1,
            id: method.into(),
            method: method.into(),
            params,
        })
        .await
}
async fn call(server: &HostServer, method: &str, params: Value) -> Value {
    let response = rpc(server, method, params).await;
    assert!(response.ok, "{method}: {:?}", response.error);
    response.result.unwrap()
}

async fn pick(server: &HostServer, ws: &TempDir) -> String {
    std::env::set_var("GCB_TEST_PICKER_PATH", ws.path());
    let info = call(server, "workspace.pick", json!({"allowSendToGemini":true})).await;
    info["workspace"]["workspaceId"]
        .as_str()
        .or_else(|| info["workspaceId"].as_str())
        .unwrap()
        .into()
}

async fn edit(server: &HostServer, sid: &str, ws: &str, op: &str) -> Value {
    call(server,"tool.call",json!({"sessionId":sid,"workspaceId":ws,"operationId":op,"name":"edit_files","args":{"edits":[{"path":"same.txt","oldText":"before","newText":"after"}]}})).await
}

#[tokio::test]
async fn multi_folder_undo_and_background_job_status_survive_rebind() {
    let data = TempDir::new().unwrap();
    let a = TempDir::new().unwrap();
    let b = TempDir::new().unwrap();
    for dir in [&a, &b] {
        fs::write(dir.path().join("same.txt"), "before").unwrap();
    }
    let host = HostServer::new(data.path().into()).unwrap();
    let wa = pick(&host, &a).await;
    let wb = pick(&host, &b).await;
    let parent =
        json!({"sessionId":"parent","workspaceId":wa,"mode":"agent","includeBootstrap":false});
    call(&host, "session.bind", parent.clone()).await;
    call(
        &host,
        "session.bind",
        json!({"sessionId":"child","parentSessionId":"parent","workspaceId":wb,"mode":"agent"}),
    )
    .await;
    let one = edit(&host, "parent", &wa, "op-a").await;
    let two = edit(&host, "child", &wb, "op-b").await;
    let query = json!({"sessionId":"parent"});
    let cps = call(&host, "workspace.list_checkpoints", query.clone()).await;
    assert_eq!(cps["checkpoints"][1]["checkpointId"], two["checkpointId"]);
    let mut cmd = json!({"sessionId":"parent","workspaceId":wa,"operationId":"version","name":"start_job","args":{"program":"git","args":["--version"]}});
    let approval = call(&host, "tool.approve", cmd.clone()).await;
    cmd["approvalId"] = approval["approvalId"].clone();
    let job = call(&host, "tool.call", cmd).await;
    let mut finished = false;
    for _ in 0..30 {
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        let result = call(
            &host,
            "job.poll",
            json!({"sessionId":"parent","workspaceId":wa,"jobId":job["jobId"],"waitMs":200}),
        )
        .await;
        if result["running"] == false {
            assert_eq!(result["exitCode"], 0);
            finished = true;
            break;
        }
    }
    assert!(finished);
    assert_eq!(
        call(&host, "logs.export", query.clone()).await["session"]["lastTestStatus"],
        "pending_retest"
    );
    call(&host, "session.bind", parent).await;
    let log = call(&host, "logs.export", query.clone()).await;
    assert_eq!(log["session"]["lastTestStatus"], "pending_retest");
    assert!(!log["session"]["modifiedFiles"]
        .as_array()
        .unwrap()
        .is_empty());
    call(&host, "session.close", query.clone()).await;
    drop(host);
    let host = HostServer::new(data.path().into()).unwrap();
    let restore_b =
        json!({"sessionId":"parent","workspaceId":wb,"checkpointId":two["checkpointId"]});
    let restore_a =
        json!({"sessionId":"parent","workspaceId":wa,"checkpointId":one["checkpointId"]});
    assert!(
        !rpc(
            &host,
            "workspace.restore_checkpoint",
            json!({"sessionId":"parent","workspaceId":wa,"checkpointId":two["checkpointId"]})
        )
        .await
        .ok
    );
    let file = |ws: &TempDir| fs::read_to_string(ws.path().join("same.txt")).unwrap();
    assert_eq!(file(&a), "after");
    fs::write(b.path().join("same.txt"), "manual edit").unwrap();
    assert!(
        !rpc(&host, "workspace.restore_checkpoint", restore_b.clone())
            .await
            .ok
    );
    assert_eq!(file(&b), "manual edit");
    fs::write(b.path().join("same.txt"), "after").unwrap();
    call(&host, "workspace.restore_checkpoint", restore_b.clone()).await;
    assert_eq!(file(&a), "after");
    assert_eq!(file(&b), "before");
    fs::write(b.path().join("same.txt"), "later").unwrap();
    call(&host, "workspace.restore_checkpoint", restore_b).await;
    assert_eq!(file(&b), "later");
    let cps = call(&host, "workspace.list_checkpoints", query.clone()).await;
    assert_eq!(cps["checkpoints"].as_array().unwrap().len(), 1);
    assert_eq!(cps["checkpoints"][0]["checkpointId"], one["checkpointId"]);
    call(&host, "workspace.restore_checkpoint", restore_a).await;
    assert_eq!(file(&a), "before");
    assert_eq!(file(&b), "later");
    assert_eq!(
        call(&host, "workspace.list_checkpoints", query).await["checkpoints"],
        json!([])
    );
}
