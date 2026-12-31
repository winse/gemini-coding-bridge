use super::client::{
    cancel_task, dispatch_async, followup_async, list_sessions, resolve_daemon_online,
    stream_task_events, try_read_running_daemon, DockClientConfig,
};
use crate::dock::events::DockStreamEvent;
use crate::dock::session_store::DockSessionStore;
use crate::mcp_server::browser_launcher::BrowserLaunchConfig;
use crate::rpc::HOST_VERSION;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::env;
use std::io::{self, BufRead, Write};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

pub const ACP_PROTOCOL_VERSION: u64 = 1;
/// Advertised CLI semver for `--version` checks from orchestrators like Orca
/// (e.g. Orca Gemini ACP requires `>=0.68.0`).
pub const ACP_COMPAT_VERSION: &str = "1.0.0";

#[derive(Debug, Clone, Default)]
pub struct AcpCliOptions {
    pub default_target: Option<String>,
    pub default_model: Option<String>,
    pub default_mode: Option<String>,
    pub workspace_override: Option<String>,
    pub daemon_json_override: Option<PathBuf>,
    pub browser_launch: BrowserLaunchConfig,
    pub print_version: bool,
}

pub fn parse_acp_cli_args(args: &[String]) -> AcpCliOptions {
    let mut opts = AcpCliOptions::default();
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--version" | "-v" | "-V" => {
                opts.print_version = true;
                i += 1;
            }
            "--target" | "--default-target" if i + 1 < args.len() => {
                opts.default_target = Some(args[i + 1].clone());
                i += 2;
            }
            "--model" | "-m" if i + 1 < args.len() => {
                opts.default_model = Some(args[i + 1].clone());
                i += 2;
            }
            "--mode" | "--approval-mode" if i + 1 < args.len() => {
                let mapped = match args[i + 1].trim().to_ascii_lowercase().as_str() {
                    "read_only" | "read-only" | "ask" | "plan" => "read_only",
                    "yolo" | "auto_edit" | "auto-edit" | "agent" | "full" => "agent",
                    _ => "edit",
                };
                opts.default_mode = Some(mapped.to_string());
                i += 2;
            }
            "--workspace" | "--cwd" if i + 1 < args.len() => {
                opts.workspace_override = Some(args[i + 1].clone());
                i += 2;
            }
            "--daemon-json" if i + 1 < args.len() => {
                opts.daemon_json_override = Some(PathBuf::from(&args[i + 1]));
                i += 2;
            }
            "--chrome-user-data-dir" | "--chrome-data-dir" if i + 1 < args.len() => {
                opts.browser_launch.user_data_dir = Some(PathBuf::from(&args[i + 1]));
                i += 2;
            }
            "--chrome-profile" | "--chrome-profile-directory" if i + 1 < args.len() => {
                opts.browser_launch.profile_directory = Some(args[i + 1].clone());
                i += 2;
            }
            "--chrome-bin" if i + 1 < args.len() => {
                opts.browser_launch.chrome_bin = Some(PathBuf::from(&args[i + 1]));
                i += 2;
            }
            "--chrome-url" if i + 1 < args.len() => {
                opts.browser_launch.url_override = Some(args[i + 1].clone());
                i += 2;
            }
            "--no-auto-launch" => {
                opts.browser_launch.disable_auto_launch = true;
                i += 1;
            }
            _ => {
                i += 1;
            }
        }
    }
    opts
}

#[derive(Debug, Clone)]
struct AcpSessionState {
    session_id: String,
    cwd: String,
    target: String,
    model: Option<String>,
    mode: String,
    conv_id: Option<String>,
    active_task_id: Option<String>,
    cancel_flag: Arc<AtomicBool>,
}

struct AcpServerState {
    client_cfg: DockClientConfig,
    default_target: String,
    default_model: Option<String>,
    default_mode: String,
    workspace_override: Option<String>,
    sessions: HashMap<String, AcpSessionState>,
    next_session_num: u64,
}

