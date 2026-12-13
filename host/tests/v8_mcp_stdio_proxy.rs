use gcb_host::mcp_server::browser_launcher::BrowserLaunchConfig;
use gcb_host::mcp_server::daemon_state::{write_daemon_record_at, DaemonRecord};
use gcb_host::mcp_server::stdio_proxy::{
    parse_mcp_stdio_cli_args, run_mcp_stdio_proxy_streams, StdioProxyOptions, INTERNAL_ROOTS_REQ_ID,
};
use gcb_host::rpc::HostServer;
use gcb_host::transport::RpcRequest;
use serde_json::{json, Value};
use std::fs;
use std::io::BufReader;
use std::time::Duration;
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
async fn stdio_proxy_discovers_daemon_probes_mcp_roots_and_auto_launches_browser_when_offline() {
    let data_dir = tempdir().unwrap();
    let state_dir = tempdir().unwrap();
    let ws_dir = tempdir().unwrap();
    let daemon_json = state_dir.path().join("daemon.json");

    fs::write(
        ws_dir.path().join("feature.ts"),
        "export const V8_PROXY_MARKER = 'roots_sniff_ok';\n",
    )
    .unwrap();

    // 1. Asleep check: `initialize` and `tools/list` succeed locally WITHOUT launching Chrome prematurely;
    //    when `--no-auto-launch` is set, an actual `tools/call` while offline returns `GCB_BROWSER_OFFLINE`.
    {
        let offline_in = [
            json!({
                "jsonrpc": "2.0",
                "id": 98,
                "method": "tools/list",
                "params": {}
            })
            .to_string(),
            json!({
                "jsonrpc": "2.0",
                "id": 99,
                "method": "tools/call",
                "params": {
                    "name": "gcb_status",
                    "arguments": {}
                }
            })
            .to_string(),
        ]
        .join("\n")
            + "\n";

        let mut offline_out: Vec<u8> = Vec::new();
        run_mcp_stdio_proxy_streams(
            BufReader::new(offline_in.as_bytes()),
            &mut offline_out,
            StdioProxyOptions {
                daemon_json_override: Some(daemon_json.clone()),
                browser_launch: BrowserLaunchConfig {
                    disable_auto_launch: true,
                    ..Default::default()
                },
                ..Default::default()
            },
        )
        .unwrap();

        let resp_str = String::from_utf8(offline_out).unwrap();
        let lines: Vec<Value> = resp_str
            .lines()
            .filter(|l| !l.trim().is_empty())
            .map(|l| serde_json::from_str::<Value>(l).unwrap())
            .collect();
        assert_eq!(lines[0]["id"], 98);
        assert!(lines[0]["result"]["tools"].is_array());

        assert_eq!(lines[1]["id"], 99);
        let msg = lines[1]["error"]["message"].as_str().unwrap();
        assert!(
            msg.contains("GCB_BROWSER_OFFLINE"),
            "expected GCB_BROWSER_OFFLINE error when auto-launch disabled, got: {msg}"
        );
    }

    // 2. Auto-launch check: daemon is initially offline (`daemon.json` absent).
    //    When `tools/call` arrives, proxy auto-launches Chrome with custom `--chrome-user-data-dir` + `--chrome-profile`,
    //    waits for `gcb-host` to come online and write `daemon.json`, then seamlessly completes the MCP call!
    let launch_record_file = state_dir.path().join("browser_launch_record.json");
    std::env::set_var(
        "GCB_TEST_BROWSER_LAUNCH_RECORD",
        launch_record_file.to_str().unwrap(),
    );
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

    // Background watcher: as soon as `stdio_proxy` triggers browser auto-launch (`browser_launch_record.json`),
    // simulate Chrome + extension waking up `gcb-host` and writing `daemon.json`.
    let srv_bg = server.clone();
    let daemon_json_bg = daemon_json.clone();
    let record_bg = launch_record_file.clone();
    let wakeup_handle = tokio::spawn(async move {
        for _ in 0..80 {
            if record_bg.is_file() {
                let cfg = rpc_ok(
                    &srv_bg,
                    "mcp-on",
                    "mcp_server.configure",
                    json!({ "enabled": true, "port": 0 }),
                )
                .await;
                let port = cfg["port"].as_u64().unwrap() as u16;
                let token = cfg["token"].as_str().unwrap().to_string();
                write_daemon_record_at(
                    &daemon_json_bg,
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
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    });

    // Verify CLI arg parsing for multi-account `--chrome-user-data-dir` and `--chrome-profile`
    let parsed_cli = parse_mcp_stdio_cli_args(&[
        "--chrome-user-data-dir".to_string(),
        "/tmp/gcb-multi-acct-profile".to_string(),
        "--chrome-profile".to_string(),
        "Profile 3".to_string(),
        "--auto-launch-timeout-sec".to_string(),
        "10".to_string(),
    ]);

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
                browser_launch: parsed_cli.browser_launch,
                ..Default::default()
            },
        )
        .unwrap();
        String::from_utf8(out_buf).unwrap()
    })
    .await
    .unwrap();

    wakeup_handle.await.unwrap();
    std::env::remove_var("GCB_TEST_BROWSER_LAUNCH_RECORD");

    // Verify Chrome auto-launch recorded the Gemini URL + user-data-dir + profile-directory
    let launch_rec: Value =
        serde_json::from_str(&fs::read_to_string(&launch_record_file).unwrap()).unwrap();
    assert_eq!(launch_rec["url"], "https://gemini.google.com/app");
    assert_eq!(launch_rec["userDataDir"], "/tmp/gcb-multi-acct-profile");
    assert_eq!(launch_rec["profileDirectory"], "Profile 3");

    let lines: Vec<Value> = raw_out
        .lines()
        .filter(|l| !l.trim().is_empty())
        .map(|l| serde_json::from_str::<Value>(l).unwrap())
        .collect();

    assert_eq!(lines[0]["id"], 1);
    assert_eq!(lines[0]["result"]["serverInfo"]["name"], "gcb-host");
    assert_eq!(lines[1]["id"], INTERNAL_ROOTS_REQ_ID);
    assert_eq!(lines[1]["method"], "roots/list");
    assert_eq!(lines[2]["id"], 2);
    let tools: Vec<&str> = lines[2]["result"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|t| t["name"].as_str())
        .collect();
    assert!(tools.contains(&"gcb_dispatch"));
    assert!(tools.contains(&"search"));

    // Line 3: `tools/call` auto-launched Chrome, waited for daemon.json, and succeeded!
    assert_eq!(lines[3]["id"], 3);
    assert_eq!(lines[3]["result"]["isError"], false);
    assert!(lines[3]["result"]["structuredContent"]["matches"]
        .as_array()
        .unwrap()
        .iter()
        .any(|m| m["path"] == "feature.ts"));

    server.shutdown().await;
}
