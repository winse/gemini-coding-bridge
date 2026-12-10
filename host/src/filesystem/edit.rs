use crate::error::{HostError, HostResult};
use crate::filesystem::compute_sha256_prefixed;
use crate::filesystem::safe_path::{resolve_workspace_path, verify_opened_regular_file};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::fs;
use std::io::{Read, Write};
use std::path::Path;
use tempfile::NamedTempFile;

#[derive(Debug, Clone)]
pub struct PreparedFileEdit {
    pub relative_path: String,
    pub expected_hash: String,
    pub diff_preview: String,
    pub added_lines: usize,
    pub removed_lines: usize,
    pub final_bytes: Vec<u8>,
}

#[derive(Debug, Clone)]
pub struct PreviewOutcome {
    pub summary: String,
    pub diff: String,
    pub expected_hashes: Vec<String>,
    pub before_hashes: HashMap<String, Option<String>>,
    pub files: Vec<Value>,
}

struct LoadedTextFile {
    raw_bytes: Vec<u8>,
    hash: String,
    has_bom: bool,
    uses_crlf: bool,
    normalized_lf: String,
}

fn load_existing_utf8_file(canonical_root: &Path, abs_path: &Path, rel: &str) -> HostResult<LoadedTextFile> {
    let file = fs::File::open(abs_path).map_err(|e| {
        HostError::invalid_path(format!("Target file '{rel}' does not exist or cannot be opened: {e}"))
    })?;
    let meta = verify_opened_regular_file(&file, abs_path, canonical_root)?;
    let mut raw_bytes = Vec::with_capacity(meta.len() as usize);
    let mut reader = std::io::BufReader::new(file);
    reader
        .read_to_end(&mut raw_bytes)
        .map_err(|e| HostError::invalid_path(format!("Failed reading '{rel}': {e}")))?;

    if raw_bytes.contains(&0) {
        return Err(HostError::invalid_args(format!(
            "Binary file '{rel}' cannot be edited as UTF-8 text"
        )));
    }
    let hash = compute_sha256_prefixed(&raw_bytes);
    let has_bom = raw_bytes.starts_with(&[0xEF, 0xBB, 0xBF]);
    let body = if has_bom { &raw_bytes[3..] } else { &raw_bytes[..] };
    let text = std::str::from_utf8(body)
        .map_err(|_| HostError::invalid_args(format!("File '{rel}' is not valid UTF-8")))?;
    let uses_crlf = text.contains("\r\n");
    let normalized_lf = text.replace("\r\n", "\n");

    Ok(LoadedTextFile {
        raw_bytes,
        hash,
        has_bom,
        uses_crlf,
        normalized_lf,
    })
}

fn encode_preserving_format(normalized_lf: &str, has_bom: bool, uses_crlf: bool) -> Vec<u8> {
    let formatted = if uses_crlf {
        normalized_lf.replace('\n', "\r\n")
    } else {
        normalized_lf.to_string()
    };
    let mut out = Vec::with_capacity(formatted.len() + if has_bom { 3 } else { 0 });
    if has_bom {
        out.extend_from_slice(&[0xEF, 0xBB, 0xBF]);
    }
    out.extend_from_slice(formatted.as_bytes());
    out
}

fn build_compact_diff(rel: &str, old_snippet: &str, new_snippet: &str) -> (String, usize, usize) {
    let old_lines: Vec<&str> = if old_snippet.is_empty() {
        Vec::new()
    } else {
        old_snippet.split('\n').collect()
    };
    let new_lines: Vec<&str> = if new_snippet.is_empty() {
        Vec::new()
    } else {
        new_snippet.split('\n').collect()
    };

    let mut diff = format!("--- a/{rel}\n+++ b/{rel}\n@@ -{},{} +{},{} @@\n", 1, old_lines.len(), 1, new_lines.len());
    for l in old_lines.iter().take(40) {
        diff.push('-');
        diff.push_str(l);
        diff.push('\n');
    }
    if old_lines.len() > 40 {
        diff.push_str(&format!("... ({} more removed lines)\n", old_lines.len() - 40));
    }
    for l in new_lines.iter().take(40) {
        diff.push('+');
        diff.push_str(l);
        diff.push('\n');
    }
    if new_lines.len() > 40 {
        diff.push_str(&format!("... ({} more added lines)\n", new_lines.len() - 40));
    }

    (diff, new_lines.len(), old_lines.len())
}

pub const MAX_EDIT_FILES_BATCH: usize = 16;

fn find_match_line_numbers(content: &str, needle: &str, max_hits: usize) -> Vec<usize> {
    let mut hits = Vec::new();
    let mut offset = 0usize;
    while let Some(pos) = content[offset..].find(needle) {
        let abs = offset + pos;
        let line_no = content[..abs].bytes().filter(|&b| b == b'\n').count() + 1;
        hits.push(line_no);
        if hits.len() >= max_hits {
            break;
        }
        offset = abs + needle.len().max(1);
    }
    hits
}

