use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use tempfile::NamedTempFile;

use crate::filesystem::CrossProcessFileLock;
use crate::mcp_server::daemon_state::gcb_state_dir;
use crate::workspace::now_ms;

const MAX_PERSISTED_SESSIONS: usize = 200;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PersistedDockSession {
    pub conv_id: String,
    pub task_id: String,
    pub session_id: String,
    pub workspace_id: String,
    pub workspace_root: String,
    pub effective_root: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub worktree_path: Option<String>,
    pub target: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub platform: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model_selection: Option<super::WebModelSelection>,
    pub mode: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tab_id: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tab_url: Option<String>,
    pub caller_agent: String,
    pub last_state: String,
    pub followup_turn: u32,
    pub created_at_ms: u64,
    pub updated_at_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct DockSessionsFile {
    #[serde(default = "default_v")]
    v: u32,
    #[serde(default)]
    sessions: HashMap<String, PersistedDockSession>,
    #[serde(default, skip_serializing_if = "HashSet::is_empty")]
    acp_hidden: HashSet<String>,
}

fn default_v() -> u32 {
    1
}

pub fn dock_sessions_path() -> io::Result<PathBuf> {
    Ok(gcb_state_dir()?.join("dock-sessions.json"))
}

fn load_sessions_file(path: &Path) -> DockSessionsFile {
    let Ok(raw) = fs::read_to_string(path) else {
        return DockSessionsFile {
            v: 1,
            ..Default::default()
        };
    };
    serde_json::from_str::<DockSessionsFile>(&raw).unwrap_or_else(|_| DockSessionsFile {
        v: 1,
        ..Default::default()
    })
}

fn save_sessions_file(path: &Path, data: &DockSessionsFile) -> io::Result<()> {
    let parent = path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    fs::create_dir_all(parent)?;
    let bytes = serde_json::to_vec_pretty(data)
        .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))?;
    let mut tmp = NamedTempFile::new_in(parent)?;
    tmp.write_all(&bytes)?;
    let _ = tmp.as_file().sync_data();
    crate::filesystem::restrict_owner_only_file(tmp.path());
    crate::filesystem::persist_temp_file_atomic(tmp, path)
        .map_err(|e| io::Error::new(e.error.kind(), e.error))?;
    crate::filesystem::restrict_owner_only_file(path);
    Ok(())
}

#[derive(Clone)]
pub struct DockSessionStore {
    path_override: Option<PathBuf>,
}

impl DockSessionStore {
    pub fn new() -> Self {
        Self {
            path_override: None,
        }
    }

    pub fn with_path(path: PathBuf) -> Self {
        Self {
            path_override: Some(path),
        }
    }

    fn resolve_path(&self) -> io::Result<PathBuf> {
        if let Some(ref p) = self.path_override {
            return Ok(p.clone());
        }
        dock_sessions_path()
    }

    // The daemon and ACP stdio processes can update the same index concurrently.
    fn lock(path: &Path) -> io::Result<CrossProcessFileLock> {
        CrossProcessFileLock::acquire(
            &path.with_extension("json.lock"),
            std::time::Duration::from_secs(3),
        )
    }

    /// ACP deletion only affects ACP history. Dock and browser conversations stay intact.
    pub(crate) fn hide_from_acp(&self, conv_id: &str) -> io::Result<()> {
        let path = self.resolve_path()?;
        let _guard = Self::lock(&path)?;
        let mut file = load_sessions_file(&path);
        if file.sessions.contains_key(conv_id) && file.acp_hidden.insert(conv_id.into()) {
            save_sessions_file(&path, &file)?;
        }
        Ok(())
    }

    pub(crate) fn acp_hidden(&self) -> HashSet<String> {
        self.resolve_path()
            .map(|path| load_sessions_file(&path).acp_hidden)
            .unwrap_or_default()
    }

    pub fn upsert(&self, mut record: PersistedDockSession) {
        let Ok(path) = self.resolve_path() else {
            return;
        };
        let Ok(_guard) = Self::lock(&path) else {
            return;
        };
        let mut file = load_sessions_file(&path);
        if record.updated_at_ms == 0 {
            record.updated_at_ms = now_ms();
        }
        file.sessions.insert(record.conv_id.clone(), record);
        if file.sessions.len() > MAX_PERSISTED_SESSIONS {
            let mut ordered: Vec<(String, u64)> = file
                .sessions
                .iter()
                .map(|(k, v)| (k.clone(), v.updated_at_ms))
                .collect();
            ordered.sort_by_key(|(_, ts)| *ts);
            let excess = file.sessions.len().saturating_sub(MAX_PERSISTED_SESSIONS);
            for (k, _) in ordered.into_iter().take(excess) {
                file.sessions.remove(&k);
                file.acp_hidden.remove(&k);
            }
        }
        let _ = save_sessions_file(&path, &file);
    }

    pub fn get(&self, conv_id: &str) -> Option<PersistedDockSession> {
        let path = self.resolve_path().ok()?;
        let file = load_sessions_file(&path);
        file.sessions.get(conv_id).cloned()
    }

    pub fn remove(&self, conv_id: &str) -> bool {
        let Ok(path) = self.resolve_path() else {
            return false;
        };
        let Ok(_guard) = Self::lock(&path) else {
            return false;
        };
        let mut file = load_sessions_file(&path);
        let existed = file.sessions.remove(conv_id).is_some();
        if existed {
            file.acp_hidden.remove(conv_id);
            let _ = save_sessions_file(&path, &file);
        }
        existed
    }

    pub fn list(&self, filter_cwd: Option<&str>) -> Vec<PersistedDockSession> {
        let Ok(path) = self.resolve_path() else {
            return Vec::new();
        };
        let file = load_sessions_file(&path);
        let norm_filter = filter_cwd
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(normalize_dir_key);
        let mut items: Vec<PersistedDockSession> = file
            .sessions
            .into_values()
            .filter(|rec| {
                let Some(ref target) = norm_filter else {
                    return true;
                };
                normalize_dir_key(&rec.workspace_root) == *target
                    || normalize_dir_key(&rec.effective_root) == *target
            })
            .collect();
        items.sort_by(|a, b| b.updated_at_ms.cmp(&a.updated_at_ms));
        items
    }

    pub fn latest_for_cwd(&self, cwd: &str) -> Option<PersistedDockSession> {
        self.list(Some(cwd)).into_iter().next()
    }
}

impl Default for DockSessionStore {
    fn default() -> Self {
        Self::new()
    }
}

fn normalize_dir_key(raw: &str) -> String {
    let stripped = raw.trim().strip_prefix(r"\\?\").unwrap_or(raw.trim());
    let unified = stripped
        .replace('\\', "/")
        .trim_end_matches('/')
        .to_string();
    #[cfg(windows)]
    {
        unified.to_ascii_lowercase()
    }
    #[cfg(not(windows))]
    {
        unified
    }
}
