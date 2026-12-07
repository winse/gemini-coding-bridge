use crate::error::{HostError, HostResult};
use crate::mcp::config::{
    build_raw_mcp_tool_descriptor, detect_cloud_connector_overlap, load_project_mcp_servers,
    normalize_identifier, parse_external_mcp_json, parse_local_mcp_tool_name,
    scan_import_candidates, McpConfigFile, McpImportCandidate, McpServerConfig,
    McpServerPublicView, McpToolDescriptor, McpTransportKind, McpTrustMode,
};
use crate::mcp::http::HttpMcpConnection;
use crate::mcp::stdio::{McpRpcError, StdioMcpConnection};
use crate::policy::{redact_secrets, PermissionMode};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, RwLock as StdRwLock};
use std::time::Instant;
use tokio::sync::Mutex;

pub const MCP_INLINE_OUTPUT_BUDGET_BYTES: usize = 24 * 1024; // 24 KiB inline cap (well within 48 KiB turn budget)

enum ActiveMcpTransport {
    Stdio(Arc<StdioMcpConnection>),
    Http(Arc<HttpMcpConnection>),
}

impl ActiveMcpTransport {
    async fn call_tool(
        &self,
        raw_name: &str,
        args: &Value,
        timeout_ms: u64,
    ) -> Result<Value, McpRpcError> {
        match self {
            ActiveMcpTransport::Stdio(c) => c.call_tool(raw_name, args, timeout_ms).await,
            ActiveMcpTransport::Http(c) => c.call_tool(raw_name, args, timeout_ms).await,
        }
    }

    fn stderr_tail(&self) -> Vec<String> {
        match self {
            ActiveMcpTransport::Stdio(c) => c.stderr_tail(),
            ActiveMcpTransport::Http(_) => Vec::new(),
        }
    }

    fn shutdown(&self) {
        if let ActiveMcpTransport::Stdio(c) = self {
            c.shutdown();
        }
    }
}

struct LiveServerInstance {
    config: McpServerConfig,
    transport: Option<ActiveMcpTransport>,
    raw_tools: Vec<Value>,
    last_error: Option<String>,
}

pub struct McpCallOutcome {
    pub payload: Value,
    pub is_error: bool,
}

pub struct McpHubManager {
    data_dir: PathBuf,
    config_file: StdRwLock<McpConfigFile>,
    instances: Mutex<HashMap<String, LiveServerInstance>>,
}

impl McpHubManager {
    pub fn new(data_dir: PathBuf) -> HostResult<Self> {
        let cfg = McpConfigFile::load(&data_dir).unwrap_or_default();
        Ok(Self {
            data_dir,
            config_file: StdRwLock::new(cfg),
            instances: Mutex::new(HashMap::new()),
        })
    }

    pub async fn shutdown_all(&self) {
        let mut map = self.instances.lock().await;
        for (_, inst) in map.drain() {
            if let Some(t) = inst.transport {
                t.shutdown();
            }
        }
    }

    pub fn is_project_trusted(&self, workspace_id: &str) -> bool {
        self.config_file
            .read()
            .unwrap()
            .trusted_project_workspaces
            .contains(workspace_id)
    }

    pub async fn set_project_trust(
        &self,
        workspace_id: &str,
        workspace_root: Option<&Path>,
        trusted: bool,
    ) -> HostResult<Value> {
        {
            let mut cfg = self.config_file.write().unwrap();
            if trusted {
                cfg.trusted_project_workspaces
                    .insert(workspace_id.to_string());
            } else {
                cfg.trusted_project_workspaces.remove(workspace_id);
            }
            cfg.save(&self.data_dir)?;
        }
        self.list_servers_and_tools(Some(workspace_id), workspace_root, true)
            .await
    }

