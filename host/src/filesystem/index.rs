use crate::policy::is_sensitive_relative_path;
use ignore::WalkBuilder;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

const INDEX_TTL_SECS: u64 = 30;
const MAX_INDEXED_ENTRIES: usize = 40_000;
/// Guard window for coarse filesystem mtime clocks (e.g. Windows NTFS ~15.6ms timer tick,
/// Linux coarse jiffies). If a directory or ignore-file mtime falls within this window around
/// the scan interval, a concurrent or same-tick write may not have advanced its mtime past
/// the scan timestamp, so we treat the snapshot as racily clean and rebuild.
const COARSE_MTIME_SAFETY_WINDOW: Duration = Duration::from_millis(50);
const MAX_STALE_CHECK_DIRS: usize = 256;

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
    pub built_at_sys: SystemTime,
    pub frecency: HashMap<String, f64>,
    built_finished_sys: SystemTime,
    root_mtime: Option<SystemTime>,
    ignore_mtimes: [Option<SystemTime>; 2],
    dir_mtimes: Vec<(String, Option<SystemTime>)>,
    seq: u64,
    invalidated: bool,
}

#[derive(Debug, Default, Clone)]
pub struct WorkspaceIndexManager {
    inner: Arc<RwLock<HashMap<PathBuf, WorkspaceIndex>>>,
    next_seq: Arc<AtomicU64>,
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
    const MAX_PORCELAIN_BYTES: usize = 512 * 1024;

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

    // Drain stdout concurrently on a helper thread so large dirty worktrees (>64 KiB porcelain output)
    // never fill the OS anonymous pipe buffer and deadlock `child.try_wait()`.
    let stdout_handle = child.stdout.take().map(|mut stdout| {
        std::thread::spawn(move || {
            let mut buf = Vec::with_capacity(4096);
            let mut chunk = [0u8; 8192];
            while let Ok(n) = stdout.read(&mut chunk) {
                if n == 0 {
                    break;
                }
                let remaining = MAX_PORCELAIN_BYTES.saturating_sub(buf.len());
                if remaining > 0 {
                    let take = remaining.min(n);
                    buf.extend_from_slice(&chunk[..take]);
                }
            }
            buf
        })
    });

    let deadline = Instant::now() + Duration::from_millis(250);
    let mut succeeded = false;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                succeeded = status.success();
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
                let _ = child.wait();
                break;
            }
        }
    }

    if let Some(reader) = stdout_handle {
        if let Ok(raw_bytes) = reader.join() {
            if succeeded {
                let out = String::from_utf8_lossy(&raw_bytes);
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
        }
    }
    active
}

fn snapshot_ignore_mtimes(canonical_root: &Path) -> [Option<SystemTime>; 2] {
    [
        fs::metadata(canonical_root.join(".gcbignore"))
            .and_then(|m| m.modified())
            .ok(),
        fs::metadata(canonical_root.join(".gitignore"))
            .and_then(|m| m.modified())
            .ok(),
    ]
}

fn is_mtime_racy(mtime: SystemTime, started_sys: SystemTime, finished_sys: SystemTime) -> bool {
    let lower_ok = match started_sys.checked_sub(COARSE_MTIME_SAFETY_WINDOW) {
        Some(win_start) => mtime >= win_start,
        None => true,
    };
    let upper_ok = match finished_sys.checked_add(COARSE_MTIME_SAFETY_WINDOW) {
        Some(win_end) => mtime <= win_end,
        None => true,
    };
    lower_ok && upper_ok
}

fn is_dir_stale(
    dir_path: &Path,
    recorded: Option<SystemTime>,
    started_sys: SystemTime,
    finished_sys: SystemTime,
) -> bool {
    let Ok(current) = fs::metadata(dir_path).and_then(|m| m.modified()) else {
        return true;
    };
    if recorded != Some(current) {
        return true;
    }
    is_mtime_racy(current, started_sys, finished_sys)
}

fn is_optional_file_stale(
    path: &Path,
    recorded: Option<SystemTime>,
    started_sys: SystemTime,
    finished_sys: SystemTime,
) -> bool {
    let current = fs::metadata(path).and_then(|m| m.modified()).ok();
    if current != recorded {
        return true;
    }
    match current {
        Some(mt) => is_mtime_racy(mt, started_sys, finished_sys),
        None => false,
    }
}

