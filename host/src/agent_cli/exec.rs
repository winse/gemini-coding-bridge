use super::client::{
    cancel_task, dispatch_async, followup_async, list_sessions, resolve_daemon_online,
    stream_task_events, try_read_running_daemon, DockClientConfig,
};
use crate::dock::events::DockStreamEvent;
use crate::dock::session_store::DockSessionStore;
use crate::mcp_server::browser_launcher::BrowserLaunchConfig;
use serde_json::{json, Value};
use std::env;
use std::io::{self, Read, Write};
use std::path::PathBuf;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OutputFormat {
    Text,
    Json,
    StreamJson,
}

#[derive(Debug, Clone)]
pub struct ExecCliOptions {
    pub prompt: String,
    pub cwd: Option<String>,
    pub target: String,
    pub model: Option<String>,
    pub mode: String,
    pub auto_approve_safe_edits: bool,
    pub use_worktree: bool,
    pub resume: Option<String>,
    pub output_format: OutputFormat,
    pub timeout_sec: u64,
    pub daemon_json_override: Option<PathBuf>,
    pub browser_launch: BrowserLaunchConfig,
}

impl Default for ExecCliOptions {
    fn default() -> Self {
        Self {
            prompt: String::new(),
            cwd: None,
            target: "gemini-web".to_string(),
            model: None,
            mode: "edit".to_string(),
            auto_approve_safe_edits: false,
            use_worktree: false,
            resume: None,
            output_format: OutputFormat::Text,
            timeout_sec: 900,
            daemon_json_override: None,
            browser_launch: BrowserLaunchConfig::default(),
        }
    }
}

pub fn parse_exec_cli_args(args: &[String]) -> Result<ExecCliOptions, String> {
    let mut opts = ExecCliOptions::default();
    let mut positional: Vec<String> = Vec::new();
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--cwd" | "--workspace" | "-C" if i + 1 < args.len() => {
                opts.cwd = Some(args[i + 1].clone());
                i += 2;
            }
            "--target" | "-t" if i + 1 < args.len() => {
                opts.target = args[i + 1].clone();
                i += 2;
            }
            "--model" | "-m" if i + 1 < args.len() => {
                opts.model = Some(args[i + 1].clone());
                i += 2;
            }
            "--mode" if i + 1 < args.len() => {
                opts.mode = args[i + 1].clone();
                i += 2;
            }
            "--resume" | "-r" if i + 1 < args.len() => {
                opts.resume = Some(args[i + 1].clone());
                i += 2;
            }
            "--output-format" | "--format" if i + 1 < args.len() => {
                opts.output_format = match args[i + 1].trim().to_ascii_lowercase().as_str() {
                    "json" => OutputFormat::Json,
                    "stream-json" | "jsonl" | "ndjson" => OutputFormat::StreamJson,
                    _ => OutputFormat::Text,
                };
                i += 2;
            }
            "--json" => {
                opts.output_format = OutputFormat::Json;
                i += 1;
            }
            "--stream-json" => {
                opts.output_format = OutputFormat::StreamJson;
                i += 1;
            }
            "--timeout" | "--timeout-sec" if i + 1 < args.len() => {
                opts.timeout_sec = args[i + 1].parse::<u64>().unwrap_or(900);
                i += 2;
            }
            "--auto-approve-safe-edits" | "--yolo" => {
                opts.auto_approve_safe_edits = true;
                i += 1;
            }
            "--worktree" => {
                opts.use_worktree = true;
                i += 1;
            }
            "--daemon-json" if i + 1 < args.len() => {
                opts.daemon_json_override = Some(PathBuf::from(&args[i + 1]));
                i += 2;
            }
            "--chrome-user-data-dir" | "--chrome-data-dir" if i + 1 < args.len() => {
                opts.browser_launch.user_data_dir = Some(PathBuf::from(&args[i + 1]));
                i += 2;
            }
            "--chrome-profile" | "--chrome-profile-directory" if i + 1 < args.len() => {
                opts.browser_launch.profile_directory = Some(args[i + 1].clone());
                i += 2;
            }
            "--chrome-bin" if i + 1 < args.len() => {
                opts.browser_launch.chrome_bin = Some(PathBuf::from(&args[i + 1]));
                i += 2;
            }
            "--no-auto-launch" => {
                opts.browser_launch.disable_auto_launch = true;
                i += 1;
            }
            "-p" | "--prompt" if i + 1 < args.len() => {
                positional.push(args[i + 1].clone());
                i += 2;
            }
            flag if flag.starts_with('-') && flag != "-" => {
                i += 1;
            }
            other => {
                positional.push(other.to_string());
                i += 1;
            }
        }
    }

    let joined = positional.join(" ");
    if joined == "-" || joined.trim().is_empty() {
        let mut buf = String::new();
        io::stdin()
            .read_to_string(&mut buf)
            .map_err(|e| format!("Failed reading prompt from stdin: {e}"))?;
        opts.prompt = buf.trim().to_string();
    } else {
        opts.prompt = joined;
    }
    if opts.prompt.trim().is_empty() {
        return Err("Missing prompt. Usage: gcb-host exec \"<prompt>\" [--cwd <dir>] [--output-format text|json|stream-json]".to_string());
    }
    Ok(opts)
}