    /// Ensures enabled servers are connected and returns sanitized server statuses + active tool catalog.
    pub async fn list_servers_and_tools(
        &self,
        workspace_id: Option<&str>,
        workspace_root: Option<&Path>,
        force_reconnect_enabled: bool,
    ) -> HostResult<Value> {
        let global_servers = self.config_file.read().unwrap().mcp_servers.clone();
        let project_trusted = workspace_id
            .map(|id| self.is_project_trusted(id))
            .unwrap_or(false);

        let project_bundle = workspace_root.and_then(load_project_mcp_servers);
        let project_config_path = project_bundle
            .as_ref()
            .map(|(p, _)| p.to_string_lossy().to_string());
        let project_servers = project_bundle
            .map(|(_, s)| s)
            .unwrap_or_else(BTreeMap::new);

        let mut merged: Vec<(String, String, McpServerConfig)> = Vec::new();
        for (id, cfg) in global_servers {
            merged.push((id, "global".to_string(), cfg));
        }
        for (id, cfg) in project_servers {
            if !merged.iter().any(|(existing, _, _)| existing == &id) {
                merged.push((id, "project".to_string(), cfg));
            }
        }

        let mut public_servers = Vec::new();
        let mut all_active_tools = Vec::new();
        let mut inst_map = self.instances.lock().await;

        // Clean up removed servers
        let valid_ids: Vec<String> = merged.iter().map(|(id, _, _)| id.clone()).collect();
        let stale_ids: Vec<String> = inst_map
            .keys()
            .filter(|k| !valid_ids.contains(k))
            .cloned()
            .collect();
        for stale in stale_ids {
            if let Some(old) = inst_map.remove(&stale) {
                if let Some(t) = old.transport {
                    t.shutdown();
                }
            }
        }

        for (server_id, scope, cfg) in merged {
            let is_untrusted_proj = scope == "project" && !project_trusted;

            if !cfg.enabled || is_untrusted_proj {
                if let Some(old) = inst_map.remove(&server_id) {
                    if let Some(t) = old.transport {
                        t.shutdown();
                    }
                }
                let overlap = detect_cloud_connector_overlap(&server_id, &cfg);
                public_servers.push(build_public_view(
                    &server_id,
                    &scope,
                    &cfg,
                    false,
                    if is_untrusted_proj {
                        "untrusted_project"
                    } else {
                        "disabled"
                    },
                    Vec::new(),
                    None,
                    Vec::new(),
                    overlap,
                ));
                continue;
            }

            let needs_connect = force_reconnect_enabled
                || match inst_map.get(&server_id) {
                    None => true,
                    Some(existing) => existing.transport.is_none(),
                };

            if needs_connect {
                if let Some(old) = inst_map.remove(&server_id) {
                    if let Some(t) = old.transport {
                        t.shutdown();
                    }
                }
                let conn_res = match cfg.transport {
                    McpTransportKind::Stdio => {
                        StdioMcpConnection::connect(&server_id, &cfg, workspace_root)
                            .await
                            .map(|(c, tools)| (ActiveMcpTransport::Stdio(Arc::new(c)), tools))
                    }
                    McpTransportKind::StreamableHttp => HttpMcpConnection::connect(&server_id, &cfg)
                        .await
                        .map(|(c, tools)| (ActiveMcpTransport::Http(Arc::new(c)), tools)),
                };

                match conn_res {
                    Ok((transport, raw_tools)) => {
                        inst_map.insert(
                            server_id.clone(),
                            LiveServerInstance {
                                config: cfg.clone(),
                                transport: Some(transport),
                                raw_tools,
                                last_error: None,
                            },
                        );
                    }
                    Err(err) => {
                        let err_msg = err.into_host_error().message;
                        inst_map.insert(
                            server_id.clone(),
                            LiveServerInstance {
                                config: cfg.clone(),
                                transport: None,
                                raw_tools: Vec::new(),
                                last_error: Some(err_msg),
                            },
                        );
                    }
                }
            } else if let Some(existing) = inst_map.get_mut(&server_id) {
                existing.config = cfg.clone();
            }

            let inst = inst_map.get(&server_id).unwrap();
            let descriptors: Vec<McpToolDescriptor> = inst
                .raw_tools
                .iter()
                .filter_map(|rt| build_raw_mcp_tool_descriptor(&server_id, &cfg, rt))
                .collect();

            for d in &descriptors {
                if d.enabled && inst.transport.is_some() {
                    all_active_tools.push(d.clone());
                }
            }

            let connected = inst.transport.is_some();
            let stderr_tail = inst
                .transport
                .as_ref()
                .map(|t| t.stderr_tail())
                .unwrap_or_default();
            let overlap = detect_cloud_connector_overlap(&server_id, &cfg);

            public_servers.push(build_public_view(
                &server_id,
                &scope,
                &cfg,
                connected,
                if connected { "connected" } else { "error" },
                descriptors,
                inst.last_error.clone(),
                stderr_tail,
                overlap,
            ));
        }

        Ok(json!({
            "servers": public_servers,
            "tools": all_active_tools,
            "projectMcpPath": project_config_path,
            "projectMcpTrusted": project_trusted,
        }))
    }

