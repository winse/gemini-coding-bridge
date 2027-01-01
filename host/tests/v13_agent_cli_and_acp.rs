use gcb_host::agent_cli::acp::{parse_acp_cli_args, run_acp_streams, AcpCliOptions, ACP_COMPAT_VERSION};
use gcb_host::dock::events::{DockEventBus, DockStreamEvent};
use gcb_host::mcp_server::daemon_state::{write_daemon_record_at, DaemonRecord};
use gcb_host::rpc::HostServer;
use gcb_host::transport::{OutboundNativeFrame, RpcRequest};
use gcb_host::workspace_resolver::{resolve_workspace, AuthorizedRootSpec, WorkspaceAuthScope, WorkspaceCandidateInput};
use serde_json::{json, Value};
use std::fs;
use std::io::Cursor;
use std::sync::{Arc, Mutex};
use tempfile::tempdir;
use tokio::sync::mpsc;

#[derive(Clone, Default)]
struct SharedBuf(Arc<Mutex<Vec<u8>>>);

impl std::io::Write for SharedBuf {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.0.lock().unwrap().extend_from_slice(buf);
        Ok(buf.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

async fn rpc(server: &HostServer, id: &str, method: &str, params: Value) -> Value {
    let resp = server
        .handle_request(RpcRequest {
            v: 1,
            id: id.to_string(),
            method: method.to_string(),
            params,
        })
        .await;
    assert!(resp.ok, "RPC '{method}' failed: {:?}", resp.error);
    resp.result.expect("missing result")
}

#[test]
fn worktree_inherits_main_repo_authorization() {
    let tmp = tempdir().unwrap();
    let main_repo = tmp.path().join("main-repo");
    let wt_git_meta = main_repo.join(".git").join("worktrees").join("wt-feature");
    let external_wt = tmp.path().join("orca-worktrees").join("wt-feature");
    fs::create_dir_all(&wt_git_meta).unwrap();
    fs::create_dir_all(&external_wt).unwrap();
    fs::write(wt_git_meta.join("commondir"), "../..\n").unwrap();
    fs::write(
        external_wt.join(".git"),
        format!("gitdir: {}\n", wt_git_meta.to_string_lossy().replace('\\', "/")),
    )
    .unwrap();

    let main_canon = fs::canonicalize(&main_repo).unwrap();
    let specs = vec![AuthorizedRootSpec {
        workspace_id: "ws-main".to_string(),
        root_path: main_canon,
        allow_subdirectory_dispatch: false,
    }];
    let wt_str = external_wt.to_string_lossy().to_string();
    let res = resolve_workspace(&WorkspaceCandidateInput {
        explicit_dir: Some(&wt_str),
        mcp_roots: &[],
        client_cwd: None,
        authorized_specs: Some(&specs),
    })
    .expect("linked worktree should inherit main repo auth");

    assert_eq!(res.matched_workspace_id.as_deref(), Some("ws-main"));
    assert_eq!(res.scope, WorkspaceAuthScope::ScopedChild);
}

#[test]
fn event_bus_replays_backlog_after_seq() {
    let bus = DockEventBus::new();
    let e1 = bus.publish(DockStreamEvent::TextDelta {
        task_id: "t1".into(),
        conv_id: "c1".into(),
        delta: "hello ".into(),
        timestamp_ms: 1,
    });
    let e2 = bus.publish(DockStreamEvent::TextDelta {
        task_id: "t1".into(),
        conv_id: "c1".into(),
        delta: "world".into(),
        timestamp_ms: 2,
    });
    assert_eq!(e1.seq, 1);
    assert_eq!(e2.seq, 2);
    assert_eq!(bus.current_seq("t1"), 2);

    let (backlog, _rx) = bus.subscribe("t1", 1);
    assert_eq!(backlog.len(), 1);
    assert_eq!(backlog[0].seq, 2);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn acp_stdio_full_turn_streams_tool_and_message_updates() {
    let data_dir = tempdir().unwrap();
    let ws_dir = tempdir().unwrap();
    let state_dir = tempdir().unwrap();
    std::env::set_var("GCB_STATE_DIR", state_dir.path());
    std::env::set_var("GCB_DAEMON_JSON", state_dir.path().join("daemon.json"));
    fs::write(ws_dir.path().join("README.md"), "# demo\n").unwrap();

    let server = HostServer::new(data_dir.path().to_path_buf()).unwrap();
    let (out_tx, mut out_rx) = mpsc::unbounded_channel::<OutboundNativeFrame>();
    server.attach_outbound_sender(out_tx);

    std::env::set_var("GCB_ALLOW_EXPLICIT_WORKSPACE_PATH", "1");
    std::env::set_var("GCB_TEST_PICKER_PATH", ws_dir.path());
    let _ws = rpc(
        &server,
        "1",
        "workspace.pick",
        json!({
            "allowSendToGemini": true,
            "testDirectoryPath": ws_dir.path().to_string_lossy()
        }),
    )
    .await;

    let cfg = rpc(
        &server,
        "2",
        "mcp_server.configure",
        json!({ "enabled": true, "port": 0 }),
    )
    .await;
    let port = cfg["port"].as_u64().unwrap() as u16;
    let token = cfg["token"].as_str().unwrap().to_string();
    let daemon_json = state_dir.path().join("daemon.json");
    write_daemon_record_at(
        &daemon_json,
        &DaemonRecord {
            v: 1,
            pid: std::process::id(),
            host: "127.0.0.1".into(),
            port,
            token,
            protocol_version: "2025-03-26".into(),
            started_at: "2026-01-01T00:00:00Z".into(),
            started_at_ms: 1,
            version: "0.3.70".into(),
            extension_connected: true,
        },
    )
    .unwrap();

    let srv_worker = server.clone();
    let worker = tokio::spawn(async move {
        while let Some(frame) = out_rx.recv().await {
            if let OutboundNativeFrame::Command(cmd) = frame {
                if cmd.method == "dock.models" {
                    let probe = cmd.params["probeOnly"] == true;
                    let catalog = if probe {
                        json!({"source":"probe","models":[],"levels":[]})
                    } else {
                        json!({
                            "source":"live","currentModel":"Argon",
                            "models":[
                                {"name":"Auto","primaryLabel":"Auto","auto":true},
                                {"name":"Argon","primaryLabel":"Deep research"}
                            ],
                            "levels":[
                                {"label":"Low","submenuParent":"Thinking level"},
                                {"label":"Ultra","submenuParent":"Thinking level"}
                            ]
                        })
                    };
                    rpc(&srv_worker, "models", "dock.models.result",
                        json!({"cmdId":cmd.cmd_id,"catalog":catalog})).await;
                } else if matches!(cmd.method.as_str(), "dock.dispatch" | "dock.followup") {
                    let level = if cmd.method == "dock.dispatch" { "Ultra" } else { "Low" };
                    assert_eq!(cmd.params["model"], "Argon");
                    assert_eq!(cmd.params["modelSelection"], json!({
                        "currentLabel":format!("Argon {level}"),"primaryLabel":"Deep research",
                        "submenuParent":"Thinking level","submenuLabel":level
                    }));
                    if cmd.method == "dock.dispatch" {
                        assert_eq!(cmd.params["target"], "gemini-web");
                    } else {
                        rpc(&srv_worker, "failed", "dock.task.finish", json!({
                            "taskId": cmd.params["taskId"],
                            "status": "failed",
                            "error": "Cannot confirm web model Argon Low. Prompt not sent."
                        })).await;
                        return;
                    }
                    let task_id = cmd.params["taskId"].as_str().unwrap().to_string();
                    let _ = rpc(
                        &srv_worker,
                        "ack",
                        "dock.task.ack",
                        json!({ "taskId": task_id, "tabId": 42, "platform": "gemini" }),
                    )
                    .await;
                    let _ = rpc(
                        &srv_worker,
                        "prog",
                        "dock.task.progress",
                        json!({
                            "taskId": task_id,
                            "stage": "thinking",
                            "round": 1,
                            "thinkingSummary": "Inspecting README",
                            "textDelta": "Hello from GCB ACP!"
                        }),
                    )
                    .await;
                    let _ = rpc(
                        &srv_worker,
                        "fin",
                        "dock.task.finish",
                        json!({
                            "taskId": task_id,
                            "status": "completed",
                            "finalReply": "Hello from GCB ACP!"
                        }),
                    )
                    .await;
                }
            }
        }
    });

    // Orca first creates a disposable session to populate its pre-chat picker.
    let probe_lines = [
        ("initialize", json!({"protocolVersion":1,"clientInfo":{"name":"orca","version":"1"}})),
        ("session/new", json!({"cwd":ws_dir.path(),"mcpServers":[]})),
        ("session/set_config_option", json!({"sessionId":"gcb-acp-1","configId":"thought_level","value":"low"})),
        ("session/set_config_option", json!({"sessionId":"gcb-acp-1","configId":"model","value":"aistudio"})),
        ("session/set_config_option", json!({"sessionId":"gcb-acp-1","configId":"model","value":"gemini-web:argon"})),
        ("session/delete", json!({"sessionId":"gcb-acp-1"})),
        ("session/delete", json!({"sessionId":"gcb-acp-1"})),
        ("session/set_model", json!({"sessionId":"gcb-acp-1","modelId":"auto"})),
        ("session/delete", json!({})),
    ].iter().enumerate().map(|(i, (method, params))| {
        json!({"jsonrpc":"2.0","id":20+i,"method":method,"params":params}).to_string()
    }).collect::<Vec<_>>().join("\n");
    let input_lines = [
        json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1,"clientInfo":{"name":"orca"}}}).to_string(),
        json!({"jsonrpc":"2.0","id":2,"method":"session/new","params":{"cwd":ws_dir.path().to_string_lossy()}}).to_string(),
        json!({"jsonrpc":"2.0","id":3,"method":"session/set_mode","params":{"sessionId":"gcb-acp-1","modeId":"agent"}}).to_string(),
        json!({"jsonrpc":"2.0","id":5,"method":"session/set_config_option","params":{"sessionId":"gcb-acp-1","configId":"model","value":"gemini-web:auto"}}).to_string(),
        json!({"jsonrpc":"2.0","id":6,"method":"session/set_config_option","params":{"sessionId":"gcb-acp-1","configId":"thought_level","value":"low"}}).to_string(),
        json!({"jsonrpc":"2.0","id":7,"method":"session/set_model","params":{"sessionId":"gcb-acp-1","modelId":"gemini-web:argon"}}).to_string(),
        json!({"jsonrpc":"2.0","id":8,"method":"session/set_config_option","params":{"sessionId":"gcb-acp-1","configId":"thought_level","value":"ultra"}}).to_string(),
        json!({"jsonrpc":"2.0","id":9,"method":"session/set_config_option","params":{"sessionId":"gcb-acp-1","configId":"thought_level","value":"bogus"}}).to_string(),
        json!({"jsonrpc":"2.0","id":13,"method":"session/set_config_option","params":{"sessionId":"gcb-acp-1","configId":"thought_level","value":"ultra"}}).to_string(),
        json!({"jsonrpc":"2.0","id":4,"method":"session/prompt","params":{"sessionId":"gcb-acp-1","prompt":[{"type":"text","text":"Say hello"}]}}).to_string(),
    ]
    .join("\n")
        + "\n";

