pub mod edit;
pub mod index;
pub mod read;
pub mod safe_path;
pub mod suggest;

use sha2::{Digest, Sha256};

pub fn compute_sha256_prefixed(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    format!("sha256:{}", hex::encode(hasher.finalize()))
}

/// Atomically persists a `NamedTempFile` over `target`.
///
/// On Windows, `MoveFileExW(..., MOVEFILE_REPLACE_EXISTING)` can transiently fail with
/// `ERROR_ACCESS_DENIED` (os error 5) or `ERROR_SHARING_VIOLATION` (os error 32) when
/// Windows Defender, Search Indexer, or a just-finished `git worktree` command briefly
/// holds a handle on `target`. Retrying with short bounded backoff prevents flaky failures.
pub fn persist_temp_file_atomic(
    temp: tempfile::NamedTempFile,
    target: &std::path::Path,
) -> Result<std::fs::File, tempfile::PersistError> {
    #[cfg(not(windows))]
    {
        temp.persist(target)
    }
    #[cfg(windows)]
    {
        const RETRY_DELAYS_MS: [u64; 7] = [15, 30, 60, 120, 250, 500, 1000];
        let mut current = temp;
        for delay_ms in RETRY_DELAYS_MS {
            match current.persist(target) {
                Ok(file) => return Ok(file),
                Err(err) if is_transient_windows_persist_error(&err.error) => {
                    current = err.file;
                    std::thread::sleep(std::time::Duration::from_millis(delay_ms));
                }
                Err(err) => return Err(err),
            }
        }
        current.persist(target)
    }
}

#[cfg(windows)]
fn is_transient_windows_persist_error(err: &std::io::Error) -> bool {
    matches!(err.kind(), std::io::ErrorKind::PermissionDenied)
        || matches!(err.raw_os_error(), Some(5) | Some(32) | Some(33))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    #[test]
    fn persist_temp_file_atomic_replaces_existing_file_even_after_transient_lock() {
        let dir = tempfile::tempdir().expect("tempdir");
        let target = dir.path().join("lib.rs");
        std::fs::write(&target, b"old content\n").expect("seed target");

        #[cfg(windows)]
        let locker = {
            let lock_path = target.clone();
            let (tx, rx) = std::sync::mpsc::channel();
            let handle = std::thread::spawn(move || {
                // Hold a brief shared-read handle without FILE_SHARE_DELETE to simulate
                // Windows Defender / Git index scanning right before atomic replacement.
                use std::os::windows::fs::OpenOptionsExt;
                let _f = std::fs::OpenOptions::new()
                    .read(true)
                    .share_mode(1) // FILE_SHARE_READ only (blocks rename/replace briefly)
                    .open(&lock_path)
                    .expect("open lock handle");
                let _ = tx.send(());
                std::thread::sleep(std::time::Duration::from_millis(50));
            });
            rx.recv().expect("lock acquired");
            handle
        };

        let mut tmp = tempfile::NamedTempFile::new_in(dir.path()).expect("temp");
        tmp.write_all(b"new content\n").expect("write");
        persist_temp_file_atomic(tmp, &target).expect("atomic persist should succeed");

        #[cfg(windows)]
        locker.join().expect("locker join");

        assert_eq!(std::fs::read(&target).expect("read back"), b"new content\n");
    }
}
