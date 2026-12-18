use crate::error::{ErrorCode, HostError, HostResult};
use crate::filesystem::compute_sha256_prefixed;
use crate::filesystem::index::{
    compute_smart_case, fuzzy_subsequence_score, generate_case_variants, is_definition_line,
    score_search_match, WorkspaceIndexManager,
};
use crate::filesystem::safe_path::{resolve_workspace_path, verify_opened_regular_file};
use crate::policy::{contains_secret_material, is_sensitive_relative_path};
use aho_corasick::AhoCorasickBuilder;
use globset::{Glob, GlobMatcher};
use memchr::memmem;
use ignore::WalkBuilder;
use regex::RegexBuilder;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

pub const MAX_READ_FILES_BATCH: usize = 12;
pub const PER_FILE_READ_BUDGET_BYTES: usize = 96 * 1024; // 96 KiB per file
pub const PER_TURN_READ_BUDGET_BYTES: usize = 240 * 1024; // 240 KiB per read_files call
pub const MAX_RAW_SEARCHABLE_FILE_BYTES: u64 = 4 * 1024 * 1024; // 4 MiB text scan cap
pub const DEFAULT_LIST_LIMIT: usize = 500;
pub const MAX_LIST_LIMIT: usize = 2_000;
pub const DEFAULT_SEARCH_LIMIT: usize = 100;
pub const MAX_SEARCH_LIMIT: usize = 500;
pub const MAX_SEARCH_CONTEXT_LINES: usize = 10;

const DEFAULT_IGNORED_DIRS: &[&str] = &[
    ".git",
    "node_modules",
    "target",
    "build",
    "dist",
    ".gradle",
    ".dart_tool",
    ".wxt",
    ".output",
];

fn should_skip_generated_dir(rel: &Path) -> bool {
    rel.components().any(|c| {
        c.as_os_str()
            .to_str()
            .map(|s| DEFAULT_IGNORED_DIRS.contains(&s))
            .unwrap_or(false)
    })
}

fn build_workspace_walker(root: &Path, start_dir: &Path, max_depth: Option<usize>) -> ignore::Walk {
    let mut builder = WalkBuilder::new(start_dir);
    builder
        .hidden(false)
        .git_ignore(true)
        .git_global(false)
        .git_exclude(true)
        .follow_links(false)
        .add_custom_ignore_filename(".gcbignore")
        .sort_by_file_path(|a, b| a.cmp(b));
    if let Some(d) = max_depth {
        builder.max_depth(Some(d));
    }
    let root_owned = root.to_path_buf();
    builder.filter_entry(move |entry| {
        if let Ok(rel) = entry.path().strip_prefix(&root_owned) {
            if rel.as_os_str().is_empty() {
                return true;
            }
            if should_skip_generated_dir(rel) {
                return false;
            }
        }
        true
    });
    builder.build()
}

pub fn execute_project_info(canonical_root: &Path, project_name: &str) -> HostResult<Value> {
    let mut languages: Vec<&str> = Vec::new();
    if canonical_root.join("pom.xml").exists() {
        languages.push("Java (Maven)");
    }
    if canonical_root.join("build.gradle").exists() || canonical_root.join("build.gradle.kts").exists() {
        languages.push("Java/Kotlin (Gradle)");
    }
    if canonical_root.join("Cargo.toml").exists() {
        languages.push("Rust (Cargo)");
    }
    if canonical_root.join("pubspec.yaml").exists() {
        languages.push("Flutter / Dart");
    }
    if canonical_root.join("tsconfig.json").exists() {
        languages.push("TypeScript");
    } else if canonical_root.join("package.json").exists() {
        languages.push("JavaScript (Node.js)");
    }
    if canonical_root.join("pyproject.toml").exists() || canonical_root.join("requirements.txt").exists() {
        languages.push("Python");
    }

    let mut top_entries = Vec::new();
    let entries = fs::read_dir(canonical_root)
        .map_err(|e| HostError::invalid_path(format!("Cannot read project root: {e}")))?;
    let mut collected: Vec<_> = entries.filter_map(Result::ok).collect();
    collected.sort_by_key(|e| e.file_name());

    for entry in collected {
        let name = entry.file_name().to_string_lossy().to_string();
        if DEFAULT_IGNORED_DIRS.contains(&name.as_str()) || name == ".gcb" {
            continue;
        }
        let rel = Path::new(&name);
        if is_sensitive_relative_path(rel) {
            continue;
        }
        let kind = entry
            .file_type()
            .map(|ft| if ft.is_dir() { "dir" } else { "file" })
            .unwrap_or("other");
        top_entries.push(json!({
            "name": name,
            "kind": kind
        }));
        if top_entries.len() >= 30 {
            break;
        }
    }

    Ok(json!({
        "projectName": project_name,
        "os": std::env::consts::OS,
        "languages": languages,
        "topEntries": top_entries
    }))
}


pub const BOOTSTRAP_MAX_TREE_ENTRIES: usize = 120;
pub const BOOTSTRAP_MAX_GIT_STATUS_LINES: usize = 30;
pub const BOOTSTRAP_MAX_INSTRUCTION_BYTES: usize = 6 * 1024;
pub const BOOTSTRAP_GIT_TIMEOUT_MS: u64 = 300;

fn run_git_quick(canonical_root: &Path, args: &[&str], timeout_ms: u64) -> Option<String> {
    let mut child = std::process::Command::new("git")
        .args(args)
        .current_dir(canonical_root)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .spawn()
        .ok()?;
    let deadline = Instant::now() + Duration::from_millis(timeout_ms);
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                if !status.success() {
                    return None;
                }
                let mut out = String::new();
                if let Some(mut stdout) = child.stdout.take() {
                    let _ = stdout.read_to_string(&mut out);
                }
                return Some(out);
            }
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return None;
                }
                std::thread::sleep(Duration::from_millis(8));
            }
            Err(_) => {
                let _ = child.kill();
                return None;
            }
        }
    }
}

fn extract_package_scripts(canonical_root: &Path) -> Vec<String> {
    let mut scripts = Vec::new();
    let candidates = [
        ("", canonical_root.join("package.json")),
        ("extension/", canonical_root.join("extension").join("package.json")),
        ("frontend/", canonical_root.join("frontend").join("package.json")),
        ("web/", canonical_root.join("web").join("package.json")),
    ];
    for (prefix, path) in candidates {
        if let Ok(raw) = fs::read_to_string(&path) {
            if let Ok(val) = serde_json::from_str::<Value>(&raw) {
                if let Some(obj) = val.get("scripts").and_then(|v| v.as_object()) {
                    let mut keys: Vec<&String> = obj.keys().collect();
                    keys.sort();
                    for k in keys.into_iter().take(12) {
                        if prefix.is_empty() {
                            scripts.push(format!("npm run {k}"));
                        } else {
                            scripts.push(format!("({prefix}) npm run {k}"));
                        }
                    }
                }
            }
        }
        if scripts.len() >= 16 {
            break;
        }
    }
    scripts
}

