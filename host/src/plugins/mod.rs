use crate::error::{HostError, HostResult};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::env;
use std::ffi::CStr;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::RwLock;

pub const PLUGIN_API_VERSION: u32 = 1;
pub const MAX_PLUGIN_MANIFEST_BYTES: usize = 128 * 1024;

const BUNDLED_CHATGPT_PLUGIN_JSON: &str = include_str!("../../../plugins/chatgpt/plugin.json");

const RESERVED_BUILTIN_IDS: &[&str] = &[
    "gemini",
    "gemini-web",
    "aistudio",
    "ai-studio",
    "google-ai-studio",
    "auto",
];

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WebPlatformPluginSpec {
    pub schema_version: u32,
    pub id: String,
    pub display_name: String,
    pub short_label: String,
    #[serde(default)]
    pub status_label: Option<String>,
    #[serde(default = "default_switcher_icon")]
    pub switcher_icon: String,
    #[serde(default = "default_plugin_version")]
    pub version: String,
    pub hostname: String,
    pub origin: String,
    pub match_pattern: String,
    pub new_chat_url: String,
    #[serde(default)]
    pub mcp_target: Option<String>,
    #[serde(default)]
    pub dock_target_aliases: Vec<String>,
    pub conversation_key_prefix: String,
    pub conversation_key_regex: String,
    pub conversation_url_template: String,
    pub allowed_path_patterns: Vec<String>,
    #[serde(default)]
    pub document_title_suffix_regex: Option<String>,
    #[serde(default = "default_max_turn_bytes")]
    pub max_turn_payload_bytes: usize,
    #[serde(default = "default_soft_turn_bytes")]
    pub soft_turn_payload_bytes: usize,
    pub dom: Value,
}

fn default_switcher_icon() -> String {
    "◎".to_string()
}

fn default_plugin_version() -> String {
    "0.1.0".to_string()
}

fn default_max_turn_bytes() -> usize {
    160 * 1024
}

fn default_soft_turn_bytes() -> usize {
    64 * 1024
}

impl WebPlatformPluginSpec {
    pub fn effective_mcp_target(&self) -> &str {
        self.mcp_target
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or(&self.id)
    }