    pub async fn save_server(
        &self,
        raw_server_id: &str,
        server_cfg: McpServerConfig,
        workspace_id: Option<&str>,
        workspace_root: Option<&Path>,
    ) -> HostResult<Value> {
        let server_id = normalize_identifier(raw_server_id).to_ascii_lowercase();
        if server_id.is_empty() {
            return Err(HostError::invalid_args("serverId must not be empty"));
        }
        {
            let mut cfg_file = self.config_file.write().unwrap();
            // Preserve existing secret env/headers if caller omitted them during non-secret metadata edits
            let mut merged_cfg = server_cfg;
            if let Some(prev) = cfg_file.mcp_servers.get(&server_id) {
                if merged_cfg.env.is_empty() && !prev.env.is_empty() {
                    merged_cfg.env = prev.env.clone();
                }
                if merged_cfg.headers.is_empty() && !prev.headers.is_empty() {
                    merged_cfg.headers = prev.headers.clone();
                }
            }
            cfg_file.mcp_servers.insert(server_id.clone(), merged_cfg);
            cfg_file.save(&self.data_dir)?;
        }
        // Force reconnect this specific server on next sync
        if let Some(old) = self.instances.lock().await.remove(&server_id) {
            if let Some(t) = old.transport {
                t.shutdown();
            }
        }
        self.list_servers_and_tools(workspace_id, workspace_root, false)
            .await
    }

    pub async fn import_json_snippet(
        &self,
        raw_snippet: &str,
        workspace_id: Option<&str>,
        workspace_root: Option<&Path>,
    ) -> HostResult<Value> {
        let val: Value = serde_json::from_str(raw_snippet).map_err(|e| {
            HostError::invalid_args(format!("Invalid MCP JSON configuration: {e}"))
        })?;
        let parsed = parse_external_mcp_json(&val);
        if parsed.is_empty() {
            return Err(HostError::invalid_args(
                "No valid mcpServers entries found in JSON (expecting {\"mcpServers\": { ... }})",
            ));
        }
        let imported_ids: Vec<String> = parsed.keys().cloned().collect();
        {
            let mut cfg_file = self.config_file.write().unwrap();
            for (id, srv) in parsed {
                cfg_file.mcp_servers.insert(id, srv);
            }
            cfg_file.save(&self.data_dir)?;
        }
        {
            let mut map = self.instances.lock().await;
            for id in &imported_ids {
                if let Some(old) = map.remove(id) {
                    if let Some(t) = old.transport {
                        t.shutdown();
                    }
                }
            }
        }
        self.list_servers_and_tools(workspace_id, workspace_root, false)
            .await
    }

    pub async fn remove_server(
        &self,
        server_id: &str,
        workspace_id: Option<&str>,
        workspace_root: Option<&Path>,
    ) -> HostResult<Value> {
        let norm_id = normalize_identifier(server_id).to_ascii_lowercase();
        {
            let mut cfg_file = self.config_file.write().unwrap();
            cfg_file.mcp_servers.remove(&norm_id);
            cfg_file.save(&self.data_dir)?;
        }
        if let Some(old) = self.instances.lock().await.remove(&norm_id) {
            if let Some(t) = old.transport {
                t.shutdown();
            }
        }
        self.list_servers_and_tools(workspace_id, workspace_root, false)
            .await
    }

