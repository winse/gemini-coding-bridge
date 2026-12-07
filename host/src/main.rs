use gcb_host::rpc::HostServer;
use gcb_host::transport::{
    decode_rpc_request, read_raw_frame, write_response_frame, RpcResponse,
};
use gcb_host::{enforce_log_retention, resolve_default_data_dir};
use tracing::{error, info};

#[tokio::main]
async fn main() {
    // CRITICAL (SPEC 9.1): stdout is strictly reserved for length-prefixed Native Messaging frames.
    // All diagnostic logs go exclusively to stderr.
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

    let mut server = match HostServer::new(data_dir) {
        Ok(s) => s,
        Err(err) => {
            error!("Failed initializing HostServer: {err}");
            std::process::exit(1);
        }
    };

    info!("gcb-host started (stdio native messaging mode, zero listening ports)");

    let mut stdin = tokio::io::stdin();
    let mut stdout = tokio::io::stdout();

    loop {
        match read_raw_frame(&mut stdin).await {
            Ok(Some(raw_bytes)) => {
                let response = match decode_rpc_request(&raw_bytes) {
                    Ok(req) => server.handle_request(req).await,
                    Err(err) => RpcResponse::failure("invalid", err),
                };
                if let Err(write_err) = write_response_frame(&mut stdout, &response).await {
                    error!("Fatal stdout frame write failure: {write_err}");
                    break;
                }
            }
            Ok(None) => {
                info!("Native Messaging stdin closed (EOF); shutting down active jobs");
                break;
            }
            Err(frame_err) => {
                error!("Framing violation on stdin: {frame_err}");
                let resp = RpcResponse::failure("frame-error", frame_err);
                let _ = write_response_frame(&mut stdout, &resp).await;
                break;
            }
        }
    }

    server.shutdown().await;
}