pub fn run_agent_cli(args: &[String]) -> i32 {
    let sub = args.first().map(String::as_str).unwrap_or("help");
    match sub {
        "exec" | "run" => run_exec_subcommand(&args[1..]),
        "sessions" => run_sessions_subcommand(&args[1..]),
        "status" => run_status_subcommand(&args[1..]),
        "cancel" => run_cancel_subcommand(&args[1..]),
        "acp" => {
            let opts = super::acp::parse_acp_cli_args(&args[1..]);
            match super::acp::run_acp_stdio(opts) {
                Ok(()) => 0,
                Err(err) => {
                    eprintln!("gcb-host agent acp failed: {err}");
                    1
                }
            }
        }
        "--help" | "-h" | "help" => {
            print_agent_cli_help();
            0
        }
        _ => run_exec_subcommand(args),
    }
}

pub fn run_exec_subcommand(args: &[String]) -> i32 {
    let opts = match parse_exec_cli_args(args) {
        Ok(o) => o,
        Err(msg) => {
            eprintln!("{msg}");
            return 2;
        }
    };

    let cwd = opts
        .cwd
        .clone()
        .or_else(|| env::current_dir().ok().map(|p| p.to_string_lossy().into_owned()))
        .unwrap_or_default();

    let cfg = DockClientConfig {
        daemon_json_override: opts.daemon_json_override.clone(),
        browser_launch: opts.browser_launch.clone(),
        client_name: "gcb-cli".to_string(),
        default_target: Some(opts.target.clone()),
    };

    let daemon = match resolve_daemon_online(&cfg, Some(&opts.target)) {
        Ok(d) => d,
        Err(err) => {
            emit_cli_error(opts.output_format, "DAEMON_UNAVAILABLE", &err.to_string());
            return 1;
        }
    };

    let resume_conv = opts.resume.as_deref().and_then(|r| {
        if r.eq_ignore_ascii_case("last") || r.eq_ignore_ascii_case("latest") {
            DockSessionStore::new().latest_for_cwd(&cwd).map(|s| s.conv_id)
        } else {
            Some(r.to_string())
        }
    });

    let turn_res = if let Some(ref conv_id) = resume_conv {
        followup_async(&daemon, &cfg.client_name, &cwd, conv_id, &opts.prompt, opts.timeout_sec)
    } else {
        let mut payload = json!({
            "brief_text": opts.prompt,
            "workspace_dir": cwd,
            "target": opts.target,
            "mode": if opts.mode == "agent" { "edit" } else { opts.mode.as_str() },
            "auto_approve_safe_edits": opts.auto_approve_safe_edits || opts.mode == "agent",
            "use_worktree": opts.use_worktree,
            "timeout_sec": opts.timeout_sec,
            "async": true
        });
        if let Some(ref m) = opts.model {
            payload["model"] = Value::String(m.clone());
        }
        dispatch_async(&daemon, &cfg.client_name, &cwd, &payload)
    };

    let turn = match turn_res {
        Ok(t) => t,
        Err(err) => {
            emit_cli_error(opts.output_format, "DISPATCH_FAILED", &err.to_string());
            return 1;
        }
    };

    let mut stdout = io::stdout();
    let mut stderr = io::stderr();
    let mut streamed_text = false;

    let terminal = stream_task_events(
        &daemon,
        &cfg.client_name,
        &turn.task_id,
        turn.after_seq,
        || false,
        |ev| match opts.output_format {
            OutputFormat::StreamJson => {
                if let Ok(line) = serde_json::to_string(ev) {
                    let _ = writeln!(stdout, "{line}");
                    let _ = stdout.flush();
                }
            }
            OutputFormat::Text => match &ev.event {
                DockStreamEvent::StageChanged { stage, round, thinking_summary, .. } => {
                    let hint = thinking_summary
                        .as_deref()
                        .map(|s| format!(" — {s}"))
                        .unwrap_or_default();
                    let _ = writeln!(stderr, "[gcb:{stage} r{round}]{hint}");
                }
                DockStreamEvent::ToolStart { tool, summary, .. } => {
                    let _ = writeln!(stderr, "[tool ->] {tool}: {summary}");
                }
                DockStreamEvent::ToolEnd { tool, ok, duration_ms, .. } => {
                    let mark = if *ok { "ok" } else { "err" };
                    let _ = writeln!(stderr, "[tool <-] {tool} ({mark}, {duration_ms}ms)");
                }
                DockStreamEvent::TextDelta { delta, .. } => {
                    streamed_text = true;
                    let _ = write!(stdout, "{delta}");
                    let _ = stdout.flush();
                }
                DockStreamEvent::Completed { final_reply, .. } => {
                    if !streamed_text && !final_reply.is_empty() {
                        let _ = writeln!(stdout, "{final_reply}");
                        let _ = stdout.flush();
                    }
                }
                DockStreamEvent::NeedsApproval { kind, reason, recovery_hint, .. } => {
                    let _ = writeln!(stderr, "[needs_human:{kind}] {reason}");
                    if let Some(h) = recovery_hint {
                        let _ = writeln!(stderr, "{h}");
                    }
                }
                _ => {}
            },
            OutputFormat::Json => {}
        },
    );

    match terminal {
        Ok(Some(DockStreamEvent::Completed {
            task_id,
            conv_id,
            final_reply,
            changed_files,
            result_path,
            elapsed_sec,
            ..
        })) => {
            if opts.output_format == OutputFormat::Json {
                let out = json!({
                    "ok": true,
                    "status": "completed",
                    "task_id": task_id,
                    "conv_id": conv_id,
                    "result": final_reply,
                    "changed_files": changed_files,
                    "result_path": result_path,
                    "elapsed_sec": elapsed_sec
                });
                println!("{}", serde_json::to_string_pretty(&out).unwrap_or_default());
            }
            0
        }
        Ok(Some(DockStreamEvent::NeedsApproval {
            task_id,
            conv_id,
            kind,
            reason,
            recovery_hint,
            ..
        })) => {
            if opts.output_format == OutputFormat::Json {
                let out = json!({
                    "ok": false,
                    "status": "paused_needs_human",
                    "task_id": task_id,
                    "conv_id": conv_id,
                    "kind": kind,
                    "reason": reason,
                    "recovery_hint": recovery_hint
                });
                println!("{}", serde_json::to_string_pretty(&out).unwrap_or_default());
            }
            3
        }
        Ok(Some(DockStreamEvent::Cancelled { reason, .. })) => {
            emit_cli_error(opts.output_format, "CANCELLED", &reason);
            130
        }
        Ok(Some(DockStreamEvent::Error { code, message, .. })) => {
            emit_cli_error(opts.output_format, &code, &message);
            1
        }
        Ok(_) => 0,
        Err(err) => {
            emit_cli_error(opts.output_format, "STREAM_ERROR", &err.to_string());
            1
        }
    }
}

