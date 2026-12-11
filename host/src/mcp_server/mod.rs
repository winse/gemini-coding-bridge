use crate::error::{HostError, HostResult};
use crate::rpc::{HostServer, HOST_VERSION};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::sync::Mutex;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::oneshot;
use uuid::Uuid;

pub const MCP_PROTOCOL_VERSION: &str = "2025-03-26";
pub const DEFAULT_LOOPBACK_MCP_PORT: u16 = 17890;
const MAX_HTTP_BODY_BYTES: usize = 4 * 1024 * 1024;
const MAX_HEADER_LINES: usize = 128;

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

    pub async fn configure(
        &self,
        host: HostServer,
        enabled: bool,
        port: Option<u16>,
        rotate_token: bool,
    ) -> HostResult<LoopbackMcpStatus> {
        // Stop any existing listener first if disabling, changing port, or rotating token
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
            return Ok(self.status());
        }

        // Check if already running with desired config
        {
            let guard = self.state.lock().unwrap();
            if guard.running.is_some() {
                return Ok(build_status(
                    true,
                    guard.running.as_ref().unwrap().port,
                    &guard.token,
                ));
            }
        }

        let (bind_port, token) = {
            let guard = self.state.lock().unwrap();
            (guard.configured_port, guard.token.clone())
        };

        // Hard-coded loopback 127.0.0.1 ONLY (never 0.0.0.0 or external interfaces)
        let bind_addr = SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), bind_port);
        let listener = TcpListener::bind(bind_addr).await.map_err(|e| {
            HostError::unknown_outcome(format!(
                "Failed to bind local loopback MCP server on 127.0.0.1:{bind_port}: {e}"
            ))
        })?;
        let actual_port = listener
            .local_addr()
            .map_err(|e| HostError::unknown_outcome(format!("Failed reading bound port: {e}")))?
            .port();

        let (shutdown_tx, mut shutdown_rx) = oneshot::channel::<()>();
        let server_token = token.clone();
        tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = &mut shutdown_rx => {
                        break;
                    }
                    accepted = listener.accept() => {
                        match accepted {
                            Ok((stream, _peer)) => {
                                let h = host.clone();
                                let tok = server_token.clone();
                                tokio::spawn(async move {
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
    LoopbackMcpStatus {
        enabled,
        host: "127.0.0.1".to_string(),
        port,
        endpoint_url,
        token: token.to_string(),
        protocol_version: MCP_PROTOCOL_VERSION.to_string(),
        claude_add_cmd,
        cursor_config,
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

async fn handle_connection(
    mut stream: TcpStream,
    host: HostServer,
    expected_token: String,
) -> std::io::Result<()> {
    let mut reader = BufReader::new(&mut stream);
    let mut request_line = String::new();
    let n = reader.read_line(&mut request_line).await?;
    if n == 0 {
        return Ok(());
    }
    let parts: Vec<&str> = request_line.trim_end().split_whitespace().collect();
    if parts.len() < 2 {
        drop(reader);
        return write_http_response(
            &mut stream,
            400,
            "Bad Request",
            "application/json",
            br#"{"error":"Malformed HTTP request line"}"#,
        )
        .await;
    }
    let method = parts[0].to_string();
    let target = parts[1].to_string();

    let mut headers: HashMap<String, String> = HashMap::new();
    for _ in 0..MAX_HEADER_LINES {
        let mut line = String::new();
        let read = reader.read_line(&mut line).await?;
        if read == 0 {
            break;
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
        drop(reader);
        return write_http_response(
            &mut stream,
            413,
            "Payload Too Large",
            "application/json",
            br#"{"error":"Request body exceeds 4 MiB limit"}"#,
        )
        .await;
    }

    let mut body_buf = vec![0u8; content_length];
    if content_length > 0 {
        reader.read_exact(&mut body_buf).await?;
    }
    drop(reader);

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
                .execute_loopback_mcp_tool(query_workspace.as_deref(), tool_name, &args)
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

fn exposed_mcp_tools() -> Value {
    json!([
        {
            "name": "project_info",
            "description": "Inspect authorized workspace metadata, top-level structure, and git status.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "folder": { "type": "string", "description": "Optional authorized workspace ID or folder name." }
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
                    "path": { "type": "string" },
                    "glob": { "type": "string" },
                    "maxEntries": { "type": "integer" }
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
                    "query": { "type": "string" },
                    "isRegex": { "type": "boolean" },
                    "path": { "type": "string" },
                    "glob": { "type": "string" },
                    "maxMatches": { "type": "integer" }
                },
                "required": ["query"]
            }
        },
        {
            "name": "read_files",
            "description": "Read files with line numbers, hashes, or structural outlineOnly mode.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "folder": { "type": "string" },
                    "paths": { "type": "array", "items": { "type": "string" } },
                    "outlineOnly": { "type": "boolean" },
                    "startLine": { "type": "integer" },
                    "endLine": { "type": "integer" }
                },
                "required": ["paths"]
            }
        },
        {
            "name": "edit_files",
            "description": "Atomic multi-file patch with indentation-adaptive matching and PathLeaseRegistry conflict guard.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "folder": { "type": "string" },
                    "edits": { "type": "array", "items": { "type": "object" } }
                },
                "required": ["edits"]
            }
        },
        {
            "name": "write_file",
            "description": "Atomic file write protected by PathLeaseRegistry write leases.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "folder": { "type": "string" },
                    "path": { "type": "string" },
                    "content": { "type": "string" },
                    "overwrite": { "type": "boolean" }
                },
                "required": ["path", "content"]
            }
        }
    ])
}
