use gcb_host::rpc::HostServer;
use gcb_host::transport::{OutboundNativeFrame, RpcRequest};
use serde_json::{json, Value};
use std::fs;
use tempfile::tempdir;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::sync::mpsc;

async fn rpc_raw(server: &HostServer, id: &str, method: &str, params: Value) -> gcb_host::transport::RpcResponse {
    server
        .handle_request(RpcRequest {
            v: 1,
            id: id.to_string(),
            method: method.to_string(),
            params,
        })
        .await
}

async fn rpc(server: &HostServer, id: &str, method: &str, params: Value) -> Value {
    let resp = rpc_raw(server, id, method, params).await;
    assert!(resp.ok, "RPC '{method}' failed: {:?}", resp.error);
    resp.result.expect("missing result")
}

async fn http_post_raw(port: u16, path: &str, headers: &[(&str, &str)], body: &str) -> (u16, String) {
    let mut stream = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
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
    let status_code = head
        .lines()
        .next()
        .unwrap_or("")
        .split_whitespace()
        .nth(1)
        .and_then(|s| s.parse::<u16>().ok())
        .unwrap_or(0);
    (status_code, resp_body.to_string())
}

fn spawn_mock_browser_extension(server: HostServer) -> mpsc::UnboundedSender<OutboundNativeFrame> {
    let (tx, mut rx) = mpsc::unbounded_channel::<OutboundNativeFrame>();
    server.attach_outbound_sender(tx.clone());
    tokio::spawn(async move {
        while let Some(frame) = rx.recv().await {
            let OutboundNativeFrame::Command(cmd) = frame else {
                continue;
            };
            if !cmd.method.starts_with("browser.") {
                continue;
            }
            let req_id = cmd.params["requestId"].as_str().unwrap_or("").to_string();
            let result = match cmd.method.as_str() {
                "browser.list_tabs" => json!({
                    "ok": true,
                    "count": 1,
                    "tabs": [{
                        "tabId": 42,
                        "title": "Google Flow",
                        "url": "https://flow.google.com/project/demo",
                        "active": true,
                        "discarded": false
                    }]
                }),
                "browser.screenshot" => json!({
                    "ok": true,
                    "tabId": 42,
                    "title": "Google Flow",
                    "url": "https://flow.google.com/project/demo",
                    "mimeType": "image/jpeg",
                    "width": 640,
                    "height": 360,
                    "bytes": 4,
                    "imageBase64": "AQIDBA=="
                }),
                "browser.read_page" => json!({
                    "ok": true,
                    "tabId": 42,
                    "url": "https://flow.google.com/project/demo",
                    "title": "Google Flow",
                    "text": "Create video",
                    "interactiveCount": 1,
                    "elements": [{ "ref": 1, "tag": "button", "text": "Generate", "x": 120, "y": 80 }]
                }),
                "browser.act" => json!({
                    "ok": true,
                    "action": cmd.params["args"]["action"],
                    "tabId": 42
                }),
                "browser.eval" => json!({
                    "ok": true,
                    "tabId": 42,
                    "valueType": "string",
                    "value": "ok-eval"
                }),
                _ => json!({
                    "ok": false,
                    "error": { "code": "TOOL_NOT_FOUND", "message": "unknown" }
                }),
            };
            let _ = server
                .handle_request(RpcRequest {
                    v: 1,
                    id: format!("res-{req_id}"),
                    method: "browser.result".to_string(),
                    params: json!({ "requestId": req_id, "result": result }),
                })
                .await;
        }
    });
    tx
}

