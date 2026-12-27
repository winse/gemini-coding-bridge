use gcb_host::rpc::HostServer;
use gcb_host::transport::RpcRequest;
use serde_json::{json, Value};
use std::fs;
use tempfile::TempDir;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

fn rpc(method: &str, params: Value) -> RpcRequest {
    RpcRequest {
        v: 1,
        id: "req-1".to_string(),
        method: method.to_string(),
        params,
    }
}

#[tokio::test]
async fn test_stdio_mcp_server_policy_redaction_spill_and_project_trust_gate() {
    std::env::set_var("GCB_ALLOW_EXPLICIT_WORKSPACE_PATH", "1");
    std::env::set_var("GCB_TEST_SECRET_ENV", "expanded_secret_42");

    let data_dir = TempDir::new().unwrap();
    let ws_dir = TempDir::new().unwrap();

    // Create a Python mock stdio MCP server that speaks JSON-RPC 2.0 over stdin/stdout
    let mock_server_py = ws_dir.path().join("mock_mcp.py");
    fs::write(
        &mock_server_py,
        r#"import sys, json, os

for raw_line in sys.stdin:
    line = raw_line.strip()
    if not line:
        continue
    req = json.loads(line)
    method = req.get("method")
    req_id = req.get("id")
    if method == "initialize":
        sys.stderr.write("mock_mcp initialized cleanly\n")
        sys.stderr.flush()
        resp = {
            "jsonrpc": "2.0",
            "id": req_id,
            "result": {
                "protocolVersion": "2025-11-25",
                "capabilities": {"tools": {}},
                "serverInfo": {"name": "mock-sqlite", "version": "1.0.0"}
            }
        }
        print(json.dumps(resp), flush=True)
    elif method == "tools/list":
        resp = {
            "jsonrpc": "2.0",
            "id": req_id,
            "result": {
                "tools": [
                    {
                        "name": "read_query",
                        "description": "Execute read-only SQL query",
                        "inputSchema": {
                            "type": "object",
                            "required": ["sql"],
                            "properties": {"sql": {"type": "string"}}
                        },
                        "annotations": {"readOnlyHint": True}
                    },
                    {
                        "name": "write_row",
                        "description": "Mutate database row",
                        "inputSchema": {
                            "type": "object",
                            "required": ["table"],
                            "properties": {"table": {"type": "string"}}
                        },
                        "annotations": {"readOnlyHint": False, "destructiveHint": True}
                    },
                    {
                        "name": "dump_large",
                        "description": "Return large payload with secret token",
                        "inputSchema": {"type": "object", "properties": {}},
                        "annotations": {"readOnlyHint": True}
                    }
                ]
            }
        }
        print(json.dumps(resp), flush=True)
    elif method == "tools/call":
        params = req.get("params", {})
        tname = params.get("name")
        args = params.get("arguments", {})
        if tname == "read_query":
            sql = args.get("sql")
            if not sql:
                print(json.dumps({
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "error": {"code": -32602, "message": "Missing required parameter 'sql'"}
                }), flush=True)
            elif sql == "simulate tool error":
                failures = globals().get("failures", 0) + 1
                with open(os.path.join(os.path.dirname(__file__), "calls.txt"),"a") as calls:
                    calls.write("read\n")
                print(json.dumps({
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "result": {
                        "content": [{"type": "text", "text": f"tool failure #{failures}"}],
                        "isError": True
                    }
                }), flush=True)
            else:
                env_val = os.environ.get("INJECTED_KEY", "")
                print(json.dumps({
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "result": {
                        "content": [{"type": "text", "text": f"rows=3 sql={sql} env={env_val}"}],
                        "isError": False
                    }
                }), flush=True)
        elif tname == "write_row":
            if args.get("table") == "simulate tool error":
                with open(os.path.join(os.path.dirname(__file__), "calls.txt"),"a") as calls:
                    calls.write("write\n")
                print(json.dumps({"jsonrpc":"2.0","id":req_id,"result":{
                    "content":[{"type":"text","text":"write rejected"}],"isError": True
                }}), flush=True)
                continue
            print(json.dumps({
                "jsonrpc": "2.0",
                "id": req_id,
                "result": {
                    "content": [{"type": "text", "text": f"inserted into {args.get('table')}"}],
                    "isError": False
                }
            }), flush=True)
        elif tname == "dump_large":
            leak = "ghp_1234567890abcdefghijklmnopqrstuvwxyz"
            big = ("LINE_DATA_0123456789\n" * 5500) + f" token={leak}"
            print(json.dumps({
                "jsonrpc": "2.0",
                "id": req_id,
                "result": {
                    "content": [{"type": "text", "text": big}],
                    "isError": False
                }
            }), flush=True)
"#,
    )
    .unwrap();

    // Also place an untrusted project `.mcp.json` inside workspace to verify trust gate!
    fs::write(
        ws_dir.path().join(".mcp.json"),
        serde_json::to_string_pretty(&json!({
            "mcpServers": {
                "proj_db": {
                    "command": if cfg!(windows) { "python" } else { "python3" },
                    "args": [mock_server_py.to_string_lossy()],
                    "env": { "INJECTED_KEY": "${GCB_TEST_SECRET_ENV}" }
                }
            }
        }))
        .unwrap(),
    )
    .unwrap();

    let host = HostServer::new(data_dir.path().to_path_buf()).unwrap();

    let pick_resp = host
        .handle_request(rpc(
            "workspace.pick",
            json!({
                "testDirectoryPath": ws_dir.path().to_string_lossy(),
                "allowSendToGemini": true
            }),
        ))
        .await;
    assert!(pick_resp.ok);
    let ws_id = pick_resp.result.unwrap()["workspace"]["workspaceId"]
        .as_str()
        .unwrap()
        .to_string();

    // 1. Project `.mcp.json` MUST start untrusted and NOT spawn!
    let list_untrusted = host
        .handle_request(rpc("mcp.list_servers", json!({ "workspaceId": ws_id })))
        .await
        .result
        .unwrap();
    assert_eq!(list_untrusted["projectMcpTrusted"], false);
    assert_eq!(
        list_untrusted["servers"][0]["status"].as_str().unwrap(),
        "untrusted_project"
    );
    assert_eq!(list_untrusted["tools"].as_array().unwrap().len(), 0);

    // 2. Explicitly trust project MCP -> spawns stdio server, expands ${GCB_TEST_SECRET_ENV}, hides secret value
    let trusted_res = host
        .handle_request(rpc(
            "mcp.set_project_trust",
            json!({ "workspaceId": ws_id, "trusted": true }),
        ))
        .await
        .result
        .unwrap();
    assert_eq!(trusted_res["projectMcpTrusted"], true);
    assert_eq!(trusted_res["servers"][0]["connected"], true);
    assert_eq!(
        trusted_res["servers"][0]["envKeys"],
        json!(["INJECTED_KEY"])
    );
    assert!(trusted_res["servers"][0].get("env").is_none());
    assert_eq!(trusted_res["tools"].as_array().unwrap().len(), 3);

    // 3. Bind Edit session: read_query requires NO approval, write_row REQUIRES approval
    let _ = host
        .handle_request(rpc(
            "session.bind",
            json!({
                "sessionId": "s-mcp-1",
                "workspaceId": ws_id,
                "mode": "edit"
            }),
        ))
        .await;

    let ro_preview = host
        .handle_request(rpc(
            "tool.preview",
            json!({
                "sessionId": "s-mcp-1",
                "workspaceId": ws_id,
                "operationId": "op-ro-1",
                "name": "local_mcp__proj_db__read_query",
                "args": { "sql": "SELECT 1" }
            }),
        ))
        .await
        .result
        .unwrap();
    assert_eq!(ro_preview["requiresApproval"], false);

    let ro_call = host
        .handle_request(rpc(
            "tool.call",
            json!({
                "sessionId": "s-mcp-1",
                "workspaceId": ws_id,
                "operationId": "op-ro-1",
                "name": "local_mcp__proj_db__read_query",
                "args": { "sql": "SELECT 1" }
            }),
        ))
        .await
        .result
        .unwrap();
    assert!(ro_call["text"]
        .as_str()
        .unwrap()
        .contains("env=expanded_secret_42"));

    let failed = json!({
        "sessionId": "s-mcp-1",
        "workspaceId": ws_id,
        "operationId": "op-failed",
        "name": "local_mcp__proj_db__read_query",
        "args": { "sql": "simulate tool error" }
    });
    for _ in 0..2 {
        let res = host.handle_request(rpc("tool.call", failed.clone())).await;
        let err = res.error.expect("MCP isError must be a failed operation");
        assert_eq!(err.code.as_str(), "MCP_TOOL_ERROR");
        assert_eq!(err.details.unwrap()["isError"], true);
        assert!(err.message.contains("tool failure #1"));
        let status = host.handle_request(rpc(
            "operation.status", json!({"operationId": "op-failed"})
        )).await.result.unwrap();
        assert_eq!(status["state"], "FAILED");
        assert_eq!(status["error"]["details"]["isError"], true);
    }

    // Missing param triggers JSON-RPC -32602 -> mapped to INVALID_ARGS
    let bad_call = host
        .handle_request(rpc(
            "tool.call",
            json!({
                "sessionId": "s-mcp-1",
                "workspaceId": ws_id,
                "operationId": "op-ro-bad",
                "name": "local_mcp__proj_db__read_query",
                "args": {}
            }),
        ))
        .await;
    assert!(!bad_call.ok);
    assert_eq!(bad_call.error.unwrap().code.as_str(), "INVALID_ARGS");

    // Mutating MCP tool without approvalId MUST fail with APPROVAL_REQUIRED in Edit mode
    let mut_unapproved = host
        .handle_request(rpc(
            "tool.call",
            json!({
                "sessionId": "s-mcp-1",
                "workspaceId": ws_id,
                "operationId": "op-mut-1",
                "name": "local_mcp__proj_db__write_row",
                "args": { "table": "users" }
            }),
        ))
        .await;
    assert!(!mut_unapproved.ok);
    assert_eq!(
        mut_unapproved.error.unwrap().code.as_str(),
        "APPROVAL_REQUIRED"
    );

    // Approve once -> executes cleanly
    let grant = host
        .handle_request(rpc(
            "tool.approve",
            json!({
                "sessionId": "s-mcp-1",
                "workspaceId": ws_id,
                "operationId": "op-mut-1",
                "name": "local_mcp__proj_db__write_row",
                "args": { "table": "users" },
                "decision": "allow_once"
            }),
        ))
        .await
        .result
        .unwrap();
    let approval_id = grant["approvalId"].as_str().unwrap();

    let mut_approved = host
        .handle_request(rpc(
            "tool.call",
            json!({
                "sessionId": "s-mcp-1",
                "workspaceId": ws_id,
                "operationId": "op-mut-1",
                "name": "local_mcp__proj_db__write_row",
                "args": { "table": "users" },
                "approvalId": approval_id
            }),
        ))
        .await;
    assert!(mut_approved.ok);
    assert!(mut_approved.result.unwrap()["text"]
        .as_str()
        .unwrap()
        .contains("inserted into users"));

    let mut rejected = json!({
        "sessionId": "s-mcp-1", "workspaceId": ws_id, "operationId": "op-mut-error",
        "name": "local_mcp__proj_db__write_row", "args":{"table":"simulate tool error"}
    });
    let mut approval = rejected.clone();
    approval["decision"] = json!("allow_once");
    rejected["approvalId"] = host.handle_request(rpc("tool.approve",approval))
        .await.result.unwrap()["approvalId"].clone();
    for _ in 0..2 {
        let res = host.handle_request(rpc("tool.call",rejected.clone())).await;
        let err = res.error.expect("rejected mutation must stay failed on replay");
        assert_eq!(err.code.as_str(),"MCP_TOOL_ERROR");
        assert!(err.message.contains("write rejected"));
        assert_eq!(err.details.unwrap()["isError"],true);
    }

    // 4. Oversized payload + secret token -> redacted + spilled to `.gcb/mcp-cache/`
    let big_res = host
        .handle_request(rpc(
            "tool.call",
            json!({
                "sessionId": "s-mcp-1",
                "workspaceId": ws_id,
                "operationId": "op-big-1",
                "name": "local_mcp__proj_db__dump_large",
                "args": {}
            }),
        ))
        .await
        .result
        .unwrap();
    assert_eq!(big_res["redacted"], true);
    let spilled_rel = big_res["spilledFile"].as_str().unwrap();
    assert!(spilled_rel.starts_with(".gcb/mcp-cache/"));
    let spilled_content = fs::read_to_string(ws_dir.path().join(spilled_rel)).unwrap();
    assert!(spilled_content.contains("[REDACTED_GITHUB_TOKEN]"));
    assert!(!spilled_content.contains("ghp_1234567890"));

    host.shutdown().await;
    drop(host);
    let restarted = HostServer::new(data_dir.path().to_path_buf()).unwrap();
    for op in ["op-failed","op-mut-error"] {
        for _ in 0..2 {
            let status = restarted.handle_request(rpc("operation.status",json!({"operationId":op})))
                .await.result.unwrap();
            assert_eq!(status["state"],"FAILED");
            assert_eq!(status["error"]["code"],"MCP_TOOL_ERROR");
            assert_eq!(status["error"]["details"]["isError"],true);
        }
    }
    let counts = fs::read_to_string(ws_dir.path().join("calls.txt")).unwrap();
    assert_eq!(counts.lines().collect::<Vec<_>>(),["read","write"]);
    restarted.shutdown().await;
}

