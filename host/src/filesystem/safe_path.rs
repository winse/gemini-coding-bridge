use crate::error::{HostError, HostResult};
use crate::policy::is_sensitive_relative_path;
use std::fs;
use std::path::{Component, Path, PathBuf};

const WINDOWS_RESERVED_NAMES: &[&str] = &[
    "con", "prn", "aux", "nul", "com1", "com2", "com3", "com4", "com5", "com6", "com7", "com8",
    "com9", "lpt1", "lpt2", "lpt3", "lpt4", "lpt5", "lpt6", "lpt7", "lpt8", "lpt9",
];

#[derive(Debug, Clone)]
pub struct ResolvedWorkspacePath {
    pub relative: String,
    pub absolute: PathBuf,
}

/// Validates a relative path from AI/RPC against traversal, UNC, ADS, reserved names,
/// sensitive file policy, and symlink/reparse-point escapes.
pub fn resolve_workspace_path(
    canonical_root: &Path,
    raw_rel: &str,
    allow_root_dot: bool,
    for_write: bool,
    enforce_sensitive_policy: bool,
) -> HostResult<ResolvedWorkspacePath> {
    if raw_rel.is_empty() {
        return Err(HostError::invalid_path("Path cannot be empty"));
    }
    if raw_rel.contains('\0') {
        return Err(HostError::invalid_path("Path contains null byte"));
    }

    if raw_rel == "." {
        if allow_root_dot && !for_write {
            return Ok(ResolvedWorkspacePath {
                relative: ".".to_string(),
                absolute: canonical_root.to_path_buf(),
            });
        }
        return Err(HostError::invalid_path("Root '.' is not valid for file operation"));
    }

    if raw_rel.starts_with('/')
        || raw_rel.starts_with('\\')
        || raw_rel.contains(':')
        || raw_rel.starts_with("\\\\")
        || raw_rel.starts_with("//")
    {
        return Err(HostError::invalid_path(format!(
            "Absolute, drive-qualified, UNC, or ADS path rejected: '{raw_rel}'"
        )));
    }

    let normalized_slashes = raw_rel.replace('\\', "/");
    if normalized_slashes.ends_with('/') && for_write {
        return Err(HostError::invalid_path("File write target cannot be a directory"));
    }

    let mut clean_segments: Vec<&str> = Vec::new();
    for seg in normalized_slashes.split('/') {
        if seg.is_empty() || seg == "." || seg == ".." {
            return Err(HostError::invalid_path(format!(
                "Invalid or traversal path segment in '{raw_rel}'"
            )));
        }
        let trimmed = seg.trim_end_matches(['.', ' ']);
        if trimmed.is_empty() {
            return Err(HostError::invalid_path("Invalid trailing dots/spaces in path segment"));
        }
        let stem_lower = trimmed
            .split('.')
            .next()
            .unwrap_or("")
            .to_ascii_lowercase();
        if WINDOWS_RESERVED_NAMES.contains(&stem_lower.as_str()) {
            return Err(HostError::invalid_path(format!(
                "Reserved Windows device name rejected in '{raw_rel}'"
            )));
        }
        clean_segments.push(seg);
    }

    let clean_rel_str = clean_segments.join("/");
    let rel_path = Path::new(&clean_rel_str);

    for comp in rel_path.components() {
        if !matches!(comp, Component::Normal(_)) {
            return Err(HostError::invalid_path(format!(
                "Non-normal path component rejected: '{raw_rel}'"
            )));
        }
    }

    if enforce_sensitive_policy && is_sensitive_relative_path(rel_path) {
        return Err(HostError::sensitive_file(format!(
            "Access to sensitive or credential file '{clean_rel_str}' is blocked by security policy"
        )));
    }

    let mut current = canonical_root.to_path_buf();
    for (idx, seg) in clean_segments.iter().enumerate() {
        current.push(seg);
        let is_last = idx + 1 == clean_segments.len();

        match fs::symlink_metadata(&current) {
            Ok(meta) => {
                if is_symlink_or_reparse(&meta) {
                    if for_write {
                        return Err(HostError::invalid_path(format!(
                            "Refusing to write through symlink or junction at '{clean_rel_str}'"
                        )));
                    }
                    let resolved = fs::canonicalize(&current).map_err(|_| {
                        HostError::invalid_path(format!(
                            "Broken or inaccessible symlink at '{clean_rel_str}'"
                        ))
                    })?;
                    if !resolved.starts_with(canonical_root) {
                        return Err(HostError::invalid_path(format!(
                            "Symlink or reparse point escapes workspace boundary: '{clean_rel_str}'"
                        )));
                    }
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                let _ = is_last;
                break;
            }
            Err(e) => {
                return Err(HostError::invalid_path(format!(
                    "Cannot inspect path metadata for '{clean_rel_str}': {e}"
                )));
            }
        }
    }

    let target = canonical_root.join(rel_path);
    if target.exists() {
        let canonical_target = fs::canonicalize(&target).map_err(|e| {
            HostError::invalid_path(format!("Failed canonicalizing '{clean_rel_str}': {e}"))
        })?;
        if !canonical_target.starts_with(canonical_root) {
            return Err(HostError::invalid_path(format!(
                "Resolved target escapes workspace root: '{clean_rel_str}'"
            )));
        }
    } else if let Some(parent) = target.parent() {
        if parent.exists() {
            let canonical_parent = fs::canonicalize(parent).map_err(|e| {
                HostError::invalid_path(format!("Failed canonicalizing parent of '{clean_rel_str}': {e}"))
            })?;
            if !canonical_parent.starts_with(canonical_root) {
                return Err(HostError::invalid_path(format!(
                    "Parent directory escapes workspace root: '{clean_rel_str}'"
                )));
            }
        }
    }

    Ok(ResolvedWorkspacePath {
        relative: clean_rel_str,
        absolute: target,
    })
}

pub fn verify_opened_regular_file(
    file: &fs::File,
    expected_path: &Path,
    canonical_root: &Path,
) -> HostResult<fs::Metadata> {
    let handle_meta = file
        .metadata()
        .map_err(|e| HostError::invalid_path(format!("Cannot stat opened handle: {e}")))?;
    if !handle_meta.is_file() {
        return Err(HostError::invalid_path("Target is not a regular file"));
    }
    let sym_meta = fs::symlink_metadata(expected_path)
        .map_err(|e| HostError::invalid_path(format!("Path vanished during open: {e}")))?;
    if is_symlink_or_reparse(&sym_meta) {
        let resolved = fs::canonicalize(expected_path)
            .map_err(|_| HostError::invalid_path("Cannot resolve symlink after open"))?;
        if !resolved.starts_with(canonical_root) {
            return Err(HostError::invalid_path(
                "TOCTOU check failed: opened symlink escapes workspace",
            ));
        }
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if !is_symlink_or_reparse(&sym_meta)
            && (handle_meta.ino() != sym_meta.ino() || handle_meta.dev() != sym_meta.dev())
        {
            return Err(HostError::invalid_path(
                "TOCTOU check failed: file inode changed during open",
            ));
        }
    }
    Ok(handle_meta)
}

fn is_symlink_or_reparse(meta: &fs::Metadata) -> bool {
    if meta.file_type().is_symlink() {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
        if (meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT) != 0 {
            return true;
        }
    }
    false
}
