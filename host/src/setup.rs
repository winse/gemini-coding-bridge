use crate::error::{HostError, HostResult};
pub use crate::setup_extension::{
    extension_asset_name, inspect_installed_extension, install_chrome_extension,
    install_chrome_extension_with_progress, normalize_release_tag, open_directory_in_file_manager,
    parse_sha256sums_entry, resolve_extension_dir, resolve_local_extension_dir, sha256_hex_file,
    validate_zip_archive_safety, ExtensionInstallOptions, ExtensionInstallReport,
    ExtensionProgress, ExtensionProgressCallback, InstalledExtensionStatus, ZipSafetySummary,
    DEFAULT_GITHUB_REPO, EXTENSION_DIR_NAME,
};
use crate::workspace::{WorkspacePublicSummary, WorkspaceRegistry};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::fs;
use std::path::{Path, PathBuf};

pub const HOST_MANIFEST_FILENAME: &str = "com.geminicoding.bridge.json";
pub const SETUP_PREFS_FILENAME: &str = "setup_prefs.json";
pub const HOST_NAME: &str = "com.geminicoding.bridge";
pub const WINDOWS_HKCU_REG_KEY: &str =
    r"HKCU\Software\Google\Chrome\NativeMessagingHosts\com.geminicoding.bridge";

/// V12 P0.2 deterministic 3-flavor Chrome Extension IDs (derived from the fixed RSA-2048 SPKI
/// public keys embedded in `extension/src/platform/build-config.ts`).
/// Including all 3 fixed IDs in `allowed_origins` by default eliminates manual 32-char ID copying.
pub const BUILTIN_GOOGLE_EXTENSION_ID: &str = "ffhibmpikdoknekccejhjabgkmjmaplm";
pub const BUILTIN_CHATGPT_EXTENSION_ID: &str = "ajjkajddpkkbfknjndjgilnjgdgodlia";
pub const BUILTIN_ALL_EXTENSION_ID: &str = "iggckbceopfedelaaghgppeejbdfdolc";
pub const BUILTIN_FIXED_EXTENSION_IDS: &[&str] = &[
    BUILTIN_GOOGLE_EXTENSION_ID,
    BUILTIN_CHATGPT_EXTENSION_ID,
    BUILTIN_ALL_EXTENSION_ID,
];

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
    #[serde(default)]
    pub allowed_extension_ids: Vec<String>,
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

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostDirUpdateReport {
    pub ok: bool,
    pub host_dir: String,
    pub host_exe_path: String,
    pub default_host_dir: String,
    pub using_default: bool,
    pub manifest_path: String,
    pub registry_written: bool,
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

fn default_show_setup_done_dialog() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SetupUiPrefs {
    /// Optional custom Chrome extension directory (e.g. local debug build `extension/.output/chrome-mv3`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub custom_extension_dir: Option<String>,
    /// Whether to show the completion dialog after one-click setup or switching local debug dir.
    #[serde(default = "default_show_setup_done_dialog")]
    pub show_setup_done_dialog: bool,
}

impl Default for SetupUiPrefs {
    fn default() -> Self {
        Self {
            custom_extension_dir: None,
            show_setup_done_dialog: true,
        }
    }
}

pub fn load_setup_prefs(data_dir: &Path) -> SetupUiPrefs {
    let path = data_dir.join(SETUP_PREFS_FILENAME);
    let Ok(raw) = fs::read_to_string(&path) else {
        return SetupUiPrefs::default();
    };
    let Ok(mut prefs) = serde_json::from_str::<SetupUiPrefs>(&raw) else {
        return SetupUiPrefs::default();
    };
    if let Some(ref dir) = prefs.custom_extension_dir {
        let trimmed = dir.trim();
        if trimmed.is_empty() {
            prefs.custom_extension_dir = None;
        } else if trimmed.len() != dir.len() {
            prefs.custom_extension_dir = Some(trimmed.to_string());
        }
    }
    prefs
}

pub fn save_setup_prefs(data_dir: &Path, prefs: &SetupUiPrefs) -> HostResult<()> {
    fs::create_dir_all(data_dir).map_err(|e| {
        HostError::permission_denied(format!(
            "无法创建数据目录 '{}': {e}",
            data_dir.display()
        ))
    })?;
    let mut normalized = prefs.clone();
    normalized.custom_extension_dir = normalized
        .custom_extension_dir
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let serialized = serde_json::to_string_pretty(&normalized).map_err(|e| {
        HostError::unknown_outcome(format!("序列化 Setup 偏好配置失败: {e}"))
    })?;
    let target = data_dir.join(SETUP_PREFS_FILENAME);
    let tmp = data_dir.join(format!("{SETUP_PREFS_FILENAME}.tmp.{}", std::process::id()));
    fs::write(&tmp, serialized.as_bytes()).map_err(|e| {
        HostError::permission_denied(format!("写入 Setup 偏好配置失败 '{}': {e}", tmp.display()))
    })?;
    if fs::rename(&tmp, &target).is_err() {
        let _ = fs::remove_file(&tmp);
        fs::write(&target, serialized.as_bytes()).map_err(|e| {
            HostError::permission_denied(format!(
                "写入 Setup 偏好配置失败 '{}': {e}",
                target.display()
            ))
        })?;
    }
    Ok(())
}

/// Resolves the active Chrome extension directory (custom local debug dir if configured,
/// otherwise `<install_dir>/extension`), returning `(dir_path, is_custom)`.
pub fn resolve_configured_extension_dir(install_dir: &Path, data_dir: &Path) -> (PathBuf, bool) {
    let prefs = load_setup_prefs(data_dir);
    if let Some(custom) = prefs.custom_extension_dir {
        let p = PathBuf::from(custom);
        if !p.as_os_str().is_empty() {
            return (p, true);
        }
    }
    (resolve_extension_dir(install_dir, None), false)
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SetupSnapshot {
    pub install_dir: String,
    pub manifest_path: String,
    pub extension_id: Option<String>,
    pub host_exe_path: Option<String>,
    pub extension: InstalledExtensionStatus,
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

/// Resolves the ordered, deduplicated list of allowed Chrome Extension IDs.
/// - When `raw_extension_id` is blank, returns all 3 built-in deterministic flavor IDs (zero-copy bind).
/// - When non-empty (single ID or comma-separated IDs), validates EVERY token strictly against
///   `[a-p]{32}` (forbidding wildcards), places custom IDs first, and appends built-in flavor IDs.
pub fn resolve_allowed_extension_ids(raw_extension_id: &str) -> HostResult<Vec<String>> {
    let mut ids: Vec<String> = Vec::new();
    let trimmed = raw_extension_id.trim();
    if !trimmed.is_empty() {
        for part in trimmed.split(',') {
            let valid = validate_extension_id(part)?;
            if !ids.contains(&valid) {
                ids.push(valid);
            }
        }
    }
    for builtin in BUILTIN_FIXED_EXTENSION_IDS {
        let s = (*builtin).to_string();
        if !ids.contains(&s) {
            ids.push(s);
        }
    }
    Ok(ids)
}

pub fn build_native_host_manifest(host_exe_path: &Path, extension_id: &str) -> HostResult<Value> {
    let allowed_ids = resolve_allowed_extension_ids(extension_id)?;
    let origins: Vec<String> = allowed_ids
        .iter()
        .map(|id| format!("chrome-extension://{id}/"))
        .collect();
    Ok(json!({
        "name": HOST_NAME,
        "description": "Gemini Coding Bridge local host",
        "path": host_exe_path.to_string_lossy(),
        "type": "stdio",
        "allowed_origins": origins
    }))
}

/// Strips Windows extended-length path prefix (`\\?\`) so Chrome Native Messaging manifest paths remain clean.
pub fn normalize_manifest_exe_path(path: &Path) -> PathBuf {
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

pub fn same_filesystem_path(a: &Path, b: &Path) -> bool {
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

fn same_path(a: &Path, b: &Path) -> bool {
    same_filesystem_path(a, b)
}

pub fn host_executable_filename() -> &'static str {
    if cfg!(windows) {
        "gcb-host.exe"
    } else {
        "gcb-host"
    }
}

fn read_manifest_allowed_extension_ids(manifest_path: &Path) -> Vec<String> {
    let Ok(raw) = fs::read_to_string(manifest_path) else {
        return Vec::new();
    };
    let Ok(val) = serde_json::from_str::<Value>(&raw) else {
        return Vec::new();
    };
    let Some(arr) = val.get("allowed_origins").and_then(|v| v.as_array()) else {
        return Vec::new();
    };
    let mut ids = Vec::new();
    for item in arr {
        let Some(s) = item.as_str() else {
            continue;
        };
        if let Some(id) = s
            .strip_prefix("chrome-extension://")
            .and_then(|rest| rest.strip_suffix('/'))
            .and_then(|raw_id| validate_extension_id(raw_id).ok())
        {
            if !ids.contains(&id) {
                ids.push(id);
            }
        }
    }
    ids
}

fn matches_expected_host_exe_name(path: &Path) -> bool {
    let expected = host_executable_filename();
    let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
        return false;
    };
    #[cfg(windows)]
    {
        name.eq_ignore_ascii_case(expected)
    }
    #[cfg(not(windows))]
    {
        name == expected
    }
}

/// Switches Chrome Native Messaging Host manifest `"path"` to a custom directory (or back to the
/// default `install_dir`, e.g. `%LOCALAPPDATA%\GeminiCodingBridge` when `custom_dir_or_exe` is
/// `None` / blank). Preserves all existing valid `allowed_origins` plus built-in fixed IDs.
pub fn update_native_host_binary_dir(
    install_dir: &Path,
    custom_dir_or_exe: Option<&str>,
    fallback_extension_id: Option<&str>,
) -> HostResult<HostDirUpdateReport> {
    let exe_name = host_executable_filename();
    let default_dir = normalize_manifest_exe_path(install_dir);
    let cleaned = custom_dir_or_exe
        .map(str::trim)
        .map(|s| {
            if (s.starts_with('"') && s.ends_with('"') && s.len() >= 2)
                || (s.starts_with('\'') && s.ends_with('\'') && s.len() >= 2)
            {
                s[1..s.len() - 1].trim()
            } else {
                s
            }
        })
        .filter(|s| !s.is_empty());

    let (target_exe, requested_default) = match cleaned {
        None => (default_dir.join(exe_name), true),
        Some(raw) => {
            let input_path = PathBuf::from(raw);
            if input_path.is_dir() {
                (input_path.join(exe_name), false)
            } else if input_path.is_file() {
                if !matches_expected_host_exe_name(&input_path) {
                    return Err(HostError::invalid_args(format!(
                        "仅支持选择目录或 {exe_name} 文件，不能指向其他可执行文件：'{}'",
                        input_path.display()
                    )));
                }
                (input_path, false)
            } else if matches_expected_host_exe_name(&input_path) {
                return Err(HostError::invalid_args(format!(
                    "指定路径下未找到 {exe_name}：'{}'",
                    input_path.display()
                )));
            } else {
                return Err(HostError::invalid_args(format!(
                    "指定目录不存在：'{}'",
                    input_path.display()
                )));
            }
        }
    };

    if !target_exe.is_file() {
        return Err(HostError::invalid_args(if requested_default {
            format!(
                "默认目录中未找到 {exe_name}：'{}'（请先同步或安装到默认目录，或指定自定义目录）",
                target_exe.display()
            )
        } else {
            format!(
                "指定目录中未找到 {exe_name}：'{}'",
                target_exe.display()
            )
        }));
    }

    let resolved_exe = normalize_manifest_exe_path(&target_exe);
    let resolved_dir = resolved_exe
        .parent()
        .map(Path::to_path_buf)
        .unwrap_or_else(|| default_dir.clone());

    fs::create_dir_all(install_dir).map_err(|e| {
        HostError::permission_denied(format!("Cannot create install directory: {e}"))
    })?;
    let manifest_path = install_dir.join(HOST_MANIFEST_FILENAME);
    let mut preserved_ids = read_manifest_allowed_extension_ids(&manifest_path);
    if let Some(ext_id) = fallback_extension_id
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if let Ok(valid) = validate_extension_id(ext_id) {
            if !preserved_ids.contains(&valid) {
                preserved_ids.insert(0, valid);
            }
        }
    }
    let joined_ids = preserved_ids.join(",");
    let manifest_val = build_native_host_manifest(&resolved_exe, &joined_ids)?;
    let serialized = serde_json::to_string_pretty(&manifest_val)
        .map_err(|e| HostError::invalid_protocol(format!("Serialize manifest failed: {e}")))?;
    fs::write(&manifest_path, format!("{serialized}\n")).map_err(|e| {
        HostError::permission_denied(format!("Failed writing Native Host manifest: {e}"))
    })?;

    let registry_written = write_windows_hkcu_registry(&manifest_path)?;
    let using_default = same_filesystem_path(&resolved_dir, &default_dir);

    Ok(HostDirUpdateReport {
        ok: true,
        host_dir: resolved_dir.to_string_lossy().into_owned(),
        host_exe_path: resolved_exe.to_string_lossy().into_owned(),
        default_host_dir: default_dir.to_string_lossy().into_owned(),
        using_default,
        manifest_path: normalize_manifest_exe_path(&manifest_path)
            .to_string_lossy()
            .into_owned(),
        registry_written,
    })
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
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&target_exe, fs::Permissions::from_mode(0o755));
    }
    Ok((normalize_manifest_exe_path(&target_exe), true))
}

