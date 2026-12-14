use crate::error::{HostError, HostResult};
use crate::policy::redact_secrets;
use crate::workspace::now_ms;
use regex::RegexBuilder;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

pub const GLOBAL_LESSONS_MAX_BYTES: usize = 4 * 1024;
pub const MAX_AUTO_LESSON_HINTS: usize = 2;
pub const CIRCUIT_BREAKER_FAILURE_THRESHOLD: u32 = 2;
const INDEX_SECTION_HEADER: &str = "## 经验库索引";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LessonEntry {
    pub id: String,
    pub slug_filename: String,
    pub title: String,
    pub commands: Vec<String>,
    pub fingerprints: Vec<String>,
    pub tags: Vec<String>,
    pub occurrences: u32,
    pub updated_at: String,
    pub root_cause: String,
    pub root_cause_confirmed: bool,
    pub solution: String,
    pub forbidden_attempts: String,
    pub verification: String,
    pub raw_markdown: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LessonHint {
    pub id: String,
    pub title: String,
    pub matched_by: Vec<String>,
    pub root_cause: String,
    pub solution: String,
    pub forbidden_attempts: String,
}

#[derive(Debug, Default)]
pub struct CommandFailureTracker {
    /// session_id -> (normalized_command_signature -> consecutive_failures)
    streaks: HashMap<String, HashMap<String, u32>>,
    /// job_ids already processed on terminal completion so repeated `poll_job` calls stay idempotent
    completed_jobs: HashMap<String, Value>,
}

impl CommandFailureTracker {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn clear_session(&mut self, session_id: &str) {
        self.streaks.remove(session_id);
    }

    pub fn record_outcome(&mut self, session_id: &str, command_label: &str, succeeded: bool) -> u32 {
        let sig = normalize_command_signature(command_label);
        if sig.is_empty() {
            return if succeeded { 0 } else { 1 };
        }
        let map = self.streaks.entry(session_id.to_string()).or_default();
        if succeeded {
            map.remove(&sig);
            0
        } else {
            let entry = map.entry(sig).or_insert(0);
            *entry = entry.saturating_add(1);
            *entry
        }
    }

    pub fn cached_job_enrichment(&self, job_id: &str) -> Option<Value> {
        self.completed_jobs.get(job_id).cloned()
    }

    pub fn cache_job_enrichment(&mut self, job_id: &str, payload: Value) {
        if self.completed_jobs.len() >= 1024 {
            self.completed_jobs.clear();
        }
        self.completed_jobs.insert(job_id.to_string(), payload);
    }
}

pub fn normalize_command_signature(command_label: &str) -> String {
    command_label
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_ascii_lowercase()
}

pub fn resolve_user_home(home_override: Option<&Path>) -> Option<PathBuf> {
    if let Some(h) = home_override {
        if !h.as_os_str().is_empty() {
            return Some(h.to_path_buf());
        }
    }
    if let Ok(env_ovr) = std::env::var("GCB_HOME_OVERRIDE") {
        if !env_ovr.trim().is_empty() {
            return Some(PathBuf::from(env_ovr));
        }
    }
    #[cfg(windows)]
    {
        if let Ok(up) = std::env::var("USERPROFILE") {
            if !up.trim().is_empty() {
                return Some(PathBuf::from(up));
            }
        }
        if let (Ok(drive), Ok(path)) = (std::env::var("HOMEDRIVE"), std::env::var("HOMEPATH")) {
            let joined = format!("{drive}{path}");
            if !joined.trim().is_empty() {
                return Some(PathBuf::from(joined));
            }
        }
    }
    if let Ok(h) = std::env::var("HOME") {
        if !h.trim().is_empty() {
            return Some(PathBuf::from(h));
        }
    }
    if let Ok(up) = std::env::var("USERPROFILE") {
        if !up.trim().is_empty() {
            return Some(PathBuf::from(up));
        }
    }
    None
}

/// Resolves the canonical global Agent Lessons directory (`~/.gcb/lessons/` by default),
/// honoring explicit overrides or `GCB_LESSONS_DIR` environment variable.
pub fn resolve_lessons_dir(
    explicit_lessons_dir: Option<&Path>,
    home_override: Option<&Path>,
) -> HostResult<PathBuf> {
    if let Some(dir) = explicit_lessons_dir {
        if !dir.as_os_str().is_empty() {
            return Ok(dir.to_path_buf());
        }
    }
    if home_override.is_none() {
        if let Ok(env_dir) = std::env::var("GCB_LESSONS_DIR") {
            let trimmed = env_dir.trim();
            if !trimmed.is_empty() {
                return Ok(PathBuf::from(trimmed));
            }
        }
    }
    let home = resolve_user_home(home_override).ok_or_else(|| {
        HostError::invalid_path("Cannot resolve user home directory for ~/.gcb/lessons")
    })?;
    Ok(home.join(".gcb").join("lessons"))
}

fn today_ymd() -> String {
    let secs = now_ms() / 1000;
    // Civil date from Unix epoch (Howard Hinnant's algorithm)
    let z = (secs / 86_400) as i64 + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if m <= 2 { y + 1 } else { y };
    format!("{year:04}-{m:02}-{d:02}")
}

/// L1: Loads `~/.gcb/lessons/AGENTS.md` for Round-1 bootstrap injection with independent 4 KiB byte cap
/// and automatic secret redaction. Returns `None` if no lessons have been recorded yet.
pub fn load_global_lessons_bootstrap(
    explicit_lessons_dir: Option<&Path>,
    home_override: Option<&Path>,
) -> Option<Value> {
    let lessons_dir = resolve_lessons_dir(explicit_lessons_dir, home_override).ok()?;
    let agents_path = lessons_dir.join("AGENTS.md");
    if !agents_path.is_file() {
        return None;
    }
    let raw = fs::read_to_string(&agents_path).ok()?;
    if raw.trim().is_empty() {
        return None;
    }
    let (sanitized, redacted) = redact_secrets(&raw);
    let total_bytes = sanitized.len();
    let display_path = "~/.gcb/lessons/AGENTS.md";

    if total_bytes <= GLOBAL_LESSONS_MAX_BYTES {
        return Some(json!({
            "path": display_path,
            "content": sanitized,
            "truncated": false,
            "totalBytes": total_bytes,
            "redacted": redacted
        }));
    }

    let mut kept = String::new();
    let mut kept_lines = 0usize;
    for line in sanitized.lines() {
        let sep = if kept.is_empty() { 0 } else { 1 };
        if kept.len() + sep + line.len() > GLOBAL_LESSONS_MAX_BYTES {
            break;
        }
        if sep > 0 {
            kept.push('\n');
        }
        kept.push_str(line);
        kept_lines += 1;
    }

    Some(json!({
        "path": display_path,
        "content": kept,
        "truncated": true,
        "keptLines": kept_lines,
        "totalBytes": total_bytes,
        "redacted": redacted
    }))
}

/// Loads and parses all `L*.md` lesson items from `<lessons_dir>/items/`.
pub fn load_all_lesson_entries(lessons_dir: &Path) -> Vec<LessonEntry> {
    let items_dir = lessons_dir.join("items");
    let Ok(read_dir) = fs::read_dir(&items_dir) else {
        return Vec::new();
    };
    let mut entries: Vec<LessonEntry> = Vec::new();
    for item in read_dir.flatten() {
        let path = item.path();
        let Ok(ft) = item.file_type() else {
            continue;
        };
        if !ft.is_file() {
            continue;
        }
        let Some(fname) = path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        if !fname.ends_with(".md") || fname.eq_ignore_ascii_case("README.md") {
            continue;
        }
        if !fname.starts_with('L') && !fname.starts_with('l') {
            continue;
        }
        let Ok(raw) = fs::read_to_string(&path) else {
            continue;
        };
        if let Some(parsed) = parse_lesson_markdown(fname, &raw) {
            entries.push(parsed);
        }
    }
    entries.sort_by(|a, b| a.id.cmp(&b.id));
    entries
}

pub fn parse_lesson_markdown(filename: &str, raw: &str) -> Option<LessonEntry> {
    let trimmed = raw.trim_start_matches('\u{feff}');
    let mut id = filename
        .split(['-', '_', '.'])
        .next()
        .unwrap_or("L000")
        .to_ascii_uppercase();
    let mut title = String::new();
    let mut commands: Vec<String> = Vec::new();
    let mut fingerprints: Vec<String> = Vec::new();
    let mut tags: Vec<String> = Vec::new();
    let mut occurrences: u32 = 1;
    let mut updated_at = String::new();
    let mut root_cause_confirmed = true;

    let body = if let Some(after_open) = trimmed
        .strip_prefix("---\n")
        .or_else(|| trimmed.strip_prefix("---\r\n"))
    {
        if let Some(end_idx) = after_open.find("\n---") {
            let fm = &after_open[..end_idx];
            let rest = &after_open[end_idx + 4..];
            for line in fm.lines() {
                let l = line.trim();
                if l.is_empty() || l.starts_with('#') {
                    continue;
                }
                let Some((k, v)) = l.split_once(':') else {
                    continue;
                };
                let key = k.trim();
                let val = v.trim();
                match key {
                    "id" => id = unquote_scalar(val).to_ascii_uppercase(),
                    "title" => title = unquote_scalar(val),
                    "commands" => commands = parse_string_array_value(val),
                    "fingerprints" => fingerprints = parse_string_array_value(val),
                    "tags" => tags = parse_string_array_value(val),
                    "occurrences" => {
                        if let Ok(n) = unquote_scalar(val).parse::<u32>() {
                            occurrences = n.max(1);
                        }
                    }
                    "updated_at" => updated_at = unquote_scalar(val),
                    "root_cause_confirmed" => {
                        root_cause_confirmed = !unquote_scalar(val).eq_ignore_ascii_case("false");
                    }
                    _ => {}
                }
            }
            rest.trim_start_matches(['\r', '\n'])
        } else {
            trimmed
        }
    } else {
        trimmed
    };

    let mut root_cause = String::new();
    let mut solution = String::new();
    let mut forbidden_attempts = String::new();
    let mut verification = String::new();
    let mut body_fingerprints: Vec<String> = Vec::new();

    for line in body.lines() {
        let l = line.trim();
        if title.is_empty() && l.starts_with("# ") {
            let raw_h1 = l.trim_start_matches("# ").trim();
            title = if let Some(close_bracket) = raw_h1.find(']') {
                if raw_h1.starts_with('[') {
                    raw_h1[close_bracket + 1..].trim().to_string()
                } else {
                    raw_h1.to_string()
                }
            } else {
                raw_h1.to_string()
            };
            continue;
        }
        if let Some(val) = extract_bullet_field(l, "症状指纹") {
            for code_span in extract_backtick_spans(&val) {
                if code_span.len() >= 3 && !body_fingerprints.contains(&code_span) {
                    body_fingerprints.push(code_span);
                }
            }
        } else if let Some(val) = extract_bullet_field(l, "根因") {
            if l.contains("推测") {
                root_cause_confirmed = false;
            }
            root_cause = val;
        } else if let Some(val) = extract_bullet_field(l, "正确做法") {
            solution = val;
        } else if let Some(val) = extract_bullet_field(l, "禁止的无效尝试") {
            forbidden_attempts = val;
        } else if let Some(val) = extract_bullet_field(l, "验证方法") {
            verification = val;
        }
    }

    if fingerprints.is_empty() {
        fingerprints = body_fingerprints;
    }
    if title.is_empty() {
        title = filename.trim_end_matches(".md").to_string();
    }
    if updated_at.is_empty() {
        updated_at = today_ymd();
    }

    Some(LessonEntry {
        id,
        slug_filename: filename.to_string(),
        title,
        commands,
        fingerprints,
        tags,
        occurrences,
        updated_at,
        root_cause,
        root_cause_confirmed,
        solution,
        forbidden_attempts,
        verification,
        raw_markdown: raw.to_string(),
    })
}

fn unquote_scalar(val: &str) -> String {
    let t = val.trim();
    if let Ok(s) = serde_json::from_str::<String>(t) {
        return s;
    }
    t.trim_matches('"').trim_matches('\'').to_string()
}

fn parse_string_array_value(val: &str) -> Vec<String> {
    let t = val.trim();
    if let Ok(arr) = serde_json::from_str::<Vec<String>>(t) {
        return arr
            .into_iter()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .collect();
    }
    if t.starts_with('[') && t.ends_with(']') {
        return t[1..t.len() - 1]
            .split(',')
            .map(|item| unquote_scalar(item).trim().to_string())
            .filter(|s| !s.is_empty())
            .collect();
    }
    if !t.is_empty() {
        vec![unquote_scalar(t)]
    } else {
        Vec::new()
    }
}

fn extract_bullet_field(line: &str, field_prefix: &str) -> Option<String> {
    let stripped = line
        .strip_prefix("- ")
        .or_else(|| line.strip_prefix("* "))?;
    let bold_prefix = format!("**{field_prefix}");
    let rest = stripped.strip_prefix(&bold_prefix)?;
    let colon_pos = rest
        .find('：')
        .map(|i| (i, '：'.len_utf8()))
        .or_else(|| rest.find(':').map(|i| (i, 1)))?;
    Some(rest[colon_pos.0 + colon_pos.1..].trim().to_string())
}

fn extract_backtick_spans(s: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut rest = s;
    while let Some(start) = rest.find('`') {
        let after = &rest[start + 1..];
        if let Some(end) = after.find('`') {
            let token = after[..end].trim();
            if !token.is_empty() {
                out.push(token.to_string());
            }
            rest = &after[end + 1..];
        } else {
            break;
        }
    }
    out
}

/// L2: Matches a failed or timed-out command execution against `~/.gcb/lessons/items/*.md`.
pub fn match_lessons_for_command_failure(
    lessons_dir: &Path,
    command_label: &str,
    exit_code: Option<i64>,
    timed_out: bool,
    stdout: &str,
    stderr: &str,
) -> Vec<LessonHint> {
    if !timed_out && exit_code == Some(0) {
        return Vec::new();
    }
    let entries = load_all_lesson_entries(lessons_dir);
    if entries.is_empty() {
        return Vec::new();
    }

    let cmd_lower = command_label.to_ascii_lowercase();
    let combined_output = format!("{command_label}\n{stderr}\n{stdout}");
    let combined_lower = combined_output.to_ascii_lowercase();

    let mut scored: Vec<(i32, u32, LessonHint)> = Vec::new();
    for entry in entries {
        let mut score: i32 = 0;
        let mut matched_by: Vec<String> = Vec::new();
        let mut fp_hits = 0usize;
        let mut cmd_hits = 0usize;

        for fp in &entry.fingerprints {
            let trimmed_fp = fp.trim();
            if trimmed_fp.len() < 3 {
                continue;
            }
            let matched = if let Some(pat) = trimmed_fp.strip_prefix("re:") {
                RegexBuilder::new(pat)
                    .case_insensitive(true)
                    .size_limit(256 * 1024)
                    .build()
                    .map(|re| re.is_match(&combined_output))
                    .unwrap_or(false)
            } else {
                combined_lower.contains(&trimmed_fp.to_ascii_lowercase())
            };
            if matched {
                fp_hits += 1;
                score += 12;
                matched_by.push(format!("fingerprint:{trimmed_fp}"));
            }
        }

        for cmd_pat in &entry.commands {
            let p = cmd_pat.trim().to_ascii_lowercase();
            if p.len() < 2 {
                continue;
            }
            if cmd_lower.contains(&p) {
                cmd_hits += 1;
                score += 5;
                matched_by.push(format!("command:{}", cmd_pat.trim()));
            }
        }

        // Hanging command pattern (e.g. matched command timed out or exited 255/124 with empty stderr)
        if cmd_hits > 0 && (timed_out || exit_code == Some(255) || exit_code == Some(124)) {
            score += 10;
            if timed_out {
                matched_by.push("timeout_on_matched_command".to_string());
            } else if let Some(code) = exit_code {
                matched_by.push(format!("exit_code:{code}"));
            }
        }

        // Require either an explicit error fingerprint hit OR (command match + timeout/255 hang)
        if fp_hits == 0
            && !(cmd_hits > 0 && (timed_out || exit_code == Some(255) || exit_code == Some(124)))
        {
            continue;
        }

        scored.push((
            score,
            entry.occurrences,
            LessonHint {
                id: entry.id,
                title: entry.title,
                matched_by,
                root_cause: summarize_one_line(&entry.root_cause, 220),
                solution: summarize_one_line(&entry.solution, 320),
                forbidden_attempts: summarize_one_line(&entry.forbidden_attempts, 200),
            },
        ));
    }

    scored.sort_by(|a, b| {
        b.0.cmp(&a.0)
            .then_with(|| b.1.cmp(&a.1))
            .then_with(|| a.2.id.cmp(&b.2.id))
    });

    scored
        .into_iter()
        .take(MAX_AUTO_LESSON_HINTS)
        .map(|(_, _, h)| h)
        .collect()
}

/// Enriches a completed command JSON output (`run_command`, `poll_job`, or inline `verify`)
/// with L2 circuit-breaker warnings (`>= 2` consecutive failures) and matched lesson hints.
pub fn enrich_command_output_with_lessons(
    tracker: &mut CommandFailureTracker,
    lessons_dir: Option<&Path>,
    session_id: &str,
    command_label: &str,
    mut res_val: Value,
) -> Value {
    let running = res_val
        .get("running")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    if running {
        return res_val;
    }

    if let Some(job_id) = res_val.get("jobId").and_then(Value::as_str) {
        if let Some(cached) = tracker.cached_job_enrichment(job_id) {
            apply_enrichment_patch(&mut res_val, &cached);
            return res_val;
        }
    }

    let exit_code = res_val.get("exitCode").and_then(Value::as_i64);
    let timed_out = res_val
        .get("timedOut")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let succeeded = !timed_out && exit_code == Some(0);

    let streak = tracker.record_outcome(session_id, command_label, succeeded);
    if succeeded {
        return res_val;
    }

    let stdout_text = res_val
        .get("finalStdout")
        .or_else(|| res_val.get("stdout"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let stderr_text = res_val
        .get("finalStderr")
        .or_else(|| res_val.get("stderr"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();

    let hints = match lessons_dir {
        Some(dir) => match_lessons_for_command_failure(
            dir,
            command_label,
            exit_code,
            timed_out,
            &stdout_text,
            &stderr_text,
        ),
        None => Vec::new(),
    };

    let circuit_breaker_triggered = streak >= CIRCUIT_BREAKER_FAILURE_THRESHOLD;
    if !circuit_breaker_triggered && hints.is_empty() {
        return res_val;
    }

    let mut advisory_lines: Vec<String> = Vec::new();
    let cb_json = if circuit_breaker_triggered {
        let sig = normalize_command_signature(command_label);
        advisory_lines.push(format!(
            "[熔断警告] 同一命令已连续失败 {streak} 次，禁止原样重试！请先依据下方经验库提示或调用 `lesson_search` 更换策略；问题解决后可调用 `lesson_record` 记录到全局经验库。"
        ));
        Some(json!({
            "triggered": true,
            "consecutiveFailures": streak,
            "commandSignature": sig,
            "directive": "STOP_IDENTICAL_RETRY: Read lessonHints or call lesson_search, switch strategy, and call lesson_record once resolved."
        }))
    } else {
        None
    };

    for h in &hints {
        advisory_lines.push(format!(
            "[经验库命中 {}] {}\n- 根因: {}\n- 正确做法: {}{}",
            h.id,
            h.title,
            h.root_cause,
            h.solution,
            if h.forbidden_attempts.is_empty() {
                String::new()
            } else {
                format!("\n- 禁止尝试: {}", h.forbidden_attempts)
            }
        ));
    }

    let patch = json!({
        "circuitBreaker": cb_json,
        "lessonHints": hints,
        "advisoryText": advisory_lines.join("\n")
    });

    if let Some(job_id) = res_val.get("jobId").and_then(Value::as_str) {
        tracker.cache_job_enrichment(job_id, patch.clone());
    }
    apply_enrichment_patch(&mut res_val, &patch);
    res_val
}

fn apply_enrichment_patch(res_val: &mut Value, patch: &Value) {
    let Some(obj) = res_val.as_object_mut() else {
        return;
    };
    if let Some(cb) = patch.get("circuitBreaker") {
        if !cb.is_null() {
            obj.insert("circuitBreaker".to_string(), cb.clone());
        }
    }
    if let Some(hints) = patch.get("lessonHints").and_then(Value::as_array) {
        if !hints.is_empty() {
            obj.insert("lessonHints".to_string(), Value::Array(hints.clone()));
        }
    }
    let advisory = patch
        .get("advisoryText")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    if advisory.is_empty() {
        return;
    }

    // Append advisory to AI-facing `finalStderr` (if present, e.g. `poll_job`) or `stderr` (`run_command`),
    // while keeping raw `uiStderr` clean for local terminal inspection.
    if obj.contains_key("finalStderr") {
        let prev = obj
            .get("finalStderr")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim_end();
        let combined = if prev.is_empty() {
            advisory.to_string()
        } else {
            format!("{prev}\n\n{advisory}")
        };
        obj.insert("finalStderr".to_string(), Value::String(combined));
    } else {
        let prev = obj
            .get("stderr")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim_end()
            .to_string();
        if !obj.contains_key("uiStderr") {
            obj.insert("uiStderr".to_string(), Value::String(prev.to_string()));
        }
        let combined = if prev.is_empty() {
            advisory.to_string()
        } else {
            format!("{prev}\n\n{advisory}")
        };
        obj.insert("stderr".to_string(), Value::String(combined));
    }
}

/// L3 Read Tool: `lesson_search` — searches `~/.gcb/lessons/items/*.md` safely within the global store.
pub fn execute_lesson_search(
    explicit_lessons_dir: Option<&Path>,
    home_override: Option<&Path>,
    args: &Value,
) -> HostResult<Value> {
    let lessons_dir = resolve_lessons_dir(explicit_lessons_dir, home_override)?;
    let entries = load_all_lesson_entries(&lessons_dir);

    let id_filter = args
        .get("id")
        .and_then(Value::as_str)
        .map(|s| s.trim().to_ascii_uppercase())
        .filter(|s| !s.is_empty());
    let query = args
        .get("query")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("");
    let cmd_filter = args
        .get("command")
        .and_then(Value::as_str)
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty());
    let tag_filters: Vec<String> = args
        .get("tags")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(|s| s.trim().to_ascii_lowercase())
                .filter(|s| !s.is_empty())
                .collect()
        })
        .unwrap_or_default();
    let limit = args
        .get("limit")
        .and_then(Value::as_u64)
        .unwrap_or(5)
        .clamp(1, 20) as usize;

    if let Some(target_id) = id_filter {
        validate_lesson_id(&target_id)?;
        let found = entries.into_iter().find(|e| e.id == target_id);
        return Ok(json!({
            "lessonsDir": lessons_dir.to_string_lossy(),
            "total": if found.is_some() { 1 } else { 0 },
            "matches": found.into_iter().map(|e| format_entry_search_item(&e, true)).collect::<Vec<_>>()
        }));
    }

    let query_tokens: Vec<String> = query
        .split_whitespace()
        .map(|t| t.trim().to_ascii_lowercase())
        .filter(|t| !t.is_empty())
        .collect();

    let mut scored: Vec<(i32, LessonEntry)> = Vec::new();
    for entry in entries {
        if !tag_filters.is_empty() {
            let entry_tags: HashSet<String> =
                entry.tags.iter().map(|t| t.to_ascii_lowercase()).collect();
            if !tag_filters.iter().any(|tf| entry_tags.contains(tf)) {
                continue;
            }
        }

        let mut score: i32 = 0;
        if let Some(ref cf) = cmd_filter {
            let cmd_hit = entry
                .commands
                .iter()
                .any(|c| cf.contains(&c.to_ascii_lowercase()) || c.to_ascii_lowercase().contains(cf));
            if cmd_hit {
                score += 15;
            } else if query_tokens.is_empty() {
                continue;
            }
        }

        if query_tokens.is_empty() {
            score += (entry.occurrences as i32).min(20);
            scored.push((score, entry));
            continue;
        }

        let title_lower = entry.title.to_ascii_lowercase();
        let id_lower = entry.id.to_ascii_lowercase();
        let fps_lower = entry.fingerprints.join("\n").to_ascii_lowercase();
        let cmds_lower = entry.commands.join("\n").to_ascii_lowercase();
        let tags_lower = entry.tags.join(" ").to_ascii_lowercase();
        let body_lower = entry.raw_markdown.to_ascii_lowercase();

        for tok in &query_tokens {
            if id_lower == *tok {
                score += 40;
            }
            if fps_lower.contains(tok) {
                score += 18;
            }
            if title_lower.contains(tok) {
                score += 14;
            }
            if cmds_lower.contains(tok) {
                score += 12;
            }
            if tags_lower.contains(tok) {
                score += 8;
            }
            if body_lower.contains(tok) {
                score += 4;
            }
        }

        if score > 0 {
            scored.push((score, entry));
        }
    }

    scored.sort_by(|a, b| {
        b.0.cmp(&a.0)
            .then_with(|| b.1.occurrences.cmp(&a.1.occurrences))
            .then_with(|| a.1.id.cmp(&b.1.id))
    });

    let total = scored.len();
    let include_full = limit <= 3 || !query_tokens.is_empty();
    let matches: Vec<Value> = scored
        .into_iter()
        .take(limit)
        .map(|(_, e)| format_entry_search_item(&e, include_full))
        .collect();

    Ok(json!({
        "lessonsDir": lessons_dir.to_string_lossy(),
        "total": total,
        "matches": matches
    }))
}

fn format_entry_search_item(e: &LessonEntry, include_markdown: bool) -> Value {
    let mut obj = json!({
        "id": e.id,
        "file": format!("items/{}", e.slug_filename),
        "title": e.title,
        "commands": e.commands,
        "fingerprints": e.fingerprints,
        "tags": e.tags,
        "occurrences": e.occurrences,
        "updatedAt": e.updated_at,
        "rootCause": e.root_cause,
        "rootCauseConfirmed": e.root_cause_confirmed,
        "solution": e.solution,
        "forbiddenAttempts": e.forbidden_attempts,
        "verification": e.verification,
    });
    if include_markdown {
        obj["markdown"] = Value::String(e.raw_markdown.clone());
    }
    obj
}

fn validate_lesson_id(id: &str) -> HostResult<()> {
    let bytes = id.as_bytes();
    if bytes.len() < 2
        || bytes.len() > 8
        || (bytes[0] != b'L' && bytes[0] != b'l')
        || !bytes[1..].iter().all(|b| b.is_ascii_digit())
    {
        return Err(HostError::invalid_args(format!(
            "Invalid lesson id '{id}': expected format L001..L9999"
        )));
    }
    Ok(())
}

pub fn sanitize_lesson_slug(raw: &str) -> String {
    let mut out = String::new();
    let mut prev_dash = false;
    for ch in raw.chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch.to_ascii_lowercase());
            prev_dash = false;
        } else if (ch == '-' || ch == '_' || ch.is_whitespace() || ch == '/' || ch == '\\')
            && !out.is_empty()
            && !prev_dash
        {
            out.push('-');
            prev_dash = true;
        }
        if out.len() >= 48 {
            break;
        }
    }
    let trimmed = out.trim_matches('-').to_string();
    if trimmed.is_empty() {
        "lesson".to_string()
    } else {
        trimmed
    }
}