fn extract_cargo_members(canonical_root: &Path) -> Vec<String> {
    let mut members = Vec::new();
    for rel in ["Cargo.toml", "host/Cargo.toml"] {
        let path = canonical_root.join(rel);
        if let Ok(raw) = fs::read_to_string(&path) {
            for line in raw.lines() {
                let trimmed = line.trim();
                if let Some(rest) = trimmed.strip_prefix("name = ") {
                    let name = rest.trim_matches('"').trim_matches('\'');
                    if !name.is_empty() {
                        members.push(format!("{rel}: {name}"));
                    }
                    break;
                }
            }
        }
    }
    members
}

fn extract_markdown_headings(text: &str) -> Vec<String> {
    text.lines()
        .enumerate()
        .filter_map(|(idx, line)| {
            let trimmed = line.trim_start();
            if trimmed.starts_with('#') {
                let hashes = trimmed.chars().take_while(|&c| c == '#').count();
                if (1..=3).contains(&hashes) && trimmed[hashes..].starts_with(' ') {
                    let title = trimmed.trim();
                    let clipped = if title.chars().count() > 80 {
                        format!("{}...", title.chars().take(77).collect::<String>())
                    } else {
                        title.to_string()
                    };
                    return Some(format!("L{}: {clipped}", idx + 1));
                }
            }
            None
        })
        .take(24)
        .collect()
}

fn load_project_instructions(canonical_root: &Path) -> Option<Value> {
    for fname in ["AGENTS.md", "GEMINI.md", "CLAUDE.md"] {
        let p = canonical_root.join(fname);
        if !p.is_file() {
            continue;
        }
        if is_sensitive_relative_path(Path::new(fname)) {
            continue;
        }
        let Ok(raw) = fs::read_to_string(&p) else {
            continue;
        };
        if raw.trim().is_empty() || contains_secret_material(&raw).is_some() {
            continue;
        }
        let total_bytes = raw.len();
        if total_bytes <= BOOTSTRAP_MAX_INSTRUCTION_BYTES {
            return Some(json!({
                "path": fname,
                "content": raw,
                "truncated": false,
                "totalBytes": total_bytes
            }));
        }
        let headings = extract_markdown_headings(&raw);
        let mut kept = String::new();
        let mut kept_lines = 0usize;
        for line in raw.lines() {
            if kept.len() + line.len() + 1 > BOOTSTRAP_MAX_INSTRUCTION_BYTES {
                break;
            }
            if !kept.is_empty() {
                kept.push('\n');
            }
            kept.push_str(line);
            kept_lines += 1;
        }
        return Some(json!({
            "path": fname,
            "content": kept,
            "truncated": true,
            "keptLines": kept_lines,
            "totalBytes": total_bytes,
            "headings": headings
        }));
    }
    None
}

/// V6 P0.1: Collect a compact (<10 KiB, <120ms) workspace bootstrap snapshot for first-turn injection.
pub fn collect_workspace_bootstrap(canonical_root: &Path, project_name: &str) -> Value {
    collect_workspace_bootstrap_with_lessons_dir(canonical_root, project_name, None)
}

fn read_git_head_branch(canonical_root: &Path) -> Option<String> {
    let dot_git = canonical_root.join(".git");
    let head_path = if dot_git.is_dir() {
        dot_git.join("HEAD")
    } else if dot_git.is_file() {
        let content = fs::read_to_string(&dot_git).ok()?;
        let raw_dir = content
            .lines()
            .next()
            .and_then(|line| line.trim().strip_prefix("gitdir:"))?
            .trim();
        let git_dir = Path::new(raw_dir);
        if git_dir.is_absolute() {
            git_dir.join("HEAD")
        } else {
            canonical_root.join(git_dir).join("HEAD")
        }
    } else {
        return None;
    };
    let head = fs::read_to_string(head_path).ok()?;
    let trimmed = head.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Some(branch) = trimmed.strip_prefix("ref: refs/heads/") {
        let b = branch.trim();
        if !b.is_empty() {
            return Some(b.to_string());
        }
    }
    if let Some(other_ref) = trimmed.strip_prefix("ref: ") {
        let r = other_ref.trim();
        if !r.is_empty() {
            return Some(r.to_string());
        }
    }
    Some("HEAD".to_string())
}

fn parse_porcelain_branch_header(header_line: &str) -> Option<String> {
    let rest = header_line.strip_prefix("## ")?.trim();
    if rest.is_empty() {
        return None;
    }
    if rest.starts_with("HEAD (no branch)") {
        return Some("HEAD".to_string());
    }
    if let Some(unborn) = rest
        .strip_prefix("No commits yet on ")
        .or_else(|| rest.strip_prefix("Initial commit on "))
    {
        let b = unborn.trim();
        return if b.is_empty() { None } else { Some(b.to_string()) };
    }
    let before_upstream = rest.split("...").next().unwrap_or(rest).trim();
    if before_upstream.is_empty() {
        None
    } else {
        Some(before_upstream.to_string())
    }
}