impl AcpServerState {
    fn new(opts: AcpCliOptions) -> Self {
        let default_target = opts
            .default_target
            .clone()
            .unwrap_or_else(|| "gemini-web".to_string());
        let default_mode = opts
            .default_mode
            .clone()
            .unwrap_or_else(|| "edit".to_string());
        let client_cfg = DockClientConfig {
            daemon_json_override: opts.daemon_json_override,
            browser_launch: opts.browser_launch,
            client_name: "gcb-acp".to_string(),
            default_target: Some(default_target.clone()),
        };
        Self {
            client_cfg,
            default_target,
            default_model: opts.default_model,
            default_mode,
            workspace_override: opts.workspace_override,
            sessions: HashMap::new(),
            next_session_num: 1,
        }
    }
}

fn write_json_line<W: Write>(writer: &Arc<Mutex<W>>, msg: &Value) -> io::Result<()> {
    let mut guard = writer.lock().unwrap();
    let serialized = serde_json::to_string(msg)
        .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))?;
    writeln!(guard, "{serialized}")?;
    guard.flush()
}

fn available_modes_payload(current_mode: &str) -> Value {
    let cur = match current_mode {
        "read_only" | "ask" => "ask",
        "agent" => "agent",
        _ => "edit",
    };
    json!({
        "currentModeId": cur,
        "availableModes": [
            {
                "id": "edit",
                "name": "Edit",
                "description": "Standard coding mode with GCB file tools and approval gates"
            },
            {
                "id": "agent",
                "name": "Agent (Auto-Approve Safe Edits)",
                "description": "Automatically approve safe workspace edits during Dock turns"
            },
            {
                "id": "ask",
                "name": "Read-Only",
                "description": "Read and analyze repository without modifying files"
            }
        ]
    })
}

fn available_models_payload(current_target: &str) -> Value {
    let cur = match current_target {
        "aistudio" | "ai-studio" => "aistudio",
        "auto" => "auto",
        _ => "gemini-web",
    };
    json!({
        "currentModelId": cur,
        "availableModels": [
            {
                "modelId": "gemini-web",
                "name": "Gemini Web (GCB Dock)",
                "description": "Browser Gemini Web session with live Search grounding and local GCB tools"
            },
            {
                "modelId": "aistudio",
                "name": "Google AI Studio (GCB Dock)",
                "description": "Browser AI Studio session with ultra-long context and local GCB tools"
            },
            {
                "modelId": "auto",
                "name": "Auto (GCB Dock Default)",
                "description": "Use default platform configured in GCB extension"
            }
        ]
    })
}

fn config_options_payload(current_mode: &str, current_target: &str) -> Value {
    let cur_mode = match current_mode {
        "read_only" | "ask" => "ask",
        "agent" => "agent",
        _ => "edit",
    };
    let cur_model = match current_target {
        "aistudio" | "ai-studio" => "aistudio",
        "auto" => "auto",
        _ => "gemini-web",
    };
    json!([
        {
            "id": "model",
            "name": "Platform / Model",
            "category": "model",
            "type": "select",
            "currentValue": cur_model,
            "options": [
                { "value": "gemini-web", "name": "Gemini Web" },
                { "value": "aistudio", "name": "AI Studio" },
                { "value": "auto", "name": "Auto" }
            ]
        },
        {
            "id": "mode",
            "name": "Permission Mode",
            "category": "mode",
            "type": "select",
            "currentValue": cur_mode,
            "options": [
                { "value": "edit", "name": "Edit" },
                { "value": "agent", "name": "Agent (Auto-Approve Safe Edits)" },
                { "value": "ask", "name": "Read-Only" }
            ]
        }
    ])
}

