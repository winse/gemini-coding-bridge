use crate::error::{HostError, HostResult};
use std::env;
use std::path::Path;
use std::sync::Mutex;

#[cfg(unix)]
use std::process::Command;

static AUTH_DIALOG_MUTEX: Mutex<()> = Mutex::new(());

fn prompt_disabled_by_env() -> bool {
    env::var("GCB_AUTO_PROMPT_AUTHORIZE")
        .ok()
        .map(|v| {
            let t = v.trim().to_ascii_lowercase();
            matches!(t.as_str(), "0" | "false" | "no" | "off" | "never")
        })
        .unwrap_or(false)
}

/// Synchronous variant of [`prompt_authorize_workspace_on_demand`] for blocking callers
/// such as offline `gcb-host mcp-stdio` local filesystem tool execution.
pub fn prompt_authorize_workspace_on_demand_sync(
    requested_dir: &Path,
    caller_agent: Option<&str>,
) -> HostResult<bool> {
    if let Ok(decision) = env::var("GCB_TEST_AUTO_AUTHORIZE_DECISION") {
        let norm = decision.trim().to_ascii_lowercase();
        if matches!(norm.as_str(), "allow" | "yes" | "1" | "true") {
            return Ok(true);
        }
        if matches!(norm.as_str(), "deny" | "no" | "0" | "false" | "cancel") {
            return Ok(false);
        }
    }

    if prompt_disabled_by_env() {
        return Ok(false);
    }

    let caller_label = caller_agent
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("External Agent");
    let _guard = AUTH_DIALOG_MUTEX.lock().unwrap_or_else(|e| e.into_inner());
    show_os_authorization_dialog(requested_dir, caller_label)
}

/// Prompts the desktop user interactively when an external Agent (or loopback `/mcp` caller)
/// accesses a project directory that is not yet in `WorkspaceRegistry`.
///
/// - Respects `GCB_TEST_AUTO_AUTHORIZE_DECISION=allow|deny` for deterministic automated tests.
/// - Respects `GCB_AUTO_PROMPT_AUTHORIZE=0` to disable GUI prompts in headless servers.
/// - Serializes concurrent popups so parallel subagent dispatches to the same folder don't spam dialogs.
pub async fn prompt_authorize_workspace_on_demand(
    requested_dir: &Path,
    caller_agent: Option<&str>,
) -> HostResult<bool> {
    if let Ok(decision) = env::var("GCB_TEST_AUTO_AUTHORIZE_DECISION") {
        let norm = decision.trim().to_ascii_lowercase();
        if matches!(norm.as_str(), "allow" | "yes" | "1" | "true") {
            return Ok(true);
        }
        if matches!(norm.as_str(), "deny" | "no" | "0" | "false" | "cancel") {
            return Ok(false);
        }
    }

    if prompt_disabled_by_env() {
        return Ok(false);
    }

    let dir_buf = requested_dir.to_path_buf();
    let caller_label = caller_agent
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("External Agent")
        .to_string();

    tokio::task::spawn_blocking(move || {
        let _guard = AUTH_DIALOG_MUTEX.lock().unwrap_or_else(|e| e.into_inner());
        show_os_authorization_dialog(&dir_buf, &caller_label)
    })
    .await
    .map_err(|e| HostError::permission_denied(format!("Authorization prompt task panicked: {e}")))?
}

fn show_os_authorization_dialog(dir: &Path, caller: &str) -> HostResult<bool> {
    let dir_display = dir.display().to_string();
    let title = "Gemini Coding Bridge — 授权项目目录";
    let body = format!(
        "检测到「{caller}」正在请求访问尚未授权的本地项目目录：\n\n{dir_display}\n\n是否立即将该目录（含子目录收窄派发权限）加入 Gemini Coding Bridge 授权工作区并继续执行？\n（授权后将允许在任务范围内读写该目录代码并与网页端 Gemini / AI Studio 交互，敏感密钥文件仍受硬策略保护）"
    );

    #[cfg(windows)]
    {
        use std::ptr;
        use windows_sys::Win32::UI::WindowsAndMessaging::{
            MessageBoxW, IDYES, MB_DEFBUTTON1, MB_ICONQUESTION, MB_SETFOREGROUND, MB_TOPMOST,
            MB_YESNO,
        };

        let wide_title: Vec<u16> = title
            .encode_utf16()
            .filter(|&u| u != 0)
            .chain(std::iter::once(0))
            .collect();
        let wide_body: Vec<u16> = body
            .encode_utf16()
            .filter(|&u| u != 0)
            .chain(std::iter::once(0))
            .collect();

        let flags = MB_YESNO | MB_ICONQUESTION | MB_DEFBUTTON1 | MB_SETFOREGROUND | MB_TOPMOST;
        let choice = unsafe {
            MessageBoxW(
                ptr::null_mut(),
                wide_body.as_ptr(),
                wide_title.as_ptr(),
                flags,
            )
        };
        return Ok(choice == IDYES);
    }

    #[cfg(target_os = "macos")]
    {
        let escaped_body = body.replace('\\', "\\\\").replace('"', "\\\"");
        let escaped_title = title.replace('\\', "\\\\").replace('"', "\\\"");
        let script = format!(
            "display dialog \"{escaped_body}\" with title \"{escaped_title}\" buttons {{\"拒绝\", \"授权并加入\"}} default button \"授权并加入\" with icon caution"
        );
        if let Ok(status) = Command::new("osascript").args(["-e", &script]).status() {
            return Ok(status.success());
        }
        return Ok(false);
    }

    #[cfg(all(unix, not(target_os = "macos")))]
    {
        // Only attempt GUI dialogs on Linux/BSD when a graphical session (`DISPLAY` or `WAYLAND_DISPLAY`) is present.
        let has_gui = env::var("DISPLAY")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .is_some()
            || env::var("WAYLAND_DISPLAY")
                .ok()
                .filter(|s| !s.trim().is_empty())
                .is_some();
        if !has_gui {
            return Ok(false);
        }

        if let Ok(status) = Command::new("zenity")
            .args([
                "--question",
                "--title",
                title,
                "--text",
                &body,
                "--ok-label=授权并加入",
                "--cancel-label=拒绝",
                "--no-markup",
                "--width=520",
            ])
            .status()
        {
            return Ok(status.success());
        }

        if let Ok(status) = Command::new("kdialog")
            .args(["--title", title, "--yesno", &body])
            .status()
        {
            return Ok(status.success());
        }

        Ok(false)
    }
}
