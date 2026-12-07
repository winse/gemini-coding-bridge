use crate::error::{HostError, HostResult};
use crate::mcp::config::{expand_env_placeholders, McpServerConfig};
use crate::policy::redact_secrets;
use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::path::Path;
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::Command;
use tokio::sync::{mpsc, oneshot, Mutex};

const STDERR_TAIL_MAX_LINES: usize = 50;
const MCP_STDIO_ALLOWED_BASE_ENV: &[&str] = &[
    "PATH",
    "PATHEXT",
    "SYSTEMROOT",
    "SYSTEMDRIVE",
    "WINDIR",
    "COMSPEC",
    "TEMP",
    "TMP",
    "TMPDIR",
    "HOME",
    "USERPROFILE",
    "APPDATA",
    "LOCALAPPDATA",
    "PROGRAMFILES",
    "PROGRAMFILES(X86)",
    "NODE_PATH",
    "NPM_CONFIG_CACHE",
    "PNPM_HOME",
    "NVM_BIN",
    "CARGO_HOME",
    "RUSTUP_HOME",
    "UV_CACHE_DIR",
    "PYTHONPATH",
    "LANG",
    "LC_ALL",
];

#[derive(Debug, Clone)]
pub enum McpRpcError {
    JsonRpc { code: i64, message: String },
    Transport(String),
    Timeout(u64),
}

impl McpRpcError {
    pub fn into_host_error(self) -> HostError {
        match self {
            McpRpcError::JsonRpc { code: -32602, message } => {
                HostError::invalid_args(format!("MCP InvalidParams (-32602): {message}"))
            }
            McpRpcError::JsonRpc { code: -32601, message } => {
                HostError::tool_not_found(format!("MCP MethodNotFound (-32601): {message}"))
            }
            McpRpcError::JsonRpc { code, message } => {
                HostError::invalid_protocol(format!("MCP JSON-RPC error ({code}): {message}"))
            }
            McpRpcError::Transport(msg) => {
                HostError::new(crate::error::ErrorCode::HostUnavailable, msg, true)
            }
            McpRpcError::Timeout(ms) => {
                HostError::timeout(format!("MCP server request timed out after {ms}ms"))
            }
        }
    }
}

pub struct StdioMcpConnection {
    server_id: String,
    writer_tx: mpsc::Sender<String>,
    pending: Arc<Mutex<HashMap<u64, oneshot::Sender<Result<Value, McpRpcError>>>>>,
    next_id: AtomicU64,
    stderr_lines: Arc<StdMutex<VecDeque<String>>>,
    pid: Option<u32>,
    #[cfg(windows)]
    win_job: Option<WinMcpJobHandle>,
}

impl StdioMcpConnection {
    pub async fn connect(
        server_id: &str,
        cfg: &McpServerConfig,
        working_dir: Option<&Path>,
    ) -> Result<(Self, Vec<Value>), McpRpcError> {
        let raw_cmd = cfg
            .command
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| McpRpcError::Transport(format!("MCP server '{server_id}' missing 'command'")))?;

        let expanded_cmd = expand_env_placeholders(raw_cmd, |k| std::env::var(k).ok());
        let expanded_args: Vec<String> = cfg
            .args
            .iter()
            .map(|a| expand_env_placeholders(a, |k| std::env::var(k).ok()))
            .collect();

        let mut cmd = build_mcp_stdio_command(&expanded_cmd, &expanded_args);
        if let Some(cwd) = working_dir {
            if cwd.is_dir() {
                cmd.current_dir(cwd);
            }
        }

        cmd.stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .env_clear();

        for (k, v) in std::env::vars() {
            if MCP_STDIO_ALLOWED_BASE_ENV.contains(&k.to_ascii_uppercase().as_str()) {
                cmd.env(k, v);
            }
        }
        for (k, v) in &cfg.env {
            let val = expand_env_placeholders(v, |var| std::env::var(var).ok());
            cmd.env(k, val);
        }

        #[cfg(unix)]
        {
            cmd.process_group(0);
        }

        #[cfg(windows)]
        let win_job = Some(WinMcpJobHandle::create().map_err(McpRpcError::Transport)?);