fn extract_prompt_text(params: &Value) -> String {
    if let Some(arr) = params.get("prompt").and_then(Value::as_array) {
        let mut parts: Vec<String> = Vec::new();
        for block in arr {
            let kind = block.get("type").and_then(Value::as_str).unwrap_or("text");
            match kind {
                "text" => {
                    if let Some(t) = block.get("text").and_then(Value::as_str) {
                        if !t.trim().is_empty() {
                            parts.push(t.to_string());
                        }
                    }
                }
                "resource" => {
                    let uri = block
                        .pointer("/resource/uri")
                        .and_then(Value::as_str)
                        .unwrap_or("resource");
                    if let Some(text) = block.pointer("/resource/text").and_then(Value::as_str) {
                        parts.push(format!("[Resource: {uri}]\n{text}"));
                    }
                }
                "resource_link" => {
                    let uri = block.get("uri").and_then(Value::as_str).unwrap_or("");
                    let name = block.get("name").and_then(Value::as_str).unwrap_or(uri);
                    if !uri.is_empty() {
                        parts.push(format!("[Resource Link: {name} ({uri})]"));
                    }
                }
                _ => {}
            }
        }
        return parts.join("\n\n");
    }
    params
        .get("text")
        .or_else(|| params.get("prompt"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string()
}

fn map_tool_kind(tool: &str) -> &'static str {
    match tool {
        "read_files" | "project_info" | "list_files" => "read",
        "search" | "lesson_search" => "search",
        "edit_files" | "write_file" => "edit",
        "run_command" | "start_job" | "poll_job" | "stop_job" => "execute",
        "browser_act" | "browser_eval" | "browser_snapshot" | "browser_screenshot" => "fetch",
        _ => "other",
    }
}

pub fn run_acp_stdio(opts: AcpCliOptions) -> io::Result<()> {
    if opts.print_version {
        println!("{ACP_COMPAT_VERSION} (gcb-host {HOST_VERSION})");
        return Ok(());
    }
    let stdin = io::stdin();
    let stdout = io::stdout();
    run_acp_streams(stdin.lock(), stdout, opts)
}

pub fn run_acp_streams<R: BufRead, W: Write + Send + 'static>(
    reader: R,
    writer: W,
    opts: AcpCliOptions,
) -> io::Result<()> {
    let state = Arc::new(Mutex::new(AcpServerState::new(opts)));
    let writer = Arc::new(Mutex::new(writer));

    for line_res in reader.lines() {
        let line = line_res?;
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }

        let msg: Value = match serde_json::from_str(trimmed) {
            Ok(v) => v,
            Err(e) => {
                let err = json!({
                    "jsonrpc": "2.0",
                    "id": null,
                    "error": { "code": -32700, "message": format!("Parse error: {e}") }
                });
                let _ = write_json_line(&writer, &err);
                continue;
            }
        };

        let Some(method) = msg.get("method").and_then(Value::as_str) else {
            continue;
        };
        let id = msg.get("id").cloned();
        let params = msg.get("params").cloned().unwrap_or_else(|| json!({}));

        if method == "session/cancel" {
            handle_session_cancel(&state, &params);
            if let Some(req_id) = id {
                let resp = json!({ "jsonrpc": "2.0", "id": req_id, "result": {} });
                let _ = write_json_line(&writer, &resp);
            }
            continue;
        }

        if method == "session/prompt" {
            let req_id = id.unwrap_or(Value::Null);
            let st_clone = Arc::clone(&state);
            let wr_clone = Arc::clone(&writer);
            std::thread::spawn(move || {
                let resp = handle_session_prompt(&st_clone, &wr_clone, req_id, &params);
                let _ = write_json_line(&wr_clone, &resp);
            });
            continue;
        }

        if id.is_none() {
            continue;
        }
        let req_id = id.unwrap();
        let resp = handle_sync_acp_method(&state, method, req_id, &params);
        write_json_line(&writer, &resp)?;
    }

    Ok(())
}