pub fn collect_workspace_bootstrap_with_lessons_dir(
    canonical_root: &Path,
    project_name: &str,
    lessons_dir_override: Option<&Path>,
) -> Value {
    let started = Instant::now();
    let project_info = execute_project_info(canonical_root, project_name).unwrap_or_else(|_| {
        json!({
            "projectName": project_name,
            "os": std::env::consts::OS,
            "languages": [],
            "topEntries": []
        })
    });
    let languages = project_info
        .get("languages")
        .cloned()
        .unwrap_or_else(|| json!([]));

    let scripts = extract_package_scripts(canonical_root);
    let cargo_members = extract_cargo_members(canonical_root);

    // Depth-2 directory tree (capped at BOOTSTRAP_MAX_TREE_ENTRIES)
    let walker = build_workspace_walker(canonical_root, canonical_root, Some(2));
    let mut tree: Vec<String> = Vec::new();
    let mut total_tree_seen = 0usize;
    for entry in walker.flatten() {
        if entry.path() == canonical_root {
            continue;
        }
        let Ok(rel) = entry.path().strip_prefix(canonical_root) else {
            continue;
        };
        if rel.starts_with(".gcb") || is_sensitive_relative_path(rel) {
            continue;
        }
        total_tree_seen += 1;
        if tree.len() < BOOTSTRAP_MAX_TREE_ENTRIES {
            let mut rel_str = rel.to_string_lossy().replace('\\', "/");
            if entry.file_type().map(|ft| ft.is_dir()).unwrap_or(false) {
                rel_str.push('/');
            }
            tree.push(rel_str);
        }
    }
    let tree_truncated_count = total_tree_seen.saturating_sub(tree.len());

    // Quick Git snapshot (single git spawn for branch + status, with instant .git/HEAD fallback)
    let git = if canonical_root.join(".git").exists() {
        let status_raw = run_git_quick(
            canonical_root,
            &["status", "--porcelain", "-b", "-uno"],
            BOOTSTRAP_GIT_TIMEOUT_MS,
        );
        let mut branch: Option<String> = None;
        let (status_lines, status_truncated) = match status_raw {
            Some(raw) => {
                let mut all: Vec<String> = Vec::new();
                for line in raw.lines() {
                    let trimmed_end = line.trim_end();
                    if trimmed_end.is_empty() {
                        continue;
                    }
                    if branch.is_none() && trimmed_end.starts_with("## ") {
                        branch = parse_porcelain_branch_header(trimmed_end);
                        continue;
                    }
                    all.push(trimmed_end.to_string());
                }
                let trunc = all.len().saturating_sub(BOOTSTRAP_MAX_GIT_STATUS_LINES);
                (all.into_iter().take(BOOTSTRAP_MAX_GIT_STATUS_LINES).collect(), trunc)
            }
            None => (Vec::new(), 0),
        };
        if branch.is_none() {
            branch = read_git_head_branch(canonical_root);
        }
        Some(json!({
            "branch": branch,
            "status": status_lines,
            "statusTruncatedCount": status_truncated
        }))
    } else {
        None
    };

    let instructions = load_project_instructions(canonical_root);
    let global_lessons =
        crate::lessons::load_global_lessons_bootstrap(lessons_dir_override, None);

    json!({
        "projectName": project_name,
        "os": std::env::consts::OS,
        "languages": languages,
        "scripts": scripts,
        "cargoMembers": cargo_members,
        "tree": tree,
        "treeTruncatedCount": tree_truncated_count,
        "git": git,
        "instructions": instructions,
        "globalLessons": global_lessons,
        "durationMs": started.elapsed().as_millis() as u64
    })
}


pub fn execute_list_files_with_index(
    canonical_root: &Path,
    args: &Value,
    index_mgr: Option<&WorkspaceIndexManager>,
) -> HostResult<Value> {
    let raw_path = args.get("path").and_then(|v| v.as_str()).unwrap_or(".");
    let depth = args
        .get("depth")
        .and_then(|v| v.as_u64())
        .unwrap_or(3)
        .clamp(1, 12) as usize;
    let limit = args
        .get("limit")
        .or_else(|| args.get("maxEntries"))
        .and_then(|v| v.as_u64())
        .unwrap_or(DEFAULT_LIST_LIMIT as u64)
        .clamp(1, MAX_LIST_LIMIT as u64) as usize;
    let offset = args
        .get("cursor")
        .and_then(|v| v.as_str())
        .and_then(|s| s.parse::<usize>().ok())
        .unwrap_or(0);

    let resolved = resolve_workspace_path(canonical_root, raw_path, true, false, true)?;
    if !resolved.absolute.exists() || !resolved.absolute.is_dir() {
        return Err(HostError::invalid_path(format!(
            "Directory '{}' does not exist",
            resolved.relative
        )));
    }
    let explicitly_listing_gcb = resolved.relative.starts_with(".gcb");
    if let (Some(mgr), false) = (index_mgr, explicitly_listing_gcb) {
        let idx = mgr.get_or_build_for_dir(canonical_root, &resolved.absolute);
        let prefix = if resolved.relative == "." || resolved.relative.is_empty() {
            String::new()
        } else {
            format!("{}/", resolved.relative.trim_end_matches('/'))
        };
        let mut all_items = Vec::new();
        for entry in &idx.entries {
            let sub = if prefix.is_empty() {
                entry.relative_path.as_str()
            } else if let Some(rest) = entry.relative_path.strip_prefix(&prefix) {
                rest
            } else {
                continue;
            };
            if sub.is_empty() {
                continue;
            }
            let rel_depth = sub.split('/').count();
            if rel_depth > depth {
                continue;
            }
            all_items.push(json!({
                "path": entry.relative_path,
                "kind": if entry.is_dir { "dir" } else { "file" },
                "size": entry.size
            }));
        }
        let total = all_items.len();
        let slice_end = (offset + limit).min(total);
        let page = if offset < total {
            all_items[offset..slice_end].to_vec()
        } else {
            Vec::new()
        };
        let truncated = slice_end < total;
        let next_cursor = if truncated {
            Some(slice_end.to_string())
        } else {
            None
        };
        return Ok(json!({
            "path": resolved.relative,
            "entries": page,
            "total": total,
            "truncated": truncated,
            "nextCursor": next_cursor
        }));
    }
    execute_list_files(canonical_root, args)
}

pub fn execute_list_files(canonical_root: &Path, args: &Value) -> HostResult<Value> {
    let raw_path = args.get("path").and_then(|v| v.as_str()).unwrap_or(".");
    let depth = args
        .get("depth")
        .and_then(|v| v.as_u64())
        .unwrap_or(3)
        .clamp(1, 12) as usize;
    let limit = args
        .get("limit")
        .and_then(|v| v.as_u64())
        .unwrap_or(DEFAULT_LIST_LIMIT as u64)
        .clamp(1, MAX_LIST_LIMIT as u64) as usize;
    let offset = args
        .get("cursor")
        .and_then(|v| v.as_str())
        .and_then(|s| s.parse::<usize>().ok())
        .unwrap_or(0);

    let resolved = resolve_workspace_path(canonical_root, raw_path, true, false, true)?;
    if !resolved.absolute.exists() || !resolved.absolute.is_dir() {
        return Err(HostError::invalid_path(format!(
            "Directory '{}' does not exist",
            resolved.relative
        )));
    }

    let walker = build_workspace_walker(canonical_root, &resolved.absolute, Some(depth));
    let mut all_items = Vec::new();
    let explicitly_listing_gcb = resolved.relative.starts_with(".gcb");

    for entry in walker.flatten() {
        if entry.path() == resolved.absolute {
            continue;
        }
        let Ok(rel) = entry.path().strip_prefix(canonical_root) else {
            continue;
        };
        if !explicitly_listing_gcb && rel.starts_with(".gcb") {
            continue;
        }
        if is_sensitive_relative_path(rel) {
            continue;
        }
        let Ok(meta) = fs::symlink_metadata(entry.path()) else {
            continue;
        };
        if meta.file_type().is_symlink() {
            if let Ok(target) = fs::canonicalize(entry.path()) {
                if !target.starts_with(canonical_root) {
                    continue;
                }
            } else {
                continue;
            }
        }
        let kind = if meta.is_dir() { "dir" } else { "file" };
        let size = if meta.is_file() { meta.len() } else { 0 };
        all_items.push(json!({
            "path": rel.to_string_lossy().replace('\\', "/"),
            "kind": kind,
            "size": size
        }));
    }

    let total = all_items.len();
    let slice_end = (offset + limit).min(total);
    let page = if offset < total {
        all_items[offset..slice_end].to_vec()
    } else {
        Vec::new()
    };
    let truncated = slice_end < total;
    let next_cursor = if truncated {
        Some(slice_end.to_string())
    } else {
        None
    };

    Ok(json!({
        "path": resolved.relative,
        "entries": page,
        "total": total,
        "truncated": truncated,
        "nextCursor": next_cursor
    }))
}