#[tokio::test]
async fn browser_tools_policy_save_path_and_mcp_image_content() {
    let data_dir = tempdir().unwrap();
    let ws_dir = tempdir().unwrap();
    let server = HostServer::new(data_dir.path().to_path_buf()).unwrap();
    let _tx = spawn_mock_browser_extension(server.clone());

    // Authorize workspace
    std::env::set_var("GCB_ALLOW_EXPLICIT_WORKSPACE_PATH", "1");
    let ws = rpc(
        &server,
        "pick",
        "workspace.pick",
        json!({ "allowSendToGemini": true, "testDirectoryPath": ws_dir.path().to_string_lossy() }),
    )
    .await;
    let ws_id = ws["workspace"]["workspaceId"]
        .as_str()
        .or_else(|| ws["workspaceId"].as_str())
        .unwrap()
        .to_string();

    // Bind Ask & Agent sessions
    rpc(
        &server,
        "bind-ask",
        "session.bind",
        json!({ "sessionId": "s-ask", "workspaceId": ws_id, "mode": "ask" }),
    )
    .await;
    rpc(
        &server,
        "bind-agent",
        "session.bind",
        json!({ "sessionId": "s-agent", "workspaceId": ws_id, "mode": "agent" }),
    )
    .await;

    // 1. Ask mode allows browser_list_tabs and browser_screenshot (without savePath), denies savePath and browser_act
    let tabs = rpc(
        &server,
        "t1",
        "tool.call",
        json!({ "sessionId": "s-ask", "workspaceId": ws_id, "operationId": "op-1", "name": "browser_list_tabs", "args": {} }),
    )
    .await;
    assert_eq!(tabs["count"], 1);

    let shot_ask = rpc(
        &server,
        "t2",
        "tool.call",
        json!({ "sessionId": "s-ask", "workspaceId": ws_id, "operationId": "op-2", "name": "browser_screenshot", "args": { "tabId": 42 } }),
    )
    .await;
    assert_eq!(shot_ask["imageBase64"], "AQIDBA==");

    let shot_save_ask = rpc_raw(
        &server,
        "t3",
        "tool.call",
        json!({ "sessionId": "s-ask", "workspaceId": ws_id, "operationId": "op-3", "name": "browser_screenshot", "args": { "tabId": 42, "savePath": "shots/a.jpg" } }),
    )
    .await;
    assert!(!shot_save_ask.ok);

    let act_ask = rpc_raw(
        &server,
        "t4",
        "tool.call",
        json!({ "sessionId": "s-ask", "workspaceId": ws_id, "operationId": "op-4", "name": "browser_act", "args": { "action": "click", "ref": 1 } }),
    )
    .await;
    assert!(!act_ask.ok);

    // 2. Agent mode saves screenshot safely into workspace and blocks path traversal
    let shot_saved = rpc(
        &server,
        "t5",
        "tool.call",
        json!({ "sessionId": "s-agent", "workspaceId": ws_id, "operationId": "op-5", "name": "browser_screenshot", "args": { "tabId": 42, "savePath": "debug/flow.jpg" } }),
    )
    .await;
    assert_eq!(shot_saved["savedPath"], "debug/flow.jpg");
    assert_eq!(shot_saved["savedBytes"], 4);
    assert_eq!(fs::read(ws_dir.path().join("debug/flow.jpg")).unwrap(), vec![1, 2, 3, 4]);

    let shot_escape = rpc_raw(
        &server,
        "t6",
        "tool.call",
        json!({ "sessionId": "s-agent", "workspaceId": ws_id, "operationId": "op-6", "name": "browser_screenshot", "args": { "tabId": 42, "savePath": "../escape.jpg" } }),
    )
    .await;
    assert!(!shot_escape.ok);

    // 3. Agent mode executes browser_act directly, but requires approval for browser_eval
    let act_ok = rpc(
        &server,
        "t7",
        "tool.call",
        json!({ "sessionId": "s-agent", "workspaceId": ws_id, "operationId": "op-7", "name": "browser_act", "args": { "action": "click", "ref": 1 } }),
    )
    .await;
    assert_eq!(act_ok["ok"], true);

    let eval_denied = rpc_raw(
        &server,
        "t8",
        "tool.call",
        json!({ "sessionId": "s-agent", "workspaceId": ws_id, "operationId": "op-8", "name": "browser_eval", "args": { "expression": "document.title" } }),
    )
    .await;
    assert!(!eval_denied.ok);

    let prev = rpc(
        &server,
        "t9",
        "tool.preview",
        json!({ "sessionId": "s-agent", "workspaceId": ws_id, "operationId": "op-9", "name": "browser_eval", "args": { "expression": "document.title" } }),
    )
    .await;
    assert_eq!(prev["requiresApproval"], true);

    let appr = rpc(
        &server,
        "t10",
        "tool.approve",
        json!({ "sessionId": "s-agent", "workspaceId": ws_id, "operationId": "op-9", "name": "browser_eval", "args": { "expression": "document.title" }, "decision": "allow_once" }),
    )
    .await;
    let approval_id = appr["approvalId"].as_str().unwrap().to_string();
    let eval_ok = rpc(
        &server,
        "t11",
        "tool.call",
        json!({ "sessionId": "s-agent", "workspaceId": ws_id, "operationId": "op-9", "approvalId": approval_id, "name": "browser_eval", "args": { "expression": "document.title" } }),
    )
    .await;
    assert_eq!(eval_ok["value"], "ok-eval");

    // 4. Loopback MCP returns native image content block for browser_screenshot
    let cfg = rpc(
        &server,
        "mcp-on",
        "mcp_server.configure",
        json!({ "enabled": true, "port": 0 }),
    )
    .await;
    let port = cfg["port"].as_u64().unwrap() as u16;
    let token = cfg["token"].as_str().unwrap().to_string();
    let auth_header = format!("Bearer {token}");

    let (st_list, body_list) = http_post_raw(
        port,
        "/mcp",
        &[("Authorization", &auth_header)],
        &json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/list", "params": {} }).to_string(),
    )
    .await;
    assert_eq!(st_list, 200);
    let list_json: Value = serde_json::from_str(&body_list).unwrap();
    let names: Vec<&str> = list_json["result"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|t| t["name"].as_str())
        .collect();
    assert!(names.contains(&"browser_list_tabs"));
    assert!(names.contains(&"browser_screenshot"));
    assert!(names.contains(&"browser_read_page"));
    assert!(names.contains(&"browser_act"));
    assert!(names.contains(&"browser_eval"));

    let (st_shot, body_shot) = http_post_raw(
        port,
        "/mcp",
        &[("Authorization", &auth_header)],
        &json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "tools/call",
            "params": { "name": "browser_screenshot", "arguments": { "tabId": 42 } }
        })
        .to_string(),
    )
    .await;
    assert_eq!(st_shot, 200);
    let shot_json: Value = serde_json::from_str(&body_shot).unwrap();
    let content = shot_json["result"]["content"].as_array().unwrap();
    assert_eq!(content.len(), 2);
    assert_eq!(content[0]["type"], "text");
    assert!(!content[0]["text"].as_str().unwrap().contains("AQIDBA=="));
    assert_eq!(content[1]["type"], "image");
    assert_eq!(content[1]["mimeType"], "image/jpeg");
    assert_eq!(content[1]["data"], "AQIDBA==");
    assert_eq!(shot_json["result"]["structuredContent"]["imageAttached"], true);

    // 5. Disabling browserControlEnabled via hello blocks browser tools cleanly
    rpc(
        &server,
        "hello-off",
        "hello",
        json!({ "protocolVersion": 1, "browserControlEnabled": false }),
    )
    .await;
    let disabled = rpc_raw(
        &server,
        "t12",
        "tool.call",
        json!({ "sessionId": "s-ask", "workspaceId": ws_id, "operationId": "op-12", "name": "browser_list_tabs", "args": {} }),
    )
    .await;
    assert!(!disabled.ok);
}