fn is_index_fresh(idx: &WorkspaceIndex, canonical_root: &Path, target_dir: &Path) -> bool {
    if idx.invalidated
        || idx.entries.is_empty()
        || idx.built_at.elapsed() >= Duration::from_secs(INDEX_TTL_SECS)
    {
        return false;
    }

    if is_dir_stale(
        canonical_root,
        idx.root_mtime,
        idx.built_at_sys,
        idx.built_finished_sys,
    ) {
        return false;
    }

    if is_optional_file_stale(
        &canonical_root.join(".gcbignore"),
        idx.ignore_mtimes[0],
        idx.built_at_sys,
        idx.built_finished_sys,
    ) || is_optional_file_stale(
        &canonical_root.join(".gitignore"),
        idx.ignore_mtimes[1],
        idx.built_at_sys,
        idx.built_finished_sys,
    ) {
        return false;
    }

    let target_rel_prefix: Option<String> = if target_dir != canonical_root {
        let Ok(rel) = target_dir.strip_prefix(canonical_root) else {
            return false;
        };
        let norm = rel.to_string_lossy().replace('\\', "/");
        if norm.is_empty() {
            None
        } else {
            let mut cur_rel = norm.as_str();
            loop {
                let recorded = idx
                    .dir_mtimes
                    .iter()
                    .find(|(p, _)| p == cur_rel)
                    .and_then(|(_, mt)| *mt);
                if is_dir_stale(
                    &canonical_root.join(cur_rel),
                    recorded,
                    idx.built_at_sys,
                    idx.built_finished_sys,
                ) {
                    return false;
                }
                match cur_rel.rsplit_once('/') {
                    Some((parent, _)) if !parent.is_empty() => cur_rel = parent,
                    _ => break,
                }
            }
            Some(format!("{norm}/"))
        }
    } else {
        None
    };

    let mut checked = 0usize;
    for (rel_dir, recorded_mt) in &idx.dir_mtimes {
        if let Some(ref pref) = target_rel_prefix {
            if !rel_dir.starts_with(pref) {
                continue;
            }
        }
        if is_dir_stale(
            &canonical_root.join(rel_dir),
            *recorded_mt,
            idx.built_at_sys,
            idx.built_finished_sys,
        ) {
            return false;
        }
        checked += 1;
        if checked >= MAX_STALE_CHECK_DIRS {
            break;
        }
    }

    true
}

