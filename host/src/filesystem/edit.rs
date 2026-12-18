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
    pub rename_to: Option<String>,
    pub expected_hash: String,
    pub applied_strategy: String,
    pub diff_preview: String,
    pub added_lines: usize,
    pub removed_lines: usize,
    pub before_bytes: Option<Vec<u8>>,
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

    let mut diff = format!(
        "--- a/{rel}\n+++ b/{rel}\n@@ -{},{} +{},{} @@\n",
        1,
        old_lines.len(),
        1,
        new_lines.len()
    );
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

/// V6 P1.2: Return up to 30 lines of real numbered source around the nearest anchor line for single-round self-healing.
fn build_nearest_snippet_hint(content: &str, norm_old: &str) -> String {
    let old_lines: Vec<&str> = norm_old
        .split('\n')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .collect();
    if old_lines.is_empty() {
        return String::new();
    }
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

    let start = idx.saturating_sub(14);
    let end = (idx + 15).min(file_lines.len().saturating_sub(1));
    let excerpt: Vec<String> = (start..=end)
        .map(|i| {
            let clipped: String = file_lines[i].trim_end().chars().take(160).collect();
            format!("L{}: {}", i + 1, clipped)
        })
        .collect();
    format!(" Nearest lines: {}", excerpt.join(" | "))
}

fn leading_ws(line: &str) -> &str {
    let byte_len = line
        .bytes()
        .take_while(|&b| b == b' ' || b == b'\t')
        .count();
    &line[..byte_len]
}

fn common_leading_indent(lines: &[&str]) -> String {
    let mut common: Option<&str> = None;
    for l in lines {
        if l.trim().is_empty() {
            continue;
        }
        let ws = leading_ws(l);
        common = Some(match common {
            None => ws,
            Some(prev) => {
                let mut len = 0;
                for (a, b) in prev.bytes().zip(ws.bytes()) {
                    if a == b {
                        len += 1;
                    } else {
                        break;
                    }
                }
                &prev[..len]
            }
        });
    }
    common.unwrap_or("").to_string()
}

fn rebase_indentation(new_text: &str, old_base: &str, target_base: &str) -> String {
    if old_base == target_base {
        return new_text.to_string();
    }
    new_text
        .split('\n')
        .map(|line| {
            if line.trim().is_empty() {
                line.to_string()
            } else if let Some(rest) = line.strip_prefix(old_base) {
                format!("{target_base}{rest}")
            } else {
                format!("{target_base}{}", line.trim_start_matches([' ', '\t']))
            }
        })
        .collect::<Vec<_>>()
        .join("\n")
}