fn run_sessions_subcommand(args: &[String]) -> i32 {
    let mut cwd: Option<String> = None;
    let mut as_json = false;
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--cwd" | "--workspace" if i + 1 < args.len() => {
                cwd = Some(args[i + 1].clone());
                i += 2;
            }
            "--json" => {
                as_json = true;
                i += 1;
            }
            _ => i += 1,
        }
    }
    let cfg = DockClientConfig {
        client_name: "gcb-cli".to_string(),
        ..Default::default()
    };
    if let Some(daemon) = try_read_running_daemon(&cfg) {
        if let Ok(val) = list_sessions(&daemon, &cfg.client_name, cwd.as_deref()) {
            if as_json {
                println!("{}", serde_json::to_string_pretty(&val).unwrap_or_default());
            } else if let Some(arr) = val.get("sessions").and_then(Value::as_array) {
                for s in arr {
                    println!(
                        "{}\t{}\t{}\t{}",
                        s.get("convId").and_then(Value::as_str).unwrap_or("-"),
                        s.get("platform").or_else(|| s.get("target")).and_then(Value::as_str).unwrap_or("-"),
                        s.get("lastState").and_then(Value::as_str).unwrap_or("-"),
                        s.get("effectiveRoot").and_then(Value::as_str).unwrap_or("-")
                    );
                }
            }
            return 0;
        }
    }
    let sessions = DockSessionStore::new().list(cwd.as_deref());
    if as_json {
        println!(
            "{}",
            serde_json::to_string_pretty(&json!({ "ok": true, "sessions": sessions })).unwrap_or_default()
        );
    } else {
        for s in sessions {
            println!(
                "{}\t{}\t{}\t{}",
                s.conv_id,
                s.platform.as_deref().unwrap_or(&s.target),
                s.last_state,
                s.effective_root
            );
        }
    }
    0
}

