use crate::error::{HostError, HostResult};
use crate::mcp::LOCAL_MCP_PREFIX;
use crate::workspace::now_ms;
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet, VecDeque};
use std::path::Path;
use std::sync::OnceLock;
use uuid::Uuid;

/// V12 P2.1 default `gcb-dock` account risk-control guardrails.
/// Users can explicitly raise concurrency or adjust pacing via env vars or `dock.set_rate_limit_policy`.
pub const DEFAULT_DOCK_MAX_CONCURRENT_PER_PLATFORM: usize = 1;
pub const DEFAULT_DOCK_DISPATCH_COOLDOWN_MS: u64 = 1_500;
pub const DEFAULT_DOCK_DISPATCH_JITTER_MS: u64 = 1_500;
pub const DEFAULT_DOCK_HOURLY_SOFT_LIMIT: usize = 30;
const DOCK_HOURLY_WINDOW_MS: u64 = 3_600_000;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DockRateLimitPolicy {
    pub max_concurrent_per_platform: usize,
    pub dispatch_cooldown_ms: u64,
    pub dispatch_jitter_ms: u64,
    pub hourly_dispatch_soft_limit: usize,
}

impl Default for DockRateLimitPolicy {
    fn default() -> Self {
        Self {
            max_concurrent_per_platform: DEFAULT_DOCK_MAX_CONCURRENT_PER_PLATFORM,
            dispatch_cooldown_ms: DEFAULT_DOCK_DISPATCH_COOLDOWN_MS,
            dispatch_jitter_ms: DEFAULT_DOCK_DISPATCH_JITTER_MS,
            hourly_dispatch_soft_limit: DEFAULT_DOCK_HOURLY_SOFT_LIMIT,
        }
    }
}

