use crate::error::{HostError, HostResult};
use crate::setup::BUILTIN_GOOGLE_EXTENSION_ID;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::fs::{self, File};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Arc;

pub const DEFAULT_GITHUB_REPO: &str = "winse/gemini-coding-bridge";
pub const EXTENSION_DIR_NAME: &str = "extension";
const MAX_EXTENSION_ZIP_BYTES: u64 = 50 * 1024 * 1024;
const MAX_EXTENSION_UNCOMPRESSED_BYTES: u64 = 150 * 1024 * 1024;
const MAX_EXTENSION_ZIP_ENTRIES: usize = 5_000;

#[derive(Debug, Clone)]
pub struct ExtensionProgress {
    pub percent: u8,
    pub message: String,
}

pub type ExtensionProgressCallback = Arc<dyn Fn(ExtensionProgress) + Send + Sync>;

fn emit_progress(
    cb: &Option<ExtensionProgressCallback>,
    percent: u8,
    message: impl Into<String>,
) {
    if let Some(ref f) = cb {
        f(ExtensionProgress {
            percent: percent.min(100),
            message: message.into(),
        });
    }
}

fn parse_curl_progress_percent(chunk: &str) -> Option<f32> {
    let pct_pos = chunk.rfind('%')?;
    let before = &chunk[..pct_pos];
    let num_str: String = before
        .chars()
        .rev()
        .take_while(|c| c.is_ascii_digit() || *c == '.')
        .collect::<String>()
        .chars()
        .rev()
        .collect();
    if num_str.is_empty() {
        return None;
    }
    num_str.parse::<f32>().ok().filter(|v| (0.0..=100.0).contains(v))
}

#[derive(Debug, Clone)]
pub struct ExtensionInstallOptions {
    pub install_dir: PathBuf,
    pub extension_dir: Option<PathBuf>,
    /// Release tag (e.g. `v0.3.65`, `0.3.65`, or `latest`). `None` defaults to `v{HOST_VERSION}`.
    pub version: Option<String>,
    /// When `false` and the default `v{HOST_VERSION}` release is not published yet (HTTP 404),
    /// automatically falls back to GitHub's `releases/latest`.
    pub strict_version: bool,
    pub repo: Option<String>,
    /// Optional base URL override (e.g. mirror or local test HTTP server) serving `<asset>.zip` and `SHA256SUMS.txt`.
    pub base_url: Option<String>,
    /// Optional offline local `.zip` path (skips network download).
    pub local_zip: Option<PathBuf>,
    /// Optional local unpacked extension directory for debugging/local builds (skips network download).
    pub local_dir: Option<PathBuf>,
    /// Optional expected SHA-256 hex digest when installing from `local_zip`.
    pub expected_sha256: Option<String>,
    pub skip_verify: bool,
}