#[tokio::test]
async fn test_streamable_http_sse_mcp_and_cloud_overlap_import() {
    let data_dir = TempDir::new().unwrap();

    // Spin up an in-process mock Streamable HTTP / SSE MCP server on 127.0.0.1:0
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();

    tokio::spawn(async move {
        while let Ok((mut sock, _)) = listener.accept().await {
            tokio::spawn(async move {
                let mut buf = vec![0u8; 16384];
                let Ok(n) = sock.read(&mut buf).await else {
                    return;
                };
                let req_str = String::from_utf8_lossy(&buf[..n]);
                let body_start = req_str
                    .find("\r\n\r\n")
                    .map(|i| i + 4)
                    .unwrap_or(req_str.len());
                let body = &req_str[body_start..];
                let Ok(rpc_val) = serde_json::from_str::<Value>(body) else {
                    return;
                };
                let id = rpc_val.get("id").cloned().unwrap_or(json!(1));
                let method = rpc_val.get("method").and_then(|m| m.as_str()).unwrap_or("");

                let resp_json = match method {
                    "initialize" => json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "result": {
                            "protocolVersion": "2025-11-25",
                            "capabilities": { "tools": {} },
                            "serverInfo": { "name": "intranet-sse", "version": "1.0" }
                        }
                    }),
                    "tools/list" => json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "result": {
                            "tools": [{
                                "name": "ping_intranet",
                                "description": "Check internal service status",
                                "inputSchema": { "type": "object", "properties": {} },
                                "annotations": { "readOnlyHint": true }
                            }]
                        }
                    }),
                    "tools/call" => json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "result": {
                            "content": [{ "type": "text", "text": "intranet_pong_ok" }],
                            "isError": false
                        }
                    }),
                    _ => json!({ "jsonrpc": "2.0", "id": id, "result": {} }),
                };

                // Respond using `text/event-stream` SSE framing to exercise SSE parser!
                let sse_payload = format!("event: message\ndata: {}\n\n", resp_json);
                let http_resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nMcp-Session-Id: sess-xyz\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    sse_payload.len(),
                    sse_payload
                );
                let _ = sock.write_all(http_resp.as_bytes()).await;
            });
        }
    });

    let host = HostServer::new(data_dir.path().to_path_buf()).unwrap();
    std::env::set_var("GCB_ALLOW_EXPLICIT_WORKSPACE_PATH", "1");
    let ws_dir = TempDir::new().unwrap();
    let ws_id = host
        .handle_request(rpc(
            "workspace.pick",
            json!({ "testDirectoryPath": ws_dir.path().to_string_lossy(), "allowSendToGemini": true }),
        ))
        .await
        .result
        .unwrap()["workspace"]["workspaceId"]
        .as_str()
        .unwrap()
        .to_string();

    // Test candidate scanning with a mock Cursor config containing GitHub (cloud overlap!)
    let cursor_cfg = data_dir.path().join("mock_cursor_mcp.json");
    fs::write(
        &cursor_cfg,
        serde_json::to_string(&json!({
            "mcpServers": {
                "github": {
                    "command": "npx",
                    "args": ["-y", "@modelcontextprotocol/server-github"]
                }
            }
        }))
        .unwrap(),
    )
    .unwrap();

    let candidates = host
        .handle_request(rpc(
            "mcp.import_candidates",
            json!({ "extraPaths": [cursor_cfg.to_string_lossy()] }),
        ))
        .await
        .result
        .unwrap();
    let cand0 = &candidates["candidates"][0];
    assert_eq!(cand0["serverId"], "github");
    assert!(cand0["cloudOverlapHint"]
        .as_str()
        .unwrap()
        .contains("Customize → Connectors"));
    assert_eq!(cand0["config"]["enabled"], false);

    // Import our live Streamable HTTP / SSE server
    let imported = host
        .handle_request(rpc(
            "mcp.import_json",
            json!({
                "workspaceId": ws_id,
                "jsonText": serde_json::to_string(&json!({
                    "mcpServers": {
                        "intranet": {
                            "url": format!("http://{addr}/mcp")
                        }
                    }
                })).unwrap()
            }),
        ))
        .await
        .result
        .unwrap();
    assert_eq!(imported["servers"][0]["connected"], true);
    assert_eq!(
        imported["tools"][0]["qualifiedName"],
        "local_mcp__intranet__ping_intranet"
    );

    let _ = host
        .handle_request(rpc(
            "session.bind",
            json!({ "sessionId": "s-http-1", "workspaceId": ws_id, "mode": "ask" }),
        ))
        .await;

    let call_res = host
        .handle_request(rpc(
            "tool.call",
            json!({
                "sessionId": "s-http-1",
                "workspaceId": ws_id,
                "operationId": "op-http-1",
                "name": "local_mcp__intranet__ping_intranet",
                "args": {}
            }),
        ))
        .await
        .result
        .unwrap();
    assert_eq!(call_res["text"], "intranet_pong_ok");

    host.shutdown().await;
}
