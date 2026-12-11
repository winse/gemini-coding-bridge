pub mod rtk;

use crate::enforce_log_retention;
use crate::error::HostResult;
use crate::policy::redact_secrets;
use regex::Regex;
use rtk::{detect_rtk_binary, strip_rtk_stderr_noise, RtkStatus};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{OnceLock, RwLock};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OutputFilterSettings {
    #[serde(default = "default_true")]
    pub enable_builtin_compactor: bool,
    #[serde(default = "default_true")]
    pub enable_rtk: bool,
}

fn default_true() -> bool {
    true
}

impl Default for OutputFilterSettings {
    fn default() -> Self {
        Self {
            enable_builtin_compactor: true,
            enable_rtk: true,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OutputFilterSnapshot {
    pub enable_builtin_compactor: bool,
    pub enable_rtk: bool,
    pub rtk: RtkStatus,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct CompactionMetrics {
    pub raw_bytes: usize,
    pub compacted_bytes: usize,
    pub saved_percent: u8,
    pub omitted_lines: usize,
    pub log_file: Option<String>,
    pub rtk_used: bool,
}

#[derive(Debug, Clone)]
pub struct ProcessedCommandOutput {
    /// Compacted, low-noise stdout returned to the web LLM
    pub ai_stdout: String,
    /// Compacted, low-noise stderr returned to the web LLM
    pub ai_stderr: String,
    /// Uncompacted (ANSI-cleaned, secret-redacted) stdout tail for human inspection in Workbench UI
    pub ui_stdout: String,
    /// Uncompacted (ANSI-cleaned, secret-redacted) stderr tail for human inspection in Workbench UI
    pub ui_stderr: String,
    pub redacted: bool,
    pub truncated_or_compacted: bool,
    pub metrics: CompactionMetrics,
}

pub struct OutputFilterManager {
    data_dir: PathBuf,
    settings: RwLock<OutputFilterSettings>,
    rtk_probe: RwLock<(Option<PathBuf>, Option<String>)>,
}

impl OutputFilterManager {
    pub fn new(data_dir: PathBuf) -> Self {
        let cfg_path = data_dir.join("output_filter.json");
        let settings = fs::read_to_string(&cfg_path)
            .ok()
            .and_then(|s| serde_json::from_str::<OutputFilterSettings>(&s).ok())
            .unwrap_or_default();
        let probe = detect_rtk_binary();
        Self {
            data_dir,
            settings: RwLock::new(settings),
            rtk_probe: RwLock::new(probe),
        }
    }

    pub fn refresh_probe(&self) {
        let probe = detect_rtk_binary();
        *self.rtk_probe.write().unwrap() = probe;
    }

    pub fn snapshot(&self) -> OutputFilterSnapshot {
        let s = self.settings.read().unwrap().clone();
        let (bin, ver) = self.rtk_probe.read().unwrap().clone();
        OutputFilterSnapshot {
            enable_builtin_compactor: s.enable_builtin_compactor,
            enable_rtk: s.enable_rtk,
            rtk: RtkStatus {
                available: bin.is_some(),
                enabled: s.enable_rtk && bin.is_some(),
                binary_path: bin.map(|p| p.to_string_lossy().to_string()),
                version: ver,
            },
        }
    }

    pub fn update_settings(
        &self,
        enable_builtin_compactor: Option<bool>,
        enable_rtk: Option<bool>,
    ) -> HostResult<OutputFilterSnapshot> {
        {
            let mut guard = self.settings.write().unwrap();
            if let Some(b) = enable_builtin_compactor {
                guard.enable_builtin_compactor = b;
            }
            if let Some(r) = enable_rtk {
                guard.enable_rtk = r;
            }
            let _ = fs::create_dir_all(&self.data_dir);
            let serialized = serde_json::to_string_pretty(&*guard).unwrap_or_default();
            let _ = fs::write(self.data_dir.join("output_filter.json"), serialized);
        }
        self.refresh_probe();
        Ok(self.snapshot())
    }

    pub fn active_rtk_binary(&self) -> Option<PathBuf> {
        let s = self.settings.read().unwrap().clone();
        if !s.enable_rtk {
            return None;
        }
        self.rtk_probe.read().unwrap().0.clone()
    }

    pub fn builtin_compactor_enabled(&self) -> bool {
        self.settings.read().unwrap().enable_builtin_compactor
    }
}

fn ansi_escape_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(
            r"(?:\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]|\x08)",
        )
        .expect("valid ansi regex")
    })
}

/// Layer 1A: Zero-Loss Terminal Hygiene.
/// Strips ANSI escape codes and collapses `\r` progress-bar/spinner overwrites to their final visible frame.
pub fn clean_terminal_hygiene(raw: &str) -> String {
    if raw.is_empty() {
        return String::new();
    }
    let no_ansi = ansi_escape_regex().replace_all(raw, "");
    let normalized_newlines = no_ansi.replace("\r\n", "\n");

    let mut out_lines: Vec<String> = Vec::new();
    for raw_line in normalized_newlines.split('\n') {
        if raw_line.contains('\r') {
            let frames: Vec<&str> = raw_line.split('\r').collect();
            if let Some(last_non_empty) = frames.iter().rev().find(|f| !f.trim().is_empty()) {
                out_lines.push((*last_non_empty).to_string());
            } else {
                out_lines.push(String::new());
            }
        } else {
            out_lines.push(raw_line.to_string());
        }
    }

    out_lines.join("\n")
}

fn is_preserved_diagnostic_or_summary_line(line: &str) -> bool {
    let trimmed = line.trim();
    if trimmed.is_empty() {
        return false;
    }
    let lower = trimmed.to_ascii_lowercase();

    if lower.starts_with("test result:")
        || lower.starts_with("test files ")
        || lower.starts_with("tests:")
        || lower.starts_with("tests ")
        || lower.starts_with("suites:")
        || lower.starts_with("snapshots:")
        || lower.starts_with("time:")
        || lower.starts_with("duration ")
        || lower.starts_with("ran ")
        || lower.contains("tests run:")
        || lower.contains("build success")
        || lower.contains("build failure")
        || (trimmed.starts_with("===")
            && (lower.contains("passed") || lower.contains("failed") || lower.contains("error")))
        || lower.starts_with("finished ")
    {
        return true;
    }

    if lower.contains("error")
        || lower.contains("fail")
        || lower.contains("panic")
        || lower.contains("exception")
        || lower.contains("traceback")
        || lower.contains("assert")
        || lower.contains("expected")
        || lower.contains("actual")
        || lower.contains("received")
        || trimmed.starts_with("-->")
        || trimmed.starts_with("at ")
        || trimmed.starts_with('|')
        || trimmed.starts_with('^')
    {
        return true;
    }

    false
}

fn is_foldable_pass_or_progress_line(line: &str) -> bool {
    let trimmed = line.trim();
    if trimmed.is_empty() || is_preserved_diagnostic_or_summary_line(trimmed) {
        return false;
    }
    let lower = trimmed.to_ascii_lowercase();

    if (trimmed.starts_with("test ") && trimmed.ends_with(" ... ok"))
        || (trimmed.starts_with("test ") && trimmed.ends_with(" ... ignored"))
        || lower.starts_with("compiling ")
        || lower.starts_with("downloading ")
        || lower.starts_with("downloaded ")
        || lower.starts_with("locking ")
        || lower.starts_with("checking ")
        || lower.starts_with("fresh ")
    {
        return true;
    }

    if trimmed.starts_with("✓ ")
        || trimmed.starts_with("√ ")
        || trimmed.starts_with("PASS ")
        || (trimmed.contains('✓') && !lower.contains("fail") && !lower.contains("error"))
    {
        return true;
    }

    if trimmed.contains(" PASSED")
        || (trimmed.ends_with(']')
            && trimmed.contains(".py ")
            && !lower.contains("fail")
            && !lower.contains("error"))
    {
        return true;
    }

    if lower.starts_with("[info] downloading from ")
        || lower.starts_with("[info] downloaded from ")
        || (lower.starts_with("> task :") && lower.ends_with("up-to-date"))
    {
        return true;
    }

    if trimmed.len() > 8
        && trimmed.as_bytes()[2] == b':'
        && trimmed.contains(" +")
        && !trimmed.contains(" -")
        && !lower.contains("all tests passed")
    {
        return true;
    }

    false
}

/// Layer 1B: Semantic Test & Build Output Compactor.
/// Folds repetitive PASS/progress lines and deduplicates repeated identical warning lines,
/// while preserving 100% of failure diagnostics, stack traces, and final pass/fail summary lines.
pub fn compact_semantic_lines(cleaned: &str) -> (String, usize) {
    let lines: Vec<&str> = cleaned.lines().collect();
    if lines.len() <= 16 {
        return (cleaned.to_string(), 0);
    }

    let foldable_total = lines
        .iter()
        .filter(|l| is_foldable_pass_or_progress_line(l))
        .count();

    let mut out: Vec<String> = Vec::with_capacity(lines.len().min(256));
    let mut omitted_total = 0usize;
    let mut current_folded_run = 0usize;
    let mut warning_counts: HashMap<String, usize> = HashMap::new();
    let mut consecutive_blank = 0usize;

    let flush_folded = |out: &mut Vec<String>, run: &mut usize, omitted_total: &mut usize| {
        if *run > 0 {
            out.push(format!(
                "[GCB Compacted: {} passed/progress lines omitted]",
                *run
            ));
            *omitted_total += *run;
            *run = 0;
        }
    };

    for line in lines {
        let trimmed = line.trim();

        if trimmed.is_empty() {
            consecutive_blank += 1;
            if consecutive_blank <= 1 && current_folded_run == 0 {
                out.push(String::new());
            } else if consecutive_blank > 1 {
                omitted_total += 1;
            }
            continue;
        }
        consecutive_blank = 0;

        if foldable_total > 8 && is_foldable_pass_or_progress_line(line) {
            current_folded_run += 1;
            continue;
        }

        let lower = trimmed.to_ascii_lowercase();
        if (lower.starts_with("warning:") || lower.starts_with("warn "))
            && !lower.contains("generated")
        {
            let count = warning_counts.entry(trimmed.to_string()).or_insert(0);
            *count += 1;
            if *count > 2 {
                current_folded_run += 1;
                continue;
            }
        }

        flush_folded(&mut out, &mut current_folded_run, &mut omitted_total);
        out.push(line.to_string());
    }

    flush_folded(&mut out, &mut current_folded_run, &mut omitted_total);

    (out.join("\n"), omitted_total)
}

/// Enforces a byte budget on an already semantically compacted stream while prioritizing diagnostic lines.
pub fn budget_stream_preserving_errors(text: &str, max_bytes: usize) -> (String, bool) {
    if text.len() <= max_bytes {
        return (text.to_string(), false);
    }

    let all_lines: Vec<&str> = text.lines().collect();
    let mut error_indices: Vec<bool> = vec![false; all_lines.len()];
    for (idx, line) in all_lines.iter().enumerate() {
        let lower = line.to_ascii_lowercase();
        if lower.contains("error")
            || lower.contains("fail")
            || lower.contains("panic")
            || lower.contains("exception")
            || lower.contains("assert")
        {
            let end = (idx + 5).min(all_lines.len());
            for flag in &mut error_indices[idx..end] {
                *flag = true;
            }
        }
    }

    let mut diag_lines = Vec::new();
    for (idx, keep) in error_indices.iter().enumerate() {
        if *keep {
            diag_lines.push(all_lines[idx]);
            if diag_lines.len() >= 60 {
                break;
            }
        }
    }

    let diag_block = if diag_lines.is_empty() {
        String::new()
    } else {
        let joined = diag_lines.join("\n");
        let cap = (max_bytes * 3) / 5;
        let mut cut = joined.len().min(cap);
        while cut > 0 && !joined.is_char_boundary(cut) {
            cut -= 1;
        }
        format!(
            "[Preserved Error/Failure Diagnostics]\n{}\n...\n",
            &joined[..cut]
        )
    };

    let tail_budget = max_bytes.saturating_sub(diag_block.len() + 32);
    let mut tail_start = text.len().saturating_sub(tail_budget);
    while tail_start < text.len() && !text.is_char_boundary(tail_start) {
        tail_start += 1;
    }

    (format!("{}[Tail]\n{}", diag_block, &text[tail_start..]), true)
}

fn cap_ui_tail(text: &str, max_bytes: usize) -> String {
    if text.len() <= max_bytes {
        return text.to_string();
    }
    let mut start = text.len().saturating_sub(max_bytes);
    while start < text.len() && !text.is_char_boundary(start) {
        start += 1;
    }
    format!("...[前序输出见本地日志文件]...\n{}", &text[start..])
}

/// Full V5 Phase 1 Pipeline:
/// 1. Strips RTK `No hook installed` stderr warning when RTK ran
/// 2. Applies secret redaction FIRST so secrets never reach disk or LLM
/// 3. Strips ANSI codes & `\r` progress bar frames
/// 4. Applies Semantic Test/Build Compactor (when `enable_compactor` is true)
/// 5. Enforces AI byte budget while preserving error diagnostics & summary lines
/// 6. Spills 100% lossless full log to `.gcb/logs/cmd-<id>.log` whenever any folding/truncation occurred
/// V6 P2.1: Aggressive folding for successful (`exitCode == 0`) outputs exceeding 4 KiB.
/// Preserves head lines, summary lines, and tail lines while spilling the full raw log to `.gcb/logs/`.
fn fold_large_success_stream(text: &str, threshold_bytes: usize) -> (String, usize) {
    if text.len() <= threshold_bytes {
        return (text.to_string(), 0);
    }
    let lines: Vec<&str> = text.lines().collect();
    if lines.len() <= 28 {
        return (text.to_string(), 0);
    }
    let head_end = 8usize.min(lines.len());
    let tail_start = lines.len().saturating_sub(15).max(head_end);
    let mut out: Vec<String> = Vec::with_capacity(32);
    for l in &lines[..head_end] {
        out.push((*l).to_string());
    }
    let mut kept_mid_summaries = Vec::new();
    let mut omitted = 0usize;
    for l in &lines[head_end..tail_start] {
        if is_preserved_diagnostic_or_summary_line(l) && kept_mid_summaries.len() < 8 {
            kept_mid_summaries.push((*l).to_string());
        } else {
            omitted += 1;
        }
    }
    if omitted > 0 {
        out.push(format!(
            "[GCB Success-Folded: {} middle lines omitted (exitCode=0, >4 KiB)]",
            omitted
        ));
    }
    out.extend(kept_mid_summaries);
    for l in &lines[tail_start..] {
        out.push((*l).to_string());
    }
    (out.join("\n"), omitted)
}

pub fn process_command_output(
    workspace_root: Option<&Path>,
    log_id: &str,
    raw_stdout: &str,
    raw_stderr: &str,
    max_stream_bytes: usize,
    enable_compactor: bool,
    rtk_used: bool,
) -> ProcessedCommandOutput {
    process_command_output_with_exit_code(
        workspace_root,
        log_id,
        raw_stdout,
        raw_stderr,
        max_stream_bytes,
        enable_compactor,
        rtk_used,
        None,
    )
}

pub fn process_command_output_with_exit_code(
    workspace_root: Option<&Path>,
    log_id: &str,
    raw_stdout: &str,
    raw_stderr: &str,
    max_stream_bytes: usize,
    enable_compactor: bool,
    rtk_used: bool,
    exit_code: Option<i32>,
) -> ProcessedCommandOutput {
    let pre_err = if rtk_used {
        strip_rtk_stderr_noise(raw_stderr)
    } else {
        raw_stderr.to_string()
    };

    let (red_out, out_was_redacted) = redact_secrets(raw_stdout);
    let (red_err, err_was_redacted) = redact_secrets(&pre_err);
    let redacted = out_was_redacted || err_was_redacted;

    let clean_out = clean_terminal_hygiene(&red_out);
    let clean_err = clean_terminal_hygiene(&red_err);

    let raw_bytes = red_out.len() + red_err.len();

    let (sem_out, omitted_out) = if enable_compactor {
        compact_semantic_lines(&clean_out)
    } else {
        (clean_out.clone(), 0)
    };
    let (sem_err, omitted_err) = if enable_compactor {
        compact_semantic_lines(&clean_err)
    } else {
        (clean_err.clone(), 0)
    };

    let (folded_out, extra_omitted_out, eff_budget_out) =
        if enable_compactor && exit_code == Some(0) && sem_out.len() > 4096 {
            let (f, om) = fold_large_success_stream(&sem_out, 4096);
            (f, om, max_stream_bytes.min(4096))
        } else {
            (sem_out, 0, max_stream_bytes)
        };
    let (folded_err, extra_omitted_err, eff_budget_err) =
        if enable_compactor && exit_code == Some(0) && sem_err.len() > 4096 {
            let (f, om) = fold_large_success_stream(&sem_err, 4096);
            (f, om, max_stream_bytes.min(4096))
        } else {
            (sem_err, 0, max_stream_bytes)
        };

    let (mut ai_stdout, trunc_out) = budget_stream_preserving_errors(&folded_out, eff_budget_out);
    let (ai_stderr, trunc_err) = budget_stream_preserving_errors(&folded_err, eff_budget_err);

    let omitted_lines = omitted_out + omitted_err + extra_omitted_out + extra_omitted_err;
    let hygiene_saved = (clean_out.len() + clean_err.len()) < raw_bytes.saturating_sub(64);
    let was_compacted_or_truncated =
        omitted_lines > 0 || trunc_out || trunc_err || hygiene_saved;

    let mut spilled_rel_path: Option<String> = None;
    if was_compacted_or_truncated {
        if let Some(root) = workspace_root {
            let logs_dir = root.join(".gcb").join("logs");
            if fs::create_dir_all(&logs_dir).is_ok() {
                enforce_log_retention(&logs_dir);
                let safe_id: String = log_id
                    .chars()
                    .map(|c| {
                        if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                            c
                        } else {
                            '_'
                        }
                    })
                    .collect();
                let rel_file = format!(".gcb/logs/cmd-{safe_id}.log");
                let full_combined = if clean_err.trim().is_empty() {
                    clean_out.clone()
                } else if clean_out.trim().is_empty() {
                    format!("[STDERR]\n{clean_err}")
                } else {
                    format!("[STDOUT]\n{clean_out}\n\n[STDERR]\n{clean_err}")
                };
                let total_lines = full_combined.lines().count();
                let total_kib = (full_combined.len() as f64) / 1024.0;
                if fs::write(root.join(&rel_file), &full_combined).is_ok() {
                    spilled_rel_path = Some(rel_file.clone());
                    let footer = format!(
                        "\n[Full raw output ({total_lines} lines, {total_kib:.1} KiB) saved to {rel_file} — use read_files/search on it if exact line details are needed]"
                    );
                    ai_stdout.push_str(&footer);
                }
            }
        }
    }

    let compacted_bytes = ai_stdout.len() + ai_stderr.len();
    let saved_percent = if raw_bytes > 0 && compacted_bytes < raw_bytes {
        (((raw_bytes - compacted_bytes) * 100) / raw_bytes).min(99) as u8
    } else {
        0
    };

    ProcessedCommandOutput {
        ai_stdout,
        ai_stderr,
        ui_stdout: cap_ui_tail(&clean_out, 24 * 1024),
        ui_stderr: cap_ui_tail(&clean_err, 24 * 1024),
        redacted,
        truncated_or_compacted: was_compacted_or_truncated,
        metrics: CompactionMetrics {
            raw_bytes,
            compacted_bytes,
            saved_percent,
            omitted_lines,
            log_file: spilled_rel_path,
            rtk_used,
        },
    }
}