impl ExtensionInstallOptions {
    pub fn for_install_dir(install_dir: PathBuf) -> Self {
        Self {
            install_dir,
            extension_dir: None,
            version: None,
            strict_version: false,
            repo: None,
            base_url: None,
            local_zip: None,
            local_dir: None,
            expected_sha256: None,
            skip_verify: false,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtensionInstallReport {
    pub ok: bool,
    pub version: Option<String>,
    pub manifest_version: Option<String>,
    pub tag: Option<String>,
    pub asset_name: String,
    pub source: String,
    pub extension_dir: String,
    pub manifest_path: String,
    pub sha256: String,
    pub sha256_verified: bool,
    pub entry_count: usize,
    pub extension_id_hint: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
    pub browser_steps: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct InstalledExtensionStatus {
    pub installed: bool,
    pub extension_dir: String,
    pub manifest_path: String,
    pub version: Option<String>,
    pub name: Option<String>,
    pub has_fixed_key: bool,
}

#[derive(Debug, Clone)]
pub struct ZipSafetySummary {
    pub entry_count: usize,
    pub total_uncompressed_bytes: u64,
    pub has_manifest_json: bool,
}

pub fn resolve_extension_dir(install_dir: &Path, override_dir: Option<&Path>) -> PathBuf {
    match override_dir {
        Some(p) if !p.as_os_str().is_empty() => p.to_path_buf(),
        _ => install_dir.join(EXTENSION_DIR_NAME),
    }
}

pub fn extension_asset_name(tag: &str) -> String {
    let normalized = normalize_release_tag(tag);
    format!("gemini-coding-bridge-extension-{normalized}-google-chrome.zip")
}

pub fn normalize_release_tag(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.eq_ignore_ascii_case("latest") {
        "latest".to_string()
    } else if trimmed.starts_with('v') {
        trimmed.to_string()
    } else {
        format!("v{trimmed}")
    }
}

pub fn inspect_installed_extension(
    install_dir: &Path,
    override_dir: Option<&Path>,
) -> InstalledExtensionStatus {
    let ext_dir = resolve_extension_dir(install_dir, override_dir);
    let manifest_path = ext_dir.join("manifest.json");
    let mut status = InstalledExtensionStatus {
        installed: false,
        extension_dir: ext_dir.to_string_lossy().into_owned(),
        manifest_path: manifest_path.to_string_lossy().into_owned(),
        version: None,
        name: None,
        has_fixed_key: false,
    };

    let Ok(raw) = fs::read_to_string(&manifest_path) else {
        return status;
    };
    let Ok(val) = serde_json::from_str::<Value>(&raw) else {
        return status;
    };
    let is_mv3 = val.get("manifest_version").and_then(Value::as_u64) == Some(3);
    if !is_mv3 {
        return status;
    }
    status.installed = true;
    status.version = val
        .get("version")
        .and_then(Value::as_str)
        .map(str::to_string);
    status.name = val.get("name").and_then(Value::as_str).map(str::to_string);
    status.has_fixed_key = val
        .get("key")
        .and_then(Value::as_str)
        .map(|k| !k.trim().is_empty())
        .unwrap_or(false);
    status
}

pub fn sha256_hex_file(path: &Path) -> HostResult<String> {
    let mut file = File::open(path).map_err(|e| {
        HostError::permission_denied(format!("无法读取文件 '{}': {e}", path.display()))
    })?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = file.read(&mut buf).map_err(|e| {
            HostError::unknown_outcome(format!("计算 SHA-256 时读取 '{}' 失败: {e}", path.display()))
        })?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hex::encode(hasher.finalize()))
}

/// Parses a standard `sha256sum` / `shasum -a 256` manifest line for `asset_name`.
pub fn parse_sha256sums_entry(sums_content: &str, asset_name: &str) -> Option<String> {
    for line in sums_content.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let mut parts = trimmed.splitn(2, char::is_whitespace);
        let hash = parts.next()?.trim();
        let rest = parts.next()?.trim();
        if hash.len() != 64 || !hash.bytes().all(|b| b.is_ascii_hexdigit()) {
            continue;
        }
        let name = rest
            .strip_prefix('*')
            .unwrap_or(rest)
            .strip_prefix("./")
            .unwrap_or_else(|| rest.strip_prefix('*').unwrap_or(rest));
        if name == asset_name {
            return Some(hash.to_ascii_lowercase());
        }
    }
    None
}

fn read_u16_le(bytes: &[u8], offset: usize) -> Option<u16> {
    let slice = bytes.get(offset..offset + 2)?;
    Some(u16::from_le_bytes([slice[0], slice[1]]))
}

fn read_u32_le(bytes: &[u8], offset: usize) -> Option<u32> {
    let slice = bytes.get(offset..offset + 4)?;
    Some(u32::from_le_bytes([slice[0], slice[1], slice[2], slice[3]]))
}

fn is_safe_zip_entry_name(name: &str) -> bool {
    if name.is_empty() || name.contains('\0') {
        return false;
    }
    if name.starts_with('/') || name.starts_with('\\') {
        return false;
    }
    // Reject Windows drive-letter paths like C:\... or C:/...
    let b = name.as_bytes();
    if b.len() >= 2 && b[0].is_ascii_alphabetic() && b[1] == b':' {
        return false;
    }
    for segment in name.split(['/', '\\']) {
        if segment == ".." {
            return false;
        }
    }
    true
}

/// Validates ZIP structure, prevents Zip-Slip traversal, symlinks, and Zip-Bombs in pure Rust
/// before delegating extraction to the OS archive tool.
pub fn validate_zip_archive_safety(zip_path: &Path) -> HostResult<ZipSafetySummary> {
    let meta = fs::metadata(zip_path).map_err(|e| {
        HostError::invalid_args(format!("无法读取扩展压缩包 '{}': {e}", zip_path.display()))
    })?;
    if !meta.is_file() {
        return Err(HostError::invalid_args(format!(
            "扩展压缩包路径不是有效文件: '{}'",
            zip_path.display()
        )));
    }
    if meta.len() < 22 {
        return Err(HostError::invalid_protocol(
            "下载的文件不是有效的 ZIP 压缩包（文件过小）",
        ));
    }
    if meta.len() > MAX_EXTENSION_ZIP_BYTES {
        return Err(HostError::invalid_protocol(format!(
            "扩展压缩包体积过大（{} 字节，超过上限 {} 字节）",
            meta.len(),
            MAX_EXTENSION_ZIP_BYTES
        )));
    }

    let data = fs::read(zip_path).map_err(|e| {
        HostError::unknown_outcome(format!("读取扩展压缩包 '{}' 失败: {e}", zip_path.display()))
    })?;

    // Locate End of Central Directory (EOCD) signature: 0x06054b50
    let search_start = data.len().saturating_sub(65_557);
    let mut eocd_pos: Option<usize> = None;
    let mut pos = data.len() - 22;
    loop {
        if data[pos..pos + 4] == [0x50, 0x4b, 0x05, 0x06] {
            let comment_len = read_u16_le(&data, pos + 20).unwrap_or(0) as usize;
            if pos + 22 + comment_len == data.len() {
                eocd_pos = Some(pos);
                break;
            }
        }
        if pos == search_start {
            break;
        }
        pos -= 1;
    }

    let eocd = eocd_pos.ok_or_else(|| {
        HostError::invalid_protocol("文件校验失败：缺少 ZIP End of Central Directory 记录（不是有效 ZIP 压缩包）")
    })?;

    let cd_entries = read_u16_le(&data, eocd + 10).unwrap_or(0) as usize;
    let cd_size = read_u32_le(&data, eocd + 12).unwrap_or(0) as usize;
    let cd_offset = read_u32_le(&data, eocd + 16).unwrap_or(0) as usize;

    if cd_entries == 0 || cd_entries > MAX_EXTENSION_ZIP_ENTRIES {
        return Err(HostError::invalid_protocol(format!(
            "ZIP 压缩包条目数异常: {cd_entries}（允许 1..={MAX_EXTENSION_ZIP_ENTRIES}）"
        )));
    }
    let cd_end = cd_offset.checked_add(cd_size).ok_or_else(|| {
        HostError::invalid_protocol("ZIP Central Directory 偏移量溢出")
    })?;
    if cd_end > eocd {
        return Err(HostError::invalid_protocol(
            "ZIP Central Directory 范围越界，压缩包可能已损坏",
        ));
    }

    let mut cursor = cd_offset;
    let mut total_uncompressed: u64 = 0;
    let mut has_manifest_json = false;

    for _ in 0..cd_entries {
        if cursor + 46 > cd_end || data[cursor..cursor + 4] != [0x50, 0x4b, 0x01, 0x02] {
            return Err(HostError::invalid_protocol(
                "ZIP Central Directory 条目头损坏",
            ));
        }
        let version_made_by = read_u16_le(&data, cursor + 4).unwrap_or(0);
        let uncompressed_size = read_u32_le(&data, cursor + 24).unwrap_or(0) as u64;
        let name_len = read_u16_le(&data, cursor + 28).unwrap_or(0) as usize;
        let extra_len = read_u16_le(&data, cursor + 30).unwrap_or(0) as usize;
        let comment_len = read_u16_le(&data, cursor + 32).unwrap_or(0) as usize;
        let ext_attr = read_u32_le(&data, cursor + 38).unwrap_or(0);

        let name_start = cursor + 46;
        let name_end = name_start + name_len;
        let next_cursor = name_end + extra_len + comment_len;
        if next_cursor > cd_end {
            return Err(HostError::invalid_protocol(
                "ZIP 条目名称或扩展字段越界",
            ));
        }

        let name = std::str::from_utf8(&data[name_start..name_end]).map_err(|_| {
            HostError::invalid_protocol("ZIP 包含非 UTF-8 路径，已拒绝解压")
        })?;
        if !is_safe_zip_entry_name(name) {
            return Err(HostError::permission_denied(format!(
                "检测到不安全的 ZIP 路径条目（拒绝 Zip-Slip）: '{name}'"
            )));
        }

        // Reject Unix symlinks packed inside ZIP (external file attributes mode S_IFLNK = 0o120000)
        if (version_made_by >> 8) == 3 {
            let unix_file_type = (ext_attr >> 16) & 0o170000;
            if unix_file_type == 0o120000 {
                return Err(HostError::permission_denied(format!(
                    "扩展压缩包中禁止包含符号链接条目: '{name}'"
                )));
            }
        }

        total_uncompressed = total_uncompressed.saturating_add(uncompressed_size);
        if total_uncompressed > MAX_EXTENSION_UNCOMPRESSED_BYTES {
            return Err(HostError::invalid_protocol(format!(
                "ZIP 解压后总大小超出安全上限（>{MAX_EXTENSION_UNCOMPRESSED_BYTES} 字节）"
            )));
        }

        let norm = name.replace('\\', "/");
        if norm == "manifest.json"
            || (norm.ends_with("/manifest.json") && norm.matches('/').count() == 1)
        {
            has_manifest_json = true;
        }

        cursor = next_cursor;
    }

    if !has_manifest_json {
        return Err(HostError::invalid_protocol(
            "压缩包中未找到 Chrome 扩展清单 manifest.json，请确认是否为官方扩展包",
        ));
    }

    Ok(ZipSafetySummary {
        entry_count: cd_entries,
        total_uncompressed_bytes: total_uncompressed,
        has_manifest_json,
    })
}

enum DownloadOutcome {
    Ok,
    NotFound,
}

fn configure_hidden_command(cmd: &mut Command) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let _ = cmd;
}

fn resolve_curl_binary() -> PathBuf {
    #[cfg(windows)]
    {
        let sys_curl = PathBuf::from(r"C:\Windows\System32\curl.exe");
        if sys_curl.is_file() {
            return sys_curl;
        }
        PathBuf::from("curl.exe")
    }
    #[cfg(not(windows))]
    {
        PathBuf::from("curl")
    }
}

fn download_url_to_file(
    url: &str,
    dest: &Path,
    extra_headers: &[(&str, &str)],
    progress: Option<(&ExtensionProgressCallback, u8, u8, &str)>,
) -> HostResult<DownloadOutcome> {
    let curl = resolve_curl_binary();
    let mut cmd = Command::new(&curl);
    configure_hidden_command(&mut cmd);
    if progress.is_some() {
        cmd.args([
            "-#",
            "-L",
            "--connect-timeout",
            "15",
            "--max-time",
            "180",
            "--retry",
            "2",
            "--retry-delay",
            "1",
            "-A",
            "gemini-coding-bridge-setup",
            "-w",
            "%{http_code}",
            "-o",
        ]);
    } else {
        cmd.args([
            "-sS",
            "-L",
            "--connect-timeout",
            "15",
            "--max-time",
            "180",
            "--retry",
            "2",
            "--retry-delay",
            "1",
            "-A",
            "gemini-coding-bridge-setup",
            "-w",
            "%{http_code}",
            "-o",
        ]);
    }
    cmd.arg(dest);
    for (k, v) in extra_headers {
        cmd.arg("-H").arg(format!("{k}: {v}"));
    }
    cmd.arg(url);

    if let Some((cb, start_pct, end_pct, label)) = progress {
        cmd.stdout(Stdio::piped()).stderr(Stdio::piped());
        let mut child = match cmd.spawn() {
            Ok(c) => c,
            Err(spawn_err) if spawn_err.kind() == std::io::ErrorKind::NotFound => {
                return download_url_fallback(url, dest);
            }
            Err(err) => {
                return Err(HostError::unknown_outcome(format!(
                    "调用下载工具失败 ({url}): {err}"
                )));
            }
        };
        let mut stderr_pipe = child.stderr.take();
        let mut stdout_pipe = child.stdout.take();
        let cb_clone = Arc::clone(cb);
        let label_owned = label.to_string();
        let stderr_reader = std::thread::spawn(move || -> String {
            let mut captured = Vec::new();
            let mut line_buf = Vec::new();
            let mut last_reported: u8 = 255;
            if let Some(mut pipe) = stderr_pipe.take() {
                let mut buf = [0u8; 256];
                while let Ok(n) = pipe.read(&mut buf) {
                    if n == 0 {
                        break;
                    }
                    for &b in &buf[..n] {
                        if b == b'\r' || b == b'\n' {
                            if !line_buf.is_empty() {
                                let text = String::from_utf8_lossy(&line_buf).to_string();
                                if let Some(raw_pct) = parse_curl_progress_percent(&text) {
                                    let span = end_pct.saturating_sub(start_pct) as f32;
                                    let mapped = (start_pct as f32 + span * (raw_pct / 100.0))
                                        .round()
                                        .clamp(start_pct as f32, end_pct as f32)
                                        as u8;
                                    let raw_int = raw_pct.round().clamp(0.0, 100.0) as u8;
                                    if raw_int != last_reported {
                                        last_reported = raw_int;
                                        cb_clone(ExtensionProgress {
                                            percent: mapped,
                                            message: format!("{label_owned} ({raw_int}%)"),
                                        });
                                    }
                                } else if !text.trim().is_empty() && !text.contains('#') {
                                    captured.extend_from_slice(text.as_bytes());
                                    captured.push(b'\n');
                                }
                                line_buf.clear();
                            }
                        } else {
                            line_buf.push(b);
                        }
                    }
                }
                if !line_buf.is_empty() {
                    let text = String::from_utf8_lossy(&line_buf).to_string();
                    if !text.trim().is_empty() && !text.contains('#') {
                        captured.extend_from_slice(text.as_bytes());
                    }
                }
            }
            String::from_utf8_lossy(&captured).trim().to_string()
        });

        let mut stdout_str = String::new();
        if let Some(mut pipe) = stdout_pipe.take() {
            let _ = pipe.read_to_string(&mut stdout_str);
        }
        let status = child.wait().map_err(|e| {
            HostError::unknown_outcome(format!("等待下载进程结束失败 ({url}): {e}"))
        })?;
        let stderr = stderr_reader.join().unwrap_or_default();
        let code_str = stdout_str.trim().to_string();
        if url.starts_with("file://") && status.success() && dest.is_file() {
            return Ok(DownloadOutcome::Ok);
        }
        let status_code: u16 = code_str.parse().unwrap_or(0);
        if status.success() && (200..=299).contains(&status_code) {
            return Ok(DownloadOutcome::Ok);
        }
        let _ = fs::remove_file(dest);
        if status_code == 404 {
            return Ok(DownloadOutcome::NotFound);
        }
        return Err(HostError::unknown_outcome(format!(
            "下载失败 ({url})：HTTP {status_code}{}",
            if stderr.is_empty() {
                String::new()
            } else {
                format!(" — {stderr}")
            }
        )));
    }

    match cmd.output() {
        Ok(out) => {
            let code_str = String::from_utf8_lossy(&out.stdout).trim().to_string();
            let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
            if url.starts_with("file://") && out.status.success() && dest.is_file() {
                return Ok(DownloadOutcome::Ok);
            }
            let status_code: u16 = code_str.parse().unwrap_or(0);
            if out.status.success() && (200..=299).contains(&status_code) {
                return Ok(DownloadOutcome::Ok);
            }
            let _ = fs::remove_file(dest);
            if status_code == 404 {
                return Ok(DownloadOutcome::NotFound);
            }
            Err(HostError::unknown_outcome(format!(
                "下载失败 ({url})：HTTP {status_code}{}",
                if stderr.is_empty() {
                    String::new()
                } else {
                    format!(" — {stderr}")
                }
            )))
        }
        Err(spawn_err) if spawn_err.kind() == std::io::ErrorKind::NotFound => {
            download_url_fallback(url, dest)
        }
        Err(err) => Err(HostError::unknown_outcome(format!(
            "调用下载工具失败 ({url}): {err}"
        ))),
    }
}

#[cfg(windows)]
fn download_url_fallback(url: &str, dest: &Path) -> HostResult<DownloadOutcome> {
    let mut cmd = Command::new(r"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe");
    configure_hidden_command(&mut cmd);
    let script = concat!(
        "$ErrorActionPreference='Stop';",
        "[Net.ServicePointManager]::SecurityProtocol=[Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12;",
        "try { Invoke-WebRequest -Uri $env:GCB_DL_URL -OutFile $env:GCB_DL_DEST -Headers @{'User-Agent'='gemini-coding-bridge-setup'} } ",
        "catch { if ($_.Exception.Response -and $_.Exception.Response.StatusCode.value__ -eq 404) { exit 44 } else { throw } }"
    );
    cmd.args(["-NoProfile", "-NonInteractive", "-Command", script])
        .env("GCB_DL_URL", url)
        .env("GCB_DL_DEST", dest);
    let out = cmd.output().map_err(|e| {
        HostError::unknown_outcome(format!("无法启动 curl 或 PowerShell 下载 '{url}': {e}"))
    })?;
    if out.status.success() {
        return Ok(DownloadOutcome::Ok);
    }
    let _ = fs::remove_file(dest);
    if out.status.code() == Some(44) {
        return Ok(DownloadOutcome::NotFound);
    }
    let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
    Err(HostError::unknown_outcome(format!(
        "PowerShell 下载失败 ({url}): {stderr}"
    )))
}

#[cfg(not(windows))]
fn download_url_fallback(url: &str, dest: &Path) -> HostResult<DownloadOutcome> {
    let mut cmd = Command::new("wget");
    cmd.args(["-q", "--timeout=30", "-O"]);
    cmd.arg(dest);
    cmd.arg(url);
    let out = cmd.output().map_err(|e| {
        HostError::unknown_outcome(format!("未找到 curl 或 wget，无法下载 '{url}': {e}"))
    })?;
    if out.status.success() {
        return Ok(DownloadOutcome::Ok);
    }
    let _ = fs::remove_file(dest);
    let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
    if stderr.contains("404") {
        return Ok(DownloadOutcome::NotFound);
    }
    Err(HostError::unknown_outcome(format!(
        "wget 下载失败 ({url}): {stderr}"
    )))
}

fn fetch_text_url(url: &str, extra_headers: &[(&str, &str)]) -> HostResult<String> {
    let tmp = tempfile::NamedTempFile::new().map_err(|e| {
        HostError::unknown_outcome(format!("创建临时文件失败: {e}"))
    })?;
    let tmp_path = tmp.path().to_path_buf();
    match download_url_to_file(url, &tmp_path, extra_headers, None)? {
        DownloadOutcome::Ok => fs::read_to_string(&tmp_path).map_err(|e| {
            HostError::unknown_outcome(format!("读取响应内容失败 ({url}): {e}"))
        }),
        DownloadOutcome::NotFound => Err(HostError::invalid_args(format!(
            "远端资源不存在 (HTTP 404): {url}"
        ))),
    }
}

pub fn resolve_latest_github_tag(repo: &str) -> HostResult<String> {
    let api_url = format!("https://api.github.com/repos/{repo}/releases/latest");
    let raw = fetch_text_url(&api_url, &[("Accept", "application/vnd.github+json")])?;
    let parsed: Value = serde_json::from_str(&raw).map_err(|e| {
        HostError::invalid_protocol(format!("解析 GitHub Releases API 响应失败: {e}"))
    })?;
    let tag = parsed
        .get("tag_name")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            HostError::invalid_protocol("GitHub Releases API 响应中缺少 tag_name 字段")
        })?;
    Ok(tag.to_string())
}

