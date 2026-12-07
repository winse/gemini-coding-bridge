use crate::error::{HostError, HostResult};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};
use uuid::Uuid;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceRecord {
    pub workspace_id: String,
    pub name: String,
    /// Stored locally in Host state; never returned to Gemini AI prompt/tool output.
    pub root_path: PathBuf,
    pub allow_send_to_gemini: bool,
    pub created_at_ms: u64,
    pub last_used_at_ms: u64,
    pub revoked: bool,
    #[serde(default)]
    pub ephemeral: bool,
    #[serde(default)]
    pub parent_workspace_id: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspacePublicSummary {
    pub workspace_id: String,
    pub name: String,
    pub display_hint: String,
    pub allow_send_to_gemini: bool,
    pub last_used_at_ms: u64,
}

impl From<&WorkspaceRecord> for WorkspacePublicSummary {
    fn from(rec: &WorkspaceRecord) -> Self {
        let parent_name = rec
            .root_path
            .parent()
            .and_then(|p| p.file_name())
            .and_then(|s| s.to_str())
            .unwrap_or("");
        let display_hint = if parent_name.is_empty() {
            rec.name.clone()
        } else {
            format!(".../{}/{}", parent_name, rec.name)
        };
        Self {
            workspace_id: rec.workspace_id.clone(),
            name: rec.name.clone(),
            display_hint,
            allow_send_to_gemini: rec.allow_send_to_gemini,
            last_used_at_ms: rec.last_used_at_ms,
        }
    }
}

pub struct WorkspaceRegistry {
    state_file: PathBuf,
    records: HashMap<String, WorkspaceRecord>,
}

impl WorkspaceRegistry {
    pub fn load(data_dir: &Path) -> HostResult<Self> {
        fs::create_dir_all(data_dir)
            .map_err(|e| HostError::permission_denied(format!("Cannot create host data dir: {e}")))?;
        restrict_dir_permissions(data_dir);

        let state_file = data_dir.join("workspaces.json");
        let records = if state_file.exists() {
            let content = fs::read_to_string(&state_file).map_err(|e| {
                HostError::invalid_protocol(format!("Failed reading workspaces.json: {e}"))
            })?;
            let list: Vec<WorkspaceRecord> = serde_json::from_str(&content).unwrap_or_default();
            list.into_iter()
                .filter(|r| !r.ephemeral)
                .map(|r| (r.workspace_id.clone(), r))
                .collect()
        } else {
            HashMap::new()
        };

        Ok(Self {
            state_file,
            records,
        })
    }

    pub fn save(&self) -> HostResult<()> {
        let mut list: Vec<&WorkspaceRecord> =
            self.records.values().filter(|r| !r.ephemeral).collect();
        list.sort_by_key(|r| r.created_at_ms);
        let serialized = serde_json::to_string_pretty(&list)
            .map_err(|e| HostError::invalid_protocol(format!("Serialize workspaces failed: {e}")))?;
        fs::write(&self.state_file, serialized).map_err(|e| {
            HostError::permission_denied(format!("Failed writing workspaces.json: {e}"))
        })?;
        restrict_file_permissions(&self.state_file);
        Ok(())
    }

    pub fn register_directory(
        &mut self,
        selected_dir: &Path,
        allow_send_to_gemini: bool,
    ) -> HostResult<WorkspacePublicSummary> {
        let canonical = fs::canonicalize(selected_dir).map_err(|e| {
            HostError::invalid_path(format!("Selected directory does not exist or is inaccessible: {e}"))
        })?;
        let meta = fs::metadata(&canonical)
            .map_err(|e| HostError::invalid_path(format!("Cannot stat directory: {e}")))?;
        if !meta.is_dir() {
            return Err(HostError::invalid_path("Selected path is not a directory"));
        }
        if canonical.parent().is_none() {
            return Err(HostError::permission_denied(
                "Refusing to authorize entire filesystem root as a project workspace",
            ));
        }

        let now = now_ms();
        if let Some(existing) = self
            .records
            .values_mut()
            .find(|r| !r.ephemeral && r.root_path == canonical)
        {
            existing.revoked = false;
            existing.allow_send_to_gemini = allow_send_to_gemini;
            existing.last_used_at_ms = now;
            let summary = WorkspacePublicSummary::from(&*existing);
            self.save()?;
            return Ok(summary);
        }

        let name = canonical
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("workspace")
            .to_string();
        let workspace_id = format!("ws-{}", &Uuid::new_v4().simple().to_string()[..12]);
        let record = WorkspaceRecord {
            workspace_id: workspace_id.clone(),
            name,
            root_path: canonical,
            allow_send_to_gemini,
            created_at_ms: now,
            last_used_at_ms: now,
            revoked: false,
            ephemeral: false,
            parent_workspace_id: None,
        };
        let summary = WorkspacePublicSummary::from(&record);
        self.records.insert(workspace_id, record);
        self.save()?;
        Ok(summary)
    }

    /// Registers an in-memory ephemeral Git worktree workspace derived from an authorized parent workspace.
    /// Never written to `workspaces.json` and hidden from `list_active()`.
    pub fn register_ephemeral_worktree(
        &mut self,
        parent_workspace_id: &str,
        subagent_id: &str,
        worktree_dir: &Path,
    ) -> HostResult<WorkspacePublicSummary> {
        let parent = self.get_authorized(parent_workspace_id)?.clone();
        let canonical = fs::canonicalize(worktree_dir).map_err(|e| {
            HostError::invalid_path(format!("Worktree directory does not exist: {e}"))
        })?;
        let now = now_ms();
        let workspace_id = format!("wt-{}", &Uuid::new_v4().simple().to_string()[..12]);
        let record = WorkspaceRecord {
            workspace_id: workspace_id.clone(),
            name: format!("{} [wt:{}]", parent.name, subagent_id),
            root_path: canonical,
            allow_send_to_gemini: parent.allow_send_to_gemini,
            created_at_ms: now,
            last_used_at_ms: now,
            revoked: false,
            ephemeral: true,
            parent_workspace_id: Some(parent_workspace_id.to_string()),
        };
        let summary = WorkspacePublicSummary::from(&record);
        self.records.insert(workspace_id, record);
        Ok(summary)
    }

    pub fn remove_ephemeral(&mut self, workspace_id: &str) -> Option<WorkspaceRecord> {
        if self
            .records
            .get(workspace_id)
            .map(|r| r.ephemeral)
            .unwrap_or(false)
        {
            self.records.remove(workspace_id)
        } else {
            None
        }
    }

    pub fn list_active(&self) -> Vec<WorkspacePublicSummary> {
        let mut items: Vec<WorkspacePublicSummary> = self
            .records
            .values()
            .filter(|r| !r.revoked && !r.ephemeral && r.allow_send_to_gemini)
            .map(WorkspacePublicSummary::from)
            .collect();
        items.sort_by(|a, b| b.last_used_at_ms.cmp(&a.last_used_at_ms));
        items
    }

    pub fn revoke(&mut self, workspace_id: &str) -> HostResult<bool> {
        if let Some(rec) = self.records.get_mut(workspace_id) {
            rec.revoked = true;
            if !rec.ephemeral {
                self.save()?;
            }
            Ok(true)
        } else {
            Err(HostError::permission_denied(format!(
                "Unknown workspaceId '{workspace_id}'"
            )))
        }
    }

    pub fn get_authorized(&self, workspace_id: &str) -> HostResult<&WorkspaceRecord> {
        let rec = self.records.get(workspace_id).ok_or_else(|| {
            HostError::permission_denied(format!("Workspace '{workspace_id}' is not authorized"))
        })?;
        if rec.revoked || !rec.allow_send_to_gemini {
            return Err(HostError::permission_denied(format!(
                "Workspace '{workspace_id}' authorization has been revoked or cloud transfer not consented"
            )));
        }
        Ok(rec)
    }
}

/// Invokes OS folder picker on Windows (or reads test override path in automated tests).
pub async fn pick_native_folder(prompt_title: Option<&str>) -> HostResult<PathBuf> {
    if let Ok(mock_path) = std::env::var("GCB_TEST_PICKER_PATH") {
        let trimmed = mock_path.trim();
        if trimmed == "__CANCEL__" {
            return Err(HostError::user_rejected("User cancelled folder selection"));
        }
        if !trimmed.is_empty() {
            return Ok(PathBuf::from(trimmed));
        }
    }

    #[cfg(windows)]
    {
        let title = prompt_title.unwrap_or("Select Project Folder for Gemini Coding Bridge");
        let safe_title = title.replace('\'', "''");
        let script = format!(
            "Add-Type -AssemblyName System.Windows.Forms; \
             $dlg = New-Object System.Windows.Forms.FolderBrowserDialog; \
             $dlg.Description = '{safe_title}'; \
             $dlg.ShowNewFolderButton = $false; \
             if ($dlg.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) {{ \
                 [Console]::Out.Write($dlg.SelectedPath) \
             }} else {{ exit 2 }}"
        );
        let output = tokio::process::Command::new("powershell.exe")
            .args(["-NoProfile", "-NonInteractive", "-Sta", "-Command", &script])
            .output()
            .await
            .map_err(|e| HostError::permission_denied(format!("Failed launching folder dialog: {e}")))?;

        if output.status.code() == Some(2) {
            return Err(HostError::user_rejected("User cancelled native folder dialog"));
        }
        if !output.status.success() {
            return Err(HostError::permission_denied(
                "Native folder dialog exited abnormally",
            ));
        }
        let chosen = String::from_utf8_lossy(&output.stdout).trim().to_string();
        if chosen.is_empty() {
            return Err(HostError::user_rejected("No folder selected"));
        }
        return Ok(PathBuf::from(chosen));
    }

    #[cfg(not(windows))]
    {
        let _ = prompt_title;
        Err(HostError::permission_denied(
            "Interactive native picker requires Windows desktop or GCB_TEST_PICKER_PATH in headless CI",
        ))
    }
}

pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

#[cfg(unix)]
fn restrict_dir_permissions(path: &Path) {
    use std::os::unix::fs::PermissionsExt;
    let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o700));
}

#[cfg(not(unix))]
fn restrict_dir_permissions(_path: &Path) {}

#[cfg(unix)]
fn restrict_file_permissions(path: &Path) {
    use std::os::unix::fs::PermissionsExt;
    let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o600));
}

#[cfg(not(unix))]
fn restrict_file_permissions(_path: &Path) {}
