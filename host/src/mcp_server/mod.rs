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

fn parse_query_workspace(target: &str) -> (String, Option<String>) {
    let Some((path, query)) = target.split_once('?') else {
        return (target.to_string(), None);
    };
    let mut workspace = None;
    for pair in query.split('&') {
        if let Some((k, v)) = pair.split_once('=') {
            if k == "workspace" && !v.is_empty() {
                workspace = Some(percent_decode(v));
                break;
            }
        }
    }
    (path.to_string(), workspace)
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

    let (path, query_workspace) = parse_query_workspace(&target);
    if path != "/mcp" {
        return write_http_response(
            &mut stream,
            404,
            "Not Found",
            "application/json",
            br#"{"error":"Not found; use /mcp"}"#,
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
                    let text = serde_json::to_string_pretty(&data).unwrap_or_else(|_| "{}".into());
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
                Err(err) => {
                    json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "result": {
                            "content": [{ "type": "text", "text": format!("[{}] {}", err.code.as_str(), err.message) }],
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

pub fn exposed_mcp_tools() -> Value {
    json!([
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
        }
    ])
}