fn extract_zip_archive(zip_path: &Path, dest_dir: &Path) -> HostResult<()> {
    fs::create_dir_all(dest_dir).map_err(|e| {
        HostError::permission_denied(format!("无法创建解压目录 '{}': {e}", dest_dir.display()))
    })?;

    #[cfg(windows)]
    {
        // Prefer built-in System32 bsdtar (`tar.exe`), which is fast and ships on Windows 10/11.
        let sys_tar = PathBuf::from(r"C:\Windows\System32\tar.exe");
        let tar_bin = if sys_tar.is_file() {
            sys_tar
        } else {
            PathBuf::from("tar.exe")
        };
        let mut tar_cmd = Command::new(&tar_bin);
        configure_hidden_command(&mut tar_cmd);
        tar_cmd.arg("-xf").arg(zip_path).arg("-C").arg(dest_dir);
        if let Ok(out) = tar_cmd.output() {
            if out.status.success() {
                return Ok(());
            }
        }

        // Fallback to PowerShell Expand-Archive
        let mut ps_cmd = Command::new(r"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe");
        configure_hidden_command(&mut ps_cmd);
        ps_cmd
            .args([
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                "Expand-Archive -LiteralPath $env:GCB_ZIP_SRC -DestinationPath $env:GCB_ZIP_DST -Force",
            ])
            .env("GCB_ZIP_SRC", zip_path)
            .env("GCB_ZIP_DST", dest_dir);
        let out = ps_cmd.output().map_err(|e| {
            HostError::unknown_outcome(format!("解压扩展压缩包失败（tar / PowerShell 不可用）: {e}"))
        })?;
        if !out.status.success() {
            let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
            return Err(HostError::unknown_outcome(format!(
                "PowerShell Expand-Archive 解压失败: {stderr}"
            )));
        }
        Ok(())
    }

    #[cfg(target_os = "macos")]
    {
        let mut ditto = Command::new("/usr/bin/ditto");
        ditto.args(["-x", "-k"]).arg(zip_path).arg(dest_dir);
        if let Ok(out) = ditto.output() {
            if out.status.success() {
                return Ok(());
            }
        }
        extract_zip_unix_fallbacks(zip_path, dest_dir)
    }

    #[cfg(all(unix, not(target_os = "macos")))]
    {
        extract_zip_unix_fallbacks(zip_path, dest_dir)
    }
}