pub fn execute_search(canonical_root: &Path, args: &Value) -> HostResult<Value> {
    execute_search_with_index(canonical_root, args, None)
}

pub fn execute_search_with_index(
    canonical_root: &Path,
    args: &Value,
    index_mgr: Option<&WorkspaceIndexManager>,
) -> HostResult<Value> {
    let mut queries: Vec<String> = Vec::new();
    if let Some(arr) = args.get("queries").and_then(|v| v.as_array()) {
        for q in arr {
            if let Some(s) = q.as_str().filter(|s| !s.is_empty()) {
                if s.len() > 256 {
                    return Err(HostError::invalid_args(
                        "search query exceeds maximum length of 256 characters",
                    ));
                }
                queries.push(s.to_string());
            }
        }
        if queries.is_empty() || queries.len() > 8 {
            return Err(HostError::invalid_args(
                "search 'queries' must contain 1..=8 non-empty strings",
            ));
        }
    } else {
        let query = args
            .get("query")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .ok_or_else(|| HostError::invalid_args("search requires non-empty 'query' or 'queries'"))?;
        if query.len() > 256 {
            return Err(HostError::invalid_args(
                "search query exceeds maximum length of 256 characters",
            ));
        }
        queries.push(query.to_string());
    }

    let is_multi_query = args.get("queries").is_some();
    let primary_query = queries[0].as_str();

    let mode = args.get("mode").and_then(|v| v.as_str()).unwrap_or_else(|| {
        if args.get("isRegex").and_then(|v| v.as_bool()) == Some(true) {
            "regex"
        } else {
            "literal"
        }
    });
    if !matches!(mode, "literal" | "regex" | "name") {
        return Err(HostError::invalid_args(
            "search 'mode' must be 'literal', 'regex', or 'name'",
        ));
    }

    let explicit_case = args.get("caseSensitive").and_then(|v| v.as_bool());
    let case_sensitive = if mode == "literal" {
        if is_multi_query {
            explicit_case.unwrap_or_else(|| queries.iter().any(|q| q.chars().any(|c| c.is_uppercase())))
        } else {
            compute_smart_case(primary_query, explicit_case)
        }
    } else {
        explicit_case.unwrap_or(true)
    };

    let limit = args
        .get("limit")
        .or_else(|| args.get("maxMatches"))
        .and_then(|v| v.as_u64())
        .unwrap_or(DEFAULT_SEARCH_LIMIT as u64)
        .clamp(1, MAX_SEARCH_LIMIT as u64) as usize;
    let offset = args
        .get("cursor")
        .and_then(|v| v.as_str())
        .and_then(|s| s.parse::<usize>().ok())
        .unwrap_or(0);
    let context_lines = args
        .get("contextLines")
        .and_then(|v| v.as_u64())
        .unwrap_or(0)
        .min(MAX_SEARCH_CONTEXT_LINES as u64) as usize;

    let raw_path_str = args
        .get("path")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let (scan_start, rel_prefix_filter, path_targets_gcb, single_target_file) =
        if let Some(p) = raw_path_str {
            let resolved = resolve_workspace_path(canonical_root, p, true, false, true)?;
            if !resolved.absolute.exists() {
                return Err(HostError::invalid_path(format!(
                    "Search path '{}' does not exist",
                    resolved.relative
                )));
            }
            let targets_gcb = resolved.relative.starts_with(".gcb");
            let is_file = resolved.absolute.is_file();
            let prefix = if resolved.relative == "." || resolved.relative.is_empty() {
                None
            } else {
                Some(resolved.relative.clone())
            };
            (resolved.absolute, prefix, targets_gcb, is_file)
        } else {
            (canonical_root.to_path_buf(), None, false, false)
        };

    let raw_glob_str = args
        .get("glob")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty());
    let allow_gcb = path_targets_gcb
        || raw_glob_str
            .map(|g| g.contains(".gcb"))
            .unwrap_or(false);

    let glob_matcher: Option<GlobMatcher> = if let Some(glob_pat) = raw_glob_str {
        let compiled = Glob::new(glob_pat)
            .map_err(|e| HostError::invalid_args(format!("Invalid glob pattern: {e}")))?
            .compile_matcher();
        Some(compiled)
    } else {
        None
    };

    let compiled_regex = if mode == "regex" {
        Some(
            RegexBuilder::new(primary_query)
                .case_insensitive(!case_sensitive)
                .size_limit(1 << 20)
                .dfa_size_limit(1 << 20)
                .build()
                .map_err(|e| HostError::invalid_args(format!("Invalid or too-complex regex: {e}")))?,
        )
    } else {
        None
    };

    let ac_literal = if mode == "literal" && (is_multi_query || !case_sensitive) {
        Some(
            AhoCorasickBuilder::new()
                .ascii_case_insensitive(!case_sensitive)
                .build(&queries)
                .map_err(|e| HostError::invalid_args(format!("Failed building search automaton: {e}")))?,
        )
    } else {
        None
    };
    let simd_finder = if mode == "literal" && !is_multi_query && case_sensitive {
        Some(memmem::Finder::new(primary_query.as_bytes()))
    } else {
        None
    };

    let deadline = Instant::now() + Duration::from_secs(15);

    // Gather candidate files (prefer warm in-memory WorkspaceIndex for sub-2ms lookup!)
    struct CandidateFile {
        abs_path: PathBuf,
        rel_norm: String,
        lower_path: String,
        size: u64,
        git_active: bool,
        frecency: f64,
    }

    let mut candidates: Vec<CandidateFile> = Vec::new();
    if single_target_file {
        if let Ok(rel) = scan_start.strip_prefix(canonical_root) {
            let rel_norm = rel.to_string_lossy().replace('\\', "/");
            if !is_sensitive_relative_path(rel) && (allow_gcb || !rel.starts_with(".gcb")) {
                if let Ok(meta) = fs::symlink_metadata(&scan_start) {
                    if meta.is_file() {
                        candidates.push(CandidateFile {
                            abs_path: scan_start.clone(),
                            lower_path: rel_norm.to_ascii_lowercase(),
                            rel_norm,
                            size: meta.len(),
                            git_active: false,
                            frecency: 0.0,
                        });
                    }
                }
            }
        }
    } else if let (Some(mgr), false) = (index_mgr, allow_gcb) {
        let idx = mgr.get_or_build_for_dir(canonical_root, &scan_start);
        let dir_prefix = rel_prefix_filter
            .as_deref()
            .map(|p| format!("{}/", p.trim_end_matches('/')));
        for entry in &idx.entries {
            if entry.is_dir {
                continue;
            }
            if let Some(ref pref) = dir_prefix {
                if !entry.relative_path.starts_with(pref) {
                    continue;
                }
            }
            if let Some(ref gm) = glob_matcher {
                if !gm.is_match(&entry.relative_path) {
                    continue;
                }
            }
            let frec = idx.frecency.get(&entry.relative_path).copied().unwrap_or(0.0);
            candidates.push(CandidateFile {
                abs_path: canonical_root.join(&entry.relative_path),
                rel_norm: entry.relative_path.clone(),
                lower_path: entry.lower_path.clone(),
                size: entry.size,
                git_active: entry.git_active,
                frecency: frec,
            });
        }
    } else {
        let walker = build_workspace_walker(canonical_root, &scan_start, None);
        for entry in walker.flatten() {
            if Instant::now() > deadline {
                return Err(HostError::timeout("Search timed out scanning workspace"));
            }
            let entry_path = entry.into_path();
            let Ok(rel) = entry_path.strip_prefix(canonical_root) else {
                continue;
            };
            if rel.as_os_str().is_empty() || is_sensitive_relative_path(rel) {
                continue;
            }
            if !allow_gcb && rel.starts_with(".gcb") {
                continue;
            }
            let rel_norm = rel.to_string_lossy().replace('\\', "/");
            if let Some(ref gm) = glob_matcher {
                if !gm.is_match(&rel_norm) {
                    continue;
                }
            }
            let Ok(meta) = fs::symlink_metadata(&entry_path) else {
                continue;
            };
            if meta.file_type().is_symlink() {
                if let Ok(resolved) = fs::canonicalize(&entry_path) {
                    if !resolved.starts_with(canonical_root) {
                        continue;
                    }
                } else {
                    continue;
                }
            }
            if !meta.is_file() {
                continue;
            }
            candidates.push(CandidateFile {
                abs_path: entry_path,
                lower_path: rel_norm.to_ascii_lowercase(),
                rel_norm,
                size: meta.len(),
                git_active: false,
                frecency: 0.0,
            });
        }
    }

    struct ScoredMatch {
        score: i64,
        path: String,
        line: usize,
        query_idx: usize,
        value: Value,
    }

    let mut scored_matches: Vec<ScoredMatch> = Vec::new();
    let mut scanned_files: usize = 0;
    let mut truncated = false;
    // Collect a generous ranking pool so top definitions are never starved by early alphabetical imports
    let collect_cap = (offset + limit + 1).max(300).min(1500);

    let queries_lower: Vec<String> = queries.iter().map(|q| q.to_ascii_lowercase()).collect();

    for cand in &candidates {
        if Instant::now() > deadline {
            return Err(HostError::timeout("Search timed out scanning workspace"));
        }
        if scanned_files >= 20_000 {
            truncated = true;
            break;
        }
        scanned_files += 1;

        if mode == "name" {
            for (qi, ql) in queries_lower.iter().enumerate() {
                if cand.lower_path.contains(ql.as_str()) {
                    let score = score_search_match(false, cand.git_active, cand.frecency, &cand.rel_norm)
                        + if cand.lower_path.ends_with(ql.as_str()) { 200 } else { 0 };
                    scored_matches.push(ScoredMatch {
                        score,
                        path: cand.rel_norm.clone(),
                        line: 1,
                        query_idx: qi,
                        value: json!({
                            "path": cand.rel_norm,
                            "line": 1,
                            "snippet": cand.rel_norm,
                            "query": queries[qi]
                        }),
                    });
                }
            }
            if scored_matches.len() >= collect_cap {
                truncated = true;
                break;
            }
            continue;
        }

        if cand.size > MAX_RAW_SEARCHABLE_FILE_BYTES {
            continue;
        }
        let Ok(bytes) = fs::read(&cand.abs_path) else {
            continue;
        };
        if bytes.contains(&0) {
            continue;
        }
        let Ok(content) = std::str::from_utf8(&bytes) else {
            continue;
        };

        let file_matches = match mode {
            "literal" => {
                if let Some(ref finder) = simd_finder {
                    finder.find(content.as_bytes()).is_some()
                } else if let Some(ref ac) = ac_literal {
                    ac.is_match(content)
                } else {
                    false
                }
            }
            "regex" => compiled_regex
                .as_ref()
                .map(|r| r.is_match(content))
                .unwrap_or(false),
            _ => false,
        };
        if !file_matches {
            continue;
        }
        if contains_secret_material(content).is_some() {
            continue;
        }

        let lines: Vec<&str> = content
            .split('\n')
            .map(|l| l.strip_suffix('\r').unwrap_or(l))
            .collect();

        for (idx, line) in lines.iter().enumerate() {
            let mut matched_q_indices: Vec<usize> = Vec::new();
            match mode {
                "literal" => {
                    if let Some(ref finder) = simd_finder {
                        if finder.find(line.as_bytes()).is_some() {
                            matched_q_indices.push(0);
                        }
                    } else if let Some(ref ac) = ac_literal {
                        for mat in ac.find_iter(line) {
                            let pid = mat.pattern().as_usize();
                            if !matched_q_indices.contains(&pid) {
                                matched_q_indices.push(pid);
                            }
                        }
                    }
                }
                "regex" => {
                    if compiled_regex.as_ref().map(|r| r.is_match(line)).unwrap_or(false) {
                        matched_q_indices.push(0);
                    }
                }
                _ => {}
            }

            if matched_q_indices.is_empty() {
                continue;
            }
            let is_def = is_definition_line(line);
            let score = score_search_match(is_def, cand.git_active, cand.frecency, &cand.rel_norm);
            let snippet: String = line.trim().chars().take(300).collect();

            for qi in matched_q_indices {
                let mut item = json!({
                    "path": cand.rel_norm,
                    "line": idx + 1,
                    "snippet": snippet
                });
                if is_multi_query {
                    item["query"] = json!(queries[qi]);
                }
                if is_def {
                    item["isDefinition"] = json!(true);
                }
                if context_lines > 0 {
                    let ctx_start = idx.saturating_sub(context_lines);
                    let ctx_end = (idx + context_lines).min(lines.len().saturating_sub(1));
                    let ctx: Vec<String> = (ctx_start..=ctx_end)
                        .map(|i| {
                            let clipped: String = lines[i].chars().take(240).collect();
                            format!("{}: {}", i + 1, clipped)
                        })
                        .collect();
                    item["context"] = json!(ctx);
                }
                scored_matches.push(ScoredMatch {
                    score,
                    path: cand.rel_norm.clone(),
                    line: idx + 1,
                    query_idx: qi,
                    value: item,
                });
                if scored_matches.len() >= collect_cap {
                    truncated = true;
                    break;
                }
            }
            if scored_matches.len() >= collect_cap {
                break;
            }
        }
        if scored_matches.len() >= collect_cap {
            break;
        }
    }

    // FFF-grade ranking: highest score first, deterministic path/line tie-break
    scored_matches.sort_by(|a, b| {
        b.score
            .cmp(&a.score)
            .then_with(|| a.path.cmp(&b.path))
            .then_with(|| a.line.cmp(&b.line))
    });

    // Zero-hit smart fallback (camelCase/snake_case/kebab-case variants + fuzzy path subsequence)
    let mut fallback_matches: Vec<Value> = Vec::new();
    let mut fallback_kind: Option<&'static str> = None;
    if scored_matches.is_empty() && mode != "regex" {
        let mut variants: Vec<String> = Vec::new();
        for q in &queries {
            for v in generate_case_variants(q) {
                if !variants.contains(&v) {
                    variants.push(v);
                }
            }
        }
        if mode == "literal" && !variants.is_empty() {
            if let Ok(ac_var) = AhoCorasickBuilder::new()
                .ascii_case_insensitive(true)
                .build(&variants)
            {
                for cand in candidates.iter().take(4000) {
                    if cand.size > MAX_RAW_SEARCHABLE_FILE_BYTES {
                        continue;
                    }
                    let Ok(bytes) = fs::read(&cand.abs_path) else {
                        continue;
                    };
                    if bytes.contains(&0) {
                        continue;
                    }
                    let Ok(content) = std::str::from_utf8(&bytes) else {
                        continue;
                    };
                    if !ac_var.is_match(content) || contains_secret_material(content).is_some() {
                        continue;
                    }
                    for (idx, raw_line) in content.split('\n').enumerate() {
                        let line = raw_line.strip_suffix('\r').unwrap_or(raw_line);
                        if let Some(m) = ac_var.find(line) {
                            let snippet: String = line.trim().chars().take(240).collect();
                            fallback_matches.push(json!({
                                "path": cand.rel_norm,
                                "line": idx + 1,
                                "snippet": snippet,
                                "matchedVariant": variants[m.pattern().as_usize()],
                                "fallback": "smart_fuzzy"
                            }));
                            if fallback_matches.len() >= 15 {
                                break;
                            }
                        }
                    }
                    if fallback_matches.len() >= 15 {
                        break;
                    }
                }
            }
        }
        if fallback_matches.is_empty() {
            let needle_lower = primary_query.to_ascii_lowercase();
            let mut fuzzy_paths: Vec<(i64, &CandidateFile)> = candidates
                .iter()
                .filter_map(|c| {
                    fuzzy_subsequence_score(&c.lower_path, &needle_lower).map(|sc| {
                        (
                            sc + score_search_match(false, c.git_active, c.frecency, &c.rel_norm) / 10,
                            c,
                        )
                    })
                })
                .collect();
            fuzzy_paths.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.rel_norm.cmp(&b.1.rel_norm)));
            for (_, cand) in fuzzy_paths.into_iter().take(12) {
                fallback_matches.push(json!({
                    "path": cand.rel_norm,
                    "line": 1,
                    "snippet": cand.rel_norm,
                    "fallback": "smart_fuzzy"
                }));
            }
        }
        if !fallback_matches.is_empty() {
            fallback_kind = Some("smart_fuzzy");
        }
    }

    let has_more = scored_matches.len() > offset + limit || truncated;
    let slice_end = (offset + limit).min(scored_matches.len());
    let page: Vec<Value> = if offset < scored_matches.len() {
        scored_matches[offset..slice_end]
            .iter()
            .map(|m| m.value.clone())
            .collect()
    } else {
        Vec::new()
    };
    let next_cursor = if scored_matches.len() > offset + limit {
        Some((offset + limit).to_string())
    } else {
        None
    };

    let mut resp = json!({
        "matches": page,
        "truncated": has_more,
        "nextCursor": next_cursor
    });
    if is_multi_query {
        let mut grouped: HashMap<String, Vec<Value>> = HashMap::new();
        for q in &queries {
            grouped.insert(q.clone(), Vec::new());
        }
        for m in scored_matches.iter().take(limit) {
            if let Some(bucket) = grouped.get_mut(&queries[m.query_idx]) {
                bucket.push(m.value.clone());
            }
        }
        resp["queryResults"] = json!(grouped);
    }
    if let Some(kind) = fallback_kind {
        resp["fallback"] = json!(kind);
        resp["fallbackMatches"] = json!(fallback_matches);
    }
    Ok(resp)
}