    pub fn matches_target_alias(&self, raw: &str) -> bool {
        let norm = raw.trim().to_ascii_lowercase();
        if norm.is_empty() {
            return false;
        }
        if self.id.eq_ignore_ascii_case(&norm)
            || self.effective_mcp_target().eq_ignore_ascii_case(&norm)
        {
            return true;
        }
        self.dock_target_aliases
            .iter()
            .any(|a| a.eq_ignore_ascii_case(&norm))
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum PluginSourceKind {
    Cdylib,
    Manifest,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LoadedPluginRecord {
    pub source_kind: PluginSourceKind,
    pub source_path: String,
    pub spec: WebPlatformPluginSpec,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogPluginSummary {
    pub id: String,
    pub display_name: String,
    pub short_label: String,
    pub version: String,
    pub hostname: String,
    pub match_pattern: String,
    pub installed: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_kind: Option<PluginSourceKind>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_path: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginRegistrySnapshot {
    pub plugins_dir: String,
    pub search_dirs: Vec<String>,
    pub loaded: Vec<LoadedPluginRecord>,
    pub catalog: Vec<CatalogPluginSummary>,
}

pub fn validate_plugin_spec(spec: &WebPlatformPluginSpec) -> Result<(), String> {
    if spec.schema_version != 1 {
        return Err(format!("Unsupported schemaVersion {}", spec.schema_version));
    }
    let id = spec.id.trim();
    if id.len() < 2
        || id.len() > 32
        || !id
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-' || c == '_')
    {
        return Err(format!("Invalid plugin id '{id}'"));
    }
    if RESERVED_BUILTIN_IDS
        .iter()
        .any(|reserved| reserved.eq_ignore_ascii_case(id))
    {
        return Err(format!(
            "Plugin id '{id}' is reserved for built-in core platforms"
        ));
    }
    let host = spec.hostname.trim().to_ascii_lowercase();
    if host.is_empty() || host.contains('*') || host.contains('/') || !host.contains('.') {
        return Err(format!("Invalid plugin hostname '{}'", spec.hostname));
    }
    let expected_origin = format!("https://{host}");
    if spec.origin.trim().trim_end_matches('/') != expected_origin {
        return Err(format!(
            "Plugin origin '{}' must equal '{expected_origin}'",
            spec.origin
        ));
    }
    let expected_match = format!("https://{host}/*");
    if spec.match_pattern.trim() != expected_match {
        return Err(format!(
            "Plugin matchPattern '{}' must equal '{expected_match}'",
            spec.match_pattern
        ));
    }
    if !spec.new_chat_url.trim().starts_with(&expected_origin) {
        return Err(format!(
            "Plugin newChatUrl '{}' must start with '{expected_origin}'",
            spec.new_chat_url
        ));
    }
    if !spec.dom.is_object() {
        return Err("Plugin 'dom' configuration object is required".to_string());
    }
    Ok(())
}

fn parse_and_validate_manifest_str(raw: &str) -> Result<WebPlatformPluginSpec, String> {
    if raw.len() > MAX_PLUGIN_MANIFEST_BYTES {
        return Err(format!(
            "Plugin manifest exceeds {} bytes",
            MAX_PLUGIN_MANIFEST_BYTES
        ));
    }
    let spec: WebPlatformPluginSpec =
        serde_json::from_str(raw).map_err(|e| format!("Invalid plugin JSON: {e}"))?;
    validate_plugin_spec(&spec)?;
    Ok(spec)
}

fn is_cdylib_extension(path: &Path) -> bool {
    let Some(ext) = path.extension().and_then(|e| e.to_str()) else {
        return false;
    };
    #[cfg(windows)]
    {
        ext.eq_ignore_ascii_case("dll")
    }
    #[cfg(target_os = "macos")]
    {
        ext.eq_ignore_ascii_case("dylib")
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        ext.eq_ignore_ascii_case("so")
    }
}

#[cfg(windows)]
fn load_cdylib_manifest_json(path: &Path) -> Result<String, String> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Foundation::{FreeLibrary, HMODULE};
    use windows_sys::Win32::System::LibraryLoader::{GetProcAddress, LoadLibraryW};

    let mut wide: Vec<u16> = path.as_os_str().encode_wide().collect();
    wide.push(0);

    unsafe {
        let handle: HMODULE = LoadLibraryW(wide.as_ptr());
        if handle.is_null() {
            return Err(format!("LoadLibraryW failed for '{}'", path.display()));
        }
        struct LibGuard(HMODULE);
        impl Drop for LibGuard {
            fn drop(&mut self) {
                unsafe {
                    FreeLibrary(self.0);
                }
            }
        }
        let _guard = LibGuard(handle);

        let ver_sym = GetProcAddress(handle, b"gcb_plugin_api_version\0".as_ptr());
        let Some(ver_fn_raw) = ver_sym else {
            return Err("Missing symbol 'gcb_plugin_api_version'".to_string());
        };
        let ver_fn: unsafe extern "C" fn() -> u32 = std::mem::transmute(ver_fn_raw);
        let ver = ver_fn();
        if ver != PLUGIN_API_VERSION {
            return Err(format!(
                "Unsupported plugin ABI version {ver} (expected {PLUGIN_API_VERSION})"
            ));
        }

        let json_sym = GetProcAddress(handle, b"gcb_plugin_manifest_json\0".as_ptr());
        let Some(json_fn_raw) = json_sym else {
            return Err("Missing symbol 'gcb_plugin_manifest_json'".to_string());
        };
        let json_fn: unsafe extern "C" fn() -> *const std::ffi::c_char =
            std::mem::transmute(json_fn_raw);
        let ptr = json_fn();
        if ptr.is_null() {
            return Err("gcb_plugin_manifest_json returned null".to_string());
        }
        let c_str = CStr::from_ptr(ptr);
        let s = c_str
            .to_str()
            .map_err(|e| format!("Invalid UTF-8 in cdylib manifest: {e}"))?;
        Ok(s.to_owned())
    }
}

#[cfg(unix)]
fn load_cdylib_manifest_json(path: &Path) -> Result<String, String> {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;

    let c_path = CString::new(path.as_os_str().as_bytes())
        .map_err(|_| "Plugin path contains interior NUL byte".to_string())?;

    unsafe {
        let handle = libc::dlopen(c_path.as_ptr(), libc::RTLD_NOW | libc::RTLD_LOCAL);
        if handle.is_null() {
            return Err(format!("dlopen failed for '{}'", path.display()));
        }
        struct DlGuard(*mut libc::c_void);
        impl Drop for DlGuard {
            fn drop(&mut self) {
                unsafe {
                    libc::dlclose(self.0);
                }
            }
        }
        let _guard = DlGuard(handle);

        let ver_ptr = libc::dlsym(
            handle,
            b"gcb_plugin_api_version\0".as_ptr() as *const libc::c_char,
        );
        if ver_ptr.is_null() {
            return Err("Missing symbol 'gcb_plugin_api_version'".to_string());
        }
        let ver_fn: unsafe extern "C" fn() -> u32 = std::mem::transmute(ver_ptr);
        let ver = ver_fn();
        if ver != PLUGIN_API_VERSION {
            return Err(format!(
                "Unsupported plugin ABI version {ver} (expected {PLUGIN_API_VERSION})"
            ));
        }

        let json_ptr = libc::dlsym(
            handle,
            b"gcb_plugin_manifest_json\0".as_ptr() as *const libc::c_char,
        );
        if json_ptr.is_null() {
            return Err("Missing symbol 'gcb_plugin_manifest_json'".to_string());
        }
        let json_fn: unsafe extern "C" fn() -> *const std::ffi::c_char =
            std::mem::transmute(json_ptr);
        let str_ptr = json_fn();
        if str_ptr.is_null() {
            return Err("gcb_plugin_manifest_json returned null".to_string());
        }
        let c_str = CStr::from_ptr(str_ptr);
        let s = c_str
            .to_str()
            .map_err(|e| format!("Invalid UTF-8 in cdylib manifest: {e}"))?;
        Ok(s.to_owned())
    }
}

pub fn resolve_default_plugin_search_dirs(data_dir: Option<&Path>) -> (PathBuf, Vec<PathBuf>) {
    if let Ok(explicit) = env::var("GCB_PLUGINS_DIR") {
        let trimmed = explicit.trim();
        if !trimmed.is_empty() {
            let p = PathBuf::from(trimmed);
            if env::var("GCB_PLUGINS_ISOLATED")
                .ok()
                .map(|v| matches!(v.trim(), "1" | "true" | "TRUE"))
                .unwrap_or(false)
            {
                return (p.clone(), vec![p]);
            }
            let mut dirs = vec![p.clone()];
            append_standard_plugin_dirs(&mut dirs, data_dir);
            return (p, dirs);
        }
    }

    let mut dirs = Vec::new();
    append_standard_plugin_dirs(&mut dirs, data_dir);
    let primary = dirs
        .first()
        .cloned()
        .unwrap_or_else(|| env::temp_dir().join("gcb-plugins"));
    (primary, dirs)
}

fn append_standard_plugin_dirs(dirs: &mut Vec<PathBuf>, data_dir: Option<&Path>) {
    let home = env::var("USERPROFILE").or_else(|_| env::var("HOME")).ok();
    if let Some(h) = home {
        if !h.trim().is_empty() {
            push_unique_dir(dirs, PathBuf::from(h).join(".gcb").join("plugins"));
        }
    }
    if let Some(d) = data_dir {
        push_unique_dir(dirs, d.join("plugins"));
    }
    if let Ok(exe) = env::current_exe() {
        if let Some(parent) = exe.parent() {
            push_unique_dir(dirs, parent.join("plugins"));
        }
    }
}

fn push_unique_dir(dirs: &mut Vec<PathBuf>, candidate: PathBuf) {
    if !dirs.iter().any(|d| d == &candidate) {
        dirs.push(candidate);
    }
}

fn scan_directory_for_plugins(
    dir: &Path,
    disabled_ids: &HashSet<String>,
    out_by_id: &mut HashMap<String, LoadedPluginRecord>,
    ordered_ids: &mut Vec<String>,
) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    let mut paths: Vec<PathBuf> = entries.flatten().map(|e| e.path()).collect();
    paths.sort();

    // Pass 1: Native dynamic libraries (`chatgpt.dll` / `libchatgpt.so` / `libchatgpt.dylib`)
    for path in &paths {
        if path.is_file() && is_cdylib_extension(path) {
            match load_cdylib_manifest_json(path)
                .and_then(|raw| parse_and_validate_manifest_str(&raw))
            {
                Ok(spec) => {
                    if disabled_ids.contains(&spec.id) || out_by_id.contains_key(&spec.id) {
                        continue;
                    }
                    let id = spec.id.clone();
                    ordered_ids.push(id.clone());
                    out_by_id.insert(
                        id,
                        LoadedPluginRecord {
                            source_kind: PluginSourceKind::Cdylib,
                            source_path: path.to_string_lossy().into_owned(),
                            spec,
                        },
                    );
                }
                Err(err) => {
                    tracing::warn!("Skipping invalid cdylib plugin '{}': {err}", path.display());
                }
            }
        }
    }

    // Pass 2: Declarative JSON manifests (`*.plugin.json` or `<subdir>/plugin.json`)
    for path in &paths {
        let manifest_path = if path.is_file()
            && path
                .file_name()
                .and_then(|n| n.to_str())
                .map(|n| n.ends_with(".plugin.json"))
                .unwrap_or(false)
        {
            Some(path.clone())
        } else if path.is_dir() && path.join("plugin.json").is_file() {
            Some(path.join("plugin.json"))
        } else {
            None
        };

        let Some(mpath) = manifest_path else {
            continue;
        };
        let Ok(raw) = fs::read_to_string(&mpath) else {
            continue;
        };
        match parse_and_validate_manifest_str(&raw) {
            Ok(spec) => {
                if disabled_ids.contains(&spec.id) || out_by_id.contains_key(&spec.id) {
                    continue;
                }
                let id = spec.id.clone();
                ordered_ids.push(id.clone());
                out_by_id.insert(
                    id,
                    LoadedPluginRecord {
                        source_kind: PluginSourceKind::Manifest,
                        source_path: mpath.to_string_lossy().into_owned(),
                        spec,
                    },
                );
            }
            Err(err) => {
                tracing::warn!(
                    "Skipping invalid manifest plugin '{}': {err}",
                    mpath.display()
                );
            }
        }
    }
}

pub fn discover_default_loaded_plugins() -> Vec<WebPlatformPluginSpec> {
    let data_dir = crate::resolve_default_data_dir();
    let (primary, search_dirs) = resolve_default_plugin_search_dirs(Some(&data_dir));
    let mgr = PluginManager::new_with_dirs(data_dir, primary, search_dirs);
    mgr.list_loaded_specs()
}

pub struct PluginManager {
    data_dir: PathBuf,
    primary_dir: PathBuf,
    search_dirs: Vec<PathBuf>,
    loaded: RwLock<Vec<LoadedPluginRecord>>,
}

impl PluginManager {
    pub fn new(data_dir: PathBuf) -> Self {
        let (primary_dir, search_dirs) = resolve_default_plugin_search_dirs(Some(&data_dir));
        Self::new_with_dirs(data_dir, primary_dir, search_dirs)
    }

    pub fn new_with_dirs(
        data_dir: PathBuf,
        primary_dir: PathBuf,
        search_dirs: Vec<PathBuf>,
    ) -> Self {
        let mgr = Self {
            data_dir,
            primary_dir,
            search_dirs,
            loaded: RwLock::new(Vec::new()),
        };
        mgr.reload();
        mgr
    }

    fn disabled_file_path(&self) -> PathBuf {
        self.data_dir.join("disabled_plugins.json")
    }

    fn read_disabled_ids(&self) -> HashSet<String> {
        let Ok(raw) = fs::read_to_string(self.disabled_file_path()) else {
            return HashSet::new();
        };
        serde_json::from_str::<Vec<String>>(&raw)
            .unwrap_or_default()
            .into_iter()
            .collect()
    }

    fn write_disabled_ids(&self, ids: &HashSet<String>) -> HostResult<()> {
        let _ = fs::create_dir_all(&self.data_dir);
        let mut sorted: Vec<&String> = ids.iter().collect();
        sorted.sort();
        let raw = serde_json::to_string_pretty(&sorted)
            .map_err(|e| HostError::invalid_args(format!("Serialize disabled plugins failed: {e}")))?;
        fs::write(self.disabled_file_path(), raw)
            .map_err(|e| HostError::invalid_args(format!("Write disabled plugins failed: {e}")))?;
        Ok(())
    }

    pub fn reload(&self) -> Vec<LoadedPluginRecord> {
        let disabled = self.read_disabled_ids();
        let mut by_id: HashMap<String, LoadedPluginRecord> = HashMap::new();
        let mut ordered: Vec<String> = Vec::new();
        for dir in &self.search_dirs {
            scan_directory_for_plugins(dir, &disabled, &mut by_id, &mut ordered);
        }
        let records: Vec<LoadedPluginRecord> = ordered
            .into_iter()
            .filter_map(|id| by_id.remove(&id))
            .collect();
        *self.loaded.write().unwrap() = records.clone();
        records
    }

    pub fn list_records(&self) -> Vec<LoadedPluginRecord> {
        self.loaded.read().unwrap().clone()
    }

    pub fn list_loaded_specs(&self) -> Vec<WebPlatformPluginSpec> {
        self.loaded
            .read()
            .unwrap()
            .iter()
            .map(|r| r.spec.clone())
            .collect()
    }

    fn bundled_catalog_specs() -> Vec<(&'static str, WebPlatformPluginSpec)> {
        let mut out = Vec::new();
        if let Ok(chatgpt_spec) = parse_and_validate_manifest_str(BUNDLED_CHATGPT_PLUGIN_JSON) {
            out.push((BUNDLED_CHATGPT_PLUGIN_JSON, chatgpt_spec));
        }
        out
    }

    pub fn snapshot(&self) -> PluginRegistrySnapshot {
        let loaded = self.list_records();
        let mut catalog = Vec::new();
        for (_raw, spec) in Self::bundled_catalog_specs() {
            let active = loaded.iter().find(|r| r.spec.id == spec.id);
            catalog.push(CatalogPluginSummary {
                id: spec.id.clone(),
                display_name: spec.display_name.clone(),
                short_label: spec.short_label.clone(),
                version: spec.version.clone(),
                hostname: spec.hostname.clone(),
                match_pattern: spec.match_pattern.clone(),
                installed: active.is_some(),
                source_kind: active.map(|a| a.source_kind),
                source_path: active.map(|a| a.source_path.clone()),
            });
        }
        PluginRegistrySnapshot {
            plugins_dir: self.primary_dir.to_string_lossy().into_owned(),
            search_dirs: self
                .search_dirs
                .iter()
                .map(|d| d.to_string_lossy().into_owned())
                .collect(),
            loaded,
            catalog,
        }
    }

    pub fn install_bundled(&self, plugin_id: &str) -> HostResult<PluginRegistrySnapshot> {
        let norm = plugin_id.trim().to_ascii_lowercase();
        let Some((raw_json, spec)) = Self::bundled_catalog_specs()
            .into_iter()
            .find(|(_raw, s)| s.id == norm)
        else {
            return Err(HostError::invalid_args(format!(
                "Unknown bundled plugin '{plugin_id}'"
            )));
        };

        let mut disabled = self.read_disabled_ids();
        if disabled.remove(&spec.id) {
            self.write_disabled_ids(&disabled)?;
        }

        fs::create_dir_all(&self.primary_dir).map_err(|e| {
            HostError::invalid_args(format!(
                "Failed creating plugins directory '{}': {e}",
                self.primary_dir.display()
            ))
        })?;

        let target_file = self.primary_dir.join(format!("{}.plugin.json", spec.id));
        fs::write(&target_file, raw_json).map_err(|e| {
            HostError::invalid_args(format!(
                "Failed writing plugin manifest '{}': {e}",
                target_file.display()
            ))
        })?;

        self.reload();
        Ok(self.snapshot())
    }

    pub fn uninstall(&self, plugin_id: &str) -> HostResult<PluginRegistrySnapshot> {
        let norm = plugin_id.trim().to_ascii_lowercase();
        if norm.is_empty() {
            return Err(HostError::invalid_args("pluginId is required"));
        }

        // Remove user-managed `.plugin.json` / `<id>/plugin.json` in writable plugin dirs
        for dir in [&self.primary_dir, &self.data_dir.join("plugins")] {
            let flat = dir.join(format!("{norm}.plugin.json"));
            if flat.is_file() {
                let _ = fs::remove_file(&flat);
            }
            let sub_manifest = dir.join(&norm).join("plugin.json");
            if sub_manifest.is_file() {
                let _ = fs::remove_dir_all(dir.join(&norm));
            }
        }

        self.reload();

        // If a system-level `.dll`/`.so` in `<exe_dir>/plugins` still provides this plugin,
        // mark it disabled in `disabled_plugins.json` so the user's uninstall takes effect cleanly.
        if self.list_records().iter().any(|r| r.spec.id == norm) {
            let mut disabled = self.read_disabled_ids();
            disabled.insert(norm);
            self.write_disabled_ids(&disabled)?;
            self.reload();
        }

        Ok(self.snapshot())
    }

    pub fn handle_rpc(&self, method: &str, params: &Value) -> HostResult<Value> {
        match method {
            "plugins.list" => Ok(serde_json::to_value(self.snapshot()).unwrap_or_else(|_| json!({}))),
            "plugins.reload" => {
                self.reload();
                Ok(serde_json::to_value(self.snapshot()).unwrap_or_else(|_| json!({})))
            }
            "plugins.install" => {
                let id = params
                    .get("pluginId")
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                let snap = self.install_bundled(id)?;
                Ok(serde_json::to_value(snap).unwrap_or_else(|_| json!({})))
            }
            "plugins.uninstall" => {
                let id = params
                    .get("pluginId")
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                let snap = self.uninstall(id)?;
                Ok(serde_json::to_value(snap).unwrap_or_else(|_| json!({})))
            }
            _ => Err(HostError::invalid_protocol(format!(
                "Unknown plugin RPC '{method}'"
            ))),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Command;

    #[test]
    fn empty_plugins_dir_loads_zero_plugins_while_exposing_chatgpt_catalog_template() {
        let tmp = tempfile::tempdir().unwrap();
        let data_dir = tmp.path().join("data");
        let plugins_dir = tmp.path().join("plugins");
        let mgr = PluginManager::new_with_dirs(
            data_dir,
            plugins_dir.clone(),
            vec![plugins_dir.clone()],
        );
        assert!(mgr.list_records().is_empty());
        let snap = mgr.snapshot();
        assert_eq!(snap.catalog.len(), 1);
        assert_eq!(snap.catalog[0].id, "chatgpt");
        assert!(!snap.catalog[0].installed);

        // 1-click install & uninstall roundtrip
        let installed = mgr.install_bundled("chatgpt").unwrap();
        assert_eq!(installed.loaded.len(), 1);
        assert_eq!(installed.loaded[0].spec.id, "chatgpt");
        assert_eq!(installed.loaded[0].source_kind, PluginSourceKind::Manifest);
        assert!(installed.catalog[0].installed);

        let after_uninstall = mgr.uninstall("chatgpt").unwrap();
        assert!(after_uninstall.loaded.is_empty());
        assert!(!after_uninstall.catalog[0].installed);
    }

    #[test]
    fn rejects_plugins_that_shadow_builtin_gemini_or_aistudio_or_wildcard_origins() {
        let bad_shadow = BUNDLED_CHATGPT_PLUGIN_JSON.replace("\"id\": \"chatgpt\"", "\"id\": \"gemini\"");
        assert!(parse_and_validate_manifest_str(&bad_shadow).is_err());

        let bad_wildcard =
            BUNDLED_CHATGPT_PLUGIN_JSON.replace("https://chatgpt.com/*", "https://*/*");
        assert!(parse_and_validate_manifest_str(&bad_wildcard).is_err());
    }

    #[test]
    fn compiles_and_dynamically_loads_real_chatgpt_cdylib_module() {
        let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        let plugin_crate_dir = manifest_dir.parent().unwrap().join("plugins").join("chatgpt");
        let tmp = tempfile::tempdir().unwrap();
        let target_dir = tmp.path().join("plugin-target");

        let status = Command::new("cargo")
            .arg("build")
            .arg("--manifest-path")
            .arg(plugin_crate_dir.join("Cargo.toml"))
            .arg("--target-dir")
            .arg(&target_dir)
            .status()
            .expect("Failed spawning cargo build for plugins/chatgpt");
        assert!(status.success(), "plugins/chatgpt cdylib build failed");

        let debug_dir = target_dir.join("debug");
        #[cfg(windows)]
        let lib_name = "chatgpt.dll";
        #[cfg(target_os = "macos")]
        let lib_name = "libchatgpt.dylib";
        #[cfg(all(unix, not(target_os = "macos")))]
        let lib_name = "libchatgpt.so";

        let built_lib = debug_dir.join(lib_name);
        assert!(built_lib.is_file(), "Expected compiled cdylib at {}", built_lib.display());

        let plugins_dir = tmp.path().join("plugins");
        fs::create_dir_all(&plugins_dir).unwrap();
        let deployed_lib = plugins_dir.join(lib_name);
        fs::copy(&built_lib, &deployed_lib).unwrap();

        let mgr = PluginManager::new_with_dirs(
            tmp.path().join("data"),
            plugins_dir.clone(),
            vec![plugins_dir.clone()],
        );
        let records = mgr.list_records();
        assert_eq!(records.len(), 1);
        assert_eq!(records[0].source_kind, PluginSourceKind::Cdylib);
        assert_eq!(records[0].spec.id, "chatgpt");
        assert_eq!(records[0].spec.hostname, "chatgpt.com");
        assert!(records[0].spec.matches_target_alias("openai"));
    }
}
