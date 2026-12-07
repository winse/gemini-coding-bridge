use crate::error::{HostError, HostResult};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

pub const LOCAL_MCP_PREFIX: &str = "local_mcp__";
pub const DEFAULT_MCP_TIMEOUT_MS: u64 = 30_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum McpTransportKind {
    Stdio,
    StreamableHttp,
}

impl Default for McpTransportKind {
    fn default() -> Self {
        Self::Stdio
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum McpTrustMode {
    AlwaysAsk,
    AskByAnnotation,
}

impl Default for McpTrustMode {
    fn default() -> Self {
        Self::AskByAnnotation
    }
}

fn default_true() -> bool {
    true
}

fn default_timeout_ms() -> u64 {
    DEFAULT_MCP_TIMEOUT_MS
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpServerConfig {
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default)]
    pub transport: McpTransportKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub env: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(default)]
    pub headers: BTreeMap<String, String>,
    #[serde(default)]
    pub trust: McpTrustMode,
    #[serde(default = "default_timeout_ms")]
    pub timeout_ms: u64,
    #[serde(default)]
    pub disabled_tools: Vec<String>,
    #[serde(default)]
    pub read_only_overrides: Vec<String>,
}

impl Default for McpServerConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            transport: McpTransportKind::Stdio,
            command: None,
            args: Vec::new(),
            env: BTreeMap::new(),
            url: None,
            headers: BTreeMap::new(),
            trust: McpTrustMode::AskByAnnotation,
            timeout_ms: DEFAULT_MCP_TIMEOUT_MS,
            disabled_tools: Vec::new(),
            read_only_overrides: Vec::new(),
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpConfigFile {
    #[serde(default)]
    pub mcp_servers: BTreeMap<String, McpServerConfig>,
    #[serde(default)]
    pub trusted_project_workspaces: HashSet<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpToolDescriptor {
    pub qualified_name: String,
    pub server_id: String,
    pub raw_name: String,
    pub description: String,
    pub input_schema: Value,
    pub enabled: bool,
    pub read_only_hint: bool,
    pub destructive_hint: bool,
    pub effective_read_only: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpServerPublicView {
    pub server_id: String,
    pub scope: String, // "global" | "project"
    pub enabled: bool,
    pub connected: bool,
    pub status: String, // "connected" | "disabled" | "error" | "untrusted_project"
    pub transport: McpTransportKind,
    pub command: Option<String>,
    pub args: Vec<String>,
    pub env_keys: Vec<String>, // NEVER expose env secret values to browser frontend
    pub url: Option<String>,
    pub header_keys: Vec<String>, // NEVER expose header secret values to browser frontend
    pub trust: McpTrustMode,
    pub timeout_ms: u64,
    pub disabled_tools: Vec<String>,
    pub read_only_overrides: Vec<String>,
    pub tools: Vec<McpToolDescriptor>,
    pub last_error: Option<String>,
    pub stderr_tail: Vec<String>,
    pub cloud_overlap_hint: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpImportCandidate {
    pub source_app: String,
    pub source_path: String,
    pub server_id: String,
    pub transport: McpTransportKind,
    pub command_or_url: String,
    pub cloud_overlap_hint: Option<String>,
    pub config: McpServerConfig,
}

/// Normalizes any external server ID or tool name into `[a-zA-Z0-9_-]` without double underscores.
pub fn normalize_identifier(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut prev_underscore = false;
    for ch in raw.trim().chars() {
        if ch.is_ascii_alphanumeric() || ch == '-' {
            out.push(ch);
            prev_underscore = false;
        } else if !prev_underscore {
            out.push('_');
            prev_underscore = true;
        }
    }
    let trimmed = out.trim_matches('_').to_string();
    if trimmed.is_empty() {
        "unnamed".to_string()
    } else {
        trimmed
    }
}

pub fn format_qualified_mcp_tool(server_id: &str, raw_tool_name: &str) -> String {
    format!(
        "{LOCAL_MCP_PREFIX}{}___{}",
        normalize_identifier(server_id).to_ascii_lowercase(),
        normalize_identifier(raw_tool_name)
    )
    .replace("___", "__")
}

/// Parses `local_mcp__<server_id>__<tool_name>` into `(server_id, tool_name)`.
pub fn parse_local_mcp_tool_name(qualified: &str) -> Option<(String, String)> {
    let rest = qualified.strip_prefix(LOCAL_MCP_PREFIX)?;
    let sep = rest.find("__")?;
    let server_id = &rest[..sep];
    let tool_part = &rest[sep + 2..];
    if server_id.is_empty() || tool_part.is_empty() {
        return None;
    }
    Some((server_id.to_string(), tool_part.to_string()))
}

/// Expands `${ENV_VAR}` placeholders using host environment variables (`env_lookup` injectable for tests).
pub fn expand_env_placeholders<F>(input: &str, mut env_lookup: F) -> String
where
    F: FnMut(&str) -> Option<String>,
{
    static ENV_RE: OnceLock<Regex> = OnceLock::new();
    let re = ENV_RE.get_or_init(|| Regex::new(r"\$\{([A-Za-z_][A-Za-z0-9_]*)\}").expect("valid regex"));
    let mut result = String::with_capacity(input.len());
    let mut last_end = 0;
    for caps in re.captures_iter(input) {
        let m = caps.get(0).unwrap();
        let var_name = caps.get(1).unwrap().as_str();
        result.push_str(&input[last_end..m.start()]);
        if let Some(val) = env_lookup(var_name) {
            result.push_str(&val);
        }
        last_end = m.end();
    }
    result.push_str(&input[last_end..]);
    result
}

/// Detects public SaaS services commonly available natively in Gemini Web `Customize -> Connectors`.
pub fn detect_cloud_connector_overlap(server_id: &str, cfg: &McpServerConfig) -> Option<String> {
    let hay = format!(
        "{} {} {} {}",
        server_id,
        cfg.command.as_deref().unwrap_or(""),
        cfg.args.join(" "),
        cfg.url.as_deref().unwrap_or("")
    )
    .to_ascii_lowercase();

    let cloud_candidates = [
        ("github", "GitHub"),
        ("gdrive", "Google Drive"),
        ("google-drive", "Google Drive"),
        ("google_workspace", "Google Workspace"),
        ("gmail", "Gmail"),
        ("notion", "Notion"),
        ("linear", "Linear"),
        ("slack", "Slack"),
        ("asana", "Asana"),
        ("jira", "Jira"),
    ];

    for (kw, label) in cloud_candidates {
        if hay.contains(kw) {
            return Some(format!(
                "检测到 {label} 属于公网服务：若已在 Gemini 网页的 Customize → Connectors 中连接，建议此处保持关闭直接走云端原生通道；仅在访问内网私有实例或本机专属凭据时开启本地托管。"
            ));
        }
    }
    None
}

/// Parses loosely-typed external `mcpServers` JSON (Claude Desktop / Cursor / SuperAssistant format)
/// into normalized `McpServerConfig` entries.
pub fn parse_external_mcp_json(raw_json: &Value) -> BTreeMap<String, McpServerConfig> {
    let mut out = BTreeMap::new();
    let servers_obj = raw_json
        .get("mcpServers")
        .or_else(|| raw_json.get("servers"))
        .and_then(|v| v.as_object());

    let Some(map) = servers_obj else {
        return out;
    };

    for (raw_id, entry) in map {
        let Some(obj) = entry.as_object() else {
            continue;
        };
        let norm_id = normalize_identifier(raw_id).to_ascii_lowercase();
        let enabled = obj
            .get("enabled")
            .and_then(|v| v.as_bool())
            .unwrap_or_else(|| !obj.get("disabled").and_then(|v| v.as_bool()).unwrap_or(false));

        let url = obj
            .get("url")
            .or_else(|| obj.get("serverUrl"))
            .or_else(|| obj.get("uri"))
            .and_then(|v| v.as_str())
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());

        let command = obj
            .get("command")
            .and_then(|v| v.as_str())
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());

        let transport = match obj.get("transport").or_else(|| obj.get("type")).and_then(|v| v.as_str()) {
            Some("http" | "sse" | "streamable_http" | "streamable-http" | "streamableHttp") => {
                McpTransportKind::StreamableHttp
            }
            Some("stdio") => McpTransportKind::Stdio,
            _ => {
                if url.is_some() && command.is_none() {
                    McpTransportKind::StreamableHttp
                } else {
                    McpTransportKind::Stdio
                }
            }
        };

        if transport == McpTransportKind::Stdio && command.is_none() {
            continue;
        }
        if transport == McpTransportKind::StreamableHttp && url.is_none() {
            continue;
        }

        let args = obj
            .get("args")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|x| x.as_str().map(str::to_string))
                    .collect()
            })
            .unwrap_or_default();

        let env = obj
            .get("env")
            .and_then(|v| v.as_object())
            .map(|m| {
                m.iter()
                    .filter_map(|(k, v)| v.as_str().map(|s| (k.clone(), s.to_string())))
                    .collect()
            })
            .unwrap_or_default();

        let headers = obj
            .get("headers")
            .and_then(|v| v.as_object())
            .map(|m| {
                m.iter()
                    .filter_map(|(k, v)| v.as_str().map(|s| (k.clone(), s.to_string())))
                    .collect()
            })
            .unwrap_or_default();

        let trust = match obj.get("trust").and_then(|v| v.as_str()) {
            Some("always_ask") => McpTrustMode::AlwaysAsk,
            _ => McpTrustMode::AskByAnnotation,
        };

        let timeout_ms = obj
            .get("timeoutMs")
            .or_else(|| obj.get("timeout"))
            .and_then(|v| v.as_u64())
            .unwrap_or(DEFAULT_MCP_TIMEOUT_MS)
            .clamp(1_000, 300_000);

        let disabled_tools = obj
            .get("disabledTools")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|x| x.as_str().map(str::to_string))
                    .collect()
            })
            .unwrap_or_default();

        let read_only_overrides = obj
            .get("readOnlyOverrides")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|x| x.as_str().map(str::to_string))
                    .collect()
            })
            .unwrap_or_default();

        out.insert(
            norm_id,
            McpServerConfig {
                enabled,
                transport,
                command,
                args,
                env,
                url,
                headers,
                trust,
                timeout_ms,
                disabled_tools,
                read_only_overrides,
            },
        );
    }

    out
}

