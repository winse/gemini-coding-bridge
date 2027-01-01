use crate::dock::events::{DockStreamEvent, SequencedDockEvent};
use crate::mcp_server::browser_launcher::{ensure_daemon_online_or_launch, is_daemon_port_reachable, BrowserLaunchConfig};
use crate::mcp_server::daemon_state::{read_daemon_record, read_daemon_record_at, DaemonRecord};
use serde_json::{json, Value};
use std::io::{self, BufRead, BufReader, Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::PathBuf;
use std::time::Duration;

#[derive(Debug, Clone, Default)]
pub struct DockClientConfig {
    pub daemon_json_override: Option<PathBuf>,
    pub browser_launch: BrowserLaunchConfig,
    pub client_name: String,
    pub default_target: Option<String>,
}

#[derive(Debug, Clone)]
pub struct DispatchedTurn {
    pub task_id: String,
    pub conv_id: String,
    pub after_seq: u64,
    pub raw: Value,
}

fn read_daemon(cfg: &DockClientConfig) -> io::Result<DaemonRecord> {
    if let Some(ref p) = cfg.daemon_json_override {
        read_daemon_record_at(p)
    } else {
        read_daemon_record()
    }
}

pub fn resolve_daemon_online(
    cfg: &DockClientConfig,
    target_hint: Option<&str>,
) -> io::Result<DaemonRecord> {
    if let Ok(rec) = read_daemon(cfg) {
        if rec.extension_connected && is_daemon_port_reachable(&rec) {
            return Ok(rec);
        }
    }
    let launch_cfg = cfg
        .browser_launch
        .resolve_effective(cfg.default_target.as_deref(), target_hint);
    let mut already_launched = false;
    ensure_daemon_online_or_launch(|| read_daemon(cfg), &launch_cfg, &mut already_launched)
        .map_err(io::Error::other)
}

pub fn try_read_running_daemon(cfg: &DockClientConfig) -> Option<DaemonRecord> {
    let rec = read_daemon(cfg).ok()?;
    if is_daemon_port_reachable(&rec) {
        Some(rec)
    } else {
        None
    }
}

pub fn http_json_request(
    daemon: &DaemonRecord,
    method: &str,
    path_and_query: &str,
    client_name: &str,
    cwd: Option<&str>,
    body: Option<&Value>,
    timeout: Duration,
) -> io::Result<(u16, Value)> {
    let addr: SocketAddr = format!("{}:{}", daemon.host, daemon.port)
        .parse()
        .map_err(|e| io::Error::new(io::ErrorKind::InvalidInput, format!("Bad daemon addr: {e}")))?;
    let mut stream = TcpStream::connect_timeout(&addr, Duration::from_secs(5))?;
    stream.set_read_timeout(Some(timeout))?;
    stream.set_write_timeout(Some(Duration::from_secs(15)))?;

    let body_bytes = match body {
        Some(v) => serde_json::to_vec(v).unwrap_or_default(),
        None => Vec::new(),
    };

    let mut req = format!(
        "{method} {path_and_query} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nAuthorization: Bearer {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n",
        daemon.port,
        daemon.token,
        body_bytes.len()
    );
    if !client_name.trim().is_empty() {
        req.push_str(&format!("X-GCB-Client-Name: {}\r\n", client_name.trim()));
    }
    if let Some(dir) = cwd.map(str::trim).filter(|s| !s.is_empty()) {
        req.push_str(&format!("X-GCB-Client-Cwd: {dir}\r\n"));
    }
    req.push_str("\r\n");

    stream.write_all(req.as_bytes())?;
    if !body_bytes.is_empty() {
        stream.write_all(&body_bytes)?;
    }
    stream.flush()?;

    let mut raw = Vec::new();
    stream.read_to_end(&mut raw)?;
    let header_end = raw
        .windows(4)
        .position(|w| w == b"\r\n\r\n")
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "Malformed HTTP response"))?;
    let header_str = String::from_utf8_lossy(&raw[..header_end]);
    let status_code = header_str
        .lines()
        .next()
        .and_then(|l| l.split_whitespace().nth(1))
        .and_then(|s| s.parse::<u16>().ok())
        .unwrap_or(500);
    let body_slice = &raw[header_end + 4..];
    let parsed: Value = if body_slice.is_empty() {
        json!({})
    } else {
        serde_json::from_slice(body_slice).unwrap_or_else(|_| {
            json!({ "raw": String::from_utf8_lossy(body_slice).into_owned() })
        })
    };
    Ok((status_code, parsed))
}

