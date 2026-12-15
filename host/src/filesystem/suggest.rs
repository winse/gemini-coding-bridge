use crate::error::{HostError, HostResult};
use crate::filesystem::compute_sha256_prefixed;
use crate::filesystem::index::{is_definition_line, is_likely_test_path, WorkspaceIndexManager};
use crate::filesystem::safe_path::{resolve_workspace_path, verify_opened_regular_file};
use crate::policy::{contains_secret_material, is_sensitive_relative_path};
use serde_json::{json, Value};
use std::fs;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};

pub const DEFAULT_SUGGEST_LIMIT: usize = 24;
pub const MAX_SUGGEST_LIMIT: usize = 50;
pub const MAX_MENTIONS_PER_REQUEST: usize = 24;
pub const DEFAULT_MAX_FULL_FILE_BYTES: usize = 32 * 1024;
pub const DEFAULT_MAX_TOTAL_INLINE_BYTES: usize = 64 * 1024;
pub const HARD_MAX_RESOLVE_FRAME_BYTES: usize = 160 * 1024;
pub const DEFAULT_FILE_CHUNK_BYTES: usize = 96 * 1024;
pub const MAX_FILE_CHUNK_BYTES: usize = 96 * 1024;
pub const MAX_ATTACHMENT_FILE_BYTES: u64 = 10 * 1024 * 1024;
const MAX_DIRECTORY_SUMMARY_ENTRIES: usize = 80;
const OUTLINE_MAX_BYTES: usize = 3072;

#[derive(Debug, Clone)]
pub struct SuggestWorkspaceSpec {
    pub workspace_id: String,
    pub folder_name: String,
    pub canonical_root: PathBuf,
    pub is_primary: bool,
}

const BASE64_ALPHABET: &[u8; 64] =
    b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