impl McpConfigFile {
    pub fn config_path(data_dir: &Path) -> PathBuf {
        data_dir.join("mcp_servers.json")
    }

    pub fn load(data_dir: &Path) -> HostResult<Self> {
        let path = Self::config_path(data_dir);
        if !path.exists() {
            return Ok(Self::default());
        }
        let raw = fs::read_to_string(&path).map_err(|e| {
            HostError::invalid_protocol(format!("Failed reading {}: {e}", path.display()))
        })?;
        let val: Value = serde_json::from_str(&raw).map_err(|e| {
            HostError::invalid_protocol(format!("Malformed JSON in {}: {e}", path.display()))
        })?;
        if let Ok(typed) = serde_json::from_value::<McpConfigFile>(val.clone()) {
            if !typed.mcp_servers.is_empty() || !typed.trusted_project_workspaces.is_empty() {
                return Ok(typed);
            }
        }
        Ok(McpConfigFile {
            mcp_servers: parse_external_mcp_json(&val),
            trusted_project_workspaces: HashSet::new(),
        })
    }

    pub fn save(&self, data_dir: &Path) -> HostResult<()> {
        fs::create_dir_all(data_dir).map_err(|e| {
            HostError::invalid_protocol(format!("Failed creating {}: {e}", data_dir.display()))
        })?;
        let path = Self::config_path(data_dir);
        let tmp = data_dir.join("mcp_servers.json.tmp");
        let serialized = serde_json::to_string_pretty(self)
            .map_err(|e| HostError::invalid_protocol(format!("Serialize mcp_servers failed: {e}")))?;
        fs::write(&tmp, serialized).map_err(|e| {
            HostError::invalid_protocol(format!("Write {} failed: {e}", tmp.display()))
        })?;
        fs::rename(&tmp, &path).map_err(|e| {
            HostError::invalid_protocol(format!("Rename {} failed: {e}", path.display()))
        })?;
        Ok(())
    }
}