pub fn dispatch_async(
    daemon: &DaemonRecord,
    client_name: &str,
    cwd: &str,
    payload: &Value,
) -> io::Result<DispatchedTurn> {
    let mut body = payload.clone();
    if let Some(obj) = body.as_object_mut() {
        obj.insert("async".to_string(), Value::Bool(true));
        if !obj.contains_key("workspace_dir") && !cwd.trim().is_empty() {
            obj.insert("workspace_dir".to_string(), Value::String(cwd.to_string()));
        }
    }
    let (status, val) = http_json_request(
        daemon,
        "POST",
        "/dock/dispatch",
        client_name,
        Some(cwd),
        Some(&body),
        Duration::from_secs(60),
    )?;
    if status >= 400 {
        let msg = extract_http_error_message(&val, status);
        return Err(io::Error::other(msg));
    }
    let task_id = val
        .get("task_id")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let conv_id = val
        .get("conv_id")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let after_seq = val.get("after_seq").and_then(Value::as_u64).unwrap_or(0);
    if task_id.is_empty() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("Missing task_id in /dock/dispatch response: {val}"),
        ));
    }
    Ok(DispatchedTurn {
        task_id,
        conv_id,
        after_seq,
        raw: val,
    })
}

pub fn followup_async(
    daemon: &DaemonRecord,
    client_name: &str,
    cwd: &str,
    conv_id: &str,
    text: &str,
    timeout_sec: u64,
) -> io::Result<DispatchedTurn> {
    followup_with_model(daemon, client_name, cwd, conv_id, text, timeout_sec, None)
}

pub fn followup_with_model(
    daemon: &DaemonRecord,
    client_name: &str,
    cwd: &str,
    conv_id: &str,
    text: &str,
    timeout_sec: u64,
    model_override: Option<&Value>,
) -> io::Result<DispatchedTurn> {
    let mut body = json!({
        "conv_id": conv_id,
        "text": text,
        "workspace_dir": cwd,
        "timeout_sec": timeout_sec,
        "async": true
    });
    if let Some(payload) = model_override {
        body["model"] = payload["model"].clone();
        body["model_selection"] = payload["model_selection"].clone();
    }
    let (status, val) = http_json_request(
        daemon,
        "POST",
        "/dock/followup",
        client_name,
        Some(cwd),
        Some(&body),
        Duration::from_secs(60),
    )?;
    if status >= 400 {
        let msg = extract_http_error_message(&val, status);
        return Err(io::Error::other(msg));
    }
    let task_id = val
        .get("task_id")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let after_seq = val.get("after_seq").and_then(Value::as_u64).unwrap_or(0);
    Ok(DispatchedTurn {
        task_id,
        conv_id: conv_id.to_string(),
        after_seq,
        raw: val,
    })
}

pub fn cancel_task(daemon: &DaemonRecord, client_name: &str, task_or_conv: &str) -> io::Result<Value> {
    let body = json!({ "task_id": task_or_conv });
    let (status, val) = http_json_request(
        daemon,
        "POST",
        "/dock/cancel",
        client_name,
        None,
        Some(&body),
        Duration::from_secs(10),
    )?;
    if status >= 400 {
        return Err(io::Error::other(extract_http_error_message(&val, status)));
    }
    Ok(val)
}

pub fn approve_task(
    daemon: &DaemonRecord,
    client_name: &str,
    task_or_conv: &str,
    decision: &str,
    operation_id: Option<&str>,
) -> io::Result<Value> {
    let body = json!({
        "task_id": task_or_conv,
        "decision": decision,
        "operation_id": operation_id
    });
    let (status, val) = http_json_request(
        daemon,
        "POST",
        "/dock/approve",
        client_name,
        None,
        Some(&body),
        Duration::from_secs(10),
    )?;
    if status >= 400 {
        return Err(io::Error::other(extract_http_error_message(&val, status)));
    }
    Ok(val)
}

pub fn list_sessions(daemon: &DaemonRecord, client_name: &str, cwd: Option<&str>) -> io::Result<Value> {
    let path = match cwd.map(str::trim).filter(|s| !s.is_empty()) {
        Some(dir) => format!("/dock/sessions?cwd={}", url_encode(dir)),
        None => "/dock/sessions".to_string(),
    };
    let (status, val) = http_json_request(
        daemon,
        "GET",
        &path,
        client_name,
        cwd,
        None,
        Duration::from_secs(10),
    )?;
    if status >= 400 {
        return Err(io::Error::other(extract_http_error_message(&val, status)));
    }
    Ok(val)
}

