use gcb_host::mcp_server::stdio_proxy::{parse_mcp_stdio_cli_args, run_mcp_stdio_proxy};
use gcb_host::rpc::HostServer;
use gcb_host::setup::{
    detect_installed_agents, run_setup_doctor_with_options, run_setup_register,
    run_setup_unregister, try_handle_v8_agent_cli, DoctorOptions, RegisterOptions,
};
use gcb_host::transport::{
    decode_rpc_request, read_raw_frame, write_outbound_frame, OutboundNativeFrame, RpcResponse,
};
use gcb_host::{enforce_log_retention, resolve_default_data_dir};
use std::io::{self, IsTerminal, Write};
use std::path::PathBuf;
use tokio::sync::mpsc;
use tokio::task::JoinSet;
use tracing::{error, info};

fn prompt_interactive_agent_connect(home_dir: Option<&std::path::Path>) -> Option<String> {
    if !io::stdin().is_terminal() {
        return None;
    }
    let detected = detect_installed_agents(home_dir);
    let candidates: Vec<_> = detected
        .into_iter()
        .filter(|a| a.detected && !a.configured)
        .collect();
    if candidates.is_empty() {
        return None;
    }
    let names: Vec<String> = candidates
        .iter()
        .map(|a| format!("{} ({})", a.display_name, a.agent))
        .collect();
    eprint!(
        "Detected unconfigured local coding agents: {}.\nConnect gcb-dock MCP for all of them now? [Y/n] ",
        names.join(", ")
    );
    let _ = io::stderr().flush();
    let mut line = String::new();
    if io::stdin().read_line(&mut line).is_err() {
        return None;
    }
    let ans = line.trim().to_ascii_lowercase();
    if ans.is_empty() || ans == "y" || ans == "yes" {
        let targets: Vec<String> = candidates.into_iter().map(|a| a.agent).collect();
        Some(targets.join(","))
    } else {
        None
    }
}

fn try_handle_setup_cli(args: &[String]) -> Option<i32> {
    if let Some(v8_code) = try_handle_v8_agent_cli(args) {
        return Some(v8_code);
    }

    let sub = args.get(1)?.as_str();
    if !matches!(sub, "register" | "unregister" | "doctor") {
        return None;
    }

    let default_dir = resolve_default_data_dir();
    let mut install_dir = default_dir.clone();
    let mut data_dir = default_dir;
    let mut extension_id = String::new();
    let mut host_exe_path: Option<PathBuf> = None;
    let mut home_dir: Option<PathBuf> = None;
    let mut initial_workspace: Option<PathBuf> = None;
    let mut allow_send = true;
    let mut purge_data = false;
    let mut fix = false;
    let mut interactive = false;
    let mut connect_agents: Option<String> = None;

    let mut i = 2;
    while i < args.len() {
        match args[i].as_str() {
            "--extension-id" if i + 1 < args.len() => {
                extension_id = args[i + 1].clone();
                i += 2;
            }
            "--install-dir" if i + 1 < args.len() => {
                install_dir = PathBuf::from(&args[i + 1]);
                i += 2;
            }
            "--data-dir" if i + 1 < args.len() => {
                data_dir = PathBuf::from(&args[i + 1]);
                i += 2;
            }
            "--host-exe" if i + 1 < args.len() => {
                host_exe_path = Some(PathBuf::from(&args[i + 1]));
                i += 2;
            }
            "--home-dir" if i + 1 < args.len() => {
                home_dir = Some(PathBuf::from(&args[i + 1]));
                i += 2;
            }
            "--workspace" if i + 1 < args.len() => {
                initial_workspace = Some(PathBuf::from(&args[i + 1]));
                i += 2;
            }
            "--agent" | "--connect-agent" if i + 1 < args.len() => {
                connect_agents = Some(args[i + 1].clone());
                i += 2;
            }
            "--connect-agents" => {
                connect_agents = Some("auto".to_string());
                i += 1;
            }
            "--fix" => {
                fix = true;
                i += 1;
            }
            "--interactive" | "-i" => {
                interactive = true;
                i += 1;
            }
            "--no-cloud-consent" => {
                allow_send = false;
                i += 1;
            }
            "--purge" => {
                purge_data = true;
                i += 1;
            }
            _ => {
                i += 1;
            }
        }
    }

    match sub {
        "register" => match run_setup_register(RegisterOptions {
            extension_id,
            install_dir,
            data_dir,
            host_exe_path,
            initial_workspace,
            allow_send_to_gemini: allow_send,
        }) {
            Ok(report) => {
                println!("{}", serde_json::to_string_pretty(&report).unwrap_or_default());
                Some(0)
            }
            Err(err) => {
                eprintln!("{err}");
                Some(1)
            }
        },
        "unregister" => match run_setup_unregister(&install_dir, &data_dir, purge_data) {
            Ok(val) => {
                println!("{}", serde_json::to_string_pretty(&val).unwrap_or_default());
                Some(0)
            }
            Err(err) => {
                eprintln!("{err}");
                Some(1)
            }
        },
        "doctor" => {
            if interactive && connect_agents.is_none() {
                connect_agents = prompt_interactive_agent_connect(home_dir.as_deref());
            }
            let report = run_setup_doctor_with_options(DoctorOptions {
                install_dir,
                data_dir,
                home_override: home_dir,
                host_exe_path,
                extension_id,
                fix,
                connect_agents,
            });
            let healthy = report.doctor.healthy;
            println!("{}", serde_json::to_string_pretty(&report).unwrap_or_default());
            Some(if healthy { 0 } else { 2 })
        }
        _ => None,
    }
}