fn redact_field(raw: &str) -> String {
    redact_secrets(raw).0.trim().to_string()
}

pub fn render_agents_index_markdown(entries: &[LessonEntry]) -> String {
    let header = format!(
        "# 全局经验库（Agent Lessons）\n\n\
## 排错与沉淀原则\n\
- **二次失败即熔断**：同一命令或同类错误连续失败 **2 次** → 立即停止原样重试！先阅读报错末尾附带的 `[经验库命中]` 提示或调用 `lesson_search` 检索历史解法并切换策略。\n\
- **解决后沉淀**：定位并解决具有跨项目复用价值的通用问题后，调用 `lesson_record` 记录「症状指纹 → 根因 → 正确做法」（已有同类条目会自动去重并累加计数）。\n\n\
{INDEX_SECTION_HEADER}\n"
    );

    let mut sorted: Vec<&LessonEntry> = entries.iter().collect();
    sorted.sort_by(|a, b| {
        b.occurrences
            .cmp(&a.occurrences)
            .then_with(|| a.id.cmp(&b.id))
    });

    let mut out = header;
    if sorted.is_empty() {
        out.push_str("- （暂无记录，解决问题后可通过 `lesson_record` 自动沉淀）\n");
        return out;
    }

    let reserve_tail = 120usize;
    let mut omitted = 0usize;
    for entry in sorted {
        let short_sol = summarize_one_line(&entry.solution, 110);
        let fp_hint = entry
            .fingerprints
            .first()
            .map(|s| format!("（指纹: `{}`）", summarize_one_line(s, 36)))
            .unwrap_or_default();
        let line = format!(
            "- **[{}]** {}{} → {} `[items/{}]`\n",
            entry.id,
            summarize_one_line(&entry.title, 48),
            fp_hint,
            short_sol,
            entry.slug_filename
        );
        if out.len() + line.len() + reserve_tail > GLOBAL_LESSONS_MAX_BYTES {
            omitted += 1;
            continue;
        }
        out.push_str(&line);
    }

    if omitted > 0 {
        out.push_str(&format!(
            "- *（其余 {omitted} 条低频经验已省略以保持 ≤ 4 KiB 预算，报错时会自动匹配或用 `lesson_search` 查询）*\n"
        ));
    }
    out
}