    let out_buf = SharedBuf::default();
    let out_buf_writer = out_buf.clone();
    let out_buf_reader = out_buf.clone();
    let daemon_json_clone = daemon_json.clone();

    let acp_handle = tokio::task::spawn_blocking(move || {
        let mut opts = AcpCliOptions::default();
        opts.daemon_json_override = Some(daemon_json_clone);
        opts.browser_launch.disable_auto_launch = true;
        run_acp_streams(Cursor::new(probe_lines), out_buf_writer.clone(), opts.clone()).unwrap();
        assert!(gcb_host::dock::session_store::DockSessionStore::new().list(None).is_empty());
        run_acp_streams(Cursor::new(input_lines.into_bytes()), out_buf_writer.clone(), opts.clone()).unwrap();
        for _ in 0..100 {
            let txt = String::from_utf8_lossy(&out_buf_reader.0.lock().unwrap()).to_string();
            if txt.contains("\"id\":4") {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(50));
        }
        // A new ACP process must restore the concrete selection by Dock conversation ID.
        let session = gcb_host::dock::session_store::DockSessionStore::new().list(None).remove(0);
        let sid = session.conv_id;
        let follow = [
            json!({"jsonrpc":"2.0","id":10,"method":"session/load","params":{"sessionId":sid}}),
            json!({"jsonrpc":"2.0","id":11,"method":"session/set_config_option","params":{"sessionId":sid,"configId":"thought_level","value":"low"}}),
            json!({"jsonrpc":"2.0","id":12,"method":"session/prompt","params":{"sessionId":sid,"prompt":"follow up"}}),
        ].map(|v| v.to_string()).join("\n");
        run_acp_streams(Cursor::new(follow), out_buf_writer.clone(), opts.clone()).unwrap();
        for _ in 0..100 {
            if String::from_utf8_lossy(&out_buf_reader.0.lock().unwrap()).contains("\"id\":12") { break; }
            std::thread::sleep(std::time::Duration::from_millis(50));
        }
        let history = [
            json!({"jsonrpc":"2.0","id":30,"method":"session/list","params":{}}),
            json!({"jsonrpc":"2.0","id":31,"method":"session/delete","params":{"sessionId":sid}}),
            json!({"jsonrpc":"2.0","id":32,"method":"session/list","params":{}}),
        ].map(|v| v.to_string()).join("\n");
        run_acp_streams(Cursor::new(history), out_buf_writer.clone(), opts.clone()).unwrap();
        opts.daemon_json_override = Some(state_dir.path().join("missing.json"));
        run_acp_streams(Cursor::new(r#"{"jsonrpc":"2.0","id":33,"method":"session/list","params":{}}"#), out_buf_writer, opts).unwrap();
        assert!(gcb_host::dock::session_store::DockSessionStore::new().get(&sid).is_some());
    });

    acp_handle.await.unwrap();
    tokio::time::timeout(std::time::Duration::from_secs(3), worker).await.unwrap().unwrap();

    let raw = String::from_utf8(out_buf.0.lock().unwrap().clone()).unwrap();
    let msgs: Vec<Value> = raw
        .lines()
        .filter(|l| !l.trim().is_empty())
        .map(|l| serde_json::from_str(l).unwrap())
        .collect();

    let init_resp = msgs.iter().find(|m| m["id"] == 1).expect("init resp");
    assert_eq!(init_resp["result"]["protocolVersion"], 1);
    assert_eq!(
        init_resp["result"]["agentCapabilities"]["sessionCapabilities"]["options"],
        json!({})
    );

    let new_resp = msgs.iter().find(|m| m["id"] == 2).expect("session/new resp");
    assert_eq!(new_resp["result"]["sessionId"], "gcb-acp-1");
    assert!(new_resp["result"]["modes"]["availableModes"].is_array());
    assert_eq!(new_resp["result"]["models"]["currentModelId"], "gemini-web:argon");
    assert_eq!(new_resp["result"]["configOptions"][0]["currentValue"], "gemini-web:argon");
    let model_ids: Vec<_> = new_resp["result"]["models"]["availableModels"]
        .as_array().unwrap().iter().map(|m| m["modelId"].as_str().unwrap()).collect();
    assert_eq!(model_ids, ["gemini-web", "aistudio", "auto", "gemini-web:auto", "gemini-web:argon"]);
    let argon = new_resp["result"]["models"]["availableModels"]
        .as_array()
        .unwrap()
        .iter()
        .find(|model| model["modelId"] == "gemini-web:argon")
        .expect("Argon model");
    assert_eq!(argon["_meta"]["supportsReasoningEffort"], true);
    assert_eq!(argon["_meta"]["reasoningEffort"], "low");
    assert_eq!(
        argon["_meta"]["reasoningEfforts"],
        json!([
            { "value": "low", "label": "Low" },
            { "value": "ultra", "label": "Ultra" }
        ])
    );
    let reply = |id: u64| msgs.iter().find(|m| m["id"] == id).unwrap();
    assert_eq!(reply(20)["result"]["agentCapabilities"]["sessionCapabilities"]["delete"], json!({}));
    let options = |id: u64| &reply(id)["result"]["configOptions"];
    assert_eq!(
        options(21)[0]["options"]
            .as_array()
            .unwrap()
            .iter()
            .find(|item| item["value"] == "gemini-web:argon")
            .expect("Argon model option")["_meta"]["reasoningEfforts"],
        json!([
            { "value": "low", "label": "Low" },
            { "value": "ultra", "label": "Ultra" }
        ])
    );
    assert_eq!(options(21)[1]["category"], "thought_level");
    assert_eq!(options(21)[1]["currentValue"], "_page");
    assert_eq!(options(21)[0]["options"][4]["name"], "Gemini Web · Argon");
    assert!(!options(21)[0]["options"].as_array().unwrap().iter()
        .any(|item| item["value"].as_str().unwrap_or("").contains(":low")));
    assert_eq!(options(22)[1]["currentValue"], "low");
    assert_eq!(options(23)[1]["category"], "mode");
    assert_eq!(options(24)[1]["currentValue"], "_page");
    assert_eq!(reply(25)["result"], json!({}));
    assert_eq!(reply(26)["result"], json!({}));
    assert_eq!(reply(27)["error"]["code"], -32602);
    assert_eq!(reply(28)["error"]["code"], -32602);
    assert_eq!(options(13)[1]["currentValue"], "ultra");
    assert_eq!(reply(30)["result"]["sessions"].as_array().unwrap().len(), 1);
    assert_eq!(reply(31)["result"], json!({}));
    assert_eq!(reply(32)["result"]["sessions"], json!([]));
    assert_eq!(reply(33)["result"]["sessions"], json!([]));
    assert_eq!(reply(5)["result"]["configOptions"][0]["currentValue"], "gemini-web:auto");
    assert_eq!(reply(6)["error"]["code"], -32602);
    assert_eq!(reply(8)["result"]["configOptions"][1]["category"], "thought_level");
    assert_eq!(reply(9)["error"]["code"], -32602);
    assert_eq!(reply(10)["result"]["models"]["currentModelId"], "gemini-web:argon");
    assert_eq!(reply(10)["result"]["models"]["availableModels"].as_array().unwrap().len(), 5);
    assert_eq!(reply(10)["result"]["configOptions"][1]["currentValue"], "ultra");
    assert_eq!(reply(12)["error"]["code"], -32002);
    assert!(reply(12)["error"]["message"].as_str().unwrap().contains("Prompt not sent"));

    let chunk_notif = msgs
        .iter()
        .find(|m| m["method"] == "session/update" && m["params"]["update"]["sessionUpdate"] == "agent_message_chunk")
        .expect("agent_message_chunk notification");
    assert_eq!(
        chunk_notif["params"]["update"]["content"]["text"],
        "Hello from GCB ACP!"
    );

    let prompt_resp = msgs.iter().find(|m| m["id"] == 4).expect("prompt resp");
    assert_eq!(prompt_resp["result"]["stopReason"], "end_turn");
}

#[test]
fn offline_acp_keeps_legacy_channels_and_isolates_model_state() {
    let tmp = tempdir().unwrap();
    let opts = AcpCliOptions {
        daemon_json_override: Some(tmp.path().join("absent.json")),
        ..Default::default()
    };
    let first = "gcb-acp-1";
    let messages = [
        ("session/new", json!({})),
        ("session/new", json!({})),
        ("session/set_model", json!({"sessionId": first, "modelId":"Neon"})),
        ("session/resume", json!({"sessionId": first})),
        ("session/load", json!({"sessionId":"gcb-acp-2"})),
        ("session/set_config_option", json!({"sessionId": first, "configId":"model", "value":"aistudio"})),
        ("session/set_config_option", json!({"sessionId": first, "configId":"thought_level", "value":"high"})),
        ("session/set_model", json!({"sessionId": first, "modelId":"auto"})),
        ("session/set_config_option", json!({"sessionId": first, "configId":"model", "value":"gemini-web"})),
        ("session/set_model", json!({"sessionId": first, "modelId":"gemini-web:unknown"})),
        ("session/set_config_option", json!({"sessionId":"missing", "configId":"model","value":"auto"})),
        ("session/options", json!({})),
    ];
    let input = messages.iter().enumerate().map(|(id, (method, params))| {
        json!({"jsonrpc":"2.0", "id":id, "method":method, "params":params}).to_string()
    }).collect::<Vec<_>>().join("\n");
    let out = SharedBuf::default();
    run_acp_streams(Cursor::new(input), out.clone(), opts).unwrap();
    let replies: Vec<Value> = String::from_utf8(out.0.lock().unwrap().clone()).unwrap()
        .lines().map(|s| serde_json::from_str(s).unwrap()).collect();
    assert_eq!(replies[0]["result"]["models"]["availableModels"].as_array().unwrap().len(), 3);
    assert_eq!(replies[3]["result"]["models"]["currentModelId"], "gemini-web:neon");
    assert_eq!(replies[4]["result"]["models"]["currentModelId"], "gemini-web");
    assert_eq!(replies[5]["result"]["configOptions"][0]["currentValue"], "aistudio");
    assert_eq!(replies[5]["result"]["configOptions"].as_array().unwrap().len(), 2);
    assert_eq!(replies[7]["result"], json!({}));
    assert_eq!(replies[8]["result"]["configOptions"][0]["currentValue"], "gemini-web");
    for index in [6, 9, 10] {
        assert_eq!(replies[index]["error"]["code"], -32602);
    }
    assert!(replies[11]["result"]["configOptions"].is_array());
}

#[test]
fn acp_cli_arg_parsing_handles_orca_flags_and_version() {
    let args: Vec<String> = vec!["--acp", "--version"].into_iter().map(String::from).collect();
    let opts = parse_acp_cli_args(&args);
    assert!(opts.print_version);
    assert!(ACP_COMPAT_VERSION.starts_with("1."));
}