/// On Unix (macOS / Linux), creates a `gcb-host` symlink inside `bin_dir` (e.g. `~/.local/bin`)
/// pointing to the unified `host_exe` binary in `install_dir`. On Windows returns an empty list.
pub fn install_unix_path_symlinks(host_exe: &Path, bin_dir: &Path) -> HostResult<Vec<String>> {
    #[cfg(not(unix))]
    {
        let _ = (host_exe, bin_dir);
        Ok(Vec::new())
    }
    #[cfg(unix)]
    {
        if !host_exe.is_file() {
            return Err(HostError::invalid_args(format!(
                "无法在 '{}' 创建软链接：找不到 '{}'",
                bin_dir.display(),
                host_exe.display()
            )));
        }
        fs::create_dir_all(bin_dir).map_err(|e| {
            HostError::permission_denied(format!(
                "无法创建命令目录 '{}': {e}",
                bin_dir.display()
            ))
        })?;
        let canonical_host = normalize_manifest_exe_path(host_exe);
        let name = host_executable_filename();
        let link_path = bin_dir.join(name);
        // Never overwrite the actual host binary with a self-referencing symlink when bin_dir == install_dir.
        if !fs::symlink_metadata(&link_path)
            .map(|m| m.file_type().is_symlink())
            .unwrap_or(false)
            && link_path.is_file()
            && same_path(&link_path, &canonical_host)
        {
            return Ok(vec![link_path.to_string_lossy().into_owned()]);
        }
        let target = match canonical_host.parent() {
            Some(parent) if same_path(parent, bin_dir) => PathBuf::from(name),
            _ => canonical_host.clone(),
        };
        let tmp_link = bin_dir.join(format!(".{name}.link.{}", std::process::id()));
        let _ = fs::remove_file(&tmp_link);
        std::os::unix::fs::symlink(&target, &tmp_link).map_err(|e| {
            HostError::permission_denied(format!(
                "创建 PATH 软链接 '{}' -> '{}' 失败: {e}",
                link_path.display(),
                target.display()
            ))
        })?;
        if let Err(err) = fs::rename(&tmp_link, &link_path) {
            let _ = fs::remove_file(&tmp_link);
            return Err(HostError::permission_denied(format!(
                "替换 PATH 软链接 '{}' 失败: {err}",
                link_path.display()
            )));
        }
        Ok(vec![link_path.to_string_lossy().into_owned()])
    }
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

    if let Some(found) = candidates.into_iter().find(|p| p.is_file()) {
        return Some(normalize_manifest_exe_path(&found));
    }

    // The running executable itself is the unified Host & Setup binary (including when packaged
    // inside portable Setup archives as `gcb-setup(.exe)`).
    if let Ok(cur) = std::env::current_exe() {
        if cur.is_file() {
            let stem = cur
                .file_stem()
                .and_then(|s| s.to_str())
                .unwrap_or("")
                .to_ascii_lowercase();
            if matches!(stem.as_str(), "gcb-host" | "gcb-setup" | "setup") {
                return Some(normalize_manifest_exe_path(&cur));
            }
        }
    }
    None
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
    let (active_ext_dir, is_custom_ext_dir) = resolve_configured_extension_dir(install_dir, data_dir);
    let extension = inspect_installed_extension(
        install_dir,
        if is_custom_ext_dir {
            Some(active_ext_dir.as_path())
        } else {
            None
        },
    );

    SetupSnapshot {
        install_dir: install_dir.to_string_lossy().to_string(),
        manifest_path: manifest_path.to_string_lossy().to_string(),
        extension_id,
        host_exe_path,
        extension,
        doctor,
        workspaces,
        workspace_details,
        dock_status,
    }
}