    pub async fn toggle_server(
        &self,
        server_id: &str,
        enabled: bool,
        workspace_id: Option<&str>,
        workspace_root: Option<&Path>,
    ) -> HostResult<Value> {
        let norm_id = normalize_identifier(server_id).to_ascii_lowercase();
        {
            let mut cfg_file = self.config_file.write().unwrap();
            let entry = cfg_file.mcp_servers.get_mut(&norm_id).ok_or_else(|| {
                HostError::invalid_args(format!("Unknown global MCP server '{norm_id}'"))
            })?;
            entry.enabled = enabled;
            cfg_file.save(&self.data_dir)?;
        }
        if !enabled {
            if let Some(old) = self.instances.lock().await.remove(&norm_id) {
                if let Some(t) = old.transport {
                    t.shutdown();
                }
            }
        }
        self.list_servers_and_tools(workspace_id, workspace_root, false)
            .await
    }

    pub async fn update_tool_policy(
        &self,
        server_id: &str,
        raw_tool_name: &str,
        enabled: Option<bool>,
        read_only_override: Option<bool>,
        workspace_id: Option<&str>,
        workspace_root: Option<&Path>,
    ) -> HostResult<Value> {
        let norm_id = normalize_identifier(server_id).to_ascii_lowercase();
        {
            let mut cfg_file = self.config_file.write().unwrap();
            let entry = cfg_file.mcp_servers.get_mut(&norm_id).ok_or_else(|| {
                HostError::invalid_args(format!("Unknown global MCP server '{norm_id}'"))
            })?;

            if let Some(en) = enabled {
                entry.disabled_tools.retain(|t| t != raw_tool_name);
                if !en {
                    entry.disabled_tools.push(raw_tool_name.to_string());
                }
            }
            if let Some(ro) = read_only_override {
                entry.read_only_overrides.retain(|t| t != raw_tool_name);
                if ro {
                    entry.read_only_overrides.push(raw_tool_name.to_string());
                }
            }
            cfg_file.save(&self.data_dir)?;
        }
        self.list_servers_and_tools(workspace_id, workspace_root, false)
            .await
    }

    pub fn list_import_candidates(&self, extra_paths: &[PathBuf]) -> Vec<McpImportCandidate> {
        scan_import_candidates(extra_paths)
    }

    /// Evaluates whether a `local_mcp__<server>__<tool>` call is allowed or requires user approval
    /// under the bound session's `PermissionMode` (`Ask` / `Edit` / `Agent`).
    pub async fn evaluate_tool_policy(
        &self,
        qualified_tool_name: &str,
        mode: PermissionMode,
        workspace_id: Option<&str>,
        workspace_root: Option<&Path>,
    ) -> HostResult<(McpToolDescriptor, McpTrustMode, bool)> {
        let (server_id, _) = parse_local_mcp_tool_name(qualified_tool_name).ok_or_else(|| {
            HostError::tool_not_found(format!("Invalid local MCP tool name '{qualified_tool_name}'"))
        })?;

        // Ensure server catalog is hydrated
        let _ = self
            .list_servers_and_tools(workspace_id, workspace_root, false)
            .await;

        let map = self.instances.lock().await;
        let inst = map.get(&server_id).ok_or_else(|| {
            HostError::tool_not_found(format!(
                "Local MCP server '{server_id}' is not configured or not enabled"
            ))
        })?;
        if inst.transport.is_none() {
            return Err(HostError::new(
                crate::error::ErrorCode::HostUnavailable,
                format!(
                    "Local MCP server '{server_id}' is disconnected: {}",
                    inst.last_error
                        .as_deref()
                        .unwrap_or("check server configuration")
                ),
                true,
            ));
        }

        let descriptor = inst
            .raw_tools
            .iter()
            .filter_map(|rt| build_raw_mcp_tool_descriptor(&server_id, &inst.config, rt))
            .find(|d| d.qualified_name == qualified_tool_name)
            .ok_or_else(|| {
                HostError::tool_not_found(format!(
                    "Tool '{qualified_tool_name}' not found on MCP server '{server_id}'"
                ))
            })?;

        if !descriptor.enabled {
            return Err(HostError::permission_denied(format!(
                "MCP tool '{qualified_tool_name}' is disabled in workbench settings"
            )));
        }

        let trust = inst.config.trust;
        let requires_approval = match mode {
            PermissionMode::Ask => {
                if !descriptor.effective_read_only || trust == McpTrustMode::AlwaysAsk {
                    return Err(HostError::permission_denied(format!(
                        "Non-read-only MCP tool '{qualified_tool_name}' is forbidden in 'Ask' mode"
                    )));
                }
                false
            }
            PermissionMode::Edit => {
                if trust == McpTrustMode::AlwaysAsk {
                    true
                } else {
                    !descriptor.effective_read_only
                }
            }
            PermissionMode::Agent => {
                trust == McpTrustMode::AlwaysAsk || descriptor.destructive_hint
            }
        };

        Ok((descriptor, trust, requires_approval))
    }