fn build_workspace_index_parallel(
    canonical_root: &Path,
) -> (Vec<IndexedEntry>, Vec<(String, Option<SystemTime>)>) {
    let git_active = Arc::new(collect_git_active_paths(canonical_root));
    let collected: Arc<Mutex<(Vec<IndexedEntry>, Vec<(String, Option<SystemTime>)>)>> =
        Arc::new(Mutex::new((Vec::with_capacity(512), Vec::with_capacity(64))));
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
            let modified_sys = meta.modified().ok();
            let mtime_ms = modified_sys
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_millis() as u64)
                .unwrap_or(0);
            let is_git_active = git_active.contains(&rel_norm);

            let mut guard = collected.lock().unwrap();
            if guard.0.len() >= MAX_INDEXED_ENTRIES {
                return ignore::WalkState::Quit;
            }
            if is_dir {
                guard.1.push((rel_norm.clone(), modified_sys));
            }
            guard.0.push(IndexedEntry {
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

    let (mut entries, mut dir_mtimes) = Arc::try_unwrap(collected)
        .map(|m| m.into_inner().unwrap())
        .unwrap_or_else(|arc| arc.lock().unwrap().clone());
    entries.sort_by(|a, b| a.relative_path.cmp(&b.relative_path));
    dir_mtimes.sort_by(|a, b| {
        a.0.matches('/')
            .count()
            .cmp(&b.0.matches('/').count())
            .then_with(|| a.0.cmp(&b.0))
    });
    (entries, dir_mtimes)
}

impl WorkspaceIndexManager {
    pub fn new() -> Self {
        Self::default()
    }

    fn build_and_store(&self, canonical_root: &Path) -> Option<WorkspaceIndex> {
        let build_seq = self.next_seq.fetch_add(1, Ordering::SeqCst) + 1;
        let started_at = Instant::now();
        let started_sys = SystemTime::now();
        let root_mtime = fs::metadata(canonical_root).and_then(|m| m.modified()).ok();
        let ignore_mtimes = snapshot_ignore_mtimes(canonical_root);
        let (entries, dir_mtimes) = build_workspace_index_parallel(canonical_root);
        let finished_sys = SystemTime::now();

        let mut map = self.inner.write().unwrap();
        if let Some(existing) = map.get(canonical_root) {
            if existing.seq > build_seq {
                // A newer build, invalidation, or write-through mutation landed while we walked.
                return if existing.invalidated {
                    None
                } else {
                    Some(existing.clone())
                };
            }
        }
        let existing_frecency = map
            .get(canonical_root)
            .map(|idx| idx.frecency.clone())
            .unwrap_or_default();
        let fresh = WorkspaceIndex {
            entries,
            built_at: started_at,
            built_at_sys: started_sys,
            frecency: existing_frecency,
            built_finished_sys: finished_sys,
            root_mtime,
            ignore_mtimes,
            dir_mtimes,
            seq: build_seq,
            invalidated: false,
        };
        map.insert(canonical_root.to_path_buf(), fresh.clone());
        Some(fresh)
    }

    pub fn warm_workspace(&self, canonical_root: &Path) {
        let _ = self.build_and_store(canonical_root);
    }

    pub fn warm_workspace_async(&self, canonical_root: PathBuf) {
        let mgr = self.clone();
        std::thread::spawn(move || {
            mgr.warm_workspace(&canonical_root);
        });
    }

    pub fn invalidate(&self, canonical_root: &Path) {
        let seq = self.next_seq.fetch_add(1, Ordering::SeqCst) + 1;
        let mut map = self.inner.write().unwrap();
        if let Some(idx) = map.get_mut(canonical_root) {
            idx.seq = idx.seq.max(seq);
            idx.invalidated = true;
        } else {
            let now_sys = SystemTime::now();
            map.insert(
                canonical_root.to_path_buf(),
                WorkspaceIndex {
                    entries: Vec::new(),
                    built_at: Instant::now(),
                    built_at_sys: now_sys,
                    frecency: HashMap::new(),
                    built_finished_sys: now_sys,
                    root_mtime: None,
                    ignore_mtimes: [None, None],
                    dir_mtimes: Vec::new(),
                    seq,
                    invalidated: true,
                },
            );
        }
    }

    pub fn get_or_build(&self, canonical_root: &Path) -> WorkspaceIndex {
        self.get_or_build_for_dir(canonical_root, canonical_root)
    }

    pub fn get_or_build_for_dir(&self, canonical_root: &Path, target_dir: &Path) -> WorkspaceIndex {
        {
            let map = self.inner.read().unwrap();
            if let Some(idx) = map.get(canonical_root) {
                if is_index_fresh(idx, canonical_root, target_dir) {
                    return idx.clone();
                }
            }
        }
        if let Some(fresh) = self.build_and_store(canonical_root) {
            return fresh;
        }
        if let Some(fresh) = self.build_and_store(canonical_root) {
            return fresh;
        }
        let started_at = Instant::now();
        let started_sys = SystemTime::now();
        let root_mtime = fs::metadata(canonical_root).and_then(|m| m.modified()).ok();
        let ignore_mtimes = snapshot_ignore_mtimes(canonical_root);
        let (entries, dir_mtimes) = build_workspace_index_parallel(canonical_root);
        let finished_sys = SystemTime::now();
        let frecency = self
            .inner
            .read()
            .unwrap()
            .get(canonical_root)
            .map(|idx| idx.frecency.clone())
            .unwrap_or_default();
        WorkspaceIndex {
            entries,
            built_at: started_at,
            built_at_sys: started_sys,
            frecency,
            built_finished_sys: finished_sys,
            root_mtime,
            ignore_mtimes,
            dir_mtimes,
            seq: 0,
            invalidated: false,
        }
    }

    /// Write-through update & frecency bump on read/edit/write.
    pub fn record_access(&self, canonical_root: &Path, rel_path: &str, boost: f64, mutated: bool) {
        let norm = rel_path.replace('\\', "/");
        let new_seq = if mutated {
            Some(self.next_seq.fetch_add(1, Ordering::SeqCst) + 1)
        } else {
            None
        };
        let mut map = self.inner.write().unwrap();
        if let Some(idx) = map.get_mut(canonical_root) {
            let entry_score = idx.frecency.entry(norm.clone()).or_insert(0.0);
            *entry_score = (*entry_score + boost).min(20.0);
            if let Some(seq) = new_seq {
                idx.seq = idx.seq.max(seq);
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
        } else {
            let mut frecency = HashMap::new();
            frecency.insert(norm, boost.min(20.0));
            let now_sys = SystemTime::now();
            map.insert(
                canonical_root.to_path_buf(),
                WorkspaceIndex {
                    entries: Vec::new(),
                    built_at: Instant::now(),
                    built_at_sys: now_sys,
                    frecency,
                    built_finished_sys: now_sys,
                    root_mtime: None,
                    ignore_mtimes: [None, None],
                    dir_mtimes: Vec::new(),
                    seq: new_seq.unwrap_or(0),
                    invalidated: true,
                },
            );
        }
    }

    pub fn remove_path(&self, canonical_root: &Path, rel_path: &str) {
        let norm = rel_path.replace('\\', "/");
        let seq = self.next_seq.fetch_add(1, Ordering::SeqCst) + 1;
        let mut map = self.inner.write().unwrap();
        if let Some(idx) = map.get_mut(canonical_root) {
            idx.seq = idx.seq.max(seq);
            idx.entries.retain(|e| e.relative_path != norm);
            idx.dir_mtimes.retain(|(p, _)| p != &norm);
        } else {
            let now_sys = SystemTime::now();
            map.insert(
                canonical_root.to_path_buf(),
                WorkspaceIndex {
                    entries: Vec::new(),
                    built_at: Instant::now(),
                    built_at_sys: now_sys,
                    frecency: HashMap::new(),
                    built_finished_sys: now_sys,
                    root_mtime: None,
                    ignore_mtimes: [None, None],
                    dir_mtimes: Vec::new(),
                    seq,
                    invalidated: true,
                },
            );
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

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    #[test]
    fn async_warm_race_and_subdirectory_writes_never_hide_new_files() {
        for _ in 0..40 {
            let dir = TempDir::new().unwrap();
            let root = fs::canonicalize(dir.path()).unwrap();
            let mgr = WorkspaceIndexManager::new();

            // Simulate session.bind warming concurrently with rapid filesystem population
            mgr.warm_workspace_async(root.clone());

            fs::write(root.join(".gcbignore"), "ignored_dir/\n").unwrap();
            fs::create_dir_all(root.join("ignored_dir")).unwrap();
            fs::write(root.join("ignored_dir/skip.ts"), "export const x = 1;").unwrap();
            fs::create_dir_all(root.join("src")).unwrap();
            fs::write(root.join("src/app.ts"), "export const ok = true;\n").unwrap();

            let idx = mgr.get_or_build(&root);
            let paths: Vec<&str> = idx.entries.iter().map(|e| e.relative_path.as_str()).collect();
            assert!(
                paths.contains(&"src/app.ts"),
                "expected src/app.ts in index, got {paths:?}"
            );
            assert!(!paths.iter().any(|p| p.contains("ignored_dir")));
        }
    }

    #[test]
    fn subdirectory_file_addition_and_gcbignore_edit_invalidate_cached_index() {
        let dir = TempDir::new().unwrap();
        let root = fs::canonicalize(dir.path()).unwrap();
        fs::create_dir_all(root.join("src")).unwrap();
        fs::write(root.join("src/initial.ts"), "export const a = 1;\n").unwrap();

        // Wait past the coarse mtime safety window so the first cached snapshot settles cleanly.
        std::thread::sleep(Duration::from_millis(80));
        let mgr = WorkspaceIndexManager::new();
        let first = mgr.get_or_build(&root);
        let first_seq = first.seq;
        assert!(first.entries.iter().any(|e| e.relative_path == "src/initial.ts"));

        // Steady-state lookup should hit the cached index without rebuilding.
        let cached = mgr.get_or_build(&root);
        assert_eq!(cached.seq, first_seq);

        // Creating a file inside an existing subdirectory only updates `src/` mtime, not root mtime.
        std::thread::sleep(Duration::from_millis(25));
        fs::write(root.join("src/added.ts"), "export const b = 2;\n").unwrap();
        let after_add = mgr.get_or_build(&root);
        assert!(after_add.seq > first_seq);
        assert!(after_add.entries.iter().any(|e| e.relative_path == "src/added.ts"));

        // Wait past coarse window, then edit .gcbignore to ignore `src/added.ts`.
        std::thread::sleep(Duration::from_millis(80));
        let settled = mgr.get_or_build(&root);
        let settled_seq = settled.seq;
        std::thread::sleep(Duration::from_millis(25));
        fs::write(root.join(".gcbignore"), "src/added.ts\n").unwrap();
        let after_ignore = mgr.get_or_build(&root);
        assert!(after_ignore.seq > settled_seq);
        assert!(!after_ignore.entries.iter().any(|e| e.relative_path == "src/added.ts"));
        assert!(after_ignore.entries.iter().any(|e| e.relative_path == "src/initial.ts"));
    }

    #[test]
    fn invalidate_preserves_frecency_and_forces_rebuild() {
        let dir = TempDir::new().unwrap();
        let root = fs::canonicalize(dir.path()).unwrap();
        fs::write(root.join("main.rs"), "fn main() {}\n").unwrap();

        std::thread::sleep(Duration::from_millis(80));
        let mgr = WorkspaceIndexManager::new();
        let first = mgr.get_or_build(&root);
        mgr.record_access(&root, "main.rs", 3.0, false);
        mgr.invalidate(&root);

        let rebuilt = mgr.get_or_build(&root);
        assert!(rebuilt.seq > first.seq);
        assert_eq!(rebuilt.frecency.get("main.rs").copied(), Some(3.0));
    }
}
