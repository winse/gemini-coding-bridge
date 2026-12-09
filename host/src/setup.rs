use crate::error::{HostError, HostResult};
use crate::workspace::{WorkspacePublicSummary, WorkspaceRegistry};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::fs;
use std::path::{Path, PathBuf};

pub const HOST_MANIFEST_FILENAME: &str = "com.geminicoding.bridge.json";
pub const HOST_NAME: &str = "com.geminicoding.bridge";
pub const WINDOWS_HKCU_REG_KEY: &str =
    r"HKCU\Software\Google\Chrome\NativeMessagingHosts\com.geminicoding.bridge";

#[derive(Debug, Clone)]
pub struct RegisterOptions {
    pub extension_id: String,
    pub install_dir: PathBuf,
    pub data_dir: PathBuf,
    pub host_exe_path: Option<PathBuf>,
    pub initial_workspace: Option<PathBuf>,
    pub allow_send_to_gemini: bool,
}

#[derive(Debug, Clone)]
pub struct BindOptions {
    pub extension_id: String,
    pub install_dir: PathBuf,
    pub data_dir: PathBuf,
    pub source_host_exe: PathBuf,
    pub copy_host_to_install_dir: bool,
    pub initial_workspace: Option<PathBuf>,
    pub allow_send_to_gemini: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetupReport {
    pub ok: bool,
    pub host_name: String,
    pub extension_id: String,
    pub host_exe_path: String,
    pub manifest_path: String,
    pub registry_key: String,
    pub registry_written: bool,
    pub initial_workspace_id: Option<String>,
    pub initial_workspace_name: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DoctorReport {
    pub healthy: bool,
    pub manifest_exists: bool,
    pub manifest_valid: bool,
    pub host_exe_exists: bool,
    pub registry_configured: bool,
    pub authorized_workspaces: usize,
    pub issues: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BindReport {
    pub setup: SetupReport,
    pub doctor: DoctorReport,
    pub host_copied: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SetupSnapshot {
    pub install_dir: String,
    pub manifest_path: String,
    pub extension_id: Option<String>,
    pub host_exe_path: Option<String>,
    pub doctor: DoctorReport,
    pub workspaces: Vec<WorkspacePublicSummary>,
}

/// Enforces strict 32-character lowercase Chrome Extension ID `[a-p]{32}`; forbids wildcards (SPEC 4.2).
pub fn validate_extension_id(ext_id: &str) -> HostResult<String> {
    let trimmed = ext_id.trim();
    if trimmed.len() != 32 || !trimmed.bytes().all(|b| (b'a'..=b'p').contains(&b)) {
        return Err(HostError::invalid_args(format!(
            "Invalid Chrome Extension ID '{trimmed}': expected exact 32 lowercase letters [a-p] (wildcards forbidden)"
        )));
    }
    Ok(trimmed.to_string())
}

pub fn build_native_host_manifest(host_exe_path: &Path, extension_id: &str) -> HostResult<Value> {
    let valid_id = validate_extension_id(extension_id)?;
    Ok(json!({
        "name": HOST_NAME,
        "description": "Gemini Coding Bridge local host",
        "path": host_exe_path.to_string_lossy(),
        "type": "stdio",
        "allowed_origins": [
            format!("chrome-extension://{valid_id}/")
        ]
    }))
}

/// Strips Windows extended-length path prefix (`\\?\`) so Chrome Native Messaging manifest paths remain clean.
fn normalize_manifest_exe_path(path: &Path) -> PathBuf {
    let resolved = fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    #[cfg(windows)]
    {
        let s = resolved.to_string_lossy();
        if let Some(stripped) = s.strip_prefix(r"\\?\UNC\") {
            return PathBuf::from(format!(r"\\{stripped}"));
        }
        if let Some(stripped) = s.strip_prefix(r"\\?\") {
            return PathBuf::from(stripped);
        }
    }
    resolved
}

fn sha256_file(path: &Path) -> Option<[u8; 32]> {
    let bytes = fs::read(path).ok()?;
    let mut hasher = Sha256::new();
    hasher.update(&bytes);
    Some(hasher.finalize().into())
}

fn same_path(a: &Path, b: &Path) -> bool {
    let na = normalize_manifest_exe_path(a);
    let nb = normalize_manifest_exe_path(b);
    #[cfg(windows)]
    {
        na.to_string_lossy()
            .eq_ignore_ascii_case(&nb.to_string_lossy())
    }
    #[cfg(not(windows))]
    {
        na == nb
    }
}

/// Copies `source_exe` into `install_dir/gcb-host(.exe)` when requested.
/// Skips copying if source and destination are identical paths or have identical SHA-256 digests.
pub fn deploy_host_executable(source_exe: &Path, install_dir: &Path) -> HostResult<(PathBuf, bool)> {
    if !source_exe.is_file() {
        return Err(HostError::invalid_args(format!(
            "找不到本地 Host 可执行文件：'{}'",
            source_exe.display()
        )));
    }
    fs::create_dir_all(install_dir).map_err(|e| {
        HostError::permission_denied(format!("无法创建安装目录 '{}': {e}", install_dir.display()))
    })?;

    let target_name = if cfg!(windows) {
        "gcb-host.exe"
    } else {
        "gcb-host"
    };
    let target_exe = install_dir.join(target_name);
    if same_path(source_exe, &target_exe) {
        return Ok((normalize_manifest_exe_path(&target_exe), false));
    }
    if target_exe.is_file() {
        if let (Some(src_hash), Some(dst_hash)) = (sha256_file(source_exe), sha256_file(&target_exe)) {
            if src_hash == dst_hash {
                return Ok((normalize_manifest_exe_path(&target_exe), false));
            }
        }
    }

    let backup_exe = install_dir.join(if cfg!(windows) {
        "gcb-host.old.exe"
    } else {
        "gcb-host.old"
    });
    let _ = fs::remove_file(&backup_exe);

    if let Err(first_err) = fs::copy(source_exe, &target_exe) {
        // On Windows, a running Native Host executable cannot be overwritten directly,
        // but can be renamed in-place so the new executable can be written cleanly.
        if target_exe.is_file() && fs::rename(&target_exe, &backup_exe).is_ok() {
            if let Err(copy_err) = fs::copy(source_exe, &target_exe) {
                let _ = fs::rename(&backup_exe, &target_exe);
                return Err(HostError::permission_denied(format!(
                    "无法更新 gcb-host 到 '{}': {copy_err}",
                    target_exe.display()
                )));
            }
        } else {
            return Err(HostError::permission_denied(format!(
                "无法复制 gcb-host 到 '{}'（若 Chrome 正在连接旧版 Host，请先关闭 Chrome 或取消勾选「复制到默认目录」直接原地绑定）：{first_err}",
                target_exe.display()
            )));
        }
    }
    Ok((normalize_manifest_exe_path(&target_exe), true))
}

/// Resolves the best candidate `gcb-host(.exe)` next to the current binary or default install directory.
pub fn discover_host_executable(install_dir: &Path) -> Option<PathBuf> {
    let exe_name = if cfg!(windows) {
        "gcb-host.exe"
    } else {
        "gcb-host"
    };
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Ok(cur) = std::env::current_exe() {
        if let Some(dir) = cur.parent() {
            candidates.push(dir.join(exe_name));
            if let Some(parent) = dir.parent() {
                candidates.push(parent.join("host").join("target").join("release").join(exe_name));
                candidates.push(parent.join("target").join("release").join(exe_name));
                candidates.push(parent.join("target").join("debug").join(exe_name));
            }
        }
    }
    candidates.push(install_dir.join(exe_name));
    if let Ok(cwd) = std::env::current_dir() {
        candidates.push(cwd.join(exe_name));
        candidates.push(cwd.join("host").join("target").join("release").join(exe_name));
        candidates.push(cwd.join("target").join("release").join(exe_name));
        candidates.push(cwd.join("host").join("target").join("debug").join(exe_name));
    }

    candidates
        .into_iter()
        .find(|p| p.is_file())
        .map(|p| normalize_manifest_exe_path(&p))
}

/// Reads existing installation status, bound extension ID, doctor report, and authorized workspaces.
pub fn inspect_setup_snapshot(install_dir: &Path, data_dir: &Path) -> SetupSnapshot {
    let manifest_path = install_dir.join(HOST_MANIFEST_FILENAME);
    let mut extension_id = None;
    let mut host_exe_path = None;

    if let Ok(raw) = fs::read_to_string(&manifest_path) {
        if let Ok(val) = serde_json::from_str::<Value>(&raw) {
            extension_id = val
                .get("allowed_origins")
                .and_then(|v| v.as_array())
                .and_then(|arr| arr.first())
                .and_then(|v| v.as_str())
                .and_then(|s| s.strip_prefix("chrome-extension://"))
                .and_then(|s| s.strip_suffix('/'))
                .and_then(|id| validate_extension_id(id).ok());
            host_exe_path = val
                .get("path")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string());
        }
    }

    let doctor = run_setup_doctor(install_dir, data_dir);
    let workspaces = WorkspaceRegistry::load(data_dir)
        .map(|w| w.list_active())
        .unwrap_or_default();

    SetupSnapshot {
        install_dir: install_dir.to_string_lossy().to_string(),
        manifest_path: manifest_path.to_string_lossy().to_string(),
        extension_id,
        host_exe_path,
        doctor,
        workspaces,
    }
}

/// One-click desktop binding flow: optionally deploy `gcb-host`, register manifest + HKCU, authorize optional workspace, and run doctor.
pub fn run_setup_bind(opts: BindOptions) -> HostResult<BindReport> {
    let _ = validate_extension_id(&opts.extension_id)?;
    let (resolved_host_exe, host_copied) = if opts.copy_host_to_install_dir {
        deploy_host_executable(&opts.source_host_exe, &opts.install_dir)?
    } else {
        if !opts.source_host_exe.is_file() {
            return Err(HostError::invalid_args(format!(
                "找不到本地 Host 可执行文件：'{}'",
                opts.source_host_exe.display()
            )));
        }
        (normalize_manifest_exe_path(&opts.source_host_exe), false)
    };

    let setup = run_setup_register(RegisterOptions {
        extension_id: opts.extension_id,
        install_dir: opts.install_dir.clone(),
        data_dir: opts.data_dir.clone(),
        host_exe_path: Some(resolved_host_exe),
        initial_workspace: opts.initial_workspace,
        allow_send_to_gemini: opts.allow_send_to_gemini,
    })?;

    let doctor = run_setup_doctor(&opts.install_dir, &opts.data_dir);
    Ok(BindReport {
        setup,
        doctor,
        host_copied,
    })
}

pub fn run_setup_register(opts: RegisterOptions) -> HostResult<SetupReport> {
    let valid_id = validate_extension_id(&opts.extension_id)?;
    fs::create_dir_all(&opts.install_dir).map_err(|e| {
        HostError::permission_denied(format!("Cannot create install directory: {e}"))
    })?;
    fs::create_dir_all(&opts.data_dir)
        .map_err(|e| HostError::permission_denied(format!("Cannot create data directory: {e}")))?;

    let current_exe = match opts.host_exe_path {
        Some(p) => p,
        None => std::env::current_exe().map_err(|e| {
            HostError::permission_denied(format!("Cannot determine current executable path: {e}"))
        })?,
    };
    let resolved_exe = normalize_manifest_exe_path(&current_exe);

    let manifest_val = build_native_host_manifest(&resolved_exe, &valid_id)?;
    let manifest_path = opts.install_dir.join(HOST_MANIFEST_FILENAME);
    let serialized = serde_json::to_string_pretty(&manifest_val)
        .map_err(|e| HostError::invalid_protocol(format!("Serialize manifest failed: {e}")))?;
    fs::write(&manifest_path, format!("{serialized}\n")).map_err(|e| {
        HostError::permission_denied(format!("Failed writing Native Host manifest: {e}"))
    })?;

    let registry_written = write_windows_hkcu_registry(&manifest_path)?;

    let mut initial_workspace_id = None;
    let mut initial_workspace_name = None;
    if let Some(ws_path) = opts.initial_workspace {
        if !opts.allow_send_to_gemini {
            return Err(HostError::user_rejected(
                "Initial workspace authorization requires consenting to send code/logs to Gemini Web",
            ));
        }
        let mut registry = WorkspaceRegistry::load(&opts.data_dir)?;
        let summary = registry.register_directory(&ws_path, true)?;
        initial_workspace_id = Some(summary.workspace_id);
        initial_workspace_name = Some(summary.name);
    }

    Ok(SetupReport {
        ok: true,
        host_name: HOST_NAME.to_string(),
        extension_id: valid_id,
        host_exe_path: resolved_exe.to_string_lossy().to_string(),
        manifest_path: manifest_path.to_string_lossy().to_string(),
        registry_key: WINDOWS_HKCU_REG_KEY.to_string(),
        registry_written,
        initial_workspace_id,
        initial_workspace_name,
    })
}

pub fn run_setup_unregister(install_dir: &Path, data_dir: &Path, purge_data: bool) -> HostResult<Value> {
    let reg_removed = remove_windows_hkcu_registry()?;
    let manifest_path = install_dir.join(HOST_MANIFEST_FILENAME);
    let manifest_removed = if manifest_path.exists() {
        fs::remove_file(&manifest_path).is_ok()
    } else {
        false
    };

    if purge_data && data_dir.exists() {
        let _ = fs::remove_dir_all(data_dir);
    }

    Ok(json!({
        "ok": true,
        "registryRemoved": reg_removed,
        "manifestRemoved": manifest_removed,
        "purgedData": purge_data
    }))
}

pub fn run_setup_doctor(install_dir: &Path, data_dir: &Path) -> DoctorReport {
    let mut issues = Vec::new();
    let manifest_path = install_dir.join(HOST_MANIFEST_FILENAME);
    let manifest_exists = manifest_path.is_file();
    let mut manifest_valid = false;
    let mut host_exe_exists = false;

    if manifest_exists {
        match fs::read_to_string(&manifest_path)
            .ok()
            .and_then(|s| serde_json::from_str::<Value>(&s).ok())
        {
            Some(val) => {
                let name_ok = val.get("name").and_then(|v| v.as_str()) == Some(HOST_NAME);
                let type_ok = val.get("type").and_then(|v| v.as_str()) == Some("stdio");
                let origins_ok = val
                    .get("allowed_origins")
                    .and_then(|v| v.as_array())
                    .map(|arr| {
                        !arr.is_empty()
                            && arr.iter().all(|o| {
                                o.as_str()
                                    .and_then(|s| s.strip_prefix("chrome-extension://"))
                                    .and_then(|s| s.strip_suffix('/'))
                                    .map(|id| validate_extension_id(id).is_ok())
                                    .unwrap_or(false)
                            })
                    })
                    .unwrap_or(false);

                if let Some(exe_str) = val.get("path").and_then(|v| v.as_str()) {
                    host_exe_exists = Path::new(exe_str).is_file();
                    if !host_exe_exists {
                        issues.push(format!("Host executable missing at '{exe_str}'"));
                    }
                } else {
                    issues.push("Manifest missing 'path' field".to_string());
                }

                manifest_valid = name_ok && type_ok && origins_ok;
                if !manifest_valid {
                    issues.push(
                        "Manifest fields invalid or allowed_origins contains invalid/wildcard ID"
                            .to_string(),
                    );
                }
            }
            None => issues.push("Manifest file is not valid JSON".to_string()),
        }
    } else {
        issues.push(format!(
            "Manifest file not found at '{}'",
            manifest_path.display()
        ));
    }

    let registry_configured = check_windows_hkcu_registry(&manifest_path);
    if !registry_configured {
        issues.push("Windows HKCU NativeMessagingHosts registry entry not verified".to_string());
    }

    let authorized_workspaces = WorkspaceRegistry::load(data_dir)
        .map(|w| w.list_active().len())
        .unwrap_or(0);

    DoctorReport {
        healthy: manifest_exists && manifest_valid && host_exe_exists && registry_configured,
        manifest_exists,
        manifest_valid,
        host_exe_exists,
        registry_configured,
        authorized_workspaces,
        issues,
    }
}

fn skip_windows_registry_ops() -> bool {
    std::env::var("GCB_SKIP_WIN_REG_CHECK").as_deref() == Ok("1")
}

#[cfg(windows)]
fn write_windows_hkcu_registry(manifest_path: &Path) -> HostResult<bool> {
    if skip_windows_registry_ops() {
        return Ok(false);
    }
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let output = std::process::Command::new("reg.exe")
        .creation_flags(CREATE_NO_WINDOW)
        .args([
            "add",
            WINDOWS_HKCU_REG_KEY,
            "/ve",
            "/t",
            "REG_SZ",
            "/d",
            &manifest_path.to_string_lossy(),
            "/f",
        ])
        .output()
        .map_err(|e| HostError::permission_denied(format!("Failed invoking reg.exe: {e}")))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(HostError::permission_denied(format!(
            "reg.exe returned non-zero status writing HKCU NativeMessagingHosts key: {}",
            stderr.trim()
        )));
    }
    Ok(true)
}

#[cfg(not(windows))]
fn write_windows_hkcu_registry(_manifest_path: &Path) -> HostResult<bool> {
    Ok(false)
}

#[cfg(windows)]
fn remove_windows_hkcu_registry() -> HostResult<bool> {
    if skip_windows_registry_ops() {
        return Ok(false);
    }
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let output = std::process::Command::new("reg.exe")
        .creation_flags(CREATE_NO_WINDOW)
        .args(["delete", WINDOWS_HKCU_REG_KEY, "/f"])
        .output()
        .map_err(|e| HostError::permission_denied(format!("Failed invoking reg.exe: {e}")))?;
    Ok(output.status.success())
}

#[cfg(not(windows))]
fn remove_windows_hkcu_registry() -> HostResult<bool> {
    Ok(false)
}

#[cfg(windows)]
fn check_windows_hkcu_registry(expected_manifest: &Path) -> bool {
    if skip_windows_registry_ops() {
        return true;
    }
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let Ok(out) = std::process::Command::new("reg.exe")
        .creation_flags(CREATE_NO_WINDOW)
        .args(["query", WINDOWS_HKCU_REG_KEY, "/ve"])
        .output()
    else {
        return false;
    };
    if !out.status.success() {
        return false;
    }
    let stdout = String::from_utf8_lossy(&out.stdout);
    stdout
        .to_ascii_lowercase()
        .contains(&expected_manifest.to_string_lossy().to_ascii_lowercase())
}

#[cfg(not(windows))]
fn check_windows_hkcu_registry(_expected_manifest: &Path) -> bool {
    skip_windows_registry_ops()
}
