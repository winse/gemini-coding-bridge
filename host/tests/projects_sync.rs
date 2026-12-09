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

#[tokio::test]
async fn projects_roundtrip_is_shared_across_host_instances() {
    let data_dir = TempDir::new().unwrap();
    let a = HostServer::new(data_dir.path().to_path_buf()).unwrap();

    let empty = call(&a, "projects.get", json!({})).await.unwrap();
    assert_eq!(empty["exists"], json!(false));

    let projects = json!([{
        "projectId": "proj-foundry",
        "name": "foundry",
        "primaryWorkspaceId": "ws-fc",
        "folderWorkspaceIds": ["ws-fc", "ws-of"]
    }]);
    let ok = call(&a, "projects.set", json!({ "projects": projects })).await.unwrap();
    assert_eq!(ok["ok"], json!(true));

    // A second host process (another browser) sharing the same data dir sees the same projects.
    let b = HostServer::new(data_dir.path().to_path_buf()).unwrap();
    let got = call(&b, "projects.get", json!({})).await.unwrap();
    assert_eq!(got["exists"], json!(true));
    assert_eq!(got["projects"], projects);

    // Invalid payloads are rejected.
    assert!(call(&b, "projects.set", json!({ "projects": "nope" })).await.is_none());
}
