pub mod edit;
pub mod index;
pub mod read;
pub mod safe_path;
pub mod suggest;

use sha2::{Digest, Sha256};
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

pub fn compute_sha256_prefixed(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    format!("sha256:{}", hex::encode(hasher.finalize()))
}

/// Cross-process OS kernel-enforced exclusive advisory file lock.
///
/// - On Windows: opens `<lock_path>` with `share_mode(0)` (exclusive kernel handle; automatically
///   released by the OS kernel if the process exits or crashes).
/// - On Unix: opens `<lock_path>` and acquires `flock(LOCK_EX | LOCK_NB)` (automatically released
///   when the file descriptor closes on drop or process termination).
pub struct CrossProcessFileLock {
    #[allow(dead_code)]
    file: fs::File,
    #[allow(dead_code)]
    path: PathBuf,
}

impl CrossProcessFileLock {
    pub fn acquire(lock_path: &Path, timeout: Duration) -> io::Result<Self> {
        if let Some(parent) = lock_path.parent().filter(|p| !p.as_os_str().is_empty()) {
            fs::create_dir_all(parent)?;
        }
        let deadline = Instant::now() + timeout;
        let mut delay_ms = 5u64;
        loop {
            match Self::try_acquire_once(lock_path) {
                Ok(guard) => return Ok(guard),
                Err(err) if Self::is_contended(&err) && Instant::now() < deadline => {
                    std::thread::sleep(Duration::from_millis(delay_ms));
                    delay_ms = (delay_ms * 2).min(80);
                }
                Err(err) => return Err(err),
            }
        }
    }

    #[cfg(windows)]
    fn try_acquire_once(lock_path: &Path) -> io::Result<Self> {
        use std::os::windows::fs::OpenOptionsExt;
        let file = fs::OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .share_mode(0)
            .open(lock_path)?;
        Ok(Self {
            file,
            path: lock_path.to_path_buf(),
        })
    }

    #[cfg(unix)]
    fn try_acquire_once(lock_path: &Path) -> io::Result<Self> {
        use std::os::unix::io::AsRawFd;
        let file = fs::OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(lock_path)?;
        let rc = unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) };
        if rc != 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(Self {
            file,
            path: lock_path.to_path_buf(),
        })
    }

    fn is_contended(err: &io::Error) -> bool {
        if matches!(
            err.kind(),
            io::ErrorKind::WouldBlock | io::ErrorKind::PermissionDenied
        ) {
            return true;
        }
        #[cfg(windows)]
        {
            if matches!(err.raw_os_error(), Some(5) | Some(32) | Some(33)) {
                return true;
            }
        }
        #[cfg(unix)]
        {
            if matches!(
                err.raw_os_error(),
                Some(libc::EWOULDBLOCK) | Some(libc::EACCES)
            ) {
                return true;
            }
        }
        false
    }
}

/// Restricts a directory to owner-only access (`0700` on Unix; current user SID protected DACL on Windows).
pub fn restrict_owner_only_dir(path: &Path) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o700));
    }
    #[cfg(windows)]
    {
        let _ = apply_windows_owner_only_dacl(path, true);
    }
}

/// Restricts a sensitive state/token file to owner-only access (`0600` on Unix; current user SID protected DACL on Windows).
pub fn restrict_owner_only_file(path: &Path) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o600));
    }
    #[cfg(windows)]
    {
        let _ = apply_windows_owner_only_dacl(path, false);
    }
}