fn handle_sync_acp_method(
    state: &Arc<Mutex<AcpServerState>>,
    method: &str,
    id: Value,
    params: &Value,
) -> Value {
    match method {
        "initialize" => {
            if let Some(name) = params.pointer("/clientInfo/name").and_then(Value::as_str) {
                let mut guard = state.lock().unwrap();
                if !name.trim().is_empty() {
                    guard.client_cfg.client_name = format!("{}-acp", name.trim());
                }
            }
            json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": {
                    "protocolVersion": ACP_PROTOCOL_VERSION,
                    "agentInfo": {
                        "name": "gcb-agent",
                        "version": HOST_VERSION
                    },
                    "agentCapabilities": {
                        "loadSession": true,
                        "promptCapabilities": {
                            "image": false,
                            "audio": false,
                            "embeddedContext": true
                        },
                        "mcpCapabilities": {
                            "http": false,
                            "sse": false
                        },
                        "sessionCapabilities": {
                            "list": {},
                            "resume": {},
                            "close": {}
                        }
                    },
                    "authMethods": []
                }
            })
        }
        "authenticate" => json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": {}
        }),
        "session/new" => {
            let mut guard = state.lock().unwrap();
            let cwd = params
                .get("cwd")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(String::from)
                .or_else(|| guard.workspace_override.clone())
                .or_else(|| env::current_dir().ok().map(|p| p.to_string_lossy().into_owned()))
                .unwrap_or_default();
            let sid = format!("gcb-acp-{}", guard.next_session_num);
            guard.next_session_num += 1;
            let target = guard.default_target.clone();
            let model = guard.default_model.clone();
            let mode = guard.default_mode.clone();
            guard.sessions.insert(
                sid.clone(),
                AcpSessionState {
                    session_id: sid.clone(),
                    cwd,
                    target: target.clone(),
                    model,
                    mode: mode.clone(),
                    conv_id: None,
                    active_task_id: None,
                    cancel_flag: Arc::new(AtomicBool::new(false)),
                },
            );
            json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": {
                    "sessionId": sid,
                    "modes": available_modes_payload(&mode),
                    "models": available_models_payload(&target),
                    "configOptions": config_options_payload(&mode, &target)
                }
            })
        }
        "session/load" | "session/resume" => {
            let req_sid = params
                .get("sessionId")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let Some(sid) = req_sid else {
                return json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "error": { "code": -32602, "message": "Missing 'sessionId'" }
                });
            };
            let mut guard = state.lock().unwrap();
            if let Some(existing) = guard.sessions.get(sid).cloned() {
                return json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "result": {
                        "sessionId": existing.session_id,
                        "modes": available_modes_payload(&existing.mode),
                        "models": available_models_payload(&existing.target),
                        "configOptions": config_options_payload(&existing.mode, &existing.target)
                    }
                });
            }
            let store = DockSessionStore::new();
            let persisted = store.get(sid);
            let cwd = params
                .get("cwd")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(String::from)
                .or_else(|| persisted.as_ref().map(|p| p.effective_root.clone()))
                .or_else(|| guard.workspace_override.clone())
                .unwrap_or_default();
            let target = persisted
                .as_ref()
                .map(|p| p.target.clone())
                .unwrap_or_else(|| guard.default_target.clone());
            let mode = persisted
                .as_ref()
                .map(|p| p.mode.clone())
                .unwrap_or_else(|| guard.default_mode.clone());
            let conv_id = persisted.as_ref().map(|p| p.conv_id.clone()).or_else(|| {
                if sid.starts_with("conv_dock_") {
                    Some(sid.to_string())
                } else {
                    None
                }
            });
            guard.sessions.insert(
                sid.to_string(),
                AcpSessionState {
                    session_id: sid.to_string(),
                    cwd,
                    target: target.clone(),
                    model: persisted.and_then(|p| p.model),
                    mode: mode.clone(),
                    conv_id,
                    active_task_id: None,
                    cancel_flag: Arc::new(AtomicBool::new(false)),
                },
            );
            json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": {
                    "sessionId": sid,
                    "modes": available_modes_payload(&mode),
                    "models": available_models_payload(&target),
                    "configOptions": config_options_payload(&mode, &target)
                }
            })
        }
        "session/list" => {
            let cwd = params.get("cwd").and_then(Value::as_str);
            let sessions = {
                let guard = state.lock().unwrap();
                if let Some(daemon) = try_read_running_daemon(&guard.client_cfg) {
                    list_sessions(&daemon, &guard.client_cfg.client_name, cwd)
                        .ok()
                        .and_then(|v| v.get("sessions").cloned())
                        .and_then(|v| v.as_array().cloned())
                } else {
                    None
                }
            };
            let list_val: Vec<Value> = if let Some(arr) = sessions {
                arr.into_iter()
                    .map(|item| {
                        json!({
                            "sessionId": item.get("convId").and_then(Value::as_str).unwrap_or(""),
                            "cwd": item.get("effectiveRoot").and_then(Value::as_str).unwrap_or(""),
                            "title": format!(
                                "GCB {} ({})",
                                item.get("platform").or_else(|| item.get("target")).and_then(Value::as_str).unwrap_or("gemini"),
                                item.get("lastState").and_then(Value::as_str).unwrap_or("idle")
                            ),
                            "updatedAt": item.get("updatedAtMs").and_then(Value::as_u64).unwrap_or(0)
                        })
                    })
                    .collect()
            } else {
                DockSessionStore::new()
                    .list(cwd)
                    .into_iter()
                    .map(|s| {
                        json!({
                            "sessionId": s.conv_id,
                            "cwd": s.effective_root,
                            "title": format!("GCB {} ({})", s.platform.as_deref().unwrap_or(&s.target), s.last_state),
                            "updatedAt": s.updated_at_ms
                        })
                    })
                    .collect()
            };
            json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": {
                    "sessions": list_val
                }
            })
        }
        "session/close" => {
            if let Some(sid) = params.get("sessionId").and_then(Value::as_str) {
                let mut guard = state.lock().unwrap();
                guard.sessions.remove(sid);
            }
            json!({ "jsonrpc": "2.0", "id": id, "result": {} })
        }
        "session/set_mode" => {
            let sid = params.get("sessionId").and_then(Value::as_str).unwrap_or("");
            let mode_id = params.get("modeId").and_then(Value::as_str).unwrap_or("edit");
            let mut guard = state.lock().unwrap();
            if let Some(sess) = guard.sessions.get_mut(sid) {
                sess.mode = match mode_id {
                    "ask" | "read_only" => "read_only".to_string(),
                    "agent" => "agent".to_string(),
                    _ => "edit".to_string(),
                };
            }
            json!({ "jsonrpc": "2.0", "id": id, "result": {} })
        }
        "session/set_model" => {
            let sid = params.get("sessionId").and_then(Value::as_str).unwrap_or("");
            let model_id = params.get("modelId").and_then(Value::as_str).unwrap_or("gemini-web");
            let mut guard = state.lock().unwrap();
            if let Some(sess) = guard.sessions.get_mut(sid) {
                match model_id {
                    "gemini-web" | "aistudio" | "auto" => {
                        sess.target = model_id.to_string();
                        sess.model = None;
                    }
                    other => {
                        sess.model = Some(other.to_string());
                    }
                }
            }
            json!({ "jsonrpc": "2.0", "id": id, "result": {} })
        }
        "session/set_config_option" => {
            let sid = params.get("sessionId").and_then(Value::as_str).unwrap_or("");
            let config_id = params.get("configId").and_then(Value::as_str).unwrap_or("");
            let val = params.get("value").and_then(Value::as_str).unwrap_or("");
            let mut guard = state.lock().unwrap();
            if let Some(sess) = guard.sessions.get_mut(sid) {
                match config_id {
                    "model" => {
                        if matches!(val, "gemini-web" | "aistudio" | "auto") {
                            sess.target = val.to_string();
                        } else if !val.is_empty() {
                            sess.model = Some(val.to_string());
                        }
                    }
                    "mode" => {
                        sess.mode = match val {
                            "ask" | "read_only" => "read_only".to_string(),
                            "agent" => "agent".to_string(),
                            _ => "edit".to_string(),
                        };
                    }
                    _ => {}
                }
                let opts = config_options_payload(&sess.mode, &sess.target);
                return json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "result": { "configOptions": opts }
                });
            }
            json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": { "configOptions": [] }
            })
        }
        other => json!({
            "jsonrpc": "2.0",
            "id": id,
            "error": {
                "code": -32601,
                "message": format!("Method not found: '{other}'")
            }
        }),
    }
}