fn summarize_one_line(s: &str, max_chars: usize) -> String {
    let single = s
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    if single.chars().count() <= max_chars {
        single
    } else {
        let clipped: String = single.chars().take(max_chars.saturating_sub(1)).collect();
        format!("{clipped}…")
    }
}

pub fn render_lesson_markdown(entry: &LessonEntry, source_session: Option<&str>) -> String {
    let confirmed_tag = if entry.root_cause_confirmed {
        "已确认"
    } else {
        "推测"
    };
    let cmds_json = serde_json::to_string(&entry.commands).unwrap_or_else(|_| "[]".to_string());
    let fps_json = serde_json::to_string(&entry.fingerprints).unwrap_or_else(|_| "[]".to_string());
    let tags_json = serde_json::to_string(&entry.tags).unwrap_or_else(|_| "[]".to_string());
    let fp_display = if entry.fingerprints.is_empty() {
        "（无特定报错子串）".to_string()
    } else {
        entry
            .fingerprints
            .iter()
            .map(|f| format!("`{f}`"))
            .collect::<Vec<_>>()
            .join(" / ")
    };
    let session_note = source_session
        .filter(|s| !s.trim().is_empty())
        .unwrap_or("manual");

    format!(
        "---\n\
id: {}\n\
title: {}\n\
commands: {}\n\
fingerprints: {}\n\
tags: {}\n\
occurrences: {}\n\
updated_at: \"{}\"\n\
root_cause_confirmed: {}\n\
---\n\n\
# [{}] {}\n\n\
- **症状指纹**：{}\n\
- **根因**（{}）：{}\n\
- **正确做法**：{}\n\
- **禁止的无效尝试**：{}\n\
- **验证方法**：{}\n\
- **记录元数据**：出现次数 `{}` | 最近更新 `{}` | 来源会话 `{}`\n",
        entry.id,
        serde_json::to_string(&entry.title).unwrap_or_else(|_| format!("\"{}\"", entry.title)),
        cmds_json,
        fps_json,
        tags_json,
        entry.occurrences.max(1),
        entry.updated_at,
        entry.root_cause_confirmed,
        entry.id,
        entry.title,
        fp_display,
        confirmed_tag,
        entry.root_cause,
        entry.solution,
        if entry.forbidden_attempts.trim().is_empty() {
            "禁止未排查根因前原样重复执行失败命令。"
        } else {
            entry.forbidden_attempts.as_str()
        },
        if entry.verification.trim().is_empty() {
            "重新执行修正后的命令确认退出码为 0。"
        } else {
            entry.verification.as_str()
        },
        entry.occurrences.max(1),
        entry.updated_at,
        session_note
    )
}