/// Apply 3-level progressive matching:
/// Level 1: exact LF substring match
/// Level 2: trim-end line match (ignores trailing horizontal whitespace)
/// Level 3: relative-indentation rebasing match (matches dedented lines and rebases newText indent)
fn apply_progressive_text_edit(
    current_lf: &str,
    norm_old: &str,
    norm_new: &str,
    replace_all: bool,
    occurrence: Option<usize>,
    rel_key: &str,
    hunk_idx: usize,
    current_hash: &str,
) -> HostResult<(String, &'static str)> {
    // Level 1: Exact LF match
    let exact_positions: Vec<usize> = current_lf
        .match_indices(norm_old)
        .map(|(pos, _)| pos)
        .collect();
    if !exact_positions.is_empty() {
        return apply_span_replacements(
            current_lf,
            &exact_positions
                .into_iter()
                .map(|p| (p, p + norm_old.len(), norm_new.to_string()))
                .collect::<Vec<_>>(),
            replace_all,
            occurrence,
            rel_key,
            hunk_idx,
            current_hash,
            "exact",
        );
    }

    // Prepare line byte offsets for Level 2 & Level 3
    let file_lines: Vec<&str> = current_lf.split('\n').collect();
    let old_lines: Vec<&str> = norm_old.split('\n').collect();
    if old_lines.is_empty() || old_lines.len() > file_lines.len() {
        let hint = build_nearest_snippet_hint(current_lf, norm_old);
        return Err(HostError::patch_conflict(format!(
            "Exact target snippet 'oldText' (edit #{}) not found in '{}' (currentHash={}).{hint}",
            hunk_idx + 1,
            rel_key,
            current_hash
        )));
    }

    let mut line_starts = Vec::with_capacity(file_lines.len());
    let mut cursor = 0usize;
    for l in &file_lines {
        line_starts.push(cursor);
        cursor += l.len() + 1; // +1 for '\n'
    }

    let line_span = |start_line_idx: usize, line_count: usize| -> (usize, usize) {
        let s = line_starts[start_line_idx];
        let last_idx = start_line_idx + line_count - 1;
        let e = line_starts[last_idx] + file_lines[last_idx].len();
        (s, e)
    };

    // Level 2: Trim-end line match (ignores trailing spaces/tabs on each line)
    let old_trim_end: Vec<&str> = old_lines
        .iter()
        .map(|l| l.trim_end_matches([' ', '\t']))
        .collect();
    let mut trim_spans: Vec<(usize, usize, String)> = Vec::new();
    for i in 0..=file_lines.len() - old_lines.len() {
        let ok = (0..old_lines.len())
            .all(|j| file_lines[i + j].trim_end_matches([' ', '\t']) == old_trim_end[j]);
        if ok {
            let (s, e) = line_span(i, old_lines.len());
            trim_spans.push((s, e, norm_new.to_string()));
        }
    }
    if !trim_spans.is_empty() {
        return apply_span_replacements(
            current_lf,
            &trim_spans,
            replace_all,
            occurrence,
            rel_key,
            hunk_idx,
            current_hash,
            "trim_end",
        );
    }

    // Level 3: Relative-Indentation Rebasing match
    let old_base = common_leading_indent(&old_lines);
    let old_dedented: Vec<String> = old_lines
        .iter()
        .map(|l| {
            let trimmed_end = l.trim_end_matches([' ', '\t']);
            if trimmed_end.trim().is_empty() {
                String::new()
            } else {
                trimmed_end
                    .strip_prefix(&old_base)
                    .unwrap_or(trimmed_end)
                    .to_string()
            }
        })
        .collect();

    let mut indent_spans: Vec<(usize, usize, String)> = Vec::new();
    for i in 0..=file_lines.len() - old_lines.len() {
        let window = &file_lines[i..i + old_lines.len()];
        let target_base = common_leading_indent(window);
        let ok = (0..old_lines.len()).all(|j| {
            let cand = window[j].trim_end_matches([' ', '\t']);
            if cand.trim().is_empty() {
                old_dedented[j].is_empty()
            } else {
                cand.strip_prefix(&target_base).unwrap_or(cand) == old_dedented[j]
            }
        });
        if ok {
            let (s, e) = line_span(i, old_lines.len());
            let rebased_new = rebase_indentation(norm_new, &old_base, &target_base);
            indent_spans.push((s, e, rebased_new));
        }
    }
    if !indent_spans.is_empty() {
        return apply_span_replacements(
            current_lf,
            &indent_spans,
            replace_all,
            occurrence,
            rel_key,
            hunk_idx,
            current_hash,
            "indent_rebase",
        );
    }

    let hint = build_nearest_snippet_hint(current_lf, norm_old);
    Err(HostError::patch_conflict(format!(
        "Exact target snippet 'oldText' (edit #{}) not found in '{}' (currentHash={}).{hint}",
        hunk_idx + 1,
        rel_key,
        current_hash
    )))
}

fn apply_span_replacements(
    content: &str,
    spans: &[(usize, usize, String)],
    replace_all: bool,
    occurrence: Option<usize>,
    rel_key: &str,
    hunk_idx: usize,
    current_hash: &str,
    strategy: &'static str,
) -> HostResult<(String, &'static str)> {
    let selected: Vec<&(usize, usize, String)> = if replace_all {
        spans.iter().collect()
    } else if let Some(occ) = occurrence {
        if occ == 0 || occ > spans.len() {
            return Err(HostError::patch_conflict(format!(
                "Requested occurrence {occ} for edit #{} in '{}' (currentHash={}), but found {} match(es)",
                hunk_idx + 1,
                rel_key,
                current_hash,
                spans.len()
            )));
        }
        vec![&spans[occ - 1]]
    } else if spans.len() > 1 {
        let lines: Vec<String> = spans
            .iter()
            .take(8)
            .map(|(s, _, _)| (content[..*s].bytes().filter(|&b| b == b'\n').count() + 1).to_string())
            .collect();
        return Err(HostError::patch_conflict(format!(
            "Snippet 'oldText' (edit #{}) matched {} locations in '{}' (lines {}, currentHash={}); provide more surrounding context, replaceAll:true, or occurrence:N",
            hunk_idx + 1,
            spans.len(),
            rel_key,
            lines.join(", "),
            current_hash
        )));
    } else {
        vec![&spans[0]]
    };

    let mut out = String::with_capacity(content.len());
    let mut last = 0usize;
    for (s, e, rep) in selected {
        if *s < last {
            continue;
        }
        out.push_str(&content[last..*s]);
        out.push_str(rep);
        last = *e;
    }
    out.push_str(&content[last..]);
    Ok((out, strategy))
}

