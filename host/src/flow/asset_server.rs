use crate::error::{HostError, HostResult};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::oneshot;
use uuid::Uuid;

pub const DEFAULT_ASSET_TICKET_TTL: Duration = Duration::from_secs(60);
pub const MAX_FLOW_ASSET_BYTES: u64 = 32 * 1024 * 1024; // 32 MiB cap for local reference frame images

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LoopbackAssetTicket {
    pub port: u16,
    pub path: String,
    pub filename: String,
    pub role: String,
    pub mime_type: String,
}

struct StoredTicket {
    file_path: PathBuf,
    filename: String,
    mime_type: String,
    expires_at: Instant,
}

struct RunningAssetListener {
    port: u16,
    shutdown_tx: oneshot::Sender<()>,
}

struct AssetServerState {
    ttl: Duration,
    tickets: HashMap<String, StoredTicket>,
    listener: Option<RunningAssetListener>,
}

#[derive(Clone)]
pub struct FlowAssetServer {
    state: Arc<Mutex<AssetServerState>>,
}

impl Default for FlowAssetServer {
    fn default() -> Self {
        Self::new(DEFAULT_ASSET_TICKET_TTL)
    }
}

impl FlowAssetServer {
    pub fn new(ttl: Duration) -> Self {
        Self {
            state: Arc::new(Mutex::new(AssetServerState {
                ttl,
                tickets: HashMap::new(),
                listener: None,
            })),
        }
    }

    pub fn bound_port(&self) -> Option<u16> {
        self.state
            .lock()
            .unwrap()
            .listener
            .as_ref()
            .map(|l| l.port)
    }

    pub fn active_ticket_count(&self) -> usize {
        let mut guard = self.state.lock().unwrap();
        let now = Instant::now();
        guard.tickets.retain(|_, v| v.expires_at >= now);
        guard.tickets.len()
    }

    async fn ensure_bound(&self) -> HostResult<u16> {
        {
            let guard = self.state.lock().unwrap();
            if let Some(ref l) = guard.listener {
                return Ok(l.port);
            }
        }

        let addr = SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 0);
        let listener = TcpListener::bind(addr).await.map_err(|e| {
            HostError::unknown_outcome(format!(
                "Failed binding Flow loopback asset server on 127.0.0.1:0: {e}"
            ))
        })?;
        let port = listener
            .local_addr()
            .map_err(|e| HostError::unknown_outcome(format!("Failed reading bound port: {e}")))?
            .port();

        let (shutdown_tx, mut shutdown_rx) = oneshot::channel::<()>();
        let shared = Arc::clone(&self.state);

        tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = &mut shutdown_rx => {
                        break;
                    }
                    accepted = listener.accept() => {
                        match accepted {
                            Ok((stream, _peer)) => {
                                let st = Arc::clone(&shared);
                                tokio::spawn(async move {
                                    let _ = handle_asset_http_conn(stream, st).await;
                                });
                            }
                            Err(_) => break,
                        }
                    }
                }
            }
        });

        let mut guard = self.state.lock().unwrap();
        if let Some(ref existing) = guard.listener {
            let _ = shutdown_tx.send(());
            return Ok(existing.port);
        }
        guard.listener = Some(RunningAssetListener { port, shutdown_tx });
        Ok(port)
    }

    /// Issues a single-use, time-bounded (60s TTL, burn-on-read) loopback HTTP stream ticket
    /// so reference images are injected into Flow without Base64 over Native Messaging (ADR-05).
    pub async fn issue_ticket(
        &self,
        file_path: &Path,
        filename: Option<&str>,
        role: &str,
    ) -> HostResult<LoopbackAssetTicket> {
        if !matches!(role, "start_frame" | "end_frame" | "ingredient") {
            return Err(HostError::invalid_args(format!(
                "Unsupported Flow asset ticket role '{role}'"
            )));
        }
        let meta = std::fs::metadata(file_path).map_err(|e| {
            HostError::invalid_path(format!(
                "Flow reference asset '{}' not found: {e}",
                file_path.display()
            ))
        })?;
        if !meta.is_file() {
            return Err(HostError::invalid_path(format!(
                "Flow reference asset '{}' is not a regular file",
                file_path.display()
            )));
        }
        if meta.len() == 0 || meta.len() > MAX_FLOW_ASSET_BYTES {
            return Err(HostError::output_limit(format!(
                "Flow reference asset '{}' size {} bytes outside valid range (1..={} bytes)",
                file_path.display(),
                meta.len(),
                MAX_FLOW_ASSET_BYTES
            )));
        }

        let resolved_name = filename
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .or_else(|| file_path.file_name().and_then(|s| s.to_str()))
            .unwrap_or("frame.png");
        let safe_name = sanitize_url_filename(resolved_name);
        let mime_type = infer_image_mime(&safe_name).to_string();

        let port = self.ensure_bound().await?;
        let token = generate_one_time_token();

        {
            let mut guard = self.state.lock().unwrap();
            let now = Instant::now();
            guard.tickets.retain(|_, v| v.expires_at >= now);
            let ttl = guard.ttl;
            guard.tickets.insert(
                token.clone(),
                StoredTicket {
                    file_path: file_path.to_path_buf(),
                    filename: safe_name.clone(),
                    mime_type: mime_type.clone(),
                    expires_at: now + ttl,
                },
            );
        }

        Ok(LoopbackAssetTicket {
            port,
            path: format!("/flow-asset/{token}/{safe_name}"),
            filename: safe_name,
            role: role.to_string(),
            mime_type,
        })
    }

    pub fn shutdown(&self) {
        let tx = {
            let mut guard = self.state.lock().unwrap();
            guard.tickets.clear();
            guard.listener.take().map(|l| l.shutdown_tx)
        };
        if let Some(tx) = tx {
            let _ = tx.send(());
        }
    }
}

