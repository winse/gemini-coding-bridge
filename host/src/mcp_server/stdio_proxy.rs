use super::browser_launcher::{
    ensure_daemon_online_or_launch, is_daemon_port_reachable, BrowserLaunchConfig,
};
use super::daemon_state::{read_daemon_record, read_daemon_record_at, DaemonRecord};
use super::{exposed_mcp_tools, MCP_PROTOCOL_VERSION};
use crate::rpc::HOST_VERSION;
use serde_json::{json, Value};
use std::collections::VecDeque;
use std::env;
use std::io::{self, BufRead, BufReader, Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::PathBuf;
use std::time::Duration;

pub const INTERNAL_ROOTS_REQ_ID: &str = "__gcb_internal_roots_list_1";

#[derive(Debug, Clone, Default)]
pub struct StdioProxyOptions {
    pub workspace_override: Option<String>,
    pub default_target: Option<String>,
    pub daemon_json_override: Option<PathBuf>,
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
/// automatically launching Chrome on Gemini Web / AI Studio when the browser daemon is offline.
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
            // Flush any requests deferred while waiting for roots/list response
            while let Some(deferred) = state.deferred_requests.pop_front() {
                forward_message(&deferred, &mut state, &client_cwd, &opts, &mut writer)?;
            }
            continue;
        }

        let method = msg.get("method").and_then(Value::as_str).unwrap_or("");

        // 2. Capture client capabilities (`roots`) and `clientInfo.name` during `initialize`.
        // Serve `initialize` / `ping` / `tools/list` locally when daemon is currently asleep so MCP hosts
        // (Cursor / Antigravity / Codex / Claude Code) ALWAYS register `gcb-dock` tools cleanly without
        // opening Chrome prematurely before an actual tool call is made!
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
            if let Ok(daemon) = load_daemon(&opts) {
                if is_daemon_port_reachable(&daemon) {
                    forward_message(&msg, &mut state, &client_cwd, &opts, &mut writer)?;
                    continue;
                }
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
            if let Ok(daemon) = load_daemon(&opts) {
                if is_daemon_port_reachable(&daemon) {
                    forward_message(&msg, &mut state, &client_cwd, &opts, &mut writer)?;
                    continue;
                }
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

        // 3. Probe `roots/list` right after `notifications/initialized` or `notifications/roots/list_changed`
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
            // Notifications require no JSON-RPC response on stdout; forward best-effort if daemon is up.
            let _ = try_forward_notification(&msg, &state, &client_cwd, &opts);
            continue;
        }

        // If a `tools/call` arrives right after `notifications/initialized` before the client answered our
        // `roots/list` probe on the next line, defer it until the probe response arrives (or flush at EOF).
        if state.awaiting_roots_probe && method == "tools/call" {
            state.deferred_requests.push_back(msg);
            continue;
        }

        forward_message(&msg, &mut state, &client_cwd, &opts, &mut writer)?;
    }

    // Drain any remaining deferred requests if stdin closed before roots/list reply
    state.awaiting_roots_probe = false;
    while let Some(deferred) = state.deferred_requests.pop_front() {
        forward_message(&deferred, &mut state, &client_cwd, &opts, &mut writer)?;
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

fn forward_message<W: Write>(
    msg: &Value,
    state: &mut ProxySessionState,
    client_cwd: &str,
    opts: &StdioProxyOptions,
    writer: &mut W,
) -> io::Result<()> {
    let req_id = msg.get("id").cloned();
    let mut forwarded = msg.clone();
    let mut call_target: Option<String> = None;

    // Handle global `~/.gcb/lessons` tools locally when browser daemon is asleep so external CLI agents
    // never force Chrome to launch just to search or record a troubleshooting lesson!
    if forwarded.get("method").and_then(Value::as_str) == Some("tools/call") {
        let tool_name = forwarded
            .pointer("/params/name")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        if matches!(tool_name.as_str(), "lesson_search" | "lesson_record") {
            let daemon_awake = load_daemon(opts)
                .map(|d| is_daemon_port_reachable(&d))
                .unwrap_or(false);
            if !daemon_awake {
                let args = forwarded
                    .pointer("/params/arguments")
                    .cloned()
                    .unwrap_or_else(|| json!({}));
                let res = if tool_name == "lesson_search" {
                    crate::lessons::execute_lesson_search(None, None, &args)
                } else {
                    let src = if state.client_name.is_empty() {
                        Some("mcp-stdio")
                    } else {
                        Some(state.client_name.as_str())
                    };
                    crate::lessons::execute_lesson_record(None, None, &args, src)
                };
                if let Some(id) = req_id {
                    let resp = match res {
                        Ok(data) => {
                            let text = serde_json::to_string_pretty(&data)
                                .unwrap_or_else(|_| "{}".to_string());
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
                    writer.flush()?;
                }
                return Ok(());
            }
        }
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
            if let Some(id) = req_id {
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

    Ok(())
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
