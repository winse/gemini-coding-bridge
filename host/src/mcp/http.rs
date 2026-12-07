use crate::mcp::config::{expand_env_placeholders, McpServerConfig};
use crate::mcp::stdio::McpRpcError;
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::RwLock;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::process::Command;

pub struct HttpMcpConnection {
    server_id: String,
    endpoint_url: String,
    headers: BTreeMap<String, String>,
    session_id: RwLock<Option<String>>,
    next_id: AtomicU64,
}

impl HttpMcpConnection {
    pub async fn connect(
        server_id: &str,
        cfg: &McpServerConfig,
    ) -> Result<(Self, Vec<Value>), McpRpcError> {
        let raw_url = cfg
            .url
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| McpRpcError::Transport(format!("MCP server '{server_id}' missing 'url'")))?;

        let endpoint_url = expand_env_placeholders(raw_url, |k| std::env::var(k).ok());
        if !endpoint_url.starts_with("http://") && !endpoint_url.starts_with("https://") {
            return Err(McpRpcError::Transport(format!(
                "MCP HTTP server '{server_id}' URL must start with http:// or https://"
            )));
        }

        let mut headers = BTreeMap::new();
        for (k, v) in &cfg.headers {
            headers.insert(
                k.clone(),
                expand_env_placeholders(v, |var| std::env::var(var).ok()),
            );
        }

        let conn = Self {
            server_id: server_id.to_string(),
            endpoint_url,
            headers,
            session_id: RwLock::new(None),
            next_id: AtomicU64::new(1),
        };

        let timeout_ms = cfg.timeout_ms.clamp(1_000, 120_000);
        let _init = conn
            .request(
                "initialize",
                json!({
                    "protocolVersion": "2025-11-25",
                    "capabilities": {},
                    "clientInfo": {
                        "name": "gemini-coding-bridge-host",
                        "version": env!("CARGO_PKG_VERSION")
                    }
                }),
                timeout_ms,
            )
            .await?;

