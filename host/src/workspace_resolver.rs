use std::env;
use std::fmt;
use std::fs;
use std::path::{Component, Path, PathBuf};

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WorkspaceError {
    /// Hit `$HOME` / `%USERPROFILE%` / filesystem root / temp / system / host install dir,
    /// or no valid project directory could be resolved from L1 / L2 / L3.
    WorkspaceRequired(String),
    /// Multiple MCP roots were advertised and no explicit `workspace_dir` was passed.
    WorkspaceAmbiguousRoots {
        candidates: Vec<PathBuf>,
    },
    /// Requested directory is outside all authorized workspace roots (e.g. sibling project).
    WorkspaceNotAuthorized {
        requested: PathBuf,
        authorized_roots: Vec<PathBuf>,
        authorize_cmd: String,
    },
    /// `gcb_followup` passed a `workspace_dir` that does not match the session's bound root.
    WorkspaceMismatch {
        conv_id: String,
        expected: PathBuf,
        actual: PathBuf,
    },
    /// Path does not exist or cannot be canonicalized as a directory.
    InvalidPath(String),
}

impl WorkspaceError {
    pub fn code_str(&self) -> &'static str {
        match self {
            Self::WorkspaceRequired(_) | Self::WorkspaceAmbiguousRoots { .. } => {
                "WORKSPACE_REQUIRED"
            }
            Self::WorkspaceNotAuthorized { .. } => "WORKSPACE_NOT_AUTHORIZED",
            Self::WorkspaceMismatch { .. } => "WORKSPACE_MISMATCH",
            Self::InvalidPath(_) => "INVALID_WORKSPACE_PATH",
        }
    }
}

impl fmt::Display for WorkspaceError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::WorkspaceRequired(msg) => write!(f, "WORKSPACE_REQUIRED: {msg}"),
            Self::WorkspaceAmbiguousRoots { candidates } => {
                let list: Vec<String> = candidates
                    .iter()
                    .map(|p| p.to_string_lossy().into_owned())
                    .collect();
                write!(
                    f,
                    "WORKSPACE_REQUIRED: multi-root workspace detected ({:?}); pass workspace_dir explicitly",
                    list
                )
            }
            Self::WorkspaceNotAuthorized {
                requested,
                authorized_roots,
                authorize_cmd,
            } => write!(
                f,
                "WORKSPACE_NOT_AUTHORIZED: '{}' is not authorized in GCB (authorized roots: {:?}). Run `{}` or add the folder in GCB Workbench.",
                requested.display(),
                authorized_roots,
                authorize_cmd
            ),
            Self::WorkspaceMismatch {
                conv_id,
                expected,
                actual,
            } => write!(
                f,
                "WORKSPACE_MISMATCH: conv '{}' is bound to '{}', got '{}'",
                conv_id,
                expected.display(),
                actual.display()
            ),
            Self::InvalidPath(msg) => write!(f, "INVALID_WORKSPACE_PATH: {msg}"),
        }
    }
}

impl std::error::Error for WorkspaceError {}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AuthorizedRootSpec {
    pub workspace_id: String,
    pub root_path: PathBuf,
    pub allow_subdirectory_dispatch: bool,
}

#[derive(Debug, Clone)]
pub struct WorkspaceCandidateInput<'a> {
    /// Explicit tool argument `workspace_dir` / `dir` / `cwd` (Priority L1).
    pub explicit_dir: Option<&'a str>,
    /// MCP `roots/list` URIs or paths discovered during handshake (Priority L2).
    pub mcp_roots: &'a [String],
    /// Host process `cwd` captured by `gcb-host mcp-stdio` (Priority L3).
    pub client_cwd: Option<&'a str>,
    /// Authorized workspace specifications in GCB.
    /// When `None`, authorization check is skipped (standalone pure path resolution test).
    /// When `Some(&[])`, returns `WorkspaceNotAuthorized`.
    pub authorized_specs: Option<&'a [AuthorizedRootSpec]>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WorkspaceAuthScope {
    Exact,
    ScopedChild,
    Unchecked,
}