fn generate_one_time_token() -> String {
    let mut hasher = Sha256::new();
    hasher.update(Uuid::new_v4().as_bytes());
    hasher.update(Uuid::new_v4().as_bytes());
    hex::encode(hasher.finalize())
}

fn sanitize_url_filename(raw: &str) -> String {
    let cleaned: String = raw
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-') {
                c
            } else {
                '_'
            }
        })
        .collect();
    if cleaned.is_empty() {
        "frame.png".to_string()
    } else {
        cleaned
    }
}

fn infer_image_mime(filename: &str) -> &'static str {
    let lower = filename.to_ascii_lowercase();
    if lower.ends_with(".webp") {
        "image/webp"
    } else if lower.ends_with(".jpg") || lower.ends_with(".jpeg") {
        "image/jpeg"
    } else {
        "image/png"
    }
}

fn is_exact_loopback_http_origin(lower: &str) -> bool {
    for prefix in ["http://127.0.0.1", "http://localhost"] {
        if let Some(rest) = lower.strip_prefix(prefix) {
            if rest.is_empty() {
                return true;
            }
            if let Some(port_str) = rest.strip_prefix(':') {
                return !port_str.is_empty()
                    && port_str.len() <= 5
                    && port_str.bytes().all(|b| b.is_ascii_digit());
            }
        }
    }
    false
}

fn is_valid_chrome_extension_origin(lower: &str) -> bool {
    let Some(id) = lower.strip_prefix("chrome-extension://") else {
        return false;
    };
    id.len() == 32 && id.bytes().all(|b| (b'a'..=b'p').contains(&b))
}

fn resolve_permitted_cors_origin(origin: Option<&str>) -> Result<&'static str, ()> {
    let Some(raw) = origin else {
        return Ok("https://flow.google.com");
    };
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok("https://flow.google.com");
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower == "https://flow.google.com" {
        return Ok("https://flow.google.com");
    }
    if lower == "https://labs.google" {
        return Ok("https://labs.google");
    }
    if is_valid_chrome_extension_origin(&lower) || is_exact_loopback_http_origin(&lower) {
        return Ok("*");
    }
    Err(())
}

async fn write_asset_response(
    stream: &mut TcpStream,
    status_code: u16,
    status_text: &str,
    content_type: &str,
    cors_origin: &str,
    body: &[u8],
) -> std::io::Result<()> {
    let header = format!(
        "HTTP/1.1 {status_code} {status_text}\r\n\
         Content-Type: {content_type}\r\n\
         Content-Length: {}\r\n\
         Cache-Control: no-store\r\n\
         X-Content-Type-Options: nosniff\r\n\
         Access-Control-Allow-Origin: {cors_origin}\r\n\
         Access-Control-Allow-Methods: GET, OPTIONS\r\n\
         Access-Control-Allow-Headers: Content-Type, X-GCB-Flow-Asset\r\n\
         Access-Control-Allow-Private-Network: true\r\n\
         Connection: close\r\n\r\n",
        body.len()
    );
    stream.write_all(header.as_bytes()).await?;
    if !body.is_empty() {
        stream.write_all(body).await?;
    }
    stream.flush().await
}

