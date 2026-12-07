use crate::error::{HostError, HostResult};
use crate::filesystem::compute_sha256_prefixed;
use crate::filesystem::safe_path::{resolve_workspace_path, verify_opened_regular_file};
use crate::policy::{contains_secret_material, is_sensitive_relative_path};
use globset::{Glob, GlobMatcher};
use ignore::WalkBuilder;
use regex::RegexBuilder;
use serde_json::{json, Value};
use std::fs;
use std::io::Read;
use std::path::Path;
use std::time::{Duration, Instant};

pub const MAX_READ_FILES_BATCH: usize = 4;
pub const PER_FILE_READ_BUDGET_BYTES: usize = 32 * 1024; // 32 KiB per SPEC 11.3
pub const PER_TURN_READ_BUDGET_BYTES: usize = 48 * 1024; // 48 KiB per SPEC 11.3
pub const MAX_RAW_SEARCHABLE_FILE_BYTES: u64 = 2 * 1024 * 1024; // 2 MiB text scan cap
pub const DEFAULT_LIST_LIMIT: usize = 200;
pub const DEFAULT_SEARCH_LIMIT: usize = 50;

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

pub fn execute_list_files(canonical_root: &Path, args: &Value) -> HostResult<Value> {
    let raw_path = args.get("path").and_then(|v| v.as_str()).unwrap_or(".");
    let depth = args
        .get("depth")
        .and_then(|v| v.as_u64())
        .unwrap_or(2)
        .clamp(1, 8) as usize;
    let limit = args
        .get("limit")
        .and_then(|v| v.as_u64())
        .unwrap_or(DEFAULT_LIST_LIMIT as u64)
        .clamp(1, 500) as usize;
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
    let query = args
        .get("query")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| HostError::invalid_args("search requires non-empty 'query'"))?;
    if query.len() > 256 {
        return Err(HostError::invalid_args(
            "search query exceeds maximum length of 256 characters",
        ));
    }

    let mode = args.get("mode").and_then(|v| v.as_str()).unwrap_or("literal");
    if !matches!(mode, "literal" | "regex" | "name") {
        return Err(HostError::invalid_args(
            "search 'mode' must be 'literal', 'regex', or 'name'",
        ));
    }

    let limit = args
        .get("limit")
        .and_then(|v| v.as_u64())
        .unwrap_or(DEFAULT_SEARCH_LIMIT as u64)
        .clamp(1, 200) as usize;
    let offset = args
        .get("cursor")
        .and_then(|v| v.as_str())
        .and_then(|s| s.parse::<usize>().ok())
        .unwrap_or(0);

    let raw_glob_str = args
        .get("glob")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty());
    let glob_targets_gcb = raw_glob_str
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
            RegexBuilder::new(query)
                .size_limit(1 << 20)
                .dfa_size_limit(1 << 20)
                .build()
                .map_err(|e| HostError::invalid_args(format!("Invalid or too-complex regex: {e}")))?,
        )
    } else {
        None
    };

    let deadline = Instant::now() + Duration::from_secs(5);
    let walker = build_workspace_walker(canonical_root, canonical_root, None);
    let mut matches = Vec::new();
    let mut scanned_files: usize = 0;
    let mut truncated = false;
    let target_collect = offset + limit + 1;

    for entry in walker.flatten() {
        if Instant::now() > deadline {
            return Err(HostError::timeout("Search timed out scanning workspace"));
        }
        if scanned_files >= 5_000 {
            truncated = true;
            break;
        }
        let Ok(rel) = entry.path().strip_prefix(canonical_root) else {
            continue;
        };
        if rel.as_os_str().is_empty() || is_sensitive_relative_path(rel) {
            continue;
        }
        if !glob_targets_gcb && rel.starts_with(".gcb") {
            continue;
        }
        let rel_norm = rel.to_string_lossy().replace('\\', "/");
        if let Some(ref gm) = glob_matcher {
            if !gm.is_match(&rel_norm) {
                continue;
            }
        }

        let Ok(meta) = fs::symlink_metadata(entry.path()) else {
            continue;
        };
        if meta.file_type().is_symlink() {
            if let Ok(resolved) = fs::canonicalize(entry.path()) {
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

        scanned_files += 1;
        if mode == "name" {
            if rel_norm.to_lowercase().contains(&query.to_lowercase()) {
                matches.push(json!({
                    "path": rel_norm,
                    "line": 1,
                    "snippet": rel_norm
                }));
                if matches.len() >= target_collect {
                    truncated = true;
                    break;
                }
            }
            continue;
        }

        if meta.len() > MAX_RAW_SEARCHABLE_FILE_BYTES {
            continue;
        }
        let Ok(bytes) = fs::read(entry.path()) else {
            continue;
        };
        if bytes.contains(&0) {
            continue;
        }
        let Ok(content) = std::str::from_utf8(&bytes) else {
            continue;
        };
        if contains_secret_material(content).is_some() {
            continue;
        }

        for (idx, line) in content.lines().enumerate() {
            let matched = match mode {
                "literal" => line.contains(query),
                "regex" => compiled_regex.as_ref().map(|r| r.is_match(line)).unwrap_or(false),
                _ => false,
            };
            if matched {
                let snippet: String = line.trim().chars().take(200).collect();
                matches.push(json!({
                    "path": rel_norm,
                    "line": idx + 1,
                    "snippet": snippet
                }));
                if matches.len() >= target_collect {
                    truncated = true;
                    break;
                }
            }
        }
        if matches.len() >= target_collect {
            break;
        }
    }

    let has_more = matches.len() > offset + limit || truncated;
    let slice_end = (offset + limit).min(matches.len());
    let page = if offset < matches.len() {
        matches[offset..slice_end].to_vec()
    } else {
        Vec::new()
    };
    let next_cursor = if matches.len() > offset + limit {
        Some((offset + limit).to_string())
    } else {
        None
    };

    Ok(json!({
        "matches": page,
        "truncated": has_more,
        "nextCursor": next_cursor
    }))
}

pub fn execute_read_files(canonical_root: &Path, args: &Value) -> HostResult<Value> {
    let files_arr = args
        .get("files")
        .and_then(|v| v.as_array())
        .ok_or_else(|| HostError::invalid_args("read_files requires 'files' array"))?;

    if files_arr.is_empty() || files_arr.len() > MAX_READ_FILES_BATCH {
        return Err(HostError::invalid_args(format!(
            "read_files accepts 1..={MAX_READ_FILES_BATCH} files per call"
        )));
    }

    let mut remaining_turn_budget = PER_TURN_READ_BUDGET_BYTES;
    let mut results = Vec::with_capacity(files_arr.len());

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
        let text = std::str::from_utf8(body_bytes).map_err(|_| {
            HostError::invalid_args(format!(
                "File '{}' is not valid UTF-8 text",
                resolved.relative
            ))
        })?;

        if let Some(secret_kind) = contains_secret_material(text) {
            return Err(HostError::sensitive_file(format!(
                "File '{}' contains detected credential material ({secret_kind}) and cannot be sent to cloud AI",
                resolved.relative
            )));
        }

        let full_hash = compute_sha256_prefixed(&raw_bytes);
        let line_ending = if text.contains("\r\n") { "CRLF" } else { "LF" };
        let encoding = if has_bom { "utf-8-bom" } else { "utf-8" };

        let lines: Vec<&str> = text.split('\n').map(|l| l.strip_suffix('\r').unwrap_or(l)).collect();
        let total_lines = if text.is_empty() { 0 } else { lines.len() };

        let file_budget = PER_FILE_READ_BUDGET_BYTES.min(remaining_turn_budget);
        let mut selected_lines = Vec::new();
        let mut used_bytes: usize = 0;
        let mut truncated = false;
        let mut actual_end_line = start_line.saturating_sub(1);

        if total_lines > 0 && start_line <= total_lines {
            let max_idx = requested_end_line.unwrap_or(total_lines).min(total_lines);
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
                    used_bytes += cut;
                    actual_end_line = line_no;
                    truncated = true;
                    break;
                }
                selected_lines.push(line_str);
                used_bytes += needed;
                actual_end_line = line_no;
            }
            if actual_end_line < max_idx || requested_end_line.map(|e| e < total_lines).unwrap_or(false) {
                if actual_end_line < total_lines {
                    truncated = true;
                }
            }
        }

        remaining_turn_budget = remaining_turn_budget.saturating_sub(used_bytes);
        let next_start_line = if truncated && actual_end_line < total_lines {
            Some(actual_end_line + 1)
        } else {
            None
        };

        results.push(json!({
            "path": resolved.relative,
            "text": selected_lines.join("\n"),
            "hash": full_hash,
            "startLine": if total_lines == 0 { 0 } else { start_line.min(total_lines) },
            "endLine": if total_lines == 0 { 0 } else { actual_end_line },
            "totalLines": total_lines,
            "encoding": encoding,
            "lineEnding": line_ending,
            "truncated": truncated,
            "nextStartLine": next_start_line
        }));
    }

    Ok(json!({
        "files": results
    }))
}