#[cfg(unix)]
fn extract_zip_unix_fallbacks(zip_path: &Path, dest_dir: &Path) -> HostResult<()> {
    let mut errors = Vec::new();

    if let Ok(out) = Command::new("unzip")
        .args(["-oq"])
        .arg(zip_path)
        .arg("-d")
        .arg(dest_dir)
        .output()
    {
        if out.status.success() {
            return Ok(());
        }
        errors.push(format!(
            "unzip: {}",
            String::from_utf8_lossy(&out.stderr).trim()
        ));
    }

    if let Ok(out) = Command::new("python3")
        .args(["-m", "zipfile", "-e"])
        .arg(zip_path)
        .arg(dest_dir)
        .output()
    {
        if out.status.success() {
            return Ok(());
        }
        errors.push(format!(
            "python3 -m zipfile: {}",
            String::from_utf8_lossy(&out.stderr).trim()
        ));
    }

    if let Ok(out) = Command::new("bsdtar")
        .arg("-xf")
        .arg(zip_path)
        .arg("-C")
        .arg(dest_dir)
        .output()
    {
        if out.status.success() {
            return Ok(());
        }
        errors.push(format!(
            "bsdtar: {}",
            String::from_utf8_lossy(&out.stderr).trim()
        ));
    }

    Err(HostError::unknown_outcome(format!(
        "无法解压 ZIP（请安装 unzip 或 python3）: {}",
        errors.join("; ")
    )))
}

