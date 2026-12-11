use gcb_host::rpc::HostServer;
use gcb_host::transport::RpcRequest;
use serde_json::{json, Value};
use std::fs;
use tempfile::tempdir;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

async fn rpc(server: &HostServer, id: &str, method: &str, params: Value) -> Value {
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

async fn http_post_raw(
    port: u16,
    path: &str,
    headers: &[(&str, &str)],
    body: &str,
) -> (u16, String) {
    let mut stream = TcpStream::connect(("127.0.0.1", port))
        .await
        .expect("connect loopback mcp");
    let mut req = format!(
        "POST {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n",
        body.len()
    );
    for (k, v) in headers {
        req.push_str(&format!("{k}: {v}\r\n"));
    }
    req.push_str("\r\n");
    req.push_str(body);
    stream.write_all(req.as_bytes()).await.unwrap();
    stream.flush().await.unwrap();

    let mut raw = Vec::new();
    stream.read_to_end(&mut raw).await.unwrap();
    let text = String::from_utf8_lossy(&raw).to_string();
    let (head, resp_body) = text.split_once("\r\n\r\n").unwrap_or((&text, ""));
    let status_line = head.lines().next().unwrap_or("");
    let status_code = status_line
        .split_whitespace()
        .nth(1)
        .and_then(|s| s.parse::<u16>().ok())
        .unwrap_or(0);
    (status_code, resp_body.to_string())
}

#[tokio::test]
async fn v7_p2_loopback_mcp_server_security_search_and_lease_mutex() {
    let data_dir = tempdir().unwrap();
    let ws_dir = tempdir().unwrap();
    fs::write(
        ws_dir.path().join("hello.rs"),
        "pub fn greet() -> &'static str {\n    \"hello_v7_loopback\"\n}\n",
    )
    .unwrap();

    let server = HostServer::new(data_dir.path().to_path_buf()).unwrap();

    // 1. Default OFF
    let init_status = rpc(&server, "1", "mcp_server.status", json!({})).await;
    assert_eq!(init_status["enabled"], false);
    assert_eq!(init_status["host"], "127.0.0.1");

    // Authorize workspace
    std::env::set_var("GCB_TEST_PICKER_PATH", ws_dir.path());
    let ws = rpc(
        &server,
        "2",
        "workspace.pick",
        json!({ "allowSendToGemini": true, "testDirectoryPath": ws_dir.path().to_string_lossy() }),
    )
    .await;
    let workspace_id = ws["workspace"]["workspaceId"].as_str().or_else(|| ws["workspaceId"].as_str()).unwrap().to_string();

    // 2. Enable on ephemeral loopback port (port: 0)
    let cfg = rpc(
        &server,
        "3",
        "mcp_server.configure",
        json!({ "enabled": true, "port": 0 }),
    )
    .await;
    assert_eq!(cfg["enabled"], true);
    let port = cfg["port"].as_u64().unwrap() as u16;
    let token = cfg["token"].as_str().unwrap().to_string();
    assert!(port > 0);
    assert_eq!(token.len(), 64);

    // 3. Security: missing token -> 401
    let init_body = json!({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}}).to_string();
    let (code_no_auth, _) = http_post_raw(port, "/mcp", &[], &init_body).await;
    assert_eq!(code_no_auth, 401);

    // Security: wrong token -> 401
    let (code_bad_auth, _) = http_post_raw(
        port,
        "/mcp",
        &[("Authorization", "Bearer deadbeef")],
        &init_body,
    )
    .await;
    assert_eq!(code_bad_auth, 401);

    // Security: malicious Origin -> 403 even with valid token
    let bearer = format!("Bearer {token}");
    let (code_evil_origin, _) = http_post_raw(
        port,
        "/mcp",
        &[
            ("Authorization", &bearer),
            ("Origin", "https://evil.com"),
        ],
        &init_body,
    )
    .await;
    assert_eq!(code_evil_origin, 403);

    let (code_spoof_origin, _) = http_post_raw(
        port,
        "/mcp",
        &[
            ("Authorization", &bearer),
            ("Origin", "http://localhost.evil.com"),
        ],
        &init_body,
    )
    .await;
    assert_eq!(code_spoof_origin, 403);

    // 4. Valid MCP initialize + tools/list
    let (code_init, body_init) = http_post_raw(
        port,
        "/mcp",
        &[
            ("Authorization", &bearer),
            ("Origin", "http://127.0.0.1:5173"),
        ],
        &init_body,
    )
    .await;
    assert_eq!(code_init, 200);
    let init_json: Value = serde_json::from_str(&body_init).unwrap();
    assert_eq!(init_json["result"]["protocolVersion"], "2025-03-26");
    assert_eq!(init_json["result"]["serverInfo"]["name"], "gcb-host");

    let list_body = json!({"jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {}}).to_string();
    let (code_list, body_list) =
        http_post_raw(port, "/mcp", &[("Authorization", &bearer)], &list_body).await;
    assert_eq!(code_list, 200);
    let list_json: Value = serde_json::from_str(&body_list).unwrap();
    let tool_names: Vec<&str> = list_json["result"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|t| t["name"].as_str())
        .collect();
    assert!(tool_names.contains(&"search"));
    assert!(tool_names.contains(&"edit_files"));

    // 5. Live tools/call -> search hits in-memory index
    let search_body = json!({
        "jsonrpc": "2.0",
        "id": 3,
        "method": "tools/call",
        "params": {
            "name": "search",
            "arguments": { "query": "hello_v7_loopback" }
        }
    })
    .to_string();
    let (code_search, body_search) = http_post_raw(
        port,
        &format!("/mcp?workspace={workspace_id}"),
        &[("Authorization", &bearer)],
        &search_body,
    )
    .await;
    assert_eq!(code_search, 200);
    let search_json: Value = serde_json::from_str(&body_search).unwrap();
    assert_eq!(search_json["result"]["isError"], false);
    assert!(search_json["result"]["structuredContent"]["matches"]
        .as_array()
        .unwrap()
        .iter()
        .any(|m| m["path"] == "hello.rs"));

    // 6. Mutual exclusion with PathLeaseRegistry:
    // Bind an active web Agent session & edit hello.rs so it holds a write lease on hello.rs
    let _bind = rpc(
        &server,
        "4",
        "session.bind",
        json!({
            "sessionId": "web_agent_sess_1",
            "workspaceId": workspace_id,
            "mode": "edit"
        }),
    )
    .await;
    let preview = rpc(
        &server,
        "5",
        "tool.preview",
        json!({
            "sessionId": "web_agent_sess_1",
            "workspaceId": workspace_id,
            "operationId": "op_lock_1",
            "name": "edit_files",
            "args": {
                "edits": [{
                    "path": "hello.rs",
                    "oldText": "hello_v7_loopback",
                    "newText": "hello_locked_by_web"
                }]
            }
        }),
    )
    .await;
    let approval = rpc(
        &server,
        "6",
        "tool.approve",
        json!({
            "sessionId": "web_agent_sess_1",
            "workspaceId": workspace_id,
            "operationId": "op_lock_1",
            "name": "edit_files",
            "args": {
                "edits": [{
                    "path": "hello.rs",
                    "oldText": "hello_v7_loopback",
                    "newText": "hello_locked_by_web"
                }]
            }
        }),
    )
    .await;
    let _ = preview;
    let _exec = rpc(
        &server,
        "7",
        "tool.call",
        json!({
            "sessionId": "web_agent_sess_1",
            "workspaceId": workspace_id,
            "operationId": "op_lock_1",
            "approvalId": approval["approvalId"],
            "name": "edit_files",
            "args": {
                "edits": [{
                    "path": "hello.rs",
                    "oldText": "hello_v7_loopback",
                    "newText": "hello_locked_by_web"
                }]
            }
        }),
    )
    .await;

    // External MCP client attempting to edit the leased file must be rejected!
    let edit_body = json!({
        "jsonrpc": "2.0",
        "id": 4,
        "method": "tools/call",
        "params": {
            "name": "edit_files",
            "arguments": {
                "edits": [{
                    "path": "hello.rs",
                    "oldText": "hello_locked_by_web",
                    "newText": "hello_from_mcp"
                }]
            }
        }
    })
    .to_string();
    let (code_locked, body_locked) =
        http_post_raw(port, "/mcp", &[("Authorization", &bearer)], &edit_body).await;
    assert_eq!(code_locked, 200);
    let locked_json: Value = serde_json::from_str(&body_locked).unwrap();
    assert_eq!(locked_json["result"]["isError"], true);
    let err_text = locked_json["result"]["content"][0]["text"].as_str().unwrap();
    assert!(
        err_text.contains("PATCH_CONFLICT") || err_text.contains("locked"),
        "expected lease conflict error, got: {err_text}"
    );

    // Release session leases -> external MCP edit succeeds!
    let _ = rpc(
        &server,
        "8",
        "session.close",
        json!({ "sessionId": "web_agent_sess_1" }),
    )
    .await;
    let (code_edit_ok, body_edit_ok) =
        http_post_raw(port, "/mcp", &[("Authorization", &bearer)], &edit_body).await;
    assert_eq!(code_edit_ok, 200);
    let edit_ok_json: Value = serde_json::from_str(&body_edit_ok).unwrap();
    assert_eq!(edit_ok_json["result"]["isError"], false);
    assert!(fs::read_to_string(ws_dir.path().join("hello.rs"))
        .unwrap()
        .contains("hello_from_mcp"));

    // 7. Disable cleanly
    let off = rpc(
        &server,
        "9",
        "mcp_server.configure",
        json!({ "enabled": false }),
    )
    .await;
    assert_eq!(off["enabled"], false);
    server.shutdown().await;
}
