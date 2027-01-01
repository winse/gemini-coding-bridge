pub mod browser_launcher;
pub mod daemon_state;
pub mod stdio_proxy;

use crate::error::{HostError, HostResult};
use crate::rpc::{HostServer, HOST_VERSION};
use crate::workspace::now_ms;
use daemon_state::{
    format_iso_utc_approx, remove_daemon_record, write_daemon_record, DaemonRecord,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{oneshot, Semaphore};
use uuid::Uuid;

pub const MCP_PROTOCOL_VERSION: &str = "2025-03-26";
pub const DEFAULT_LOOPBACK_MCP_PORT: u16 = 17890;
const MAX_HTTP_BODY_BYTES: usize = 4 * 1024 * 1024;
const MAX_HEADER_LINES: usize = 128;
const MAX_HEADER_LINE_BYTES: usize = 16 * 1024;
const MAX_TOTAL_HEADER_BYTES: usize = 64 * 1024;
const HTTP_READ_TIMEOUT: Duration = Duration::from_secs(15);
const MAX_CONCURRENT_LOOPBACK_CONNS: usize = 64;

#[derive(Debug, Clone, Default)]
pub struct LoopbackClientContext {
    pub query_workspace: Option<String>,
    pub client_cwd: Option<String>,
    pub client_roots: Vec<String>,
    pub client_name: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LoopbackMcpStatus {
    pub enabled: bool,
    pub host: String,
    pub port: u16,
    pub endpoint_url: String,
    pub token: String,
    pub protocol_version: String,
    pub claude_add_cmd: String,
    pub cursor_config: Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub daemon_json_path: Option<String>,
}

struct RunningServer {
    port: u16,
    shutdown_tx: oneshot::Sender<()>,
}

struct LoopbackMcpState {
    token: String,
    configured_port: u16,
    running: Option<RunningServer>,
}

pub struct LoopbackMcpManager {
    state: Mutex<LoopbackMcpState>,
}

impl LoopbackMcpManager {
    pub fn new() -> Self {
        Self {
            state: Mutex::new(LoopbackMcpState {
                token: generate_bearer_token(),
                configured_port: DEFAULT_LOOPBACK_MCP_PORT,
                running: None,
            }),
        }
    }

    pub fn status(&self) -> LoopbackMcpStatus {
        let guard = self.state.lock().unwrap();
        let enabled = guard.running.is_some();
        let port = guard
            .running
            .as_ref()
            .map(|r| r.port)
            .unwrap_or(guard.configured_port);
        build_status(enabled, port, &guard.token)
    }

    pub fn sync_daemon_extension_state(&self, extension_connected: bool) {
        let maybe_rec = {
            let guard = self.state.lock().unwrap();
            guard.running.as_ref().map(|r| {
                let ts = now_ms();
                DaemonRecord {
                    v: 1,
                    pid: std::process::id(),
                    host: "127.0.0.1".to_string(),
                    port: r.port,
                    token: guard.token.clone(),
                    protocol_version: MCP_PROTOCOL_VERSION.to_string(),
                    started_at: format_iso_utc_approx(ts),
                    started_at_ms: ts,
                    version: HOST_VERSION.to_string(),
                    extension_connected,
                }
            })
        };
        if let Some(rec) = maybe_rec {
            let _ = write_daemon_record(&rec);
        }
    }

    pub async fn configure(
        &self,
        host: HostServer,
        enabled: bool,
        port: Option<u16>,
        rotate_token: bool,
    ) -> HostResult<LoopbackMcpStatus> {
        let old_shutdown = {
            let mut guard = self.state.lock().unwrap();
            if rotate_token {
                guard.token = generate_bearer_token();
            }
            if let Some(p) = port {
                guard.configured_port = p;
            }
            let need_restart = !enabled
                || rotate_token
                || match (&guard.running, port) {
                    (Some(r), Some(p)) => p != 0 && r.port != p,
                    (Some(_), None) => false,
                    (None, _) => false,
                };
            if need_restart {
                guard.running.take().map(|r| r.shutdown_tx)
            } else {
                None
            }
        };

        if let Some(tx) = old_shutdown {
            let _ = tx.send(());
        }

        if !enabled {
            remove_daemon_record(Some(std::process::id()));
            return Ok(self.status());
        }

        {
            let guard = self.state.lock().unwrap();
            if let Some(ref r) = guard.running {
                return Ok(build_status(true, r.port, &guard.token));
            }
        }

        let (bind_port, token) = {
            let guard = self.state.lock().unwrap();
            (guard.configured_port, guard.token.clone())
        };

        // Hard-coded loopback 127.0.0.1 ONLY (never 0.0.0.0 or external interfaces).
        // If default port 17890 is already taken by another process, fall back to ephemeral port 0 when port was not explicitly forced.
        let bind_addr = SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), bind_port);
        let listener = match TcpListener::bind(bind_addr).await {
            Ok(l) => l,
            Err(first_err) if port.is_none() && bind_port != 0 => {
                let fallback_addr = SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 0);
                TcpListener::bind(fallback_addr).await.map_err(|_| {
                    HostError::unknown_outcome(format!(
                        "Failed to bind local loopback MCP server on 127.0.0.1:{bind_port}: {first_err}"
                    ))
                })?
            }
            Err(e) => {
                return Err(HostError::unknown_outcome(format!(
                    "Failed to bind local loopback MCP server on 127.0.0.1:{bind_port}: {e}"
                )));
            }
        };
        let actual_port = listener
            .local_addr()
            .map_err(|e| HostError::unknown_outcome(format!("Failed reading bound port: {e}")))?
            .port();

        let ext_connected = host.is_extension_connected();
        let ts = now_ms();
        let daemon_rec = DaemonRecord {
            v: 1,
            pid: std::process::id(),
            host: "127.0.0.1".to_string(),
            port: actual_port,
            token: token.clone(),
            protocol_version: MCP_PROTOCOL_VERSION.to_string(),
            started_at: format_iso_utc_approx(ts),
            started_at_ms: ts,
            version: HOST_VERSION.to_string(),
            extension_connected: ext_connected,
        };
        let _ = write_daemon_record(&daemon_rec);

        let (shutdown_tx, mut shutdown_rx) = oneshot::channel::<()>();
        let server_token = token.clone();
        let conn_sem = Arc::new(Semaphore::new(MAX_CONCURRENT_LOOPBACK_CONNS));
        tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = &mut shutdown_rx => {
                        break;
                    }
                    accepted = listener.accept() => {
                        match accepted {
                            Ok((stream, _peer)) => {
                                let Ok(permit) = Arc::clone(&conn_sem).try_acquire_owned() else {
                                    let mut rejected = stream;
                                    let _ = write_http_response(
                                        &mut rejected,
                                        503,
                                        "Service Unavailable",
                                        "application/json",
                                        br#"{"error":"Too many concurrent local MCP connections"}"#,
                                    ).await;
                                    continue;
                                };
                                let h = host.clone();
                                let tok = server_token.clone();
                                tokio::spawn(async move {
                                    let _permit = permit;
                                    let _ = handle_connection(stream, h, tok).await;
                                });
                            }
                            Err(_) => {
                                break;
                            }
                        }
                    }
                }
            }
        });

        {
            let mut guard = self.state.lock().unwrap();
            guard.running = Some(RunningServer {
                port: actual_port,
                shutdown_tx,
            });
            Ok(build_status(true, actual_port, &guard.token))
        }
    }

    pub fn shutdown(&self) {
        let tx = {
            let mut guard = self.state.lock().unwrap();
            guard.running.take().map(|r| r.shutdown_tx)
        };
        if let Some(tx) = tx {
            let _ = tx.send(());
        }
        remove_daemon_record(Some(std::process::id()));
    }
}

