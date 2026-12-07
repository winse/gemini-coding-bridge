use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::process::Command as StdCommand;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RtkStatus {
    pub available: bool,
    pub enabled: bool,
    pub binary_path: Option<String>,
    pub version: Option<String>,
}

/// Probes standard CLI & GUI-fallback installation paths for `rtk` (Rust Token Killer).
/// Handles macOS `/opt/homebrew/bin`, Linux `~/.local/bin` & `~/.cargo/bin`,
/// Windows `%USERPROFILE%\.local\bin\rtk.exe`, plus `GCB_RTK_BIN` override for testing.
pub fn detect_rtk_binary() -> (Option<PathBuf>, Option<String>) {
    let mut candidates: Vec<PathBuf> = Vec::new();

    if let Ok(explicit) = std::env::var("GCB_RTK_BIN") {
        let trimmed = explicit.trim();
        if !trimmed.is_empty() {
            candidates.push(PathBuf::from(trimmed));
        }
    }

    let bin_name = if cfg!(windows) { "rtk.exe" } else { "rtk" };

    if let Some(paths) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&paths) {
            candidates.push(dir.join(bin_name));
        }
    }

    if let Ok(user_profile) = std::env::var("USERPROFILE") {
        let base = PathBuf::from(user_profile);
        candidates.push(base.join(".local").join("bin").join("rtk.exe"));
        candidates.push(base.join(".cargo").join("bin").join("rtk.exe"));
    }

    if let Ok(home) = std::env::var("HOME") {
        let base = PathBuf::from(home);
        candidates.push(base.join(".local").join("bin").join(bin_name));
        candidates.push(base.join(".cargo").join("bin").join(bin_name));
    }

    #[cfg(not(windows))]
    {
        candidates.push(PathBuf::from("/opt/homebrew/bin/rtk"));
        candidates.push(PathBuf::from("/usr/local/bin/rtk"));
    }

    for cand in candidates {
        if cand.is_file() {
            if let Some(ver) = probe_rtk_version(&cand) {
                return (Some(cand), Some(ver));
            }
        }
    }

    (None, None)
}

fn probe_rtk_version(bin: &Path) -> Option<String> {
    let output = StdCommand::new(bin)
        .arg("--version")
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if text.is_empty() {
        Some("rtk".to_string())
    } else {
        Some(text.lines().next().unwrap_or("rtk").trim().to_string())
    }
}

/// Deterministic guardrail deciding whether `(program, args)` can be safely accelerated via `rtk <program> <args...>`.
/// Strictly blocks all writes, redirects, pipes, heredocs, inline scripts, machine-JSON flags, and Windows traps.
pub fn maybe_rewrite_for_rtk(
    rtk_bin: &Path,
    program: &str,
    args: &[String],
    is_windows_target: bool,
) -> Option<(String, Vec<String>)> {
    let prog_trimmed = program.trim();
    if prog_trimmed.is_empty() {
        return None;
    }

    let base_name = Path::new(prog_trimmed)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or(prog_trimmed)
        .to_ascii_lowercase();
    let stem = base_name
        .strip_suffix(".exe")
        .or_else(|| base_name.strip_suffix(".cmd"))
        .or_else(|| base_name.strip_suffix(".bat"))
        .unwrap_or(&base_name);

    if stem == "rtk" {
        return None;
    }

    if is_windows_target && matches!(stem, "tree" | "ls" | "grep") {
        return None;
    }

    if matches!(
        stem,
        "python"
            | "python3"
            | "node"
            | "ruby"
            | "perl"
            | "bash"
            | "sh"
            | "zsh"
            | "pwsh"
            | "powershell"
            | "cmd"
    ) {
        return None;
    }

    for arg in args {
        let lower = arg.trim().to_ascii_lowercase();
        if arg.contains('>')
            || arg.contains('<')
            || arg.contains('|')
            || arg.contains("<<")
            || arg.contains("$(")
            || arg.contains('`')
            || arg.contains(';')
            || arg.contains('&')
        {
            return None;
        }

        if lower == "--json"
            || lower == "--porcelain"
            || lower.starts_with("--porcelain=")
            || lower == "--format"
            || lower.starts_with("--format=")
            || lower.starts_with("--message-format")
            || lower == "--machine"
            || lower == "--xml"
            || lower == "--junit"
            || lower.starts_with("--reporter=json")
            || lower.starts_with("--output=")
            || lower == "-o"
            || lower == "--output"
            || lower == "--out-dir"
            || lower == "--outfile"
            || lower == "-c"
            || lower == "-e"
        {
            return None;
        }
    }

    let sub0 = args
        .first()
        .map(|s| s.trim().to_ascii_lowercase())
        .unwrap_or_default();

    let allowed = match stem {
        "git" => {
            matches!(sub0.as_str(), "status" | "diff" | "log" | "show" | "branch")
                && !args.iter().any(|a| {
                    let l = a.to_ascii_lowercase();
                    l == "-d"
                        || l == "-m"
                        || l == "--delete"
                        || l == "--move"
                        || l.starts_with("--output")
                })
        }
        "cargo" => {
            matches!(sub0.as_str(), "test" | "check" | "clippy" | "build")
                && !args.iter().any(|a| a == "--fix")
        }
        "pytest" | "vitest" | "jest" | "tsc" | "rg" => {
            if stem == "tsc" {
                args.iter().any(|a| a.eq_ignore_ascii_case("--noemit")) || args.is_empty()
            } else {
                true
            }
        }
        "npm" | "pnpm" | "yarn" => matches!(sub0.as_str(), "test"),
        "npx" => matches!(sub0.as_str(), "vitest" | "jest" | "tsc" | "pytest"),
        _ => false,
    };

    if !allowed {
        return None;
    }

    let mut rewritten_args = Vec::with_capacity(args.len() + 1);
    rewritten_args.push(prog_trimmed.to_string());
    rewritten_args.extend(args.iter().cloned());

    Some((rtk_bin.to_string_lossy().to_string(), rewritten_args))
}

/// Strips harmless `[rtk] /!\ No hook installed` warnings from stderr so the model is never confused
/// and users never have to run `rtk init -g` globally.
pub fn strip_rtk_stderr_noise(stderr: &str) -> String {
    let mut kept = Vec::new();
    for line in stderr.lines() {
        let lower = line.trim().to_ascii_lowercase();
        if lower.contains("[rtk]")
            && (lower.contains("no hook installed") || lower.contains("rtk init"))
        {
            continue;
        }
        kept.push(line);
    }
    kept.join("\n")
}