/// Loads project-local `.gcb/mcp.json` or `.mcp.json` from a workspace root without executing anything.
pub fn load_project_mcp_servers(workspace_root: &Path) -> Option<(PathBuf, BTreeMap<String, McpServerConfig>)> {
    let candidates = [
        workspace_root.join(".gcb").join("mcp.json"),
        workspace_root.join(".mcp.json"),
    ];
    for path in candidates {
        if path.is_file() {
            if let Ok(raw) = fs::read_to_string(&path) {
                if let Ok(val) = serde_json::from_str::<Value>(&raw) {
                    let parsed = parse_external_mcp_json(&val);
                    if !parsed.is_empty() {
                        return Some((path, parsed));
                    }
                }
            }
        }
    }
    None
}

/// Scans standard local paths for Claude Desktop and Cursor MCP configurations for one-click import.
pub fn scan_import_candidates(extra_paths: &[PathBuf]) -> Vec<McpImportCandidate> {
    let mut paths_to_check: Vec<(String, PathBuf)> = Vec::new();
    for p in extra_paths {
        paths_to_check.push(("Custom".to_string(), p.clone()));
    }

    if let Ok(appdata) = std::env::var("APPDATA") {
        paths_to_check.push((
            "Claude Desktop".to_string(),
            PathBuf::from(&appdata).join("Claude").join("claude_desktop_config.json"),
        ));
    }
    if let Ok(home) = std::env::var("HOME").or_else(|_| std::env::var("USERPROFILE")) {
        let home_pb = PathBuf::from(home);
        paths_to_check.push((
            "Cursor".to_string(),
            home_pb.join(".cursor").join("mcp.json"),
        ));
        paths_to_check.push((
            "Claude Desktop".to_string(),
            home_pb
                .join("Library")
                .join("Application Support")
                .join("Claude")
                .join("claude_desktop_config.json"),
        ));
        paths_to_check.push((
            "Claude Code".to_string(),
            home_pb.join(".claude.json"),
        ));
    }

    let mut results = Vec::new();
    let mut seen: HashMap<String, bool> = HashMap::new();

    for (app, path) in paths_to_check {
        let key = path.to_string_lossy().to_string();
        if seen.contains_key(&key) || !path.is_file() {
            continue;
        }
        seen.insert(key.clone(), true);

        let Ok(raw) = fs::read_to_string(&path) else {
            continue;
        };
        let Ok(val) = serde_json::from_str::<Value>(&raw) else {
            continue;
        };
        let parsed = parse_external_mcp_json(&val);
        for (server_id, mut cfg) in parsed {
            let cmd_or_url = match cfg.transport {
                McpTransportKind::Stdio => format!(
                    "{} {}",
                    cfg.command.as_deref().unwrap_or(""),
                    cfg.args.join(" ")
                )
                .trim()
                .to_string(),
                McpTransportKind::StreamableHttp => cfg.url.clone().unwrap_or_default(),
            };
            let overlap = detect_cloud_connector_overlap(&server_id, &cfg);
            if overlap.is_some() {
                cfg.enabled = false;
            }
            results.push(McpImportCandidate {
                source_app: app.clone(),
                source_path: key.clone(),
                server_id,
                transport: cfg.transport,
                command_or_url: cmd_or_url,
                cloud_overlap_hint: overlap,
                config: cfg,
            });
        }
    }

    results
}