struct CachedReadFile {
    relative: String,
    full_hash: String,
    encoding: &'static str,
    line_ending: &'static str,
    text: String,
    total_lines: usize,
}

fn is_security_read_error(err: &HostError) -> bool {
    if matches!(err.code, ErrorCode::SensitiveFile | ErrorCode::PermissionDenied) {
        return true;
    }
    if err.code == ErrorCode::InvalidPath {
        let lower = err.message.to_ascii_lowercase();
        return lower.contains("escape")
            || lower.contains("absolute")
            || lower.contains("forbidden")
            || lower.contains("symlink")
            || lower.contains("reparse")
            || lower.contains("alternate data stream")
            || lower.contains("device name")
            || lower.contains("parent traversal");
    }
    false
}

fn load_and_validate_read_file(
    canonical_root: &Path,
    raw_path: &str,
) -> HostResult<(PathBuf, CachedReadFile)> {
    let resolved = resolve_workspace_path(canonical_root, raw_path, false, false, true)?;
    let file = fs::File::open(&resolved.absolute).map_err(|e| {
        HostError::invalid_path(format!("Cannot open file '{}': {e}", resolved.relative))
    })?;
    let meta = verify_opened_regular_file(&file, &resolved.absolute, canonical_root)?;
    if meta.len() > 8 * 1024 * 1024 {
        return Err(HostError::output_limit(format!(
            "File '{}' ({} bytes) exceeds 8 MiB text file safety cap",
            resolved.relative,
            meta.len()
        )));
    }

    let mut raw_bytes = Vec::with_capacity(meta.len() as usize);
    let mut reader = std::io::BufReader::new(file);
    reader.read_to_end(&mut raw_bytes).map_err(|e| {
        HostError::invalid_path(format!("Failed reading '{}': {e}", resolved.relative))
    })?;

    if raw_bytes.contains(&0) {
        return Err(HostError::invalid_args(format!(
            "Binary file '{}' rejected; read_files only supports UTF-8 text",
            resolved.relative
        )));
    }

    let has_bom = raw_bytes.starts_with(&[0xEF, 0xBB, 0xBF]);
    let body_bytes = if has_bom { &raw_bytes[3..] } else { &raw_bytes[..] };
    let text_str = std::str::from_utf8(body_bytes).map_err(|_| {
        HostError::invalid_args(format!(
            "File '{}' is not valid UTF-8 text",
            resolved.relative
        ))
    })?;

    if let Some(secret_kind) = contains_secret_material(text_str) {
        return Err(HostError::sensitive_file(format!(
            "File '{}' contains detected credential material ({secret_kind}) and cannot be sent to cloud AI",
            resolved.relative
        )));
    }

    let full_hash = compute_sha256_prefixed(&raw_bytes);
    let line_ending = if text_str.contains("\r\n") { "CRLF" } else { "LF" };
    let encoding = if has_bom { "utf-8-bom" } else { "utf-8" };
    let total_lines = if text_str.is_empty() {
        0
    } else {
        text_str.split('\n').count()
    };

    Ok((
        resolved.absolute,
        CachedReadFile {
            relative: resolved.relative,
            full_hash,
            encoding,
            line_ending,
            text: text_str.to_string(),
            total_lines,
        },
    ))
}