impl Default for LoopbackMcpManager {
    fn default() -> Self {
        Self::new()
    }
}

fn generate_bearer_token() -> String {
    let mut hasher = Sha256::new();
    hasher.update(Uuid::new_v4().as_bytes());
    hasher.update(Uuid::new_v4().as_bytes());
    let digest = hasher.finalize();
    hex::encode(digest)
}

fn build_status(enabled: bool, port: u16, token: &str) -> LoopbackMcpStatus {
    let endpoint_url = format!("http://127.0.0.1:{port}/mcp");
    let claude_add_cmd = format!(
        "claude mcp add --transport http gcb-local {endpoint_url} --header \"Authorization: Bearer {token}\""
    );
    let cursor_config = json!({
        "mcpServers": {
            "gcb-local": {
                "url": endpoint_url,
                "headers": {
                    "Authorization": format!("Bearer {token}")
                }
            }
        }
    });
    let daemon_json_path = daemon_state::daemon_json_path()
        .ok()
        .map(|p| p.to_string_lossy().into_owned());
    LoopbackMcpStatus {
        enabled,
        host: "127.0.0.1".to_string(),
        port,
        endpoint_url,
        token: token.to_string(),
        protocol_version: MCP_PROTOCOL_VERSION.to_string(),
        claude_add_cmd,
        cursor_config,
        daemon_json_path,
    }
}

/// Constant-time byte comparison to prevent timing side-channels on Bearer token verification.
pub fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff: u8 = 0;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

/// Validates HTTP `Origin` header to block DNS Rebinding & cross-site browser CSRF.
/// Absent/empty Origin (local CLI clients) or `http://127.0.0.1[:port]` / `http://localhost[:port]` are allowed.
pub fn is_allowed_loopback_origin(origin: Option<&str>) -> bool {
    let Some(raw) = origin else {
        return true;
    };
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return true;
    }
    let lower = trimmed.to_ascii_lowercase();
    let Some(rest) = lower.strip_prefix("http://") else {
        return false;
    };
    if rest.contains('/') || rest.contains('@') || rest.contains('?') || rest.contains('#') {
        return false;
    }
    if rest == "127.0.0.1" || rest == "localhost" {
        return true;
    }
    if let Some(port_str) = rest
        .strip_prefix("127.0.0.1:")
        .or_else(|| rest.strip_prefix("localhost:"))
    {
        return !port_str.is_empty() && port_str.bytes().all(|b| b.is_ascii_digit());
    }
    false
}

fn parse_target_path_and_query(target: &str) -> (String, HashMap<String, String>) {
    let Some((path, query)) = target.split_once('?') else {
        return (target.to_string(), HashMap::new());
    };
    let mut params = HashMap::new();
    for pair in query.split('&') {
        if let Some((k, v)) = pair.split_once('=') {
            if !k.is_empty() {
                params.insert(percent_decode(k), percent_decode(v));
            }
        }
    }
    (path.to_string(), params)
}

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Ok(hex_str) = std::str::from_utf8(&bytes[i + 1..i + 3]) {
                if let Ok(val) = u8::from_str_radix(hex_str, 16) {
                    out.push(val);
                    i += 3;
                    continue;
                }
            }
        } else if bytes[i] == b'+' {
            out.push(b' ');
            i += 1;
            continue;
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).to_string()
}

async fn write_http_response(
    stream: &mut TcpStream,
    status_code: u16,
    status_text: &str,
    content_type: &str,
    body: &[u8],
) -> std::io::Result<()> {
    let header = format!(
        "HTTP/1.1 {status_code} {status_text}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n",
        body.len()
    );
    stream.write_all(header.as_bytes()).await?;
    if !body.is_empty() {
        stream.write_all(body).await?;
    }
    stream.flush().await
}