async fn handle_asset_http_conn(
    mut stream: TcpStream,
    state: Arc<Mutex<AssetServerState>>,
) -> std::io::Result<()> {
    let mut reader = BufReader::new(&mut stream);
    let mut req_line = String::new();
    let n = tokio::time::timeout(Duration::from_secs(5), reader.read_line(&mut req_line))
        .await
        .ok()
        .and_then(Result::ok)
        .unwrap_or(0);
    if n == 0 {
        return Ok(());
    }

    let parts: Vec<&str> = req_line.trim_end().split_whitespace().collect();
    if parts.len() < 2 {
        return write_asset_response(
            &mut stream,
            400,
            "Bad Request",
            "application/json",
            "https://flow.google.com",
            br#"{"error":"Malformed HTTP request"}"#,
        )
        .await;
    }
    let method = parts[0].to_string();
    let target = parts[1].split('?').next().unwrap_or("").to_string();

    let header_deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    let mut origin_header: Option<String> = None;
    for _ in 0..64 {
        let mut line = String::new();
        let read = tokio::time::timeout_at(header_deadline, reader.read_line(&mut line))
            .await
            .ok()
            .and_then(Result::ok)
            .unwrap_or(0);
        if read == 0 {
            break;
        }
        let trimmed = line.trim_end_matches(&['\r', '\n'][..]);
        if trimmed.is_empty() {
            break;
        }
        if let Some((k, v)) = trimmed.split_once(':') {
            if k.trim().eq_ignore_ascii_case("origin") {
                origin_header = Some(v.trim().to_string());
            }
        }
    }

    let Ok(cors_origin) = resolve_permitted_cors_origin(origin_header.as_deref()) else {
        return write_asset_response(
            &mut stream,
            403,
            "Forbidden",
            "application/json",
            "https://flow.google.com",
            br#"{"error":"Forbidden cross-site Origin"}"#,
        )
        .await;
    };

    if method.eq_ignore_ascii_case("OPTIONS") {
        return write_asset_response(
            &mut stream,
            204,
            "No Content",
            "text/plain",
            cors_origin,
            b"",
        )
        .await;
    }

    if !method.eq_ignore_ascii_case("GET") {
        return write_asset_response(
            &mut stream,
            405,
            "Method Not Allowed",
            "application/json",
            cors_origin,
            br#"{"error":"Only GET and OPTIONS are permitted"}"#,
        )
        .await;
    }

    // Expected route: `/flow-asset/<64_hex_token>/<filename>`
    let Some(rest) = target.strip_prefix("/flow-asset/") else {
        return write_asset_response(
            &mut stream,
            404,
            "Not Found",
            "application/json",
            cors_origin,
            br#"{"error":"Not found"}"#,
        )
        .await;
    };
    let Some((token, requested_filename)) = rest.split_once('/') else {
        return write_asset_response(
            &mut stream,
            404,
            "Not Found",
            "application/json",
            cors_origin,
            br#"{"error":"Missing ticket token or filename"}"#,
        )
        .await;
    };

    // Burn-on-read: atomically pop the ticket on first access!
    let popped = {
        let mut guard = state.lock().unwrap();
        guard.tickets.remove(token)
    };

    let Some(ticket) = popped else {
        return write_asset_response(
            &mut stream,
            404,
            "Not Found",
            "application/json",
            cors_origin,
            br#"{"error":"Invalid or already-consumed Flow asset ticket"}"#,
        )
        .await;
    };

    if Instant::now() > ticket.expires_at {
        return write_asset_response(
            &mut stream,
            410,
            "Gone",
            "application/json",
            cors_origin,
            br#"{"error":"Flow asset ticket expired (60s TTL)"}"#,
        )
        .await;
    }

    if requested_filename != ticket.filename {
        return write_asset_response(
            &mut stream,
            404,
            "Not Found",
            "application/json",
            cors_origin,
            br#"{"error":"Ticket filename mismatch"}"#,
        )
        .await;
    }

    match tokio::fs::read(&ticket.file_path).await {
        Ok(bytes) => {
            write_asset_response(
                &mut stream,
                200,
                "OK",
                &ticket.mime_type,
                cors_origin,
                &bytes,
            )
            .await
        }
        Err(_) => {
            write_asset_response(
                &mut stream,
                404,
                "Not Found",
                "application/json",
                cors_origin,
                br#"{"error":"Underlying Flow asset file disappeared"}"#,
            )
            .await
        }
    }
}
