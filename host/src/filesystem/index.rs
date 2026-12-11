use crate::policy::is_sensitive_relative_path;
use ignore::WalkBuilder;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant, UNIX_EPOCH};

const INDEX_TTL_SECS: u64 = 30;
const MAX_INDEXED_ENTRIES: usize = 40_000;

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

#[derive(Debug, Clone)]
pub struct IndexedEntry {
    pub relative_path: String,
    pub lower_path: String,
    pub is_dir: bool,
    pub size: u64,
    pub mtime_ms: u64,
    pub git_active: bool,
}

#[derive(Debug, Clone)]
pub struct WorkspaceIndex {
    pub entries: Vec<IndexedEntry>,
    pub built_at: Instant,
    pub built_at_sys: std::time::SystemTime,
    pub frecency: HashMap<String, f64>,
}

#[derive(Debug, Default, Clone)]
pub struct WorkspaceIndexManager {
    inner: Arc<RwLock<HashMap<PathBuf, WorkspaceIndex>>>,
}

fn should_skip_generated_dir(rel: &Path) -> bool {
    rel.components().any(|c| {
        c.as_os_str()
            .to_str()
            .map(|s| DEFAULT_IGNORED_DIRS.contains(&s))
            .unwrap_or(false)
    })
}

fn collect_git_active_paths(canonical_root: &Path) -> HashSet<String> {
    let mut active = HashSet::new();
    if !canonical_root.join(".git").exists() {
        return active;
    }
    let Ok(mut child) = std::process::Command::new("git")
        .args(["status", "--porcelain", "-uno"])
        .current_dir(canonical_root)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .spawn()
    else {
        return active;
    };
    let deadline = Instant::now() + Duration::from_millis(250);
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                if status.success() {
                    let mut out = String::new();
                    if let Some(mut stdout) = child.stdout.take() {
                        let _ = stdout.read_to_string(&mut out);
                    }
                    for line in out.lines() {
                        if line.len() >= 4 {
                            let raw_p = line[3..].trim();
                            let target = raw_p
                                .rsplit_once(" -> ")
                                .map(|(_, rhs)| rhs)
                                .unwrap_or(raw_p)
                                .trim_matches('"')
                                .replace('\\', "/");
                            if !target.is_empty() {
                                active.insert(target);
                            }
                        }
                    }
                }
                break;
            }
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    break;
                }
                std::thread::sleep(Duration::from_millis(5));
            }
            Err(_) => {
                let _ = child.kill();
                break;
            }
        }
    }
    active
}

fn build_workspace_index_parallel(canonical_root: &Path) -> Vec<IndexedEntry> {
    let git_active = Arc::new(collect_git_active_paths(canonical_root));
    let collected: Arc<Mutex<Vec<IndexedEntry>>> = Arc::new(Mutex::new(Vec::with_capacity(512)));
    let root_owned = canonical_root.to_path_buf();

    let mut builder = WalkBuilder::new(canonical_root);
    builder
        .hidden(false)
        .git_ignore(true)
        .git_global(false)
        .git_exclude(true)
        .follow_links(false)
        .add_custom_ignore_filename(".gcbignore")
        .threads(std::thread::available_parallelism().map(|n| n.get().min(6)).unwrap_or(4));

    let root_filter = root_owned.clone();
    builder.filter_entry(move |entry| {
        if let Ok(rel) = entry.path().strip_prefix(&root_filter) {
            if rel.as_os_str().is_empty() {
                return true;
            }
            if should_skip_generated_dir(rel) || rel.starts_with(".gcb") {
                return false;
            }
        }
        true
    });

    let walker = builder.build_parallel();
    walker.run(|| {
        let collected = Arc::clone(&collected);
        let root_ref = root_owned.clone();
        let git_active = Arc::clone(&git_active);
        Box::new(move |res| {
            let Ok(entry) = res else {
                return ignore::WalkState::Continue;
            };
            let path = entry.path();
            if path == root_ref {
                return ignore::WalkState::Continue;
            }
            let Ok(rel) = path.strip_prefix(&root_ref) else {
                return ignore::WalkState::Continue;
            };
            if rel.as_os_str().is_empty() || is_sensitive_relative_path(rel) {
                return ignore::WalkState::Continue;
            }
            let Ok(meta) = fs::symlink_metadata(path) else {
                return ignore::WalkState::Continue;
            };
            if meta.file_type().is_symlink() {
                if let Ok(target) = fs::canonicalize(path) {
                    if !target.starts_with(&root_ref) {
                        return ignore::WalkState::Continue;
                    }
                } else {
                    return ignore::WalkState::Continue;
                }
            }
            let rel_norm = rel.to_string_lossy().replace('\\', "/");
            let lower_path = rel_norm.to_ascii_lowercase();
            let is_dir = meta.is_dir();
            let size = if meta.is_file() { meta.len() } else { 0 };
            let mtime_ms = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_millis() as u64)
                .unwrap_or(0);
            let is_git_active = git_active.contains(&rel_norm);

            let mut guard = collected.lock().unwrap();
            if guard.len() >= MAX_INDEXED_ENTRIES {
                return ignore::WalkState::Quit;
            }
            guard.push(IndexedEntry {
                relative_path: rel_norm,
                lower_path,
                is_dir,
                size,
                mtime_ms,
                git_active: is_git_active,
            });
            ignore::WalkState::Continue
        })
    });

    let mut entries = Arc::try_unwrap(collected)
        .map(|m| m.into_inner().unwrap())
        .unwrap_or_else(|arc| arc.lock().unwrap().clone());
    entries.sort_by(|a, b| a.relative_path.cmp(&b.relative_path));
    entries
}