fn write_text_atomic(path: &Path, content: &str) -> HostResult<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| {
            HostError::permission_denied(format!(
                "Cannot create parent directory '{}': {e}",
                parent.display()
            ))
        })?;
    }
    let tmp_path = path.with_extension(format!("tmp.{}", std::process::id()));
    fs::write(&tmp_path, content.as_bytes()).map_err(|e| {
        HostError::permission_denied(format!("Failed writing '{}': {e}", tmp_path.display()))
    })?;
    if let Err(_rename_err) = fs::rename(&tmp_path, path) {
        let _ = fs::remove_file(path);
        fs::rename(&tmp_path, path).map_err(|e| {
            let _ = fs::remove_file(&tmp_path);
            HostError::permission_denied(format!("Failed replacing '{}': {e}", path.display()))
        })?;
    }
    Ok(())
}

/// L3 Write Tool: `lesson_record` — lazily creates `~/.gcb/lessons/items/` on demand, deduplicates,
/// creates or increments a lesson item, atomically rebuilds `~/.gcb/lessons/AGENTS.md` (<= 4 KiB),
/// and best-effort commits to local `~/.gcb/lessons/.git` when `git` is available (silently skipped otherwise).
pub fn execute_lesson_record(
    explicit_lessons_dir: Option<&Path>,
    home_override: Option<&Path>,
    args: &Value,
    default_session_id: Option<&str>,
) -> HostResult<Value> {
    execute_lesson_record_with_git_bin(
        explicit_lessons_dir,
        home_override,
        args,
        default_session_id,
        "git",
    )
}

