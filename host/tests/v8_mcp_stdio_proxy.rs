use gcb_host::mcp_server::browser_launcher::BrowserLaunchConfig;
use gcb_host::mcp_server::daemon_state::{write_daemon_record_at, DaemonRecord};
use gcb_host::mcp_server::stdio_proxy::{
    parse_mcp_stdio_cli_args, run_mcp_stdio_proxy_streams, tool_allows_browser_auto_launch,
    StdioProxyOptions, INTERNAL_ROOTS_REQ_ID,
};
use gcb_host::rpc::HostServer;
use gcb_host::transport::{OutboundNativeFrame, RpcRequest};
use serde_json::{json, Value};
use std::fs;
use std::io::BufReader;
use std::time::Duration;
use tempfile::tempdir;
use tokio::sync::mpsc;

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
async fn stdio_proxy_never_launches_browser_on_startup_or_non_dispatch_calls_and_launches_only_on_gcb_dispatch() {
    assert!(tool_allows_browser_auto_launch("gcb_dispatch"));
    assert!(!tool_allows_browser_auto_launch("gcb_status"));
    assert!(!tool_allows_browser_auto_launch("gcb_cancel"));
    assert!(!tool_allows_browser_auto_launch("gcb_followup"));
    assert!(!tool_allows_browser_auto_launch("search"));
    assert!(!tool_allows_browser_auto_launch("read_files"));
    assert!(!tool_allows_browser_auto_launch("lesson_search"));

    let data_dir = tempdir().unwrap();
    let state_dir = tempdir().unwrap();
    let ws_dir = tempdir().unwrap();
    let daemon_json = state_dir.path().join("daemon.json");

    fs::write(
        ws_dir.path().join("feature.ts"),
        "export const V8_PROXY_MARKER = 'roots_sniff_ok';\n",
    )
    .unwrap();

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

    let root_uri = format!("file://{}", ws_dir.path().to_string_lossy());
    let home_cwd = std::env::var("HOME")
        .or_else(|_| std::env::var("USERPROFILE"))
        .unwrap_or_else(|_| "/".to_string());

    let launch_record_file = state_dir.path().join("browser_launch_record.json");
    std::env::set_var(
        "GCB_TEST_BROWSER_LAUNCH_RECORD",
        launch_record_file.to_str().unwrap(),
    );

    // 1. Startup & non-dispatch check (auto-launch ENABLED, daemon OFFLINE):
    //    Claude Code's `server/discover`, `initialize`, `notifications/*`, `tools/list`,
    //    `prompts/list`, `resources/list`, `resources/templates/list`, `ping`, `gcb_status`,
    //    `gcb_cancel`, `gcb_followup`, local `search`, malformed `gcb_dispatch`, and unknown tools
    //    MUST ALL complete WITHOUT launching Chrome!
    {
        let startup_and_local_in = [
            json!({
                "jsonrpc": "2.0",
                "id": 0,
                "method": "server/discover",
                "params": {}
            })
            .to_string(),
            json!({
                "jsonrpc": "2.0",
                "id": 1,
                "method": "initialize",
                "params": {
                    "protocolVersion": "2025-03-26",
                    "clientInfo": { "name": "claude-code", "version": "2.1.0" },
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
                "method": "prompts/list",
                "params": {}
            })
            .to_string(),
            json!({
                "jsonrpc": "2.0",
                "id": 4,
                "method": "resources/list",
                "params": {}
            })
            .to_string(),
            json!({
                "jsonrpc": "2.0",
                "id": 5,
                "method": "resources/templates/list",
                "params": {}
            })
            .to_string(),
            json!({
                "jsonrpc": "2.0",
                "method": "notifications/cancelled",
                "params": { "requestId": 999 }
            })
            .to_string(),
            json!({
                "jsonrpc": "2.0",
                "id": 6,
                "method": "ping",
                "params": {}
            })
            .to_string(),
            json!({
                "jsonrpc": "2.0",
                "id": 7,
                "method": "tools/call",
                "params": {
                    "name": "gcb_status",
                    "arguments": {}
                }
            })
            .to_string(),
            json!({
                "jsonrpc": "2.0",
                "id": 8,
                "method": "tools/call",
                "params": {
                    "name": "gcb_cancel",
                    "arguments": { "task_id": "t-nonexistent" }
                }
            })
            .to_string(),
            json!({
                "jsonrpc": "2.0",
                "id": 9,
                "method": "tools/call",
                "params": {
                    "name": "gcb_followup",
                    "arguments": { "conv_id": "conv_old", "text": "continue" }
                }
            })
            .to_string(),
            json!({
                "jsonrpc": "2.0",
                "id": 10,
                "method": "tools/call",
                "params": {
                    "name": "search",
                    "arguments": { "query": "roots_sniff_ok" }
                }
            })
            .to_string(),
            json!({
                "jsonrpc": "2.0",
                "id": 11,
                "method": "tools/call",
                "params": {
                    "name": "gcb_dispatch",
                    "arguments": { "brief_text": "   " }
                }
            })
            .to_string(),
            json!({
                "jsonrpc": "2.0",
                "id": 12,
                "method": "tools/call",
                "params": {
                    "name": "nonexistent_tool",
                    "arguments": {}
                }
            })
            .to_string(),
        ]
        .join("\n")
            + "\n";

        let mut out_buf: Vec<u8> = Vec::new();
        run_mcp_stdio_proxy_streams(
            BufReader::new(startup_and_local_in.as_bytes()),
            &mut out_buf,
            StdioProxyOptions {
                daemon_json_override: Some(daemon_json.clone()),
                data_dir_override: Some(data_dir.path().to_path_buf()),
                client_cwd_override: Some(home_cwd.clone()),
                browser_launch: BrowserLaunchConfig {
                    disable_auto_launch: false,
                    wait_timeout_sec: Some(2),
                    ..Default::default()
                },
                ..Default::default()
            },
        )
        .unwrap();

        assert!(
            !launch_record_file.exists(),
            "Chrome MUST NOT be launched on Claude Code startup probes, notifications, gcb_status/cancel/followup, local search, or empty gcb_dispatch!"
        );

        let lines: Vec<Value> = String::from_utf8(out_buf)
            .unwrap()
            .lines()
            .filter(|l| !l.trim().is_empty())
            .map(|l| serde_json::from_str::<Value>(l).unwrap())
            .collect();

        // id=0: server/discover -> -32601 Method not found (instant, no browser)
        assert_eq!(lines[0]["id"], 0);
        assert_eq!(lines[0]["error"]["code"], -32601);

        // id=1: initialize -> serverInfo
        assert_eq!(lines[1]["id"], 1);
        assert_eq!(lines[1]["result"]["serverInfo"]["name"], "gcb-host");

        // roots/list probe emitted after notifications/initialized
        assert_eq!(lines[2]["id"], INTERNAL_ROOTS_REQ_ID);
        assert_eq!(lines[2]["method"], "roots/list");

        // id=2: tools/list
        assert_eq!(lines[3]["id"], 2);
        let tools: Vec<&str> = lines[3]["result"]["tools"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|t| t["name"].as_str())
            .collect();
        assert!(tools.contains(&"gcb_dispatch"));
        assert!(tools.contains(&"search"));

        // id=3,4,5: prompts/list, resources/list, resources/templates/list -> -32601
        assert_eq!(lines[4]["id"], 3);
        assert_eq!(lines[4]["error"]["code"], -32601);
        assert_eq!(lines[5]["id"], 4);
        assert_eq!(lines[5]["error"]["code"], -32601);
        assert_eq!(lines[6]["id"], 5);
        assert_eq!(lines[6]["error"]["code"], -32601);

        // notifications/cancelled emitted NO response; next is id=6: ping
        assert_eq!(lines[7]["id"], 6);
        assert_eq!(lines[7]["result"], json!({}));

        // id=7: gcb_status -> asleep status without launching Chrome
        assert_eq!(lines[8]["id"], 7);
        assert_eq!(lines[8]["result"]["isError"], false);
        assert_eq!(lines[8]["result"]["structuredContent"]["daemon_ok"], false);
        assert_eq!(
            lines[8]["result"]["structuredContent"]["extension_connected"],
            false
        );

        // id=8: gcb_cancel -> GCB_BROWSER_OFFLINE without launching Chrome
        assert_eq!(lines[9]["id"], 8);
        assert!(lines[9]["error"]["message"]
            .as_str()
            .unwrap()
            .contains("GCB_BROWSER_OFFLINE"));

        // id=9: gcb_followup -> GCB_BROWSER_OFFLINE without launching Chrome
        assert_eq!(lines[10]["id"], 9);
        assert!(lines[10]["error"]["message"]
            .as_str()
            .unwrap()
            .contains("GCB_BROWSER_OFFLINE"));

        // id=10: local `search` executes offline via cached MCP roots without launching Chrome
        assert_eq!(lines[11]["id"], 10);
        assert_eq!(lines[11]["result"]["isError"], false);
        assert!(lines[11]["result"]["structuredContent"]["matches"]
            .as_array()
            .unwrap()
            .iter()
            .any(|m| m["path"] == "feature.ts"));

        // id=11: empty brief_text on gcb_dispatch -> INVALID_ARGS without launching Chrome
        assert_eq!(lines[12]["id"], 11);
        assert_eq!(lines[12]["result"]["isError"], true);
        assert!(lines[12]["result"]["content"][0]["text"]
            .as_str()
            .unwrap()
            .contains("INVALID_ARGS"));

        // id=12: unknown tool -> TOOL_NOT_FOUND without launching Chrome
        assert_eq!(lines[13]["id"], 12);
        assert_eq!(lines[13]["result"]["isError"], true);
        assert!(lines[13]["result"]["content"][0]["text"]
            .as_str()
            .unwrap()
            .contains("TOOL_NOT_FOUND"));
    }

    // 2. `--no-auto-launch` check on a real `gcb_dispatch` while daemon is offline -> returns `GCB_BROWSER_OFFLINE` without launching.
    {
        let offline_dispatch_in = json!({
            "jsonrpc": "2.0",
            "id": 99,
            "method": "tools/call",
            "params": {
                "name": "gcb_dispatch",
                "arguments": {
                    "brief_text": "Inspect feature.ts",
                    "workspace_dir": ws_dir.path().to_string_lossy()
                }
            }
        })
        .to_string()
            + "\n";

        let mut offline_out: Vec<u8> = Vec::new();
        run_mcp_stdio_proxy_streams(
            BufReader::new(offline_dispatch_in.as_bytes()),
            &mut offline_out,
            StdioProxyOptions {
                daemon_json_override: Some(daemon_json.clone()),
                data_dir_override: Some(data_dir.path().to_path_buf()),
                browser_launch: BrowserLaunchConfig {
                    disable_auto_launch: true,
                    ..Default::default()
                },
                ..Default::default()
            },
        )
        .unwrap();

        assert!(
            !launch_record_file.exists(),
            "--no-auto-launch must suppress Chrome launch even on gcb_dispatch"
        );
        let resp: Value = serde_json::from_str(String::from_utf8(offline_out).unwrap().trim()).unwrap();
        assert_eq!(resp["id"], 99);
        let msg = resp["error"]["message"].as_str().unwrap();
        assert!(
            msg.contains("GCB_BROWSER_OFFLINE"),
            "expected GCB_BROWSER_OFFLINE error when auto-launch disabled, got: {msg}"
        );
    }

    // 3. On-demand auto-launch check: daemon is initially offline (`daemon.json` absent).
    //    When a real `gcb_dispatch` arrives, proxy auto-launches Chrome with custom `--chrome-user-data-dir`
    //    + `--chrome-profile`, waits for `gcb-host` to come online and write `daemon.json`, and completes the dispatch!
    let (out_tx, mut out_rx) = mpsc::unbounded_channel::<OutboundNativeFrame>();
    server.attach_outbound_sender(out_tx);

    let srv_worker = server.clone();
    let mock_extension_handle = tokio::spawn(async move {
        while let Some(frame) = out_rx.recv().await {
            if let OutboundNativeFrame::Command(cmd) = frame {
                if cmd.method == "dock.dispatch" {
                    let task_id = cmd.params["taskId"].as_str().unwrap().to_string();
                    let conv_id = cmd.params["convId"].as_str().unwrap().to_string();
                    let _ = rpc_ok(
                        &srv_worker,
                        "ack-1",
                        "dock.task.ack",
                        json!({ "taskId": task_id, "convId": conv_id, "tabId": 77, "platform": "aistudio" }),
                    )
                    .await;
                    let _ = rpc_ok(
                        &srv_worker,
                        "fin-1",
                        "dock.task.finish",
                        json!({
                            "taskId": task_id,
                            "convId": conv_id,
                            "status": "completed",
                            "finalReply": "On-demand browser dispatch completed!"
                        }),
                    )
                    .await;
                    break;
                }
            }
        }
    });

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
                        started_at: "2026-12-18T00:50:00Z".to_string(),
                        started_at_ms: 1,
                        version: "0.2.7".to_string(),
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

    let transcript_in = [
        json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": {
                "protocolVersion": "2025-03-26",
                "clientInfo": { "name": "claude-code", "version": "2.1.0" },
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
                "name": "gcb_dispatch",
                "arguments": {
                    "brief_text": "Review feature.ts and summarize",
                    "target": "aistudio"
                }
            }
        })
        .to_string(),
    ]
    .join("\n")
        + "\n";

    let daemon_json_clone = daemon_json.clone();
    let data_dir_clone = data_dir.path().to_path_buf();
    let raw_out = tokio::task::spawn_blocking(move || {
        let mut out_buf: Vec<u8> = Vec::new();
        run_mcp_stdio_proxy_streams(
            BufReader::new(transcript_in.as_bytes()),
            &mut out_buf,
            StdioProxyOptions {
                daemon_json_override: Some(daemon_json_clone),
                data_dir_override: Some(data_dir_clone),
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
    mock_extension_handle.await.unwrap();
    std::env::remove_var("GCB_TEST_BROWSER_LAUNCH_RECORD");

    // Verify Chrome auto-launch recorded the target AI Studio URL + user-data-dir + profile-directory
    let launch_rec: Value =
        serde_json::from_str(&fs::read_to_string(&launch_record_file).unwrap()).unwrap();
    assert_eq!(
        launch_rec["url"],
        "https://aistudio.google.com/prompts/new_chat"
    );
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
    assert_eq!(lines[3]["id"], 3);
    assert_eq!(lines[3]["result"]["isError"], false);
    assert!(lines[3]["result"]["structuredContent"]["result"]
        .as_str()
        .unwrap()
        .contains("On-demand browser dispatch completed!"));

    server.shutdown().await;
}