fn ensure_no_symlinks_recursive(dir: &Path) -> HostResult<()> {
    for entry in fs::read_dir(dir).map_err(|e| {
        HostError::unknown_outcome(format!("扫描解压目录 '{}' 失败: {e}", dir.display()))
    })? {
        let entry = entry.map_err(|e| {
            HostError::unknown_outcome(format!("读取解压目录项失败: {e}"))
        })?;
        let path = entry.path();
        let meta = fs::symlink_metadata(&path).map_err(|e| {
            HostError::unknown_outcome(format!("检查文件属性 '{}' 失败: {e}", path.display()))
        })?;
        if meta.file_type().is_symlink() {
            return Err(HostError::permission_denied(format!(
                "解压结果包含非法符号链接，已中止安装: '{}'",
                path.display()
            )));
        }
        if meta.is_dir() {
            ensure_no_symlinks_recursive(&path)?;
        }
    }
    Ok(())
}

fn locate_extracted_extension_root(staging_dir: &Path) -> HostResult<PathBuf> {
    if staging_dir.join("manifest.json").is_file() {
        return Ok(staging_dir.to_path_buf());
    }
    let mut subdirs = Vec::new();
    for entry in fs::read_dir(staging_dir).map_err(|e| {
        HostError::unknown_outcome(format!("读取解压目录 '{}' 失败: {e}", staging_dir.display()))
    })? {
        let entry = entry.map_err(|e| HostError::unknown_outcome(e.to_string()))?;
        let p = entry.path();
        if p.is_dir() {
            subdirs.push(p);
        }
    }
    if subdirs.len() == 1 && subdirs[0].join("manifest.json").is_file() {
        return Ok(subdirs.remove(0));
    }
    Err(HostError::invalid_protocol(
        "解压后的目录中未找到 manifest.json（请确认压缩包为官方 Chrome MV3 扩展包）",
    ))
}

/// Locates the MV3 extension root inside a user-picked local debug directory.
/// Supports picking `chrome-mv3/` directly, `extension/.output/`, `extension/`, repo root,
/// or a wrapper directory containing a single extension folder.
pub fn resolve_local_extension_dir(local_dir: &Path) -> HostResult<PathBuf> {
    locate_local_extension_root(local_dir)
}

fn locate_local_extension_root(local_dir: &Path) -> HostResult<PathBuf> {
    let direct_candidates = [
        local_dir.to_path_buf(),
        local_dir.join("chrome-mv3"),
        local_dir.join(".output").join("chrome-mv3"),
        local_dir.join("extension").join(".output").join("chrome-mv3"),
    ];
    for candidate in direct_candidates {
        if candidate.join("manifest.json").is_file() {
            return Ok(candidate);
        }
    }
    let mut subdirs = Vec::new();
    for entry in fs::read_dir(local_dir).map_err(|e| {
        HostError::invalid_args(format!("读取本地扩展目录 '{}' 失败: {e}", local_dir.display()))
    })? {
        let entry = entry.map_err(|e| HostError::unknown_outcome(e.to_string()))?;
        let p = entry.path();
        if p.is_dir() {
            subdirs.push(p);
        }
    }
    if subdirs.len() == 1 && subdirs[0].join("manifest.json").is_file() {
        return Ok(subdirs.remove(0));
    }
    Err(HostError::invalid_args(format!(
        "所选目录 '{}' 中未找到 manifest.json（请选择已构建的 Chrome 扩展目录，如 extension\\.output\\chrome-mv3）",
        local_dir.display()
    )))
}