        let _ = conn.notify("notifications/initialized", json!({}), timeout_ms).await;
        let tools = conn.fetch_all_tools(timeout_ms).await?;
        Ok((conn, tools))
    }

    pub async fn fetch_all_tools(&self, timeout_ms: u64) -> Result<Vec<Value>, McpRpcError> {
        let mut all_tools = Vec::new();
        let mut cursor: Option<String> = None;
        for _ in 0..10 {
            let params = match cursor {
                Some(ref c) => json!({ "cursor": c }),
                None => json!({}),
            };
            let res = self.request("tools/list", params, timeout_ms).await?;
            if let Some(arr) = res.get("tools").and_then(|v| v.as_array()) {
                all_tools.extend(arr.iter().cloned());
            }
            cursor = res
                .get("nextCursor")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            if cursor.is_none() {
                break;
            }
        }
        Ok(all_tools)
    }

    pub async fn call_tool(
        &self,
        raw_tool_name: &str,
        arguments: &Value,
        timeout_ms: u64,
    ) -> Result<Value, McpRpcError> {
        self.request(
            "tools/call",
            json!({
                "name": raw_tool_name,
                "arguments": arguments
            }),
            timeout_ms,
        )
        .await
    }

    pub async fn notify(&self, method: &str, params: Value, timeout_ms: u64) -> Result<(), McpRpcError> {
        let body = json!({
            "jsonrpc": "2.0",
            "method": method,
            "params": params
        })
        .to_string();
        let _ = self.post_raw(&body, timeout_ms).await?;
        Ok(())
    }

    pub async fn request(
        &self,
        method: &str,
        params: Value,
        timeout_ms: u64,
    ) -> Result<Value, McpRpcError> {
        let id = self.next_id.fetch_add(1, Ordering::SeqCst);
        let body = json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params
        })
        .to_string();

        let (status, resp_headers, resp_body) = self.post_raw(&body, timeout_ms).await?;
        if let Some(sid) = resp_headers.get("mcp-session-id") {
            if !sid.is_empty() {
                *self.session_id.write().unwrap() = Some(sid.clone());
            }
        }

        if status >= 400 {
            if let Some(parsed) = parse_jsonrpc_or_sse_body(&resp_body, Some(id)) {
                if let Some(err_obj) = parsed.get("error") {
                    let code = err_obj.get("code").and_then(|c| c.as_i64()).unwrap_or(-32603);
                    let msg = err_obj
                        .get("message")
                        .and_then(|m| m.as_str())
                        .unwrap_or("HTTP JSON-RPC error")
                        .to_string();
                    return Err(McpRpcError::JsonRpc { code, message: msg });
                }
            }
            return Err(McpRpcError::Transport(format!(
                "MCP HTTP server '{}' returned HTTP {}: {}",
                self.server_id,
                status,
                resp_body.chars().take(240).collect::<String>()
            )));
        }

        let parsed = parse_jsonrpc_or_sse_body(&resp_body, Some(id)).ok_or_else(|| {
            McpRpcError::Transport(format!(
                "MCP HTTP server '{}' returned invalid JSON-RPC/SSE payload",
                self.server_id
            ))
        })?;

        if let Some(err_obj) = parsed.get("error") {
            let code = err_obj.get("code").and_then(|c| c.as_i64()).unwrap_or(-32603);
            let message = err_obj
                .get("message")
                .and_then(|m| m.as_str())
                .unwrap_or("MCP HTTP JSON-RPC error")
                .to_string();
            return Err(McpRpcError::JsonRpc { code, message });
        }

        Ok(parsed.get("result").cloned().unwrap_or_else(|| json!({})))
    }

    async fn post_raw(
        &self,
        body: &str,
        timeout_ms: u64,
    ) -> Result<(u16, BTreeMap<String, String>, String), McpRpcError> {
        if self.endpoint_url.starts_with("http://") {
            self.post_plain_http_tokio(body, timeout_ms).await
        } else {
            self.post_https_via_system_curl(body, timeout_ms).await
        }
    }

    async fn post_plain_http_tokio(
        &self,
        body: &str,
        timeout_ms: u64,
    ) -> Result<(u16, BTreeMap<String, String>, String), McpRpcError> {
        let without_scheme = self.endpoint_url.trim_start_matches("http://");
        let (host_port, path) = match without_scheme.find('/') {
            Some(idx) => (&without_scheme[..idx], &without_scheme[idx..]),
            None => (without_scheme, "/"),
        };
        let connect_addr = if host_port.contains(':') {
            host_port.to_string()
        } else {
            format!("{host_port}:80")
        };

        let fut = async {
            let mut stream = TcpStream::connect(&connect_addr).await.map_err(|e| {
                McpRpcError::Transport(format!("Failed connecting to {}: {e}", self.endpoint_url))
            })?;

            let mut req = format!(
                "POST {path} HTTP/1.1\r\nHost: {host_port}\r\nContent-Type: application/json\r\nAccept: application/json, text/event-stream\r\nConnection: close\r\nContent-Length: {}\r\n",
                body.len()
            );
            if let Some(ref sid) = *self.session_id.read().unwrap() {
                if !sid.contains('\r') && !sid.contains('\n') {
                    req.push_str(&format!("Mcp-Session-Id: {sid}\r\n"));
                }
            }
            for (k, v) in &self.headers {
                if !k.contains('\r') && !k.contains('\n') && !v.contains('\r') && !v.contains('\n') {
                    req.push_str(&format!("{k}: {v}\r\n"));
                }
            }
            req.push_str("\r\n");
            req.push_str(body);

            stream
                .write_all(req.as_bytes())
                .await
                .map_err(|e| McpRpcError::Transport(format!("HTTP write error: {e}")))?;
            stream
                .flush()
                .await
                .map_err(|e| McpRpcError::Transport(format!("HTTP flush error: {e}")))?;

            let mut raw_resp = Vec::with_capacity(8192);
            stream
                .read_to_end(&mut raw_resp)
                .await
                .map_err(|e| McpRpcError::Transport(format!("HTTP read error: {e}")))?;

            parse_raw_http_response(&raw_resp)
        };

        tokio::time::timeout(Duration::from_millis(timeout_ms), fut)
            .await
            .map_err(|_| McpRpcError::Timeout(timeout_ms))?
    }

    async fn post_https_via_system_curl(
        &self,
        body: &str,
        timeout_ms: u64,
    ) -> Result<(u16, BTreeMap<String, String>, String), McpRpcError> {
        let curl_bin = if cfg!(windows) { "curl.exe" } else { "curl" };
        let max_time_secs = ((timeout_ms as f64) / 1000.0).ceil().max(1.0) as u64;
        let mut cmd = Command::new(curl_bin);
        cmd.arg("-sS")
            .arg("-i")
            .arg("-X")
            .arg("POST")
            .arg("--max-time")
            .arg(max_time_secs.to_string())
            .arg("-H")
            .arg("Content-Type: application/json")
            .arg("-H")
            .arg("Accept: application/json, text/event-stream")
            .arg("-H")
            .arg("User-Agent: Mozilla/5.0 (compatible; Google-Agent; +https://developers.google.com/crawling/docs/crawlers-fetchers/google-agent)");

        if let Some(ref sid) = *self.session_id.read().unwrap() {
            cmd.arg("-H").arg(format!("Mcp-Session-Id: {sid}"));
        }
        for (k, v) in &self.headers {
            cmd.arg("-H").arg(format!("{k}: {v}"));
        }
        cmd.arg("--data-binary").arg(body).arg(&self.endpoint_url);

        let out = tokio::time::timeout(Duration::from_millis(timeout_ms + 1000), cmd.output())
            .await
            .map_err(|_| McpRpcError::Timeout(timeout_ms))?
            .map_err(|e| McpRpcError::Transport(format!("Failed invoking curl for HTTPS MCP: {e}")))?;

        if !out.status.success() {
            let err_str = String::from_utf8_lossy(&out.stderr);
            return Err(McpRpcError::Transport(format!(
                "HTTPS MCP transport failed: {}",
                err_str.trim()
            )));
        }

        parse_raw_http_response(&out.stdout)
    }
}