impl WorkspaceAuthScope {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Exact => "exact",
            Self::ScopedChild => "scoped_child",
            Self::Unchecked => "unchecked",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedWorkspace {
    pub matched_workspace_id: Option<String>,
    pub authorized_root: PathBuf,
    pub effective_root: PathBuf,
    pub git_root: Option<PathBuf>,
    pub source: &'static str,
    pub scope: WorkspaceAuthScope,
    pub workspace_outside_client_roots: bool,
}

/// Convenience helper for simple slice of authorized `PathBuf`s (allows subdirectory dispatch).
pub fn resolve_workspace_with_roots(
    explicit_dir: Option<&str>,
    mcp_roots: &[String],
    client_cwd: Option<&str>,
    authorized_roots: &[PathBuf],
) -> Result<ResolvedWorkspace, WorkspaceError> {
    if authorized_roots.is_empty() {
        return resolve_workspace(&WorkspaceCandidateInput {
            explicit_dir,
            mcp_roots,
            client_cwd,
            authorized_specs: None,
        });
    }
    let specs: Vec<AuthorizedRootSpec> = authorized_roots
        .iter()
        .enumerate()
        .map(|(idx, p)| AuthorizedRootSpec {
            workspace_id: format!("ws-root-{idx}"),
            root_path: p.clone(),
            allow_subdirectory_dispatch: true,
        })
        .collect();
    resolve_workspace(&WorkspaceCandidateInput {
        explicit_dir,
        mcp_roots,
        client_cwd,
        authorized_specs: Some(&specs),
    })
}

/// L1 -> L2 -> L3 workspace resolution, degenerate directory blacklisting,
/// relative path anchoring, cross-checking against client roots, and authorization boundary scoping.
pub fn resolve_workspace(
    input: &WorkspaceCandidateInput<'_>,
) -> Result<ResolvedWorkspace, WorkspaceError> {
    let parsed_mcp_roots: Vec<PathBuf> = input
        .mcp_roots
        .iter()
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .filter_map(|s| parse_path_or_file_uri(s).ok())
        .filter_map(|p| normalize_existing_dir(&p).ok())
        .filter(|p| !is_degenerate_root(p))
        .collect();

    let valid_client_cwd: Option<PathBuf> = input
        .client_cwd
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .and_then(|s| parse_path_or_file_uri(s).ok())
        .and_then(|p| normalize_existing_dir(&p).ok())
        .filter(|p| !is_degenerate_root(p));

    let (raw_candidate, source) = if let Some(dir) =
        input.explicit_dir.map(str::trim).filter(|s| !s.is_empty())
    {
        let parsed = parse_path_or_file_uri(dir)?;
        let anchored = if parsed.is_relative() {
            if parsed_mcp_roots.len() == 1 {
                parsed_mcp_roots[0].join(&parsed)
            } else if let Some(ref cwd) = valid_client_cwd {
                cwd.join(&parsed)
            } else {
                return Err(WorkspaceError::WorkspaceRequired(format!(
                    "relative workspace_dir '{}' cannot be anchored without a single MCP root or non-degenerate client cwd",
                    dir
                )));
            }
        } else {
            parsed
        };
        (anchored, "explicit_dir")
    } else if !input.mcp_roots.is_empty() {
        if parsed_mcp_roots.len() == 1 {
            (parsed_mcp_roots[0].clone(), "mcp_roots")
        } else if parsed_mcp_roots.len() > 1 {
            return Err(WorkspaceError::WorkspaceAmbiguousRoots {
                candidates: parsed_mcp_roots,
            });
        } else {
            return Err(WorkspaceError::WorkspaceRequired(
                "MCP roots/list did not contain a valid non-degenerate project directory"
                    .to_string(),
            ));
        }
    } else if let Some(cwd_raw) = input.client_cwd.map(str::trim).filter(|s| !s.is_empty()) {
        let candidate = parse_path_or_file_uri(cwd_raw)?;
        if is_degenerate_root(&candidate) {
            return Err(WorkspaceError::WorkspaceRequired(format!(
                "client cwd '{}' is a home/system/root directory; pass workspace_dir explicitly or open a project folder",
                candidate.display()
            )));
        }
        (candidate, "client_cwd")
    } else {
        return Err(WorkspaceError::WorkspaceRequired(
            "no workspace_dir, MCP roots, or valid client cwd provided".to_string(),
        ));
    };

    let effective_root = normalize_existing_dir(&raw_candidate)?;

    if is_degenerate_root(&effective_root) {
        return Err(WorkspaceError::WorkspaceRequired(format!(
            "resolved workspace '{}' is a degenerate root/home/system/temp directory",
            effective_root.display()
        )));
    }

    let workspace_outside_client_roots = if !parsed_mcp_roots.is_empty() {
        !parsed_mcp_roots
            .iter()
            .any(|r| is_same_or_subpath(&effective_root, r))
    } else {
        false
    };

    let git_root = detect_nearest_git_root(&effective_root);

    let Some(specs) = input.authorized_specs else {
        return Ok(ResolvedWorkspace {
            matched_workspace_id: None,
            authorized_root: effective_root.clone(),
            effective_root,
            git_root,
            source,
            scope: WorkspaceAuthScope::Unchecked,
            workspace_outside_client_roots,
        });
    };

    let mut normalized_specs: Vec<(AuthorizedRootSpec, PathBuf)> = Vec::with_capacity(specs.len());
    for spec in specs {
        if let Ok(norm) = normalize_existing_dir(&spec.root_path) {
            normalized_specs.push((spec.clone(), norm));
        }
    }

    // 1. Prefer exact match first.
    for (spec, norm_root) in &normalized_specs {
        if paths_equal(&effective_root, norm_root) {
            return Ok(ResolvedWorkspace {
                matched_workspace_id: Some(spec.workspace_id.clone()),
                authorized_root: norm_root.clone(),
                effective_root,
                git_root,
                source,
                scope: WorkspaceAuthScope::Exact,
                workspace_outside_client_roots,
            });
        }
    }

    // 2. Match deepest authorized parent that allows subdirectory dispatch.
    let mut best_parent: Option<(&AuthorizedRootSpec, &PathBuf, usize)> = None;
    for (spec, norm_root) in &normalized_specs {
        if spec.allow_subdirectory_dispatch && is_same_or_subpath(&effective_root, norm_root) {
            let depth = norm_root.components().count();
            if best_parent.map(|(_, _, d)| depth > d).unwrap_or(true) {
                best_parent = Some((spec, norm_root, depth));
            }
        }
    }

    if let Some((spec, norm_root, _)) = best_parent {
        return Ok(ResolvedWorkspace {
            matched_workspace_id: Some(spec.workspace_id.clone()),
            authorized_root: norm_root.clone(),
            effective_root,
            git_root,
            source,
            scope: WorkspaceAuthScope::ScopedChild,
            workspace_outside_client_roots,
        });
    }

    // 3. External Git worktree inheritance: if `effective_root` is a linked Git worktree whose
    // main repository root is already authorized (and not disabled by GCB_DISABLE_WORKTREE_INHERIT=1),
    // inherit authorization automatically so Orca / T3 Code worktrees work without repeated prompts.
    if env::var("GCB_DISABLE_WORKTREE_INHERIT").as_deref() != Ok("1") {
        if let Some(main_repo_root) = detect_git_worktree_main_repo_root(&effective_root) {
            for (spec, norm_root) in &normalized_specs {
                if paths_equal(&main_repo_root, norm_root)
                    || (spec.allow_subdirectory_dispatch
                        && is_same_or_subpath(&main_repo_root, norm_root))
                {
                    return Ok(ResolvedWorkspace {
                        matched_workspace_id: Some(spec.workspace_id.clone()),
                        authorized_root: norm_root.clone(),
                        effective_root,
                        git_root,
                        source,
                        scope: WorkspaceAuthScope::ScopedChild,
                        workspace_outside_client_roots,
                    });
                }
            }
        }
    }

    let authorized_roots: Vec<PathBuf> = normalized_specs.into_iter().map(|(_, p)| p).collect();
    let authorize_cmd = format!("gcb-host authorize-dir \"{}\"", effective_root.display());
    Err(WorkspaceError::WorkspaceNotAuthorized {
        requested: effective_root,
        authorized_roots,
        authorize_cmd,
    })
}

/// Enforces strict workspace consistency on `gcb_followup`: blocks mid-conversation workspace switching.
pub fn verify_followup_workspace(
    conv_id: &str,
    bound_effective_root: &Path,
    requested_dir: Option<&str>,
) -> Result<(), WorkspaceError> {
    let Some(raw) = requested_dir.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(());
    };
    let parsed = parse_path_or_file_uri(raw)?;
    let actual = normalize_existing_dir(&parsed)?;
    let expected = normalize_existing_dir(bound_effective_root)?;