fn build_nearest_snippet_hint(content: &str, norm_old: &str) -> String {
    let old_lines: Vec<&str> = norm_old
        .split('\n')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .collect();
    if old_lines.is_empty() {
        return String::new();
    }
    // Pick the most distinctive anchor line (longest non-trivial line) first, else first line.
    let anchor = old_lines
        .iter()
        .copied()
        .max_by_key(|s| s.len())
        .unwrap_or(old_lines[0]);
    let file_lines: Vec<&str> = content.split('\n').collect();
    let anchor_lower = anchor.to_ascii_lowercase();

    let mut matched_idx = file_lines
        .iter()
        .position(|l| l.trim() == anchor)
        .or_else(|| file_lines.iter().position(|l| l.contains(anchor)));
    if matched_idx.is_none() && anchor_lower.len() >= 6 {
        matched_idx = file_lines
            .iter()
            .position(|l| l.to_ascii_lowercase().contains(&anchor_lower));
    }
    let Some(idx) = matched_idx else {
        return String::new();
    };

    let start = idx.saturating_sub(2);
    let end = (idx + 4).min(file_lines.len().saturating_sub(1));
    let excerpt: Vec<String> = (start..=end)
        .map(|i| {
            let clipped: String = file_lines[i].trim_end().chars().take(120).collect();
            format!("L{}: {}", i + 1, clipped)
        })
        .collect();
    format!(" Nearest lines: {}", excerpt.join(" | "))
}

struct WorkingFileEdit {
    relative_path: String,
    expected_hash: String,
    has_bom: bool,
    uses_crlf: bool,
    current_lf: String,
    diff_preview: String,
    added_lines: usize,
    removed_lines: usize,
}

pub fn prepare_edit_files(canonical_root: &Path, args: &Value) -> HostResult<(Vec<PreparedFileEdit>, PreviewOutcome)> {
    let edits_arr = args
        .get("edits")
        .and_then(|v| v.as_array())
        .ok_or_else(|| HostError::invalid_args("edit_files requires 'edits' array"))?;
    if edits_arr.is_empty() || edits_arr.len() > MAX_EDIT_FILES_BATCH {
        return Err(HostError::invalid_args(format!(
            "edit_files accepts 1..={MAX_EDIT_FILES_BATCH} edits per call"
        )));
    }

    let mut file_order: Vec<String> = Vec::new();
    let mut working_files: HashMap<String, WorkingFileEdit> = HashMap::new();
    let mut before_hashes = HashMap::new();

    for (hunk_idx, item) in edits_arr.iter().enumerate() {
        let raw_path = item
            .get("path")
            .and_then(|v| v.as_str())
            .ok_or_else(|| HostError::invalid_args("edit_files item missing 'path'"))?;
        let old_text = item
            .get("oldText")
            .and_then(|v| v.as_str())
            .ok_or_else(|| HostError::invalid_args("edit_files item missing 'oldText'"))?;
        let new_text = item
            .get("newText")
            .and_then(|v| v.as_str())
            .ok_or_else(|| HostError::invalid_args("edit_files item missing 'newText'"))?;
        let expected_hash = item
            .get("expectedHash")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .ok_or_else(|| HostError::invalid_args("edit_files item missing 'expectedHash'"))?;

        if old_text.is_empty() {
            return Err(HostError::invalid_args(
                "edit_files 'oldText' cannot be empty; use write_file to create new files",
            ));
        }

        let resolved = resolve_workspace_path(canonical_root, raw_path, false, true, true)?;
        let rel_key = resolved.relative.clone();

        if let Some(existing) = working_files.get(&rel_key) {
            if existing.expected_hash != expected_hash {
                return Err(HostError::file_changed(format!(
                    "File '{}' hash mismatch across hunks (expected {}, current {})",
                    rel_key, expected_hash, existing.expected_hash
                )));
            }
        } else {
            let loaded = load_existing_utf8_file(canonical_root, &resolved.absolute, &rel_key)?;
            let _ = &loaded.raw_bytes;
            if loaded.hash != expected_hash {
                return Err(HostError::file_changed(format!(
                    "File '{}' hash mismatch (expected {}, current {})",
                    rel_key, expected_hash, loaded.hash
                )));
            }
            before_hashes.insert(rel_key.clone(), Some(loaded.hash.clone()));
            file_order.push(rel_key.clone());
            working_files.insert(
                rel_key.clone(),
                WorkingFileEdit {
                    relative_path: rel_key.clone(),
                    expected_hash: loaded.hash,
                    has_bom: loaded.has_bom,
                    uses_crlf: loaded.uses_crlf,
                    current_lf: loaded.normalized_lf,
                    diff_preview: String::new(),
                    added_lines: 0,
                    removed_lines: 0,
                },
            );
        }

        let working = working_files.get_mut(&rel_key).unwrap();
        let norm_old = old_text.replace("\r\n", "\n");
        let norm_new = new_text.replace("\r\n", "\n");

        let match_count = working.current_lf.matches(&norm_old).count();
        if match_count == 0 {
            let hint = build_nearest_snippet_hint(&working.current_lf, &norm_old);
            return Err(HostError::patch_conflict(format!(
                "Exact target snippet 'oldText' (edit #{}) not found in '{}' (currentHash={}).{hint}",
                hunk_idx + 1,
                rel_key,
                working.expected_hash
            )));
        }
        if match_count > 1 {
            let lines = find_match_line_numbers(&working.current_lf, &norm_old, 8);
            let lines_str = lines
                .iter()
                .map(|n| n.to_string())
                .collect::<Vec<_>>()
                .join(", ");
            return Err(HostError::patch_conflict(format!(
                "Snippet 'oldText' (edit #{}) matched {match_count} locations in '{}' (lines {lines_str}); provide more surrounding context",
                hunk_idx + 1,
                rel_key
            )));
        }

        working.current_lf = working.current_lf.replacen(&norm_old, &norm_new, 1);
        let (diff_preview, added, removed) = build_compact_diff(&rel_key, &norm_old, &norm_new);
        working.diff_preview.push_str(&diff_preview);
        working.added_lines += added;
        working.removed_lines += removed;
    }

    let mut prepared = Vec::with_capacity(file_order.len());
    let mut expected_hashes = Vec::with_capacity(file_order.len());
    let mut combined_diff = String::new();
    let mut file_metas = Vec::with_capacity(file_order.len());

    for rel_key in file_order {
        let working = working_files.remove(&rel_key).unwrap();
        let final_bytes =
            encode_preserving_format(&working.current_lf, working.has_bom, working.uses_crlf);
        combined_diff.push_str(&working.diff_preview);
        expected_hashes.push(format!("{}:{}", working.relative_path, working.expected_hash));
        file_metas.push(json!({
            "path": working.relative_path,
            "expectedHash": working.expected_hash,
            "addedLines": working.added_lines,
            "removedLines": working.removed_lines
        }));
        prepared.push(PreparedFileEdit {
            relative_path: working.relative_path,
            expected_hash: working.expected_hash,
            diff_preview: working.diff_preview,
            added_lines: working.added_lines,
            removed_lines: working.removed_lines,
            final_bytes,
        });
    }

    let summary = format!("修改 {} 个文件", prepared.len());
    Ok((
        prepared,
        PreviewOutcome {
            summary,
            diff: combined_diff,
            expected_hashes,
            before_hashes,
            files: file_metas,
        },
    ))
}

