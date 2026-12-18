use super::browser_launcher::{
    ensure_daemon_online_or_launch, is_daemon_port_reachable, BrowserLaunchConfig,
};
use super::daemon_state::{read_daemon_record, read_daemon_record_at, DaemonRecord};
use super::{exposed_mcp_tools, MCP_PROTOCOL_VERSION};
use crate::error::{HostError, HostResult};
use crate::filesystem::edit::{commit_prepared_edits, prepare_edit_files, prepare_write_file};
use crate::filesystem::index::WorkspaceIndexManager;
use crate::filesystem::read::{
    execute_list_files_with_index, execute_project_info, execute_read_files,
    execute_search_with_index,
};
use crate::rpc::HOST_VERSION;
use crate::workspace::WorkspaceRegistry;
use crate::workspace_prompt::prompt_authorize_workspace_on_demand_sync;
use crate::workspace_resolver::{
    resolve_workspace, WorkspaceAuthScope, WorkspaceCandidateInput, WorkspaceError,
};
use serde_json::{json, Value};
use std::collections::VecDeque;
use std::env;
use std::io::{self, BufRead, BufReader, Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::PathBuf;
use std::time::Duration;

pub const INTERNAL_ROOTS_REQ_ID: &str = "__gcb_internal_roots_list_1";

/// Strict whitelist of MCP `tools/call` tool names that genuinely require opening/using a
/// browser background page/tab and may trigger Chrome auto-launch when the daemon is offline.
///
/// Protocol discovery/handshake methods (`server/discover`, `initialize`, `ping`, `tools/list`,
/// `prompts/list`, `resources/list`, `notifications/*`, etc.), read-only status/cancel tools
/// (`gcb_status`, `gcb_cancel`), offline `gcb_followup`, global lessons (`lesson_search`,
/// `lesson_record`), and local workspace file/index tools (`project_info`, `list_files`,
/// `search`, `read_files`, `edit_files`, `write_file`) MUST NEVER auto-launch the browser.
pub fn tool_allows_browser_auto_launch(tool_name: &str) -> bool {
    matches!(tool_name, "gcb_dispatch")
}

#[derive(Debug, Clone, Default)]
pub struct StdioProxyOptions {
    pub workspace_override: Option<String>,
    pub default_target: Option<String>,
    pub daemon_json_override: Option<PathBuf>,
    pub data_dir_override: Option<PathBuf>,
    pub client_cwd_override: Option<String>,
    pub browser_launch: BrowserLaunchConfig,
}

#[derive(Default)]
struct ProxySessionState {
    client_supports_roots: bool,
    cached_roots: Vec<String>,
    client_name: String,
    awaiting_roots_probe: bool,
    deferred_requests: VecDeque<Value>,
    browser_auto_launched: bool,
    offline_search_index: WorkspaceIndexManager,
}

pub fn parse_mcp_stdio_cli_args(args: &[String]) -> StdioProxyOptions {
    let mut opts = StdioProxyOptions::default();
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--workspace" if i + 1 < args.len() => {
                opts.workspace_override = Some(args[i + 1].clone());
                i += 2;
            }
            "--default-target" if i + 1 < args.len() => {
                opts.default_target = Some(args[i + 1].clone());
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
            "--auto-launch-timeout-sec" if i + 1 < args.len() => {
                opts.browser_launch.wait_timeout_sec = args[i + 1].parse::<u64>().ok();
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

/// Entrypoint for `gcb-host mcp-stdio`: bridges external Agent stdio JSON-RPC <-> resident `gcb-host` Loopback `/mcp`,
/// automatically launching Chrome on Gemini Web / AI Studio / ChatGPT ONLY when a genuine background page request
/// (`gcb_dispatch`) arrives while the browser daemon is offline.
pub fn run_mcp_stdio_proxy(opts: StdioProxyOptions) -> io::Result<()> {
    let stdin = io::stdin();
    let stdout = io::stdout();
    run_mcp_stdio_proxy_streams(stdin.lock(), stdout.lock(), opts)
}

pub fn run_mcp_stdio_proxy_streams<R: BufRead, W: Write>(
    reader: R,
    mut writer: W,
    opts: StdioProxyOptions,
) -> io::Result<()> {
    let client_cwd = opts
        .client_cwd_override
        .clone()
        .or_else(|| {
            env::current_dir()
                .ok()
                .and_then(|p| p.to_str().map(String::from))
        })
        .unwrap_or_default();

    let mut state = ProxySessionState::default();

    for line_res in reader.lines() {
        let line = line_res?;
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }

        let msg: Value = match serde_json::from_str(trimmed) {
            Ok(v) => v,
            Err(err) => {
                let err_resp = json!({
                    "jsonrpc": "2.0",
                    "id": null,
                    "error": {
                        "code": -32700,
                        "message": format!("Parse error: {err}")
                    }
                });
                writeln!(writer, "{err_resp}")?;
                writer.flush()?;
                continue;
            }
        };

        // 1. Intercept internal `roots/list` probe response from host client
        if msg.get("id").and_then(Value::as_str) == Some(INTERNAL_ROOTS_REQ_ID) {
            if let Some(roots_arr) = msg
                .get("result")
                .and_then(|r| r.get("roots"))
                .and_then(Value::as_array)
            {
                state.cached_roots = roots_arr
                    .iter()
                    .filter_map(|item| item.get("uri").and_then(Value::as_str).map(String::from))
                    .collect();
            }
            state.awaiting_roots_probe = false;
            // Flush any `tools/call` requests deferred while waiting for roots/list response
            while let Some(deferred) = state.deferred_requests.pop_front() {
                handle_tools_call(&deferred, &mut state, &client_cwd, &opts, &mut writer)?;
            }
            continue;
        }

        // Ignore any other client JSON-RPC responses (no `method` field) without touching Chrome.
        let Some(method) = msg
            .get("method")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
        else {
            continue;
        };

        // 2. Handle ALL JSON-RPC notifications (no `id` or `notifications/*`) without ever launching Chrome.
        if msg.get("id").is_none() || method.starts_with("notifications/") {
            if method == "notifications/initialized" || method == "notifications/roots/list_changed" {
                if state.client_supports_roots {
                    let probe = json!({
                        "jsonrpc": "2.0",
                        "id": INTERNAL_ROOTS_REQ_ID,
                        "method": "roots/list",
                        "params": {}
                    });
                    state.awaiting_roots_probe = true;
                    writeln!(writer, "{probe}")?;
                    writer.flush()?;
                }
            }
            // Notifications require no JSON-RPC response on stdout; forward best-effort ONLY if daemon is already up.
            let _ = try_forward_notification(&msg, &state, &client_cwd, &opts);
            continue;
        }

        // 3. Protocol/handshake/discovery requests: NEVER trigger browser auto-launch!
        if method == "initialize" {
            state.client_supports_roots = msg
                .pointer("/params/capabilities/roots")
                .map(|v| !v.is_null())
                .unwrap_or(false);
            if let Some(name) = msg
                .pointer("/params/clientInfo/name")
                .and_then(Value::as_str)
            {
                state.client_name = name.trim().to_string();
            }
            if try_forward_if_daemon_reachable(&msg, &state, &client_cwd, &opts, &mut writer)? {
                continue;
            }
            if let Some(id) = msg.get("id").cloned() {
                let resp = json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "result": {
                        "protocolVersion": MCP_PROTOCOL_VERSION,
                        "serverInfo": {
                            "name": "gcb-host",
                            "version": HOST_VERSION
                        },
                        "capabilities": {
                            "tools": {
                                "listChanged": false
                            }
                        }
                    }
                });
                writeln!(writer, "{resp}")?;
                writer.flush()?;
            }
            continue;
        }

        if method == "ping" {
            if let Some(id) = msg.get("id").cloned() {
                let resp = json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "result": {}
                });
                writeln!(writer, "{resp}")?;
                writer.flush()?;
            }
            continue;
        }

        if method == "tools/list" {
            if try_forward_if_daemon_reachable(&msg, &state, &client_cwd, &opts, &mut writer)? {
                continue;
            }
            if let Some(id) = msg.get("id").cloned() {
                let resp = json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "result": {
                        "tools": exposed_mcp_tools()
                    }
                });
                writeln!(writer, "{resp}")?;
                writer.flush()?;
            }
            continue;
        }

        if method == "tools/call" {
            // If a `tools/call` arrives right after `notifications/initialized` before the client answered our
            // `roots/list` probe on the next line, defer it until the probe response arrives (or flush at EOF).
            if state.awaiting_roots_probe {
                state.deferred_requests.push_back(msg);
                continue;
            }
            handle_tools_call(&msg, &mut state, &client_cwd, &opts, &mut writer)?;
            continue;
        }

        // 4. Any other MCP method (e.g. Claude Code's `server/discover` probe, `prompts/list`,
        //    `resources/list`, `resources/templates/list`, `logging/setLevel`, `completion/complete`):
        //    Forward ONLY if daemon is already online; otherwise immediately reply `-32601 Method not found`
        //    WITHOUT launching Chrome or blocking startup!
        if try_forward_if_daemon_reachable(&msg, &state, &client_cwd, &opts, &mut writer)? {
            continue;
        }
        if let Some(id) = msg.get("id").cloned() {
            let err_resp = json!({
                "jsonrpc": "2.0",
                "id": id,
                "error": {
                    "code": -32601,
                    "message": format!("Method not found: '{method}'")
                }
            });
            writeln!(writer, "{err_resp}")?;
            writer.flush()?;
        }
    }

    // Drain any remaining deferred `tools/call` requests if stdin closed before roots/list reply
    state.awaiting_roots_probe = false;
    while let Some(deferred) = state.deferred_requests.pop_front() {
        handle_tools_call(&deferred, &mut state, &client_cwd, &opts, &mut writer)?;
    }

    Ok(())
}