pub fn encode_base64(input: &[u8]) -> String {
    if input.is_empty() {
        return String::new();
    }
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
        let triple = (b0 << 16) | (b1 << 8) | b2;

        out.push(BASE64_ALPHABET[((triple >> 18) & 0x3F) as usize] as char);
        out.push(BASE64_ALPHABET[((triple >> 12) & 0x3F) as usize] as char);
        if chunk.len() > 1 {
            out.push(BASE64_ALPHABET[((triple >> 6) & 0x3F) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(BASE64_ALPHABET[(triple & 0x3F) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

fn guess_mime_type(rel_path: &str) -> (&'static str, bool) {
    let lower = rel_path.to_ascii_lowercase();
    let ext = lower
        .rsplit_once('.')
        .map(|(_, e)| e)
        .unwrap_or("");
    match ext {
        "png" => ("image/png", true),
        "jpg" | "jpeg" => ("image/jpeg", true),
        "webp" => ("image/webp", true),
        "gif" => ("image/gif", true),
        "bmp" => ("image/bmp", true),
        "ico" => ("image/x-icon", true),
        "avif" => ("image/avif", true),
        "pdf" => ("application/pdf", false),
        "json" => ("application/json", false),
        "csv" => ("text/csv", false),
        "md" | "markdown" => ("text/markdown", false),
        "html" | "htm" => ("text/html", false),
        "css" => ("text/css", false),
        "xml" | "svg" => ("text/xml", false),
        "zip" => ("application/zip", false),
        "gz" | "tgz" => ("application/gzip", false),
        "wasm" => ("application/wasm", false),
        _ => ("text/plain", false),
    }
}

fn is_always_binary_extension(rel_path: &str) -> bool {
    let lower = rel_path.to_ascii_lowercase();
    let ext = lower.rsplit_once('.').map(|(_, e)| e).unwrap_or("");
    matches!(
        ext,
        "png"
            | "jpg"
            | "jpeg"
            | "webp"
            | "gif"
            | "bmp"
            | "ico"
            | "avif"
            | "pdf"
            | "zip"
            | "gz"
            | "tgz"
            | "tar"
            | "7z"
            | "rar"
            | "exe"
            | "dll"
            | "so"
            | "dylib"
            | "wasm"
            | "class"
            | "jar"
            | "parquet"
            | "avro"
            | "sqlite"
            | "db"
            | "ttf"
            | "otf"
            | "woff"
            | "woff2"
            | "mp3"
            | "mp4"
            | "wav"
            | "webm"
            | "docx"
            | "xlsx"
            | "pptx"
    )
}

fn strip_trailing_line_range(raw: &str) -> &str {
    // Strip `:120`, `:120-180`, `#L120`, `#L120-L180`, `#L120-180`
    if let Some((head, tail)) = raw.rsplit_once("#L") {
        if !head.is_empty() && is_line_range_tail(tail) {
            return head;
        }
    }
    if let Some((head, tail)) = raw.rsplit_once("#l") {
        if !head.is_empty() && is_line_range_tail(tail) {
            return head;
        }
    }
    if let Some((head, tail)) = raw.rsplit_once(':') {
        // Guard against Windows drive letters like `C:`
        if head.len() > 1 && is_line_range_tail(tail) {
            return head;
        }
    }
    raw
}

fn is_line_range_tail(tail: &str) -> bool {
    if tail.is_empty() {
        return false;
    }
    if let Some((a, b)) = tail.split_once('-') {
        let b_clean = b.strip_prefix('L').or_else(|| b.strip_prefix('l')).unwrap_or(b);
        !a.is_empty()
            && a.chars().all(|c| c.is_ascii_digit())
            && (b_clean.is_empty() || b_clean.chars().all(|c| c.is_ascii_digit()))
    } else {
        tail.chars().all(|c| c.is_ascii_digit())
    }
}

fn strip_matching_workspace_root(query_norm: &str, workspaces: &[SuggestWorkspaceSpec]) -> String {
    let q_clean = query_norm.trim_start_matches('@').trim();
    let q_lower = q_clean.to_ascii_lowercase();
    for ws in workspaces {
        let mut root_norm = ws.canonical_root.to_string_lossy().replace('\\', "/");
        if let Some(stripped) = root_norm.strip_prefix("//?/") {
            root_norm = stripped.to_string();
        }
        let root_trimmed = root_norm.trim_end_matches('/');
        if root_trimmed.is_empty() {
            continue;
        }
        let prefix_with_slash = format!("{}/", root_trimmed.to_ascii_lowercase());
        if q_lower.starts_with(&prefix_with_slash) {
            return q_clean[prefix_with_slash.len()..].to_string();
        }
    }
    q_clean.to_string()
}

fn entry_file_bonus(rel_path: &str) -> i64 {
    match rel_path {
        "README.md" | "Cargo.toml" | "package.json" | "pyproject.toml" | "go.mod" | "AGENTS.md" => {
            130
        }
        "docs/SPEC.md" | "docs/ADR.md" | "tsconfig.json" => 95,
        _ => {
            if rel_path.starts_with("src/main.")
                || rel_path.starts_with("src/lib.")
                || rel_path.starts_with("src/index.")
                || rel_path.ends_with("/main.rs")
                || rel_path.ends_with("/main.ts")
            {
                80
            } else {
                0
            }
        }
    }
}

fn char_to_utf16_offsets(s: &str) -> Vec<usize> {
    let mut offsets = Vec::with_capacity(s.chars().count() + 1);
    let mut cur = 0usize;
    for ch in s.chars() {
        offsets.push(cur);
        cur += ch.len_utf16();
    }
    offsets.push(cur);
    offsets
}

fn expand_char_indices_to_utf16(s: &str, char_indices: &[usize]) -> Vec<usize> {
    if char_indices.is_empty() {
        return Vec::new();
    }
    let chars: Vec<char> = s.chars().collect();
    let offsets = char_to_utf16_offsets(s);
    let mut out = Vec::with_capacity(char_indices.len());
    for &ci in char_indices {
        if ci < chars.len() {
            let start = offsets[ci];
            let len = chars[ci].len_utf16();
            for u in start..(start + len) {
                out.push(u);
            }
        }
    }
    out
}

/// Matches segmented path queries like `wb/ui` against `extension/entrypoints/workbench/ui.ts`
/// and returns matched char indices in `rel_path` if every query segment matches a path segment prefix
/// (or fuzzy acronym/boundary prefix) in order.
fn match_path_segments(rel_path: &str, query_lower: &str) -> Option<(i64, Vec<usize>)> {
    if !query_lower.contains('/') {
        return None;
    }
    let q_segs: Vec<&str> = query_lower.split('/').filter(|s| !s.is_empty()).collect();
    if q_segs.is_empty() {
        return None;
    }

    let path_chars: Vec<char> = rel_path.chars().collect();
    let lower_chars: Vec<char> = path_chars.iter().map(|c| c.to_ascii_lowercase()).collect();

    // Split path into (segment_start_char_idx, segment_end_char_idx)
    let mut p_segs: Vec<(usize, usize)> = Vec::new();
    let mut seg_start = 0usize;
    for (idx, &ch) in path_chars.iter().enumerate() {
        if ch == '/' {
            if idx > seg_start {
                p_segs.push((seg_start, idx));
            }
            seg_start = idx + 1;
        }
    }
    if seg_start < path_chars.len() {
        p_segs.push((seg_start, path_chars.len()));
    }
    if q_segs.len() > p_segs.len() {
        return None;
    }

    let mut matched_chars = Vec::new();
    let mut p_cursor = 0usize;
    let mut exact_seg_matches = 0i64;
    let mut matched_last_seg = false;

    for (qi, q_seg) in q_segs.iter().enumerate() {
        let q_chars: Vec<char> = q_seg.chars().collect();
        let mut found_seg = false;
        while p_cursor < p_segs.len() {
            let (s_start, s_end) = p_segs[p_cursor];
            let seg_slice = &lower_chars[s_start..s_end];
            if let Some(sub_indices) = match_within_segment(seg_slice, &q_chars) {
                if seg_slice.len() >= q_chars.len() && seg_slice[..q_chars.len()] == q_chars[..] {
                    exact_seg_matches += 1;
                }
                for si in sub_indices {
                    matched_chars.push(s_start + si);
                }
                // Highlight the `/` separator right before this segment if we already matched an earlier segment
                if qi > 0 && s_start > 0 && path_chars[s_start - 1] == '/' {
                    matched_chars.push(s_start - 1);
                }
                if p_cursor + 1 == p_segs.len() && qi + 1 == q_segs.len() {
                    matched_last_seg = true;
                }
                p_cursor += 1;
                found_seg = true;
                break;
            }
            p_cursor += 1;
        }
        if !found_seg {
            return None;
        }
    }

    matched_chars.sort_unstable();
    matched_chars.dedup();
    let mut score = 1050 + exact_seg_matches * 90;
    if matched_last_seg {
        score += 180;
    }
    Some((score, matched_chars))
}

fn match_within_segment(seg_lower: &[char], needle: &[char]) -> Option<Vec<usize>> {
    if needle.is_empty() || needle.len() > seg_lower.len() {
        return None;
    }
    // 1. Direct prefix match
    if seg_lower[..needle.len()] == needle[..] {
        return Some((0..needle.len()).collect());
    }
    // 2. Contiguous substring inside segment
    for start in 1..=(seg_lower.len() - needle.len()) {
        if seg_lower[start..(start + needle.len())] == needle[..] {
            return Some((start..(start + needle.len())).collect());
        }
    }
    // 3. Word-boundary / subsequence inside segment (e.g. `wb` -> `workbench`)
    let mut indices = Vec::with_capacity(needle.len());
    let mut cursor = 0usize;
    for &nc in needle {
        let mut hit = None;
        while cursor < seg_lower.len() {
            if seg_lower[cursor] == nc {
                hit = Some(cursor);
                cursor += 1;
                break;
            }
            cursor += 1;
        }
        indices.push(hit?);
    }
    Some(indices)
}

fn fuzzy_subsequence_with_indices(haystack: &str, needle_lower: &str) -> Option<(i64, Vec<usize>)> {
    if needle_lower.is_empty() {
        return None;
    }
    let h_orig: Vec<char> = haystack.chars().collect();
    let h: Vec<char> = h_orig.iter().map(|c| c.to_ascii_lowercase()).collect();
    let n: Vec<char> = needle_lower.chars().collect();
    if n.len() > h.len() {
        return None;
    }

    // Prefer matching inside basename first if the entire needle fits as a subsequence of basename
    let basename_start = h_orig
        .iter()
        .rposition(|&c| c == '/')
        .map(|idx| idx + 1)
        .unwrap_or(0);
    if basename_start > 0 && h.len() - basename_start >= n.len() {
        if let Some((base_score, base_rel_indices)) =
            greedy_boundary_subsequence(&h[basename_start..], &n)
        {
            let shifted: Vec<usize> = base_rel_indices
                .into_iter()
                .map(|i| basename_start + i)
                .collect();
            return Some((base_score + 140 - (h.len() as i64 / 5), shifted));
        }
    }

    let (raw_score, indices) = greedy_boundary_subsequence(&h, &n)?;
    Some((raw_score - (h.len() as i64 / 4), indices))
}

fn greedy_boundary_subsequence(h: &[char], n: &[char]) -> Option<(i64, Vec<usize>)> {
    let mut hi = 0usize;
    let mut score = 0i64;
    let mut consecutive = 0i64;
    let mut last_idx: Option<usize> = None;
    let mut indices = Vec::with_capacity(n.len());

    for &nc in n {
        // Look ahead: if there's both an immediate non-boundary match and a nearby boundary/consecutive match,
        // prefer consecutive or word-boundary match!
        let mut best_hit: Option<usize> = None;
        let mut scan = hi;
        while scan < h.len() {
            if h[scan] == nc {
                if best_hit.is_none() {
                    best_hit = Some(scan);
                }
                let is_consecutive = last_idx.map(|p| scan == p + 1).unwrap_or(false);
                let is_boundary =
                    scan == 0 || matches!(h[scan - 1], '/' | '_' | '-' | '.');
                if is_consecutive || is_boundary {
                    best_hit = Some(scan);
                    break;
                }
            }
            scan += 1;
        }
        let idx = best_hit?;
        hi = idx + 1;
        indices.push(idx);

        score += 10;
        if let Some(prev) = last_idx {
            if idx == prev + 1 {
                consecutive += 1;
                score += 14 + consecutive * 4;
            } else {
                consecutive = 0;
                score -= ((idx - prev) as i64).min(8);
            }
        }
        if idx == 0 || matches!(h[idx - 1], '/' | '_' | '-' | '.') {
            score += 20;
        }
        last_idx = Some(idx);
    }
    Some((score, indices))
}

fn score_candidate_against_query(
    rel_path: &str,
    lower_path: &str,
    is_dir: bool,
    git_active: bool,
    frecency: f64,
    is_primary: bool,
    query_lower: &str,
    query_mentions_test: bool,
) -> Option<(i64, Vec<usize>)> {
    let basename_byte_start = lower_path.rfind('/').map(|i| i + 1).unwrap_or(0);
    let basename_lower = &lower_path[basename_byte_start..];
    let path_chars: Vec<char> = rel_path.chars().collect();
    let basename_char_start = rel_path[..basename_byte_start].chars().count();
    let q_char_len = query_lower.chars().count();

    let (mut tier_score, char_indices): (i64, Vec<usize>) = if basename_lower == query_lower {
        (
            2000,
            (basename_char_start..(basename_char_start + q_char_len)).collect(),
        )
    } else if basename_lower.starts_with(query_lower) {
        let stem_exact = basename_lower
            .split_once('.')
            .map(|(stem, _)| stem == query_lower)
            .unwrap_or(false);
        (
            if stem_exact { 1650 } else { 1400 },
            (basename_char_start..(basename_char_start + q_char_len)).collect(),
        )
    } else if let Some((seg_score, seg_indices)) = match_path_segments(rel_path, query_lower) {
        (seg_score, seg_indices)
    } else if let Some(pos_in_base) = basename_lower.find(query_lower) {
        let c_start =
            basename_char_start + basename_lower[..pos_in_base].chars().count();
        (950, (c_start..(c_start + q_char_len)).collect())
    } else if let Some(pos_in_full) = lower_path.find(query_lower) {
        let c_start = lower_path[..pos_in_full].chars().count();
        (800, (c_start..(c_start + q_char_len)).collect())
    } else if let Some((f_score, f_indices)) = fuzzy_subsequence_with_indices(rel_path, query_lower)
    {
        (f_score, f_indices)
    } else {
        return None;
    };

    if git_active {
        tier_score += 300;
    }
    tier_score += ((frecency * 45.0) as i64).min(400);
    if is_primary {
        tier_score += 20;
    }
    if !is_dir {
        tier_score += 15;
    }
    if !query_mentions_test && is_likely_test_path(rel_path) {
        tier_score -= 100;
    }
    tier_score -= (path_chars.len() as i64) / 4;

    Some((tier_score, expand_char_indices_to_utf16(rel_path, &char_indices)))
}

pub fn execute_suggest_workspace_files(
    workspaces: &[SuggestWorkspaceSpec],
    index_mgr: &WorkspaceIndexManager,
    params: &Value,
) -> HostResult<Value> {
    if workspaces.is_empty() {
        return Ok(json!({
            "items": [],
            "totalIndexed": 0,
            "indexWarm": true
        }));
    }

    let raw_query = params
        .get("query")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let limit = params
        .get("limit")
        .and_then(|v| v.as_u64())
        .map(|v| (v as usize).clamp(1, MAX_SUGGEST_LIMIT))
        .unwrap_or(DEFAULT_SUGGEST_LIMIT);
    let include_dirs = params
        .get("includeDirs")
        .and_then(|v| v.as_bool())
        .unwrap_or(true);

    // Normalize slashes, strip accidental `@` or pasted absolute workspace root, and strip `:L1-L2`
    let norm_slashes = raw_query.trim().replace('\\', "/");
    let root_stripped = strip_matching_workspace_root(&norm_slashes, workspaces);
    let range_stripped = strip_trailing_line_range(&root_stripped);
    let clean_query = range_stripped.trim_start_matches("./");

    // Multi-folder `<folderName>/...` prefix scoping
    let mut scoped_ws_filter: Option<&str> = None;
    let mut effective_query = clean_query;
    if workspaces.len() > 1 {
        if let Some((head, tail)) = clean_query.split_once('/') {
            if let Some(matched_ws) = workspaces
                .iter()
                .find(|w| w.folder_name.eq_ignore_ascii_case(head))
            {
                scoped_ws_filter = Some(matched_ws.workspace_id.as_str());
                effective_query = tail;
            }
        }
    }

    let is_dir_drilldown = raw_query.trim_end().ends_with('/')
        || raw_query.trim_end().ends_with('\\')
        || (scoped_ws_filter.is_some() && effective_query.is_empty() && clean_query.ends_with('/'));
    let q_lower = effective_query.to_ascii_lowercase();
    let query_mentions_test = q_lower.contains("test") || q_lower.contains("spec");

    struct RankedCandidate {
        score: i64,
        workspace_id: String,
        folder_name: String,
        is_primary: bool,
        relative_path: String,
        is_dir: bool,
        size: u64,
        mtime_ms: u64,
        git_active: bool,
        match_indices: Vec<usize>,
    }

    let mut total_indexed = 0usize;
    let mut candidates: Vec<RankedCandidate> = Vec::new();

    for ws in workspaces {
        if let Some(only_id) = scoped_ws_filter {
            if ws.workspace_id != only_id {
                continue;
            }
        }
        let idx = index_mgr.get_or_build(&ws.canonical_root);
        total_indexed += idx.entries.len();

        let max_mtime = idx
            .entries
            .iter()
            .map(|e| e.mtime_ms)
            .max()
            .unwrap_or(0);

        if is_dir_drilldown {
            let dir_prefix = effective_query.trim_matches('/');
            let prefix_with_slash = if dir_prefix.is_empty() {
                String::new()
            } else {
                format!("{}/", dir_prefix.to_ascii_lowercase())
            };

            for entry in &idx.entries {
                if entry.is_dir && !include_dirs {
                    continue;
                }
                let remainder = if prefix_with_slash.is_empty() {
                    entry.lower_path.as_str()
                } else if let Some(rem) = entry.lower_path.strip_prefix(&prefix_with_slash) {
                    rem
                } else {
                    continue;
                };
                if remainder.is_empty() || remainder.contains('/') {
                    continue;
                }
                let frec = idx
                    .frecency
                    .get(&entry.relative_path)
                    .copied()
                    .unwrap_or(0.0);
                let mut score = if entry.is_dir { 2000 } else { 1000 };
                if entry.git_active {
                    score += 300;
                }
                score += ((frec * 40.0) as i64).min(300);
                let prefix_utf16_len = if prefix_with_slash.is_empty() {
                    0
                } else {
                    entry.relative_path[..prefix_with_slash.len()].encode_utf16().count()
                };
                candidates.push(RankedCandidate {
                    score,
                    workspace_id: ws.workspace_id.clone(),
                    folder_name: ws.folder_name.clone(),
                    is_primary: ws.is_primary,
                    relative_path: entry.relative_path.clone(),
                    is_dir: entry.is_dir,
                    size: entry.size,
                    mtime_ms: entry.mtime_ms,
                    git_active: entry.git_active,
                    match_indices: (0..prefix_utf16_len).collect(),
                });
            }
        } else if q_lower.is_empty() {
            for entry in &idx.entries {
                if entry.is_dir && !include_dirs {
                    continue;
                }
                let depth = entry.relative_path.matches('/').count();
                // On empty `@`, avoid flooding with deeply nested empty directories; prioritize active files & root dirs
                if entry.is_dir && depth > 0 {
                    continue;
                }
                let frec = idx
                    .frecency
                    .get(&entry.relative_path)
                    .copied()
                    .unwrap_or(0.0);
                let recency_bonus = if max_mtime > 0 && entry.mtime_ms > 0 {
                    let age_ms = max_mtime.saturating_sub(entry.mtime_ms);
                    if age_ms <= 5 * 60 * 1000 {
                        200
                    } else if age_ms <= 60 * 60 * 1000 {
                        140
                    } else if age_ms <= 24 * 60 * 60 * 1000 {
                        80
                    } else {
                        20
                    }
                } else {
                    0
                };
                let mut score = ((frec * 60.0) as i64).min(600)
                    + if entry.git_active { 350 } else { 0 }
                    + recency_bonus
                    + entry_file_bonus(&entry.relative_path)
                    + if ws.is_primary { 25 } else { 0 }
                    - (depth as i64 * 8);
                if entry.is_dir {
                    score -= 40;
                }
                if is_likely_test_path(&entry.relative_path) && frec == 0.0 && !entry.git_active {
                    score -= 80;
                }
                candidates.push(RankedCandidate {
                    score,
                    workspace_id: ws.workspace_id.clone(),
                    folder_name: ws.folder_name.clone(),
                    is_primary: ws.is_primary,
                    relative_path: entry.relative_path.clone(),
                    is_dir: entry.is_dir,
                    size: entry.size,
                    mtime_ms: entry.mtime_ms,
                    git_active: entry.git_active,
                    match_indices: Vec::new(),
                });
            }
        } else {
            for entry in &idx.entries {
                if entry.is_dir && !include_dirs {
                    continue;
                }
                let frec = idx
                    .frecency
                    .get(&entry.relative_path)
                    .copied()
                    .unwrap_or(0.0);
                if let Some((score, match_indices)) = score_candidate_against_query(
                    &entry.relative_path,
                    &entry.lower_path,
                    entry.is_dir,
                    entry.git_active,
                    frec,
                    ws.is_primary,
                    &q_lower,
                    query_mentions_test,
                ) {
                    candidates.push(RankedCandidate {
                        score,
                        workspace_id: ws.workspace_id.clone(),
                        folder_name: ws.folder_name.clone(),
                        is_primary: ws.is_primary,
                        relative_path: entry.relative_path.clone(),
                        is_dir: entry.is_dir,
                        size: entry.size,
                        mtime_ms: entry.mtime_ms,
                        git_active: entry.git_active,
                        match_indices,
                    });
                }
            }
        }
    }

    candidates.sort_by(|a, b| {
        b.score
            .cmp(&a.score)
            .then_with(|| a.relative_path.len().cmp(&b.relative_path.len()))
            .then_with(|| a.relative_path.cmp(&b.relative_path))
    });
    candidates.truncate(limit);

    let items: Vec<Value> = candidates
        .into_iter()
        .map(|c| {
            json!({
                "workspaceId": c.workspace_id,
                "folderName": c.folder_name,
                "isPrimaryWorkspace": c.is_primary,
                "relativePath": c.relative_path,
                "isDir": c.is_dir,
                "size": c.size,
                "mtimeMs": c.mtime_ms,
                "gitActive": c.git_active,
                "score": c.score,
                "matchIndices": c.match_indices
            })
        })
        .collect();

    Ok(json!({
        "items": items,
        "totalIndexed": total_indexed,
        "indexWarm": true
    }))
}

fn extract_symbol_outline(text: &str, relative_path: &str, max_bytes: usize) -> (String, usize, bool) {
    let mut outline_lines: Vec<String> = Vec::new();
    let mut used = 0usize;
    let mut truncated = false;
    let is_md = relative_path.to_ascii_lowercase().ends_with(".md");

    for (idx, raw_line) in text.split('\n').enumerate() {
        let line = raw_line.strip_suffix('\r').unwrap_or(raw_line);
        let trimmed = line.trim();
        if trimmed.is_empty()
            || trimmed.starts_with("//")
            || (trimmed.starts_with('#') && !is_md)
        {
            continue;
        }
        let is_heading = is_md && trimmed.starts_with('#');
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
            if used + entry_line.len() + 1 > max_bytes {
                truncated = true;
                break;
            }
            used += entry_line.len() + 1;
            outline_lines.push(entry_line);
        }
    }

    let count = outline_lines.len();
    if outline_lines.is_empty() {
        // Fallback: first 25 lines preview when file has no recognizable symbol headers (e.g. JSON/YAML/CSS)
        for (idx, raw_line) in text.split('\n').take(25).enumerate() {
            let line = raw_line.strip_suffix('\r').unwrap_or(raw_line);
            let clipped: String = line.chars().take(120).collect();
            let entry_line = format!("L{}: {}", idx + 1, clipped);
            if used + entry_line.len() + 1 > max_bytes {
                truncated = true;
                break;
            }
            used += entry_line.len() + 1;
            outline_lines.push(entry_line);
        }
    }
    (outline_lines.join("\n"), count, truncated)
}

fn find_target_workspace<'a>(
    workspaces: &'a [SuggestWorkspaceSpec],
    explicit_folder: Option<&str>,
    raw_rel_path: &str,
) -> Vec<(&'a SuggestWorkspaceSpec, String)> {
    let norm = raw_rel_path.trim().trim_matches('/').replace('\\', "/");
    if let Some(folder) = explicit_folder.filter(|f| !f.trim().is_empty()) {
        return workspaces
            .iter()
            .filter(|w| w.folder_name.eq_ignore_ascii_case(folder.trim()))
            .map(|w| (w, norm.clone()))
            .collect();
    }

    let mut tries = Vec::new();
    if workspaces.len() > 1 {
        if let Some((head, tail)) = norm.split_once('/') {
            if !tail.is_empty() {
                for ws in workspaces {
                    if ws.folder_name.eq_ignore_ascii_case(head) {
                        tries.push((ws, tail.to_string()));
                    }
                }
            }
        }
    }
    for ws in workspaces {
        tries.push((ws, norm.clone()));
    }
    tries
}

pub fn execute_resolve_workspace_mentions(
    workspaces: &[SuggestWorkspaceSpec],
    index_mgr: &WorkspaceIndexManager,
    params: &Value,
) -> HostResult<Value> {
    let mentions_arr = params
        .get("mentions")
        .and_then(|v| v.as_array())
        .ok_or_else(|| HostError::invalid_protocol("mentions must be an array"))?;

    let max_full_file_bytes = params
        .get("maxFullFileBytes")
        .and_then(|v| v.as_u64())
        .map(|v| (v as usize).clamp(1024, 96 * 1024))
        .unwrap_or(DEFAULT_MAX_FULL_FILE_BYTES);
    let max_total_inline_bytes = params
        .get("maxTotalInlineBytes")
        .and_then(|v| v.as_u64())
        .map(|v| (v as usize).clamp(2048, 120 * 1024))
        .unwrap_or(DEFAULT_MAX_TOTAL_INLINE_BYTES);

    let mut resolved_items: Vec<Value> = Vec::new();
    let mut used_inline_bytes = 0usize;
    let mut estimated_json_bytes = 256usize;

    for item in mentions_arr.iter().take(MAX_MENTIONS_PER_REQUEST) {
        let raw_token = item
            .get("rawToken")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let explicit_folder = item.get("folderName").and_then(|v| v.as_str());
        let raw_rel = item
            .get("relativePath")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        let start_line = item
            .get("startLine")
            .and_then(|v| v.as_u64())
            .map(|v| (v as usize).max(1));
        let end_line = item
            .get("endLine")
            .and_then(|v| v.as_u64())
            .map(|v| (v as usize).max(1));

        let cleaned_rel = strip_matching_workspace_root(&raw_rel.replace('\\', "/"), workspaces);
        if cleaned_rel.trim().is_empty() {
            resolved_items.push(json!({
                "rawToken": raw_token,
                "kind": "unresolved",
                "reason": "empty_path"
            }));
            continue;
        }

        let candidates = find_target_workspace(workspaces, explicit_folder, &cleaned_rel);
        let mut matched: Option<(&SuggestWorkspaceSpec, String, PathBuf, fs::Metadata)> = None;
        let mut policy_blocked = false;

        for (ws, rel_try) in candidates {
            if rel_try == "." {
                if let Ok(meta) = fs::metadata(&ws.canonical_root) {
                    matched = Some((ws, ".".to_string(), ws.canonical_root.clone(), meta));
                    break;
                }
            }
            match resolve_workspace_path(&ws.canonical_root, &rel_try, false, false, true) {
                Ok(res) => {
                    if let Ok(meta) = fs::metadata(&res.absolute) {
                        matched = Some((ws, res.relative, res.absolute, meta));
                        break;
                    }
                }
                Err(err) => {
                    if format!("{err:?}").contains("SensitiveFile")
                        || is_sensitive_relative_path(Path::new(&rel_try))
                    {
                        policy_blocked = true;
                    }
                }
            }
        }

        let Some((ws, rel_path, abs_path, meta)) = matched else {
            resolved_items.push(json!({
                "rawToken": raw_token,
                "kind": "unresolved",
                "reason": if policy_blocked { "blocked_policy" } else { "not_found" }
            }));
            continue;
        };

        if meta.is_dir() {
            let idx = index_mgr.get_or_build(&ws.canonical_root);
            let dir_prefix = if rel_path == "." {
                String::new()
            } else {
                format!("{}/", rel_path.trim_end_matches('/'))
            };
            let mut sub_entries: Vec<String> = Vec::new();
            for e in &idx.entries {
                let rem = if dir_prefix.is_empty() {
                    Some(e.relative_path.as_str())
                } else {
                    e.relative_path.strip_prefix(&dir_prefix)
                };
                let Some(rem_str) = rem else { continue };
                if rem_str.is_empty() || rem_str.matches('/').count() > 1 {
                    continue;
                }
                if e.is_dir {
                    sub_entries.push(format!("{rem_str}/"));
                } else {
                    sub_entries.push(rem_str.to_string());
                }
                if sub_entries.len() >= MAX_DIRECTORY_SUMMARY_ENTRIES {
                    break;
                }
            }
            let entry_val = json!({
                "rawToken": raw_token,
                "kind": "directory",
                "workspaceId": ws.workspace_id,
                "folderName": ws.folder_name,
                "isPrimaryWorkspace": ws.is_primary,
                "relativePath": rel_path,
                "entries": sub_entries
            });
            estimated_json_bytes += serde_json::to_string(&entry_val).map(|s| s.len()).unwrap_or(256);
            resolved_items.push(entry_val);
            continue;
        }

        let Ok(mut file) = fs::File::open(&abs_path) else {
            resolved_items.push(json!({
                "rawToken": raw_token,
                "kind": "unresolved",
                "reason": "unreadable"
            }));
            continue;
        };
        let Ok(verified_meta) = verify_opened_regular_file(&file, &abs_path, &ws.canonical_root)
        else {
            resolved_items.push(json!({
                "rawToken": raw_token,
                "kind": "unresolved",
                "reason": "invalid_regular_file"
            }));
            continue;
        };

        let size_bytes = verified_meta.len();
        let (mime_type, is_image) = guess_mime_type(&rel_path);
        if is_image || is_always_binary_extension(&rel_path) {
            index_mgr.record_access(&ws.canonical_root, &rel_path, 2.0, false);
            let entry_val = json!({
                "rawToken": raw_token,
                "kind": "attachment_ref",
                "attachmentKind": if is_image { "image" } else { "document" },
                "workspaceId": ws.workspace_id,
                "folderName": ws.folder_name,
                "isPrimaryWorkspace": ws.is_primary,
                "relativePath": rel_path,
                "mimeType": mime_type,
                "sizeBytes": size_bytes
            });
            estimated_json_bytes += 256;
            resolved_items.push(entry_val);
            continue;
        }

        if size_bytes > 4 * 1024 * 1024 {
            // Very large non-binary file (> 4 MiB): expose as document attachment_ref instead of reading whole file into RAM
            let entry_val = json!({
                "rawToken": raw_token,
                "kind": "attachment_ref",
                "attachmentKind": "document",
                "workspaceId": ws.workspace_id,
                "folderName": ws.folder_name,
                "isPrimaryWorkspace": ws.is_primary,
                "relativePath": rel_path,
                "mimeType": mime_type,
                "sizeBytes": size_bytes
            });
            estimated_json_bytes += 256;
            resolved_items.push(entry_val);
            continue;
        }

        let mut bytes = Vec::with_capacity(size_bytes as usize);
        if file.read_to_end(&mut bytes).is_err() {
            resolved_items.push(json!({
                "rawToken": raw_token,
                "kind": "unresolved",
                "reason": "read_error"
            }));
            continue;
        }

        // Binary sniff: null byte in first 8 KiB or invalid UTF-8
        let sniff_len = bytes.len().min(8192);
        let Ok(text_str) = std::str::from_utf8(&bytes) else {
            let entry_val = json!({
                "rawToken": raw_token,
                "kind": "attachment_ref",
                "attachmentKind": "document",
                "workspaceId": ws.workspace_id,
                "folderName": ws.folder_name,
                "isPrimaryWorkspace": ws.is_primary,
                "relativePath": rel_path,
                "mimeType": "application/octet-stream",
                "sizeBytes": size_bytes
            });
            resolved_items.push(entry_val);
            continue;
        };
        if bytes[..sniff_len].contains(&0) {
            let entry_val = json!({
                "rawToken": raw_token,
                "kind": "attachment_ref",
                "attachmentKind": "document",
                "workspaceId": ws.workspace_id,
                "folderName": ws.folder_name,
                "isPrimaryWorkspace": ws.is_primary,
                "relativePath": rel_path,
                "mimeType": "application/octet-stream",
                "sizeBytes": size_bytes
            });
            resolved_items.push(entry_val);
            continue;
        }

        if contains_secret_material(text_str).is_some() {
            resolved_items.push(json!({
                "rawToken": raw_token,
                "kind": "unresolved",
                "reason": "blocked_secret_material"
            }));
            continue;
        }

        let full_hash = compute_sha256_prefixed(&bytes);
        index_mgr.record_access(&ws.canonical_root, &rel_path, 2.0, false);

        let lines: Vec<&str> = text_str
            .split('\n')
            .map(|l| l.strip_suffix('\r').unwrap_or(l))
            .collect();
        let total_lines = if text_str.is_empty() { 0 } else { lines.len() };

        // Frame safety margin check
        let remaining_frame_budget = HARD_MAX_RESOLVE_FRAME_BYTES.saturating_sub(estimated_json_bytes);

        if let Some(s_line) = start_line {
            let clamped_start = s_line.min(total_lines.max(1));
            let target_end = end_line
                .unwrap_or_else(|| clamped_start.saturating_add(119))
                .max(clamped_start)
                .min(total_lines.max(1));
            let slice_budget = max_full_file_bytes
                .min(max_total_inline_bytes.saturating_sub(used_inline_bytes).max(2048))
                .min(remaining_frame_budget.saturating_sub(1024));

            let mut selected = Vec::new();
            let mut slice_bytes = 0usize;
            let mut truncated = false;
            let mut actual_end = clamped_start;

            if total_lines > 0 && slice_budget > 128 {
                for ln in clamped_start..=target_end {
                    let row = format!("{ln} | {}", lines[ln - 1]);
                    if slice_bytes + row.len() + 1 > slice_budget && !selected.is_empty() {
                        truncated = true;
                        break;
                    }
                    slice_bytes += row.len() + 1;
                    actual_end = ln;
                    selected.push(row);
                }
            } else {
                truncated = total_lines > 0;
            }
            let slice_text = selected.join("\n");
            used_inline_bytes += slice_text.len();
            let entry_val = json!({
                "rawToken": raw_token,
                "kind": "line_slice",
                "workspaceId": ws.workspace_id,
                "folderName": ws.folder_name,
                "isPrimaryWorkspace": ws.is_primary,
                "relativePath": rel_path,
                "startLine": clamped_start,
                "endLine": actual_end,
                "totalLines": total_lines,
                "sizeBytes": size_bytes,
                "truncated": truncated,
                "hash": full_hash,
                "text": slice_text
            });
            estimated_json_bytes += serde_json::to_string(&entry_val).map(|s| s.len()).unwrap_or(slice_text.len() + 256);
            resolved_items.push(entry_val);
            continue;
        }

        let normalized_text = lines.join("\n");
        let can_inline_full = bytes.len() <= max_full_file_bytes
            && used_inline_bytes + normalized_text.len() <= max_total_inline_bytes
            && normalized_text.len() * 2 + 1024 <= remaining_frame_budget;

        if can_inline_full {
            used_inline_bytes += normalized_text.len();
            let entry_val = json!({
                "rawToken": raw_token,
                "kind": "inline_text",
                "workspaceId": ws.workspace_id,
                "folderName": ws.folder_name,
                "isPrimaryWorkspace": ws.is_primary,
                "relativePath": rel_path,
                "totalLines": total_lines,
                "sizeBytes": size_bytes,
                "hash": full_hash,
                "text": normalized_text
            });
            estimated_json_bytes += serde_json::to_string(&entry_val).map(|s| s.len()).unwrap_or(normalized_text.len() + 256);
            resolved_items.push(entry_val);
        } else {
            let outline_cap = OUTLINE_MAX_BYTES.min(remaining_frame_budget.saturating_sub(512).max(256));
            let (outline_text, symbol_count, outline_truncated) =
                extract_symbol_outline(text_str, &rel_path, outline_cap);
            let entry_val = json!({
                "rawToken": raw_token,
                "kind": "outline",
                "workspaceId": ws.workspace_id,
                "folderName": ws.folder_name,
                "isPrimaryWorkspace": ws.is_primary,
                "relativePath": rel_path,
                "totalLines": total_lines,
                "sizeBytes": size_bytes,
                "symbolCount": symbol_count,
                "truncated": outline_truncated,
                "hash": full_hash,
                "text": outline_text
            });
            estimated_json_bytes += serde_json::to_string(&entry_val).map(|s| s.len()).unwrap_or(1024);
            resolved_items.push(entry_val);
        }

        if estimated_json_bytes >= HARD_MAX_RESOLVE_FRAME_BYTES - 1024 {
            break;
        }
    }

    Ok(json!({
        "items": resolved_items,
        "usedInlineBytes": used_inline_bytes
    }))
}

pub fn execute_read_workspace_file_chunk(
    canonical_root: &Path,
    workspace_id: &str,
    index_mgr: &WorkspaceIndexManager,
    params: &Value,
) -> HostResult<Value> {
    let raw_rel = params
        .get("relativePath")
        .and_then(|v| v.as_str())
        .ok_or_else(|| HostError::invalid_protocol("Missing string field 'relativePath'"))?;
    let offset_bytes = params
        .get("offsetBytes")
        .and_then(|v| v.as_u64())
        .unwrap_or(0);
    let max_bytes = params
        .get("maxBytes")
        .and_then(|v| v.as_u64())
        .map(|v| (v as usize).clamp(1024, MAX_FILE_CHUNK_BYTES))
        .unwrap_or(DEFAULT_FILE_CHUNK_BYTES);

    let resolved = resolve_workspace_path(canonical_root, raw_rel, false, false, true)?;
    let mut file = fs::File::open(&resolved.absolute).map_err(|e| {
        HostError::invalid_path(format!("Cannot open '{}': {e}", resolved.relative))
    })?;
    let verified_meta = verify_opened_regular_file(&file, &resolved.absolute, canonical_root)?;
    let total_bytes = verified_meta.len();
    if total_bytes > MAX_ATTACHMENT_FILE_BYTES {
        return Err(HostError::invalid_protocol(format!(
            "File '{}' ({} bytes) exceeds 10 MiB attachment transfer cap",
            resolved.relative, total_bytes
        )));
    }

    let (mime_type, is_image) = guess_mime_type(&resolved.relative);

    // On first chunk of small/medium text files, perform secret scan before allowing cloud attachment upload
    if offset_bytes == 0 && !is_image && !is_always_binary_extension(&resolved.relative) && total_bytes <= 2 * 1024 * 1024 {
        let mut full_probe = Vec::with_capacity(total_bytes as usize);
        file.read_to_end(&mut full_probe)
            .map_err(|e| HostError::invalid_path(format!("Read error: {e}")))?;
        if let Ok(as_utf8) = std::str::from_utf8(&full_probe) {
            if let Some(secret_kind) = contains_secret_material(as_utf8) {
                return Err(HostError::sensitive_file(format!(
                    "File '{}' contains detected credential material ({secret_kind}) and cannot be uploaded",
                    resolved.relative
                )));
            }
        }
        file.seek(SeekFrom::Start(0))
            .map_err(|e| HostError::invalid_path(format!("Seek error: {e}")))?;
    }

    if offset_bytes >= total_bytes {
        return Ok(json!({
            "workspaceId": workspace_id,
            "relativePath": resolved.relative,
            "mimeType": mime_type,
            "totalBytes": total_bytes,
            "offsetBytes": offset_bytes,
            "readBytes": 0,
            "eof": true,
            "base64Data": ""
        }));
    }

    file.seek(SeekFrom::Start(offset_bytes))
        .map_err(|e| HostError::invalid_path(format!("Seek error: {e}")))?;
    let to_read = ((total_bytes - offset_bytes) as usize).min(max_bytes);
    let mut buf = vec![0u8; to_read];
    let mut read_total = 0usize;
    while read_total < to_read {
        let n = file
            .read(&mut buf[read_total..])
            .map_err(|e| HostError::invalid_path(format!("Read error: {e}")))?;
        if n == 0 {
            break;
        }
        read_total += n;
    }
    buf.truncate(read_total);
    let eof = offset_bytes + (read_total as u64) >= total_bytes;
    if offset_bytes == 0 {
        index_mgr.record_access(canonical_root, &resolved.relative, 2.0, false);
    }

    Ok(json!({
        "workspaceId": workspace_id,
        "relativePath": resolved.relative,
        "mimeType": mime_type,
        "totalBytes": total_bytes,
        "offsetBytes": offset_bytes,
        "readBytes": read_total,
        "eof": eof,
        "base64Data": encode_base64(&buf)
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    fn make_spec(id: &str, name: &str, root: &Path, is_primary: bool) -> SuggestWorkspaceSpec {
        SuggestWorkspaceSpec {
            workspace_id: id.to_string(),
            folder_name: name.to_string(),
            canonical_root: fs::canonicalize(root).unwrap(),
            is_primary,
        }
    }

    #[test]
    fn base64_rfc4648_test_vectors() {
        assert_eq!(encode_base64(b""), "");
        assert_eq!(encode_base64(b"f"), "Zg==");
        assert_eq!(encode_base64(b"fo"), "Zm8=");
        assert_eq!(encode_base64(b"foo"), "Zm9v");
        assert_eq!(encode_base64(b"foob"), "Zm9vYg==");
        assert_eq!(encode_base64(b"fooba"), "Zm9vYmE=");
        assert_eq!(encode_base64(b"foobar"), "Zm9vYmFy");
    }

    #[test]
    fn suggest_supports_empty_frecency_segment_matching_and_dir_drilldown() {
        let dir = TempDir::new().unwrap();
        let root = dir.path();
        fs::create_dir_all(root.join("extension/entrypoints/workbench")).unwrap();
        fs::create_dir_all(root.join("host/src/filesystem")).unwrap();
        fs::write(root.join("README.md"), "# Demo\n").unwrap();
        fs::write(root.join(".env"), "SECRET_KEY=12345\n").unwrap();
        fs::write(
            root.join("extension/entrypoints/workbench/ui.ts"),
            "export function mountWorkbenchApp() {}\n",
        )
        .unwrap();
        fs::write(
            root.join("host/src/filesystem/index.rs"),
            "pub struct WorkspaceIndexManager;\n",
        )
        .unwrap();
        fs::write(root.join("host/src/rpc.rs"), "pub struct RpcServer;\n").unwrap();

        let mgr = WorkspaceIndexManager::new();
        let spec = make_spec("ws-1", "demo", root, true);

        // Bump frecency on rpc.rs
        let _ = mgr.get_or_build(&spec.canonical_root);
        mgr.record_access(&spec.canonical_root, "host/src/rpc.rs", 8.0, false);

        // 1. Empty query ranks frecency-boosted rpc.rs first and hides .env
        let empty_res =
            execute_suggest_workspace_files(&[spec.clone()], &mgr, &json!({ "query": "" }))
                .unwrap();
        let empty_items = empty_res["items"].as_array().unwrap();
        assert_eq!(empty_items[0]["relativePath"], "host/src/rpc.rs");
        assert!(!empty_items
            .iter()
            .any(|i| i["relativePath"].as_str().unwrap().contains(".env")));

        // 2. Segmented query `wb/ui` matches `extension/entrypoints/workbench/ui.ts` with valid UTF-16 matchIndices
        let seg_res =
            execute_suggest_workspace_files(&[spec.clone()], &mgr, &json!({ "query": "wb/ui:120-150" }))
                .unwrap();
        let seg_items = seg_res["items"].as_array().unwrap();
        assert!(!seg_items.is_empty());
        assert_eq!(
            seg_items[0]["relativePath"],
            "extension/entrypoints/workbench/ui.ts"
        );
        let indices = seg_items[0]["matchIndices"].as_array().unwrap();
        assert!(!indices.is_empty());

        // 3. Directory drilldown `host/src/` lists direct child dir `filesystem` (first) and file `rpc.rs`
        let drill_res = execute_suggest_workspace_files(
            &[spec.clone()],
            &mgr,
            &json!({ "query": "host/src/" }),
        )
        .unwrap();
        let drill_items = drill_res["items"].as_array().unwrap();
        assert_eq!(drill_items.len(), 2);
        assert_eq!(drill_items[0]["relativePath"], "host/src/filesystem");
        assert_eq!(drill_items[0]["isDir"], true);
        assert_eq!(drill_items[1]["relativePath"], "host/src/rpc.rs");
    }

    #[test]
    fn resolve_mentions_enforces_frame_budget_outline_fallback_and_policy_guards() {
        let dir = TempDir::new().unwrap();
        let root = dir.path();
        fs::create_dir_all(root.join("src")).unwrap();
        fs::write(
            root.join("src/small.rs"),
            "pub fn add(a: i32, b: i32) -> i32 {\n    a + b\n}\n",
        )
        .unwrap();
        fs::write(root.join(".env.local"), "API_TOKEN=secret\n").unwrap();
        fs::write(root.join("src/diagram.png"), [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A])
            .unwrap();

        // Create 12 large source files (~20 KiB each = ~240 KiB total > 64 KiB inline budget & 160 KiB frame cap)
        let mut mentions = vec![
            json!({ "rawToken": "@src/small.rs:1-2", "relativePath": "src/small.rs", "startLine": 1, "endLine": 2 }),
            json!({ "rawToken": "@.env.local", "relativePath": ".env.local" }),
            json!({ "rawToken": "@../outside.txt", "relativePath": "../outside.txt" }),
            json!({ "rawToken": "@src/missing.rs", "relativePath": "src/missing.rs" }),
            json!({ "rawToken": "@src/diagram.png", "relativePath": "src/diagram.png" }),
        ];
        for i in 0..12 {
            let mut big = String::new();
            for f in 0..220 {
                big.push_str(&format!(
                    "pub fn generated_fn_{i}_{f}(input: usize) -> usize {{ input + {f} }}\n"
                ));
            }
            let rel = format!("src/big_{i}.rs");
            fs::write(root.join(&rel), big).unwrap();
            mentions.push(json!({ "rawToken": format!("@{rel}"), "relativePath": rel }));
        }

        let mgr = WorkspaceIndexManager::new();
        let spec = make_spec("ws-1", "demo", root, true);
        let res = execute_resolve_workspace_mentions(
            &[spec],
            &mgr,
            &json!({ "mentions": mentions }),
        )
        .unwrap();

        let serialized = serde_json::to_string(&res).unwrap();
        assert!(
            serialized.len() <= HARD_MAX_RESOLVE_FRAME_BYTES,
            "Frame size {} exceeded {} bytes",
            serialized.len(),
            HARD_MAX_RESOLVE_FRAME_BYTES
        );

        let items = res["items"].as_array().unwrap();
        assert_eq!(items[0]["kind"], "line_slice");
        assert!(items[0]["hash"].as_str().unwrap().starts_with("sha256:"));
        assert_eq!(items[1]["kind"], "unresolved");
        assert_eq!(items[1]["reason"], "blocked_policy");
        assert_eq!(items[2]["kind"], "unresolved");
        assert_eq!(items[3]["kind"], "unresolved");
        assert_eq!(items[4]["kind"], "attachment_ref");
        assert_eq!(items[4]["attachmentKind"], "image");

        // Later big files must automatically degrade to `outline` once 64 KiB inline budget fills
        assert!(items.iter().any(|it| it["kind"] == "outline"));
    }

    #[test]
    fn read_file_chunk_streams_binary_safely() {
        let dir = TempDir::new().unwrap();
        let root = fs::canonicalize(dir.path()).unwrap();
        let mut payload = Vec::with_capacity(150_000);
        for i in 0..150_000usize {
            payload.push((i % 251) as u8);
        }
        fs::write(root.join("spec.pdf"), &payload).unwrap();

        let mgr = WorkspaceIndexManager::new();
        let c1 = execute_read_workspace_file_chunk(
            &root,
            "ws-1",
            &mgr,
            &json!({ "relativePath": "spec.pdf", "offsetBytes": 0, "maxBytes": 65536 }),
        )
        .unwrap();
        assert_eq!(c1["readBytes"], 65536);
        assert_eq!(c1["eof"], false);

        let c2 = execute_read_workspace_file_chunk(
            &root,
            "ws-1",
            &mgr,
            &json!({ "relativePath": "spec.pdf", "offsetBytes": 65536, "maxBytes": 96000 }),
        )
        .unwrap();
        assert_eq!(c2["readBytes"], 150_000 - 65536);
        assert_eq!(c2["eof"], true);
    }
}