fn is_native_messaging_invocation(args: &[String]) -> bool {
    if args.get(1).map(String::as_str) == Some("native-host") {
        return true;
    }
    args.iter().skip(1).any(|arg| {
        arg.starts_with("chrome-extension://") || arg.starts_with("--parent-window=")
    })
}

fn print_cli_help() {
    println!(
        "Gemini Coding Bridge (gcb-host v{})\n\n\
        Unified single-binary Host & Setup tool:\n\
          gcb-host                         Default interactive Setup (Windows GUI / Unix all-in-one install)\n\
          gcb-host install [--version <vX.Y.Z|latest>] [--local-dir <dir> | --zip <local.zip>] [--agent <auto|all|...>] [--open-dir] [--json]\n\
              All-in-one setup: deploys gcb-host, downloads & SHA-256 verifies the official Chrome\n\
              extension into <install-dir>/extension (or syncs a local debug dir), and auto-binds Native Messaging.\n\
          gcb-host download-extension [--version <vX.Y.Z|latest>] [--local-dir <dir> | --zip <local.zip>] [--extension-dir <dir>] [--open-dir] [--json]\n\
              Download (with SHA-256 verification), sync a local unpacked extension dir, or extract a local zip.\n\
          gcb-host register [--extension-id <32-char-id>] [--workspace <dir>]\n\
          gcb-host unregister [--purge]\n\
          gcb-host doctor [--fix] [--connect-agents]\n\
          gcb-host install-agent [antigravity|cursor|codex|claude|auto|all] [--chrome-user-data-dir <dir>] [--chrome-profile <name>] [--dry-run]\n\
          gcb-host init-profile [--profile-dir <dir>] [--bind-agent <auto|all|...>] [--desktop-shortcut]\n\
          gcb-host init-flow-studio [--drive-dir <path>] [--downloads-dir <path>] [--check] [--dry-run]\n\
          gcb-host authorize-dir <path> [--allow-subdirectories|--no-subdirectories]\n\
          gcb-host resolve-workspace --dir <path>\n\
          gcb-host doctor-agent [--fix] [--connect-agents]\n\
          gcb-host mcp-stdio [--workspace <dir>] [--default-target gemini-web|aistudio]\n\
          gcb-host acp [--target gemini-web|aistudio|auto] [--mode edit|agent|ask]\n\
              ACP JSON-RPC 2.0 stdio adapter (for Orca, Zed, JetBrains, etc.)\n\
          gcb-host exec \"<prompt>\" [--cwd <dir>] [--target gemini-web|aistudio] [--resume <conv_id|last>] [--output-format text|json|stream-json]\n\
          gcb-host agent [exec|sessions|status|cancel|acp] ...\n\
          gcb-host native-host             Force Chrome Native Messaging stdio host mode\n\
          gcb-host --gui | --auto-setup | --no-auto-setup    Launch Windows Setup GUI (no auto-download by default; pass --auto-setup to auto-download) / Unix install\n",
        gcb_host::rpc::HOST_VERSION
    );
}

fn start_native_messaging_runtime() {
    let rt = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .expect("Failed building Tokio runtime");
    rt.block_on(run_native_messaging_host());
}