fn load_daemon(opts: &StdioProxyOptions) -> io::Result<DaemonRecord> {
    if let Some(ref custom_path) = opts.daemon_json_override {
        read_daemon_record_at(custom_path)
    } else {
        read_daemon_record()
    }
}

fn try_forward_notification(
    msg: &Value,
    state: &ProxySessionState,
    client_cwd: &str,
    opts: &StdioProxyOptions,
) -> io::Result<()> {
    let daemon = load_daemon(opts)?;
    if !is_daemon_port_reachable(&daemon) {
        return Ok(());
    }
    let _ = post_loopback_mcp(&daemon, msg, state, client_cwd, opts)?;
    Ok(())
}

/// Forwards `msg` to an already-online loopback daemon WITHOUT ever launching Chrome.
/// Returns `Ok(true)` if the daemon handled the request and any response was written to `writer`;
/// returns `Ok(false)` if the daemon is offline or unreachable so the caller can handle locally.
fn try_forward_if_daemon_reachable<W: Write>(
    msg: &Value,
    state: &ProxySessionState,
    client_cwd: &str,
    opts: &StdioProxyOptions,
    writer: &mut W,
) -> io::Result<bool> {
    let Ok(daemon) = load_daemon(opts) else {
        return Ok(false);
    };
    if !is_daemon_port_reachable(&daemon) {
        return Ok(false);
    }
    let Ok((status, body)) = post_loopback_mcp(&daemon, msg, state, client_cwd, opts) else {
        return Ok(false);
    };
    if let Some(id) = msg.get("id").cloned() {
        write_http_mcp_reply(writer, id, status, &body)?;
    }
    Ok(true)
}