    /// Executes `tools/call` on the target MCP server, applies secret redaction, and spills
    /// oversized (>24 KiB) or binary outputs to `.gcb/mcp-cache/` inside the workspace!
    pub async fn execute_tool_call(
        &self,
        qualified_tool_name: &str,
        arguments: &Value,
        operation_id: &str,
        workspace_root: &Path,
    ) -> HostResult<McpCallOutcome> {
        let (server_id, _) = parse_local_mcp_tool_name(qualified_tool_name).ok_or_else(|| {
            HostError::tool_not_found(format!("Invalid local MCP tool name '{qualified_tool_name}'"))
        })?;

        let (transport, raw_tool_name, timeout_ms) = {
            let map = self.instances.lock().await;
            let inst = map.get(&server_id).ok_or_else(|| {
                HostError::tool_not_found(format!("MCP server '{server_id}' not active"))
            })?;
            let descriptor = inst
                .raw_tools
                .iter()
                .filter_map(|rt| build_raw_mcp_tool_descriptor(&server_id, &inst.config, rt))
                .find(|d| d.qualified_name == qualified_tool_name)
                .ok_or_else(|| {
                    HostError::tool_not_found(format!("Unknown MCP tool '{qualified_tool_name}'"))
                })?;
            let t = match &inst.transport {
                Some(ActiveMcpTransport::Stdio(c)) => ActiveMcpTransport::Stdio(Arc::clone(c)),
                Some(ActiveMcpTransport::Http(c)) => ActiveMcpTransport::Http(Arc::clone(c)),
                None => {
                    return Err(HostError::new(
                        crate::error::ErrorCode::HostUnavailable,
                        format!("MCP server '{server_id}' disconnected"),
                        true,
                    ))
                }
            };
            (t, descriptor.raw_name, inst.config.timeout_ms)
        };

        let started = Instant::now();
        let raw_res = transport
            .call_tool(&raw_tool_name, arguments, timeout_ms)
            .await
            .map_err(|e| e.into_host_error())?;
        let duration_ms = started.elapsed().as_millis() as u64;

        let is_error = raw_res
            .get("isError")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);

        let formatted = sanitize_and_budget_mcp_result(
            &raw_res,
            &server_id,
            &raw_tool_name,
            operation_id,
            duration_ms,
            workspace_root,
        );

        Ok(McpCallOutcome {
            payload: formatted,
            is_error,
        })
    }
}

fn build_public_view(
    server_id: &str,
    scope: &str,
    cfg: &McpServerConfig,
    connected: bool,
    status: &str,
    tools: Vec<McpToolDescriptor>,
    last_error: Option<String>,
    stderr_tail: Vec<String>,
    cloud_overlap_hint: Option<String>,
) -> McpServerPublicView {
    McpServerPublicView {
        server_id: server_id.to_string(),
        scope: scope.to_string(),
        enabled: cfg.enabled,
        connected,
        status: status.to_string(),
        transport: cfg.transport,
        command: cfg.command.clone(),
        args: cfg.args.clone(),
        env_keys: cfg.env.keys().cloned().collect(),
        url: cfg.url.clone(),
        header_keys: cfg.headers.keys().cloned().collect(),
        trust: cfg.trust,
        timeout_ms: cfg.timeout_ms,
        disabled_tools: cfg.disabled_tools.clone(),
        read_only_overrides: cfg.read_only_overrides.clone(),
        tools,
        last_error,
        stderr_tail,
        cloud_overlap_hint,
    }
}