/// Water-filling fair-share allocator: satisfies all small file requests completely first,
/// then distributes remaining turn budget evenly across larger files (capped at `per_item_cap`)
/// so a single large file never starves sibling files in the same batch.
fn allocate_water_filling_budgets(
    demands: &[usize],
    total_budget: usize,
    per_item_cap: usize,
) -> Vec<usize> {
    let n = demands.len();
    let mut alloc = vec![0usize; n];
    if n == 0 || total_budget == 0 {
        return alloc;
    }
    let capped: Vec<usize> = demands.iter().map(|&d| d.min(per_item_cap)).collect();
    let mut active: Vec<usize> = (0..n).filter(|&i| capped[i] > 0).collect();
    let mut remaining = total_budget;

    while !active.is_empty() && remaining > 0 {
        let share = remaining / active.len();
        if share == 0 {
            for &idx in &active {
                if remaining == 0 {
                    break;
                }
                if alloc[idx] < capped[idx] {
                    alloc[idx] += 1;
                    remaining -= 1;
                }
            }
            break;
        }
        let mut next_active = Vec::with_capacity(active.len());
        let mut progressed = false;
        for &idx in &active {
            let need = capped[idx].saturating_sub(alloc[idx]);
            if need <= share {
                alloc[idx] += need;
                remaining = remaining.saturating_sub(need);
                progressed = true;
            } else {
                alloc[idx] += share;
                remaining = remaining.saturating_sub(share);
                next_active.push(idx);
                progressed = true;
            }
        }
        if !progressed {
            break;
        }
        active = next_active;
    }

    alloc
}