pub fn execute_lesson_record_with_git_bin(
    explicit_lessons_dir: Option<&Path>,
    home_override: Option<&Path>,
    args: &Value,
    default_session_id: Option<&str>,
    git_bin: &str,
) -> HostResult<Value> {
    let lessons_dir = resolve_lessons_dir(explicit_lessons_dir, home_override)?;

    let explicit_id = args
        .get("id")
        .and_then(Value::as_str)
        .map(|s| s.trim().to_ascii_uppercase())
        .filter(|s| !s.is_empty());
    if let Some(ref id_str) = explicit_id {
        validate_lesson_id(id_str)?;
    }

    let raw_title = args
        .get("title")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("");
    let raw_solution = args
        .get("solution")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("");
    let raw_root_cause = args
        .get("rootCause")
        .or_else(|| args.get("root_cause"))
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("");

    if explicit_id.is_none() && (raw_title.is_empty() || raw_solution.is_empty()) {
        return Err(HostError::invalid_args(
            "lesson_record requires non-empty 'title' and 'solution' when creating a new lesson",
        ));
    }

    let fingerprints: Vec<String> = args
        .get("fingerprints")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(redact_field)
                .filter(|s| !s.is_empty())
                .take(16)
                .collect()
        })
        .unwrap_or_default();

    if explicit_id.is_none() && fingerprints.is_empty() {
        return Err(HostError::invalid_args(
            "lesson_record requires at least 1 symptom fingerprint in 'fingerprints' when creating a lesson",
        ));
    }

    let commands: Vec<String> = args
        .get("commands")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(redact_field)
                .filter(|s| !s.is_empty())
                .take(12)
                .collect()
        })
        .unwrap_or_default();

    let tags: Vec<String> = args
        .get("tags")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(|s| s.trim().to_ascii_lowercase())
                .filter(|s| !s.is_empty())
                .take(12)
                .collect()
        })
        .unwrap_or_default();

    let confirmed = args
        .get("rootCauseConfirmed")
        .or_else(|| args.get("root_cause_confirmed"))
        .and_then(Value::as_bool)
        .unwrap_or(true);
    let forbidden = args
        .get("forbiddenAttempts")
        .or_else(|| args.get("forbidden_attempts"))
        .and_then(Value::as_str)
        .map(redact_field)
        .unwrap_or_default();
    let verification = args
        .get("verification")
        .and_then(Value::as_str)
        .map(redact_field)
        .unwrap_or_default();
    let slug_hint = args
        .get("slug")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let source_session = args
        .get("sourceSession")
        .or_else(|| args.get("source_session"))
        .and_then(Value::as_str)
        .or(default_session_id);

    let title = redact_field(raw_title);
    let solution = redact_field(raw_solution);
    let root_cause = redact_field(raw_root_cause);
    let today = today_ymd();

    let items_dir = lessons_dir.join("items");
    fs::create_dir_all(&items_dir).map_err(|e| {
        HostError::permission_denied(format!(
            "Failed creating lessons directory '{}': {e}",
            items_dir.display()
        ))
    })?;
    let mut entries = load_all_lesson_entries(&lessons_dir);

    // Deduplicate by explicit `id`, exact normalized `title`, or matching fingerprint + command overlap
    let existing_idx = if let Some(ref target_id) = explicit_id {
        entries.iter().position(|e| e.id == *target_id)
    } else {
        entries.iter().position(|e| {
            (!title.is_empty() && e.title.eq_ignore_ascii_case(&title))
                || has_strong_duplicate_overlap(e, &commands, &fingerprints)
        })
    };

    let (action, target_entry) = if let Some(idx) = existing_idx {
        let existing = &mut entries[idx];
        existing.occurrences = existing.occurrences.saturating_add(1);
        existing.updated_at = today;
        if !title.is_empty() {
            existing.title = title;
        }
        if !root_cause.is_empty() {
            existing.root_cause = root_cause;
            existing.root_cause_confirmed = confirmed;
        }
        if !solution.is_empty() {
            existing.solution = solution;
        }
        if !forbidden.is_empty() {
            existing.forbidden_attempts = forbidden;
        }
        if !verification.is_empty() {
            existing.verification = verification;
        }
        merge_unique_case_insensitive(&mut existing.commands, commands);
        merge_unique_case_insensitive(&mut existing.fingerprints, fingerprints);
        merge_unique_case_insensitive(&mut existing.tags, tags);
        existing.raw_markdown = render_lesson_markdown(existing, source_session);
        ("updated", existing.clone())
    } else {
        let next_num = entries
            .iter()
            .filter_map(|e| e.id.strip_prefix('L').and_then(|n| n.parse::<u32>().ok()))
            .max()
            .unwrap_or(0)
            + 1;
        let new_id = explicit_id.unwrap_or_else(|| format!("L{next_num:03}"));
        let slug_source = slug_hint.map(str::to_string).unwrap_or_else(|| {
            let candidate = sanitize_lesson_slug(&title);
            if candidate != "lesson" {
                candidate
            } else if !tags.is_empty() {
                sanitize_lesson_slug(&tags.join("-"))
            } else {
                "lesson".to_string()
            }
        });
        let clean_slug = sanitize_lesson_slug(&slug_source);
        let filename = format!("{new_id}-{clean_slug}.md");

        let mut created = LessonEntry {
            id: new_id,
            slug_filename: filename,
            title,
            commands,
            fingerprints,
            tags,
            occurrences: 1,
            updated_at: today,
            root_cause: if root_cause.is_empty() {
                "待补充具体根因".to_string()
            } else {
                root_cause
            },
            root_cause_confirmed: confirmed,
            solution,
            forbidden_attempts: forbidden,
            verification,
            raw_markdown: String::new(),
        };
        created.raw_markdown = render_lesson_markdown(&created, source_session);
        entries.push(created.clone());
        ("created", created)
    };

    // Strict confinement check: item filename cannot contain any path separators or `..`
    if target_entry.slug_filename.contains('/')
        || target_entry.slug_filename.contains('\\')
        || target_entry.slug_filename.contains("..")
    {
        return Err(HostError::invalid_path("Invalid lesson item filename"));
    }

    let item_path = items_dir.join(&target_entry.slug_filename);
    write_text_atomic(&item_path, &target_entry.raw_markdown)?;

    let agents_index = render_agents_index_markdown(&entries);
    write_text_atomic(&lessons_dir.join("AGENTS.md"), &agents_index)?;

    let commit_msg = format!(
        "lesson({}): {} {}",
        target_entry.id,
        action,
        summarize_one_line(&target_entry.title, 60)
    );
    let git_committed = try_git_init_and_commit_with_bin(&lessons_dir, &commit_msg, git_bin);

    Ok(json!({
        "ok": true,
        "action": action,
        "id": target_entry.id,
        "file": format!("items/{}", target_entry.slug_filename),
        "occurrences": target_entry.occurrences,
        "agentsIndexBytes": agents_index.len(),
        "gitCommitted": git_committed,
        "lessonsDir": lessons_dir.to_string_lossy()
    }))
}

