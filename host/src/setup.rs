use crate::error::{HostError, HostResult};
use crate::workspace::WorkspaceRegistry;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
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
    let resolved_exe = fs::canonicalize(&current_exe).unwrap_or(current_exe);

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

#[cfg(windows)]
fn write_windows_hkcu_registry(manifest_path: &Path) -> HostResult<bool> {
    let status = std::process::Command::new("reg.exe")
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
        .status()
        .map_err(|e| HostError::permission_denied(format!("Failed invoking reg.exe: {e}")))?;
    if !status.success() {
        return Err(HostError::permission_denied(
            "reg.exe returned non-zero status writing HKCU NativeMessagingHosts key",
        ));
    }
    Ok(true)
}

#[cfg(not(windows))]
fn write_windows_hkcu_registry(_manifest_path: &Path) -> HostResult<bool> {
    Ok(false)
}

#[cfg(windows)]
fn remove_windows_hkcu_registry() -> HostResult<bool> {
    let status = std::process::Command::new("reg.exe")
        .args(["delete", WINDOWS_HKCU_REG_KEY, "/f"])
        .status()
        .map_err(|e| HostError::permission_denied(format!("Failed invoking reg.exe: {e}")))?;
    Ok(status.success())
}

#[cfg(not(windows))]
fn remove_windows_hkcu_registry() -> HostResult<bool> {
    Ok(false)
}

#[cfg(windows)]
fn check_windows_hkcu_registry(expected_manifest: &Path) -> bool {
    let Ok(out) = std::process::Command::new("reg.exe")
        .args(["query", WINDOWS_HKCU_REG_KEY, "/ve"])
        .output()
    else {
        return false;
    };
    if !out.status.success() {
        return false;
    }
    let stdout = String::from_utf8_lossy(&out.stdout);
    stdout.contains(&*expected_manifest.to_string_lossy())
}

#[cfg(not(windows))]
fn check_windows_hkcu_registry(_expected_manifest: &Path) -> bool {
    // On non-Windows CI/dev environments, treat registry check as true when GCB_SKIP_WIN_REG_CHECK=1
    std::env::var("GCB_SKIP_WIN_REG_CHECK").as_deref() == Ok("1")
}