enum ParsedHttpOutcome {
    Eof,
    BadRequest(&'static [u8]),
    HeaderTooLarge,
    PayloadTooLarge,
    Request {
        method: String,
        target: String,
        headers: HashMap<String, String>,
        body_buf: Vec<u8>,
    },
}

async fn read_bounded_line(
    reader: &mut BufReader<&mut TcpStream>,
    max_bytes: usize,
) -> std::io::Result<Option<String>> {
    let mut buf = Vec::new();
    let read = reader
        .take((max_bytes + 1) as u64)
        .read_until(b'\n', &mut buf)
        .await?;
    if read == 0 {
        return Ok(Some(String::new()));
    }
    if buf.len() > max_bytes && !buf.ends_with(b"\n") {
        return Ok(None);
    }
    Ok(Some(String::from_utf8_lossy(&buf).into_owned()))
}

async fn read_incoming_http_request(stream: &mut TcpStream) -> std::io::Result<ParsedHttpOutcome> {
    let mut reader = BufReader::new(stream);
    let Some(request_line) = read_bounded_line(&mut reader, MAX_HEADER_LINE_BYTES).await? else {
        return Ok(ParsedHttpOutcome::HeaderTooLarge);
    };
    if request_line.is_empty() {
        return Ok(ParsedHttpOutcome::Eof);
    }
    let parts: Vec<&str> = request_line.trim_end().split_whitespace().collect();
    if parts.len() < 2 {
        return Ok(ParsedHttpOutcome::BadRequest(
            br#"{"error":"Malformed HTTP request line"}"#,
        ));
    }
    let method = parts[0].to_string();
    let target = parts[1].to_string();

    let mut headers: HashMap<String, String> = HashMap::new();
    let mut total_header_bytes = request_line.len();
    for _ in 0..MAX_HEADER_LINES {
        let Some(line) = read_bounded_line(&mut reader, MAX_HEADER_LINE_BYTES).await? else {
            return Ok(ParsedHttpOutcome::HeaderTooLarge);
        };
        if line.is_empty() {
            break;
        }
        total_header_bytes += line.len();
        if total_header_bytes > MAX_TOTAL_HEADER_BYTES {
            return Ok(ParsedHttpOutcome::HeaderTooLarge);
        }
        let trimmed = line.trim_end_matches(&['\r', '\n'][..]);
        if trimmed.is_empty() {
            break;
        }
        if let Some((k, v)) = trimmed.split_once(':') {
            headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_string());
        }
    }

    let content_length: usize = headers
        .get("content-length")
        .and_then(|v| v.parse::<usize>().ok())
        .unwrap_or(0);
    if content_length > MAX_HTTP_BODY_BYTES {
        return Ok(ParsedHttpOutcome::PayloadTooLarge);
    }

    let mut body_buf = vec![0u8; content_length];
    if content_length > 0 {
        reader.read_exact(&mut body_buf).await?;
    }
    Ok(ParsedHttpOutcome::Request {
        method,
        target,
        headers,
        body_buf,
    })
}

async fn handle_connection(
    mut stream: TcpStream,
    host: HostServer,
    expected_token: String,
) -> std::io::Result<()> {
    let parsed = match tokio::time::timeout(HTTP_READ_TIMEOUT, read_incoming_http_request(&mut stream)).await {
        Ok(Ok(outcome)) => outcome,
        Ok(Err(io_err)) => return Err(io_err),
        Err(_) => {
            return write_http_response(
                &mut stream,
                408,
                "Request Timeout",
                "application/json",
                br#"{"error":"HTTP request read timed out"}"#,
            )
            .await;
        }
    };

    let (method, target, headers, body_buf) = match parsed {
        ParsedHttpOutcome::Eof => return Ok(()),
        ParsedHttpOutcome::BadRequest(msg) => {
            return write_http_response(&mut stream, 400, "Bad Request", "application/json", msg).await;
        }
        ParsedHttpOutcome::HeaderTooLarge => {
            return write_http_response(
                &mut stream,
                431,
                "Request Header Fields Too Large",
                "application/json",
                br#"{"error":"HTTP request headers exceed limit"}"#,
            )
            .await;
        }
        ParsedHttpOutcome::PayloadTooLarge => {
            return write_http_response(
                &mut stream,
                413,
                "Payload Too Large",
                "application/json",
                br#"{"error":"Request body exceeds 4 MiB limit"}"#,
            )
            .await;
        }
        ParsedHttpOutcome::Request {
            method,
            target,
            headers,
            body_buf,
        } => (method, target, headers, body_buf),
    };

    // 1. Strict Origin check (blocks DNS rebinding / cross-site browser requests)
    let origin = headers.get("origin").map(String::as_str);
    if !is_allowed_loopback_origin(origin) {
        return write_http_response(
            &mut stream,
            403,
            "Forbidden",
            "application/json",
            br#"{"error":"Forbidden Origin: only local loopback origins are permitted"}"#,
        )
        .await;
    }

    // 2. Constant-time Bearer token authentication
    let auth_header = headers.get("authorization").map(String::as_str).unwrap_or("");
    let provided_token = auth_header
        .strip_prefix("Bearer ")
        .or_else(|| auth_header.strip_prefix("bearer "))
        .unwrap_or("");
    if provided_token.is_empty()
        || !constant_time_eq(provided_token.as_bytes(), expected_token.as_bytes())
    {
        return write_http_response(
            &mut stream,
            401,
            "Unauthorized",
            "application/json",
            br#"{"error":"Missing or invalid Bearer token"}"#,
        )
        .await;
    }

    let (path, query_params) = parse_target_path_and_query(&target);
    let query_workspace = query_params
        .get("workspace")
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    let client_cwd = headers
        .get("x-gcb-client-cwd")
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let client_roots: Vec<String> = headers
        .get("x-gcb-client-roots")
        .and_then(|raw| serde_json::from_str::<Vec<String>>(raw).ok())
        .unwrap_or_default();
    let client_name = headers
        .get("x-gcb-client-name")
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    let client_ctx = LoopbackClientContext {
        query_workspace,
        client_cwd,
        client_roots,
        client_name,
    };

    if path.starts_with("/dock/") {
        return handle_dock_http_route(
            &mut stream,
            &host,
            &method,
            &path,
            &query_params,
            &client_ctx,
            &body_buf,
        )
        .await;
    }

    if path != "/mcp" {
        return write_http_response(
            &mut stream,
            404,
            "Not Found",
            "application/json",
            br#"{"error":"Not found; use /mcp or /dock/*"}"#,
        )
        .await;
    }

    if method != "POST" {
        return write_http_response(
            &mut stream,
            405,
            "Method Not Allowed",
            "application/json",
            br#"{"error":"Use POST /mcp for JSON-RPC requests"}"#,
        )
        .await;
    }

    let payload: Value = match serde_json::from_slice(&body_buf) {
        Ok(v) => v,
        Err(e) => {
            let err_body = serde_json::to_vec(&json!({
                "jsonrpc": "2.0",
                "id": null,
                "error": { "code": -32700, "message": format!("Parse error: {e}") }
            }))
            .unwrap_or_default();
            return write_http_response(
                &mut stream,
                400,
                "Bad Request",
                "application/json",
                &err_body,
            )
            .await;
        }
    };

    let rpc_id = payload.get("id").cloned();
    let rpc_method = payload
        .get("method")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let rpc_params = payload.get("params").cloned().unwrap_or_else(|| json!({}));

    if rpc_method == "notifications/initialized" || rpc_id.is_none() {
        return write_http_response(&mut stream, 202, "Accepted", "application/json", b"").await;
    }

    let id = rpc_id.unwrap_or(Value::Null);
    let response_json = match rpc_method {
        "initialize" => json!({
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
        }),
        "ping" => json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": {}
        }),
        "tools/list" => json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": {
                "tools": exposed_mcp_tools()
            }
        }),
        "tools/call" => {
            let tool_name = rpc_params
                .get("name")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let args = rpc_params
                .get("arguments")
                .cloned()
                .unwrap_or_else(|| json!({}));
            match host
                .execute_loopback_mcp_tool_with_context(&client_ctx, tool_name, &args)
                .await
            {
                Ok(data) => {
                    let is_err = data.get("ok") == Some(&Value::Bool(false))
                        || data.get("pausedNeedsHuman") == Some(&Value::Bool(true));
                    let maybe_image = data
                        .get("imageBase64")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())
                        .map(|b64| {
                            let mime = data
                                .get("mimeType")
                                .and_then(Value::as_str)
                                .unwrap_or("image/jpeg");
                            (b64.to_string(), mime.to_string())
                        });
                    let mut clean_data = data;
                    if maybe_image.is_some() {
                        if let Some(obj) = clean_data.as_object_mut() {
                            obj.remove("imageBase64");
                            obj.insert("imageAttached".to_string(), Value::Bool(true));
                        }
                    }
                    let text = serde_json::to_string_pretty(&clean_data)
                        .unwrap_or_else(|_| "{}".into());
                    let mut content = vec![json!({ "type": "text", "text": text })];
                    if let Some((b64, mime)) = maybe_image {
                        content.push(json!({
                            "type": "image",
                            "data": b64,
                            "mimeType": mime
                        }));
                    }
                    json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "result": {
                            "content": content,
                            "structuredContent": clean_data,
                            "isError": is_err
                        }
                    })
                }
                Err(err) => {
                    json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "result": {
                            "content": [{ "type": "text", "text": format!("[{}] {}", err.code.as_str(), err.message) }],
                            "structuredContent": { "error": err },
                            "isError": true
                        }
                    })
                }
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
    };

    let bytes = serde_json::to_vec(&response_json).unwrap_or_default();
    write_http_response(&mut stream, 200, "OK", "application/json", &bytes).await
}