    if !paths_equal(&expected, &actual) {
        return Err(WorkspaceError::WorkspaceMismatch {
            conv_id: conv_id.to_string(),
            expected,
            actual,
        });
    }
    Ok(())
}

/// Parses a local filesystem path or `file://` URI (supports UTF-8 percent-decoding and Windows drive letters).
pub fn parse_path_or_file_uri(raw: &str) -> Result<PathBuf, WorkspaceError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(WorkspaceError::InvalidPath("empty path".to_string()));
    }
    if let Some(rest) = trimmed.strip_prefix("file://") {
        let decoded = percent_decode_utf8(rest)?;
        if let Some(local) = decoded.strip_prefix("localhost/") {
            return Ok(normalize_uri_decoded_path(&format!("/{local}")));
        }
        if decoded.starts_with('/') {
            return Ok(normalize_uri_decoded_path(&decoded));
        }
        // Support 2-slash Windows drive URIs (e.g. `file://C:/repo` or `file://C:\repo`)
        let decoded_bytes = decoded.as_bytes();
        if decoded_bytes.len() >= 2
            && decoded_bytes[0].is_ascii_alphabetic()
            && decoded_bytes[1] == b':'
        {
            return Ok(normalize_uri_decoded_path(&format!("/{decoded}")));
        }
        #[cfg(windows)]
        {
            return Ok(PathBuf::from(format!(
                r"\\{}",
                decoded.replace('/', r"\")
            )));
        }
        #[cfg(not(windows))]
        {
            return Ok(PathBuf::from(format!("/{decoded}")));
        }
    }
    Ok(strip_windows_verbatim_prefix(PathBuf::from(trimmed)))
}

