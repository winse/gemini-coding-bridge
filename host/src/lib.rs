pub mod error;
pub mod filesystem;
pub mod jobs;
pub mod journal;
pub mod policy;
pub mod rpc;
pub mod transport;
pub mod workspace;

use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

pub const LOG_RETENTION_MAX_AGE: Duration = Duration::from_secs(7 * 24 * 3600); // 7 days per SPEC 9.2
pub const LOG_RETENTION_MAX_BYTES: u64 = 100 * 1024 * 1024; // 100 MiB per SPEC 9.2

pub fn resolve_default_data_dir() -> PathBuf {
    if let Ok(override_dir) = std::env::var("GCB_DATA_DIR") {
        if !override_dir.trim().is_empty() {
            return PathBuf::from(override_dir);
        }
    }
    #[cfg(windows)]
    {
        if let Ok(local_app_data) = std::env::var("LOCALAPPDATA") {
            return PathBuf::from(local_app_data).join("GeminiCodingBridge");
        }
    }
    if let Ok(home) = std::env::var("HOME") {
        return PathBuf::from(home).join(".local/share/gemini-coding-bridge");
    }
    std::env::temp_dir().join("gemini-coding-bridge")
}

/// Enforces SPEC 9.2 retention policy (7 days or 100 MiB cap) on local log directory.
pub fn enforce_log_retention(log_dir: &Path) {
    let Ok(entries) = fs::read_dir(log_dir) else {
        return;
    };
    let now = SystemTime::now();
    let mut survivors: Vec<(PathBuf, SystemTime, u64)> = Vec::new();

    for entry in entries.flatten() {
        let path = entry.path();
        let Ok(meta) = entry.metadata() else {
            continue;
        };
        if !meta.is_file() {
            continue;
        }
        let modified = meta.modified().unwrap_or(now);
        if let Ok(age) = now.duration_since(modified) {
            if age > LOG_RETENTION_MAX_AGE {
                let _ = fs::remove_file(&path);
                continue;
            }
        }
        survivors.push((path, modified, meta.len()));
    }

    // Oldest first if total exceeds 100 MiB
    survivors.sort_by_key(|(_, mtime, _)| *mtime);
    let mut total_bytes: u64 = survivors.iter().map(|(_, _, len)| *len).sum();
    for (path, _, len) in survivors {
        if total_bytes <= LOG_RETENTION_MAX_BYTES {
            break;
        }
        if fs::remove_file(&path).is_ok() {
            total_bytes = total_bytes.saturating_sub(len);
        }
    }
}