fn handle_session_cancel(state: &Arc<Mutex<AcpServerState>>, params: &Value) {
    let Some(sid) = params.get("sessionId").and_then(Value::as_str) else {
        return;
    };
    let (cancel_flag, active_task, client_cfg) = {
        let guard = state.lock().unwrap();
        let Some(sess) = guard.sessions.get(sid) else {
            return;
        };
        (
            Arc::clone(&sess.cancel_flag),
            sess.active_task_id.clone(),
            guard.client_cfg.clone(),
        )
    };
    cancel_flag.store(true, Ordering::SeqCst);
    if let Some(tid) = active_task {
        if let Some(daemon) = try_read_running_daemon(&client_cfg) {
            let _ = cancel_task(&daemon, &client_cfg.client_name, &tid);
        }
    }
}

fn emit_session_update<W: Write>(writer: &Arc<Mutex<W>>, session_id: &str, update: Value) {
    let notif = json!({
        "jsonrpc": "2.0",
        "method": "session/update",
        "params": {
            "sessionId": session_id,
            "update": update
        }
    });
    let _ = write_json_line(writer, &notif);
}

fn handle_session_prompt<W: Write>(
    state: &Arc<Mutex<AcpServerState>>,
    writer: &Arc<Mutex<W>>,
    id: Value,
    params: &Value,
) -> Value {
    let sid = params
        .get("sessionId")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let prompt_text = extract_prompt_text(params);
    if prompt_text.trim().is_empty() {
        return json!({
            "jsonrpc": "2.0",
            "id": id,
            "error": { "code": -32602, "message": "Empty prompt" }
        });
    }

    let (sess_snapshot, client_cfg) = {
        let mut guard = state.lock().unwrap();
        let Some(sess) = guard.sessions.get_mut(&sid) else {
            return json!({
                "jsonrpc": "2.0",
                "id": id,
                "error": { "code": -32602, "message": format!("Unknown sessionId '{sid}'") }
            });
        };
        sess.cancel_flag.store(false, Ordering::SeqCst);
        (sess.clone(), guard.client_cfg.clone())
    };

    let daemon = match resolve_daemon_online(&client_cfg, Some(&sess_snapshot.target)) {
        Ok(d) => d,
        Err(err) => {
            return json!({
                "jsonrpc": "2.0",
                "id": id,
                "error": { "code": -32000, "message": format!("GCB daemon unavailable: {err}") }
            });
        }
    };

    let turn_res = if let Some(ref existing_conv) = sess_snapshot.conv_id {
        match followup_async(
            &daemon,
            &client_cfg.client_name,
            &sess_snapshot.cwd,
            existing_conv,
            &prompt_text,
            900,
        ) {
            Ok(t) => Ok(t),
            Err(_) => {
                let payload = build_dispatch_payload(&sess_snapshot, &prompt_text);
                dispatch_async(&daemon, &client_cfg.client_name, &sess_snapshot.cwd, &payload)
            }
        }
    } else {
        let payload = build_dispatch_payload(&sess_snapshot, &prompt_text);
        dispatch_async(&daemon, &client_cfg.client_name, &sess_snapshot.cwd, &payload)
    };

    let turn = match turn_res {
        Ok(t) => t,
        Err(err) => {
            return json!({
                "jsonrpc": "2.0",
                "id": id,
                "error": { "code": -32001, "message": format!("Dock dispatch failed: {err}") }
            });
        }
    };

    {
        let mut guard = state.lock().unwrap();
        if let Some(sess) = guard.sessions.get_mut(&sid) {
            sess.conv_id = Some(turn.conv_id.clone());
            sess.active_task_id = Some(turn.task_id.clone());
        }
    }

    let mut streamed_text_any = false;
    let cancel_flag = Arc::clone(&sess_snapshot.cancel_flag);
    let terminal = stream_task_events(
        &daemon,
        &client_cfg.client_name,
        &turn.task_id,
        turn.after_seq,
        || cancel_flag.load(Ordering::SeqCst),
        |ev| match &ev.event {
            DockStreamEvent::StageChanged { stage, thinking_summary, .. } => {
                if let Some(summary) = thinking_summary.as_deref().filter(|s| !s.is_empty()) {
                    emit_session_update(
                        writer,
                        &sid,
                        json!({
                            "sessionUpdate": "agent_thought_chunk",
                            "content": { "type": "text", "text": format!("[{stage}] {summary}\n") }
                        }),
                    );
                }
            }
            DockStreamEvent::ThinkingDelta { summary, delta, .. } => {
                let text = delta.as_deref().unwrap_or(summary.as_str());
                if !text.is_empty() {
                    emit_session_update(
                        writer,
                        &sid,
                        json!({
                            "sessionUpdate": "agent_thought_chunk",
                            "content": { "type": "text", "text": text }
                        }),
                    );
                }
            }
            DockStreamEvent::TextDelta { delta, .. } => {
                if !delta.is_empty() {
                    streamed_text_any = true;
                    emit_session_update(
                        writer,
                        &sid,
                        json!({
                            "sessionUpdate": "agent_message_chunk",
                            "content": { "type": "text", "text": delta }
                        }),
                    );
                }
            }
            DockStreamEvent::ToolStart {
                operation_id,
                tool,
                summary,
                args_preview,
                ..
            } => {
                emit_session_update(
                    writer,
                    &sid,
                    json!({
                        "sessionUpdate": "tool_call",
                        "toolCallId": operation_id,
                        "title": summary,
                        "name": tool,
                        "kind": map_tool_kind(tool),
                        "status": "in_progress",
                        "rawInput": args_preview
                    }),
                );
            }
            DockStreamEvent::ToolEnd {
                operation_id,
                tool,
                ok,
                summary,
                duration_ms,
                ..
            } => {
                emit_session_update(
                    writer,
                    &sid,
                    json!({
                        "sessionUpdate": "tool_call_update",
                        "toolCallId": operation_id,
                        "title": summary,
                        "name": tool,
                        "status": if *ok { "completed" } else { "failed" },
                        "rawOutput": { "ok": ok, "durationMs": duration_ms, "summary": summary }
                    }),
                );
            }
            DockStreamEvent::NeedsApproval { kind, reason, recovery_hint, .. } => {
                let hint = recovery_hint.as_deref().unwrap_or("Inspect the Chrome tab via GCB Workbench.");
                emit_session_update(
                    writer,
                    &sid,
                    json!({
                        "sessionUpdate": "agent_message_chunk",
                        "content": {
                            "type": "text",
                            "text": format!("\n[GCB Needs Human: {kind}] {reason}\n{hint}\n")
                        }
                    }),
                );
                streamed_text_any = true;
            }
            DockStreamEvent::Completed { final_reply, .. } => {
                if !streamed_text_any && !final_reply.is_empty() {
                    emit_session_update(
                        writer,
                        &sid,
                        json!({
                            "sessionUpdate": "agent_message_chunk",
                            "content": { "type": "text", "text": final_reply }
                        }),
                    );
                }
            }
            _ => {}
        },
    );

    {
        let mut guard = state.lock().unwrap();
        if let Some(sess) = guard.sessions.get_mut(&sid) {
            sess.active_task_id = None;
        }
    }

    match terminal {
        Ok(Some(DockStreamEvent::Completed { .. })) => json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": { "stopReason": "end_turn" }
        }),
        Ok(Some(DockStreamEvent::Cancelled { .. })) => json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": { "stopReason": "cancelled" }
        }),
        Ok(Some(DockStreamEvent::NeedsApproval { .. })) => json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": { "stopReason": "end_turn" }
        }),
        Ok(Some(DockStreamEvent::Error { message, .. })) => json!({
            "jsonrpc": "2.0",
            "id": id,
            "error": { "code": -32002, "message": message }
        }),
        Ok(None) => json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": {
                "stopReason": if sess_snapshot.cancel_flag.load(Ordering::SeqCst) {
                    "cancelled"
                } else {
                    "end_turn"
                }
            }
        }),
        Ok(_) => json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": { "stopReason": "end_turn" }
        }),
        Err(err) => json!({
            "jsonrpc": "2.0",
            "id": id,
            "error": { "code": -32003, "message": format!("Event stream failed: {err}") }
        }),
    }
}

fn build_dispatch_payload(sess: &AcpSessionState, prompt_text: &str) -> Value {
    let (mode, auto_approve) = match sess.mode.as_str() {
        "read_only" | "ask" => ("read_only", false),
        "agent" => ("edit", true),
        _ => ("edit", false),
    };
    let mut payload = json!({
        "brief_text": prompt_text,
        "workspace_dir": sess.cwd,
        "target": sess.target,
        "mode": mode,
        "auto_approve_safe_edits": auto_approve,
        "async": true
    });
    if let Some(ref m) = sess.model {
        payload["model"] = Value::String(m.clone());
    }
    payload
}