async fn write_host_json_result(
    stream: &mut TcpStream,
    res: HostResult<Value>,
) -> std::io::Result<()> {
    match res {
        Ok(val) => {
            let bytes = serde_json::to_vec(&val).unwrap_or_default();
            write_http_response(stream, 200, "OK", "application/json", &bytes).await
        }
        Err(err) => {
            let status = match err.code {
                crate::error::ErrorCode::InvalidArgs | crate::error::ErrorCode::InvalidPath => (400, "Bad Request"),
                crate::error::ErrorCode::PermissionDenied => (403, "Forbidden"),
                crate::error::ErrorCode::HostUnavailable => (503, "Service Unavailable"),
                crate::error::ErrorCode::Timeout => (504, "Gateway Timeout"),
                _ => (500, "Internal Server Error"),
            };
            let body = serde_json::to_vec(&json!({
                "ok": false,
                "error": err
            }))
            .unwrap_or_default();
            write_http_response(stream, status.0, status.1, "application/json", &body).await
        }
    }
}

async fn handle_dock_http_route(
    stream: &mut TcpStream,
    host: &HostServer,
    method: &str,
    path: &str,
    query: &HashMap<String, String>,
    client_ctx: &LoopbackClientContext,
    body_buf: &[u8],
) -> std::io::Result<()> {
    match (method, path) {
        ("GET", "/dock/models") => {
            let result = host.handle_http_dock_models(query.contains_key("probe")).await;
            write_host_json_result(stream, result).await
        }
        ("GET", "/dock/sessions") => {
            let cwd = query
                .get("cwd")
                .or_else(|| query.get("workspace"))
                .map(String::as_str);
            let val = host.handle_http_dock_sessions(cwd);
            let bytes = serde_json::to_vec(&val).unwrap_or_default();
            write_http_response(stream, 200, "OK", "application/json", &bytes).await
        }
        ("GET", "/dock/events") => {
            let task_key = query
                .get("task_id")
                .or_else(|| query.get("conv_id"))
                .map(|s| s.trim())
                .filter(|s| !s.is_empty());
            let Some(task_key) = task_key else {
                return write_http_response(
                    stream,
                    400,
                    "Bad Request",
                    "application/json",
                    br#"{"error":"Missing required query parameter 'task_id' or 'conv_id'"}"#,
                )
                .await;
            };
            let after_seq = query
                .get("after_seq")
                .and_then(|s| s.parse::<u64>().ok())
                .unwrap_or(0);
            let (_resolved_task_id, backlog, mut rx) = match host.subscribe_dock_events(task_key, after_seq) {
                Ok(sub) => sub,
                Err(err) => return write_host_json_result(stream, Err(err)).await,
            };

            let header = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream; charset=utf-8\r\nCache-Control: no-cache, no-store\r\nConnection: close\r\nX-Accel-Buffering: no\r\n\r\n";
            stream.write_all(header.as_bytes()).await?;
            stream.flush().await?;

            for ev in backlog {
                if write_sse_event(stream, &ev).await.is_err() {
                    return Ok(());
                }
                if ev.event.is_terminal() {
                    return Ok(());
                }
            }

            loop {
                match tokio::time::timeout(Duration::from_secs(15), rx.recv()).await {
                    Ok(Ok(ev)) => {
                        if write_sse_event(stream, &ev).await.is_err() {
                            return Ok(());
                        }
                        if ev.event.is_terminal() {
                            return Ok(());
                        }
                    }
                    Ok(Err(tokio::sync::broadcast::error::RecvError::Lagged(_))) => {
                        continue;
                    }
                    Ok(Err(tokio::sync::broadcast::error::RecvError::Closed)) => {
                        return Ok(());
                    }
                    Err(_) => {
                        if stream.write_all(b": keepalive\n\n").await.is_err() {
                            return Ok(());
                        }
                        let _ = stream.flush().await;
                    }
                }
            }
        }
        ("POST", "/dock/dispatch")
        | ("POST", "/dock/followup")
        | ("POST", "/dock/cancel")
        | ("POST", "/dock/approve") => {
            let payload: Value = if body_buf.is_empty() {
                json!({})
            } else {
                match serde_json::from_slice(body_buf) {
                    Ok(v) => v,
                    Err(e) => {
                        let err_body = serde_json::to_vec(&json!({
                            "ok": false,
                            "error": format!("Invalid JSON body: {e}")
                        }))
                        .unwrap_or_default();
                        return write_http_response(
                            stream,
                            400,
                            "Bad Request",
                            "application/json",
                            &err_body,
                        )
                        .await;
                    }
                }
            };
            let res = match path {
                "/dock/dispatch" => host.handle_http_dock_dispatch(client_ctx, &payload).await,
                "/dock/followup" => host.handle_http_dock_followup(client_ctx, &payload).await,
                "/dock/cancel" => host.handle_http_dock_cancel(&payload).await,
                "/dock/approve" => host.handle_http_dock_approve(&payload),
                _ => unreachable!(),
            };
            write_host_json_result(stream, res).await
        }
        _ => {
            write_http_response(
                stream,
                404,
                "Not Found",
                "application/json",
                br#"{"error":"Unknown /dock route"}"#,
            )
            .await
        }
    }
}