fn has_strong_duplicate_overlap(
    existing: &LessonEntry,
    new_commands: &[String],
    new_fingerprints: &[String],
) -> bool {
    if new_fingerprints.is_empty() {
        return false;
    }
    let fp_overlap = new_fingerprints.iter().any(|nf| {
        let nf_low = nf.trim().to_ascii_lowercase();
        nf_low.len() >= 5
            && existing
                .fingerprints
                .iter()
                .any(|ef| ef.trim().eq_ignore_ascii_case(&nf_low))
    });
    if !fp_overlap {
        return false;
    }
    if existing.commands.is_empty() || new_commands.is_empty() {
        return true;
    }
    new_commands.iter().any(|nc| {
        existing
            .commands
            .iter()
            .any(|ec| ec.trim().eq_ignore_ascii_case(nc.trim()))
    })
}

fn merge_unique_case_insensitive(dest: &mut Vec<String>, incoming: Vec<String>) {
    for item in incoming {
        let trimmed = item.trim();
        if trimmed.is_empty() {
            continue;
        }
        if !dest.iter().any(|e| e.eq_ignore_ascii_case(trimmed)) {
            dest.push(trimmed.to_string());
        }
    }
}

/// Best-effort local Git tracking: initializes `.git` and commits if `git` is installed on the host;
/// silently returns `false` without creating `.git` or `.gitignore` when `git` is unavailable.
fn try_git_init_and_commit_with_bin(lessons_dir: &Path, message: &str, git_bin: &str) -> bool {
    if git_bin.trim().is_empty() || !run_git_bounded_with_bin(lessons_dir, &["--version"], git_bin) {
        return false;
    }
    if !lessons_dir.join(".git").exists()
        && !run_git_bounded_with_bin(lessons_dir, &["init"], git_bin)
    {
        return false;
    }
    let gitignore_path = lessons_dir.join(".gitignore");
    if !gitignore_path.is_file() {
        let _ = write_text_atomic(&gitignore_path, "*.tmp.*\n*.bak\n");
    }
    // Set repo-local fallback identity only when the host has no global/local user.name or user.email
    if !run_git_bounded_with_bin(lessons_dir, &["config", "--get", "user.name"], git_bin) {
        let _ = run_git_bounded_with_bin(lessons_dir, &["config", "user.name", "gcb-lessons"], git_bin);
    }
    if !run_git_bounded_with_bin(lessons_dir, &["config", "--get", "user.email"], git_bin) {
        let _ = run_git_bounded_with_bin(
            lessons_dir,
            &["config", "user.email", "lessons@gcb.local"],
            git_bin,
        );
    }

    if !run_git_bounded_with_bin(lessons_dir, &["add", "-A"], git_bin) {
        return false;
    }
    // Commit only if staged diff is non-empty
    let has_staged_changes =
        !run_git_bounded_with_bin(lessons_dir, &["diff", "--cached", "--quiet"], git_bin);
    if !has_staged_changes {
        return true;
    }
    run_git_bounded_with_bin(
        lessons_dir,
        &["commit", "-m", message, "--no-gpg-sign"],
        git_bin,
    )
}

fn run_git_bounded_with_bin(cwd: &Path, args: &[&str], git_bin: &str) -> bool {
    let Ok(mut child) = Command::new(git_bin)
        .args(args)
        .current_dir(cwd)
        .env("GIT_TERMINAL_PROMPT", "0")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
    else {
        return false;
    };

    let deadline = Instant::now() + Duration::from_millis(2_500);
    loop {
        match child.try_wait() {
            Ok(Some(status)) => return status.success(),
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return false;
                }
                std::thread::sleep(Duration::from_millis(15));
            }
            Err(_) => return false,
        }
    }
}