fn write_http_mcp_reply<W: Write>(
    writer: &mut W,
    id: Value,
    status: u16,
    body: &str,
) -> io::Result<()> {
    let trimmed_body = body.trim();
    if status == 200 && !trimmed_body.is_empty() {
        writeln!(writer, "{trimmed_body}")?;
        writer.flush()?;
    } else if status != 202 {
        let err_resp = json!({
            "jsonrpc": "2.0",
            "id": id,
            "error": {
                "code": -32002,
                "message": format!("GCB loopback /mcp returned HTTP {status}: {trimmed_body}")
            }
        });
        writeln!(writer, "{err_resp}")?;
        writer.flush()?;
    }
    Ok(())
}

fn write_tool_result<W: Write>(
    writer: &mut W,
    id: Value,
    res: HostResult<Value>,
) -> io::Result<()> {
    let resp = match res {
        Ok(data) => {
            let text = serde_json::to_string_pretty(&data).unwrap_or_else(|_| "{}".to_string());
            json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": {
                    "content": [{ "type": "text", "text": text }],
                    "structuredContent": data,
                    "isError": false
                }
            })
        }
        Err(err) => json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": {
                "content": [{ "type": "text", "text": format!("[{}] {}", err.code.as_str(), err.message) }],
                "isError": true
            }
        }),
    };
    writeln!(writer, "{resp}")?;
    writer.flush()
}