struct WorkingFileEdit {
    relative_path: String,
    rename_to: Option<String>,
    expected_hash: String,
    has_bom: bool,
    uses_crlf: bool,
    before_bytes: Vec<u8>,
    current_lf: String,
    applied_strategy: String,
    diff_preview: String,
    added_lines: usize,
    removed_lines: usize,
}

pub fn prepare_edit_files(
    canonical_root: &Path,
    args: &Value,
) -> HostResult<(Vec<PreparedFileEdit>, PreviewOutcome)> {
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
        let old_text_opt = item.get("oldText").and_then(|v| v.as_str());
        let new_text_opt = item.get("newText").and_then(|v| v.as_str());
        let expected_hash_opt = item
            .get("expectedHash")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty());
        let replace_all = item
            .get("replaceAll")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        let occurrence = item
            .get("occurrence")
            .and_then(|v| v.as_u64())
            .map(|n| n as usize);
        let start_line = item
            .get("startLine")
            .and_then(|v| v.as_u64())
            .map(|n| n as usize);
        let end_line = item
            .get("endLine")
            .and_then(|v| v.as_u64())
            .map(|n| n as usize);
        let rename_to_raw = item
            .get("renameTo")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty());

        let is_line_range_mode = old_text_opt.is_none() && start_line.is_some();
        let is_rename_only =
            old_text_opt.is_none() && start_line.is_none() && rename_to_raw.is_some();

        if !is_line_range_mode && !is_rename_only {
            let old_t = old_text_opt.ok_or_else(|| {
                HostError::invalid_args(
                    "edit_files item requires 'oldText' (or 'startLine'+'endLine' or 'renameTo')",
                )
            })?;
            if old_t.is_empty() {
                return Err(HostError::invalid_args(
                    "edit_files 'oldText' cannot be empty; use write_file to create new files",
                ));
            }
            if new_text_opt.is_none() {
                return Err(HostError::invalid_args("edit_files item missing 'newText'"));
            }
        }
        if is_line_range_mode && expected_hash_opt.is_none() {
            return Err(HostError::invalid_args(
                "edit_files line-range replacement (startLine/endLine without oldText) requires 'expectedHash'",
            ));
        }
        if is_line_range_mode && new_text_opt.is_none() {
            return Err(HostError::invalid_args(
                "edit_files line-range replacement requires 'newText'",
            ));
        }

        let resolved = resolve_workspace_path(canonical_root, raw_path, false, true, true)?;
        let rel_key = resolved.relative.clone();

        let rename_to_rel = if let Some(rt) = rename_to_raw {
            let dest = resolve_workspace_path(canonical_root, rt, false, true, true)?;
            if dest.relative != rel_key && dest.absolute.exists() {
                return Err(HostError::patch_conflict(format!(
                    "Cannot rename '{}' to '{}': destination already exists",
                    rel_key, dest.relative
                )));
            }
            Some(dest.relative)
        } else {
            None
        };

        if let Some(existing) = working_files.get(&rel_key) {
            if let Some(exp) = expected_hash_opt {
                if existing.expected_hash != exp {
                    return Err(HostError::file_changed(format!(
                        "File '{}' hash mismatch across hunks (expected {}, current {})",
                        rel_key, exp, existing.expected_hash
                    )));
                }
            }
        } else {
            let loaded = load_existing_utf8_file(canonical_root, &resolved.absolute, &rel_key)?;
            if let Some(exp) = expected_hash_opt {
                if loaded.hash != exp {
                    return Err(HostError::file_changed(format!(
                        "File '{}' hash mismatch (expected {}, current {})",
                        rel_key, exp, loaded.hash
                    )));
                }
            }
            before_hashes.insert(rel_key.clone(), Some(loaded.hash.clone()));
            file_order.push(rel_key.clone());
            working_files.insert(
                rel_key.clone(),
                WorkingFileEdit {
                    relative_path: rel_key.clone(),
                    rename_to: None,
                    expected_hash: loaded.hash,
                    has_bom: loaded.has_bom,
                    uses_crlf: loaded.uses_crlf,
                    before_bytes: loaded.raw_bytes,
                    current_lf: loaded.normalized_lf,
                    applied_strategy: "exact".to_string(),
                    diff_preview: String::new(),
                    added_lines: 0,
                    removed_lines: 0,
                },
            );
        }

        let working = working_files.get_mut(&rel_key).unwrap();
        if let Some(dest_rel) = rename_to_rel {
            working.rename_to = Some(dest_rel.clone());
            if is_rename_only {
                working.applied_strategy = "rename".to_string();
                working
                    .diff_preview
                    .push_str(&format!("rename from {rel_key}\nrename to {dest_rel}\n"));
                continue;
            }
        }

        if is_line_range_mode {
            let sl = start_line.unwrap().max(1);
            let lines: Vec<&str> = working.current_lf.split('\n').collect();
            let el = end_line.unwrap_or(sl).max(sl);
            if sl > lines.len() || el > lines.len() {
                return Err(HostError::patch_conflict(format!(
                    "Line range {}..={} out of bounds for '{}' (totalLines={}, currentHash={})",
                    sl,
                    el,
                    rel_key,
                    lines.len(),
                    working.expected_hash
                )));
            }
            let old_block = lines[sl - 1..el].join("\n");
            let norm_new = new_text_opt.unwrap().replace("\r\n", "\n");
            let mut rebuilt: Vec<String> = Vec::with_capacity(lines.len());
            for l in &lines[..sl - 1] {
                rebuilt.push((*l).to_string());
            }
            if !norm_new.is_empty() {
                rebuilt.push(norm_new.clone());
            }
            for l in &lines[el..] {
                rebuilt.push((*l).to_string());
            }
            working.current_lf = rebuilt.join("\n");
            working.applied_strategy = "line_range".to_string();
            let (diff_preview, added, removed) = build_compact_diff(&rel_key, &old_block, &norm_new);
            working.diff_preview.push_str(&diff_preview);
            working.added_lines += added;
            working.removed_lines += removed;
        } else {
            let norm_old = old_text_opt.unwrap().replace("\r\n", "\n");
            let norm_new = new_text_opt.unwrap().replace("\r\n", "\n");
            let (updated_lf, strategy) = apply_progressive_text_edit(
                &working.current_lf,
                &norm_old,
                &norm_new,
                replace_all,
                occurrence,
                &rel_key,
                hunk_idx,
                &working.expected_hash,
            )?;
            working.current_lf = updated_lf;
            working.applied_strategy = strategy.to_string();
            let (diff_preview, added, removed) = build_compact_diff(&rel_key, &norm_old, &norm_new);
            working.diff_preview.push_str(&diff_preview);
            working.added_lines += added;
            working.removed_lines += removed;
        }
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
        let mut meta = json!({
            "path": working.relative_path,
            "expectedHash": working.expected_hash,
            "appliedStrategy": working.applied_strategy,
            "addedLines": working.added_lines,
            "removedLines": working.removed_lines
        });
        if let Some(ref dest) = working.rename_to {
            meta["renameTo"] = json!(dest);
        }
        file_metas.push(meta);
        prepared.push(PreparedFileEdit {
            relative_path: working.relative_path,
            rename_to: working.rename_to,
            expected_hash: working.expected_hash,
            applied_strategy: working.applied_strategy,
            diff_preview: working.diff_preview,
            added_lines: working.added_lines,
            removed_lines: working.removed_lines,
            before_bytes: Some(working.before_bytes),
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

pub fn prepare_write_file(
    canonical_root: &Path,
    args: &Value,
) -> HostResult<(PreparedFileEdit, PreviewOutcome)> {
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
    let allow_overwrite = args
        .get("overwrite")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);

    let resolved = resolve_workspace_path(canonical_root, raw_path, false, true, true)?;
    let exists = resolved.absolute.exists();

    let (has_bom, uses_crlf, old_norm, current_hash_opt, before_bytes_opt) = if exists {
        let loaded = load_existing_utf8_file(canonical_root, &resolved.absolute, &resolved.relative)?;
        if let Some(exp) = expected_hash {
            if loaded.hash != exp {
                return Err(HostError::file_changed(format!(
                    "File '{}' hash mismatch (expected {}, current {})",
                    resolved.relative, exp, loaded.hash
                )));
            }
        } else if !allow_overwrite {
            return Err(HostError::patch_conflict(format!(
                "File '{}' already exists; provide 'expectedHash' to overwrite safely",
                resolved.relative
            )));
        }
        (
            loaded.has_bom,
            loaded.uses_crlf,
            loaded.normalized_lf,
            Some(loaded.hash),
            Some(loaded.raw_bytes),
        )
    } else {
        if expected_hash.is_some() {
            return Err(HostError::file_changed(format!(
                "File '{}' does not exist but 'expectedHash' was specified",
                resolved.relative
            )));
        }
        (false, content.contains("\r\n"), String::new(), None, None)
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
        rename_to: None,
        expected_hash: current_hash_opt.unwrap_or_default(),
        applied_strategy: if exists { "overwrite" } else { "create" }.to_string(),
        diff_preview: diff_preview.clone(),
        added_lines: added,
        removed_lines: removed,
        before_bytes: before_bytes_opt,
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
        if !perms.readonly() {
            let _ = temp.as_file().set_permissions(perms);
        }
    }

    crate::filesystem::persist_temp_file_atomic(temp, &resolved.absolute).map_err(|e| {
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

/// V6 P1.2: Atomically roll back committed edits in memory when inline `verify` fails with `rollbackOnFail: true`.
pub fn rollback_prepared_edits(canonical_root: &Path, edits: &[PreparedFileEdit]) -> HostResult<Vec<Value>> {
    let mut restored = Vec::new();
    for item in edits.iter().rev() {
        if let Some(ref dest_rel) = item.rename_to {
            if dest_rel != &item.relative_path {
                if let Ok(dest_resolved) = resolve_workspace_path(canonical_root, dest_rel, false, true, true) {
                    let _ = fs::remove_file(&dest_resolved.absolute);
                }
            }
        }
        let src_resolved = resolve_workspace_path(canonical_root, &item.relative_path, false, true, true)?;
        if let Some(ref orig_bytes) = item.before_bytes {
            let parent = src_resolved
                .absolute
                .parent()
                .ok_or_else(|| HostError::invalid_path("Invalid parent dir during rollback"))?;
            let _ = fs::create_dir_all(parent);
            let mut temp = NamedTempFile::new_in(parent)
                .map_err(|e| HostError::permission_denied(format!("Rollback temp failed: {e}")))?;
            temp.write_all(orig_bytes)
                .map_err(|e| HostError::permission_denied(format!("Rollback write failed: {e}")))?;
            let _ = temp.as_file().sync_all();
            crate::filesystem::persist_temp_file_atomic(temp, &src_resolved.absolute)
                .map_err(|e| HostError::permission_denied(format!("Rollback persist failed: {}", e.error)))?;
            let hash = compute_sha256_prefixed(orig_bytes);
            restored.push(json!({
                "path": item.relative_path,
                "restored": true,
                "currentHash": hash
            }));
        } else {
            // Newly created file: remove it
            let _ = fs::remove_file(&src_resolved.absolute);
            restored.push(json!({
                "path": item.relative_path,
                "removed": true
            }));
        }
    }
    Ok(restored)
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

        let write_result = if let Some(ref dest_rel) = item.rename_to {
            if dest_rel != &item.relative_path {
                // Verify source hash before writing destination, then remove source
                let src_res = resolve_workspace_path(canonical_root, &item.relative_path, false, true, true);
                match src_res.and_then(|sr| {
                    if let Some(exp_h) = exp_opt {
                        let cur = load_existing_utf8_file(canonical_root, &sr.absolute, &sr.relative)?;
                        if cur.hash != exp_h {
                            return Err(HostError::file_changed(format!(
                                "Concurrent modification detected on '{}' before rename",
                                sr.relative
                            )));
                        }
                    }
                    let new_hash = atomic_write_and_verify(canonical_root, dest_rel, None, &item.final_bytes)?;
                    fs::remove_file(&sr.absolute).map_err(|e| {
                        HostError::permission_denied(format!(
                            "Renamed to '{dest_rel}' but failed removing old '{}': {e}",
                            sr.relative
                        ))
                    })?;
                    Ok((dest_rel.clone(), new_hash, Some(item.relative_path.clone())))
                }) {
                    Ok(v) => Ok(v),
                    Err(e) => Err(e),
                }
            } else {
                atomic_write_and_verify(canonical_root, &item.relative_path, exp_opt, &item.final_bytes)
                    .map(|h| (item.relative_path.clone(), h, None))
            }
        } else {
            atomic_write_and_verify(canonical_root, &item.relative_path, exp_opt, &item.final_bytes)
                .map(|h| (item.relative_path.clone(), h, None))
        };

        match write_result {
            Ok((final_path, new_hash, renamed_from)) => {
                after_hashes.insert(final_path.clone(), new_hash.clone());
                let mut entry = json!({
                    "path": final_path,
                    "status": "applied",
                    "newHash": new_hash,
                    "appliedStrategy": item.applied_strategy,
                    "addedLines": item.added_lines,
                    "removedLines": item.removed_lines
                });
                if let Some(old_p) = renamed_from {
                    entry["renamedFrom"] = json!(old_p);
                }
                completed.push(entry);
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