/// Streams SSE events from `GET /dock/events?task_id=...&after_seq=...` until a terminal event
/// (`completed`, `error`, `cancelled`, `needs_approval`) is observed or `is_cancelled()` becomes true.
pub fn stream_task_events<F, C>(
    daemon: &DaemonRecord,
    client_name: &str,
    task_id: &str,
    mut after_seq: u64,
    mut is_cancelled: C,
    mut on_event: F,
) -> io::Result<Option<DockStreamEvent>>
where
    F: FnMut(&SequencedDockEvent),
    C: FnMut() -> bool,
{
    let addr: SocketAddr = format!("{}:{}", daemon.host, daemon.port)
        .parse()
        .map_err(|e| io::Error::new(io::ErrorKind::InvalidInput, format!("Bad daemon addr: {e}")))?;

    let mut reconnect_attempts = 0u32;
    loop {
        if is_cancelled() {
            return Ok(None);
        }
        let mut stream = match TcpStream::connect_timeout(&addr, Duration::from_secs(5)) {
            Ok(s) => s,
            Err(e) => {
                reconnect_attempts += 1;
                if reconnect_attempts > 3 {
                    return Err(e);
                }
                std::thread::sleep(Duration::from_millis(400));
                continue;
            }
        };
        let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
        let _ = stream.set_write_timeout(Some(Duration::from_secs(10)));

        let path = format!(
            "/dock/events?task_id={}&after_seq={}",
            url_encode(task_id),
            after_seq
        );
        let req = format!(
            "GET {path} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nAuthorization: Bearer {}\r\nAccept: text/event-stream\r\nX-GCB-Client-Name: {}\r\nConnection: close\r\n\r\n",
            daemon.port,
            daemon.token,
            client_name.trim()
        );
        stream.write_all(req.as_bytes())?;
        stream.flush()?;

        let mut reader = BufReader::new(stream);
        // Read HTTP status line & headers
        let mut status_line = String::new();
        let n = reader.read_line(&mut status_line)?;
        if n == 0 {
            return Err(io::Error::new(io::ErrorKind::UnexpectedEof, "Empty SSE response"));
        }
        let status_code = status_line
            .split_whitespace()
            .nth(1)
            .and_then(|s| s.parse::<u16>().ok())
            .unwrap_or(500);
        loop {
            let mut hline = String::new();
            let hn = reader.read_line(&mut hline)?;
            if hn == 0 || hline == "\r\n" || hline == "\n" {
                break;
            }
        }
        if status_code >= 400 {
            let mut rest = String::new();
            let _ = reader.read_to_string(&mut rest);
            return Err(io::Error::other(format!(
                "SSE /dock/events failed (HTTP {status_code}): {rest}"
            )));
        }

        let mut data_lines: Vec<String> = Vec::new();
        let mut eof_hit = false;
        loop {
            if is_cancelled() {
                return Ok(None);
            }
            let mut line = String::new();
            match reader.read_line(&mut line) {
                Ok(0) => {
                    eof_hit = true;
                    break;
                }
                Ok(_) => {
                    let trimmed = line.trim_end_matches(&['\r', '\n'][..]);
                    if trimmed.is_empty() {
                        if !data_lines.is_empty() {
                            let joined = data_lines.join("\n");
                            data_lines.clear();
                            if let Ok(ev) = serde_json::from_str::<SequencedDockEvent>(&joined) {
                                if ev.seq > after_seq {
                                    after_seq = ev.seq;
                                    on_event(&ev);
                                    if ev.event.is_terminal() {
                                        return Ok(Some(ev.event));
                                    }
                                }
                            }
                        }
                    } else if let Some(rest) = trimmed.strip_prefix("data:") {
                        data_lines.push(rest.trim_start().to_string());
                    }
                }
                Err(e)
                    if e.kind() == io::ErrorKind::WouldBlock
                        || e.kind() == io::ErrorKind::TimedOut =>
                {
                    continue;
                }
                Err(e) => {
                    reconnect_attempts += 1;
                    if reconnect_attempts > 3 {
                        return Err(e);
                    }
                    break;
                }
            }
        }

        if eof_hit {
            reconnect_attempts += 1;
            if reconnect_attempts > 3 {
                return Ok(None);
            }
            std::thread::sleep(Duration::from_millis(300));
        }
    }
}

fn extract_http_error_message(val: &Value, status: u16) -> String {
    if let Some(msg) = val.pointer("/error/message").and_then(Value::as_str) {
        return format!("HTTP {status}: {msg}");
    }
    if let Some(msg) = val.get("error").and_then(Value::as_str) {
        return format!("HTTP {status}: {msg}");
    }
    format!("HTTP {status}: {val}")
}

fn url_encode(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(b as char);
            }
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}
