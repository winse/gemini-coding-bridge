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
pub struct LocalWorkspaceDetail {
    pub workspace_id: String,
    pub name: String,
    pub root_path: String,
    pub allow_subdirectory_dispatch: bool,
    pub last_used_at_ms: u64,
}

#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct DockAgentConfigSnapshot {
    pub antigravity: bool,
    pub cursor: bool,
    pub codex: bool,
    pub claude: bool,
    pub skill_installed: bool,
    pub skill_path: String,
    pub chrome_user_data_dir: Option<String>,
    pub chrome_profile_directory: Option<String>,
    pub daemon_online: bool,
    pub daemon_port: Option<u16>,
    pub extension_connected: bool,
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
    pub workspace_details: Vec<LocalWorkspaceDetail>,
    pub dock_status: DockAgentConfigSnapshot,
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
    let (workspaces, workspace_details) = match WorkspaceRegistry::load(data_dir) {
        Ok(reg) => {
            let summaries = reg.list_active();
            let details = reg
                .list_active_records()
                .into_iter()
                .map(|r| LocalWorkspaceDetail {
                    workspace_id: r.workspace_id,
                    name: r.name,
                    root_path: r.root_path.to_string_lossy().into_owned(),
                    allow_subdirectory_dispatch: r.allow_subdirectory_dispatch,
                    last_used_at_ms: r.last_used_at_ms,
                })
                .collect();
            (summaries, details)
        }
        Err(_) => (Vec::new(), Vec::new()),
    };
    let dock_status = inspect_dock_agent_status(None);

    SetupSnapshot {
        install_dir: install_dir.to_string_lossy().to_string(),
        manifest_path: manifest_path.to_string_lossy().to_string(),
        extension_id,
        host_exe_path,
        doctor,
        workspaces,
        workspace_details,
        dock_status,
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


pub const GCB_DOCK_SKILL_MARKDOWN: &str = include_str!("../../docs/skills/gcb-dock/SKILL.md");

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InstallAgentItemResult {
    pub agent: String,
    pub config_path: String,
    pub backup_path: Option<String>,
    pub written: bool,
    pub dry_run: bool,
    pub note: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InstallAgentReport {
    pub ok: bool,
    pub dry_run: bool,
    pub host_exe_path: String,
    pub skill_path: String,
    pub skill_written: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub lessons_dir: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub antigravity_lessons_plugin_dir: Option<String>,
    pub agents: Vec<InstallAgentItemResult>,
}

fn resolve_user_home_dir(home_override: Option<&Path>) -> HostResult<PathBuf> {
    if let Some(p) = home_override {
        return Ok(p.to_path_buf());
    }
    if let Ok(env_ovr) = std::env::var("GCB_HOME_OVERRIDE") {
        if !env_ovr.trim().is_empty() {
            return Ok(PathBuf::from(env_ovr));
        }
    }
    let home = std::env::var("USERPROFILE")
        .or_else(|_| std::env::var("HOME"))
        .map_err(|_| HostError::permission_denied("Cannot determine USERPROFILE/HOME directory"))?;
    Ok(PathBuf::from(home))
}

fn backup_and_write_file(target: &Path, content: &str, dry_run: bool) -> HostResult<Option<String>> {
    let mut backup_path = None;
    if target.is_file() {
        let bak = PathBuf::from(format!("{}.bak", target.display()));
        backup_path = Some(bak.to_string_lossy().into_owned());
        if !dry_run {
            let _ = fs::copy(target, &bak);
        }
    }
    if !dry_run {
        if let Some(parent) = target.parent() {
            fs::create_dir_all(parent).map_err(|e| {
                HostError::permission_denied(format!(
                    "Failed creating config directory '{}': {e}",
                    parent.display()
                ))
            })?;
        }
        fs::write(target, content).map_err(|e| {
            HostError::permission_denied(format!(
                "Failed writing config file '{}': {e}",
                target.display()
            ))
        })?;
    }
    Ok(backup_path)
}

#[derive(Debug, Clone, Default)]
pub struct AgentChromeEnvOptions {
    pub chrome_user_data_dir: Option<String>,
    pub chrome_profile_directory: Option<String>,
    pub chrome_bin: Option<String>,
}

fn build_mcp_env_map(chrome_opts: &AgentChromeEnvOptions) -> serde_json::Map<String, Value> {
    let mut env_map = serde_json::Map::new();
    if let Some(ref d) = chrome_opts.chrome_user_data_dir {
        if !d.trim().is_empty() {
            env_map.insert(
                "GCB_CHROME_USER_DATA_DIR".to_string(),
                Value::String(d.trim().to_string()),
            );
        }
    }
    if let Some(ref p) = chrome_opts.chrome_profile_directory {
        if !p.trim().is_empty() {
            env_map.insert(
                "GCB_CHROME_PROFILE_DIRECTORY".to_string(),
                Value::String(p.trim().to_string()),
            );
        }
    }
    if let Some(ref b) = chrome_opts.chrome_bin {
        if !b.trim().is_empty() {
            env_map.insert(
                "GCB_CHROME_BIN".to_string(),
                Value::String(b.trim().to_string()),
            );
        }
    }
    env_map
}

fn merge_json_mcp_server(
    existing_raw: Option<&str>,
    host_exe: &Path,
    chrome_opts: &AgentChromeEnvOptions,
) -> HostResult<String> {
    let mut root: Value = match existing_raw {
        Some(raw) if !raw.trim().is_empty() => serde_json::from_str(raw).map_err(|e| {
            HostError::invalid_protocol(format!("Existing MCP JSON config is malformed: {e}"))
        })?,
        _ => json!({}),
    };
    if !root.is_object() {
        root = json!({});
    }
    let root_obj = root.as_object_mut().unwrap();
    let servers_entry = root_obj
        .entry("mcpServers".to_string())
        .or_insert_with(|| json!({}));
    if !servers_entry.is_object() {
        *servers_entry = json!({});
    }
    let env_map = build_mcp_env_map(chrome_opts);
    let mut entry_obj = json!({
        "command": host_exe.to_string_lossy(),
        "args": ["mcp-stdio"]
    });
    if !env_map.is_empty() {
        entry_obj["env"] = Value::Object(env_map);
    }
    servers_entry
        .as_object_mut()
        .unwrap()
        .insert("gcb-dock".to_string(), entry_obj);
    let formatted = serde_json::to_string_pretty(&root)
        .map_err(|e| HostError::invalid_protocol(format!("Serialize MCP JSON failed: {e}")))?;
    Ok(format!("{formatted}\n"))
}

fn escape_toml_str(s: &str) -> String {
    s.replace('\\', "\\\\").replace('"', "\\\"")
}

fn merge_codex_toml_mcp_server(
    existing_raw: Option<&str>,
    host_exe: &Path,
    chrome_opts: &AgentChromeEnvOptions,
) -> String {
    let escaped_exe = escape_toml_str(&host_exe.to_string_lossy());
    let mut block = format!(
        "[mcp_servers.gcb-dock]\ncommand = \"{escaped_exe}\"\nargs = [\"mcp-stdio\"]\n"
    );
    let env_map = build_mcp_env_map(chrome_opts);
    if !env_map.is_empty() {
        block.push_str("\n[mcp_servers.gcb-dock.env]\n");
        for (k, v) in env_map {
            if let Some(vs) = v.as_str() {
                block.push_str(&format!("{k} = \"{}\"\n", escape_toml_str(vs)));
            }
        }
    }

    let Some(raw) = existing_raw.filter(|s| !s.trim().is_empty()) else {
        return block;
    };

    // Strip any previous `[mcp_servers.gcb-dock]` / `[mcp_servers.gcb-dock.env]` section cleanly while preserving other sections.
    let mut kept_lines: Vec<&str> = Vec::new();
    let mut skipping = false;
    for line in raw.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with('[') && trimmed.ends_with(']') {
            if trimmed == "[mcp_servers.gcb-dock]"
                || trimmed == "[mcp_servers.\"gcb-dock\"]"
                || trimmed == "[mcp_servers.gcb-dock.env]"
                || trimmed == "[mcp_servers.\"gcb-dock\".env]"
            {
                skipping = true;
                continue;
            } else {
                skipping = false;
            }
        }
        if !skipping {
            kept_lines.push(line);
        }
    }
    let mut out = kept_lines.join("\n").trim_end().to_string();
    if !out.is_empty() {
        out.push_str("\n\n");
    }
    out.push_str(&block);
    out
}

pub fn run_install_agent(
    target_selector: &str,
    install_dir: &Path,
    explicit_host_exe: Option<&Path>,
    home_override: Option<&Path>,
    dry_run: bool,
) -> HostResult<InstallAgentReport> {
    run_install_agent_with_chrome_opts(
        target_selector,
        install_dir,
        explicit_host_exe,
        home_override,
        dry_run,
        &AgentChromeEnvOptions::default(),
    )
}

pub fn run_install_agent_with_chrome_opts(
    target_selector: &str,
    install_dir: &Path,
    explicit_host_exe: Option<&Path>,
    home_override: Option<&Path>,
    dry_run: bool,
    chrome_opts: &AgentChromeEnvOptions,
) -> HostResult<InstallAgentReport> {
    let home = resolve_user_home_dir(home_override)?;
    let host_exe = explicit_host_exe
        .map(|p| normalize_manifest_exe_path(p))
        .or_else(|| discover_host_executable(install_dir))
        .or_else(|| std::env::current_exe().ok().map(|p| normalize_manifest_exe_path(&p)))
        .ok_or_else(|| {
            HostError::invalid_args(
                "Cannot locate gcb-host executable; pass --host-exe <path> or build gcb-host first",
            )
        })?;

    let selector = target_selector.trim().to_ascii_lowercase();
    let targets: Vec<&str> = if selector.is_empty() || selector == "all" {
        vec!["antigravity", "cursor", "codex", "claude"]
    } else {
        let mut parsed: Vec<&str> = Vec::new();
        for part in selector.split(',').map(str::trim).filter(|s| !s.is_empty()) {
            let norm = match part {
                "antigravity" => "antigravity",
                "cursor" => "cursor",
                "codex" => "codex",
                "claude" | "claude-code" => "claude",
                other => {
                    return Err(HostError::invalid_args(format!(
                        "Unknown agent target '{other}'; expected antigravity | cursor | codex | claude | all"
                    )))
                }
            };
            if !parsed.contains(&norm) {
                parsed.push(norm);
            }
        }
        if parsed.is_empty() {
            return Err(HostError::invalid_args(
                "At least one external agent target must be selected",
            ));
        }
        parsed
    };

    // Anti-recursion rule (V8 §5.3): ALWAYS install SKILL.md into `~/.agents/skills/gcb-dock/SKILL.md`,
    // NEVER into `~/.gemini/config/skills/`.
    let skill_path = home
        .join(".agents")
        .join("skills")
        .join("gcb-dock")
        .join("SKILL.md");
    let _ = backup_and_write_file(&skill_path, GCB_DOCK_SKILL_MARKDOWN, dry_run)?;

    // Initialize canonical global Agent Lessons store (`~/.gcb/lessons/`) for cross-project reuse.
    let lessons_dir = crate::lessons::resolve_lessons_dir(None, Some(&home))?;
    let _ = crate::lessons::init_lessons_store(&lessons_dir, true, true, dry_run)?;
    let mut antigravity_plugin_dir: Option<String> = None;

    let mut results = Vec::with_capacity(targets.len());
    for agent in targets {
        match agent {
            "antigravity" => {
                let cfg_path = home.join(".gemini").join("config").join("mcp_config.json");
                let existing = fs::read_to_string(&cfg_path).ok();
                let merged = merge_json_mcp_server(existing.as_deref(), &host_exe, chrome_opts)?;
                let bak = backup_and_write_file(&cfg_path, &merged, dry_run)?;
                let mount = crate::lessons::mount_antigravity_lessons_plugin(&lessons_dir, &home, dry_run)?;
                antigravity_plugin_dir = Some(mount.plugin_dir.clone());
                results.push(InstallAgentItemResult {
                    agent: "antigravity".to_string(),
                    config_path: cfg_path.to_string_lossy().into_owned(),
                    backup_path: bak,
                    written: !dry_run,
                    dry_run,
                    note: format!(
                        "Merged gcb-dock -> `gcb-host mcp-stdio` into Antigravity mcp_config.json and mounted agent-lessons plugin ({}) -> {}",
                        mount.plugin_dir,
                        lessons_dir.display()
                    ),
                });
            }
            "cursor" => {
                let cfg_path = home.join(".cursor").join("mcp.json");
                let existing = fs::read_to_string(&cfg_path).ok();
                let merged = merge_json_mcp_server(existing.as_deref(), &host_exe, chrome_opts)?;
                let bak = backup_and_write_file(&cfg_path, &merged, dry_run)?;
                results.push(InstallAgentItemResult {
                    agent: "cursor".to_string(),
                    config_path: cfg_path.to_string_lossy().into_owned(),
                    backup_path: bak,
                    written: !dry_run,
                    dry_run,
                    note: "Merged gcb-dock -> `gcb-host mcp-stdio` into Cursor mcp.json".to_string(),
                });
            }
            "codex" => {
                let cfg_path = home.join(".codex").join("config.toml");
                let existing = fs::read_to_string(&cfg_path).ok();
                let merged = merge_codex_toml_mcp_server(existing.as_deref(), &host_exe, chrome_opts);
                let bak = backup_and_write_file(&cfg_path, &merged, dry_run)?;
                results.push(InstallAgentItemResult {
                    agent: "codex".to_string(),
                    config_path: cfg_path.to_string_lossy().into_owned(),
                    backup_path: bak,
                    written: !dry_run,
                    dry_run,
                    note: "Merged [mcp_servers.gcb-dock] into Codex config.toml".to_string(),
                });
            }
            "claude" => {
                let cfg_path = home.join(".claude.json");
                let existing = fs::read_to_string(&cfg_path).ok();
                let merged = merge_json_mcp_server(existing.as_deref(), &host_exe, chrome_opts)?;
                let bak = backup_and_write_file(&cfg_path, &merged, dry_run)?;
                let cli_cmd = format!(
                    "claude mcp add --transport stdio gcb-dock -- \"{}\" mcp-stdio",
                    host_exe.display()
                );
                results.push(InstallAgentItemResult {
                    agent: "claude".to_string(),
                    config_path: cfg_path.to_string_lossy().into_owned(),
                    backup_path: bak,
                    written: !dry_run,
                    dry_run,
                    note: format!("Merged gcb-dock into .claude.json (CLI equivalent: `{cli_cmd}`)"),
                });
            }
            _ => {}
        }
    }

    Ok(InstallAgentReport {
        ok: true,
        dry_run,
        host_exe_path: host_exe.to_string_lossy().into_owned(),
        skill_path: skill_path.to_string_lossy().into_owned(),
        skill_written: !dry_run,
        lessons_dir: Some(lessons_dir.to_string_lossy().into_owned()),
        antigravity_lessons_plugin_dir: antigravity_plugin_dir,
        agents: results,
    })
}

pub fn run_authorize_dir(
    data_dir: &Path,
    dir: &Path,
    allow_subdirectories: bool,
) -> HostResult<Value> {
    if crate::workspace_resolver::is_degenerate_root(dir) {
        return Err(HostError::permission_denied(format!(
            "WORKSPACE_REQUIRED: Refusing to authorize degenerate root/home/system/temp directory '{}'",
            dir.display()
        )));
    }
    let mut registry = WorkspaceRegistry::load(data_dir)?;
    let summary = registry.register_directory_with_options(dir, true, allow_subdirectories)?;
    let canon = registry
        .get_authorized(&summary.workspace_id)
        .map(|r| r.root_path.to_string_lossy().into_owned())
        .unwrap_or_default();
    Ok(json!({
        "ok": true,
        "workspace": summary,
        "canonicalPath": canon,
        "allowSubdirectoryDispatch": allow_subdirectories
    }))
}

pub fn run_resolve_workspace_cli(data_dir: &Path, dir: &str) -> HostResult<Value> {
    let registry = WorkspaceRegistry::load(data_dir)?;
    let specs = registry.list_authorized_root_specs();
    match crate::workspace_resolver::resolve_workspace(
        &crate::workspace_resolver::WorkspaceCandidateInput {
            explicit_dir: Some(dir),
            mcp_roots: &[],
            client_cwd: None,
            authorized_specs: Some(&specs),
        },
    ) {
        Ok(res) => Ok(json!({
            "ok": true,
            "authorized": true,
            "matchedWorkspaceId": res.matched_workspace_id,
            "authorizedRoot": res.authorized_root,
            "effectiveRoot": res.effective_root,
            "gitRoot": res.git_root,
            "scope": res.scope.as_str(),
            "source": res.source
        })),
        Err(err) => Ok(json!({
            "ok": false,
            "authorized": false,
            "errorCode": err.code_str(),
            "message": err.to_string()
        })),
    }
}


pub fn inspect_dock_agent_status(home_override: Option<&Path>) -> DockAgentConfigSnapshot {
    let Ok(home) = resolve_user_home_dir(home_override) else {
        return DockAgentConfigSnapshot::default();
    };
    let skill_path = home
        .join(".agents")
        .join("skills")
        .join("gcb-dock")
        .join("SKILL.md");

    let mut chrome_user_data_dir: Option<String> = None;
    let mut chrome_profile_directory: Option<String> = None;

    let mut check_json_cfg = |p: PathBuf| -> bool {
        let Some(val) = fs::read_to_string(&p)
            .ok()
            .and_then(|s| serde_json::from_str::<Value>(&s).ok())
        else {
            return false;
        };
        let Some(entry) = val.pointer("/mcpServers/gcb-dock") else {
            return false;
        };
        if chrome_user_data_dir.is_none() {
            chrome_user_data_dir = entry
                .pointer("/env/GCB_CHROME_USER_DATA_DIR")
                .and_then(Value::as_str)
                .map(str::to_string)
                .filter(|s| !s.trim().is_empty());
        }
        if chrome_profile_directory.is_none() {
            chrome_profile_directory = entry
                .pointer("/env/GCB_CHROME_PROFILE_DIRECTORY")
                .and_then(Value::as_str)
                .map(str::to_string)
                .filter(|s| !s.trim().is_empty());
        }
        true
    };

    let antigravity = check_json_cfg(home.join(".gemini").join("config").join("mcp_config.json"));
    let cursor = check_json_cfg(home.join(".cursor").join("mcp.json"));
    let claude = check_json_cfg(home.join(".claude.json"));
    let codex = fs::read_to_string(home.join(".codex").join("config.toml"))
        .map(|s| s.contains("[mcp_servers.gcb-dock]") || s.contains("[mcp_servers.\"gcb-dock\"]"))
        .unwrap_or(false);

    let (daemon_online, daemon_port, extension_connected) =
        match crate::mcp_server::daemon_state::read_daemon_record() {
            Ok(rec) => {
                let reachable = crate::mcp_server::browser_launcher::is_daemon_port_reachable(&rec);
                (reachable, Some(rec.port), rec.extension_connected)
            }
            Err(_) => (false, None, false),
        };

    DockAgentConfigSnapshot {
        antigravity,
        cursor,
        codex,
        claude,
        skill_installed: skill_path.is_file(),
        skill_path: skill_path.to_string_lossy().into_owned(),
        chrome_user_data_dir,
        chrome_profile_directory,
        daemon_online,
        daemon_port,
        extension_connected,
    }
}

pub fn run_doctor_agent(
    install_dir: &Path,
    data_dir: &Path,
    home_override: Option<&Path>,
) -> Value {
    let base_doctor = run_setup_doctor(install_dir, data_dir);
    let home = resolve_user_home_dir(home_override).unwrap_or_else(|_| PathBuf::from("."));
    let skill_path = home
        .join(".agents")
        .join("skills")
        .join("gcb-dock")
        .join("SKILL.md");
    let forbidden_skill_path = home
        .join(".gemini")
        .join("config")
        .join("skills")
        .join("gcb-dock");

    let daemon_status = match crate::mcp_server::daemon_state::read_daemon_record() {
        Ok(rec) => {
            let addr_ok = format!("127.0.0.1:{}", rec.port)
                .parse::<std::net::SocketAddr>()
                .ok()
                .map(|addr| {
                    std::net::TcpStream::connect_timeout(
                        &addr,
                        std::time::Duration::from_millis(500),
                    )
                    .is_ok()
                })
                .unwrap_or(false);
            json!({
                "daemonJsonFound": true,
                "pid": rec.pid,
                "port": rec.port,
                "loopbackPortReachable": addr_ok,
                "extensionConnected": rec.extension_connected
            })
        }
        Err(e) => json!({
            "daemonJsonFound": false,
            "loopbackPortReachable": false,
            "extensionConnected": false,
            "detail": e.to_string()
        }),
    };

    let check_json_cfg = |p: PathBuf| -> bool {
        fs::read_to_string(&p)
            .ok()
            .and_then(|s| serde_json::from_str::<Value>(&s).ok())
            .and_then(|v| v.pointer("/mcpServers/gcb-dock").cloned())
            .is_some()
    };
    let codex_configured = fs::read_to_string(home.join(".codex").join("config.toml"))
        .map(|s| s.contains("[mcp_servers.gcb-dock]") || s.contains("[mcp_servers.\"gcb-dock\"]"))
        .unwrap_or(false);

    json!({
        "nativeHost": base_doctor,
        "daemon": daemon_status,
        "skill": {
            "path": skill_path.to_string_lossy(),
            "installed": skill_path.is_file(),
            "antiRecursionClean": !forbidden_skill_path.exists()
        },
        "lessons": {
            "dir": home.join(".gcb").join("lessons").to_string_lossy(),
            "agentsIndexExists": home.join(".gcb").join("lessons").join("AGENTS.md").is_file(),
            "gitRepoExists": home.join(".gcb").join("lessons").join(".git").exists(),
            "antigravityPluginMounted": home.join(".gemini").join("config").join("plugins").join("agent-lessons").join("plugin.json").is_file()
        },
        "agentConfigs": {
            "antigravity": check_json_cfg(home.join(".gemini").join("config").join("mcp_config.json")),
            "cursor": check_json_cfg(home.join(".cursor").join("mcp.json")),
            "codex": codex_configured,
            "claude": check_json_cfg(home.join(".claude.json"))
        }
    })
}

/// Shared CLI dispatcher for V8 setup subcommands (`install-agent`, `resolve-workspace`, `authorize-dir`, `doctor-agent`),
/// callable from both `gcb-setup` and `gcb-host`.
pub fn try_handle_v8_agent_cli(args: &[String]) -> Option<i32> {
    let sub = args.get(1)?.as_str();
    if !matches!(
        sub,
        "install-agent" | "init-lessons" | "resolve-workspace" | "authorize-dir" | "doctor-agent"
    ) {
        return None;
    }

    let default_dir = crate::resolve_default_data_dir();
    let mut install_dir = default_dir.clone();
    let mut data_dir = default_dir;
    let mut host_exe: Option<PathBuf> = None;
    let mut home_dir: Option<PathBuf> = None;
    let mut lessons_dir_arg: Option<PathBuf> = None;
    let mut dry_run = false;
    let mut allow_subdirs = false;
    let mut dir_arg: Option<String> = None;
    let mut chrome_opts = AgentChromeEnvOptions::default();
    let mut positional: Vec<String> = Vec::new();

    let mut i = 2;
    while i < args.len() {
        match args[i].as_str() {
            "--install-dir" if i + 1 < args.len() => {
                install_dir = PathBuf::from(&args[i + 1]);
                i += 2;
            }
            "--data-dir" if i + 1 < args.len() => {
                data_dir = PathBuf::from(&args[i + 1]);
                i += 2;
            }
            "--host-exe" if i + 1 < args.len() => {
                host_exe = Some(PathBuf::from(&args[i + 1]));
                i += 2;
            }
            "--home-dir" if i + 1 < args.len() => {
                home_dir = Some(PathBuf::from(&args[i + 1]));
                i += 2;
            }
            "--lessons-dir" if i + 1 < args.len() => {
                lessons_dir_arg = Some(PathBuf::from(&args[i + 1]));
                i += 2;
            }
            "--dir" if i + 1 < args.len() => {
                dir_arg = Some(args[i + 1].clone());
                i += 2;
            }
            "--chrome-user-data-dir" | "--chrome-data-dir" if i + 1 < args.len() => {
                chrome_opts.chrome_user_data_dir = Some(args[i + 1].clone());
                i += 2;
            }
            "--chrome-profile" | "--chrome-profile-directory" if i + 1 < args.len() => {
                chrome_opts.chrome_profile_directory = Some(args[i + 1].clone());
                i += 2;
            }
            "--chrome-bin" if i + 1 < args.len() => {
                chrome_opts.chrome_bin = Some(args[i + 1].clone());
                i += 2;
            }
            "--dry-run" => {
                dry_run = true;
                i += 1;
            }
            "--allow-subdirectories" => {
                allow_subdirs = true;
                i += 1;
            }
            "--no-subdirectories" => {
                allow_subdirs = false;
                i += 1;
            }
            other if !other.starts_with("--") => {
                positional.push(other.to_string());
                i += 1;
            }
            _ => {
                i += 1;
            }
        }
    }

    match sub {
        "install-agent" => {
            let target = positional.first().map(String::as_str).unwrap_or("all");
            match run_install_agent_with_chrome_opts(
                target,
                &install_dir,
                host_exe.as_deref(),
                home_dir.as_deref(),
                dry_run,
                &chrome_opts,
            ) {
                Ok(report) => {
                    println!(
                        "{}",
                        serde_json::to_string_pretty(&report).unwrap_or_default()
                    );
                    Some(0)
                }
                Err(err) => {
                    eprintln!("{err}");
                    Some(1)
                }
            }
        }
        "authorize-dir" => {
            let raw_dir = dir_arg
                .or_else(|| positional.into_iter().next())
                .unwrap_or_default();
            if raw_dir.trim().is_empty() {
                eprintln!("Usage: gcb-setup authorize-dir <path> [--allow-subdirectories]");
                return Some(1);
            }
            // Note: when `--allow-subdirectories` is omitted, default to true if flag wasn't negated?
            // Let's honor explicit `--allow-subdirectories` (or default true unless `--no-subdirectories`? Wait:
            // CLI spec: `gcb-setup authorize-dir <path> [--allow-subdirectories]`. If `--allow-subdirectories` is passed -> true;
            // if omitted and not `--no-subdirectories`, let's check if args contained `--no-subdirectories`).
            let allow = if args.iter().any(|a| a == "--no-subdirectories") {
                false
            } else if allow_subdirs {
                true
            } else {
                true
            };
            match run_authorize_dir(&data_dir, Path::new(&raw_dir), allow) {
                Ok(val) => {
                    println!("{}", serde_json::to_string_pretty(&val).unwrap_or_default());
                    Some(0)
                }
                Err(err) => {
                    eprintln!("{err}");
                    Some(1)
                }
            }
        }
        "resolve-workspace" => {
            let raw_dir = dir_arg
                .or_else(|| positional.into_iter().next())
                .unwrap_or_default();
            if raw_dir.trim().is_empty() {
                eprintln!("Usage: gcb-setup resolve-workspace --dir <path>");
                return Some(1);
            }
            match run_resolve_workspace_cli(&data_dir, &raw_dir) {
                Ok(val) => {
                    let ok = val.get("ok").and_then(Value::as_bool).unwrap_or(false);
                    println!("{}", serde_json::to_string_pretty(&val).unwrap_or_default());
                    Some(if ok { 0 } else { 2 })
                }
                Err(err) => {
                    eprintln!("{err}");
                    Some(1)
                }
            }
        }
        "init-lessons" => {
            let res = (|| -> HostResult<Value> {
                let home = resolve_user_home_dir(home_dir.as_deref())?;
                let lessons_dir = crate::lessons::resolve_lessons_dir(
                    lessons_dir_arg.as_deref(),
                    Some(&home),
                )?;
                let store = crate::lessons::init_lessons_store(&lessons_dir, true, true, dry_run)?;
                let plugin = crate::lessons::mount_antigravity_lessons_plugin(&lessons_dir, &home, dry_run)?;
                Ok(json!({
                    "ok": true,
                    "store": store,
                    "antigravityPlugin": plugin
                }))
            })();
            match res {
                Ok(val) => {
                    println!("{}", serde_json::to_string_pretty(&val).unwrap_or_default());
                    Some(0)
                }
                Err(err) => {
                    eprintln!("{err}");
                    Some(1)
                }
            }
        }
        "doctor-agent" => {
            let report = run_doctor_agent(&install_dir, &data_dir, home_dir.as_deref());
            println!(
                "{}",
                serde_json::to_string_pretty(&report).unwrap_or_default()
            );
            Some(0)
        }
        _ => None,
    }
}