#[cfg(windows)]
fn apply_windows_owner_only_dacl(path: &Path, is_dir: bool) -> bool {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Foundation::{CloseHandle, HANDLE};
    use windows_sys::Win32::Security::{
        AddAccessAllowedAceEx, GetLengthSid, GetTokenInformation, InitializeAcl,
        InitializeSecurityDescriptor, SetFileSecurityW, SetSecurityDescriptorDacl, TokenUser, ACL,
        ACL_REVISION, CONTAINER_INHERIT_ACE, DACL_SECURITY_INFORMATION, OBJECT_INHERIT_ACE,
        PROTECTED_DACL_SECURITY_INFORMATION, SECURITY_DESCRIPTOR, TOKEN_QUERY, TOKEN_USER,
    };
    use windows_sys::Win32::Storage::FileSystem::FILE_ALL_ACCESS;
    use windows_sys::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

    const SECURITY_DESCRIPTOR_REVISION: u32 = 1;

    unsafe {
        let mut token: HANDLE = std::ptr::null_mut();
        if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) == 0 || token.is_null() {
            return false;
        }
        let mut needed: u32 = 0;
        let _ = GetTokenInformation(token, TokenUser, std::ptr::null_mut(), 0, &mut needed);
        if needed == 0 {
            CloseHandle(token);
            return false;
        }
        let mut user_buf = vec![0u8; needed as usize];
        let ok_info = GetTokenInformation(
            token,
            TokenUser,
            user_buf.as_mut_ptr() as *mut _,
            needed,
            &mut needed,
        );
        CloseHandle(token);
        if ok_info == 0 {
            return false;
        }

        let token_user = &*(user_buf.as_ptr() as *const TOKEN_USER);
        let user_sid = token_user.User.Sid;
        if user_sid.is_null() {
            return false;
        }
        let sid_len = GetLengthSid(user_sid);
        if sid_len == 0 {
            return false;
        }

        let acl_size = (std::mem::size_of::<ACL>() as u32) + sid_len + 32;
        let mut acl_buf = vec![0u64; ((acl_size as usize) + 7) / 8];
        let acl_ptr = acl_buf.as_mut_ptr() as *mut ACL;
        if InitializeAcl(acl_ptr, (acl_buf.len() * 8) as u32, ACL_REVISION) == 0 {
            return false;
        }
        let ace_flags = if is_dir {
            OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE
        } else {
            0
        };
        if AddAccessAllowedAceEx(acl_ptr, ACL_REVISION, ace_flags, FILE_ALL_ACCESS, user_sid) == 0
        {
            return false;
        }

        let mut sd: SECURITY_DESCRIPTOR = std::mem::zeroed();
        if InitializeSecurityDescriptor(
            &mut sd as *mut _ as *mut _,
            SECURITY_DESCRIPTOR_REVISION,
        ) == 0
        {
            return false;
        }
        if SetSecurityDescriptorDacl(&mut sd as *mut _ as *mut _, 1, acl_ptr, 0) == 0 {
            return false;
        }

        let mut wide: Vec<u16> = path.as_os_str().encode_wide().collect();
        wide.push(0);
        SetFileSecurityW(
            wide.as_ptr(),
            DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
            &mut sd as *mut _ as *mut _,
        ) != 0
    }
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
    use std::sync::{Arc, Barrier};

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
                    .write(true)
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

    #[test]
    fn cross_process_file_lock_serializes_concurrent_acquirers_and_owner_only_acl_allows_owner_rw() {
        let dir = tempfile::tempdir().expect("tempdir");
        let secured_dir = dir.path().join("secure_state");
        std::fs::create_dir_all(&secured_dir).expect("mkdir");
        restrict_owner_only_dir(&secured_dir);

        let token_file = secured_dir.join("daemon.json");
        std::fs::write(&token_file, b"{\"token\":\"secret\"}").expect("write");
        restrict_owner_only_file(&token_file);
        assert_eq!(
            std::fs::read_to_string(&token_file).expect("owner can still read"),
            "{\"token\":\"secret\"}"
        );

        let lock_path = secured_dir.join("state.lock");
        let guard1 = CrossProcessFileLock::acquire(&lock_path, Duration::from_millis(200))
            .expect("first lock succeeds");
        // Second immediate acquire with short timeout must time out while guard1 is held
        let second = CrossProcessFileLock::acquire(&lock_path, Duration::from_millis(25));
        assert!(second.is_err(), "second lock must block while first is held");

        // Parallel thread waits and succeeds once guard1 drops
        let barrier = Arc::new(Barrier::new(2));
        let b2 = Arc::clone(&barrier);
        let lp2 = lock_path.clone();
        let waiter = std::thread::spawn(move || {
            b2.wait();
            CrossProcessFileLock::acquire(&lp2, Duration::from_secs(2)).is_ok()
        });
        barrier.wait();
        std::thread::sleep(Duration::from_millis(30));
        drop(guard1);
        assert!(waiter.join().expect("join waiter"));
    }
}