impl WorkspaceIndexManager {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn warm_workspace(&self, canonical_root: &Path) {
        let entries = build_workspace_index_parallel(canonical_root);
        let mut map = self.inner.write().unwrap();
        let existing_frecency = map
            .get(canonical_root)
            .map(|idx| idx.frecency.clone())
            .unwrap_or_default();
        map.insert(
            canonical_root.to_path_buf(),
            WorkspaceIndex {
                entries,
                built_at: Instant::now(),
                built_at_sys: std::time::SystemTime::now(),
                frecency: existing_frecency,
            },
        );
    }

    pub fn warm_workspace_async(&self, canonical_root: PathBuf) {
        let mgr = self.clone();
        std::thread::spawn(move || {
            mgr.warm_workspace(&canonical_root);
        });
    }

    pub fn get_or_build(&self, canonical_root: &Path) -> WorkspaceIndex {
        self.get_or_build_for_dir(canonical_root, canonical_root)
    }

    pub fn get_or_build_for_dir(&self, canonical_root: &Path, target_dir: &Path) -> WorkspaceIndex {
        {
            let map = self.inner.read().unwrap();
            if let Some(idx) = map.get(canonical_root) {
                if !idx.entries.is_empty()
                    && idx.built_at.elapsed() < Duration::from_secs(INDEX_TTL_SECS)
                {
                    let root_stale = fs::metadata(canonical_root)
                        .and_then(|m| m.modified())
                        .map(|t| t >= idx.built_at_sys)
                        .unwrap_or(false);
                    let target_stale = if target_dir != canonical_root {
                        fs::metadata(target_dir)
                            .and_then(|m| m.modified())
                            .map(|t| t >= idx.built_at_sys)
                            .unwrap_or(false)
                    } else {
                        false
                    };
                    if !root_stale && !target_stale {
                        return idx.clone();
                    }
                }
            }
        }
        self.warm_workspace(canonical_root);
        self.inner
            .read()
            .unwrap()
            .get(canonical_root)
            .cloned()
            .unwrap_or_else(|| WorkspaceIndex {
                entries: Vec::new(),
                built_at: Instant::now(),
                built_at_sys: std::time::SystemTime::now(),
                frecency: HashMap::new(),
            })
    }

    /// Write-through update & frecency bump on read/edit/write.
    pub fn record_access(&self, canonical_root: &Path, rel_path: &str, boost: f64, mutated: bool) {
        let norm = rel_path.replace('\\', "/");
        let mut map = self.inner.write().unwrap();
        if let Some(idx) = map.get_mut(canonical_root) {
            let entry_score = idx.frecency.entry(norm.clone()).or_insert(0.0);
            *entry_score = (*entry_score + boost).min(20.0);
            if mutated {
                let abs = canonical_root.join(&norm);
                if let Ok(meta) = fs::metadata(&abs) {
                    let size = if meta.is_file() { meta.len() } else { 0 };
                    let mtime_ms = meta
                        .modified()
                        .ok()
                        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                        .map(|d| d.as_millis() as u64)
                        .unwrap_or(0);
                    if let Some(existing) = idx.entries.iter_mut().find(|e| e.relative_path == norm) {
                        existing.size = size;
                        existing.mtime_ms = mtime_ms;
                        existing.git_active = true;
                    } else {
                        idx.entries.push(IndexedEntry {
                            lower_path: norm.to_ascii_lowercase(),
                            relative_path: norm,
                            is_dir: meta.is_dir(),
                            size,
                            mtime_ms,
                            git_active: true,
                        });
                        idx.entries.sort_by(|a, b| a.relative_path.cmp(&b.relative_path));
                    }
                }
            }
        }
    }

    pub fn remove_path(&self, canonical_root: &Path, rel_path: &str) {
        let norm = rel_path.replace('\\', "/");
        let mut map = self.inner.write().unwrap();
        if let Some(idx) = map.get_mut(canonical_root) {
            idx.entries.retain(|e| e.relative_path != norm);
        }
    }
}

/// FFF-style Smart-Case: all-lowercase queries are case-insensitive unless explicitly overridden.
pub fn compute_smart_case(query: &str, explicit_case: Option<bool>) -> bool {
    if let Some(flag) = explicit_case {
        return flag;
    }
    query.chars().any(|c| c.is_uppercase())
}

