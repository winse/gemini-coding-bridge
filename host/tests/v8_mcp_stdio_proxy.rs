use gcb_host::mcp_server::daemon_state::{
    write_daemon_record_at, DaemonRecord,
};
use gcb_host::mcp_server::stdio_proxy::{
    run_mcp_stdio_proxy_streams, StdioProxyOptions, INTERNAL_ROOTS_REQ_ID,
};
use gcb_host::rpc::HostServer;
use gcb_host::transport::RpcRequest;
use serde_json::{json, Value};
use std::fs;
use std::io::BufReader;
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
    assert!(resp.ok, "RPC {method} failed: {:?}", resp.error);
    resp.result.unwrap()
}

#[tokio::test]
async fn stdio_proxy_discovers_daemon_probes_mcp_roots_and_handles_offline_cleanly() {
    let data_dir = tempdir().unwrap();
    let state_dir = tempdir().unwrap();
    let ws_dir = tempdir().unwrap();
    let daemon_json = state_dir.path().join("daemon.json");

    fs::write(
        ws_dir.path().join("feature.ts"),
        "export const V8_PROXY_MARKER = 'roots_sniff_ok';\n",
    )
    .unwrap();

    // 1. Offline check: when daemon.json does not exist, proxy returns explicit GCB_BROWSER_OFFLINE
    {
        let offline_in = format!(
            "{}\n",
            json!({
                "jsonrpc": "2.0",
                "id": 99,
                "method": "tools/list",
                "params": {}
            })
        );
        let mut offline_out: Vec<u8> = Vec::new();
        run_mcp_stdio_proxy_streams(
            BufReader::new(offline_in.as_bytes()),
            &mut offline_out,
            StdioProxyOptions {
                daemon_json_override: Some(daemon_json.clone()),
                ..Default::default()
            },
        )
        .unwrap();

        let resp_str = String::from_utf8(offline_out).unwrap();
        let resp_val: Value = serde_json::from_str(resp_str.trim()).unwrap();
        let msg = resp_val["error"]["message"].as_str().unwrap();
        assert!(
            msg.contains("GCB_BROWSER_OFFLINE"),
            "expected GCB_BROWSER_OFFLINE error, got: {msg}"
        );
    }

    // 2. Start resident HostServer Loopback `/mcp` on ephemeral port and write daemon.json
    std::env::set_var("GCB_ALLOW_EXPLICIT_WORKSPACE_PATH", "1");
    let server = HostServer::new(data_dir.path().to_path_buf()).unwrap();
    let _ = rpc_ok(
        &server,
        "pick",
        "workspace.pick",
        json!({
            "allowSendToGemini": true,
            "testDirectoryPath": ws_dir.path().to_string_lossy()
        }),
    )
    .await;

    let cfg = rpc_ok(
        &server,
        "mcp-on",
        "mcp_server.configure",
        json!({ "enabled": true, "port": 0 }),
    )
    .await;
    let port = cfg["port"].as_u64().unwrap() as u16;
    let token = cfg["token"].as_str().unwrap().to_string();

    write_daemon_record_at(
        &daemon_json,
        &DaemonRecord {
            v: 1,
            pid: std::process::id(),
            host: "127.0.0.1".to_string(),
            port,
            token,
            protocol_version: "2025-03-26".to_string(),
            started_at: "2026-12-13T12:00:00Z".to_string(),
            started_at_ms: 1,
            version: "0.2.2".to_string(),
            extension_connected: true,
        },
    )
    .unwrap();

    // Simulate a GUI host (Cursor / Antigravity) whose process cwd is degenerate `$HOME`,
    // advertising `capabilities.roots` during `initialize`, answering `roots/list`, and calling `tools/list` + `tools/call` (without explicit workspace_dir!).
    let root_uri = format!("file://{}", ws_dir.path().to_string_lossy());
    let home_cwd = std::env::var("HOME")
        .or_else(|_| std::env::var("USERPROFILE"))
        .unwrap_or_else(|_| "/".to_string());

    let transcript_in = [
        json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": {
                "protocolVersion": "2025-03-26",
                "clientInfo": { "name": "antigravity", "version": "2.34.0" },
                "capabilities": { "roots": { "listChanged": true } }
            }
        })
        .to_string(),
        json!({
            "jsonrpc": "2.0",
            "method": "notifications/initialized",
            "params": {}
        })
        .to_string(),
        // Host client's response to our internal `roots/list` probe
        json!({
            "jsonrpc": "2.0",
            "id": INTERNAL_ROOTS_REQ_ID,
            "result": {
                "roots": [{ "uri": root_uri, "name": "demo-project" }]
            }
        })
        .to_string(),
        json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "tools/list",
            "params": {}
        })
        .to_string(),
        json!({
            "jsonrpc": "2.0",
            "id": 3,
            "method": "tools/call",
            "params": {
                "name": "search",
                "arguments": { "query": "roots_sniff_ok" }
            }
        })
        .to_string(),
    ]
    .join("\n")
        + "\n";

    let daemon_json_clone = daemon_json.clone();
    let raw_out = tokio::task::spawn_blocking(move || {
        let mut out_buf: Vec<u8> = Vec::new();
        run_mcp_stdio_proxy_streams(
            BufReader::new(transcript_in.as_bytes()),
            &mut out_buf,
            StdioProxyOptions {
                daemon_json_override: Some(daemon_json_clone),
                client_cwd_override: Some(home_cwd),
                ..Default::default()
            },
        )
        .unwrap();
        String::from_utf8(out_buf).unwrap()
    })
    .await
    .unwrap();

    let lines: Vec<Value> = raw_out
        .lines()
        .filter(|l| !l.trim().is_empty())
        .map(|l| serde_json::from_str::<Value>(l).unwrap())
        .collect();

    // Line 0: initialize response
    assert_eq!(lines[0]["id"], 1);
    assert_eq!(lines[0]["result"]["serverInfo"]["name"], "gcb-host");

    // Line 1: proxy's outbound `roots/list` probe sent to host client
    assert_eq!(lines[1]["id"], INTERNAL_ROOTS_REQ_ID);
    assert_eq!(lines[1]["method"], "roots/list");

    // Line 2: `tools/list` response containing both V7 tools and V8 Dock 4 tools
    assert_eq!(lines[2]["id"], 2);
    let tools: Vec<&str> = lines[2]["result"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|t| t["name"].as_str())
        .collect();
    assert!(tools.contains(&"gcb_dispatch"));
    assert!(tools.contains(&"gcb_followup"));
    assert!(tools.contains(&"gcb_status"));
    assert!(tools.contains(&"gcb_cancel"));
    assert!(tools.contains(&"search"));

    // Line 3: `tools/call` (`search`) resolved workspace automatically via L2 MCP `roots/list` despite `$HOME` cwd!
    assert_eq!(lines[3]["id"], 3);
    assert_eq!(lines[3]["result"]["isError"], false);
    assert!(lines[3]["result"]["structuredContent"]["matches"]
        .as_array()
        .unwrap()
        .iter()
        .any(|m| m["path"] == "feature.ts"));

    server.shutdown().await;
}