#[derive(Debug, Clone)]
pub struct UnifiedInstallOptions {
    pub install_dir: PathBuf,
    pub data_dir: PathBuf,
    /// On Unix, directory to place the `gcb-host` symlink (e.g. `~/.local/bin`).
    pub bin_dir: Option<PathBuf>,
    pub home_override: Option<PathBuf>,
    pub source_host_exe: Option<PathBuf>,
    pub copy_host_to_install_dir: bool,
    pub extension_id: String,
    pub initial_workspace: Option<PathBuf>,
    pub allow_send_to_gemini: bool,
    pub skip_extension: bool,
    pub skip_register: bool,
    pub extension_opts: ExtensionInstallOptions,
    pub agent_target: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UnifiedInstallReport {
    pub ok: bool,
    pub install_dir: String,
    pub host_exe_path: String,
    pub path_symlinks: Vec<String>,
    pub host_copied: bool,
    pub extension_dir: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub extension: Option<ExtensionInstallReport>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub setup: Option<SetupReport>,
    pub doctor: DoctorReport,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub agents: Option<InstallAgentReport>,
    pub browser_steps: Vec<String>,
}

/// All-in-one Setup flow:
/// 1. Deploys the single unified `gcb-host` binary (plus `~/.local/bin/gcb-host` symlink on Unix).
/// 2. Downloads, SHA-256 verifies, and extracts the official Chrome extension into `<install_dir>/extension` (or extracts offline `--zip`).
/// 3. Auto-binds Chrome Native Messaging Host with built-in fixed IDs (no manual 32-char ID copying required).
/// 4. Optionally connects external IDEs (`--agent auto|all|...`) and runs `doctor`.
pub fn run_unified_setup_install(opts: UnifiedInstallOptions) -> HostResult<UnifiedInstallReport> {
    run_unified_setup_install_with_progress(opts, None)
}

pub fn run_unified_setup_install_with_progress(
    mut opts: UnifiedInstallOptions,
    progress: Option<ExtensionProgressCallback>,
) -> HostResult<UnifiedInstallReport> {
    let _ = resolve_allowed_extension_ids(&opts.extension_id)?;
    if let Some(ref cb) = progress {
        cb(ExtensionProgress {
            percent: 5,
            message: "正在准备本地 gcb-host 可执行文件...".to_string(),
        });
    }

    // Prefer the running binary itself when invoked as `gcb-host` / `gcb-setup` / `setup` so a
    // newly downloaded portable `gcb-setup(.exe)` always upgrades an existing older `gcb-host`
    // in `install_dir` instead of discovering and keeping the stale copy.
    let self_host_exe = std::env::current_exe().ok().filter(|p| {
        p.is_file()
            && p.file_stem()
                .and_then(|s| s.to_str())
                .map(|s| {
                    matches!(
                        s.to_ascii_lowercase().as_str(),
                        "gcb-host" | "gcb-setup" | "setup"
                    )
                })
                .unwrap_or(false)
    });
    let source_raw = opts
        .source_host_exe
        .clone()
        .or(self_host_exe)
        .or_else(|| discover_host_executable(&opts.install_dir))
        .or_else(|| std::env::current_exe().ok())
        .ok_or_else(|| HostError::invalid_args("无法定位本地 gcb-host 可执行文件"))?;
    let source_host_exe = if source_raw.is_dir() {
        source_raw.join(host_executable_filename())
    } else {
        source_raw
    };

    let (resolved_host_exe, host_copied) = if opts.copy_host_to_install_dir {
        deploy_host_executable(&source_host_exe, &opts.install_dir)?
    } else {
        if !source_host_exe.is_file() {
            return Err(HostError::invalid_args(format!(
                "找不到本地 Host 可执行文件：'{}'",
                source_host_exe.display()
            )));
        }
        (normalize_manifest_exe_path(&source_host_exe), false)
    };

    let path_symlinks = if let Some(ref bin_dir) = opts.bin_dir {
        install_unix_path_symlinks(&resolved_host_exe, bin_dir)?
    } else {
        Vec::new()
    };

    opts.extension_opts.install_dir = opts.install_dir.clone();
    let target_ext_dir = resolve_extension_dir(
        &opts.install_dir,
        opts.extension_opts.extension_dir.as_deref(),
    );

    let extension_report = if opts.skip_extension {
        None
    } else {
        Some(install_chrome_extension_with_progress(
            opts.extension_opts,
            progress.clone(),
        )?)
    };

    if let Some(ref cb) = progress {
        cb(ExtensionProgress {
            percent: 94,
            message: "正在写入 Native Host 清单与注册表...".to_string(),
        });
    }

    let setup_report = if opts.skip_register {
        None
    } else {
        Some(run_setup_register(RegisterOptions {
            extension_id: opts.extension_id,
            install_dir: opts.install_dir.clone(),
            data_dir: opts.data_dir.clone(),
            host_exe_path: Some(resolved_host_exe.clone()),
            initial_workspace: opts.initial_workspace,
            allow_send_to_gemini: opts.allow_send_to_gemini,
        })?)
    };

    let agents_report = if let Some(ref target) = opts.agent_target {
        if !target.trim().is_empty() {
            Some(run_install_agent(
                target,
                &opts.install_dir,
                Some(&resolved_host_exe),
                opts.home_override.as_deref(),
                false,
            )?)
        } else {
            None
        }
    } else {
        None
    };

    let doctor = run_setup_doctor(&opts.install_dir, &opts.data_dir);
    let final_ext_dir = extension_report
        .as_ref()
        .map(|r| r.extension_dir.clone())
        .unwrap_or_else(|| {
            normalize_manifest_exe_path(&target_ext_dir)
                .to_string_lossy()
                .into_owned()
        });
    let browser_steps = extension_report
        .as_ref()
        .map(|r| r.browser_steps.clone())
        .unwrap_or_else(|| {
            vec![
                "1. 打开 Chrome 访问：chrome://extensions/".to_string(),
                "2. 开启右上角「开发者模式」".to_string(),
                format!("3. 点击「加载已解压的扩展程序」，选择目录：{final_ext_dir}"),
                "4. 官方扩展已内置固定 ID 且本地 Host 已自动绑定，无需复制或填写任何扩展 ID！"
                    .to_string(),
            ]
        });

    Ok(UnifiedInstallReport {
        ok: opts.skip_register || doctor.healthy,
        install_dir: normalize_manifest_exe_path(&opts.install_dir)
            .to_string_lossy()
            .into_owned(),
        host_exe_path: resolved_host_exe.to_string_lossy().into_owned(),
        path_symlinks,
        host_copied,
        extension_dir: final_ext_dir,
        extension: extension_report,
        setup: setup_report,
        doctor,
        agents: agents_report,
        browser_steps,
    })
}

pub fn format_unified_install_human_summary(report: &UnifiedInstallReport) -> String {
    let mut lines = Vec::new();
    lines.push("====================================================================".to_string());
    lines.push(format!(
        "[OK] Gemini Coding Bridge 安装与绑定完成！(gcb-host v{})",
        crate::rpc::HOST_VERSION
    ));
    lines.push("====================================================================".to_string());
    lines.push(format!("  本地助手 / Setup : {}", report.host_exe_path));
    if !report.path_symlinks.is_empty() {
        lines.push(format!(
            "  PATH 软链接      : {}",
            report.path_symlinks.join(", ")
        ));
    }
    if let Some(ref ext) = report.extension {
        let ver_display = ext
            .manifest_version
            .as_deref()
            .or(ext.version.as_deref())
            .unwrap_or("unknown");
        let source_badge = if ext.sha256_verified {
            "SHA-256 已校验"
        } else if ext.sha256.is_empty() {
            "本地目录调试"
        } else {
            "本地 ZIP"
        };
        lines.push(format!(
            "  Chrome 扩展目录  : {} (v{}, {})",
            ext.extension_dir, ver_display, source_badge
        ));
        if let Some(ref note) = ext.note {
            lines.push(format!("  提示             : {note}"));
        }
    }
    if let Some(ref reg) = report.setup {
        lines.push(format!(
            "  Native Host 绑定 : 已自动绑定内置固定扩展 ID（{} 个允许来源，免填 ID）",
            reg.allowed_extension_ids.len()
        ));
    }
    if !report.doctor.healthy && !report.doctor.issues.is_empty() {
        lines.push(format!(
            "  [!] 诊断提醒     : {}",
            report.doctor.issues.join("; ")
        ));
    }
    lines.push(String::new());
    lines.push("最后一步（仅需在浏览器操作一次）：".to_string());
    for step in &report.browser_steps {
        lines.push(format!("  {step}"));
    }
    lines.push(String::new());
    if report.agents.is_none() {
        lines.push("可选：接入 Cursor / Claude Code / Codex / Antigravity（gcb-dock）：".to_string());
        lines.push("  gcb-host install-agent auto".to_string());
    } else if let Some(ref agents) = report.agents {
        let names: Vec<&str> = agents.agents.iter().map(|a| a.agent.as_str()).collect();
        lines.push(format!("已自动接入 IDE / CLI (gcb-dock): {}", names.join(", ")));
    }
    lines.join("\n")
}

/// One-click desktop binding flow: optionally deploy `gcb-host`, register manifest + HKCU/Unix browser dirs,
/// authorize optional workspace, and run doctor. Empty `extension_id` auto-binds all 3 built-in flavor IDs.
pub fn run_setup_bind(opts: BindOptions) -> HostResult<BindReport> {
    let _ = resolve_allowed_extension_ids(&opts.extension_id)?;
    let source_host_exe = if opts.source_host_exe.is_dir() {
        opts.source_host_exe.join(host_executable_filename())
    } else {
        opts.source_host_exe.clone()
    };
    let (resolved_host_exe, host_copied) = if opts.copy_host_to_install_dir {
        deploy_host_executable(&source_host_exe, &opts.install_dir)?
    } else {
        if !source_host_exe.is_file() {
            return Err(HostError::invalid_args(format!(
                "找不到本地 Host 可执行文件：'{}'",
                source_host_exe.display()
            )));
        }
        (normalize_manifest_exe_path(&source_host_exe), false)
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
    let allowed_ids = resolve_allowed_extension_ids(&opts.extension_id)?;
    let primary_id = allowed_ids
        .first()
        .cloned()
        .unwrap_or_else(|| BUILTIN_GOOGLE_EXTENSION_ID.to_string());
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

    let manifest_val = build_native_host_manifest(&resolved_exe, &opts.extension_id)?;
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
        extension_id: primary_id,
        allowed_extension_ids: allowed_ids,
        host_exe_path: resolved_exe.to_string_lossy().to_string(),
        manifest_path: manifest_path.to_string_lossy().to_string(),
        registry_key: native_host_registration_target_label(),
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

fn native_host_registration_target_label() -> String {
    #[cfg(windows)]
    {
        WINDOWS_HKCU_REG_KEY.to_string()
    }
    #[cfg(target_os = "macos")]
    {
        "~/Library/Application Support/Google/Chrome/NativeMessagingHosts/com.geminicoding.bridge.json"
            .to_string()
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        "~/.config/google-chrome/NativeMessagingHosts/com.geminicoding.bridge.json".to_string()
    }
}

#[cfg(not(windows))]
fn unix_browser_native_host_dirs(home: &Path) -> Vec<PathBuf> {
    #[cfg(target_os = "macos")]
    {
        let app_support = home.join("Library").join("Application Support");
        let mut dirs = vec![app_support
            .join("Google")
            .join("Chrome")
            .join("NativeMessagingHosts")];
        for extra in [
            app_support.join("Chromium"),
            app_support.join("Microsoft Edge"),
            app_support.join("BraveSoftware").join("Brave-Browser"),
        ] {
            if extra.is_dir() {
                dirs.push(extra.join("NativeMessagingHosts"));
            }
        }
        dirs
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let cfg = home.join(".config");
        let mut dirs = vec![cfg.join("google-chrome").join("NativeMessagingHosts")];
        for extra in [
            cfg.join("chromium"),
            cfg.join("microsoft-edge"),
            cfg.join("BraveSoftware").join("Brave-Browser"),
        ] {
            if extra.is_dir() {
                dirs.push(extra.join("NativeMessagingHosts"));
            }
        }
        dirs
    }
}

#[cfg(not(windows))]
fn write_windows_hkcu_registry(manifest_path: &Path) -> HostResult<bool> {
    if skip_windows_registry_ops() {
        return Ok(false);
    }
    let home = resolve_user_home_dir(None)?;
    let content = fs::read_to_string(manifest_path).map_err(|e| {
        HostError::permission_denied(format!("Failed reading Native Host manifest: {e}"))
    })?;
    let mut wrote_any = false;
    for dir in unix_browser_native_host_dirs(&home) {
        fs::create_dir_all(&dir).map_err(|e| {
            HostError::permission_denied(format!(
                "Failed creating Chrome NativeMessagingHosts dir '{}': {e}",
                dir.display()
            ))
        })?;
        let dest = dir.join(HOST_MANIFEST_FILENAME);
        fs::write(&dest, &content).map_err(|e| {
            HostError::permission_denied(format!(
                "Failed writing browser Native Host manifest '{}': {e}",
                dest.display()
            ))
        })?;
        wrote_any = true;
    }
    Ok(wrote_any)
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
    if skip_windows_registry_ops() {
        return Ok(false);
    }
    let Ok(home) = resolve_user_home_dir(None) else {
        return Ok(false);
    };
    let mut removed_any = false;
    for dir in unix_browser_native_host_dirs(&home) {
        let dest = dir.join(HOST_MANIFEST_FILENAME);
        if dest.exists() && fs::remove_file(&dest).is_ok() {
            removed_any = true;
        }
    }
    Ok(removed_any)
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
fn check_windows_hkcu_registry(expected_manifest: &Path) -> bool {
    if skip_windows_registry_ops() {
        return true;
    }
    let Ok(home) = resolve_user_home_dir(None) else {
        return false;
    };
    let expected_exe = fs::read_to_string(expected_manifest)
        .ok()
        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .and_then(|v| v.get("path").and_then(Value::as_str).map(str::to_string));
    unix_browser_native_host_dirs(&home).into_iter().any(|dir| {
        let candidate = dir.join(HOST_MANIFEST_FILENAME);
        if !candidate.is_file() {
            return false;
        }
        let Ok(raw) = fs::read_to_string(&candidate) else {
            return false;
        };
        let Ok(val) = serde_json::from_str::<Value>(&raw) else {
            return false;
        };
        let name_ok = val.get("name").and_then(Value::as_str) == Some(HOST_NAME);
        let path_ok = match (&expected_exe, val.get("path").and_then(Value::as_str)) {
            (Some(exp), Some(act)) => exp == act,
            _ => val
                .get("path")
                .and_then(Value::as_str)
                .map(|p| Path::new(p).is_file())
                .unwrap_or(false),
        };
        name_ok && path_ok
    })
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
    } else if selector == "auto" || selector == "detected" {
        let detected_list = detect_installed_agents(Some(&home));
        let mut matched: Vec<&str> = detected_list
            .iter()
            .filter(|a| a.detected)
            .filter_map(|a| match a.agent.as_str() {
                "antigravity" => Some("antigravity"),
                "cursor" => Some("cursor"),
                "codex" => Some("codex"),
                "claude" => Some("claude"),
                _ => None,
            })
            .collect();
        if matched.is_empty() {
            matched = vec!["antigravity", "cursor", "codex", "claude"];
        }
        matched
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
                        "Unknown agent target '{other}'; expected antigravity | cursor | codex | claude | auto | all"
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

    let mut results = Vec::with_capacity(targets.len());
    for agent in targets {
        match agent {
            "antigravity" => {
                let cfg_path = home.join(".gemini").join("config").join("mcp_config.json");
                let existing = fs::read_to_string(&cfg_path).ok();
                let merged = merge_json_mcp_server(existing.as_deref(), &host_exe, chrome_opts)?;
                let bak = backup_and_write_file(&cfg_path, &merged, dry_run)?;
                results.push(InstallAgentItemResult {
                    agent: "antigravity".to_string(),
                    config_path: cfg_path.to_string_lossy().into_owned(),
                    backup_path: bak,
                    written: !dry_run,
                    dry_run,
                    note: "Merged gcb-dock -> `gcb-host mcp-stdio` into Antigravity mcp_config.json".to_string(),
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

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DetectedIdeAgent {
    pub agent: String,
    pub display_name: String,
    pub detected: bool,
    pub configured: bool,
    pub config_path: String,
    pub detection_reason: String,
}

fn find_binary_on_path(names: &[&str]) -> Option<PathBuf> {
    let path_var = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path_var) {
        for name in names {
            let candidate = dir.join(name);
            if candidate.is_file() {
                return Some(candidate);
            }
            #[cfg(windows)]
            {
                for ext in [".exe", ".cmd", ".bat"] {
                    let c = dir.join(format!("{name}{ext}"));
                    if c.is_file() {
                        return Some(c);
                    }
                }
            }
        }
    }
    None
}

fn check_json_gcb_dock_configured(p: &Path) -> bool {
    fs::read_to_string(p)
        .ok()
        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .and_then(|v| v.pointer("/mcpServers/gcb-dock").cloned())
        .is_some()
}

/// Detects locally installed coding IDEs/agents (Antigravity / Cursor / Codex / Claude Code)
/// and reports whether each already has `gcb-dock` MCP configured.
pub fn detect_installed_agents(home_override: Option<&Path>) -> Vec<DetectedIdeAgent> {
    let Ok(home) = resolve_user_home_dir(home_override) else {
        return Vec::new();
    };
    let allow_host_probe = home_override.is_none()
        && std::env::var("GCB_HOME_OVERRIDE")
            .map(|v| v.trim().is_empty())
            .unwrap_or(true);

    // 1. Antigravity
    let agy_cfg = home.join(".gemini").join("config").join("mcp_config.json");
    let agy_configured = check_json_gcb_dock_configured(&agy_cfg);
    let (agy_detected, agy_reason) = if home.join(".gemini").join("antigravity").is_dir() {
        (true, "Found ~/.gemini/antigravity directory".to_string())
    } else if home.join(".gemini").join("config").is_dir() {
        (true, "Found ~/.gemini/config directory".to_string())
    } else if allow_host_probe && find_binary_on_path(&["agy", "antigravity"]).is_some() {
        (true, "Found agy CLI on PATH".to_string())
    } else {
        (false, "Not detected".to_string())
    };

    // 2. Cursor
    let cursor_cfg = home.join(".cursor").join("mcp.json");
    let cursor_configured = check_json_gcb_dock_configured(&cursor_cfg);
    let cursor_app_exists = allow_host_probe
        && ({
            #[cfg(windows)]
            {
                std::env::var("LOCALAPPDATA")
                    .map(|l| PathBuf::from(l).join("Programs").join("cursor").is_dir())
                    .unwrap_or(false)
            }
            #[cfg(target_os = "macos")]
            {
                Path::new("/Applications/Cursor.app").is_dir()
            }
            #[cfg(all(unix, not(target_os = "macos")))]
            {
                false
            }
        });
    let (cursor_detected, cursor_reason) = if home.join(".cursor").is_dir() {
        (true, "Found ~/.cursor directory".to_string())
    } else if cursor_app_exists {
        (true, "Found Cursor application installation".to_string())
    } else if allow_host_probe && find_binary_on_path(&["cursor"]).is_some() {
        (true, "Found cursor CLI on PATH".to_string())
    } else {
        (false, "Not detected".to_string())
    };

    // 3. Codex
    let codex_cfg = home.join(".codex").join("config.toml");
    let codex_configured = fs::read_to_string(&codex_cfg)
        .map(|s| s.contains("[mcp_servers.gcb-dock]") || s.contains("[mcp_servers.\"gcb-dock\"]"))
        .unwrap_or(false);
    let (codex_detected, codex_reason) = if home.join(".codex").is_dir() {
        (true, "Found ~/.codex directory".to_string())
    } else if allow_host_probe && find_binary_on_path(&["codex"]).is_some() {
        (true, "Found codex CLI on PATH".to_string())
    } else {
        (false, "Not detected".to_string())
    };

    // 4. Claude Code
    let claude_cfg = home.join(".claude.json");
    let claude_configured = check_json_gcb_dock_configured(&claude_cfg);
    let (claude_detected, claude_reason) = if home.join(".claude").is_dir() || claude_cfg.is_file() {
        (true, "Found ~/.claude or ~/.claude.json".to_string())
    } else if allow_host_probe && find_binary_on_path(&["claude"]).is_some() {
        (true, "Found claude CLI on PATH".to_string())
    } else {
        (false, "Not detected".to_string())
    };

    vec![
        DetectedIdeAgent {
            agent: "antigravity".to_string(),
            display_name: "Antigravity".to_string(),
            detected: agy_detected,
            configured: agy_configured,
            config_path: agy_cfg.to_string_lossy().into_owned(),
            detection_reason: agy_reason,
        },
        DetectedIdeAgent {
            agent: "cursor".to_string(),
            display_name: "Cursor".to_string(),
            detected: cursor_detected,
            configured: cursor_configured,
            config_path: cursor_cfg.to_string_lossy().into_owned(),
            detection_reason: cursor_reason,
        },
        DetectedIdeAgent {
            agent: "codex".to_string(),
            display_name: "Codex".to_string(),
            detected: codex_detected,
            configured: codex_configured,
            config_path: codex_cfg.to_string_lossy().into_owned(),
            detection_reason: codex_reason,
        },
        DetectedIdeAgent {
            agent: "claude".to_string(),
            display_name: "Claude Code".to_string(),
            detected: claude_detected,
            configured: claude_configured,
            config_path: claude_cfg.to_string_lossy().into_owned(),
            detection_reason: claude_reason,
        },
    ]
}

#[derive(Debug, Clone)]
pub struct DoctorOptions {
    pub install_dir: PathBuf,
    pub data_dir: PathBuf,
    pub home_override: Option<PathBuf>,
    pub host_exe_path: Option<PathBuf>,
    pub extension_id: String,
    pub fix: bool,
    pub connect_agents: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UnifiedDoctorReport {
    #[serde(flatten)]
    pub doctor: DoctorReport,
    pub fixed: bool,
    pub repaired_actions: Vec<String>,
    pub detected_agents: Vec<DetectedIdeAgent>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub connected_agents: Option<InstallAgentReport>,
    pub daemon: Value,
    pub skill: Value,
    pub agent_configs: Value,
}

fn read_existing_custom_extension_ids(manifest_path: &Path) -> Vec<String> {
    let mut out = Vec::new();
    let Ok(raw) = fs::read_to_string(manifest_path) else {
        return out;
    };
    let Ok(val) = serde_json::from_str::<Value>(&raw) else {
        return out;
    };
    let Some(arr) = val.get("allowed_origins").and_then(Value::as_array) else {
        return out;
    };
    for item in arr {
        if let Some(id) = item
            .as_str()
            .and_then(|s| s.strip_prefix("chrome-extension://"))
            .and_then(|s| s.strip_suffix('/'))
            .and_then(|id| validate_extension_id(id).ok())
        {
            if !BUILTIN_FIXED_EXTENSION_IDS.contains(&id.as_str()) && !out.contains(&id) {
                out.push(id);
            }
        }
    }
    out
}

fn manifest_missing_builtin_origins(manifest_path: &Path) -> bool {
    let Ok(raw) = fs::read_to_string(manifest_path) else {
        return true;
    };
    let Ok(val) = serde_json::from_str::<Value>(&raw) else {
        return true;
    };
    let Some(arr) = val.get("allowed_origins").and_then(Value::as_array) else {
        return true;
    };
    let origins: Vec<&str> = arr.iter().filter_map(Value::as_str).collect();
    BUILTIN_FIXED_EXTENSION_IDS.iter().any(|id| {
        let want = format!("chrome-extension://{id}/");
        !origins.iter().any(|o| *o == want)
    })
}

/// Unified diagnostic & self-healing command (`gcb-host doctor [--fix]` & `gcb-host doctor-agent [--fix]`).
/// When `opts.fix` is true:
/// 1. Repairs missing/corrupt Native Messaging manifest, stale `gcb-host` path, missing built-in 3-flavor
///    fixed `allowed_origins` (preserving any existing valid custom IDs), and broken HKCU / Unix registration.
/// 2. Removes forbidden anti-recursion skill path (`~/.gemini/config/skills/gcb-dock`) if present,
///    and restores `~/.agents/skills/gcb-dock/SKILL.md` when external agents are configured.
/// 3. Optionally batch-connects detected or specified local IDEs (`connect_agents`).
pub fn run_setup_doctor_with_options(opts: DoctorOptions) -> UnifiedDoctorReport {
    let mut repaired_actions: Vec<String> = Vec::new();
    let mut connected_agents: Option<InstallAgentReport> = None;

    let initial_doctor = run_setup_doctor(&opts.install_dir, &opts.data_dir);
    let manifest_path = opts.install_dir.join(HOST_MANIFEST_FILENAME);
    let needs_native_fix = !initial_doctor.healthy || manifest_missing_builtin_origins(&manifest_path);

    if opts.fix && needs_native_fix {
        let mut combined_ids: Vec<String> = Vec::new();
        if !opts.extension_id.trim().is_empty() {
            if let Ok(explicit_ids) = resolve_allowed_extension_ids(&opts.extension_id) {
                for id in explicit_ids {
                    if !BUILTIN_FIXED_EXTENSION_IDS.contains(&id.as_str())
                        && !combined_ids.contains(&id)
                    {
                        combined_ids.push(id);
                    }
                }
            }
        }
        for existing_custom in read_existing_custom_extension_ids(&manifest_path) {
            if !combined_ids.contains(&existing_custom) {
                combined_ids.push(existing_custom);
            }
        }
        let ext_id_arg = combined_ids.join(",");
        let resolved_host_exe = opts
            .host_exe_path
            .clone()
            .filter(|p| p.is_file())
            .or_else(|| discover_host_executable(&opts.install_dir))
            .or_else(|| {
                std::env::current_exe().ok().filter(|p| {
                    p.file_stem()
                        .and_then(|s| s.to_str())
                        .map(|s| s.eq_ignore_ascii_case("gcb-host"))
                        .unwrap_or(false)
                })
            });

        if let Some(exe_path) = resolved_host_exe {
            match run_setup_register(RegisterOptions {
                extension_id: ext_id_arg,
                install_dir: opts.install_dir.clone(),
                data_dir: opts.data_dir.clone(),
                host_exe_path: Some(exe_path.clone()),
                initial_workspace: None,
                allow_send_to_gemini: true,
            }) {
                Ok(reg) => {
                    repaired_actions.push(format!(
                        "Rebuilt Native Messaging manifest '{}' -> '{}' with {} allowed_origins",
                        reg.manifest_path,
                        exe_path.display(),
                        reg.allowed_extension_ids.len()
                    ));
                    if reg.registry_written {
                        repaired_actions.push(format!(
                            "Updated platform NativeMessagingHosts registration ({})",
                            reg.registry_key
                        ));
                    }
                }
                Err(e) => {
                    repaired_actions.push(format!("Failed repairing Native Host manifest: {e}"));
                }
            }
        } else {
            repaired_actions.push(
                "Skipped manifest path repair: could not locate gcb-host executable (pass --host-exe <path>)"
                    .to_string(),
            );
        }
    }

    let home = resolve_user_home_dir(opts.home_override.as_deref())
        .unwrap_or_else(|_| PathBuf::from("."));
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

    if opts.fix {
        if forbidden_skill_path.exists() {
            let removed = if forbidden_skill_path.is_dir() {
                fs::remove_dir_all(&forbidden_skill_path).is_ok()
            } else {
                fs::remove_file(&forbidden_skill_path).is_ok()
            };
            if removed {
                repaired_actions.push(format!(
                    "Removed forbidden anti-recursion skill path '{}'",
                    forbidden_skill_path.display()
                ));
            }
        }

        let detected_now = detect_installed_agents(opts.home_override.as_deref());
        let any_agent_configured = detected_now.iter().any(|a| a.configured);
        if any_agent_configured && !skill_path.is_file() {
            if backup_and_write_file(&skill_path, GCB_DOCK_SKILL_MARKDOWN, false).is_ok() {
                repaired_actions.push(format!(
                    "Restored missing gcb-dock SKILL.md at '{}'",
                    skill_path.display()
                ));
            }
        }
    }

    if let Some(ref agent_target) = opts.connect_agents {
        let selector = if agent_target.trim().is_empty() {
            "auto"
        } else {
            agent_target.trim()
        };
        match run_install_agent_with_chrome_opts(
            selector,
            &opts.install_dir,
            opts.host_exe_path.as_deref(),
            opts.home_override.as_deref(),
            false,
            &AgentChromeEnvOptions::default(),
        ) {
            Ok(report) => {
                let names: Vec<String> = report.agents.iter().map(|a| a.agent.clone()).collect();
                repaired_actions.push(format!(
                    "Connected gcb-dock MCP for local agents: {}",
                    names.join(", ")
                ));
                connected_agents = Some(report);
            }
            Err(e) => {
                repaired_actions.push(format!("Failed connecting agents '{selector}': {e}"));
            }
        }
    }

    let final_doctor = run_setup_doctor(&opts.install_dir, &opts.data_dir);
    let detected_agents = detect_installed_agents(opts.home_override.as_deref());
    let daemon = inspect_daemon_health_json();

    let agy_cfg = detected_agents
        .iter()
        .find(|a| a.agent == "antigravity")
        .map(|a| a.configured)
        .unwrap_or(false);
    let cursor_cfg = detected_agents
        .iter()
        .find(|a| a.agent == "cursor")
        .map(|a| a.configured)
        .unwrap_or(false);
    let codex_cfg = detected_agents
        .iter()
        .find(|a| a.agent == "codex")
        .map(|a| a.configured)
        .unwrap_or(false);
    let claude_cfg = detected_agents
        .iter()
        .find(|a| a.agent == "claude")
        .map(|a| a.configured)
        .unwrap_or(false);

    UnifiedDoctorReport {
        doctor: final_doctor,
        fixed: opts.fix && !repaired_actions.is_empty(),
        repaired_actions,
        detected_agents,
        connected_agents,
        daemon,
        skill: json!({
            "path": skill_path.to_string_lossy(),
            "installed": skill_path.is_file(),
            "antiRecursionClean": !forbidden_skill_path.exists()
        }),
        agent_configs: json!({
            "antigravity": agy_cfg,
            "cursor": cursor_cfg,
            "codex": codex_cfg,
            "claude": claude_cfg
        }),
    }
}

fn inspect_daemon_health_json() -> Value {
    match crate::mcp_server::daemon_state::read_daemon_record() {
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
    }
}

pub fn run_doctor_agent(
    install_dir: &Path,
    data_dir: &Path,
    home_override: Option<&Path>,
) -> Value {
    let unified = run_setup_doctor_with_options(DoctorOptions {
        install_dir: install_dir.to_path_buf(),
        data_dir: data_dir.to_path_buf(),
        home_override: home_override.map(Path::to_path_buf),
        host_exe_path: None,
        extension_id: String::new(),
        fix: false,
        connect_agents: None,
    });
    json!({
        "nativeHost": unified.doctor,
        "daemon": unified.daemon,
        "skill": unified.skill,
        "agentConfigs": unified.agent_configs,
        "detectedAgents": unified.detected_agents
    })
}

/// V12 P2.2: One-click isolated Chrome profile initializer (`gcb-host init-profile`).
#[derive(Debug, Clone)]
pub struct InitProfileOptions {
    pub profile_dir: Option<PathBuf>,
    pub home_override: Option<PathBuf>,
    pub install_dir: PathBuf,
    pub host_exe_path: Option<PathBuf>,
    pub chrome_bin: Option<PathBuf>,
    pub start_url: Option<String>,
    pub bind_agent_target: Option<String>,
    pub create_desktop_shortcut: bool,
    pub dry_run: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InitProfileReport {
    pub ok: bool,
    pub profile_dir: String,
    pub created: bool,
    pub launcher_script_path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub desktop_shortcut_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub chrome_bin: Option<String>,
    pub start_url: String,
    pub install_agent_command: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub agent_binding: Option<InstallAgentReport>,
    pub next_steps: Vec<String>,
}

pub fn default_isolated_chrome_profile_dir(home_override: Option<&Path>) -> HostResult<PathBuf> {
    let home = resolve_user_home_dir(home_override)?;
    Ok(home.join(".gcb").join("chrome-profile"))
}

pub fn run_init_chrome_profile(opts: InitProfileOptions) -> HostResult<InitProfileReport> {
    let home = resolve_user_home_dir(opts.home_override.as_deref())?;
    let profile_dir = match opts.profile_dir {
        Some(p) if !p.as_os_str().is_empty() => p,
        _ => home.join(".gcb").join("chrome-profile"),
    };
    let gcb_dir = home.join(".gcb");
    let start_url = opts
        .start_url
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| crate::mcp_server::browser_launcher::DEFAULT_GEMINI_URL.to_string());
    let chrome_bin = crate::mcp_server::browser_launcher::discover_chrome_executable(
        opts.chrome_bin.as_deref(),
    );

    let existed_before = profile_dir.is_dir();
    if !opts.dry_run {
        fs::create_dir_all(&profile_dir).map_err(|e| {
            HostError::permission_denied(format!(
                "Failed creating isolated Chrome profile dir '{}': {e}",
                profile_dir.display()
            ))
        })?;
        fs::create_dir_all(&gcb_dir).map_err(|e| {
            HostError::permission_denied(format!(
                "Failed creating ~/.gcb dir '{}': {e}",
                gcb_dir.display()
            ))
        })?;
        // Chrome skips its first-run import dialog when a `First Run` marker file exists in user-data-dir.
        let first_run_marker = profile_dir.join("First Run");
        if !first_run_marker.exists() {
            let _ = fs::write(&first_run_marker, "");
        }
    }

    let profile_str = profile_dir.to_string_lossy().into_owned();
    let (launcher_path, launcher_body) = build_isolated_chrome_launcher(
        &gcb_dir,
        &profile_dir,
        chrome_bin.as_deref(),
        &start_url,
    );

    if !opts.dry_run {
        fs::write(&launcher_path, &launcher_body).map_err(|e| {
            HostError::permission_denied(format!(
                "Failed writing isolated Chrome launcher '{}': {e}",
                launcher_path.display()
            ))
        })?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&launcher_path, fs::Permissions::from_mode(0o755));
        }
    }

    let mut desktop_shortcut_path = None;
    if opts.create_desktop_shortcut {
        let desktop_dir = home.join("Desktop");
        if desktop_dir.is_dir() {
            let shortcut_name = if cfg!(windows) {
                "GCB-Isolated-Chrome.cmd"
            } else if cfg!(target_os = "macos") {
                "GCB-Isolated-Chrome.command"
            } else {
                "GCB-Isolated-Chrome.sh"
            };
            let shortcut_dest = desktop_dir.join(shortcut_name);
            if !opts.dry_run && fs::write(&shortcut_dest, &launcher_body).is_ok() {
                #[cfg(unix)]
                {
                    use std::os::unix::fs::PermissionsExt;
                    let _ = fs::set_permissions(&shortcut_dest, fs::Permissions::from_mode(0o755));
                }
            }
            desktop_shortcut_path = Some(shortcut_dest.to_string_lossy().into_owned());
        }
    }

    let install_agent_command = format!(
        "gcb-host install-agent all --chrome-user-data-dir \"{}\"",
        profile_str
    );

    let agent_binding = if let Some(ref target) = opts.bind_agent_target {
        let chrome_opts = AgentChromeEnvOptions {
            chrome_user_data_dir: Some(profile_str.clone()),
            chrome_profile_directory: None,
            chrome_bin: chrome_bin.as_ref().map(|p| p.to_string_lossy().into_owned()),
        };
        Some(run_install_agent_with_chrome_opts(
            target,
            &opts.install_dir,
            opts.host_exe_path.as_deref(),
            opts.home_override.as_deref(),
            opts.dry_run,
            &chrome_opts,
        )?)
    } else {
        None
    };

    let next_steps = vec![
        format!(
            "Launch the isolated browser via '{}'",
            launcher_path.display()
        ),
        "Sign in with your dedicated / secondary Google account (Gemini Web / AI Studio) and load the GCB Chrome extension."
            .to_string(),
        format!(
            "Bind external IDE agents to this isolated profile: {install_agent_command}"
        ),
    ];

    Ok(InitProfileReport {
        ok: true,
        profile_dir: profile_str,
        created: !existed_before,
        launcher_script_path: launcher_path.to_string_lossy().into_owned(),
        desktop_shortcut_path,
        chrome_bin: chrome_bin.map(|p| p.to_string_lossy().into_owned()),
        start_url,
        install_agent_command,
        agent_binding,
        next_steps,
    })
}

fn build_isolated_chrome_launcher(
    gcb_dir: &Path,
    profile_dir: &Path,
    chrome_bin: Option<&Path>,
    start_url: &str,
) -> (PathBuf, String) {
    let profile_str = profile_dir.to_string_lossy();
    #[cfg(windows)]
    {
        let launcher_path = gcb_dir.join("launch-gcb-chrome.cmd");
        let exe_expr = chrome_bin
            .map(|p| p.to_string_lossy().into_owned())
            .unwrap_or_else(|| {
                r"%ProgramFiles%\Google\Chrome\Application\chrome.exe".to_string()
            });
        let content = format!(
            "@echo off\r\nrem Gemini Coding Bridge - Isolated Chrome Profile Launcher (V12 P2.2)\r\nstart \"\" \"{exe_expr}\" --user-data-dir=\"{profile_str}\" --disable-background-timer-throttling --disable-renderer-backgrounding --disable-backgrounding-occluded-windows --disable-features=CalculateNativeWinOcclusion,IntensiveWakeUpThrottling \"{start_url}\"\r\n"
        );
        (launcher_path, content)
    }
    #[cfg(not(windows))]
    {
        let launcher_path = gcb_dir.join("launch-gcb-chrome.sh");
        let exe_expr = chrome_bin
            .map(|p| p.to_string_lossy().into_owned())
            .unwrap_or_else(|| {
                if cfg!(target_os = "macos") {
                    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome".to_string()
                } else {
                    "google-chrome".to_string()
                }
            });
        let safe_exe = exe_expr.replace('"', "\\\"");
        let safe_profile = profile_str.replace('"', "\\\"");
        let safe_url = start_url.replace('"', "\\\"");
        let content = format!(
            "#!/usr/bin/env bash\n# Gemini Coding Bridge - Isolated Chrome Profile Launcher (V12 P2.2)\nexec \"{safe_exe}\" \\\n  --user-data-dir=\"{safe_profile}\" \\\n  --disable-background-timer-throttling \\\n  --disable-renderer-backgrounding \\\n  --disable-backgrounding-occluded-windows \\\n  --disable-features=CalculateNativeWinOcclusion,IntensiveWakeUpThrottling \\\n  \"{safe_url}\" \"$@\"\n"
        );
        (launcher_path, content)
    }
}


#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FlowStudioLinkReport {
    pub ok: bool,
    pub downloads_flow_path: String,
    pub drive_flow_path: Option<String>,
    pub exists: bool,
    pub is_link_or_junction: bool,
    pub points_to_drive_target: bool,
    pub created: bool,
    pub authorized_in_gcb: bool,
    pub recommended_command: String,
    pub note: String,
}

pub(crate) fn resolve_user_downloads_dir(home_override: Option<&Path>) -> PathBuf {
    if let Some(h) = home_override {
        return h.join("Downloads");
    }
    #[cfg(windows)]
    {
        if let Ok(profile) = std::env::var("USERPROFILE") {
            if !profile.trim().is_empty() {
                return PathBuf::from(profile).join("Downloads");
            }
        }
    }
    if let Ok(home) = std::env::var("HOME") {
        if !home.trim().is_empty() {
            return PathBuf::from(home).join("Downloads");
        }
    }
    std::env::temp_dir().join("Downloads")
}

/// Returns the Chrome default `Downloads/FlowStudio` path used by `FlowDownloadRouter`.
pub fn resolve_downloads_flow_dir(home_override: Option<&Path>) -> PathBuf {
    resolve_user_downloads_dir(home_override).join("FlowStudio")
}

fn is_symlink_or_junction(path: &Path) -> bool {
    let Ok(meta) = fs::symlink_metadata(path) else {
        return false;
    };
    if meta.file_type().is_symlink() {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
        if (meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT) != 0 {
            return true;
        }
    }
    false
}

/// Inspects whether `Downloads/FlowStudio` is linked (via Windows `mklink /J` junction or POSIX symlink)
/// to the target Google Drive `FlowStudio` directory for zero-copy media delivery.
pub fn inspect_flow_studio_link(
    downloads_flow_dir: Option<&Path>,
    drive_flow_dir: Option<&Path>,
    home_override: Option<&Path>,
    data_dir: Option<&Path>,
) -> FlowStudioLinkReport {
    let dl_flow = downloads_flow_dir
        .map(Path::to_path_buf)
        .unwrap_or_else(|| resolve_user_downloads_dir(home_override).join("FlowStudio"));
    let exists = dl_flow.exists() || fs::symlink_metadata(&dl_flow).is_ok();
    let is_link = is_symlink_or_junction(&dl_flow);

    let points_to_target = match (exists, drive_flow_dir) {
        (true, Some(target)) if target.exists() => same_filesystem_path(&dl_flow, target),
        (true, None) => is_link,
        _ => false,
    };

    let authorized = data_dir
        .and_then(|d| WorkspaceRegistry::load(d).ok())
        .map(|reg| {
            reg.list_active().iter().any(|s| {
                reg.get_authorized(&s.workspace_id)
                    .ok()
                    .map(|full| {
                        same_filesystem_path(&full.root_path, &dl_flow)
                            || drive_flow_dir
                                .map(|t| same_filesystem_path(&full.root_path, t))
                                .unwrap_or(false)
                    })
                    .unwrap_or(false)
            })
        })
        .unwrap_or(false);

    let sample_drive = drive_flow_dir
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_else(|| {
            if cfg!(windows) {
                r"G:\我的云端硬盘\FlowStudio".to_string()
            } else {
                "~/Google Drive/My Drive/FlowStudio".to_string()
            }
        });

    let recommended_command = if cfg!(windows) {
        format!(
            r#"mklink /J "{}" "{}""#,
            dl_flow.to_string_lossy(),
            sample_drive
        )
    } else {
        format!(
            r#"ln -s "{}" "{}""#,
            sample_drive,
            dl_flow.to_string_lossy()
        )
    };

    let ok = exists && is_link && (drive_flow_dir.is_none() || points_to_target);
    let note = if ok {
        "Downloads/FlowStudio directory link is active and ready for zero-copy Google Drive sync.".to_string()
    } else if exists && !is_link {
        "Downloads/FlowStudio exists as a regular directory (not a Google Drive junction/symlink). Move existing files to Drive first if you want zero-copy cloud sync.".to_string()
    } else {
        "Downloads/FlowStudio link is not configured yet; run `gcb-host init-flow-studio --drive-dir <path>` or the recommended command.".to_string()
    };

    FlowStudioLinkReport {
        ok,
        downloads_flow_path: dl_flow.to_string_lossy().into_owned(),
        drive_flow_path: drive_flow_dir.map(|p| p.to_string_lossy().into_owned()),
        exists,
        is_link_or_junction: is_link,
        points_to_drive_target: points_to_target,
        created: false,
        authorized_in_gcb: authorized,
        recommended_command,
        note,
    }
}

/// Creates the Google Drive `FlowStudio/_assets` directory, links `Downloads/FlowStudio` -> `Drive/FlowStudio`
/// (`mklink /J` on Windows without requiring admin elevation; `symlink` on Unix/macOS), and optionally authorizes it in GCB.
pub fn setup_flow_studio_link(
    downloads_flow_dir: Option<&Path>,
    drive_flow_dir: &Path,
    home_override: Option<&Path>,
    data_dir: Option<&Path>,
    dry_run: bool,
) -> HostResult<FlowStudioLinkReport> {
    let dl_flow = downloads_flow_dir
        .map(Path::to_path_buf)
        .unwrap_or_else(|| resolve_user_downloads_dir(home_override).join("FlowStudio"));

    if dry_run {
        return Ok(inspect_flow_studio_link(
            Some(&dl_flow),
            Some(drive_flow_dir),
            home_override,
            data_dir,
        ));
    }

    fs::create_dir_all(drive_flow_dir.join("_assets")).map_err(|e| {
        HostError::unknown_outcome(format!(
            "Failed creating Google Drive FlowStudio directory '{}': {e}",
            drive_flow_dir.display()
        ))
    })?;

    if let Some(dl_parent) = dl_flow.parent() {
        fs::create_dir_all(dl_parent).map_err(|e| {
            HostError::unknown_outcome(format!(
                "Failed creating Downloads parent directory '{}': {e}",
                dl_parent.display()
            ))
        })?;
    }

    let mut created = false;
    let already_exists = dl_flow.exists() || fs::symlink_metadata(&dl_flow).is_ok();
    if already_exists {
        if !same_filesystem_path(&dl_flow, drive_flow_dir) {
            return Err(HostError::patch_conflict(format!(
                "Downloads path '{}' already exists and does not point to '{}'",
                dl_flow.display(),
                drive_flow_dir.display()
            )));
        }
    } else {
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            let dl_str = dl_flow.to_string_lossy();
            let drive_str = drive_flow_dir.to_string_lossy();
            if dl_str.contains('"') || drive_str.contains('"') {
                return Err(HostError::invalid_path(
                    "Downloads/FlowStudio or Google Drive path must not contain double-quote characters",
                ));
            }
            // Quote the entire cmd /C payload in outer quotes so paths containing spaces on BOTH
            // sides (e.g. `C:\Users\My Name\Downloads\FlowStudio` and `G:\My Drive\FlowStudio`)
            // are never mangled by cmd.exe's quote-stripping rules, and capture stdout/stderr
            // so `Junction created for ...` never pollutes JSON CLI output.
            let raw_cmd = format!(r#"/C "mklink /J "{dl_str}" "{drive_str}"""#);
            let output = std::process::Command::new("cmd")
                .raw_arg(raw_cmd)
                .output()
                .map_err(|e| {
                    HostError::unknown_outcome(format!("Failed invoking cmd mklink /J: {e}"))
                })?;
            if !output.status.success() {
                let err_detail = String::from_utf8_lossy(&output.stderr).trim().to_string();
                let out_detail = String::from_utf8_lossy(&output.stdout).trim().to_string();
                let detail = if !err_detail.is_empty() {
                    err_detail
                } else {
                    out_detail
                };
                return Err(HostError::unknown_outcome(format!(
                    "mklink /J failed linking '{}' -> '{}': {}",
                    dl_flow.display(),
                    drive_flow_dir.display(),
                    detail
                )));
            }
            created = true;
        }
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(drive_flow_dir, &dl_flow).map_err(|e| {
                HostError::unknown_outcome(format!(
                    "Failed creating symlink '{}' -> '{}': {e}",
                    dl_flow.display(),
                    drive_flow_dir.display()
                ))
            })?;
            created = true;
        }
    }

    let mut auth_error: Option<String> = None;
    if let Some(d_dir) = data_dir {
        if let Err(err) = run_authorize_dir(d_dir, drive_flow_dir, true) {
            auth_error = Some(err.to_string());
        }
    }

    let mut report = inspect_flow_studio_link(
        Some(&dl_flow),
        Some(drive_flow_dir),
        home_override,
        data_dir,
    );
    report.created = created;
    if let Some(err_msg) = auth_error {
        report.note = format!("{} (Workspace auto-authorization warning: {err_msg})", report.note);
    }
    Ok(report)
}

/// Shared CLI dispatcher for `gcb-host` setup & management subcommands (`install`, `download-extension`,
/// `install-agent`, `resolve-workspace`, `authorize-dir`, `doctor-agent`, `init-profile`, `init-flow-studio`).
pub fn try_handle_v8_agent_cli(args: &[String]) -> Option<i32> {
    let sub = args.get(1)?.as_str();
    if !matches!(
        sub,
        "install"
            | "download-extension"
            | "install-extension"
            | "install-agent"
            | "resolve-workspace"
            | "authorize-dir"
            | "doctor-agent"
            | "init-profile"
            | "init-flow-studio"
    ) {
        return None;
    }

    let default_dir = crate::resolve_default_data_dir();
    let mut install_dir = default_dir.clone();
    let mut install_dir_explicit = false;
    let mut data_dir = default_dir;
    let mut data_dir_explicit = false;
    let mut bin_dir: Option<PathBuf> = None;
    let mut no_bin_links = false;
    let mut host_exe: Option<PathBuf> = None;
    let mut home_dir: Option<PathBuf> = None;
    let mut dry_run = false;
    let mut fix = false;
    let mut connect_agents: Option<String> = None;
    let mut extension_id = String::new();
    let mut allow_subdirs = false;
    let mut dir_arg: Option<String> = None;
    let mut profile_dir: Option<PathBuf> = None;
    let mut drive_dir: Option<PathBuf> = None;
    let mut downloads_dir: Option<PathBuf> = None;
    let mut check_only = false;
    let mut start_url: Option<String> = None;
    let mut bind_agent_target: Option<String> = None;
    let mut desktop_shortcut = false;
    let mut chrome_opts = AgentChromeEnvOptions::default();
    let mut version_arg: Option<String> = None;
    let mut strict_version = false;
    let mut repo_arg: Option<String> = None;
    let mut base_url_arg: Option<String> = None;
    let mut local_zip: Option<PathBuf> = None;
    let mut local_dir: Option<PathBuf> = None;
    let mut expected_sha256: Option<String> = None;
    let mut extension_dir_override: Option<PathBuf> = None;
    let mut workspace_arg: Option<PathBuf> = None;
    let mut skip_extension = false;
    let mut skip_register = false;
    let mut skip_verify = false;
    let mut no_copy_host = false;
    let mut open_dir = false;
    let mut json_output = false;
    let mut positional: Vec<String> = Vec::new();

    let mut i = 2;
    while i < args.len() {
        match args[i].as_str() {
            "--install-dir" if i + 1 < args.len() => {
                install_dir = PathBuf::from(&args[i + 1]);
                install_dir_explicit = true;
                i += 2;
            }
            "--data-dir" if i + 1 < args.len() => {
                data_dir = PathBuf::from(&args[i + 1]);
                data_dir_explicit = true;
                i += 2;
            }
            "--bin-dir" if i + 1 < args.len() => {
                bin_dir = Some(PathBuf::from(&args[i + 1]));
                i += 2;
            }
            "--no-bin-links" => {
                no_bin_links = true;
                i += 1;
            }
            "--host-exe" if i + 1 < args.len() => {
                host_exe = Some(PathBuf::from(&args[i + 1]));
                i += 2;
            }
            "--home-dir" if i + 1 < args.len() => {
                home_dir = Some(PathBuf::from(&args[i + 1]));
                i += 2;
            }
            "--extension-id" if i + 1 < args.len() => {
                extension_id = args[i + 1].clone();
                i += 2;
            }
            "--extension-dir" if i + 1 < args.len() => {
                extension_dir_override = Some(PathBuf::from(&args[i + 1]));
                i += 2;
            }
            "--extension-zip" | "--zip" if i + 1 < args.len() => {
                local_zip = Some(PathBuf::from(&args[i + 1]));
                i += 2;
            }
            "--local-dir" | "--from-dir" | "--extension-src" if i + 1 < args.len() => {
                local_dir = Some(PathBuf::from(&args[i + 1]));
                i += 2;
            }
            "--sha256" if i + 1 < args.len() => {
                expected_sha256 = Some(args[i + 1].clone());
                i += 2;
            }
            "--version" if i + 1 < args.len() => {
                version_arg = Some(args[i + 1].clone());
                i += 2;
            }
            "--strict-version" => {
                strict_version = true;
                i += 1;
            }
            "--repo" if i + 1 < args.len() => {
                repo_arg = Some(args[i + 1].clone());
                i += 2;
            }
            "--base-url" if i + 1 < args.len() => {
                base_url_arg = Some(args[i + 1].clone());
                i += 2;
            }
            "--workspace" if i + 1 < args.len() => {
                workspace_arg = Some(PathBuf::from(&args[i + 1]));
                i += 2;
            }
            "--skip-extension" => {
                skip_extension = true;
                i += 1;
            }
            "--skip-register" => {
                skip_register = true;
                i += 1;
            }
            "--skip-verify" | "--no-verify" => {
                skip_verify = true;
                i += 1;
            }
            "--no-copy-host" => {
                no_copy_host = true;
                i += 1;
            }
            "--open-dir" => {
                open_dir = true;
                i += 1;
            }
            "--json" => {
                json_output = true;
                i += 1;
            }
            "--dir" if i + 1 < args.len() => {
                dir_arg = Some(args[i + 1].clone());
                i += 2;
            }
            "--drive-dir" if i + 1 < args.len() => {
                drive_dir = Some(PathBuf::from(&args[i + 1]));
                i += 2;
            }
            "--downloads-dir" if i + 1 < args.len() => {
                downloads_dir = Some(PathBuf::from(&args[i + 1]));
                i += 2;
            }
            "--check" => {
                check_only = true;
                i += 1;
            }
            "--profile-dir" if i + 1 < args.len() => {
                profile_dir = Some(PathBuf::from(&args[i + 1]));
                i += 2;
            }
            "--url" | "--start-url" if i + 1 < args.len() => {
                start_url = Some(args[i + 1].clone());
                i += 2;
            }
            "--bind-agent" | "--agent" if i + 1 < args.len() => {
                bind_agent_target = Some(args[i + 1].clone());
                connect_agents = Some(args[i + 1].clone());
                i += 2;
            }
            "--connect-agents" => {
                connect_agents = Some("auto".to_string());
                i += 1;
            }
            "--desktop-shortcut" => {
                desktop_shortcut = true;
                i += 1;
            }
            "--fix" => {
                fix = true;
                i += 1;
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
        "install" => {
            if install_dir_explicit && !data_dir_explicit {
                data_dir = install_dir.clone();
            }
            let effective_bin_dir = if no_bin_links {
                None
            } else if bin_dir.is_some() {
                bin_dir
            } else {
                #[cfg(unix)]
                {
                    resolve_user_home_dir(home_dir.as_deref())
                        .ok()
                        .map(|h| h.join(".local").join("bin"))
                }
                #[cfg(not(unix))]
                {
                    None
                }
            };

            let ext_opts = ExtensionInstallOptions {
                install_dir: install_dir.clone(),
                extension_dir: extension_dir_override,
                version: version_arg,
                strict_version,
                repo: repo_arg,
                base_url: base_url_arg,
                local_zip,
                local_dir,
                expected_sha256,
                skip_verify,
            };

            match run_unified_setup_install(UnifiedInstallOptions {
                install_dir,
                data_dir,
                bin_dir: effective_bin_dir,
                home_override: home_dir,
                source_host_exe: host_exe,
                copy_host_to_install_dir: !no_copy_host,
                extension_id,
                initial_workspace: workspace_arg,
                allow_send_to_gemini: true,
                skip_extension,
                skip_register,
                extension_opts: ext_opts,
                agent_target: bind_agent_target,
            }) {
                Ok(report) => {
                    if json_output {
                        println!(
                            "{}",
                            serde_json::to_string_pretty(&report).unwrap_or_default()
                        );
                    } else {
                        println!("{}", format_unified_install_human_summary(&report));
                    }
                    if open_dir {
                        let _ = open_directory_in_file_manager(Path::new(&report.extension_dir));
                    }
                    Some(if report.ok { 0 } else { 2 })
                }
                Err(err) => {
                    eprintln!("[install 失败] {err}");
                    Some(1)
                }
            }
        }
        "download-extension" | "install-extension" => {
            let ext_opts = ExtensionInstallOptions {
                install_dir,
                extension_dir: extension_dir_override,
                version: version_arg,
                strict_version,
                repo: repo_arg,
                base_url: base_url_arg,
                local_zip,
                local_dir,
                expected_sha256,
                skip_verify,
            };
            match install_chrome_extension(ext_opts) {
                Ok(report) => {
                    if json_output {
                        println!(
                            "{}",
                            serde_json::to_string_pretty(&report).unwrap_or_default()
                        );
                    } else {
                        println!("[OK] Chrome 扩展已解压至: {}", report.extension_dir);
                        if let Some(ref note) = report.note {
                            println!("     提示: {note}");
                        }
                        for step in &report.browser_steps {
                            println!("  {step}");
                        }
                    }
                    if open_dir {
                        let _ = open_directory_in_file_manager(Path::new(&report.extension_dir));
                    }
                    Some(0)
                }
                Err(err) => {
                    eprintln!("[download-extension 失败] {err}");
                    Some(1)
                }
            }
        }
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
                eprintln!("Usage: gcb-host authorize-dir <path> [--allow-subdirectories]");
                return Some(1);
            }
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
                eprintln!("Usage: gcb-host resolve-workspace --dir <path>");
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
        "doctor-agent" => {
            if fix || connect_agents.is_some() {
                let report = run_setup_doctor_with_options(DoctorOptions {
                    install_dir,
                    data_dir,
                    home_override: home_dir,
                    host_exe_path: host_exe,
                    extension_id,
                    fix,
                    connect_agents,
                });
                let healthy = report.doctor.healthy;
                println!(
                    "{}",
                    serde_json::to_string_pretty(&report).unwrap_or_default()
                );
                Some(if healthy { 0 } else { 2 })
            } else {
                let report = run_doctor_agent(&install_dir, &data_dir, home_dir.as_deref());
                println!(
                    "{}",
                    serde_json::to_string_pretty(&report).unwrap_or_default()
                );
                Some(0)
            }
        }
        "init-profile" => {
            let resolved_profile = profile_dir
                .or_else(|| dir_arg.map(PathBuf::from))
                .or_else(|| positional.into_iter().next().map(PathBuf::from));
            match run_init_chrome_profile(InitProfileOptions {
                profile_dir: resolved_profile,
                home_override: home_dir,
                install_dir,
                host_exe_path: host_exe,
                chrome_bin: chrome_opts.chrome_bin.map(PathBuf::from),
                start_url,
                bind_agent_target,
                create_desktop_shortcut: desktop_shortcut,
                dry_run,
            }) {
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
        "init-flow-studio" => {
            let resolved_drive = drive_dir
                .or_else(|| dir_arg.map(PathBuf::from))
                .or_else(|| positional.into_iter().next().map(PathBuf::from));
            if check_only || resolved_drive.is_none() {
                let report = inspect_flow_studio_link(
                    downloads_dir.as_deref(),
                    resolved_drive.as_deref(),
                    home_dir.as_deref(),
                    Some(&data_dir),
                );
                println!(
                    "{}",
                    serde_json::to_string_pretty(&report).unwrap_or_default()
                );
                return Some(if report.ok { 0 } else { 2 });
            }
            match setup_flow_studio_link(
                downloads_dir.as_deref(),
                resolved_drive.as_deref().unwrap(),
                home_dir.as_deref(),
                Some(&data_dir),
                dry_run,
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
        _ => None,
    }
}
