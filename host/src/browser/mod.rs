use crate::error::{ErrorCode, HostError, HostResult};
use crate::filesystem::safe_path::resolve_workspace_path;
use crate::policy::PermissionMode;
use crate::transport::{HostCommandFrame, OutboundNativeFrame, MAX_FRAME_BYTES};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::fs;
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::{mpsc, oneshot};
use uuid::Uuid;

pub const DEFAULT_BROWSER_CMD_TIMEOUT_MS: u64 = 45_000;
pub const MAX_SCREENSHOT_SAVE_BYTES: usize = 16 * 1024 * 1024;

struct BrowserCoordinatorInner {
    outbound_tx: Option<mpsc::UnboundedSender<OutboundNativeFrame>>,
    enabled: bool,
    waiters: HashMap<String, oneshot::Sender<Value>>,
}

#[derive(Clone)]
pub struct BrowserCoordinator {
    inner: Arc<Mutex<BrowserCoordinatorInner>>,
}

impl Default for BrowserCoordinator {
    fn default() -> Self {
        Self::new()
    }
}

impl BrowserCoordinator {
    pub fn new() -> Self {
        Self {
            inner: Arc::new(Mutex::new(BrowserCoordinatorInner {
                outbound_tx: None,
                enabled: true,
                waiters: HashMap::new(),
            })),
        }
    }

    pub fn attach_outbound_sender(&self, tx: mpsc::UnboundedSender<OutboundNativeFrame>) {
        self.inner.lock().unwrap().outbound_tx = Some(tx);
    }

    pub fn detach_outbound_sender(&self) {
        let mut guard = self.inner.lock().unwrap();
        guard.outbound_tx = None;
        for (_, tx) in guard.waiters.drain() {
            let _ = tx.send(json!({
                "ok": false,
                "error": {
                    "code": "HOST_UNAVAILABLE",
                    "message": "Chrome extension disconnected while executing browser tool"
                }
            }));
        }
    }

    pub fn set_enabled(&self, enabled: bool) {
        self.inner.lock().unwrap().enabled = enabled;
    }

    pub fn is_extension_connected(&self) -> bool {
        let guard = self.inner.lock().unwrap();
        guard.enabled && guard.outbound_tx.as_ref().is_some_and(|tx| !tx.is_closed())
    }

    fn send_host_command(&self, method: &str, params: Value) -> HostResult<String> {
        {
            let guard = self.inner.lock().unwrap();
            if !guard.enabled {
                return Err(HostError::new(
                    ErrorCode::PlatformBlocked,
                    "Browser webpage debugging & control (CDP) is disabled by default; enable it in the GCB extension settings when needed.",
                    false,
                ));
            }
        }
        let cmd_id = format!("browser-cmd-{}", Uuid::new_v4());
        let frame = HostCommandFrame::new(cmd_id.clone(), method, params);
        let encoded_len = serde_json::to_vec(&frame)
            .map_err(|e| HostError::invalid_protocol(format!("Browser frame encode error: {e}")))?
            .len();
        if encoded_len > MAX_FRAME_BYTES {
            return Err(HostError::output_limit(format!(
                "Browser control frame '{}' ({encoded_len} bytes) exceeds {} KiB ADR-05 limit",
                method,
                MAX_FRAME_BYTES / 1024
            )));
        }
        let tx = self
            .inner
            .lock()
            .unwrap()
            .outbound_tx
            .clone()
            .ok_or_else(|| {
                HostError::new(
                    ErrorCode::HostUnavailable,
                    "Chrome extension is not connected to gcb-host; open Chrome with the GCB extension loaded",
                    true,
                )
            })?;
        tx.send(OutboundNativeFrame::Command(frame)).map_err(|_| {
            HostError::new(
                ErrorCode::HostUnavailable,
                "Failed sending browser command: Chrome extension channel closed",
                true,
            )
        })?;
        Ok(cmd_id)
    }

