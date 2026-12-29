use crate::error::{HostError, HostResult};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::oneshot;
use uuid::Uuid;

// Flow can spend well over a minute hydrating the video composer before it
// consumes a start-frame ticket. Keep the one-shot reference ticket alive for
// the same practical window as upload tickets so a slow real run does not
// turn into a misleading HTTP 410 selector failure.
pub const DEFAULT_ASSET_TICKET_TTL: Duration = Duration::from_secs(600);
pub const DEFAULT_UPLOAD_TICKET_TTL: Duration = Duration::from_secs(600);
pub const MAX_FLOW_ASSET_BYTES: u64 = 32 * 1024 * 1024; // 32 MiB cap for local reference frame images
pub const MAX_FLOW_UPLOAD_BYTES: u64 = 256 * 1024 * 1024; // 256 MiB cap for generated Flow images/videos

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LoopbackAssetTicket {
    pub port: u16,
    pub path: String,
    pub filename: String,
    pub role: String,
    pub mime_type: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LoopbackUploadTicket {
    pub port: u16,
    pub path: String,
    pub filename: String,
    pub saved_rel_path: String,
    pub variant_index: usize,
    pub stage: String,
}

struct StoredTicket {
    file_path: PathBuf,
    filename: String,
    mime_type: String,
    expires_at: Instant,
}

struct StoredUploadTicket {
    dest_path: PathBuf,
    filename: String,
    saved_rel_path: String,
    stage: String,
    expires_at: Instant,
}

struct RunningAssetListener {
    port: u16,
    shutdown_tx: oneshot::Sender<()>,
}

struct AssetServerState {
    ttl: Duration,
    tickets: HashMap<String, StoredTicket>,
    upload_tickets: HashMap<String, StoredUploadTicket>,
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
                upload_tickets: HashMap::new(),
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

    /// Issues a single-use, time-bounded (burn-on-write) loopback HTTP PUT upload ticket so the
    /// Chrome extension can silently stream generated Flow images/videos directly into the project
    /// directory WITHOUT triggering Chrome's "Save As" dialog or exceeding ADR-05 Native Messaging limits.
    pub async fn issue_upload_ticket(
        &self,
        project_dir: &Path,
        project_rel_path: &str,
        saved_rel_path: &str,
        variant_index: usize,
        stage: &str,
        ttl: Option<Duration>,
    ) -> HostResult<LoopbackUploadTicket> {
        if !matches!(stage, "image" | "video") {
            return Err(HostError::invalid_args(format!(
                "Unsupported Flow upload ticket stage '{stage}'"
            )));
        }
        let norm_rel = project_rel_path.trim().replace('\\', "/");
        if norm_rel.is_empty()
            || norm_rel.starts_with('/')
            || norm_rel.contains('\0')
            || norm_rel.split('/').any(|seg| seg.is_empty() || seg == "." || seg == "..")
        {
            return Err(HostError::invalid_path(format!(
                "Unsafe Flow upload destination path '{project_rel_path}'"
            )));
        }

        let canon_project = std::fs::canonicalize(project_dir).map_err(|e| {
            HostError::invalid_path(format!(
                "Cannot canonicalize Flow project directory '{}': {e}",
                project_dir.display()
            ))
        })?;
        let dest_path = canon_project.join(&norm_rel);
        let parent_dir = dest_path.parent().ok_or_else(|| {
            HostError::invalid_path(format!(
                "Invalid Flow upload destination '{}'",
                dest_path.display()
            ))
        })?;
        std::fs::create_dir_all(parent_dir).map_err(|e| {
            HostError::unknown_outcome(format!(
                "Failed creating Flow output directory '{}': {e}",
                parent_dir.display()
            ))
        })?;
        let canon_parent = std::fs::canonicalize(parent_dir).map_err(|e| {
            HostError::invalid_path(format!(
                "Cannot canonicalize Flow output parent '{}': {e}",
                parent_dir.display()
            ))
        })?;
        if !canon_parent.starts_with(&canon_project) {
            return Err(HostError::permission_denied(format!(
                "Flow upload target '{}' escapes authorized project directory '{}'",
                canon_parent.display(),
                canon_project.display()
            )));
        }

        let file_name = dest_path
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or(if stage == "video" { "clip.mp4" } else { "frame.png" });
        let safe_name = sanitize_url_filename(file_name);
        let canonical_dest = canon_parent.join(&safe_name);

        let port = self.ensure_bound().await?;
        let token = generate_one_time_token();
        let effective_ttl = ttl.unwrap_or(DEFAULT_UPLOAD_TICKET_TTL);

        {
            let mut guard = self.state.lock().unwrap();
            let now = Instant::now();
            guard.upload_tickets.retain(|_, v| v.expires_at >= now);
            guard.upload_tickets.insert(
                token.clone(),
                StoredUploadTicket {
                    dest_path: canonical_dest,
                    filename: safe_name.clone(),
                    saved_rel_path: saved_rel_path.trim().replace('\\', "/"),
                    stage: stage.to_string(),
                    expires_at: now + effective_ttl,
                },
            );
        }

        Ok(LoopbackUploadTicket {
            port,
            path: format!("/flow-upload/{token}/{safe_name}"),
            filename: safe_name,
            saved_rel_path: saved_rel_path.trim().replace('\\', "/"),
            variant_index,
            stage: stage.to_string(),
        })
    }

    pub fn shutdown(&self) {
        let tx = {
            let mut guard = self.state.lock().unwrap();
            guard.tickets.clear();
            guard.upload_tickets.clear();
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

fn detect_image_extension(magic: &[u8], content_type: Option<&str>) -> Option<&'static str> {
    if magic.len() >= 8 && &magic[..8] == b"\x89PNG\r\n\x1a\n" {
        return Some("png");
    }
    if magic.len() >= 3 && magic[0] == 0xFF && magic[1] == 0xD8 && magic[2] == 0xFF {
        return Some("jpg");
    }
    if magic.len() >= 12 && &magic[..4] == b"RIFF" && &magic[8..12] == b"WEBP" {
        return Some("webp");
    }
    if let Some(ct) = content_type {
        let lower = ct.to_ascii_lowercase();
        if lower.contains("image/webp") {
            return Some("webp");
        }
        if lower.contains("image/jpeg") || lower.contains("image/jpg") {
            return Some("jpg");
        }
        if lower.contains("image/png") {
            return Some("png");
        }
    }
    None
}

fn detect_video_extension(magic: &[u8], content_type: Option<&str>) -> Option<&'static str> {
    // Reject obvious image / HTML / JSON payloads masquerading as video (e.g., 512x288 JPEG cover posters)
    if detect_image_extension(magic, content_type).is_some() {
        return None;
    }
    if magic.starts_with(b"<!DOCTYPE") || magic.starts_with(b"<html") || magic.starts_with(b"{") {
        return None;
    }
    // ISO BMFF (MP4/MOV): bytes 4..8 == "ftyp"
    if magic.len() >= 8 && &magic[4..8] == b"ftyp" {
        return Some("mp4");
    }
    // Matroska / WebM EBML header: 0x1A 0x45 0xDF 0xA3
    if magic.len() >= 4 && &magic[..4] == b"\x1A\x45\xDF\xA3" {
        return Some("webm");
    }
    if let Some(ct) = content_type {
        let lower = ct.to_ascii_lowercase();
        if lower.contains("video/mp4") {
            return Some("mp4");
        }
        if lower.contains("video/webm") {
            return Some("webm");
        }
    }
    None
}

fn replace_path_extension(path: &Path, new_ext: &str) -> PathBuf {
    let mut next = path.to_path_buf();
    next.set_extension(new_ext);
    next
}

fn replace_rel_extension(rel: &str, new_ext: &str) -> String {
    if let Some((prefix, _)) = rel.rsplit_once('.') {
        format!("{prefix}.{new_ext}")
    } else {
        format!("{rel}.{new_ext}")
    }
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
         Access-Control-Allow-Methods: GET, PUT, OPTIONS\r\n\
         Access-Control-Allow-Headers: Content-Type, X-GCB-Flow-Asset, X-GCB-Flow-Asset-Id\r\n\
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
            reader.into_inner(),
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
    let mut content_length: Option<u64> = None;
    let mut content_type_header: Option<String> = None;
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
            let key = k.trim();
            let val = v.trim();
            if key.eq_ignore_ascii_case("origin") {
                origin_header = Some(val.to_string());
            } else if key.eq_ignore_ascii_case("content-length") {
                if let Ok(parsed) = val.parse::<u64>() {
                    content_length = Some(parsed);
                }
            } else if key.eq_ignore_ascii_case("content-type") {
                content_type_header = Some(val.to_string());
            }
        }
    }

    let Ok(cors_origin) = resolve_permitted_cors_origin(origin_header.as_deref()) else {
        return write_asset_response(
            reader.into_inner(),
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
            reader.into_inner(),
            204,
            "No Content",
            "text/plain",
            cors_origin,
            b"",
        )
        .await;
    }

    if method.eq_ignore_ascii_case("PUT") {
        // Expected route: `/flow-upload/<64_hex_token>/<filename>`
        let Some(rest) = target.strip_prefix("/flow-upload/") else {
            return write_asset_response(
                reader.into_inner(),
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
                reader.into_inner(),
                404,
                "Not Found",
                "application/json",
                cors_origin,
                br#"{"error":"Missing upload ticket token or filename"}"#,
            )
            .await;
        };
        let Some(expected_len) = content_length else {
            return write_asset_response(
                reader.into_inner(),
                411,
                "Length Required",
                "application/json",
                cors_origin,
                br#"{"error":"Content-Length header is required"}"#,
            )
            .await;
        };
        if expected_len == 0 || expected_len > MAX_FLOW_UPLOAD_BYTES {
            return write_asset_response(
                reader.into_inner(),
                413,
                "Payload Too Large",
                "application/json",
                cors_origin,
                br#"{"error":"Upload payload outside allowed size bounds"}"#,
            )
            .await;
        }

        // Burn-on-write: atomically pop the upload ticket on first access!
        let popped = {
            let mut guard = state.lock().unwrap();
            guard.upload_tickets.remove(token)
        };
        let Some(ticket) = popped else {
            return write_asset_response(
                reader.into_inner(),
                404,
                "Not Found",
                "application/json",
                cors_origin,
                br#"{"error":"Invalid or already-consumed Flow upload ticket"}"#,
            )
            .await;
        };
        if Instant::now() > ticket.expires_at {
            return write_asset_response(
                reader.into_inner(),
                410,
                "Gone",
                "application/json",
                cors_origin,
                br#"{"error":"Flow upload ticket expired"}"#,
            )
            .await;
        }
        if requested_filename != ticket.filename {
            return write_asset_response(
                reader.into_inner(),
                404,
                "Not Found",
                "application/json",
                cors_origin,
                br#"{"error":"Upload ticket filename mismatch"}"#,
            )
            .await;
        }

        let parent = ticket.dest_path.parent().unwrap_or_else(|| Path::new("."));
        let tmp_path = parent.join(format!(".gcb-flow-upload-{}.tmp", Uuid::new_v4()));
        let mut tmp_file = match tokio::fs::File::create(&tmp_path).await {
            Ok(f) => f,
            Err(_) => {
                return write_asset_response(
                    reader.into_inner(),
                    500,
                    "Internal Server Error",
                    "application/json",
                    cors_origin,
                    br#"{"error":"Failed creating temp output file"}"#,
                )
                .await;
            }
        };

        let mut remaining = expected_len;
        let mut buf = vec![0u8; 64 * 1024];
        let mut magic = Vec::with_capacity(16);
        let upload_deadline = tokio::time::Instant::now() + Duration::from_secs(120);
        let mut read_failed = false;

        while remaining > 0 {
            let to_read = (remaining as usize).min(buf.len());
            let read_res = tokio::time::timeout_at(upload_deadline, reader.read(&mut buf[..to_read])).await;
            match read_res {
                Ok(Ok(0)) | Ok(Err(_)) | Err(_) => {
                    read_failed = true;
                    break;
                }
                Ok(Ok(n_read)) => {
                    if magic.len() < 16 {
                        let take = (16 - magic.len()).min(n_read);
                        magic.extend_from_slice(&buf[..take]);
                    }
                    if tmp_file.write_all(&buf[..n_read]).await.is_err() {
                        read_failed = true;
                        break;
                    }
                    remaining -= n_read as u64;
                }
            }
        }

        if read_failed || tmp_file.flush().await.is_err() {
            drop(tmp_file);
            let _ = tokio::fs::remove_file(&tmp_path).await;
            return write_asset_response(
                reader.into_inner(),
                400,
                "Bad Request",
                "application/json",
                cors_origin,
                br#"{"error":"Incomplete or aborted upload stream"}"#,
            )
            .await;
        }
        drop(tmp_file);

        // Validate stage vs media magic bytes & MIME type BEFORE committing so a video cover JPEG
        // can NEVER overwrite or masquerade as `03_clips/{shot_id}.mp4`!
        let (final_dest, final_saved_rel) = if ticket.stage == "image" {
            if let Some(ext) = detect_image_extension(&magic, content_type_header.as_deref()) {
                (
                    replace_path_extension(&ticket.dest_path, ext),
                    replace_rel_extension(&ticket.saved_rel_path, ext),
                )
            } else {
                let _ = tokio::fs::remove_file(&tmp_path).await;
                if Instant::now() <= ticket.expires_at {
                    state.lock().unwrap().upload_tickets.insert(token.to_string(), ticket);
                }
                return write_asset_response(
                    reader.into_inner(),
                    415,
                    "Unsupported Media Type",
                    "application/json",
                    cors_origin,
                    br#"{"error":"Rejected non-image payload for stage=image Flow upload ticket"}"#,
                )
                .await;
            }
        } else if let Some(ext) = detect_video_extension(&magic, content_type_header.as_deref()) {
            (
                replace_path_extension(&ticket.dest_path, ext),
                replace_rel_extension(&ticket.saved_rel_path, ext),
            )
        } else {
            let _ = tokio::fs::remove_file(&tmp_path).await;
            if Instant::now() <= ticket.expires_at {
                state.lock().unwrap().upload_tickets.insert(token.to_string(), ticket);
            }
            return write_asset_response(
                reader.into_inner(),
                415,
                "Unsupported Media Type",
                "application/json",
                cors_origin,
                br#"{"error":"Rejected non-video payload (e.g. image thumbnail/poster) for stage=video Flow upload ticket"}"#,
            )
            .await;
        };

        // Atomic swap into final destination (on Windows remove existing file first if present)
        if final_dest.exists() {
            let _ = tokio::fs::remove_file(&final_dest).await;
        }
        if tokio::fs::rename(&tmp_path, &final_dest).await.is_err() {
            let _ = tokio::fs::remove_file(&tmp_path).await;
            return write_asset_response(
                reader.into_inner(),
                500,
                "Internal Server Error",
                "application/json",
                cors_origin,
                br#"{"error":"Failed committing uploaded Flow output file"}"#,
            )
            .await;
        }

        let resp_body = serde_json::json!({
            "ok": true,
            "savedRelPath": final_saved_rel,
            "bytes": expected_len,
        })
        .to_string();
        return write_asset_response(
            reader.into_inner(),
            200,
            "OK",
            "application/json",
            cors_origin,
            resp_body.as_bytes(),
        )
        .await;
    }

    if !method.eq_ignore_ascii_case("GET") {
        return write_asset_response(
            reader.into_inner(),
            405,
            "Method Not Allowed",
            "application/json",
            cors_origin,
            br#"{"error":"Only GET, PUT, and OPTIONS are permitted"}"#,
        )
        .await;
    }

    // Expected route: `/flow-asset/<64_hex_token>/<filename>`
    let Some(rest) = target.strip_prefix("/flow-asset/") else {
        return write_asset_response(
            reader.into_inner(),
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
            reader.into_inner(),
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
            reader.into_inner(),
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
            reader.into_inner(),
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
            reader.into_inner(),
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
                reader.into_inner(),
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
                reader.into_inner(),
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