fn main() {
    let raw_args: Vec<String> = std::env::args().collect();

    // 1. Chrome Native Messaging (chrome-extension://..., --parent-window=...) or explicit `native-host`
    if is_native_messaging_invocation(&raw_args) {
        start_native_messaging_runtime();
        return;
    }

    // Optional backwards-compatible `gcb-host setup [...]` alias
    let explicit_setup_sub = raw_args.get(1).map(String::as_str) == Some("setup");
    let cli_args: Vec<String> = if explicit_setup_sub {
        let mut shifted = Vec::with_capacity(raw_args.len().saturating_sub(1));
        if let Some(first) = raw_args.first() {
            shifted.push(first.clone());
        }
        shifted.extend(raw_args.iter().skip(2).cloned());
        shifted
    } else {
        raw_args
    };

    if matches!(
        cli_args.get(1).map(String::as_str),
        Some("--version" | "-V" | "version")
    ) {
        println!("gcb-host {}", gcb_host::rpc::HOST_VERSION);
        return;
    }

    if matches!(
        cli_args.get(1).map(String::as_str),
        Some("--help" | "-h" | "help")
    ) {
        print_cli_help();
        return;
    }

    // V8 lightweight stdio MCP proxy mode (`gcb-host mcp-stdio [--workspace <dir>] [--default-target gemini-web|aistudio]`)
    if cli_args.get(1).map(String::as_str) == Some("mcp-stdio") {
        let opts = parse_mcp_stdio_cli_args(&cli_args[2..]);
        if let Err(err) = run_mcp_stdio_proxy(opts) {
            eprintln!("gcb-host mcp-stdio failed: {err}");
            std::process::exit(1);
        }
        return;
    }

    // ACP JSON-RPC 2.0 stdio adapter (`gcb-host acp ...` or `gcb-host --acp ...`)
    if cli_args.get(1).map(String::as_str) == Some("acp") {
        let opts = gcb_host::agent_cli::acp::parse_acp_cli_args(&cli_args[2..]);
        if let Err(err) = gcb_host::agent_cli::acp::run_acp_stdio(opts) {
            eprintln!("gcb-host acp failed: {err}");
            std::process::exit(1);
        }
        return;
    }
    if cli_args.iter().skip(1).any(|a| a == "--acp") {
        let opts = gcb_host::agent_cli::acp::parse_acp_cli_args(&cli_args[1..]);
        if let Err(err) = gcb_host::agent_cli::acp::run_acp_stdio(opts) {
            eprintln!("gcb-host acp failed: {err}");
            std::process::exit(1);
        }
        return;
    }

    // Headless Agent CLI (`gcb-host exec ...` / `gcb-host agent ...`)
    if cli_args.get(1).map(String::as_str) == Some("exec") {
        std::process::exit(gcb_host::agent_cli::exec::run_exec_subcommand(&cli_args[2..]));
    }
    if cli_args.get(1).map(String::as_str) == Some("agent") {
        std::process::exit(gcb_host::agent_cli::exec::run_agent_cli(&cli_args[2..]));
    }

    if let Some(exit_code) = try_handle_setup_cli(&cli_args) {
        std::process::exit(exit_code);
    }

    // Explicit GUI / auto-setup flags (work even when launched detached by installer/shortcut)
    if cli_args.len() > 1
        && cli_args
            .iter()
            .skip(1)
            .all(|a| matches!(a.as_str(), "--gui" | "--auto-setup" | "--no-auto-setup"))
    {
        #[cfg(windows)]
        {
            let auto_setup = cli_args.iter().any(|a| a == "--auto-setup")
                && !cli_args.iter().any(|a| a == "--no-auto-setup");
            gcb_host::setup_gui::run(auto_setup);
            return;
        }
        #[cfg(not(windows))]
        {
            let install_args = vec![
                cli_args
                    .first()
                    .cloned()
                    .unwrap_or_else(|| "gcb-host".to_string()),
                "install".to_string(),
            ];
            if let Some(exit_code) = try_handle_setup_cli(&install_args) {
                std::process::exit(exit_code);
            }
            return;
        }
    }

    // Default behavior with no subcommand:
    // - Interactive launch (double-click in Explorer/Finder or running `gcb-host` / `gcb-setup` in a terminal)
    //   enters Setup directly (Windows Setup GUI without auto-downloading extension zip; user chooses online
    //   download or local extension directory explicitly; Unix all-in-one install).
    // - Non-interactive piped stdio (tests / headless Native Messaging callers) runs Native Host.
    if cli_args.len() == 1 {
        let interactive =
            explicit_setup_sub || io::stdin().is_terminal() || io::stdout().is_terminal();
        if interactive {
            #[cfg(windows)]
            {
                gcb_host::setup_gui::run(false);
                return;
            }
            #[cfg(not(windows))]
            {
                let install_args = vec![
                    cli_args
                        .first()
                        .cloned()
                        .unwrap_or_else(|| "gcb-host".to_string()),
                    "install".to_string(),
                ];
                if let Some(exit_code) = try_handle_setup_cli(&install_args) {
                    std::process::exit(exit_code);
                }
                return;
            }
        }
        start_native_messaging_runtime();
        return;
    }

    #[cfg(not(windows))]
    {
        // Allow `gcb-host setup --open-dir ...` flag passthrough on Unix
        if explicit_setup_sub
            && cli_args
                .get(1)
                .map(|a| a.starts_with('-'))
                .unwrap_or(false)
        {
            let mut install_args = Vec::with_capacity(cli_args.len() + 1);
            install_args.push(
                cli_args
                    .first()
                    .cloned()
                    .unwrap_or_else(|| "gcb-host".to_string()),
            );
            install_args.push("install".to_string());
            install_args.extend(cli_args.iter().skip(1).cloned());
            if let Some(exit_code) = try_handle_setup_cli(&install_args) {
                std::process::exit(exit_code);
            }
        }
    }

    eprintln!(
        "Unknown gcb-host command: '{}'. Run `gcb-host --help` for usage.",
        cli_args.get(1).map(String::as_str).unwrap_or("")
    );
    std::process::exit(1);
}