async fn write_sse_event(
    stream: &mut TcpStream,
    ev: &crate::dock::events::SequencedDockEvent,
) -> std::io::Result<()> {
    let data = serde_json::to_string(ev).unwrap_or_else(|_| "{}".to_string());
    let frame = format!("id: {}\nevent: {}\ndata: {}\n\n", ev.seq, ev.event.event_name(), data);
    stream.write_all(frame.as_bytes()).await?;
    stream.flush().await
}

pub fn exposed_mcp_tools() -> Value {
    let mut tools = match json!([
        {
            "name": "project_info",
            "description": "Inspect authorized workspace metadata, top-level structure, and git status.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "folder": { "type": "string", "description": "Optional authorized workspace ID, folder name, or path." },
                    "workspace_dir": { "type": "string", "description": "Optional explicit project root path." }
                }
            }
        },
        {
            "name": "list_files",
            "description": "List files in an authorized workspace using gcb-host's resident FFF-class in-memory index.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "folder": { "type": "string" },
                    "workspace_dir": { "type": "string" },
                    "path": { "type": "string" },
                    "depth": { "type": "integer" },
                    "limit": { "type": "integer" },
                    "maxEntries": { "type": "integer" },
                    "cursor": { "type": "string" }
                }
            }
        },
        {
            "name": "search",
            "description": "Fast regex/literal code search powered by gcb-host's resident in-memory search index.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "folder": { "type": "string" },
                    "workspace_dir": { "type": "string" },
                    "query": { "type": "string" },
                    "queries": { "type": "array", "items": { "type": "string" } },
                    "mode": { "type": "string", "enum": ["literal", "regex", "name"] },
                    "isRegex": { "type": "boolean" },
                    "caseSensitive": { "type": "boolean" },
                    "path": { "type": "string" },
                    "glob": { "type": "string" },
                    "contextLines": { "type": "integer" },
                    "limit": { "type": "integer" },
                    "maxMatches": { "type": "integer" },
                    "cursor": { "type": "string" }
                },
                "required": ["query"]
            }
        },
        {
            "name": "read_files",
            "description": "Read files with line numbers, hashes, or structural outlineOnly mode. Accepts either `files` (per-file ranges) or `paths` (string array).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "folder": { "type": "string" },
                    "workspace_dir": { "type": "string" },
                    "files": {
                        "type": "array",
                        "items": {
                            "type": "object",
                            "properties": {
                                "path": { "type": "string" },
                                "startLine": { "type": "integer" },
                                "endLine": { "type": "integer" },
                                "outlineOnly": { "type": "boolean" }
                            },
                            "required": ["path"]
                        }
                    },
                    "paths": { "type": "array", "items": { "type": "string" } },
                    "outlineOnly": { "type": "boolean" },
                    "startLine": { "type": "integer" },
                    "endLine": { "type": "integer" }
                }
            }
        },
        {
            "name": "edit_files",
            "description": "Atomic multi-file patch with indentation-adaptive matching, snapshot backup, and PathLeaseRegistry conflict guard.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "folder": { "type": "string" },
                    "workspace_dir": { "type": "string" },
                    "edits": {
                        "type": "array",
                        "minItems": 1,
                        "maxItems": 16,
                        "items": {
                            "type": "object",
                            "properties": {
                                "path": { "type": "string", "description": "Workspace-relative target file path." },
                                "oldText": { "type": "string", "description": "Exact or indentation-equivalent snippet to replace." },
                                "newText": { "type": "string", "description": "Replacement snippet." },
                                "expectedHash": { "type": "string", "description": "Optional sha256:<hex> from read_files to detect concurrent edits (required for pure line-range mode)." },
                                "replaceAll": { "type": "boolean", "description": "Replace all matching occurrences in the file (default false)." },
                                "occurrence": { "type": "integer", "description": "1-based occurrence index when oldText appears multiple times." },
                                "startLine": { "type": "integer", "description": "Optional 1-based start line for line-range replacement (requires expectedHash)." },
                                "endLine": { "type": "integer", "description": "Optional 1-based inclusive end line for line-range replacement." },
                                "renameTo": { "type": "string", "description": "Optional workspace-relative destination path to rename/move the file." }
                            },
                            "required": ["path"]
                        }
                    }
                },
                "required": ["edits"]
            }
        },
        {
            "name": "write_file",
            "description": "Atomic file write protected by PathLeaseRegistry write leases and snapshot backup.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "folder": { "type": "string" },
                    "workspace_dir": { "type": "string" },
                    "path": { "type": "string" },
                    "content": { "type": "string" },
                    "expectedHash": { "type": "string", "description": "Optional sha256:<hex> of existing file for CAS overwrite." },
                    "overwrite": { "type": "boolean", "description": "Allow overwriting an existing file when expectedHash is omitted." }
                },
                "required": ["path", "content"]
            }
        },
        {
            "name": "gcb_dispatch",
            "description": "Dispatch a coding, testing, research, or architecture review subagent task to a background Gemini Web or Google AI Studio tab via the .gcb-task file mailbox protocol with strict workspace isolation.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "brief_text": {
                        "type": "string",
                        "description": "Full Markdown task brief (goal, constraints, target files, and verification criteria)."
                    },
                    "workspace_dir": {
                        "type": "string",
                        "description": "Absolute path to the target project workspace directory (strongly recommended to prevent cross-project misrouting)."
                    },
                    "target": {
                        "type": "string",
                        "enum": browser_launcher::mcp_dispatch_target_enum_values(),
                        "description": browser_launcher::mcp_dispatch_target_description()
                    },
                    "model": {
                        "type": "string",
                        "description": "Optional desired model label on the target platform."
                    },
                    "mode": {
                        "type": "string",
                        "enum": ["read_only", "edit"],
                        "description": "Execution permission mode ('read_only' or 'edit', default 'edit')."
                    },
                    "use_worktree": {
                        "type": "boolean",
                        "description": "When true, creates an isolated Git worktree so the subagent can edit and run tests concurrently without touching the main working tree."
                    },
                    "timeout_sec": {
                        "type": "integer",
                        "description": "Task timeout in seconds (default 900, minimum 180, maximum 3600). Browser worker tabs need several minutes; do not pass short values like 60."
                    },
                    "auto_approve_safe_edits": {
                        "type": "boolean",
                        "description": "When true, routine file edits and safe verification commands auto-approve within the isolated workspace boundary."
                    }
                },
                "required": ["brief_text"]
            }
        },
        {
            "name": "gcb_followup",
            "description": "Send a follow-up instruction to an existing Dock conversation (conv_id), reusing the exact browser worker tab context and enforcing workspace_dir consistency.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "conv_id": {
                        "type": "string",
                        "description": "Existing Dock conversation ID returned by gcb_dispatch."
                    },
                    "text": {
                        "type": "string",
                        "description": "Follow-up prompt or refinement instructions."
                    },
                    "workspace_dir": {
                        "type": "string",
                        "description": "Project workspace directory (verified against the conversation's original bound workspace)."
                    },
                    "timeout_sec": {
                        "type": "integer",
                        "description": "Follow-up timeout in seconds (default 900, minimum 180, maximum 3600)."
                    }
                },
                "required": ["conv_id", "text"]
            }
        },
        {
            "name": "gcb_status",
            "description": "Inspect GCB daemon health, Chrome extension connectivity, background worker tab pool slots, and active/recent Dock tasks.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "task_id": {
                        "type": "string",
                        "description": "Optional specific task_id or conv_id to inspect."
                    },
                    "all": {
                        "type": "boolean",
                        "description": "Include full recent task history and worker tab pool state."
                    }
                }
            }
        },
        {
            "name": "gcb_cancel",
            "description": "Cancel a running or queued Dock task by task_id or conv_id, stopping model generation, terminating active shell jobs, and releasing file leases.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "task_id": {
                        "type": "string",
                        "description": "Target Dock task_id to cancel."
                    },
                    "conv_id": {
                        "type": "string",
                        "description": "Alternative target Dock conv_id to cancel."
                    }
                }
            }
        },
        {
            "name": "lesson_search",
            "description": "Search the global cross-project Agent Lessons store (~/.gcb/lessons) by symptom fingerprint, error message, command, lesson ID (e.g. L001), or tags.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "query": { "type": "string", "description": "Error substring, symptom keyword, or command keyword." },
                    "id": { "type": "string", "description": "Exact lesson ID (e.g. 'L001')." },
                    "command": { "type": "string", "description": "Optional command prefix filter (e.g. 'git push')." },
                    "tags": { "type": "array", "items": { "type": "string" } },
                    "limit": { "type": "integer", "description": "Max lessons to return (1..20, default 5)." }
                }
            }
        },
        {
            "name": "lesson_record",
            "description": "Record or update (deduplicate & increment occurrences) a verified troubleshooting lesson in ~/.gcb/lessons, atomically refreshing AGENTS.md (<= 4 KiB) and optionally committing to local Git when available.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "id": { "type": "string", "description": "Optional existing lesson ID (e.g. 'L001') to update and increment." },
                    "title": { "type": "string", "description": "Concise title of the problem." },
                    "slug": { "type": "string", "description": "Optional short ASCII hyphenated slug for the filename." },
                    "commands": { "type": "array", "items": { "type": "string" }, "description": "Related command prefixes (e.g. ['git push', 'ssh'])." },
                    "fingerprints": { "type": "array", "items": { "type": "string" }, "description": "Exact stderr/output substrings or 're:<regex>' patterns for auto-matching." },
                    "rootCause": { "type": "string", "description": "Technical root cause." },
                    "rootCauseConfirmed": { "type": "boolean", "description": "True if verified, false if hypothesis." },
                    "solution": { "type": "string", "description": "Copy-pasteable fix command or script path." },
                    "forbiddenAttempts": { "type": "string", "description": "Ineffective retries that must NOT be repeated." },
                    "verification": { "type": "string", "description": "How to verify the fix succeeded." },
                    "tags": { "type": "array", "items": { "type": "string" } }
                }
            }
        },
        {
            "name": "flow_inspect",
            "description": "Zero-credit read-only health probe of Google Flow in the managed browser tab: checks Google authentication, auto-disables Flow Agent conversational mode, reads remaining AI credits & available models, and runs 3-tier DOM selector health inspection.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "ensure_tab_open": { "type": "boolean", "description": "Open a managed compact Flow window if none is open (default true)." },
                    "auto_disable_agent_mode": { "type": "boolean", "description": "Automatically switch off Flow Agent conversational mode if active (default true)." }
                }
            }
        },
        {
            "name": "flow_init_project",
            "description": "Initialize a 5-layer Google Flow media project directory (01_candidates..05_final) inside FlowStudio/, validate manifest.json (including pre-verified polyphonic pinyin_tokens), and atomically write manifest.json and initial jobs.json offline.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "folder": { "type": "string", "description": "Optional authorized workspace ID or folder name." },
                    "workspace_dir": { "type": "string", "description": "Optional authorized FlowStudio or parent workspace root path." },
                    "project_dir_name": { "type": "string", "description": "Optional directory name under FlowStudio/ (defaults to manifest.project_id)." },
                    "manifest": { "type": "object", "description": "Flow manifest.json v1.0 object (style_lock, negative_constraints, characters, shots with pinyin_tokens)." },
                    "overwrite_manifest": { "type": "boolean", "description": "Allow replacing an existing manifest.json (default false)." },
                    "auto_advance_videos": { "type": "boolean", "description": "Automatically trigger Stage 2 video batch once 02_approved/ has all start frames (default false)." }
                },
                "required": ["manifest"]
            }
        },
        {
            "name": "flow_batch_run",
            "description": "Submit a batch of shots to Google Flow for Stage 1 ('images' -> 01_candidates/) or Stage 2 ('videos' from 02_approved/ -> 03_clips/) with automatic >4 shot batch splitting, 6-14s random jitter, dry_run support, and paused_needs_human circuit breaker.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "folder": { "type": "string" },
                    "workspace_dir": { "type": "string" },
                    "project_id": { "type": "string", "description": "Target Flow project_id or directory name." },
                    "project_dir": { "type": "string", "description": "Optional relative or authorized path to the Flow project folder." },
                    "stage": { "type": "string", "enum": ["images", "videos"], "description": "Pipeline generation stage ('images' or 'videos')." },
                    "shot_ids": { "type": "array", "minItems": 1, "uniqueItems": true, "items": { "type": "string" }, "description": "Optional subset of shot_ids to run." },
                    "budget": {
                        "type": "object", "additionalProperties": false,
                        "description":"User-approved cumulative project request caps. Required before first real dispatch. Do not raise without approval.",
                        "required":["imageRequests","videoRequests","candidatesPerShot"],
                        "properties":{
                            "imageRequests":{"type":"integer","minimum":0},
                            "videoRequests":{"type":"integer","minimum":0},
                            "candidatesPerShot":{"type":"integer","minimum":1,"maximum":2}
                        }
                    },
                    "dry_run": { "type": "boolean", "description": "Verify mode switching, asset attachment, and prompt entry without spending Flow credits." },
                    "force": { "type": "boolean", "description": "Re-run shots even if outputs already exist on disk (default false)." },
                    "auto_advance_videos": { "type": "boolean", "description": "Arm directory watcher to auto-trigger Stage 2 once 02_approved/ is complete." }
                },
                "required": ["stage"]
            }
        },
        {
            "name": "flow_get_status",
            "description": "Read and reconcile jobs.json against actual disk files in 01_candidates/, 02_approved/, 03_clips/, and 05_final/ offline (zero credits, no browser popup), returning per-shot progress and any paused_needs_human diagnostics.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "folder": { "type": "string" },
                    "workspace_dir": { "type": "string" },
                    "project_id": { "type": "string" },
                    "project_dir": { "type": "string" }
                }
            }
        },
        {
            "name": "flow_assemble_video",
            "description": "Assemble rendered Veo 3.1 clips in 03_clips/ into the final 1080p MP4 in 05_final/ using assemble_poem.py + FFmpeg (parent/child custom audio priority + Mandarin child-voice TTS fallback, -16dB ambient ducking, smooth duration alignment, and dual-layer tone-marked Pinyin .ass subtitles).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "folder": { "type": "string" },
                    "workspace_dir": { "type": "string" },
                    "project_id": { "type": "string" },
                    "project_dir": { "type": "string" },
                    "output_filename": { "type": "string", "description": "Optional custom MP4 filename inside 05_final/." },
                    "tts_voice": { "type": "string", "description": "Mandarin TTS voice name when custom audio is absent (default zh-CN-XiaoshuangNeural)." },
                    "bgm_duck_db": { "type": "number", "description": "Ambient audio baseline attenuation in dB (default -16)." },
                    "crossfade_sec": { "type": "number", "description": "Crossfade duration between shots in seconds (default 0.35)." },
                    "dry_run": { "type": "boolean", "description": "Generate dual-layer Pinyin .ass subtitles and alignment plan without invoking FFmpeg encode." },
                    "allow_silent_tts_fallback": { "type": "boolean", "description": "Allow silent placeholder narration audio when neither custom recordings nor TTS engines are available (default false)." }
                }
            }
        }
    ]) {
        Value::Array(arr) => arr,
        _ => Vec::new(),
    };
    if let Value::Array(mut browser_tools) = exposed_browser_mcp_tools() {
        tools.append(&mut browser_tools);
    }
    Value::Array(tools)
}