    /// Receives an asynchronous result callback (`browser.result`) from the Chrome extension.
    pub fn handle_extension_result(&self, params: &Value) -> HostResult<Value> {
        let request_id = params
            .get("requestId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| HostError::invalid_args("browser.result requires 'requestId'"))?;

        let payload = params.get("result").cloned().unwrap_or_else(|| params.clone());
        let waiter = self.inner.lock().unwrap().waiters.remove(request_id);
        if let Some(tx) = waiter {
            let _ = tx.send(payload);
            Ok(json!({ "ok": true, "matched": true }))
        } else {
            Ok(json!({ "ok": true, "matched": false }))
        }
    }

    async fn invoke_extension(
        &self,
        method: &str,
        args: &Value,
        timeout_ms: u64,
    ) -> HostResult<Value> {
        let request_id = format!("br-{}", Uuid::new_v4());
        let (tx, rx) = oneshot::channel::<Value>();
        self.inner
            .lock()
            .unwrap()
            .waiters
            .insert(request_id.clone(), tx);

        let params = json!({
            "requestId": request_id,
            "args": args,
        });
        if let Err(err) = self.send_host_command(method, params) {
            self.inner.lock().unwrap().waiters.remove(&request_id);
            return Err(err);
        }

        let effective_timeout = timeout_ms.clamp(2_000, 120_000);
        let raw = match tokio::time::timeout(Duration::from_millis(effective_timeout), rx).await {
            Ok(Ok(val)) => val,
            Ok(Err(_)) => {
                self.inner.lock().unwrap().waiters.remove(&request_id);
                return Err(HostError::new(
                    ErrorCode::HostUnavailable,
                    format!("Browser command '{method}' cancelled before extension replied"),
                    true,
                ));
            }
            Err(_) => {
                self.inner.lock().unwrap().waiters.remove(&request_id);
                return Err(HostError::timeout(format!(
                    "Timed out after {effective_timeout}ms waiting for '{method}' result from Chrome extension"
                )));
            }
        };

        if raw.get("ok") == Some(&Value::Bool(false)) {
            if let Some(err_obj) = raw.get("error").and_then(Value::as_object) {
                let code = err_obj
                    .get("code")
                    .and_then(Value::as_str)
                    .map(parse_error_code)
                    .unwrap_or(ErrorCode::PlatformBlocked);
                let msg = err_obj
                    .get("message")
                    .and_then(Value::as_str)
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or("Browser tool execution failed");
                let retryable = err_obj
                    .get("retryable")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                let mut herr = HostError::new(code, msg, retryable);
                if let Some(details) = err_obj.get("details") {
                    herr = herr.with_details(details.clone());
                }
                return Err(herr);
            }
        }
        Ok(raw)
    }

    pub async fn execute_tool(
        &self,
        tool_name: &str,
        args: &Value,
        workspace_root: Option<&Path>,
    ) -> HostResult<Value> {
        let (method, timeout_ms) = match tool_name {
            "browser_list_tabs" => ("browser.list_tabs", 15_000),
            "browser_screenshot" => ("browser.screenshot", DEFAULT_BROWSER_CMD_TIMEOUT_MS),
            "browser_read_page" => ("browser.read_page", 30_000),
            "browser_act" => ("browser.act", DEFAULT_BROWSER_CMD_TIMEOUT_MS),
            "browser_eval" => ("browser.eval", 30_000),
            _ => {
                return Err(HostError::tool_not_found(format!(
                    "Unknown browser tool '{tool_name}'"
                )));
            }
        };

        let save_path_arg = if tool_name == "browser_screenshot" {
            args.get("savePath")
                .or_else(|| args.get("save_path"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
        } else {
            None
        };

        // Pre-validate `savePath` against workspace security boundaries BEFORE taking a screenshot
        let resolved_save = if let Some(rel) = save_path_arg {
            let root = workspace_root.ok_or_else(|| {
                HostError::invalid_args(
                    "browser_screenshot 'savePath' requires an authorized workspace (pass folder/workspace_dir or omit savePath)",
                )
            })?;
            let canonical_root = fs::canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
            Some(resolve_workspace_path(&canonical_root, rel, false, true, true)?)
        } else {
            None
        };

        let mut result = self.invoke_extension(method, args, timeout_ms).await?;

        if let Some(target) = resolved_save {
            if let Some(b64) = result
                .get("imageBase64")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            {
                let bytes = decode_base64_standard(b64)?;
                if bytes.len() > MAX_SCREENSHOT_SAVE_BYTES {
                    return Err(HostError::output_limit(format!(
                        "Screenshot binary ({} bytes) exceeds {} MiB save limit",
                        bytes.len(),
                        MAX_SCREENSHOT_SAVE_BYTES / (1024 * 1024)
                    )));
                }
                if let Some(parent) = target.absolute.parent() {
                    fs::create_dir_all(parent).map_err(|e| {
                        HostError::invalid_path(format!(
                            "Failed creating parent directory for screenshot '{}': {e}",
                            target.relative
                        ))
                    })?;
                }
                fs::write(&target.absolute, &bytes).map_err(|e| {
                    HostError::invalid_path(format!(
                        "Failed writing screenshot '{}': {e}",
                        target.relative
                    ))
                })?;
                if let Some(obj) = result.as_object_mut() {
                    obj.insert("savedPath".to_string(), json!(target.relative));
                    obj.insert("savedBytes".to_string(), json!(bytes.len()));
                }
            }
        }

        Ok(result)
    }
}

pub fn preview_browser_mutation(
    operation_id: &str,
    mode: PermissionMode,
    tool_name: &str,
    args: &Value,
) -> Value {
    let requires_approval =
        mode != PermissionMode::Agent || crate::policy::browser_requires_confirmation(tool_name, args);
    let mut risks = Vec::new();
    let summary = match tool_name {
        "browser_act" => {
            let action = args
                .get("action")
                .and_then(Value::as_str)
                .unwrap_or("unknown");
            let target = args
                .get("url")
                .and_then(Value::as_str)
                .or_else(|| args.get("urlMatch").and_then(Value::as_str))
                .or_else(|| args.get("selector").and_then(Value::as_str))
                .map(|s| format!(" ({s})"))
                .or_else(|| {
                    args.get("ref")
                        .and_then(Value::as_u64)
                        .map(|r| format!(" (元素 #{r})"))
                })
                .or_else(|| {
                    args.get("tabId")
                        .and_then(Value::as_i64)
                        .map(|id| format!(" (tab #{id})"))
                })
                .unwrap_or_default();
            risks.push("将在目标浏览器标签页执行真实用户交互（点击/输入/导航）".to_string());
            format!("操控浏览器页面：{action}{target}")
        }
        "browser_eval" => {
            let preview = args
                .get("expression")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim();
            let short: String = preview.chars().take(80).collect();
            risks.push("将在目标浏览器页面上下文中执行自定义 JavaScript 表达式".to_string());
            format!("在网页中执行调试脚本：{short}")
        }
        _ => format!("执行浏览器工具 {tool_name}"),
    };
    json!({
        "operationId": operation_id,
        "tool": tool_name,
        "requiresApproval": requires_approval,
        "summary": summary,
        "expectedHashes": [],
        "risks": risks
    })
}

fn parse_error_code(raw: &str) -> ErrorCode {
    match raw {
        "HOST_UNAVAILABLE" => ErrorCode::HostUnavailable,
        "INVALID_PROTOCOL" => ErrorCode::InvalidProtocol,
        "INVALID_PATH" => ErrorCode::InvalidPath,
        "SENSITIVE_FILE" => ErrorCode::SensitiveFile,
        "PERMISSION_DENIED" => ErrorCode::PermissionDenied,
        "APPROVAL_REQUIRED" => ErrorCode::ApprovalRequired,
        "USER_REJECTED" => ErrorCode::UserRejected,
        "TOOL_NOT_FOUND" => ErrorCode::ToolNotFound,
        "INVALID_ARGS" => ErrorCode::InvalidArgs,
        "TIMEOUT" => ErrorCode::Timeout,
        "OUTPUT_LIMIT" => ErrorCode::OutputLimit,
        "UNKNOWN_OUTCOME" => ErrorCode::UnknownOutcome,
        _ => ErrorCode::PlatformBlocked,
    }
}

/// Minimal, zero-dependency RFC 4648 base64 decoder (ignores ASCII whitespace).
pub fn decode_base64_standard(input: &str) -> HostResult<Vec<u8>> {
    let mut out = Vec::with_capacity((input.len() / 4) * 3);
    let mut buf = [0u8; 4];
    let mut buf_len = 0usize;
    let mut pad_count = 0usize;

    for byte in input.bytes() {
        if byte.is_ascii_whitespace() {
            continue;
        }
        if pad_count > 0 && byte != b'=' {
            return Err(HostError::invalid_args("Invalid base64 padding in screenshot payload"));
        }
        let val = match byte {
            b'A'..=b'Z' => byte - b'A',
            b'a'..=b'z' => byte - b'a' + 26,
            b'0'..=b'9' => byte - b'0' + 52,
            b'+' | b'-' => 62,
            b'/' | b'_' => 63,
            b'=' => {
                pad_count += 1;
                if pad_count > 2 {
                    return Err(HostError::invalid_args("Too many '=' padding bytes in base64"));
                }
                0
            }
            _ => {
                return Err(HostError::invalid_args(
                    "Unexpected non-base64 character in screenshot payload",
                ));
            }
        };
        buf[buf_len] = val;
        buf_len += 1;
        if buf_len == 4 {
            let triple = ((buf[0] as u32) << 18)
                | ((buf[1] as u32) << 12)
                | ((buf[2] as u32) << 6)
                | (buf[3] as u32);
            out.push(((triple >> 16) & 0xff) as u8);
            if pad_count < 2 {
                out.push(((triple >> 8) & 0xff) as u8);
            }
            if pad_count < 1 {
                out.push((triple & 0xff) as u8);
            }
            buf_len = 0;
            pad_count = 0;
        }
    }

    if buf_len != 0 {
        return Err(HostError::invalid_args("Truncated base64 screenshot payload"));
    }
    Ok(out)
}