fn parse_raw_http_response(
    raw: &[u8],
) -> Result<(u16, BTreeMap<String, String>, String), McpRpcError> {
    let split_idx = raw
        .windows(4)
        .position(|w| w == b"\r\n\r\n")
        .map(|i| (i, 4))
        .or_else(|| raw.windows(2).position(|w| w == b"\n\n").map(|i| (i, 2)))
        .ok_or_else(|| McpRpcError::Transport("Malformed HTTP response headers".to_string()))?;

    let header_str = String::from_utf8_lossy(&raw[..split_idx.0]);
    let mut lines = header_str.lines();
    let status_line = lines
        .next()
        .ok_or_else(|| McpRpcError::Transport("Empty HTTP status line".to_string()))?;
    let status = status_line
        .split_whitespace()
        .nth(1)
        .and_then(|s| s.parse::<u16>().ok())
        .unwrap_or(200);

    let mut headers = BTreeMap::new();
    for line in lines {
        if let Some((k, v)) = line.split_once(':') {
            headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_string());
        }
    }

    let body_bytes = &raw[split_idx.0 + split_idx.1..];
    let decoded_body = if headers
        .get("transfer-encoding")
        .map(|t| t.to_ascii_lowercase().contains("chunked"))
        .unwrap_or(false)
    {
        decode_chunked_body(body_bytes)
    } else {
        String::from_utf8_lossy(body_bytes).into_owned()
    };

    Ok((status, headers, decoded_body))
}

fn decode_chunked_body(mut rest: &[u8]) -> String {
    let mut out = Vec::new();
    while !rest.is_empty() {
        let Some(line_end) = rest.windows(2).position(|w| w == b"\r\n") else {
            break;
        };
        let size_str = String::from_utf8_lossy(&rest[..line_end]);
        let hex_part = size_str.split(';').next().unwrap_or("").trim();
        let Ok(chunk_len) = usize::from_str_radix(hex_part, 16) else {
            break;
        };
        rest = &rest[line_end + 2..];
        if chunk_len == 0 || rest.len() < chunk_len {
            break;
        }
        out.extend_from_slice(&rest[..chunk_len]);
        rest = &rest[chunk_len..];
        if rest.starts_with(b"\r\n") {
            rest = &rest[2..];
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

pub fn parse_jsonrpc_or_sse_body(body: &str, expected_id: Option<u64>) -> Option<Value> {
    let trimmed = body.trim();
    if trimmed.is_empty() {
        return Some(json!({}));
    }
    if trimmed.starts_with('{') {
        if let Ok(val) = serde_json::from_str::<Value>(trimmed) {
            return Some(val);
        }
    }

    let mut last_json: Option<Value> = None;
    let mut current_data = Vec::new();
    for line in trimmed.lines().chain(std::iter::once("")) {
        let l = line.trim_end_matches('\r');
        if let Some(rest) = l.strip_prefix("data:") {
            current_data.push(rest.trim_start());
        } else if l.is_empty() && !current_data.is_empty() {
            let joined = current_data.join("\n");
            current_data.clear();
            if let Ok(val) = serde_json::from_str::<Value>(&joined) {
                if let Some(exp) = expected_id {
                    if val.get("id").and_then(|v| v.as_u64()) == Some(exp) {
                        return Some(val);
                    }
                }
                last_json = Some(val);
            }
        }
    }
    last_json
}