pub fn prepare_write_file(canonical_root: &Path, args: &Value) -> HostResult<(PreparedFileEdit, PreviewOutcome)> {
    let raw_path = args
        .get("path")
        .and_then(|v| v.as_str())
        .ok_or_else(|| HostError::invalid_args("write_file requires 'path'"))?;
    let content = args
        .get("content")
        .and_then(|v| v.as_str())
        .ok_or_else(|| HostError::invalid_args("write_file requires 'content'"))?;
    let expected_hash = args
        .get("expectedHash")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty());

    let resolved = resolve_workspace_path(canonical_root, raw_path, false, true, true)?;
    let exists = resolved.absolute.exists();

    let (has_bom, uses_crlf, old_norm, current_hash_opt) = if exists {
        let loaded = load_existing_utf8_file(canonical_root, &resolved.absolute, &resolved.relative)?;
        let Some(exp) = expected_hash else {
            return Err(HostError::patch_conflict(format!(
                "File '{}' already exists; provide 'expectedHash' to overwrite safely",
                resolved.relative
            )));
        };
        if loaded.hash != exp {
            return Err(HostError::file_changed(format!(
                "File '{}' hash mismatch (expected {}, current {})",
                resolved.relative, exp, loaded.hash
            )));
        }
        (loaded.has_bom, loaded.uses_crlf, loaded.normalized_lf, Some(loaded.hash))
    } else {
        if expected_hash.is_some() {
            return Err(HostError::file_changed(format!(
                "File '{}' does not exist but 'expectedHash' was specified",
                resolved.relative
            )));
        }
        (false, content.contains("\r\n"), String::new(), None)
    };

    let norm_new = content.replace("\r\n", "\n");
    let final_bytes = encode_preserving_format(&norm_new, has_bom, uses_crlf);
    let (diff_preview, added, removed) = build_compact_diff(&resolved.relative, &old_norm, &norm_new);

    let hash_token = format!(
        "{}:{}",
        resolved.relative,
        current_hash_opt.as_deref().unwrap_or("NEW")
    );
    let mut before_hashes = HashMap::new();
    before_hashes.insert(resolved.relative.clone(), current_hash_opt.clone());

    let action_label = if exists { "覆盖文件" } else { "新建文件" };
    let summary = format!("{action_label} {}", resolved.relative);

    let edit = PreparedFileEdit {
        relative_path: resolved.relative.clone(),
        expected_hash: current_hash_opt.unwrap_or_default(),
        diff_preview: diff_preview.clone(),
        added_lines: added,
        removed_lines: removed,
        final_bytes,
    };
    let outcome = PreviewOutcome {
        summary,
        diff: diff_preview,
        expected_hashes: vec![hash_token],
        before_hashes,
        files: vec![json!({
            "path": resolved.relative,
            "isNew": !exists,
            "addedLines": added,
            "removedLines": removed
        })],
    };

    Ok((edit, outcome))
}