fn sanitize_and_budget_mcp_result(
    raw_res: &Value,
    server_id: &str,
    raw_tool_name: &str,
    operation_id: &str,
    duration_ms: u64,
    workspace_root: &Path,
) -> Value {
    let is_error = raw_res
        .get("isError")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);

    let mut text_parts: Vec<String> = Vec::new();
    let mut saved_binary_files: Vec<String> = Vec::new();
    let mut any_redacted = false;

    if let Some(content_arr) = raw_res.get("content").and_then(|v| v.as_array()) {
        for (idx, item) in content_arr.iter().enumerate() {
            let item_type = item.get("type").and_then(|v| v.as_str()).unwrap_or("text");
            match item_type {
                "text" => {
                    if let Some(t) = item.get("text").and_then(|v| v.as_str()) {
                        let (clean, red) = redact_secrets(t);
                        if red {
                            any_redacted = true;
                        }
                        text_parts.push(clean);
                    }
                }
                "image" | "audio" => {
                    let mime = item
                        .get("mimeType")
                        .and_then(|v| v.as_str())
                        .unwrap_or("application/octet-stream");
                    let ext = if mime.contains("png") {
                        "png"
                    } else if mime.contains("jpeg") || mime.contains("jpg") {
                        "jpg"
                    } else if mime.contains("webp") {
                        "webp"
                    } else if mime.contains("wav") {
                        "wav"
                    } else {
                        "bin"
                    };
                    let data_len = item
                        .get("data")
                        .and_then(|v| v.as_str())
                        .map(|s| s.len())
                        .unwrap_or(0);
                    let cache_dir = workspace_root.join(".gcb").join("mcp-cache");
                    let _ = fs::create_dir_all(&cache_dir);
                    let safe_op = normalize_identifier(operation_id);
                    let rel_file = format!(".gcb/mcp-cache/{safe_op}-media-{idx}.{ext}.b64");
                    if let Some(b64) = item.get("data").and_then(|v| v.as_str()) {
                        let _ = fs::write(workspace_root.join(&rel_file), b64);
                    }
                    saved_binary_files.push(format!("{rel_file} ({mime}, {data_len} base64 chars)"));
                }
                _ => {
                    let dumped = serde_json::to_string(item).unwrap_or_default();
                    let (clean, red) = redact_secrets(&dumped);
                    if red {
                        any_redacted = true;
                    }
                    text_parts.push(clean);
                }
            }
        }
    } else {
        let dumped = serde_json::to_string_pretty(raw_res).unwrap_or_default();
        let (clean, red) = redact_secrets(&dumped);
        if red {
            any_redacted = true;
        }
        text_parts.push(clean);
    }

    let full_text = text_parts.join("\n");
    let mut spilled_path: Option<String> = None;
    let inline_text = if full_text.len() > MCP_INLINE_OUTPUT_BUDGET_BYTES {
        let cache_dir = workspace_root.join(".gcb").join("mcp-cache");
        let _ = fs::create_dir_all(&cache_dir);
        let safe_op = normalize_identifier(operation_id);
        let rel_path = format!(".gcb/mcp-cache/mcp-{server_id}-{safe_op}.txt");
        if fs::write(workspace_root.join(&rel_path), &full_text).is_ok() {
            spilled_path = Some(rel_path.clone());
        }
        let mut cut = MCP_INLINE_OUTPUT_BUDGET_BYTES;
        while cut > 0 && !full_text.is_char_boundary(cut) {
            cut -= 1;
        }
        let line_count = full_text.lines().count();
        format!(
            "{}\n\n[MCP Output Spill-to-Disk: Full output ({} bytes, {} lines) saved to '{}' — use read_files or search on that path to inspect remaining sections]",
            &full_text[..cut],
            full_text.len(),
            line_count,
            rel_path
        )
    } else {
        full_text
    };

    json!({
        "server": server_id,
        "tool": raw_tool_name,
        "isError": is_error,
        "text": inline_text,
        "savedMedia": saved_binary_files,
        "spilledFile": spilled_path,
        "redacted": any_redacted,
        "durationMs": duration_ms,
    })
}