fn scan_local_extension_dir(
    dir: &Path,
    entry_count: &mut usize,
    total_bytes: &mut u64,
) -> HostResult<()> {
    for entry in fs::read_dir(dir).map_err(|e| {
        HostError::unknown_outcome(format!("扫描本地扩展目录 '{}' 失败: {e}", dir.display()))
    })? {
        let entry = entry.map_err(|e| {
            HostError::unknown_outcome(format!("读取本地扩展目录项失败: {e}"))
        })?;
        let path = entry.path();
        let meta = fs::symlink_metadata(&path).map_err(|e| {
            HostError::unknown_outcome(format!("检查文件属性 '{}' 失败: {e}", path.display()))
        })?;
        if meta.file_type().is_symlink() {
            return Err(HostError::permission_denied(format!(
                "本地扩展目录包含符号链接，已中止导入: '{}'",
                path.display()
            )));
        }
        *entry_count += 1;
        if *entry_count > MAX_EXTENSION_ZIP_ENTRIES {
            return Err(HostError::invalid_args(format!(
                "所选目录文件数超过上限 ({MAX_EXTENSION_ZIP_ENTRIES})，请确认选择的是扩展产物目录而非整个工作区"
            )));
        }
        if meta.is_dir() {
            scan_local_extension_dir(&path, entry_count, total_bytes)?;
        } else {
            *total_bytes = total_bytes.saturating_add(meta.len());
            if *total_bytes > MAX_EXTENSION_UNCOMPRESSED_BYTES {
                return Err(HostError::invalid_args(format!(
                    "所选本地扩展目录体积过大（超过 {} 字节），请确认选择的是构建后的扩展目录",
                    MAX_EXTENSION_UNCOMPRESSED_BYTES
                )));
            }
        }
    }
    Ok(())
}

fn is_strict_descendant_path(candidate: &Path, ancestor: &Path) -> bool {
    let Ok(anc_canon) = fs::canonicalize(ancestor) else {
        return false;
    };
    let cand_canon = fs::canonicalize(candidate).unwrap_or_else(|_| {
        candidate
            .parent()
            .and_then(|p| fs::canonicalize(p).ok())
            .map(|p| p.join(candidate.file_name().unwrap_or_default()))
            .unwrap_or_else(|| candidate.to_path_buf())
    });
    cand_canon != anc_canon && cand_canon.starts_with(&anc_canon)
}

fn copy_dir_recursive(src: &Path, dst: &Path) -> HostResult<()> {
    fs::create_dir_all(dst).map_err(|e| {
        HostError::permission_denied(format!("无法创建目录 '{}': {e}", dst.display()))
    })?;
    for entry in fs::read_dir(src).map_err(|e| {
        HostError::unknown_outcome(format!("读取目录 '{}' 失败: {e}", src.display()))
    })? {
        let entry = entry.map_err(|e| HostError::unknown_outcome(e.to_string()))?;
        let src_path = entry.path();
        let dst_path = dst.join(entry.file_name());
        if src_path.is_dir() {
            copy_dir_recursive(&src_path, &dst_path)?;
        } else {
            fs::copy(&src_path, &dst_path).map_err(|e| {
                HostError::permission_denied(format!(
                    "写入扩展文件 '{}' 失败: {e}",
                    dst_path.display()
                ))
            })?;
        }
    }
    Ok(())
}

fn swap_extracted_extension_into_place(src_root: &Path, target_dir: &Path) -> HostResult<()> {
    let parent = target_dir.parent().ok_or_else(|| {
        HostError::invalid_args(format!("无效的扩展目标路径: '{}'", target_dir.display()))
    })?;
    fs::create_dir_all(parent).map_err(|e| {
        HostError::permission_denied(format!("无法创建扩展父目录 '{}': {e}", parent.display()))
    })?;

    let backup_dir = parent.join(format!(".extension-backup-{}", std::process::id()));
    let _ = fs::remove_dir_all(&backup_dir);

    let had_existing = target_dir.exists();
    if had_existing {
        if fs::rename(target_dir, &backup_dir).is_ok() {
            if fs::rename(src_root, target_dir).is_ok() {
                let _ = fs::remove_dir_all(&backup_dir);
                return Ok(());
            }
            // Cross-device rename fallback: copy while backup protects rollback.
            match copy_dir_recursive(src_root, target_dir) {
                Ok(()) => {
                    let _ = fs::remove_dir_all(&backup_dir);
                    return Ok(());
                }
                Err(copy_err) => {
                    let _ = fs::remove_dir_all(target_dir);
                    let _ = fs::rename(&backup_dir, target_dir);
                    return Err(copy_err);
                }
            }
        }
        // On Windows, if Chrome currently holds a handle inside `target_dir`, renaming the folder
        // can fail with access denied; overwrite files in place instead so live upgrades succeed.
        copy_dir_recursive(src_root, target_dir)?;
        return Ok(());
    }

    if fs::rename(src_root, target_dir).is_err() {
        copy_dir_recursive(src_root, target_dir)?;
    }
    Ok(())
}

fn build_browser_load_steps(ext_dir: &Path) -> Vec<String> {
    let dir_display = ext_dir.to_string_lossy();
    #[cfg(target_os = "macos")]
    {
        vec![
            "1. 打开 Chrome 访问：chrome://extensions/".to_string(),
            "2. 开启右上角「开发者模式」".to_string(),
            format!(
                "3. 点击「加载已解压的扩展程序」，按 Cmd+Shift+G 粘贴并选择目录：{dir_display}"
            ),
            "4. 官方扩展已内置固定 ID 且本地 Host 已自动绑定，无需复制或填写任何扩展 ID！".to_string(),
        ]
    }
    #[cfg(not(target_os = "macos"))]
    {
        vec![
            "1. 打开 Chrome 访问：chrome://extensions/".to_string(),
            "2. 开启右上角「开发者模式」".to_string(),
            format!("3. 点击「加载已解压的扩展程序」，选择目录：{dir_display}"),
            "4. 官方扩展已内置固定 ID 且本地 Host 已自动绑定，无需复制或填写任何扩展 ID！".to_string(),
        ]
    }
}

/// Downloads (or loads from local `--local-dir` / `--zip`), SHA-256 verifies, safety-checks,
/// and installs the Chrome MV3 extension into `<install_dir>/extension`.
pub fn install_chrome_extension(opts: ExtensionInstallOptions) -> HostResult<ExtensionInstallReport> {
    install_chrome_extension_with_progress(opts, None)
}