pub fn build_raw_mcp_tool_descriptor(
    server_id: &str,
    server_cfg: &McpServerConfig,
    raw_tool: &Value,
) -> Option<McpToolDescriptor> {
    let raw_name = raw_tool.get("name")?.as_str()?.trim();
    if raw_name.is_empty() {
        return None;
    }
    let description = raw_tool
        .get("description")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    let input_schema = raw_tool
        .get("inputSchema")
        .or_else(|| raw_tool.get("input_schema"))
        .cloned()
        .unwrap_or_else(|| json!({ "type": "object", "properties": {} }));

    let annotations = raw_tool.get("annotations");
    let read_only_hint = annotations
        .and_then(|a| a.get("readOnlyHint"))
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let destructive_hint = annotations
        .and_then(|a| a.get("destructiveHint"))
        .and_then(|v| v.as_bool())
        .unwrap_or(false);

    let qualified_name = format_qualified_mcp_tool(server_id, raw_name);
    let enabled = !server_cfg.disabled_tools.iter().any(|d| d == raw_name || d == &qualified_name);
    let user_ro_override = server_cfg
        .read_only_overrides
        .iter()
        .any(|r| r == raw_name || r == &qualified_name);

    let effective_read_only = (read_only_hint || user_ro_override) && !destructive_hint;

    Some(McpToolDescriptor {
        qualified_name,
        server_id: server_id.to_string(),
        raw_name: raw_name.to_string(),
        description,
        input_schema,
        enabled,
        read_only_hint,
        destructive_hint,
        effective_read_only,
    })
}