fn exposed_browser_mcp_tools() -> Value {
    json!([
        {
            "name": "browser_list_tabs",
            "description": "List open Chrome browser tabs (tabId, title, url, active, windowId) so you can locate Google Flow, localhost web apps, or any target webpage.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "urlContains": { "type": "string", "description": "Optional case-insensitive substring filter for tab URL or title." },
                    "includeInternal": { "type": "boolean", "description": "Include chrome:// or extension pages (default false)." }
                }
            }
        },
        {
            "name": "browser_screenshot",
            "description": "Capture a screenshot of any browser tab via CDP (without stealing focus), returning an inline MCP image block (and attaching directly to Gemini Web vision) plus optional Set-of-Mark numbered interactive element overlays and optional workspace savePath.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "tabId": { "type": "integer", "description": "Target Chrome tab ID from browser_list_tabs." },
                    "urlMatch": { "type": "string", "description": "Case-insensitive URL/title substring to pick a tab when tabId is omitted (e.g. 'flow.google.com' or 'localhost:3000')." },
                    "selector": { "type": "string", "description": "Optional CSS selector to crop the screenshot to a specific element (supports Shadow DOM)." },
                    "fullPage": { "type": "boolean", "description": "Capture full scrollable page beyond the viewport (default false)." },
                    "annotate": { "type": "boolean", "description": "Temporarily overlay numbered [1][2]... Set-of-Mark badges on interactive elements during capture and return their element catalog (default false)." },
                    "format": { "type": "string", "enum": ["jpeg", "png"], "description": "Image format (default 'jpeg' for compact transfer)." },
                    "quality": { "type": "integer", "minimum": 20, "maximum": 100, "description": "JPEG quality 20..100 (default 72)." },
                    "maxWidth": { "type": "integer", "minimum": 320, "maximum": 1920, "description": "Maximum output pixel width (default 1280)." },
                    "savePath": { "type": "string", "description": "Optional relative path inside the authorized workspace to persist the screenshot file." },
                    "folder": { "type": "string", "description": "Optional workspace selector when using savePath." }
                }
            }
        },
        {
            "name": "browser_read_page",
            "description": "Inspect a browser tab's structured DOM content: URL, title, viewport, numbered interactive elements (tag, role, text, aria-label, selector, viewport x/y/rect, disabled/visible, Shadow DOM), visible text, optional selector outerHTML/styles, and recent console/page errors.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "tabId": { "type": "integer" },
                    "urlMatch": { "type": "string" },
                    "selector": { "type": "string", "description": "Optional CSS selector to scope DOM/HTML/style extraction." },
                    "includeText": { "type": "boolean", "description": "Include visible page text (default true)." },
                    "includeInteractive": { "type": "boolean", "description": "Include numbered interactive element catalog with coordinates & selectors (default true)." },
                    "includeHtml": { "type": "boolean", "description": "Include sanitized outerHTML snippet of selector/body (default false)." },
                    "includeConsole": { "type": "boolean", "description": "Include captured recent console/runtime errors (default true)." },
                    "maxElements": { "type": "integer", "minimum": 1, "maximum": 200, "description": "Maximum interactive elements returned (default 80)." },
                    "maxTextChars": { "type": "integer", "minimum": 200, "maximum": 24000, "description": "Maximum visible text characters returned (default 8000)." }
                }
            }
        },
        {
            "name": "browser_act",
            "description": "Perform genuine browser-level (isTrusted: true via CDP) interactions on a target tab: click, double_click, hover, type, press_key, scroll, navigate, reload, focus_tab, or wait_for.",
            "inputSchema": {
                "type": "object",
                "required": ["action"],
                "properties": {
                    "action": { "type": "string", "enum": ["click", "double_click", "hover", "type", "press_key", "scroll", "navigate", "reload", "focus_tab", "wait_for"] },
                    "tabId": { "type": "integer" },
                    "urlMatch": { "type": "string" },
                    "ref": { "type": "integer", "minimum": 1, "description": "Element number from browser_read_page / browser_screenshot(annotate:true)." },
                    "selector": { "type": "string", "description": "CSS selector (penetrates open Shadow DOM)." },
                    "x": { "type": "number", "description": "Viewport X coordinate in CSS pixels." },
                    "y": { "type": "number", "description": "Viewport Y coordinate in CSS pixels." },
                    "text": { "type": "string", "description": "Text to type (for action='type')." },
                    "clearFirst": { "type": "boolean", "description": "Select-all & delete before typing (default false)." },
                    "key": { "type": "string", "description": "Key name for action='press_key' (e.g. 'Enter', 'Escape', 'Tab', 'Backspace', 'ArrowDown', 'a')." },
                    "modifiers": { "type": "array", "items": { "type": "string", "enum": ["ctrl", "alt", "shift", "meta"] } },
                    "deltaX": { "type": "number", "description": "Horizontal scroll delta (for action='scroll')." },
                    "deltaY": { "type": "number", "description": "Vertical scroll delta (for action='scroll', default 480)." },
                    "url": { "type": "string", "description": "Destination http(s) URL (for action='navigate')." },
                    "openNewTab": { "type": "boolean", "description": "Open a new tab instead of navigating an existing tab (for action='navigate')." },
                    "waitMs": { "type": "integer", "minimum": 0, "maximum": 10000, "description": "Optional settle wait after action in ms (default 250)." },
                    "timeoutMs": { "type": "integer", "minimum": 500, "maximum": 30000, "description": "Timeout for action='wait_for' (default 8000)." }
                }
            }
        },
        {
            "name": "browser_eval",
            "description": "Evaluate a controlled JavaScript debugging expression in the target browser tab via CDP Runtime.evaluate and return its JSON-serialized result (requires explicit approval).",
            "inputSchema": {
                "type": "object",
                "required": ["expression"],
                "properties": {
                    "expression": { "type": "string", "description": "JavaScript expression or IIFE to evaluate in the page context." },
                    "tabId": { "type": "integer" },
                    "urlMatch": { "type": "string" },
                    "awaitPromise": { "type": "boolean", "description": "Await if expression returns a Promise (default true)." }
                }
            }
        }
    ])
}