        let mut child = cmd.spawn().map_err(|e| {
            McpRpcError::Transport(format!("Failed spawning MCP server '{server_id}' ({expanded_cmd}): {e}"))
        })?;

        let pid = child.id();

        #[cfg(windows)]
        if let Some(ref job) = win_job {
            if let Err(err) = job.assign_child(&child) {
                let _ = child.start_kill();
                return Err(McpRpcError::Transport(err));
            }
        }

        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| McpRpcError::Transport("Missing child stdin".to_string()))?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| McpRpcError::Transport("Missing child stdout".to_string()))?;
        let stderr = child
            .stderr
            .take()
            .ok_or_else(|| McpRpcError::Transport("Missing child stderr".to_string()))?;

        let (writer_tx, mut writer_rx) = mpsc::channel::<String>(64);
        tokio::spawn(async move {
            let mut stdin = stdin;
            while let Some(mut line) = writer_rx.recv().await {
                if !line.ends_with('\n') {
                    line.push('\n');
                }
                if stdin.write_all(line.as_bytes()).await.is_err() {
                    break;
                }
                if stdin.flush().await.is_err() {
                    break;
                }
            }
        });

        let stderr_lines = Arc::new(StdMutex::new(VecDeque::with_capacity(STDERR_TAIL_MAX_LINES)));
        let stderr_clone = Arc::clone(&stderr_lines);
        tokio::spawn(async move {
            let mut lines = BufReader::new(stderr).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                let (clean, _) = redact_secrets(&line);
                let mut guard = stderr_clone.lock().unwrap();
                if guard.len() >= STDERR_TAIL_MAX_LINES {
                    guard.pop_front();
                }
                guard.push_back(clean);
            }
        });

        let pending: Arc<Mutex<HashMap<u64, oneshot::Sender<Result<Value, McpRpcError>>>>> =
            Arc::new(Mutex::new(HashMap::new()));
        let pending_reader = Arc::clone(&pending);
        let server_label = server_id.to_string();

        tokio::spawn(async move {
            let mut lines = BufReader::new(stdout).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                let trimmed = line.trim();
                if trimmed.is_empty() || !trimmed.starts_with('{') {
                    continue;
                }
                let Ok(msg) = serde_json::from_str::<Value>(trimmed) else {
                    continue;
                };
                let Some(id_num) = msg.get("id").and_then(|v| v.as_u64()) else {
                    continue;
                };
                let tx = pending_reader.lock().await.remove(&id_num);
                if let Some(tx) = tx {
                    if let Some(err_obj) = msg.get("error") {
                        let code = err_obj.get("code").and_then(|c| c.as_i64()).unwrap_or(-32603);
                        let message = err_obj
                            .get("message")
                            .and_then(|m| m.as_str())
                            .unwrap_or("MCP RPC error")
                            .to_string();
                        let _ = tx.send(Err(McpRpcError::JsonRpc { code, message }));
                    } else {
                        let result = msg.get("result").cloned().unwrap_or_else(|| json!({}));
                        let _ = tx.send(Ok(result));
                    }
                }
            }
            let mut map = pending_reader.lock().await;
            for (_, tx) in map.drain() {
                let _ = tx.send(Err(McpRpcError::Transport(format!(
                    "MCP stdio server '{server_label}' exited unexpectedly"
                ))));
            }
            let _ = child.wait().await;
        });

        let conn = Self {
            server_id: server_id.to_string(),
            writer_tx,
            pending,
            next_id: AtomicU64::new(1),
            stderr_lines,
            pid,
            #[cfg(windows)]
            win_job,
        };

        let timeout_ms = cfg.timeout_ms.clamp(1_000, 120_000);
        let _init_res = conn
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

        let _ = conn
            .notify("notifications/initialized", json!({}))
            .await;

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

    pub fn stderr_tail(&self) -> Vec<String> {
        self.stderr_lines.lock().unwrap().iter().cloned().collect()
    }

    pub async fn request(
        &self,
        method: &str,
        params: Value,
        timeout_ms: u64,
    ) -> Result<Value, McpRpcError> {
        let id = self.next_id.fetch_add(1, Ordering::SeqCst);
        let (tx, rx) = oneshot::channel();
        self.pending.lock().await.insert(id, tx);

        let payload = json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params
        })
        .to_string();

        if self.writer_tx.send(payload).await.is_err() {
            self.pending.lock().await.remove(&id);
            let tail = self.stderr_tail();
            let detail = tail.last().cloned().unwrap_or_default();
            return Err(McpRpcError::Transport(format!(
                "MCP stdio pipe closed for '{}'{}",
                self.server_id,
                if detail.is_empty() {
                    String::new()
                } else {
                    format!(": {detail}")
                }
            )));
        }

        match tokio::time::timeout(Duration::from_millis(timeout_ms), rx).await {
            Ok(Ok(res)) => res,
            Ok(Err(_)) => Err(McpRpcError::Transport(format!(
                "MCP stdio response channel dropped for '{}'",
                self.server_id
            ))),
            Err(_) => {
                self.pending.lock().await.remove(&id);
                Err(McpRpcError::Timeout(timeout_ms))
            }
        }
    }

    pub async fn notify(&self, method: &str, params: Value) -> HostResult<()> {
        let payload = json!({
            "jsonrpc": "2.0",
            "method": method,
            "params": params
        })
        .to_string();
        let _ = self.writer_tx.send(payload).await;
        Ok(())
    }

    pub fn shutdown(&self) {
        #[cfg(windows)]
        {
            if let Some(ref job) = self.win_job {
                job.terminate();
            }
        }
        #[cfg(unix)]
        {
            if let Some(pid) = self.pid {
                unsafe {
                    let _ = libc::kill(-(pid as i32), libc::SIGKILL);
                }
            }
        }
    }
}

