use serde::{Deserialize, Serialize};
use std::env;
use std::fs;
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use tempfile::NamedTempFile;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DaemonRecord {
    #[serde(default = "default_v")]
    pub v: u32,
    pub pid: u32,
    #[serde(default = "default_host")]
    pub host: String,
    pub port: u16,
    pub token: String,
    #[serde(default = "default_proto")]
    pub protocol_version: String,
    #[serde(default)]
    pub started_at: String,
    #[serde(default)]
    pub started_at_ms: u64,
    #[serde(default = "default_version")]
    pub version: String,
    #[serde(default)]
    pub extension_connected: bool,
}

fn default_v() -> u32 {
    1
}

fn default_host() -> String {
    "127.0.0.1".to_string()
}

fn default_proto() -> String {
    super::MCP_PROTOCOL_VERSION.to_string()
}

fn default_version() -> String {
    crate::rpc::HOST_VERSION.to_string()
}

/// Resolves `~/.gcb` (or `GCB_STATE_DIR` override for isolated parallel tests).
pub fn gcb_state_dir() -> io::Result<PathBuf> {
    if let Ok(override_dir) = env::var("GCB_STATE_DIR") {
        let trimmed = override_dir.trim();
        if !trimmed.is_empty() {
            let dir = PathBuf::from(trimmed);
            ensure_secure_dir(&dir)?;
            return Ok(dir);
        }
    }
    let home = env::var("USERPROFILE")
        .or_else(|_| env::var("HOME"))
        .map_err(|_| io::Error::new(io::ErrorKind::NotFound, "HOME/USERPROFILE not set"))?;
    let dir = PathBuf::from(home).join(".gcb");
    ensure_secure_dir(&dir)?;
    Ok(dir)
}

pub fn daemon_json_path() -> io::Result<PathBuf> {
    if let Ok(explicit_file) = env::var("GCB_DAEMON_JSON") {
        let trimmed = explicit_file.trim();
        if !trimmed.is_empty() {
            let path = PathBuf::from(trimmed);
            if let Some(parent) = path.parent().filter(|p| !p.as_os_str().is_empty()) {
                ensure_secure_dir(parent)?;
            }
            return Ok(path);
        }
    }
    Ok(gcb_state_dir()?.join("daemon.json"))
}

pub fn daemon_json_path_in(state_dir: &Path) -> PathBuf {
    state_dir.join("daemon.json")
}

/// Atomically writes `daemon.json` with restrictive owner-only permissions (`0600` on Unix).
/// Cleans up any stale record belonging to a dead PID before persisting.
pub fn write_daemon_record(record: &DaemonRecord) -> io::Result<PathBuf> {
    let target = daemon_json_path()?;
    write_daemon_record_at(&target, record)?;
    Ok(target)
}

pub fn write_daemon_record_at(target: &Path, record: &DaemonRecord) -> io::Result<()> {
    let parent = target
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    ensure_secure_dir(parent)?;

    // Clean stale PID file if present
    if target.exists() {
        if let Ok(old) = read_daemon_record_at(target) {
            if old.pid != record.pid && !is_pid_alive(old.pid) {
                let _ = fs::remove_file(target);
            }
        }
    }

    let payload = serde_json::to_vec_pretty(record)
        .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))?;

    let mut tmp = NamedTempFile::new_in(parent)?;
    tmp.write_all(&payload)?;
    let _ = tmp.as_file().sync_data();

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(tmp.path(), fs::Permissions::from_mode(0o600));
    }

    crate::filesystem::persist_temp_file_atomic(tmp, target)
        .map_err(|e| io::Error::new(e.error.kind(), e.error))?;

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(target, fs::Permissions::from_mode(0o600));
    }

    Ok(())
}

pub fn read_daemon_record() -> io::Result<DaemonRecord> {
    let target = daemon_json_path()?;
    read_daemon_record_at(&target)
}

pub fn read_daemon_record_at(target: &Path) -> io::Result<DaemonRecord> {
    let raw = fs::read_to_string(target)?;
    let record: DaemonRecord =
        serde_json::from_str(&raw).map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))?;
    if record.pid > 0 && !is_pid_alive(record.pid) {
        let _ = fs::remove_file(target);
        return Err(io::Error::new(
            io::ErrorKind::ConnectionRefused,
            format!("stale daemon.json from exited PID {}", record.pid),
        ));
    }
    Ok(record)
}

/// Removes `daemon.json` only if it belongs to `expected_pid` (or unconditionally if `expected_pid == None`).
pub fn remove_daemon_record(expected_pid: Option<u32>) {
    if let Ok(target) = daemon_json_path() {
        remove_daemon_record_at(&target, expected_pid);
    }
}

pub fn remove_daemon_record_at(target: &Path, expected_pid: Option<u32>) {
    if !target.exists() {
        return;
    }
    if let Some(pid) = expected_pid {
        if let Ok(raw) = fs::read_to_string(target) {
            if let Ok(rec) = serde_json::from_str::<DaemonRecord>(&raw) {
                if rec.pid != pid && is_pid_alive(rec.pid) {
                    return;
                }
            }
        }
    }
    let _ = fs::remove_file(target);
}

pub fn is_pid_alive(pid: u32) -> bool {
    if pid == 0 {
        return false;
    }
    if pid == std::process::id() {
        return true;
    }
    #[cfg(unix)]
    {
        // `kill(pid, 0)` checks process existence; EPERM also means the PID exists.
        let rc = unsafe { libc::kill(pid as libc::pid_t, 0) };
        if rc == 0 {
            return true;
        }
        let err = io::Error::last_os_error();
        err.raw_os_error() == Some(libc::EPERM)
    }
    #[cfg(windows)]
    {
        use windows_sys::Win32::Foundation::{CloseHandle, STILL_ACTIVE};
        use windows_sys::Win32::System::Threading::{
            GetExitCodeProcess, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
        };
        unsafe {
            let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
            if handle.is_null() {
                return false;
            }
            let mut code: u32 = 0;
            let ok = GetExitCodeProcess(handle, &mut code);
            CloseHandle(handle);
            ok != 0 && code == (STILL_ACTIVE as u32)
        }
    }
}

fn ensure_secure_dir(dir: &Path) -> io::Result<()> {
    if !dir.exists() {
        fs::create_dir_all(dir)?;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(dir, fs::Permissions::from_mode(0o700));
    }
    Ok(())
}

pub fn format_iso_utc_approx(epoch_ms: u64) -> String {
    let secs = epoch_ms / 1000;
    format!("{secs}s-unix")
}