fn run_status_subcommand(args: &[String]) -> i32 {
    let as_json = args.iter().any(|a| a == "--json");
    let cfg = DockClientConfig {
        client_name: "gcb-cli".to_string(),
        ..Default::default()
    };
    match try_read_running_daemon(&cfg) {
        Some(daemon) => match list_sessions(&daemon, &cfg.client_name, None) {
            Ok(val) => {
                if as_json {
                    println!("{}", serde_json::to_string_pretty(&val).unwrap_or_default());
                } else {
                    let ext = val.pointer("/status/extension_connected").and_then(Value::as_bool).unwrap_or(false);
                    println!("gcb-host daemon: online (127.0.0.1:{}, extension_connected={ext})", daemon.port);
                }
                0
            }
            Err(err) => {
                eprintln!("Status check failed: {err}");
                1
            }
        },
        None => {
            if as_json {
                println!("{}", json!({ "ok": false, "daemon_online": false }));
            } else {
                println!("gcb-host daemon: offline");
            }
            1
        }
    }
}

fn run_cancel_subcommand(args: &[String]) -> i32 {
    let Some(key) = args.first() else {
        eprintln!("Usage: gcb-host agent cancel <task_id|conv_id>");
        return 2;
    };
    let cfg = DockClientConfig {
        client_name: "gcb-cli".to_string(),
        ..Default::default()
    };
    let Some(daemon) = try_read_running_daemon(&cfg) else {
        eprintln!("gcb-host daemon is offline");
        return 1;
    };
    match cancel_task(&daemon, &cfg.client_name, key) {
        Ok(val) => {
            println!("{}", serde_json::to_string_pretty(&val).unwrap_or_default());
            0
        }
        Err(err) => {
            eprintln!("Cancel failed: {err}");
            1
        }
    }
}

fn emit_cli_error(fmt: OutputFormat, code: &str, msg: &str) {
    match fmt {
        OutputFormat::Json | OutputFormat::StreamJson => {
            println!("{}", json!({ "ok": false, "type": "error", "code": code, "message": msg }));
        }
        OutputFormat::Text => {
            eprintln!("[{code}] {msg}");
        }
    }
}

fn print_agent_cli_help() {
    println!(
        "GCB Agent CLI & ACP Adapter:\n\
          gcb-host acp [--target gemini-web|aistudio|auto] [--mode edit|agent|ask]\n\
              Start ACP JSON-RPC 2.0 server over stdio (for Orca, Zed, JetBrains, etc.)\n\
          gcb-host exec \"<prompt>\" [--cwd <dir>] [--target gemini-web|aistudio] [--mode edit|agent|read_only]\n\
              [--resume <conv_id|last>] [--worktree] [--output-format text|json|stream-json]\n\
          gcb-host agent sessions [--cwd <dir>] [--json]\n\
          gcb-host agent status [--json]\n\
          gcb-host agent cancel <task_id|conv_id>"
    );
}