impl Drop for StdioMcpConnection {
    fn drop(&mut self) {
        self.shutdown();
    }
}

fn build_mcp_stdio_command(program: &str, args: &[String]) -> Command {
    #[cfg(windows)]
    {
        let lower = program.to_ascii_lowercase();
        if matches!(lower.as_str(), "npx" | "npm" | "pnpm" | "yarn") || lower.ends_with(".cmd") || lower.ends_with(".bat") {
            let mut c = Command::new("cmd.exe");
            c.arg("/C").arg(program);
            c.args(args);
            return c;
        }
    }
    let mut c = Command::new(program);
    c.args(args);
    c
}

#[cfg(windows)]
struct WinMcpJobHandle(windows_sys::Win32::Foundation::HANDLE);

#[cfg(windows)]
unsafe impl Send for WinMcpJobHandle {}
#[cfg(windows)]
unsafe impl Sync for WinMcpJobHandle {}

#[cfg(windows)]
impl WinMcpJobHandle {
    fn create() -> Result<Self, String> {
        use windows_sys::Win32::System::JobObjects::{
            CreateJobObjectW, JobObjectExtendedLimitInformation, SetInformationJobObject,
            JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        };
        unsafe {
            let handle = CreateJobObjectW(std::ptr::null(), std::ptr::null());
            if handle.is_null() {
                return Err("Failed creating Windows Job Object for MCP server".to_string());
            }
            let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
            info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            let ok = SetInformationJobObject(
                handle,
                JobObjectExtendedLimitInformation,
                &info as *const _ as *const _,
                std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            );
            if ok == 0 {
                windows_sys::Win32::Foundation::CloseHandle(handle);
                return Err("Failed configuring JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE".to_string());
            }
            Ok(Self(handle))
        }
    }

    fn assign_child(&self, child: &tokio::process::Child) -> Result<(), String> {
        use windows_sys::Win32::System::JobObjects::AssignProcessToJobObject;
        let Some(raw) = child.raw_handle() else {
            return Err("Missing MCP child process handle".to_string());
        };
        unsafe {
            if AssignProcessToJobObject(self.0, raw as _) == 0 {
                return Err("Failed associating MCP child process with Windows Job Object".to_string());
            }
        }
        Ok(())
    }

    fn terminate(&self) {
        use windows_sys::Win32::System::JobObjects::TerminateJobObject;
        unsafe {
            let _ = TerminateJobObject(self.0, 1);
        }
    }
}

#[cfg(windows)]
impl Drop for WinMcpJobHandle {
    fn drop(&mut self) {
        unsafe {
            if !self.0.is_null() {
                windows_sys::Win32::Foundation::CloseHandle(self.0);
            }
        }
    }
}