fn atomic_write_and_verify(
    canonical_root: &Path,
    rel_path: &str,
    expected_existing_hash: Option<&str>,
    final_bytes: &[u8],
) -> HostResult<String> {
    let resolved = resolve_workspace_path(canonical_root, rel_path, false, true, true)?;
    if let Some(exp_hash) = expected_existing_hash {
        let current = load_existing_utf8_file(canonical_root, &resolved.absolute, &resolved.relative)?;
        if current.hash != exp_hash {
            return Err(HostError::file_changed(format!(
                "Concurrent modification detected on '{}' before write commit",
                resolved.relative
            )));
        }
    } else if resolved.absolute.exists() {
        return Err(HostError::file_changed(format!(
            "File '{}' was created concurrently before write_file commit",
            resolved.relative
        )));
    }

    let parent = resolved
        .absolute
        .parent()
        .ok_or_else(|| HostError::invalid_path("Invalid file parent directory"))?;
    fs::create_dir_all(parent)
        .map_err(|e| HostError::permission_denied(format!("Failed creating directory: {e}")))?;

    let existing_perms = fs::metadata(&resolved.absolute).ok().map(|m| m.permissions());

    let mut temp = NamedTempFile::new_in(parent)
        .map_err(|e| HostError::permission_denied(format!("Failed creating temp file: {e}")))?;
    temp.write_all(final_bytes)
        .map_err(|e| HostError::permission_denied(format!("Failed writing temp file: {e}")))?;
    temp.as_file()
        .sync_all()
        .map_err(|e| HostError::permission_denied(format!("Failed syncing temp file: {e}")))?;

    if let Some(perms) = existing_perms {
        let _ = temp.as_file().set_permissions(perms);
    }

    temp.persist(&resolved.absolute).map_err(|e| {
        HostError::permission_denied(format!(
            "Atomic file replacement failed for '{}': {}",
            resolved.relative, e.error
        ))
    })?;

    let read_back = fs::read(&resolved.absolute).map_err(|e| {
        HostError::unknown_outcome(format!(
            "Write persisted but read-back verification failed for '{}': {e}",
            resolved.relative
        ))
    })?;
    let expected_new_hash = compute_sha256_prefixed(final_bytes);
    let actual_new_hash = compute_sha256_prefixed(&read_back);
    if actual_new_hash != expected_new_hash {
        return Err(HostError::unknown_outcome(format!(
            "Read-back SHA-256 mismatch on '{}'",
            resolved.relative
        )));
    }

    Ok(actual_new_hash)
}

pub fn commit_prepared_edits(
    canonical_root: &Path,
    edits: &[PreparedFileEdit],
) -> Result<(Value, HashMap<String, String>), (HostError, Value)> {
    let mut completed = Vec::new();
    let mut after_hashes = HashMap::new();

    for (idx, item) in edits.iter().enumerate() {
        let exp_opt = if item.expected_hash.is_empty() {
            None
        } else {
            Some(item.expected_hash.as_str())
        };
        let _ = &item.diff_preview;
        match atomic_write_and_verify(canonical_root, &item.relative_path, exp_opt, &item.final_bytes) {
            Ok(new_hash) => {
                after_hashes.insert(item.relative_path.clone(), new_hash.clone());
                completed.push(json!({
                    "path": item.relative_path,
                    "status": "applied",
                    "newHash": new_hash,
                    "addedLines": item.added_lines,
                    "removedLines": item.removed_lines
                }));
            }
            Err(err) => {
                let remaining: Vec<String> = edits[idx..]
                    .iter()
                    .map(|e| e.relative_path.clone())
                    .collect();
                let partial = json!({
                    "completed": completed,
                    "remaining": remaining
                });
                return Err((err, partial));
            }
        }
    }

    Ok((
        json!({
            "files": completed
        }),
        after_hashes,
    ))
}
