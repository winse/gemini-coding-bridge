use crate::error::{HostError, HostResult};
use crate::mcp::LOCAL_MCP_PREFIX;
use crate::workspace::now_ms;
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::OnceLock;
use uuid::Uuid;

pub const DEFAULT_APPROVAL_TTL_MS: u64 = 5 * 60 * 1000; // 5 minutes per SPEC 11.1

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PermissionMode {
    Ask,
    Edit,
    Agent,
}

impl Default for PermissionMode {
    fn default() -> Self {
        PermissionMode::Edit
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ToolCategory {
    ReadSearch,
    FileMutate,
    ShellCommand,
    JobControl,
    LessonWrite,
    ExternalMcp,
}

pub fn classify_tool(name: &str) -> HostResult<ToolCategory> {
    if name.starts_with(LOCAL_MCP_PREFIX) {
        return Ok(ToolCategory::ExternalMcp);
    }
    match name {
        "project_info" | "list_files" | "search" | "read_files" | "lesson_search" => {
            Ok(ToolCategory::ReadSearch)
        }
        "edit_files" | "write_file" => Ok(ToolCategory::FileMutate),
        "run_command" | "start_job" => Ok(ToolCategory::ShellCommand),
        "poll_job" | "stop_job" => Ok(ToolCategory::JobControl),
        "lesson_record" => Ok(ToolCategory::LessonWrite),
        _ => Err(HostError::tool_not_found(format!("Unknown tool '{name}'"))),
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApprovalGrant {
    pub approval_id: String,
    pub workspace_id: String,
    pub session_id: String,
    pub operation_id: String,
    pub tool_name: String,
    pub args_digest: String,
    pub expected_hashes: Vec<String>,
    pub expires_at_ms: u64,
    pub consumed: bool,
}

pub struct PolicyEngine {
    approvals: HashMap<String, ApprovalGrant>,
    /// Exact command signatures pre-approved for Agent mode in a bound session: session_id -> set of signatures
    agent_allowed_commands: HashMap<String, HashSet<String>>,
    /// V8 Dock sessions opted into `autoApproveSafeEdits`: auto-approves risk-free commands, blocks/prompts risky ones.
    dock_safe_command_sessions: HashSet<String>,
}

impl Default for PolicyEngine {
    fn default() -> Self {
        Self::new()
    }
}

impl PolicyEngine {
    pub fn new() -> Self {
        Self {
            approvals: HashMap::new(),
            agent_allowed_commands: HashMap::new(),
            dock_safe_command_sessions: HashSet::new(),
        }
    }

    pub fn register_agent_command_signatures(&mut self, session_id: &str, signatures: Vec<String>) {
        self.agent_allowed_commands
            .insert(session_id.to_string(), signatures.into_iter().collect());
    }

    pub fn register_dock_safe_auto_approve(&mut self, session_id: &str, enabled: bool) {
        if enabled {
            self.dock_safe_command_sessions.insert(session_id.to_string());
        } else {
            self.dock_safe_command_sessions.remove(session_id);
        }
    }

    pub fn revoke_session(&mut self, session_id: &str) {
        self.agent_allowed_commands.remove(session_id);
        self.dock_safe_command_sessions.remove(session_id);
        self.approvals.retain(|_, g| g.session_id != session_id);
    }

    pub fn issue_approval(
        &mut self,
        workspace_id: &str,
        session_id: &str,
        operation_id: &str,
        tool_name: &str,
        args: &Value,
        expected_hashes: Vec<String>,
        ttl_ms: Option<u64>,
    ) -> ApprovalGrant {
        let approval_id = format!("apr-{}", &Uuid::new_v4().simple().to_string()[..16]);
        let args_digest = compute_json_digest(args);
        let grant = ApprovalGrant {
            approval_id: approval_id.clone(),
            workspace_id: workspace_id.to_string(),
            session_id: session_id.to_string(),
            operation_id: operation_id.to_string(),
            tool_name: tool_name.to_string(),
            args_digest,
            expected_hashes,
            expires_at_ms: now_ms() + ttl_ms.unwrap_or(DEFAULT_APPROVAL_TTL_MS),
            consumed: false,
        };
        self.approvals.insert(approval_id, grant.clone());
        grant
    }

    /// Consumes a one-time approval grant for external MCP tools when `requires_approval` was true.
    pub fn consume_external_mcp_approval(
        &mut self,
        workspace_id: &str,
        session_id: &str,
        operation_id: &str,
        tool_name: &str,
        args: &Value,
        approval_id: Option<&str>,
    ) -> HostResult<()> {
        self.verify_and_consume_approval(
            approval_id,
            workspace_id,
            session_id,
            operation_id,
            tool_name,
            args,
            &[],
        )
    }

    /// Enforces SPEC 11.1 three-tier permission model and consumes one-time approval grants when needed.
    pub fn authorize_tool_call(
        &mut self,
        mode: PermissionMode,
        workspace_id: &str,
        session_id: &str,
        operation_id: &str,
        tool_name: &str,
        args: &Value,
        current_expected_hashes: &[String],
        approval_id: Option<&str>,
    ) -> HostResult<()> {
        let category = classify_tool(tool_name)?;
        match category {
            ToolCategory::ReadSearch | ToolCategory::JobControl => Ok(()),
            ToolCategory::LessonWrite => match mode {
                PermissionMode::Ask => Err(HostError::permission_denied(
                    "Tool 'lesson_record' is forbidden in 'Ask' mode",
                )),
                PermissionMode::Edit | PermissionMode::Agent => Ok(()),
            },
            ToolCategory::ExternalMcp => self.verify_and_consume_approval(
                approval_id,
                workspace_id,
                session_id,
                operation_id,
                tool_name,
                args,
                &[],
            ),
            ToolCategory::FileMutate => match mode {
                PermissionMode::Ask => Err(HostError::permission_denied(
                    "File modifications are forbidden in 'Ask' mode",
                )),
                PermissionMode::Edit => self.verify_and_consume_approval(
                    approval_id,
                    workspace_id,
                    session_id,
                    operation_id,
                    tool_name,
                    args,
                    current_expected_hashes,
                ),
                PermissionMode::Agent => Ok(()),
            },
            ToolCategory::ShellCommand => match mode {
                PermissionMode::Ask => Err(HostError::permission_denied(
                    "Shell execution is forbidden in 'Ask' mode",
                )),
                PermissionMode::Edit => self.verify_and_consume_approval(
                    approval_id,
                    workspace_id,
                    session_id,
                    operation_id,
                    tool_name,
                    args,
                    current_expected_hashes,
                ),
                PermissionMode::Agent => {
                    let risks = assess_command_risks(args);
                    if risks.is_empty() && self.dock_safe_command_sessions.contains(session_id) {
                        return Ok(());
                    }
                    // Agent mode ONLY auto-allows exact pre-approved program+args signatures without high-risk flags.
                    // Script mode and high-risk commands always require explicit per-call approval.
                    if let Some(sig) = extract_exact_command_signature(args) {
                        let allowed = self
                            .agent_allowed_commands
                            .get(session_id)
                            .map(|s| s.contains(&sig))
                            .unwrap_or(false);
                        if allowed && risks.is_empty() {
                            return Ok(());
                        }
                    }
                    self.verify_and_consume_approval(
                        approval_id,
                        workspace_id,
                        session_id,
                        operation_id,
                        tool_name,
                        args,
                        current_expected_hashes,
                    )
                }
            },
        }
    }

    fn verify_and_consume_approval(
        &mut self,
        approval_id: Option<&str>,
        workspace_id: &str,
        session_id: &str,
        operation_id: &str,
        tool_name: &str,
        args: &Value,
        current_expected_hashes: &[String],
    ) -> HostResult<()> {
        let id = approval_id.filter(|s| !s.is_empty()).ok_or_else(|| {
            HostError::approval_required(format!(
                "Tool '{tool_name}' requires explicit user approval before execution"
            ))
        })?;

        let grant = self.approvals.get_mut(id).ok_or_else(|| {
            HostError::permission_denied(format!("Unknown or forged approvalId '{id}'"))
        })?;

        if grant.consumed {
            return Err(HostError::permission_denied(format!(
                "Approval '{id}' was already consumed and cannot be reused"
            )));
        }

        if now_ms() > grant.expires_at_ms {
            return Err(HostError::permission_denied(format!(
                "Approval '{id}' has expired; please re-preview and approve again"
            )));
        }

        let args_digest = compute_json_digest(args);
        if grant.workspace_id != workspace_id
            || grant.session_id != session_id
            || grant.operation_id != operation_id
            || grant.tool_name != tool_name
            || grant.args_digest != args_digest
        {
            return Err(HostError::permission_denied(
                "Approval grant does not match workspace, session, operation, tool, or arguments",
            ));
        }

        if !grant.expected_hashes.is_empty() && grant.expected_hashes != current_expected_hashes {
            return Err(HostError::file_changed(
                "Target file hash changed since approval preview",
            ));
        }

        grant.consumed = true;
        Ok(())
    }
}

pub fn compute_json_digest(value: &Value) -> String {
    let canonical = canonicalize_json(value);
    let bytes = serde_json::to_vec(&canonical).unwrap_or_default();
    let mut hasher = Sha256::new();
    hasher.update(&bytes);
    format!("sha256:{}", hex::encode(hasher.finalize()))
}

fn canonicalize_json(value: &Value) -> Value {
    match value {
        Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort();
            let mut sorted = serde_json::Map::new();
            for k in keys {
                if let Some(v) = map.get(k) {
                    sorted.insert(k.clone(), canonicalize_json(v));
                }
            }
            Value::Object(sorted)
        }
        Value::Array(arr) => Value::Array(arr.iter().map(canonicalize_json).collect()),
        other => other.clone(),
    }
}

pub fn extract_exact_command_signature(args: &Value) -> Option<String> {
    if args.get("shell").is_some() || args.get("script").is_some() {
        return None;
    }
    let program = args.get("program")?.as_str()?.trim();
    if program.is_empty() {
        return None;
    }
    let argv: Vec<&str> = args
        .get("args")
        .and_then(|v| v.as_array())
        .map(|arr| arr.iter().filter_map(|x| x.as_str()).collect())
        .unwrap_or_default();
    if argv.is_empty() {
        Some(program.to_string())
    } else {
        Some(format!("{} {}", program, argv.join(" ")))
    }
}

pub fn assess_command_risks(args: &Value) -> Vec<String> {
    let mut risks = Vec::new();
    if let Some(shell) = args.get("shell").and_then(|v| v.as_str()) {
        risks.push(format!("使用脚本解释器 ({shell}) 执行任意脚本"));
    }
    let combined = format!(
        "{} {} {}",
        args.get("program").and_then(|v| v.as_str()).unwrap_or(""),
        args.get("args")
            .and_then(|v| v.as_array())
            .map(|a| a
                .iter()
                .filter_map(|s| s.as_str())
                .collect::<Vec<_>>()
                .join(" "))
            .unwrap_or_default(),
        args.get("script").and_then(|v| v.as_str()).unwrap_or("")
    )
    .to_lowercase();

    if ["rm ", "rm\t", "del ", "erase ", "remove-item", "rmdir", "git clean", "git reset --hard"]
        .iter()
        .any(|kw| combined.contains(kw))
    {
        risks.push("包含文件删除或不可逆重置操作".to_string());
    }
    if ["curl ", "wget ", "invoke-webrequest", "invoke-restmethod", "git push", "npm publish", "cargo publish"]
        .iter()
        .any(|kw| combined.contains(kw))
    {
        risks.push("包含外部网络传输或代码发布操作".to_string());
    }
    if ["npm install", "npm i ", "pnpm add", "yarn add", "pip install", "cargo install"]
        .iter()
        .any(|kw| combined.contains(kw))
    {
        risks.push("安装外部依赖包（可能触发安装钩子脚本）".to_string());
    }
    risks
}

/// Hard sensitive file policy per SPEC 7.1 & 11.2 (cannot be bypassed by .gitignore/.gcbignore).
pub fn is_sensitive_relative_path(rel_path: &Path) -> bool {
    let normalized = rel_path.to_string_lossy().replace('\\', "/").to_lowercase();
    if normalized == ".git/config" || normalized.starts_with(".git/credentials") || normalized.contains("/.git/config") {
        return true;
    }

    let file_name = rel_path
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_lowercase();

    if file_name == ".env"
        || file_name.starts_with(".env.")
        || file_name == ".npmrc"
        || file_name == ".pypirc"
        || file_name == ".netrc"
        || file_name == "id_rsa"
        || file_name == "id_ed25519"
        || file_name == "id_ecdsa"
        || file_name == "credentials"
        || file_name == "credentials.json"
        || file_name == "client_secret.json"
        || file_name.ends_with(".pem")
        || file_name.ends_with(".key")
        || file_name.ends_with(".pfx")
        || file_name.ends_with(".p12")
        || file_name.ends_with(".kdbx")
    {
        return true;
    }

    false
}

fn secret_patterns() -> &'static Vec<(&'static str, Regex)> {
    static PATTERNS: OnceLock<Vec<(&'static str, Regex)>> = OnceLock::new();
    PATTERNS.get_or_init(|| {
        vec![
            (
                "PRIVATE_KEY_BLOCK",
                Regex::new(r"-----BEGIN (?:RSA |EC |DSA |OPENSSH |ENCRYPTED )?PRIVATE KEY-----")
                    .expect("valid regex"),
            ),
            (
                "GITHUB_TOKEN",
                Regex::new(r"\b(?:ghp_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{40,})\b")
                    .expect("valid regex"),
            ),
            (
                "GOOGLE_API_KEY",
                Regex::new(r"\bAIza[0-9A-Za-z\-_]{35}\b").expect("valid regex"),
            ),
            (
                "AWS_ACCESS_KEY",
                Regex::new(r"\bAKIA[0-9A-Z]{16}\b").expect("valid regex"),
            ),
            (
                "API_SECRET_KEY",
                Regex::new(r"\bsk-(?:proj-)?[A-Za-z0-9\-_]{24,}\b").expect("valid regex"),
            ),
        ]
    })
}

pub fn contains_secret_material(text: &str) -> Option<&'static str> {
    for (label, regex) in secret_patterns() {
        if regex.is_match(text) {
            return Some(*label);
        }
    }
    None
}

/// Redacts detected secret tokens in command output before returning to Gemini Web.
pub fn redact_secrets(text: &str) -> (String, bool) {
    let mut current = text.to_string();
    let mut redacted = false;
    for (label, regex) in secret_patterns() {
        if regex.is_match(&current) {
            redacted = true;
            current = regex
                .replace_all(&current, format!("[REDACTED_{label}]"))
                .into_owned();
        }
    }
    (current, redacted)
}