fn handle_tools_call<W: Write>(
    msg: &Value,
    state: &mut ProxySessionState,
    client_cwd: &str,
    opts: &StdioProxyOptions,
    writer: &mut W,
) -> io::Result<()> {
    let req_id = msg.get("id").cloned();
    let mut forwarded = msg.clone();
    let tool_name = forwarded
        .pointer("/params/name")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let mut call_target: Option<String> = None;

    if matches!(tool_name.as_str(), "gcb_dispatch" | "gcb_followup") {
        if let Some(params_obj) = forwarded.get_mut("params").and_then(Value::as_object_mut) {
            let args_val = params_obj
                .entry("arguments")
                .or_insert_with(|| Value::Object(Default::default()));
            if let Some(args_obj) = args_val.as_object_mut() {
                if let Some(ref ws_ovr) = opts.workspace_override {
                    let has_ws = args_obj
                        .get("workspace_dir")
                        .or_else(|| args_obj.get("dir"))
                        .or_else(|| args_obj.get("cwd"))
                        .and_then(Value::as_str)
                        .map(|s| !s.trim().is_empty())
                        .unwrap_or(false);
                    if !has_ws {
                        args_obj.insert(
                            "workspace_dir".to_string(),
                            Value::String(ws_ovr.clone()),
                        );
                    }
                }
                if tool_name == "gcb_dispatch" {
                    if let Some(ref target_ovr) = opts.default_target {
                        let has_target = args_obj
                            .get("target")
                            .and_then(Value::as_str)
                            .map(|s| !s.trim().is_empty())
                            .unwrap_or(false);
                        if !has_target {
                            args_obj.insert(
                                "target".to_string(),
                                Value::String(target_ovr.clone()),
                            );
                        }
                    }
                    call_target = args_obj
                        .get("target")
                        .and_then(Value::as_str)
                        .map(String::from);
                }
            }
        }
    }

    // Strict whitelist: ONLY genuine background browser page dispatch (`gcb_dispatch`) may auto-launch Chrome.
    if tool_allows_browser_auto_launch(&tool_name) {
        // Validate non-empty brief_text BEFORE spawning Chrome so malformed calls never pop up a browser.
        let has_brief = forwarded
            .pointer("/params/arguments/brief_text")
            .or_else(|| forwarded.pointer("/params/arguments/brief"))
            .and_then(Value::as_str)
            .map(|s| !s.trim().is_empty())
            .unwrap_or(false);
        if !has_brief {
            if let Some(id) = req_id {
                write_tool_result(
                    writer,
                    id,
                    Err(HostError::invalid_args(
                        "gcb_dispatch requires non-empty 'brief_text'",
                    )),
                )?;
            }
            return Ok(());
        }

        let launch_cfg = opts
            .browser_launch
            .resolve_effective(opts.default_target.as_deref(), call_target.as_deref());

        let daemon = match ensure_daemon_online_or_launch(
            || load_daemon(opts),
            &launch_cfg,
            &mut state.browser_auto_launched,
        ) {
            Ok(d) => d,
            Err(reason) => {
                if let Some(id) = req_id {
                    write_offline_error(writer, id, &format!("GCB_BROWSER_OFFLINE: {reason}"))?;
                }
                return Ok(());
            }
        };

        // Attempt loopback POST; if the previous daemon died in the narrow window right before connect,
        // allow one automatic browser launch retry before failing.
        let mut post_res = post_loopback_mcp(&daemon, &forwarded, state, client_cwd, opts);
        if post_res.is_err() && launch_cfg.enabled && !state.browser_auto_launched {
            if let Ok(fresh_daemon) = ensure_daemon_online_or_launch(
                || load_daemon(opts),
                &launch_cfg,
                &mut state.browser_auto_launched,
            ) {
                post_res = post_loopback_mcp(&fresh_daemon, &forwarded, state, client_cwd, opts);
            }
        }

        match post_res {
            Ok((status, body)) => {
                if status == 200 || status == 202 {
                    // Daemon confirmed alive; allow future on-demand launches if Chrome is closed later.
                    state.browser_auto_launched = false;
                }
                if let Some(id) = req_id {
                    write_http_mcp_reply(writer, id, status, &body)?;
                }
            }
            Err(err) => {
                if let Some(id) = req_id {
                    write_offline_error(
                        writer,
                        id,
                        &format!(
                            "GCB_BROWSER_OFFLINE: Failed to reach GCB loopback /mcp at 127.0.0.1:{}: {err}.",
                            daemon.port
                        ),
                    )?;
                }
            }
        }
        return Ok(());
    }

    // All other tools NEVER auto-launch Chrome. If the browser daemon is already online, forward to it
    // (preserving shared index & PathLeaseRegistry coordination with active browser tabs).
    if try_forward_if_daemon_reachable(&forwarded, state, client_cwd, opts, writer)? {
        return Ok(());
    }

    let Some(id) = req_id else {
        return Ok(());
    };
    let args = forwarded
        .pointer("/params/arguments")
        .cloned()
        .unwrap_or_else(|| json!({}));

    match tool_name.as_str() {
        "gcb_status" => {
            let filter_task = args
                .get("task_id")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let offline_status = if filter_task.is_some() {
                json!({
                    "daemon_ok": false,
                    "extension_connected": false,
                    "browser_launched": false,
                    "task": null,
                    "note": "GCB browser daemon is currently asleep/offline; Chrome is only launched on demand when gcb_dispatch requests a background page."
                })
            } else {
                json!({
                    "daemon_ok": false,
                    "extension_connected": false,
                    "browser_launched": false,
                    "pool": [],
                    "active_tasks": [],
                    "recent_tasks": [],
                    "note": "GCB browser daemon is currently asleep/offline; Chrome is only launched on demand when gcb_dispatch requests a background page."
                })
            };
            write_tool_result(writer, id, Ok(offline_status))?;
        }
        "gcb_followup" => {
            write_offline_error(
                writer,
                id,
                "GCB_BROWSER_OFFLINE: GCB browser daemon is offline, so no existing Dock conversation is active in memory. Call gcb_dispatch to start a new background page task.",
            )?;
        }
        "gcb_cancel" => {
            write_offline_error(
                writer,
                id,
                "GCB_BROWSER_OFFLINE: GCB browser daemon is offline; there are no active Dock tasks to cancel.",
            )?;
        }
        "lesson_search" => {
            let res = crate::lessons::execute_lesson_search(None, None, &args);
            write_tool_result(writer, id, res)?;
        }
        "lesson_record" => {
            let src = if state.client_name.is_empty() {
                Some("mcp-stdio")
            } else {
                Some(state.client_name.as_str())
            };
            let res = crate::lessons::execute_lesson_record(None, None, &args, src);
            write_tool_result(writer, id, res)?;
        }
        "project_info" | "list_files" | "search" | "read_files" | "edit_files" | "write_file" => {
            let res = execute_offline_local_fs_tool(opts, state, client_cwd, &tool_name, &args);
            write_tool_result(writer, id, res)?;
        }
        other => {
            write_tool_result(
                writer,
                id,
                Err(HostError::tool_not_found(format!(
                    "Tool '{other}' is not exposed on loopback /mcp endpoint"
                ))),
            )?;
        }
    }

    Ok(())
}