pub fn install_chrome_extension_with_progress(
    opts: ExtensionInstallOptions,
    progress: Option<ExtensionProgressCallback>,
) -> HostResult<ExtensionInstallReport> {
    fs::create_dir_all(&opts.install_dir).map_err(|e| {
        HostError::permission_denied(format!(
            "无法创建安装目录 '{}': {e}",
            opts.install_dir.display()
        ))
    })?;
    let target_dir = resolve_extension_dir(&opts.install_dir, opts.extension_dir.as_deref());

    if let Some(local_dir) = opts.local_dir {
        emit_progress(&progress, 25, "正在校验本地扩展目录与 manifest.json...");
        if !local_dir.is_dir() {
            return Err(HostError::invalid_args(format!(
                "找不到本地扩展目录: '{}'",
                local_dir.display()
            )));
        }
        let ext_root = locate_local_extension_root(&local_dir)?;
        let manifest_raw = fs::read_to_string(ext_root.join("manifest.json")).map_err(|e| {
            HostError::invalid_protocol(format!("读取本地目录中的 manifest.json 失败: {e}"))
        })?;
        let manifest_val: Value = serde_json::from_str(&manifest_raw).map_err(|e| {
            HostError::invalid_protocol(format!("manifest.json 不是合法 JSON: {e}"))
        })?;
        if manifest_val.get("manifest_version").and_then(Value::as_u64) != Some(3) {
            return Err(HostError::invalid_protocol(
                "本地目录中的 manifest.json 不是 Chrome Manifest V3",
            ));
        }
        let manifest_ver = manifest_val
            .get("version")
            .and_then(Value::as_str)
            .map(str::to_string);

        let mut entry_count = 0usize;
        let mut total_bytes = 0u64;
        scan_local_extension_dir(&ext_root, &mut entry_count, &mut total_bytes)?;

        let ext_root_norm = crate::setup::normalize_manifest_exe_path(&ext_root);
        let default_ext_dir = resolve_extension_dir(&opts.install_dir, None);
        let note = if crate::setup::same_filesystem_path(&ext_root, &target_dir) {
            if crate::setup::same_filesystem_path(&target_dir, &default_ext_dir) {
                Some("已选用当前安装目录中的本地扩展（原位保留，未重复复制）。".to_string())
            } else {
                Some(format!(
                    "已切换并直接使用本地调试目录（原位加载，未重复复制）：{}",
                    ext_root_norm.display()
                ))
            }
        } else {
            if is_strict_descendant_path(&target_dir, &ext_root) {
                return Err(HostError::invalid_args(format!(
                    "本地扩展目录 '{}' 不能包含目标安装目录 '{}'",
                    ext_root.display(),
                    target_dir.display()
                )));
            }
            let work_tmp = tempfile::Builder::new()
                .prefix("gcb-ext-")
                .tempdir_in(&opts.install_dir)
                .or_else(|_| tempfile::tempdir())
                .map_err(|e| HostError::unknown_outcome(format!("创建临时工作目录失败: {e}")))?;
            let staged_dir = work_tmp.path().join("local-dir-stage");
            copy_dir_recursive(&ext_root, &staged_dir)?;
            swap_extracted_extension_into_place(&staged_dir, &target_dir)?;
            Some(format!(
                "已从本地调试目录同步复制扩展（原目录未改动）：{}",
                ext_root_norm.display()
            ))
        };

        let resolved_tag = opts.version.as_deref().map(normalize_release_tag);
        let asset_name = ext_root
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("local-extension-dir")
            .to_string();
        emit_progress(&progress, 80, "本地扩展目录校验通过，正在准备绑定 Host...");
        let final_manifest = target_dir.join("manifest.json");
        let final_dir = crate::setup::normalize_manifest_exe_path(&target_dir);
        let browser_steps = build_browser_load_steps(&final_dir);

        return Ok(ExtensionInstallReport {
            ok: true,
            version: resolved_tag
                .as_deref()
                .map(|t| t.trim_start_matches('v').to_string())
                .or_else(|| manifest_ver.clone()),
            manifest_version: manifest_ver,
            tag: resolved_tag,
            asset_name,
            source: ext_root_norm.to_string_lossy().into_owned(),
            extension_dir: final_dir.to_string_lossy().into_owned(),
            manifest_path: crate::setup::normalize_manifest_exe_path(&final_manifest)
                .to_string_lossy()
                .into_owned(),
            sha256: String::new(),
            sha256_verified: false,
            entry_count,
            extension_id_hint: BUILTIN_GOOGLE_EXTENSION_ID.to_string(),
            note,
            browser_steps,
        });
    }

    let work_tmp = tempfile::Builder::new()
        .prefix("gcb-ext-")
        .tempdir_in(&opts.install_dir)
        .or_else(|_| tempfile::tempdir())
        .map_err(|e| HostError::unknown_outcome(format!("创建临时工作目录失败: {e}")))?;

    let mut note: Option<String> = None;
    let resolved_tag: Option<String>;
    let asset_name: String;
    let source_label: String;
    let zip_path: PathBuf;
    let mut sha256_verified = false;
    let computed_sha256: String;

    if let Some(local_zip) = opts.local_zip {
        if !local_zip.is_file() {
            return Err(HostError::invalid_args(format!(
                "找不到本地扩展压缩包: '{}'",
                local_zip.display()
            )));
        }
        asset_name = local_zip
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("extension.zip")
            .to_string();
        source_label = local_zip.to_string_lossy().into_owned();
        resolved_tag = opts.version.as_deref().map(normalize_release_tag);
        zip_path = local_zip;
        computed_sha256 = sha256_hex_file(&zip_path)?;
        if let Some(ref expected) = opts.expected_sha256 {
            let exp_norm = expected.trim().to_ascii_lowercase();
            if computed_sha256 != exp_norm {
                return Err(HostError::permission_denied(format!(
                    "本地扩展压缩包 SHA-256 校验失败！期望: {exp_norm}，实际: {computed_sha256}"
                )));
            }
            sha256_verified = true;
        }
    } else {
        let repo = opts
            .repo
            .or_else(|| {
                std::env::var("GCB_RELEASE_REPO")
                    .ok()
                    .filter(|s| !s.trim().is_empty())
            })
            .unwrap_or_else(|| DEFAULT_GITHUB_REPO.to_string());
        let env_base_url = opts.base_url.or_else(|| {
            std::env::var("GCB_RELEASE_BASE_URL")
                .ok()
                .filter(|s| !s.trim().is_empty())
        });

        let explicit_version = opts.version.as_deref().map(str::trim).filter(|s| !s.is_empty());
        let mut tag = match explicit_version {
            Some(v) if v.eq_ignore_ascii_case("latest") => resolve_latest_github_tag(&repo)?,
            Some(v) => normalize_release_tag(v),
            None => format!("v{}", crate::rpc::HOST_VERSION),
        };

        let mut candidate_asset = extension_asset_name(&tag);
        let mut base = match env_base_url {
            Some(ref custom) => custom.trim_end_matches('/').to_string(),
            None => format!("https://github.com/{repo}/releases/download/{tag}"),
        };
        let mut download_url = format!("{base}/{candidate_asset}");
        let mut downloaded_zip = work_tmp.path().join(&candidate_asset);

        emit_progress(
            &progress,
            12,
            format!("正在连接 GitHub 下载官方扩展包 ({tag})..."),
        );
        let dl_label = format!("正在下载官方扩展包 ({tag})");
        let dl_progress = progress.as_ref().map(|cb| (cb, 15u8, 72u8, dl_label.as_str()));
        match download_url_to_file(&download_url, &downloaded_zip, &[], dl_progress)? {
            DownloadOutcome::Ok => {}
            DownloadOutcome::NotFound => {
                if explicit_version.is_none() && !opts.strict_version && env_base_url.is_none() {
                    emit_progress(
                        &progress,
                        16,
                        format!("{tag} 尚未发布，正在获取最新正式版信息..."),
                    );
                    let latest_tag = resolve_latest_github_tag(&repo)?;
                    if latest_tag != tag {
                        note = Some(format!(
                            "当前版本 {tag} 尚未在 GitHub Releases 发布，已自动回退下载最新正式版 {latest_tag} 的扩展包。"
                        ));
                        tag = latest_tag;
                        candidate_asset = extension_asset_name(&tag);
                        base = format!("https://github.com/{repo}/releases/download/{tag}");
                        download_url = format!("{base}/{candidate_asset}");
                        downloaded_zip = work_tmp.path().join(&candidate_asset);
                        emit_progress(
                            &progress,
                            20,
                            format!("正在下载最新正式版扩展包 ({tag})..."),
                        );
                        let fallback_label = format!("正在下载官方扩展包 ({tag})");
                        let fallback_progress = progress
                            .as_ref()
                            .map(|cb| (cb, 20u8, 72u8, fallback_label.as_str()));
                        match download_url_to_file(
                            &download_url,
                            &downloaded_zip,
                            &[],
                            fallback_progress,
                        )? {
                            DownloadOutcome::Ok => {}
                            DownloadOutcome::NotFound => {
                                return Err(HostError::invalid_args(format!(
                                    "无法找到官方扩展包 (HTTP 404): {download_url}"
                                )));
                            }
                        }
                    } else {
                        return Err(HostError::invalid_args(format!(
                            "无法找到官方扩展包 (HTTP 404): {download_url}"
                        )));
                    }
                } else {
                    return Err(HostError::invalid_args(format!(
                        "无法找到指定版本的官方扩展包 (HTTP 404): {download_url}"
                    )));
                }
            }
        }

        emit_progress(&progress, 75, "下载完成，正在计算并校验 SHA-256 摘要...");
        computed_sha256 = sha256_hex_file(&downloaded_zip)?;
        if !opts.skip_verify {
            let sums_url = format!("{base}/SHA256SUMS.txt");
            let sums_text = fetch_text_url(&sums_url, &[])?;
            let expected = parse_sha256sums_entry(&sums_text, &candidate_asset).ok_or_else(|| {
                HostError::permission_denied(format!(
                    "SHA256SUMS.txt 中未找到 '{candidate_asset}' 的摘要条目，已中止安装"
                ))
            })?;
            if computed_sha256 != expected {
                return Err(HostError::permission_denied(format!(
                    "扩展包 SHA-256 校验失败（{candidate_asset}）！期望: {expected}，实际: {computed_sha256}"
                )));
            }
            sha256_verified = true;
        }

        resolved_tag = Some(tag);
        asset_name = candidate_asset;
        source_label = download_url;
        zip_path = downloaded_zip;
    }

    emit_progress(&progress, 82, "正在校验压缩包安全性并解压扩展文件...");
    let zip_safety = validate_zip_archive_safety(&zip_path)?;
    let extract_stage = work_tmp.path().join("extracted");
    extract_zip_archive(&zip_path, &extract_stage)?;
    ensure_no_symlinks_recursive(&extract_stage)?;

    let ext_root = locate_extracted_extension_root(&extract_stage)?;
    let manifest_raw = fs::read_to_string(ext_root.join("manifest.json")).map_err(|e| {
        HostError::invalid_protocol(format!("读取解压后的 manifest.json 失败: {e}"))
    })?;
    let manifest_val: Value = serde_json::from_str(&manifest_raw).map_err(|e| {
        HostError::invalid_protocol(format!("manifest.json 不是合法 JSON: {e}"))
    })?;
    if manifest_val.get("manifest_version").and_then(Value::as_u64) != Some(3) {
        return Err(HostError::invalid_protocol(
            "扩展 manifest.json 不是 Chrome Manifest V3",
        ));
    }
    let manifest_ver = manifest_val
        .get("version")
        .and_then(Value::as_str)
        .map(str::to_string);

    emit_progress(&progress, 90, "正在部署扩展文件到目标目录...");
    swap_extracted_extension_into_place(&ext_root, &target_dir)?;

    let final_manifest = target_dir.join("manifest.json");
    let final_dir = crate::setup::normalize_manifest_exe_path(&target_dir);
    let browser_steps = build_browser_load_steps(&final_dir);

    Ok(ExtensionInstallReport {
        ok: true,
        version: resolved_tag
            .as_deref()
            .map(|t| t.trim_start_matches('v').to_string())
            .or_else(|| manifest_ver.clone()),
        manifest_version: manifest_ver,
        tag: resolved_tag,
        asset_name,
        source: source_label,
        extension_dir: final_dir.to_string_lossy().into_owned(),
        manifest_path: crate::setup::normalize_manifest_exe_path(&final_manifest)
            .to_string_lossy()
            .into_owned(),
        sha256: computed_sha256,
        sha256_verified,
        entry_count: zip_safety.entry_count,
        extension_id_hint: BUILTIN_GOOGLE_EXTENSION_ID.to_string(),
        note,
        browser_steps,
    })
}

pub fn open_directory_in_file_manager(dir: &Path) -> HostResult<()> {
    let _ = fs::create_dir_all(dir);
    #[cfg(windows)]
    {
        Command::new("explorer.exe")
            .arg(dir)
            .spawn()
            .map_err(|e| HostError::unknown_outcome(format!("打开资源管理器失败: {e}")))?;
        Ok(())
    }
    #[cfg(target_os = "macos")]
    {
        Command::new("open")
            .arg(dir)
            .spawn()
            .map_err(|e| HostError::unknown_outcome(format!("打开 Finder 失败: {e}")))?;
        Ok(())
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        Command::new("xdg-open")
            .arg(dir)
            .spawn()
            .map_err(|e| HostError::unknown_outcome(format!("打开文件管理器失败: {e}")))?;
        Ok(())
    }
}