impl DockRateLimitPolicy {
    pub fn from_env() -> Self {
        let mut p = Self::default();
        if let Ok(v) = std::env::var("GCB_DOCK_MAX_CONCURRENT_PER_PLATFORM") {
            if let Ok(n) = v.trim().parse::<usize>() {
                p.max_concurrent_per_platform = n.clamp(1, 8);
            }
        }
        if let Ok(v) = std::env::var("GCB_DOCK_DISPATCH_COOLDOWN_MS") {
            if let Ok(n) = v.trim().parse::<u64>() {
                p.dispatch_cooldown_ms = n.min(60_000);
            }
        }
        if let Ok(v) = std::env::var("GCB_DOCK_DISPATCH_JITTER_MS") {
            if let Ok(n) = v.trim().parse::<u64>() {
                p.dispatch_jitter_ms = n.min(60_000);
            }
        }
        if let Ok(v) = std::env::var("GCB_DOCK_HOURLY_SOFT_LIMIT") {
            if let Ok(n) = v.trim().parse::<usize>() {
                p.hourly_dispatch_soft_limit = n;
            }
        }
        p
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DockGuardrailReservation {
    pub platform_key: String,
    pub cooldown_wait_ms: u64,
    pub dispatches_last_hour: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub soft_warning: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DockGuardrailSnapshot {
    pub max_concurrent_per_platform: usize,
    pub dispatch_cooldown_ms: u64,
    pub dispatch_jitter_ms: u64,
    pub hourly_dispatch_soft_limit: usize,
    pub dispatches_last_hour: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub soft_warning: Option<String>,
}

pub fn normalize_dock_platform_key(raw_target: &str) -> String {
    match raw_target.trim().to_ascii_lowercase().as_str() {
        "gemini" | "gemini-web" => "gemini".to_string(),
        "aistudio" | "ai-studio" | "google-ai-studio" => "aistudio".to_string(),
        "chatgpt" | "chatgpt-web" | "openai" => "chatgpt".to_string(),
        _ => "auto".to_string(),
    }
}

fn sample_jitter_ms(max_jitter_ms: u64) -> u64 {
    if max_jitter_ms == 0 {
        return 0;
    }
    let bytes = Uuid::new_v4().into_bytes();
    let sample = u64::from_le_bytes([
        bytes[0], bytes[1], bytes[2], bytes[3], bytes[4], bytes[5], bytes[6], bytes[7],
    ]);
    sample % (max_jitter_ms + 1)
}

#[derive(Debug)]
pub struct DockRateLimitGuard {
    policy: DockRateLimitPolicy,
    last_dispatch_by_platform: HashMap<String, u64>,
    hourly_dispatches: VecDeque<u64>,
}

impl Default for DockRateLimitGuard {
    fn default() -> Self {
        Self::new(DockRateLimitPolicy::from_env())
    }
}

impl DockRateLimitGuard {
    pub fn new(policy: DockRateLimitPolicy) -> Self {
        Self {
            policy,
            last_dispatch_by_platform: HashMap::new(),
            hourly_dispatches: VecDeque::new(),
        }
    }

    pub fn policy(&self) -> DockRateLimitPolicy {
        self.policy.clone()
    }

    pub fn set_policy(&mut self, mut policy: DockRateLimitPolicy) {
        policy.max_concurrent_per_platform = policy.max_concurrent_per_platform.clamp(1, 8);
        policy.dispatch_cooldown_ms = policy.dispatch_cooldown_ms.min(60_000);
        policy.dispatch_jitter_ms = policy.dispatch_jitter_ms.min(60_000);
        self.policy = policy;
    }

    fn prune_hourly(&mut self, current_ms: u64) {
        let cutoff = current_ms.saturating_sub(DOCK_HOURLY_WINDOW_MS);
        while let Some(&front) = self.hourly_dispatches.front() {
            if front < cutoff {
                self.hourly_dispatches.pop_front();
            } else {
                break;
            }
        }
    }

    fn build_soft_warning(&self, count: usize) -> Option<String> {
        let limit = self.policy.hourly_dispatch_soft_limit;
        if limit > 0 && count >= limit {
            Some(format!(
                "GCB Dock hourly dispatch soft warning: {count}/{limit} dispatches in the past 60 minutes. Avoid runaway agent loops or use an isolated secondary Chrome profile (`gcb-setup init-profile`)."
            ))
        } else {
            None
        }
    }

    /// Reserves a paced dispatch slot for `raw_target`, computing any required jittered cooldown
    /// delay and recording the dispatch in the 60-minute sliding window for soft-limit alerting.
    pub fn reserve_dispatch(&mut self, raw_target: &str, current_ms: u64) -> DockGuardrailReservation {
        let platform_key = normalize_dock_platform_key(raw_target);
        self.prune_hourly(current_ms);

        let cooldown_wait_ms = if self.policy.dispatch_cooldown_ms > 0
            || self.policy.dispatch_jitter_ms > 0
        {
            if let Some(&last_ts) = self.last_dispatch_by_platform.get(&platform_key) {
                let jitter = sample_jitter_ms(self.policy.dispatch_jitter_ms);
                let target_gap = self.policy.dispatch_cooldown_ms.saturating_add(jitter);
                let earliest = last_ts.saturating_add(target_gap);
                earliest.saturating_sub(current_ms)
            } else {
                0
            }
        } else {
            0
        };

        let effective_ts = current_ms.saturating_add(cooldown_wait_ms);
        self.last_dispatch_by_platform
            .insert(platform_key.clone(), effective_ts);
        self.hourly_dispatches.push_back(effective_ts);

        let dispatches_last_hour = self.hourly_dispatches.len();
        let soft_warning = self.build_soft_warning(dispatches_last_hour);
        DockGuardrailReservation {
            platform_key,
            cooldown_wait_ms,
            dispatches_last_hour,
            soft_warning,
        }
    }

    pub fn snapshot(&mut self, current_ms: u64) -> DockGuardrailSnapshot {
        self.prune_hourly(current_ms);
        let count = self.hourly_dispatches.len();
        let soft_warning = self.build_soft_warning(count);
        DockGuardrailSnapshot {
            max_concurrent_per_platform: self.policy.max_concurrent_per_platform,
            dispatch_cooldown_ms: self.policy.dispatch_cooldown_ms,
            dispatch_jitter_ms: self.policy.dispatch_jitter_ms,
            hourly_dispatch_soft_limit: self.policy.hourly_dispatch_soft_limit,
            dispatches_last_hour: count,
            soft_warning,
        }
    }
}

pub const DEFAULT_APPROVAL_TTL_MS: u64 = 5 * 60 * 1000; // 5 minutes per SPEC 11.1
/// Grace window after expiry before an approval record is garbage-collected, preserving clear
/// "expired" / "already consumed" diagnostics for immediate retries while bounding memory.
const APPROVAL_GC_GRACE_MS: u64 = 60 * 1000;
const APPROVAL_GC_THRESHOLD: usize = 64;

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
    FlowRead,
    FlowMutate,
    BrowserRead,
    BrowserMutate,
    ExternalMcp,
}

/// A new generation allowance or deliberate redo must be visible in the
/// approval card even when the coding session otherwise runs unattended.
pub fn flow_requires_confirmation(name: &str, args: &Value) -> bool {
    name == "flow_batch_run"
        && !args.get("dryRun").or_else(||args.get("dry_run")).and_then(Value::as_bool).unwrap_or(false)
        && (args.get("budget").is_some() || args.get("request_budget").is_some()
            || args.get("force").and_then(Value::as_bool) == Some(true))
}

/// Custom JS evaluation inside live browser tabs always requires explicit user approval.
pub fn browser_requires_confirmation(name: &str, _args: &Value) -> bool {
    name == "browser_eval"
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
        "flow_inspect" | "flow_get_status" => Ok(ToolCategory::FlowRead),
        "flow_init_project" | "flow_batch_run" | "flow_assemble_video" => {
            Ok(ToolCategory::FlowMutate)
        }
        "browser_list_tabs" | "browser_screenshot" | "browser_read_page" => {
            Ok(ToolCategory::BrowserRead)
        }
        "browser_act" | "browser_eval" => Ok(ToolCategory::BrowserMutate),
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
    /// V8 Dock sessions opted into `autoApproveSafeEdits`: auto-approves risk-free non-interpreter commands, prompts risky ones.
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

    pub fn prune_stale_approvals(&mut self, current_ms: u64) -> usize {
        let before = self.approvals.len();
        self.approvals
            .retain(|_, g| current_ms <= g.expires_at_ms.saturating_add(APPROVAL_GC_GRACE_MS));
        before.saturating_sub(self.approvals.len())
    }

    pub fn approval_count(&self) -> usize {
        self.approvals.len()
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
        let now = now_ms();
        if self.approvals.len() >= APPROVAL_GC_THRESHOLD {
            self.prune_stale_approvals(now);
        }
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
            expires_at_ms: now + ttl_ms.unwrap_or(DEFAULT_APPROVAL_TTL_MS),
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
            ToolCategory::ReadSearch
            | ToolCategory::JobControl
            | ToolCategory::FlowRead
            | ToolCategory::BrowserRead => Ok(()),
            ToolCategory::BrowserMutate => match mode {
                PermissionMode::Ask => Err(HostError::permission_denied(format!(
                    "Browser control tool '{tool_name}' is forbidden in 'Ask' mode"
                ))),
                PermissionMode::Agent if !browser_requires_confirmation(tool_name, args) => Ok(()),
                PermissionMode::Edit | PermissionMode::Agent => self.verify_and_consume_approval(
                    approval_id,
                    workspace_id,
                    session_id,
                    operation_id,
                    tool_name,
                    args,
                    &[],
                ),
            },
            ToolCategory::LessonWrite => match mode {
                PermissionMode::Ask => Err(HostError::permission_denied(
                    "Tool 'lesson_record' is forbidden in 'Ask' mode",
                )),
                PermissionMode::Edit | PermissionMode::Agent => Ok(()),
            },
            ToolCategory::FlowMutate => match mode {
                PermissionMode::Ask => Err(HostError::permission_denied(
                    format!("Flow media tool '{tool_name}' is forbidden in 'Ask' mode"),
                )),
                PermissionMode::Agent if !flow_requires_confirmation(tool_name,args) => Ok(()),
                PermissionMode::Edit | PermissionMode::Agent => self.verify_and_consume_approval(
                    approval_id,
                    workspace_id,
                    session_id,
                    operation_id,
                    tool_name,
                    args,
                    &[],
                ),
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
                    if risks.is_empty()
                        && is_dock_safe_auto_approvable_command(args)
                        && self.dock_safe_command_sessions.contains(session_id)
                    {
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

fn format_signature_arg(arg: &str) -> String {
    if arg.is_empty()
        || arg
            .chars()
            .any(|c| c.is_whitespace() || c == '"' || c == '\\')
    {
        let escaped = arg.replace('\\', "\\\\").replace('"', "\\\"");
        format!("\"{escaped}\"")
    } else {
        arg.to_string()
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
    let argv: Vec<String> = if let Some(arr) = args.get("args").and_then(|v| v.as_array()) {
        let mut out = Vec::with_capacity(arr.len());
        for item in arr {
            let s = item.as_str()?;
            out.push(format_signature_arg(s));
        }
        out
    } else {
        Vec::new()
    };
    if argv.is_empty() {
        Some(program.to_string())
    } else {
        Some(format!("{} {}", program, argv.join(" ")))
    }
}

fn normalize_executable_stem(raw_program: &str) -> String {
    let trimmed = raw_program.trim().trim_matches('"');
    let leaf = trimmed
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or(trimmed)
        .to_ascii_lowercase();
    for ext in [".exe", ".cmd", ".bat", ".com", ".ps1"] {
        if let Some(stripped) = leaf.strip_suffix(ext) {
            return stripped.to_string();
        }
    }
    leaf
}

/// Returns true only for structured `program` invocations targeting standard build/test/dev tools
/// (rejecting arbitrary shell/script interpreters or LOLBins from Dock auto-approval).
fn is_dock_safe_auto_approvable_command(args: &Value) -> bool {
    if args.get("shell").is_some() || args.get("script").is_some() {
        return false;
    }
    let Some(program) = args.get("program").and_then(|v| v.as_str()) else {
        return false;
    };
    let stem = normalize_executable_stem(program);
    if stem.is_empty() {
        return false;
    }
    const DISALLOWED_INTERPRETERS_AND_LOLBINS: &[&str] = &[
        "cmd",
        "powershell",
        "pwsh",
        "sh",
        "bash",
        "zsh",
        "fish",
        "wsl",
        "mshta",
        "rundll32",
        "regsvr32",
        "cscript",
        "wscript",
        "certutil",
        "bitsadmin",
        "msiexec",
    ];
    if DISALLOWED_INTERPRETERS_AND_LOLBINS.contains(&stem.as_str()) {
        return false;
    }
    true
}

fn find_git_subcommand<'a>(argv: &'a [String]) -> Option<(&'a str, &'a [String])> {
    let mut i = 0;
    while i < argv.len() {
        let tok = argv[i].as_str();
        if matches!(
            tok,
            "-C" | "-c" | "--git-dir" | "--work-tree" | "--namespace" | "--super-prefix" | "--config-env"
        ) {
            i += 2;
            continue;
        }
        if tok.starts_with('-') {
            i += 1;
            continue;
        }
        return Some((tok, &argv[i + 1..]));
    }
    None
}

pub fn assess_command_risks(args: &Value) -> Vec<String> {
    let mut risks = Vec::new();
    let mut has_delete_risk = false;
    let mut has_network_risk = false;
    let mut has_install_risk = false;

    if let Some(shell) = args.get("shell").and_then(|v| v.as_str()) {
        risks.push(format!("使用脚本解释器 ({shell}) 执行任意脚本"));
    }

    let raw_program = args.get("program").and_then(|v| v.as_str()).unwrap_or("");
    let stem = normalize_executable_stem(raw_program);
    let argv_lower: Vec<String> = args
        .get("args")
        .and_then(|v| v.as_array())
        .map(|a| {
            a.iter()
                .filter_map(|s| s.as_str())
                .map(|s| s.to_ascii_lowercase())
                .collect()
        })
        .unwrap_or_default();

    if matches!(
        stem.as_str(),
        "rm" | "del"
            | "erase"
            | "rmdir"
            | "rd"
            | "remove-item"
            | "ri"
            | "shred"
            | "sdelete"
            | "format"
            | "cipher"
    ) {
        has_delete_risk = true;
    }

    if matches!(
        stem.as_str(),
        "curl"
            | "wget"
            | "invoke-webrequest"
            | "iwr"
            | "invoke-restmethod"
            | "irm"
            | "scp"
            | "sftp"
            | "ftp"
            | "ssh"
            | "nc"
            | "ncat"
            | "certutil"
            | "bitsadmin"
    ) {
        has_network_risk = true;
    }

    if matches!(
        stem.as_str(),
        "cmd" | "powershell" | "pwsh" | "sh" | "bash" | "zsh" | "wsl"
    ) && args.get("shell").is_none()
        && !raw_program.trim().is_empty()
    {
        risks.push(format!("直接调用脚本解释器 ({stem}) 执行命令"));
    }

    if stem == "git" {
        if let Some((sub, rest)) = find_git_subcommand(&argv_lower) {
            match sub {
                "clean" => has_delete_risk = true,
                "reset" if rest.iter().any(|a| a == "--hard") => has_delete_risk = true,
                "checkout" if rest.iter().any(|a| a == "-f" || a == "--force") => {
                    has_delete_risk = true;
                }
                "push" => has_network_risk = true,
                _ => {}
            }
        }
    }

    if matches!(
        stem.as_str(),
        "npm" | "pnpm" | "yarn" | "bun" | "pip" | "pip3" | "uv" | "cargo"
    ) {
        if argv_lower.iter().any(|a| a == "publish") {
            has_network_risk = true;
        }
        if argv_lower
            .iter()
            .any(|a| matches!(a.as_str(), "install" | "i" | "add"))
        {
            has_install_risk = true;
        }
    }

    let combined = format!(
        "{} {} {}",
        raw_program,
        argv_lower.join(" "),
        args.get("script").and_then(|v| v.as_str()).unwrap_or("")
    )
    .to_lowercase();

    if [
        "rm ",
        "rm\t",
        "rm.exe",
        "del ",
        "erase ",
        "remove-item",
        "rmdir",
        "git clean",
        "git reset --hard",
    ]
    .iter()
    .any(|kw| combined.contains(kw))
    {
        has_delete_risk = true;
    }
    if [
        "curl ",
        "curl.exe",
        "wget ",
        "wget.exe",
        "invoke-webrequest",
        "invoke-restmethod",
        "iwr ",
        "irm ",
        "git push",
        "npm publish",
        "cargo publish",
    ]
    .iter()
    .any(|kw| combined.contains(kw))
    {
        has_network_risk = true;
    }
    if [
        "npm install",
        "npm i ",
        "pnpm add",
        "pnpm install",
        "yarn add",
        "pip install",
        "cargo install",
    ]
    .iter()
    .any(|kw| combined.contains(kw))
    {
        has_install_risk = true;
    }

    if has_delete_risk {
        risks.push("包含文件删除或不可逆重置操作".to_string());
    }
    if has_network_risk {
        risks.push("包含外部网络传输或代码发布操作".to_string());
    }
    if has_install_risk {
        risks.push("安装外部依赖包（可能触发安装钩子脚本）".to_string());
    }
    risks
}

/// Hard sensitive file policy per SPEC 7.1 & 11.2 (cannot be bypassed by .gitignore/.gcbignore).
pub fn is_sensitive_relative_path(rel_path: &Path) -> bool {
    let normalized = rel_path.to_string_lossy().replace('\\', "/").to_lowercase();
    if normalized == ".git/config"
        || normalized.starts_with(".git/credentials")
        || normalized.contains("/.git/config")
        || normalized == ".kube/config"
        || normalized.ends_with("/.kube/config")
        || normalized == ".docker/config.json"
        || normalized.ends_with("/.docker/config.json")
        || normalized.ends_with("/gh/hosts.yml")
        || normalized == "gh/hosts.yml"
    {
        return true;
    }

    let file_name = rel_path
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_lowercase();

    if file_name == ".env"
        || file_name.starts_with(".env.")
        || file_name == ".envrc"
        || file_name == ".npmrc"
        || file_name == ".pypirc"
        || file_name == ".netrc"
        || file_name == "kubeconfig"
        || file_name == "id_rsa"
        || file_name == "id_ed25519"
        || file_name == "id_ecdsa"
        || file_name == "credentials"
        || file_name == "credentials.json"
        || file_name == "client_secret.json"
        || file_name == "terraform.tfvars"
        || file_name.ends_with(".tfvars")
        || file_name.ends_with(".tfstate")
        || file_name.ends_with(".tfstate.backup")
        || file_name.ends_with(".pem")
        || file_name.ends_with(".key")
        || file_name.ends_with(".pfx")
        || file_name.ends_with(".p12")
        || file_name.ends_with(".jks")
        || file_name.ends_with(".keystore")
        || file_name.ends_with(".kdbx")
        || file_name.ends_with(".ovpn")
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