fn map_workspace_resolver_error(err: WorkspaceError) -> HostError {
    match err {
        WorkspaceError::WorkspaceRequired(_) | WorkspaceError::WorkspaceAmbiguousRoots { .. } => {
            HostError::invalid_args(err.to_string())
        }
        WorkspaceError::WorkspaceNotAuthorized { .. } => {
            HostError::permission_denied(err.to_string())
        }
        WorkspaceError::WorkspaceMismatch { .. } => HostError::session_mismatch(err.to_string()),
        WorkspaceError::InvalidPath(_) => HostError::invalid_path(err.to_string()),
    }
}

/// Executes pure local workspace filesystem/index tools directly inside `gcb-host mcp-stdio`
/// when the Chrome daemon is asleep, so local code reads/searches/edits never pop up a browser.
fn execute_offline_local_fs_tool(
    opts: &StdioProxyOptions,
    state: &ProxySessionState,
    client_cwd: &str,
    tool_name: &str,
    args: &Value,
) -> HostResult<Value> {
    let data_dir = opts
        .data_dir_override
        .clone()
        .unwrap_or_else(crate::resolve_default_data_dir);
    let mut reg = WorkspaceRegistry::load(&data_dir)?;

    let effective_cwd = opts
        .workspace_override
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .or_else(|| {
            let trimmed = client_cwd.trim();
            if trimmed.is_empty() {
                None
            } else {
                Some(trimmed)
            }
        });
    let explicit_path_arg = args
        .get("workspace_dir")
        .or_else(|| args.get("dir"))
        .or_else(|| args.get("cwd"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let folder_selector = args
        .get("folder")
        .or_else(|| args.get("workspace"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let (workspace_id, root, project_name) = if explicit_path_arg.is_some()
        || (folder_selector.is_none()
            && (!state.cached_roots.is_empty() || effective_cwd.is_some()))
    {
        let specs = reg.list_authorized_root_specs();
        let client_name_opt = if state.client_name.trim().is_empty() {
            None
        } else {
            Some(state.client_name.as_str())
        };
        let resolved = match resolve_workspace(&WorkspaceCandidateInput {
            explicit_dir: explicit_path_arg,
            mcp_roots: &state.cached_roots,
            client_cwd: effective_cwd,
            authorized_specs: Some(&specs),
        }) {
            Ok(ok) => ok,
            Err(WorkspaceError::WorkspaceNotAuthorized {
                requested,
                authorized_roots,
                authorize_cmd,
            }) => {
                let approved =
                    prompt_authorize_workspace_on_demand_sync(&requested, client_name_opt)?;
                if approved {
                    let _ = reg.register_directory_with_options(&requested, true, true)?;
                    let refreshed_specs = reg.list_authorized_root_specs();
                    resolve_workspace(&WorkspaceCandidateInput {
                        explicit_dir: explicit_path_arg,
                        mcp_roots: &state.cached_roots,
                        client_cwd: effective_cwd,
                        authorized_specs: Some(&refreshed_specs),
                    })
                    .map_err(map_workspace_resolver_error)?
                } else {
                    return Err(map_workspace_resolver_error(
                        WorkspaceError::WorkspaceNotAuthorized {
                            requested,
                            authorized_roots,
                            authorize_cmd,
                        },
                    ));
                }
            }
            Err(other) => return Err(map_workspace_resolver_error(other)),
        };

        let parent_ws_id = resolved.matched_workspace_id.ok_or_else(|| {
            HostError::permission_denied("WORKSPACE_NOT_AUTHORIZED: No matching authorized workspace")
        })?;
        let summary = match resolved.scope {
            WorkspaceAuthScope::Exact => {
                let rec = reg.get_authorized(&parent_ws_id)?;
                crate::workspace::WorkspacePublicSummary::from(rec)
            }
            WorkspaceAuthScope::ScopedChild => {
                reg.ensure_scoped_child_workspace(&parent_ws_id, &resolved.effective_root)?
            }
            WorkspaceAuthScope::Unchecked => {
                return Err(HostError::permission_denied(
                    "WORKSPACE_NOT_AUTHORIZED: Unchecked workspace scope",
                ));
            }
        };
        let full = reg.get_authorized(&summary.workspace_id)?;
        (
            summary.workspace_id,
            full.root_path.clone(),
            summary.name,
        )
    } else {
        let active = reg.list_active();
        let chosen_id = if let Some(selector) = folder_selector {
            active
                .into_iter()
                .find(|w| {
                    w.workspace_id == selector
                        || w.name.eq_ignore_ascii_case(selector)
                        || w.display_hint.eq_ignore_ascii_case(selector)
                })
                .map(|w| w.workspace_id)
                .ok_or_else(|| {
                    HostError::permission_denied(format!(
                        "Workspace '{selector}' is not authorized in GCB"
                    ))
                })?
        } else if active.len() == 1 {
            active[0].workspace_id.clone()
        } else if active.is_empty() {
            return Err(HostError::permission_denied(
                "No authorized workspace in GCB; authorize a folder first",
            ));
        } else {
            return Err(HostError::invalid_args(
                "Multiple workspaces are authorized; specify workspace_dir or arguments.folder",
            ));
        };
        let full = reg.get_authorized(&chosen_id)?;
        (
            full.workspace_id.clone(),
            full.root_path.clone(),
            full.name.clone(),
        )
    };

    match tool_name {
        "project_info" => execute_project_info(&root, &project_name),
        "list_files" => execute_list_files_with_index(&root, args, Some(&state.offline_search_index)),
        "search" => execute_search_with_index(&root, args, Some(&state.offline_search_index)),
        "read_files" => execute_read_files(&root, args),
        "edit_files" | "write_file" => {
            let lock_path = data_dir
                .join("locks")
                .join(format!("{workspace_id}.edit.lock"));
            let _ws_edit_lock = crate::filesystem::CrossProcessFileLock::acquire(
                &lock_path,
                Duration::from_secs(10),
            )
            .map_err(|e| {
                HostError::patch_conflict(format!(
                    "Workspace '{workspace_id}' is currently locked by another active edit process: {e}"
                ))
            })?;

            let (prepared, _preview) = if tool_name == "edit_files" {
                prepare_edit_files(&root, args)?
            } else {
                let (single, prev) = prepare_write_file(&root, args)?;
                (vec![single], prev)
            };
            let mut rel_paths: Vec<String> = Vec::with_capacity(prepared.len());
            for e in &prepared {
                if !rel_paths.contains(&e.relative_path) {
                    rel_paths.push(e.relative_path.clone());
                }
                if let Some(ref dest) = e.rename_to {
                    if !rel_paths.contains(dest) {
                        rel_paths.push(dest.clone());
                    }
                }
            }
            let checkpoint_id = crate::snapshots::SnapshotStore::new(&data_dir)
                .and_then(|store| {
                    let op_id = format!("offline-{}", &uuid::Uuid::new_v4().simple().to_string()[..12]);
                    store.capture_before_edit("mcp-stdio", &workspace_id, &op_id, &root, &rel_paths)
                })
                .ok()
                .map(|cp| cp.checkpoint_id);

            let (committed, _after_hashes) =
                commit_prepared_edits(&root, &prepared).map_err(|(e, _)| e)?;
            for pe in &prepared {
                if let Some(ref dest) = pe.rename_to {
                    if dest != &pe.relative_path {
                        state.offline_search_index.remove_path(&root, &pe.relative_path);
                    }
                    state.offline_search_index.record_access(&root, dest, 2.0, true);
                } else {
                    state
                        .offline_search_index
                        .record_access(&root, &pe.relative_path, 2.0, true);
                }
            }
            let mut out = json!({
                "applied": true,
                "workspaceId": workspace_id,
                "files": committed["files"].clone()
            });
            if out["files"].is_null() {
                out["files"] = committed;
            }
            if let Some(cp_id) = checkpoint_id {
                out["checkpointId"] = Value::String(cp_id);
            }
            Ok(out)
        }
        other => Err(HostError::tool_not_found(format!(
            "Tool '{other}' is not exposed on loopback /mcp endpoint"
        ))),
    }
}

fn write_offline_error<W: Write>(writer: &mut W, id: Value, message: &str) -> io::Result<()> {
    let resp = json!({
        "jsonrpc": "2.0",
        "id": id,
        "error": {
            "code": -32001,
            "message": message
        }
    });
    writeln!(writer, "{resp}")?;
    writer.flush()
}

fn sanitize_header_value(raw: &str) -> String {
    raw.chars()
        .filter(|c| *c != '\r' && *c != '\n')
        .collect::<String>()
}

/// Zero-dependency blocking HTTP/1.1 POST client strictly targeting `127.0.0.1:<port>/mcp`.
fn post_loopback_mcp(
    daemon: &DaemonRecord,
    payload: &Value,
    state: &ProxySessionState,
    client_cwd: &str,
    opts: &StdioProxyOptions,
) -> io::Result<(u16, String)> {
    let addr: SocketAddr = format!("127.0.0.1:{}", daemon.port)
        .parse()
        .map_err(|e| io::Error::new(io::ErrorKind::InvalidInput, e))?;

    let mut stream = TcpStream::connect_timeout(&addr, Duration::from_secs(3))?;
    // Dock dispatch/followup calls can legitimately run up to 15+ minutes (`timeout_sec`, default 900s).
    let _ = stream.set_read_timeout(Some(Duration::from_secs(1860)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(15)));

    let body_bytes =
        serde_json::to_vec(payload).map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))?;
    let roots_json = serde_json::to_string(&state.cached_roots).unwrap_or_else(|_| "[]".to_string());
    let effective_cwd = opts
        .workspace_override
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or(client_cwd);

    let mut req_head = format!(
        "POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nAuthorization: Bearer {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n",
        daemon.port,
        sanitize_header_value(&daemon.token),
        body_bytes.len()
    );
    if !effective_cwd.is_empty() {
        req_head.push_str(&format!(
            "X-GCB-Client-Cwd: {}\r\n",
            sanitize_header_value(effective_cwd)
        ));
    }
    req_head.push_str(&format!(
        "X-GCB-Client-Roots: {}\r\n",
        sanitize_header_value(&roots_json)
    ));
    if !state.client_name.is_empty() {
        req_head.push_str(&format!(
            "X-GCB-Client-Name: {}\r\n",
            sanitize_header_value(&state.client_name)
        ));
    }
    req_head.push_str("\r\n");

    stream.write_all(req_head.as_bytes())?;
    stream.write_all(&body_bytes)?;
    stream.flush()?;

    let mut reader = BufReader::new(stream);
    let mut status_line = String::new();
    let n = reader.read_line(&mut status_line)?;
    if n == 0 {
        return Err(io::Error::new(
            io::ErrorKind::UnexpectedEof,
            "empty HTTP response from loopback /mcp",
        ));
    }
    let status_code = status_line
        .split_whitespace()
        .nth(1)
        .and_then(|s| s.parse::<u16>().ok())
        .unwrap_or(500);

    let mut content_len: Option<usize> = None;
    loop {
        let mut line = String::new();
        let r = reader.read_line(&mut line)?;
        if r == 0 {
            break;
        }
        let trimmed = line.trim_end_matches(&['\r', '\n'][..]);
        if trimmed.is_empty() {
            break;
        }
        if let Some((k, v)) = trimmed.split_once(':') {
            if k.trim().eq_ignore_ascii_case("content-length") {
                content_len = v.trim().parse::<usize>().ok();
            }
        }
    }

    let resp_bytes = if let Some(expected) = content_len {
        let mut buf = vec![0u8; expected];
        reader.read_exact(&mut buf)?;
        buf
    } else {
        let mut buf = Vec::new();
        reader.read_to_end(&mut buf)?;
        buf
    };

    let body = String::from_utf8_lossy(&resp_bytes).into_owned();
    Ok((status_code, body))
}