async fn run_native_messaging_host() {
    tracing_subscriber::fmt()
        .with_writer(std::io::stderr)
        .with_ansi(false)
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("info")),
        )
        .init();

    let data_dir = resolve_default_data_dir();
    let log_dir = data_dir.join("logs");
    let _ = std::fs::create_dir_all(&log_dir);
    enforce_log_retention(&log_dir);

    let server = match HostServer::new(data_dir) {
        Ok(s) => s,
        Err(err) => {
            error!("Failed initializing HostServer: {err}");
            std::process::exit(1);
        }
    };

    let mut stdin = tokio::io::stdin();
    let mut stdout = tokio::io::stdout();
    let (out_tx, mut out_rx) = mpsc::unbounded_channel::<OutboundNativeFrame>();

    server.attach_outbound_sender(out_tx.clone());
    // Start local 127.0.0.1 loopback /mcp + ~/.gcb/daemon.json unless explicitly disabled via GCB_DISABLE_AUTO_DOCK_DAEMON=1
    if std::env::var("GCB_DISABLE_AUTO_DOCK_DAEMON").as_deref() != Ok("1") {
        server.ensure_loopback_mcp_started().await;
    }

    let sel_ovr = gcb_host::selector_overrides::load_selector_overrides_snapshot(None);
    if sel_ovr.exists {
        if sel_ovr.valid {
            info!("Loaded local selector overrides from {}", sel_ovr.path);
        } else {
            error!(
                "Ignoring malformed selector overrides at {}: {}",
                sel_ovr.path,
                sel_ovr.error.as_deref().unwrap_or("unknown error")
            );
        }
    }

    info!("gcb-host started (V8 bidirectional stdio native messaging + loopback Dock daemon)");

    let writer_handle = tokio::spawn(async move {
        while let Some(frame) = out_rx.recv().await {
            if let Err(write_err) = write_outbound_frame(&mut stdout, &frame).await {
                error!("Fatal stdout frame write failure: {write_err}");
                break;
            }
        }
    });

    let mut inflight = JoinSet::new();

    loop {
        match read_raw_frame(&mut stdin).await {
            Ok(Some(raw_bytes)) => match decode_rpc_request(&raw_bytes) {
                Ok(req) => {
                    let srv = server.clone();
                    let tx = out_tx.clone();
                    inflight.spawn(async move {
                        let response = srv.handle_request(req).await;
                        let _ = tx.send(OutboundNativeFrame::Response(response));
                    });
                }
                Err(err) => {
                    let _ = out_tx.send(OutboundNativeFrame::Response(RpcResponse::failure(
                        "invalid",
                        err,
                    )));
                }
            },
            Ok(None) => {
                info!("Native Messaging stdin closed (EOF); draining inflight & shutting down active jobs");
                break;
            }
            Err(frame_err) => {
                error!("Framing violation on stdin: {frame_err}");
                let _ = out_tx.send(OutboundNativeFrame::Response(RpcResponse::failure(
                    "frame-error",
                    frame_err,
                )));
                break;
            }
        }
    }

    while inflight.join_next().await.is_some() {}
    server.detach_outbound_sender();
    drop(out_tx);
    let _ = writer_handle.await;
    server.shutdown().await;
}
