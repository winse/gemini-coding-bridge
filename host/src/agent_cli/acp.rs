use super::client::{
    cancel_task, dispatch_async, followup_with_model, list_sessions, resolve_daemon_online,
    stream_task_events, try_read_running_daemon, DockClientConfig,
};
mod models;
use crate::dock::events::DockStreamEvent;
use crate::dock::WebModelSelection;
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
    selection: Option<WebModelSelection>,
    catalog: models::Catalog,
    orca: bool,
    mode: String,
    conv_id: Option<String>,
    /// A persisted Dock conversation that may belong to this ACP session.
    /// Keep it separate from `conv_id` until a real prompt arrives so model
    /// discovery sessions can be deleted without hiding an existing chat.
    resume_candidate: Option<String>,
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
                            "options": {},
                            "list": {},
                            "resume": {},
                            "delete": {},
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
        "session/options" => {
            let guard = state.lock().unwrap();
            let cwd = params
                .get("cwd")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(String::from)
                .or_else(|| guard.workspace_override.clone())
                .or_else(|| env::current_dir().ok().map(|p| p.to_string_lossy().into_owned()))
                .unwrap_or_default();
            let target = guard.default_target.clone();
            let model = guard.default_model.clone();
            let mode = guard.default_mode.clone();
            let cfg = guard.client_cfg.clone();
            drop(guard);

            let mut session = AcpSessionState {
                session_id: "gcb-acp-options".to_string(),
                cwd,
                target: target.clone(),
                model,
                selection: None,
                catalog: models::discover(&cfg, &target),
                orca: models::is_orca(&cfg),
                mode,
                conv_id: None,
                resume_candidate: None,
                active_task_id: None,
                cancel_flag: Arc::new(AtomicBool::new(false)),
            };
            session.select_orca_page_model();
            session.initialize_model();
            let result = session.session_result();
            json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": {
                    "configOptions": result["configOptions"],
                    "modes": result["modes"]
                }
            })
        }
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
            let mut session = AcpSessionState {
                session_id: sid.clone(),
                cwd,
                target: guard.default_target.clone(),
                model: guard.default_model.clone(),
                selection: None,
                catalog: models::Catalog::default(),
                orca: models::is_orca(&guard.client_cfg),
                mode: guard.default_mode.clone(),
                conv_id: None,
                resume_candidate: None,
                active_task_id: None,
                cancel_flag: Arc::new(AtomicBool::new(false)),
            };
            let cfg = guard.client_cfg.clone();
            drop(guard);
            // ACP clients may restart the stdio adapter after a failed turn and
            // reuse the same local session number.  Recover the last Dock
            // conversation for that client/workspace, but defer binding it
            // until a prompt is actually sent.  Orca uses disposable sessions
            // for model discovery and must not hide a real chat on delete.
            let persisted_resume = DockSessionStore::new().latest_for_acp_session(
                &cfg.client_name,
                &sid,
                &session.cwd,
            );
            if let Some(record) = persisted_resume {
                if record.target == session.target
                    || (record.target == "gemini" && session.target == "gemini-web")
                {
                    session.model = record.model;
                    session.selection = record.model_selection;
                    session.mode = record.mode;
                    session.resume_candidate = Some(record.conv_id);
                }
            }
            session.catalog = models::discover(&cfg, &session.target);
            session.select_orca_page_model();
            session.initialize_model();
            // ACP clients may provide initial model, thought level, or mode choices
            // when creating a session. Apply them in the order supplied and ignore
            // stale values that are unavailable for the discovered catalog.
            if let Some(config_options) = params.get("configOptions").and_then(Value::as_array) {
                for option in config_options {
                    let Some(config_id) = option.get("configId").and_then(Value::as_str) else {
                        continue;
                    };
                    let Some(value) = option.get("value").and_then(Value::as_str) else {
                        continue;
                    };
                    let _ = session.configure(config_id, value, false);
                }
            }
            let result = session.session_result();
            state.lock().unwrap().sessions.insert(sid, session);
            json!({ "jsonrpc": "2.0", "id": id, "result": result })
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
            let guard = state.lock().unwrap();
            let cfg = guard.client_cfg.clone();
            if let Some(target) = guard.sessions.get(sid).map(|s| s.target.clone()) {
                drop(guard);
                let catalog = models::discover(&cfg, &target);
                let mut guard = state.lock().unwrap();
                let existing = guard.sessions.get_mut(sid).unwrap();
                existing.catalog = catalog;
                existing.initialize_model();
                return json!({ "jsonrpc": "2.0", "id": id, "result": existing.session_result() });
            }
            let store = DockSessionStore::new();
            let direct_persisted = store.get(sid);
            let cwd = params
                .get("cwd")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(String::from)
                .or_else(|| direct_persisted.as_ref().map(|p| p.effective_root.clone()))
                .or_else(|| guard.workspace_override.clone())
                .unwrap_or_default();
            let persisted = direct_persisted.or_else(|| {
                store.latest_for_acp_session(&cfg.client_name, sid, &cwd)
            });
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
            drop(guard);
            let catalog = models::discover(&cfg, &target);
            let mut session = AcpSessionState {
                session_id: sid.to_string(),
                cwd,
                target,
                model: persisted.as_ref().and_then(|p| p.model.clone()),
                selection: persisted.and_then(|p| p.model_selection),
                catalog,
                orca: models::is_orca(&cfg),
                mode,
                conv_id,
                resume_candidate: None,
                active_task_id: None,
                cancel_flag: Arc::new(AtomicBool::new(false)),
            };
            session.select_orca_page_model();
            session.initialize_model();
            let result = session.session_result();
            state.lock().unwrap().sessions.insert(sid.to_string(), session);
            json!({ "jsonrpc": "2.0", "id": id, "result": result })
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
            let mut list_val: Vec<Value> = if let Some(arr) = sessions {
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
            let hidden = DockSessionStore::new().acp_hidden();
            list_val.retain(|item| !hidden.contains(item["sessionId"].as_str().unwrap_or("")));
            json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": {
                    "sessions": list_val
                }
            })
        }
        "session/delete" => {
            // Orca only opens a discovery session if it can discard it afterwards.
            // A listing session has no Dock conversation and needs no disk writes.
            let sid = params["sessionId"].as_str().unwrap_or("").trim();
            if sid.is_empty() {
                return json!({ "jsonrpc": "2.0", "id": id, "error": {
                    "code": -32602, "message": "Missing 'sessionId'"
                }});
            }
            let mut guard = state.lock().unwrap();
            let conv_id = if sid.starts_with("conv_dock_") {
                Some(sid)
            } else {
                guard.sessions.get(sid).and_then(|s| s.conv_id.as_deref())
            };
            if guard.sessions.values().any(|s| {
                s.active_task_id.is_some()
                    && (s.session_id == sid || (conv_id.is_some() && s.conv_id.as_deref() == conv_id))
            }) {
                return json!({ "jsonrpc": "2.0", "id": id, "error": {
                    "code": -32000, "message": "Cannot delete an active session"
                }});
            }
            if let Some(conv_id) = conv_id {
                if let Err(err) = DockSessionStore::new().hide_from_acp(conv_id) {
                    return json!({ "jsonrpc": "2.0", "id": id, "error": {
                        "code": -32000, "message": format!("Cannot update ACP history: {err}")
                    }});
                }
            }
            guard.sessions.remove(sid);
            json!({ "jsonrpc": "2.0", "id": id, "result": {} })
        }
        "session/close" => {
            if let Some(sid) = params.get("sessionId").and_then(Value::as_str) {
                let mut guard = state.lock().unwrap();
                guard.sessions.remove(sid);
            }
            json!({ "jsonrpc": "2.0", "id": id, "result": {} })
        }
        "session/set_mode" | "session/set_model" | "session/set_config_option" => {
            let sid = params["sessionId"].as_str().unwrap_or("");
            let (key, field) = match method {
                "session/set_mode" => ("mode", "modeId"),
                "session/set_model" => ("model", "modelId"),
                _ => (params["configId"].as_str().unwrap_or(""), "value"),
            };
            let value = params[field].as_str().unwrap_or("").trim();
            let refresh = if key == "model" && matches!(value, "gemini-web" | "gemini") {
                let guard = state.lock().unwrap();
                let cfg = guard.sessions.contains_key(sid).then(|| guard.client_cfg.clone());
                drop(guard);
                cfg.map(|cfg| models::discover(&cfg, value))
            } else {
                None
            };
            let mut guard = state.lock().unwrap();
            let result = guard.sessions.get_mut(sid).ok_or("Unknown sessionId").and_then(|sess| {
                sess.configure(key, value, method == "session/set_model")?;
                if let Some(catalog) = refresh { sess.catalog = catalog; }
                Ok(if method == "session/set_config_option" {
                    json!({ "configOptions": sess.session_result()["configOptions"] })
                } else {
                    json!({})
                })
            });
            match result {
                Ok(result) => json!({ "jsonrpc": "2.0", "id": id, "result": result }),
                Err(message) => json!({ "jsonrpc": "2.0", "id": id, "error": { "code": -32602, "message": message } }),
            }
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

    let (mut sess_snapshot, client_cfg) = {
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

    // Bind a recovered conversation only when this ACP session sends a real
    // prompt.  A model-picker probe may create and delete a session without a
    // prompt, and must leave the existing Dock history visible.
    if sess_snapshot.conv_id.is_none() {
        if let Some(candidate) = sess_snapshot.resume_candidate.clone() {
            if DockSessionStore::new().get(&candidate).is_some() {
                sess_snapshot.conv_id = Some(candidate.clone());
                let mut guard = state.lock().unwrap();
                if let Some(sess) = guard.sessions.get_mut(&sid) {
                    sess.conv_id = Some(candidate);
                    sess.resume_candidate = None;
                }
            }
        }
    }

    // session/new can precede Chrome startup. Populate the live session once online.
    if sess_snapshot.needs_catalog() {
        if let Some(catalog) = models::read_catalog(&daemon, &client_cfg.client_name, false) {
            let options = {
                let mut guard = state.lock().unwrap();
                guard.sessions.get_mut(&sid).map(|session| {
                    session.catalog = catalog.clone();
                    session.initialize_model();
                    session.session_result()["configOptions"].clone()
                })
            };
            sess_snapshot.catalog = catalog;
            sess_snapshot.initialize_model();
            if let Some(config) = options.filter(|_| !sess_snapshot.needs_catalog()) {
                emit_session_update(writer, &sid, json!({
                    "sessionUpdate": "config_option_update", "configOptions": config
                }));
            }
        }
    }
    // An older daemon would silently discard the structured fields. Probe the actual
    // connected extension too (it may have changed since session/new).
    if sess_snapshot.selection.is_some()
        && models::read_catalog(&daemon, &client_cfg.client_name, true).is_none()
    {
        return json!({ "jsonrpc": "2.0", "id": id, "error": {
            "code": -32001, "message": "Connected Host/extension cannot confirm Gemini model selection. Prompt not sent."
        }});
    }
    let payload = build_dispatch_payload(&sess_snapshot, &prompt_text);
    let dispatch = || dispatch_async(&daemon, &client_cfg.client_name, &sess_snapshot.cwd, &payload);
    let turn_res = if let Some(ref existing_conv) = sess_snapshot.conv_id {
        match followup_with_model(
            &daemon, &client_cfg.client_name, &sess_snapshot.cwd, existing_conv,
            &prompt_text, 900, Some(&payload),
        ) {
            // A persisted conversation may no longer be resident after a daemon restart.
            Err(err) if err.to_string().contains("Unknown Dock conv_id") => dispatch(),
            result => result,
        }
    } else {
        dispatch()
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
            if sess.target == sess_snapshot.target {
                sess.conv_id = Some(turn.conv_id.clone());
            }
            sess.resume_candidate = None;
            sess.active_task_id = Some(turn.task_id.clone());
        }
    }
    DockSessionStore::new().bind_acp_session(
        &turn.conv_id,
        &client_cfg.client_name,
        &sid,
    );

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
        Ok(None) if sess_snapshot.selection.is_some() && !sess_snapshot.cancel_flag.load(Ordering::SeqCst) => json!({
            "jsonrpc": "2.0", "id": id, "error": {
                "code": -32003, "message": "Dock event stream closed without confirming the turn outcome"
            }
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
    if let Some(selection) = &sess.selection {
        payload["model_selection"] = json!(selection);
    }
    payload
}