fn normalize_uri_decoded_path(path_with_leading_slash: &str) -> PathBuf {
    let bytes = path_with_leading_slash.as_bytes();
    // Windows drive URI: "/C:/repo", "/d:/repo", or "/C:\repo" -> "C:\repo" (Windows) / "C:/repo" (Unix)
    if bytes.len() >= 3 && bytes[0] == b'/' && bytes[1].is_ascii_alphabetic() && bytes[2] == b':' {
        let drive = (bytes[1] as char).to_ascii_uppercase();
        let rest = &path_with_leading_slash[2..];
        #[cfg(windows)]
        {
            return PathBuf::from(format!("{drive}{}", rest.replace('/', r"\")));
        }
        #[cfg(not(windows))]
        {
            return PathBuf::from(format!("{drive}{}", rest.replace('\\', "/")));
        }
    }
    PathBuf::from(path_with_leading_slash)
}

/// Canonicalizes an existing directory, strips Windows `\\?\` prefix, and uppercases Windows drive letter.
pub fn normalize_existing_dir(path: &Path) -> Result<PathBuf, WorkspaceError> {
    let cleaned_in = strip_windows_verbatim_prefix(path.to_path_buf());
    let meta = fs::metadata(&cleaned_in).map_err(|e| {
        WorkspaceError::InvalidPath(format!("cannot access '{}': {e}", cleaned_in.display()))
    })?;
    if !meta.is_dir() {
        return Err(WorkspaceError::InvalidPath(format!(
            "'{}' is not a directory",
            cleaned_in.display()
        )));
    }
    let canon = fs::canonicalize(&cleaned_in).map_err(|e| {
        WorkspaceError::InvalidPath(format!(
            "cannot canonicalize '{}': {e}",
            cleaned_in.display()
        ))
    })?;
    Ok(uppercase_windows_drive(strip_windows_verbatim_prefix(canon)))
}

pub fn strip_windows_verbatim_prefix(path: PathBuf) -> PathBuf {
    let Some(s) = path.to_str() else {
        return path;
    };
    if let Some(unc) = s.strip_prefix(r"\\?\UNC\") {
        return PathBuf::from(format!(r"\\{unc}"));
    }
    if let Some(stripped) = s.strip_prefix(r"\\?\") {
        return PathBuf::from(stripped);
    }
    path
}

fn uppercase_windows_drive(path: PathBuf) -> PathBuf {
    let Some(s) = path.to_str() else {
        return path;
    };
    let bytes = s.as_bytes();
    if bytes.len() >= 2 && bytes[0].is_ascii_lowercase() && bytes[1] == b':' {
        let mut owned = s.to_string();
        owned.replace_range(0..1, &(bytes[0] as char).to_ascii_uppercase().to_string());
        return PathBuf::from(owned);
    }
    path
}

/// Detects nearest `.git` directory or worktree gitfile as metadata only (never widens authorization boundary).
pub fn detect_nearest_git_root(start_dir: &Path) -> Option<PathBuf> {
    let mut cur = Some(start_dir);
    while let Some(dir) = cur {
        if dir.join(".git").exists() {
            return Some(dir.to_path_buf());
        }
        cur = dir.parent();
    }
    None
}

/// If `start_dir` (or an ancestor) is a linked Git worktree with a `.git` file pointing to
/// `<main-repo>/.git/worktrees/<name>`, resolves and returns `<main-repo>`.
pub fn detect_git_worktree_main_repo_root(start_dir: &Path) -> Option<PathBuf> {
    let wt_root = detect_nearest_git_root(start_dir)?;
    let dot_git = wt_root.join(".git");
    if !dot_git.is_file() {
        return None;
    }
    let content = fs::read_to_string(&dot_git).ok()?;
    let gitdir_raw = content
        .lines()
        .find_map(|line| line.trim().strip_prefix("gitdir:"))
        .map(str::trim)?;
    if gitdir_raw.is_empty() {
        return None;
    }
    let gitdir_path = {
        let p = PathBuf::from(gitdir_raw);
        if p.is_absolute() {
            p
        } else {
            wt_root.join(p)
        }
    };
    let gitdir_canon = normalize_existing_dir(&gitdir_path).ok()?;
    let commondir_file = gitdir_canon.join("commondir");
    let common_git_dir = if commondir_file.is_file() {
        let rel = fs::read_to_string(&commondir_file).ok()?;
        let trimmed = rel.trim();
        if trimmed.is_empty() {
            return None;
        }
        let p = PathBuf::from(trimmed);
        let combined = if p.is_absolute() {
            p
        } else {
            gitdir_canon.join(p)
        };
        normalize_existing_dir(&combined).ok()?
    } else if gitdir_canon
        .parent()
        .and_then(|p| p.file_name())
        .and_then(|n| n.to_str())
        == Some("worktrees")
    {
        gitdir_canon.parent()?.parent()?.to_path_buf()
    } else {
        return None;
    };
    if common_git_dir.file_name().and_then(|n| n.to_str()) == Some(".git") {
        let main_root = common_git_dir.parent()?;
        return normalize_existing_dir(main_root).ok();
    }
    None
}

/// Checks whether `path` is a degenerate root/home/system/temp/host-install directory
/// that must NEVER be implicitly bound as a project workspace.
pub fn is_degenerate_root(path: &Path) -> bool {
    let cleaned = fs::canonicalize(path)
        .map(|p| uppercase_windows_drive(strip_windows_verbatim_prefix(p)))
        .unwrap_or_else(|_| uppercase_windows_drive(strip_windows_verbatim_prefix(path.to_path_buf())));

    let raw_str = cleaned.to_string_lossy();
    // Reject bare Windows drive roots even on non-Windows test hosts (e.g. "C:\", "D:/")
    let trimmed_slashes = raw_str.trim_end_matches(&['/', '\\'][..]);
    if trimmed_slashes.is_empty()
        || (trimmed_slashes.len() == 2
            && trimmed_slashes.as_bytes()[0].is_ascii_alphabetic()
            && trimmed_slashes.as_bytes()[1] == b':')
    {
        return true;
    }

    // 1. Filesystem root (`/` or `C:\`)
    let normal_count = cleaned
        .components()
        .filter(|c| matches!(c, Component::Normal(_)))
        .count();
    if normal_count == 0 {
        return true;
    }

    // 2. User home directory (`$HOME` / `%USERPROFILE%`)
    for var in ["HOME", "USERPROFILE"] {
        if let Ok(val) = env::var(var) {
            if !val.trim().is_empty() {
                let home = fs::canonicalize(&val)
                    .map(|p| uppercase_windows_drive(strip_windows_verbatim_prefix(p)))
                    .unwrap_or_else(|_| uppercase_windows_drive(PathBuf::from(val)));
                if paths_equal(&cleaned, &home) {
                    return true;
                }
            }
        }
    }

    // 3. System temp directory itself
    let temp = fs::canonicalize(env::temp_dir())
        .map(|p| uppercase_windows_drive(strip_windows_verbatim_prefix(p)))
        .unwrap_or_else(|_| env::temp_dir());
    if paths_equal(&cleaned, &temp) {
        return true;
    }

    // 4. OS system directories
    let lower = raw_str.replace('\\', "/").to_ascii_lowercase();
    for sys_prefix in [
        "c:/windows",
        "/usr",
        "/bin",
        "/sbin",
        "/etc",
        "/system",
        "/applications",
    ] {
        if lower == sys_prefix || lower.starts_with(&format!("{sys_prefix}/")) {
            return true;
        }
    }

    // 5. GCB host data directory (never bind internal state dir as user project)
    let gcb_data = crate::resolve_default_data_dir();
    if let Ok(canon_data) = fs::canonicalize(&gcb_data) {
        let norm_data = uppercase_windows_drive(strip_windows_verbatim_prefix(canon_data));
        if paths_equal(&cleaned, &norm_data) {
            return true;
        }
    }

    false
}

fn normalize_for_comparison(path: &Path) -> PathBuf {
    if let Ok(canon) = fs::canonicalize(path) {
        uppercase_windows_drive(strip_windows_verbatim_prefix(canon))
    } else {
        uppercase_windows_drive(strip_windows_verbatim_prefix(path.to_path_buf()))
    }
}

/// Strictly compares canonicalized path components so `/repo-evil` NEVER matches `/repo`,
/// while symlinked roots (e.g. macOS `/var` -> `/private/var`) and Windows 8.3 / `\\?\` paths compare equal.
pub fn is_same_or_subpath(child: &Path, parent: &Path) -> bool {
    let norm_child = normalize_for_comparison(child);
    let norm_parent = normalize_for_comparison(parent);
    #[cfg(windows)]
    {
        let child_comps: Vec<String> = norm_child
            .components()
            .map(|c| c.as_os_str().to_string_lossy().to_ascii_lowercase())
            .collect();
        let parent_comps: Vec<String> = norm_parent
            .components()
            .map(|c| c.as_os_str().to_string_lossy().to_ascii_lowercase())
            .collect();
        child_comps.len() >= parent_comps.len()
            && child_comps[..parent_comps.len()] == parent_comps[..]
    }
    #[cfg(not(windows))]
    {
        norm_child.starts_with(&norm_parent)
    }
}

pub fn paths_equal(a: &Path, b: &Path) -> bool {
    is_same_or_subpath(a, b) && is_same_or_subpath(b, a)
}

fn percent_decode_utf8(input: &str) -> Result<String, WorkspaceError> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let hi = hex_val(bytes[i + 1]);
            let lo = hex_val(bytes[i + 2]);
            if let (Some(h), Some(l)) = (hi, lo) {
                out.push((h << 4) | l);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8(out)
        .map_err(|e| WorkspaceError::InvalidPath(format!("invalid UTF-8 in file URI: {e}")))
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    /// Builds a spec-conforming `file://` URI for a local directory on both
    /// Unix (`file:///tmp/x`) and Windows (`file:///C:/x`).
    fn file_uri(path: &Path) -> String {
        let slashed = path.to_string_lossy().replace('\\', "/");
        if slashed.starts_with('/') {
            format!("file://{slashed}")
        } else {
            format!("file:///{slashed}")
        }
    }

    #[test]
    fn decodes_windows_verbatim_and_utf8_file_uris() {
        let p = parse_path_or_file_uri("file:///d%3A/work/%E9%A1%B9%E7%9B%AE/my%20app").unwrap();
        let s = p.to_string_lossy().replace('\\', "/");
        assert_eq!(s, "D:/work/项目/my app");

        let p_two_slash = parse_path_or_file_uri(r"file://c:\Users\runner\project").unwrap();
        assert_eq!(
            p_two_slash.to_string_lossy().replace('\\', "/"),
            "C:/Users/runner/project"
        );

        let stripped = strip_windows_verbatim_prefix(PathBuf::from(r"\\?\D:\projects\demo"));
        assert_eq!(stripped, PathBuf::from(r"D:\projects\demo"));
    }

    #[test]
    fn enforces_l1_l2_l3_priority_and_degenerate_blacklist() {
        let base = tempdir().unwrap();
        let dir_l1 = base.path().join("project_l1");
        let dir_l2 = base.path().join("project_l2");
        let dir_l3 = base.path().join("project_l3");
        fs::create_dir_all(&dir_l1).unwrap();
        fs::create_dir_all(&dir_l2).unwrap();
        fs::create_dir_all(&dir_l3).unwrap();

        let l2_uri = file_uri(&dir_l2);
        let mcp_roots = vec![l2_uri];

        // 1. L1 explicit_dir beats L2 mcp_roots and L3 client_cwd
        let r1 = resolve_workspace(&WorkspaceCandidateInput {
            explicit_dir: Some(dir_l1.to_str().unwrap()),
            mcp_roots: &mcp_roots,
            client_cwd: dir_l3.to_str(),
            authorized_specs: None,
        })
        .unwrap();
        assert_eq!(r1.source, "explicit_dir");
        assert!(paths_equal(&r1.effective_root, &dir_l1));
        assert!(r1.workspace_outside_client_roots);

        // 2. L2 single mcp_root beats L3 client_cwd when L1 is absent
        let r2 = resolve_workspace(&WorkspaceCandidateInput {
            explicit_dir: None,
            mcp_roots: &mcp_roots,
            client_cwd: dir_l3.to_str(),
            authorized_specs: None,
        })
        .unwrap();
        assert_eq!(r2.source, "mcp_roots");
        assert!(paths_equal(&r2.effective_root, &dir_l2));
        assert!(!r2.workspace_outside_client_roots);

        // 3. Multi-root MCP workspace without explicit_dir -> WORKSPACE_REQUIRED
        let multi_roots = vec![
            file_uri(&dir_l1),
            file_uri(&dir_l2),
        ];
        let err_multi = resolve_workspace(&WorkspaceCandidateInput {
            explicit_dir: None,
            mcp_roots: &multi_roots,
            client_cwd: dir_l3.to_str(),
            authorized_specs: None,
        })
        .unwrap_err();
        assert_eq!(err_multi.code_str(), "WORKSPACE_REQUIRED");

        // 4. L3 valid client_cwd works when L1 and L2 are empty
        let r3 = resolve_workspace(&WorkspaceCandidateInput {
            explicit_dir: None,
            mcp_roots: &[],
            client_cwd: dir_l3.to_str(),
            authorized_specs: None,
        })
        .unwrap();
        assert_eq!(r3.source, "client_cwd");
        assert!(paths_equal(&r3.effective_root, &dir_l3));

        // 5. Degenerate roots ($HOME, `/`, `C:\`, temp_dir) -> 100% WORKSPACE_REQUIRED
        if let Ok(home) = env::var("HOME").or_else(|_| env::var("USERPROFILE")) {
            let err_home = resolve_workspace(&WorkspaceCandidateInput {
                explicit_dir: None,
                mcp_roots: &[],
                client_cwd: Some(&home),
                authorized_specs: None,
            })
            .unwrap_err();
            assert_eq!(err_home.code_str(), "WORKSPACE_REQUIRED");

            let err_explicit_home = resolve_workspace(&WorkspaceCandidateInput {
                explicit_dir: Some(&home),
                mcp_roots: &[],
                client_cwd: None,
                authorized_specs: None,
            })
            .unwrap_err();
            assert_eq!(err_explicit_home.code_str(), "WORKSPACE_REQUIRED");
        }

        assert!(is_degenerate_root(Path::new("/")));
        assert!(is_degenerate_root(Path::new(r"C:\")));
        assert!(is_degenerate_root(&env::temp_dir()));
    }

    #[test]
    fn rejects_sibling_prefix_traversal_and_allows_authorized_subproject() {
        let base = tempdir().unwrap();
        let parent_projects = base.path().join("projects");
        let sub_pkg = parent_projects.join("中文子项目").join("core");
        let evil_sibling = base.path().join("projects-evil");
        let strict_repo = base.path().join("strict_repo");
        let strict_child = strict_repo.join("sub");

        fs::create_dir_all(&sub_pkg).unwrap();
        fs::create_dir_all(&evil_sibling).unwrap();
        fs::create_dir_all(&strict_child).unwrap();
        fs::create_dir_all(parent_projects.join("中文子项目").join(".git")).unwrap();

        let specs = vec![
            AuthorizedRootSpec {
                workspace_id: "ws-parent".to_string(),
                root_path: parent_projects.clone(),
                allow_subdirectory_dispatch: true,
            },
            AuthorizedRootSpec {
                workspace_id: "ws-strict".to_string(),
                root_path: strict_repo.clone(),
                allow_subdirectory_dispatch: false,
            },
        ];

        // Subdirectory under allow_subdirectory_dispatch=true -> ScopedChild
        let ok = resolve_workspace(&WorkspaceCandidateInput {
            explicit_dir: Some(sub_pkg.to_str().unwrap()),
            mcp_roots: &[],
            client_cwd: None,
            authorized_specs: Some(&specs),
        })
        .unwrap();
        assert_eq!(ok.scope, WorkspaceAuthScope::ScopedChild);
        assert_eq!(ok.matched_workspace_id.as_deref(), Some("ws-parent"));
        assert!(paths_equal(&ok.effective_root, &sub_pkg));
        // git_root is recorded as metadata without widening effective_root!
        assert!(ok.git_root.is_some());
        assert!(!paths_equal(ok.git_root.as_ref().unwrap(), &ok.effective_root));

        // Sibling prefix attack `projects-evil` -> WORKSPACE_NOT_AUTHORIZED
        let err_evil = resolve_workspace(&WorkspaceCandidateInput {
            explicit_dir: Some(evil_sibling.to_str().unwrap()),
            mcp_roots: &[],
            client_cwd: None,
            authorized_specs: Some(&specs),
        })
        .unwrap_err();
        assert_eq!(err_evil.code_str(), "WORKSPACE_NOT_AUTHORIZED");

        // Subdirectory under allow_subdirectory_dispatch=false -> rejected unless exact
        let err_strict_sub = resolve_workspace(&WorkspaceCandidateInput {
            explicit_dir: Some(strict_child.to_str().unwrap()),
            mcp_roots: &[],
            client_cwd: None,
            authorized_specs: Some(&specs),
        })
        .unwrap_err();
        assert_eq!(err_strict_sub.code_str(), "WORKSPACE_NOT_AUTHORIZED");

        // Followup mismatch check
        let mismatch = verify_followup_workspace(
            "conv_dock_1",
            &sub_pkg,
            Some(strict_repo.to_str().unwrap()),
        )
        .unwrap_err();
        assert_eq!(mismatch.code_str(), "WORKSPACE_MISMATCH");

        // Symlinked temp root check (simulates macOS `/var/folders/...` -> `/private/var/folders/...`)
        #[cfg(unix)]
        {
            let sym_parent = base.path().join("var_alias_projects");
            std::os::unix::fs::symlink(&parent_projects, &sym_parent).unwrap();
            let sym_sub = sym_parent.join("中文子项目").join("core");
            let sym_resolved = resolve_workspace(&WorkspaceCandidateInput {
                explicit_dir: Some(sym_sub.to_str().unwrap()),
                mcp_roots: &[],
                client_cwd: None,
                authorized_specs: Some(&specs),
            })
            .unwrap();
            assert_eq!(sym_resolved.scope, WorkspaceAuthScope::ScopedChild);
            assert!(paths_equal(&sym_resolved.effective_root, &sym_sub));
            assert!(paths_equal(&sym_resolved.effective_root, &sub_pkg));
        }
    }
}