/// Zero-regex fast check for code definition lines across Rust/TS/JS/Python/Go/Java/Dart.
pub fn is_definition_line(line: &str) -> bool {
    let t = line.trim_start();
    const PREFIXES: &[&str] = &[
        "pub fn ",
        "pub async fn ",
        "pub(crate) fn ",
        "pub(crate) async fn ",
        "fn ",
        "async fn ",
        "pub struct ",
        "struct ",
        "pub enum ",
        "enum ",
        "pub trait ",
        "trait ",
        "pub type ",
        "impl ",
        "impl<",
        "export function ",
        "export async function ",
        "export default function ",
        "export class ",
        "export abstract class ",
        "export interface ",
        "export type ",
        "export enum ",
        "export const ",
        "function ",
        "async function ",
        "class ",
        "interface ",
        "def ",
        "async def ",
        "func ",
        "public class ",
        "public interface ",
        "public record ",
    ];
    PREFIXES.iter().any(|p| t.starts_with(p))
}

pub fn is_likely_test_path(rel_path: &str) -> bool {
    let lower = rel_path.to_ascii_lowercase();
    lower.contains("/tests/")
        || lower.starts_with("tests/")
        || lower.contains(".test.")
        || lower.contains(".spec.")
        || lower.ends_with("_test.rs")
        || lower.ends_with("_test.go")
}

/// FFF-style composite score: definition lines + Git active + session frecency - test penalty.
pub fn score_search_match(is_def: bool, git_active: bool, frecency: f64, rel_path: &str) -> i64 {
    let mut score: i64 = 0;
    if is_def {
        score += 1000;
    }
    if git_active {
        score += 300;
    }
    score += ((frecency * 50.0) as i64).min(400);
    if is_likely_test_path(rel_path) {
        score -= 150;
    }
    score
}

/// Split an identifier into lowercase words (handles camelCase, PascalCase, snake_case, kebab-case).
fn split_identifier_words(query: &str) -> Vec<String> {
    let mut words = Vec::new();
    let mut cur = String::new();
    let mut prev_lower = false;
    for ch in query.chars() {
        if ch == '_' || ch == '-' || ch == ' ' || ch == '.' || ch == '/' {
            if !cur.is_empty() {
                words.push(cur.to_ascii_lowercase());
                cur.clear();
            }
            prev_lower = false;
            continue;
        }
        if ch.is_uppercase() && prev_lower && !cur.is_empty() {
            words.push(cur.to_ascii_lowercase());
            cur.clear();
        }
        cur.push(ch);
        prev_lower = ch.is_lowercase() || ch.is_ascii_digit();
    }
    if !cur.is_empty() {
        words.push(cur.to_ascii_lowercase());
    }
    words
}

/// Generate camelCase / snake_case / kebab-case / PascalCase variants for zero-hit recovery.
pub fn generate_case_variants(query: &str) -> Vec<String> {
    let words = split_identifier_words(query);
    if words.len() < 2 {
        return Vec::new();
    }
    let snake = words.join("_");
    let kebab = words.join("-");
    let pascal: String = words
        .iter()
        .map(|w| {
            let mut chars = w.chars();
            match chars.next() {
                Some(first) => format!("{}{}", first.to_ascii_uppercase(), chars.as_str()),
                None => String::new(),
            }
        })
        .collect();
    let camel = if let Some((first, rest)) = words.split_first() {
        let mut s = first.clone();
        for w in rest {
            let mut chars = w.chars();
            if let Some(c) = chars.next() {
                s.push(c.to_ascii_uppercase());
                s.push_str(chars.as_str());
            }
        }
        s
    } else {
        String::new()
    };

    let mut out = Vec::new();
    for cand in [snake, camel, kebab, pascal] {
        if !cand.is_empty() && cand != query && !out.contains(&cand) {
            out.push(cand);
        }
    }
    out
}

/// Smith-Waterman-inspired subsequence fuzzy path scorer (returns None if not a subsequence).
pub fn fuzzy_subsequence_score(haystack_lower: &str, needle_lower: &str) -> Option<i64> {
    if needle_lower.is_empty() {
        return None;
    }
    let h: Vec<char> = haystack_lower.chars().collect();
    let n: Vec<char> = needle_lower.chars().collect();
    if n.len() > h.len() {
        return None;
    }
    let mut hi = 0usize;
    let mut score: i64 = 0;
    let mut consecutive = 0i64;
    let mut last_match_idx: Option<usize> = None;

    for &nc in &n {
        let mut found = None;
        while hi < h.len() {
            if h[hi] == nc {
                found = Some(hi);
                hi += 1;
                break;
            }
            hi += 1;
        }
        let idx = found?;
        score += 10;
        if let Some(prev) = last_match_idx {
            if idx == prev + 1 {
                consecutive += 1;
                score += 12 + consecutive * 4;
            } else {
                consecutive = 0;
                score -= ((idx - prev) as i64).min(8);
            }
        }
        if idx == 0 || matches!(h[idx - 1], '/' | '_' | '-' | '.') {
            score += 18;
        }
        last_match_idx = Some(idx);
    }

    // Prefer shorter basename/paths when scores tie
    score -= (h.len() as i64) / 4;
    Some(score)
}