enum PreparedReadEntry {
    Loaded {
        cache_key: PathBuf,
        start_line: usize,
        requested_end_line: Option<usize>,
        outline_only: bool,
        demand_bytes: usize,
    },
    Failed {
        raw_path: String,
        error: HostError,
    },
}

pub fn execute_read_files(canonical_root: &Path, args: &Value) -> HostResult<Value> {
    let synthesized_files: Option<Vec<Value>> = if args.get("files").is_none() {
        args.get("paths").and_then(|v| v.as_array()).map(|paths| {
            let start_line = args.get("startLine").cloned();
            let end_line = args.get("endLine").cloned();
            let outline_only = args.get("outlineOnly").cloned();
            paths
                .iter()
                .map(|p| {
                    let mut obj = serde_json::Map::new();
                    obj.insert("path".to_string(), p.clone());
                    if let Some(ref s) = start_line {
                        obj.insert("startLine".to_string(), s.clone());
                    }
                    if let Some(ref e) = end_line {
                        obj.insert("endLine".to_string(), e.clone());
                    }
                    if let Some(ref o) = outline_only {
                        obj.insert("outlineOnly".to_string(), o.clone());
                    }
                    Value::Object(obj)
                })
                .collect()
        })
    } else {
        None
    };
    let files_arr = if let Some(ref syn) = synthesized_files {
        syn
    } else {
        args.get("files")
            .and_then(|v| v.as_array())
            .ok_or_else(|| HostError::invalid_args("read_files requires 'files' (or 'paths') array"))?
    };

    if files_arr.is_empty() || files_arr.len() > MAX_READ_FILES_BATCH {
        return Err(HostError::invalid_args(format!(
            "read_files accepts 1..={MAX_READ_FILES_BATCH} files per call"
        )));
    }

    let is_multi = files_arr.len() > 1;
    let mut file_cache: HashMap<PathBuf, CachedReadFile> = HashMap::new();
    let mut path_key_cache: HashMap<String, PathBuf> = HashMap::new();
    let mut entries: Vec<PreparedReadEntry> = Vec::with_capacity(files_arr.len());
    let mut loaded_count = 0usize;
    let mut first_error: Option<HostError> = None;

    // Pass 1: Load & validate all files (deduplicating repeated paths in the same call)
    // and compute exact requested byte demands for fair-share water-filling allocation.
    for item in files_arr {
        let raw_path = item
            .get("path")
            .and_then(|v| v.as_str())
            .ok_or_else(|| HostError::invalid_args("Each read_files item requires 'path'"))?;
        let start_line = item
            .get("startLine")
            .and_then(|v| v.as_u64())
            .unwrap_or(1)
            .max(1) as usize;
        let requested_end_line = item
            .get("endLine")
            .and_then(|v| v.as_u64())
            .map(|n| n.max(start_line as u64) as usize);
        let outline_only = item
            .get("outlineOnly")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);

        let cache_key = if let Some(existing_key) = path_key_cache.get(raw_path) {
            existing_key.clone()
        } else {
            match load_and_validate_read_file(canonical_root, raw_path) {
                Ok((abs_key, cached)) => {
                    path_key_cache.insert(raw_path.to_string(), abs_key.clone());
                    file_cache.entry(abs_key.clone()).or_insert(cached);
                    abs_key
                }
                Err(err) => {
                    if !is_multi || is_security_read_error(&err) {
                        return Err(err);
                    }
                    if first_error.is_none() {
                        first_error = Some(err.clone());
                    }
                    entries.push(PreparedReadEntry::Failed {
                        raw_path: raw_path.to_string(),
                        error: err,
                    });
                    continue;
                }
            }
        };

        let cached = &file_cache[&cache_key];
        let mut demand_bytes = 0usize;
        if cached.total_lines > 0 && start_line <= cached.total_lines {
            let max_idx = requested_end_line
                .unwrap_or(cached.total_lines)
                .min(cached.total_lines);
            let mut first = true;
            for (idx, raw_line) in cached.text.split('\n').enumerate() {
                let line_no = idx + 1;
                if line_no < start_line {
                    continue;
                }
                if line_no > max_idx {
                    break;
                }
                let line_str = raw_line.strip_suffix('\r').unwrap_or(raw_line);
                demand_bytes += line_str.len() + usize::from(!first);
                first = false;
                if demand_bytes >= PER_FILE_READ_BUDGET_BYTES {
                    demand_bytes = PER_FILE_READ_BUDGET_BYTES;
                    break;
                }
            }
        }

        loaded_count += 1;
        entries.push(PreparedReadEntry::Loaded {
            cache_key,
            start_line,
            requested_end_line,
            outline_only,
            demand_bytes: if outline_only { 3072 } else { demand_bytes },
        });
    }

    if loaded_count == 0 {
        if let Some(err) = first_error {
            return Err(err);
        }
    }

    // Pass 2: Allocate per-entry budgets via water-filling so small files are never truncated
    // and large files share the remaining 240 KiB budget fairly without 0-byte starvation.
    let demands: Vec<usize> = entries
        .iter()
        .map(|e| match e {
            PreparedReadEntry::Loaded { demand_bytes, .. } => *demand_bytes,
            PreparedReadEntry::Failed { .. } => 0,
        })
        .collect();
    let budgets = allocate_water_filling_budgets(
        &demands,
        PER_TURN_READ_BUDGET_BYTES,
        PER_FILE_READ_BUDGET_BYTES,
    );

    let mut results = Vec::with_capacity(entries.len());

    for (entry, file_budget) in entries.into_iter().zip(budgets.into_iter()) {
        match entry {
            PreparedReadEntry::Failed { raw_path, error } => {
                results.push(json!({
                    "path": raw_path,
                    "ok": false,
                    "error": {
                        "code": error.code,
                        "message": error.message,
                        "retryable": error.retryable
                    }
                }));
            }
            PreparedReadEntry::Loaded {
                cache_key,
                start_line,
                requested_end_line,
                outline_only,
                ..
            } => {
                let cached = &file_cache[&cache_key];
                let total_lines = cached.total_lines;
                if outline_only {
                    let mut outline_lines: Vec<String> = Vec::new();
                    let mut used = 0usize;
                    let mut outline_truncated = false;
                    for (idx, raw_line) in cached.text.split('\n').enumerate() {
                        let line = raw_line.strip_suffix('\r').unwrap_or(raw_line);
                        let trimmed = line.trim();
                        if trimmed.is_empty()
                            || trimmed.starts_with("//")
                            || (trimmed.starts_with('#') && !cached.relative.ends_with(".md"))
                        {
                            continue;
                        }
                        let is_heading = cached.relative.ends_with(".md") && trimmed.starts_with('#');
                        let indent = line.len() - line.trim_start().len();
                        let is_method_sig = indent <= 4
                            && (trimmed.starts_with("async ")
                                || trimmed.starts_with("public ")
                                || trimmed.starts_with("private ")
                                || trimmed.starts_with("protected ")
                                || trimmed.starts_with("static "))
                            && trimmed.contains('(')
                            && !trimmed.starts_with("if ")
                            && !trimmed.starts_with("for ")
                            && !trimmed.starts_with("while ");
                        if is_definition_line(line) || is_heading || is_method_sig {
                            let clipped: String = trimmed.chars().take(120).collect();
                            let entry_line = format!("L{}: {}", idx + 1, clipped);
                            if used + entry_line.len() + 1 > 3072 {
                                outline_truncated = true;
                                break;
                            }
                            used += entry_line.len() + 1;
                            outline_lines.push(entry_line);
                        }
                    }
                    results.push(json!({
                        "path": cached.relative,
                        "ok": true,
                        "outlineOnly": true,
                        "encoding": cached.encoding,
                        "lineEnding": cached.line_ending,
                        "hash": cached.full_hash,
                        "totalLines": total_lines,
                        "symbolCount": outline_lines.len(),
                        "truncated": outline_truncated,
                        "text": outline_lines.join("\n")
                    }));
                    continue;
                }
                let lines: Vec<&str> = cached
                    .text
                    .split('\n')
                    .map(|l| l.strip_suffix('\r').unwrap_or(l))
                    .collect();

                let mut selected_lines = Vec::new();
                let mut used_bytes: usize = 0;
                let mut truncated = false;
                let mut actual_end_line = start_line.saturating_sub(1);

                if total_lines > 0 && start_line <= total_lines {
                    let max_idx = requested_end_line.unwrap_or(total_lines).min(total_lines);
                    if file_budget == 0 {
                        truncated = true;
                    } else {
                        for line_no in start_line..=max_idx {
                            let line_str = lines[line_no - 1];
                            let needed = line_str.len() + usize::from(!selected_lines.is_empty());
                            if used_bytes + needed > file_budget && !selected_lines.is_empty() {
                                truncated = true;
                                break;
                            }
                            if needed > file_budget && selected_lines.is_empty() {
                                let mut cut = file_budget;
                                while cut > 0 && !line_str.is_char_boundary(cut) {
                                    cut -= 1;
                                }
                                selected_lines.push(&line_str[..cut]);
                                actual_end_line = line_no;
                                truncated = true;
                                break;
                            }
                            selected_lines.push(line_str);
                            used_bytes += needed;
                            actual_end_line = line_no;
                        }
                    }
                    if actual_end_line < max_idx
                        || requested_end_line.map(|e| e < total_lines).unwrap_or(false)
                    {
                        if actual_end_line < total_lines {
                            truncated = true;
                        }
                    }
                }

                let next_start_line = if truncated && actual_end_line < total_lines {
                    if selected_lines.is_empty() {
                        Some(start_line)
                    } else {
                        Some(actual_end_line + 1)
                    }
                } else {
                    None
                };

                let mut obj = json!({
                    "path": cached.relative,
                    "text": selected_lines.join("\n"),
                    "hash": cached.full_hash,
                    "startLine": if total_lines == 0 { 0 } else { start_line.min(total_lines) },
                    "endLine": if total_lines == 0 || selected_lines.is_empty() { 0 } else { actual_end_line },
                    "totalLines": total_lines,
                    "encoding": cached.encoding,
                    "lineEnding": cached.line_ending,
                    "truncated": truncated
                });
                if let Some(next_line) = next_start_line {
                    if let Some(map) = obj.as_object_mut() {
                        map.insert("nextStartLine".to_string(), json!(next_line));
                    }
                }
                results.push(obj);
            }
        }
    }

    Ok(json!({
        "files": results
    }))
}
