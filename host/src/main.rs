use gcb_host::rpc::HostServer;
use gcb_host::setup::{
    run_setup_doctor, run_setup_register, run_setup_unregister, RegisterOptions,
};
use gcb_host::transport::{
    decode_rpc_request, read_raw_frame, write_response_frame, RpcResponse,
};
use gcb_host::{enforce_log_retention, resolve_default_data_dir};
use std::path::PathBuf;
use tokio::sync::mpsc;
use tokio::task::JoinSet;
use tracing::{error, info};

fn try_handle_setup_cli(args: &[String]) -> Option<i32> {
    let sub = args.get(1)?.as_str();
    if !matches!(sub, "register" | "unregister" | "doctor") {
        return None;
    }

    let default_dir = resolve_default_data_dir();
    let mut install_dir = default_dir.clone();
    let mut data_dir = default_dir;
    let mut extension_id = String::new();
    let mut host_exe_path: Option<PathBuf> = None;
    let mut initial_workspace: Option<PathBuf> = None;
    let mut allow_send = true;
    let mut purge_data = false;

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
            "--workspace" if i + 1 < args.len() => {
                initial_workspace = Some(PathBuf::from(&args[i + 1]));
                i += 2;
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
            let report = run_setup_doctor(&install_dir, &data_dir);
            println!("{}", serde_json::to_string_pretty(&report).unwrap_or_default());
            Some(if report.healthy { 0 } else { 2 })
        }
        _ => None,
    }
}

#[tokio::main]
async fn main() {
    let cli_args: Vec<String> = std::env::args().collect();
    if let Some(exit_code) = try_handle_setup_cli(&cli_args) {
        std::process::exit(exit_code);
    }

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

    info!("gcb-host started (V3 multiplexed stdio native messaging mode, zero listening ports)");

    let mut stdin = tokio::io::stdin();
    let mut stdout = tokio::io::stdout();
    let (resp_tx, mut resp_rx) = mpsc::unbounded_channel::<RpcResponse>();

    let writer_handle = tokio::spawn(async move {
        while let Some(response) = resp_rx.recv().await {
            if let Err(write_err) = write_response_frame(&mut stdout, &response).await {
                error!("Fatal stdout frame write failure: {write_err}");
                break;
            }
        }
    });

    let mut inflight = JoinSet::new();

    loop {
        match read_raw_frame(&mut stdin).await {
            Ok(Some(raw_bytes)) => {
                match decode_rpc_request(&raw_bytes) {
                    Ok(req) => {
                        let srv = server.clone();
                        let tx = resp_tx.clone();
                        inflight.spawn(async move {
                            let response = srv.handle_request(req).await;
                            let _ = tx.send(response);
                        });
                    }
                    Err(err) => {
                        let _ = resp_tx.send(RpcResponse::failure("invalid", err));
                    }
                }
            }
            Ok(None) => {
                info!("Native Messaging stdin closed (EOF); draining inflight & shutting down active jobs");
                break;
            }
            Err(frame_err) => {
                error!("Framing violation on stdin: {frame_err}");
                let _ = resp_tx.send(RpcResponse::failure("frame-error", frame_err));
                break;
            }
        }
    }

    while inflight.join_next().await.is_some() {}
    drop(resp_tx);
    let _ = writer_handle.await;
    server.shutdown().await;
}
