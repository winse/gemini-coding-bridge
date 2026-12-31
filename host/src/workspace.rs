use crate::error::{HostError, HostResult};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};
use tempfile::NamedTempFile;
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
    #[serde(default = "default_true_flag")]
    pub allow_subdirectory_dispatch: bool,
}

fn default_true_flag() -> bool {
    true
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspacePublicSummary {
    pub workspace_id: String,
    pub name: String,
    pub display_hint: String,
    pub allow_send_to_gemini: bool,
    pub allow_subdirectory_dispatch: bool,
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
            allow_subdirectory_dispatch: rec.allow_subdirectory_dispatch,
            last_used_at_ms: rec.last_used_at_ms,
        }
    }
}

pub struct WorkspaceRegistry {
    state_file: PathBuf,
    records: HashMap<String, WorkspaceRecord>,
    last_disk_stamp: Option<(Option<SystemTime>, u64)>,
}

fn read_disk_stamp(path: &Path) -> Option<(Option<SystemTime>, u64)> {
    fs::metadata(path)
        .ok()
        .map(|meta| (meta.modified().ok(), meta.len()))
}

impl WorkspaceRegistry {
    fn lock_file_path(&self) -> PathBuf {
        self.state_file.with_extension("json.lock")
    }

    fn acquire_state_lock(&self) -> Option<crate::filesystem::CrossProcessFileLock> {
        crate::filesystem::CrossProcessFileLock::acquire(
            &self.lock_file_path(),
            std::time::Duration::from_secs(5),
        )
        .ok()
    }

    pub fn load(data_dir: &Path) -> HostResult<Self> {
        fs::create_dir_all(data_dir)
            .map_err(|e| HostError::permission_denied(format!("Cannot create host data dir: {e}")))?;
        restrict_dir_permissions(data_dir);

        let state_file = data_dir.join("workspaces.json");
        let last_disk_stamp = read_disk_stamp(&state_file);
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
            last_disk_stamp,
        })
    }

    pub fn needs_reload(&self) -> bool {
        read_disk_stamp(&self.state_file) != self.last_disk_stamp
    }

    /// Reloads persisted non-ephemeral workspaces from `workspaces.json` so multiple concurrent
    /// browser host processes sharing one data directory observe each other's authorizations and
    /// revocations without dropping in-memory ephemeral Git worktrees.
    pub fn reload_from_disk(&mut self) -> HostResult<()> {
        let stamp = read_disk_stamp(&self.state_file);
        if self.state_file.exists() {
            let content = fs::read_to_string(&self.state_file).map_err(|e| {
                HostError::invalid_protocol(format!("Failed reading workspaces.json: {e}"))
            })?;
            if let Ok(list) = serde_json::from_str::<Vec<WorkspaceRecord>>(&content) {
                self.records.retain(|_, r| r.ephemeral);
                for rec in list.into_iter().filter(|r| !r.ephemeral) {
                    self.records.insert(rec.workspace_id.clone(), rec);
                }
            }
        }
        self.last_disk_stamp = stamp;
        Ok(())
    }

    pub fn save(&mut self) -> HostResult<()> {
        let mut list: Vec<&WorkspaceRecord> =
            self.records.values().filter(|r| !r.ephemeral).collect();
        list.sort_by_key(|r| r.created_at_ms);
        let serialized = serde_json::to_string_pretty(&list)
            .map_err(|e| HostError::invalid_protocol(format!("Serialize workspaces failed: {e}")))?;
        let parent = self
            .state_file
            .parent()
            .filter(|p| !p.as_os_str().is_empty())
            .unwrap_or_else(|| Path::new("."));
        let mut tmp = NamedTempFile::new_in(parent).map_err(|e| {
            HostError::permission_denied(format!("Failed creating temp workspaces file: {e}"))
        })?;
        tmp.write_all(serialized.as_bytes()).map_err(|e| {
            HostError::permission_denied(format!("Failed writing temp workspaces file: {e}"))
        })?;
        let _ = tmp.as_file().sync_data();
        crate::filesystem::persist_temp_file_atomic(tmp, &self.state_file).map_err(|e| {
            HostError::permission_denied(format!("Failed persisting workspaces.json: {}", e.error))
        })?;
        restrict_file_permissions(&self.state_file);
        self.last_disk_stamp = read_disk_stamp(&self.state_file);
        Ok(())
    }

    pub fn register_directory(
        &mut self,
        selected_dir: &Path,
        allow_send_to_gemini: bool,
    ) -> HostResult<WorkspacePublicSummary> {
        self.register_directory_with_options(selected_dir, allow_send_to_gemini, true)
    }

    pub fn register_directory_with_options(
        &mut self,
        selected_dir: &Path,
        allow_send_to_gemini: bool,
        allow_subdirectory_dispatch: bool,
    ) -> HostResult<WorkspacePublicSummary> {
        let _lock_guard = self.acquire_state_lock();
        let _ = self.reload_from_disk();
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
            existing.allow_subdirectory_dispatch = allow_subdirectory_dispatch;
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
            allow_subdirectory_dispatch,
        };
        let summary = WorkspacePublicSummary::from(&record);
        self.records.insert(workspace_id, record);
        self.save()?;
        Ok(summary)
    }

    /// Derives or reuses an in-memory scoped child workspace bounded strictly to `child_dir`
    /// under an authorized parent workspace (`allow_subdirectory_dispatch == true`).
    pub fn ensure_scoped_child_workspace(
        &mut self,
        parent_workspace_id: &str,
        child_dir: &Path,
    ) -> HostResult<WorkspacePublicSummary> {
        let parent = self.get_authorized(parent_workspace_id)?.clone();
        if !parent.allow_subdirectory_dispatch {
            return Err(HostError::permission_denied(format!(
                "Parent workspace '{}' does not allow subdirectory dispatch",
                parent_workspace_id
            )));
        }
        let canonical = fs::canonicalize(child_dir).map_err(|e| {
            HostError::invalid_path(format!("Child workspace directory does not exist: {e}"))
        })?;
        let norm_parent = crate::workspace_resolver::normalize_existing_dir(&parent.root_path)
            .map_err(|e| HostError::invalid_path(e.to_string()))?;
        let norm_child = crate::workspace_resolver::normalize_existing_dir(&canonical)
            .map_err(|e| HostError::invalid_path(e.to_string()))?;
        let is_inherited_worktree = std::env::var("GCB_DISABLE_WORKTREE_INHERIT").as_deref()
            != Ok("1")
            && crate::workspace_resolver::detect_git_worktree_main_repo_root(&norm_child)
                .map(|main_root| {
                    crate::workspace_resolver::paths_equal(&main_root, &norm_parent)
                        || crate::workspace_resolver::is_same_or_subpath(&main_root, &norm_parent)
                })
                .unwrap_or(false);
        if !crate::workspace_resolver::is_same_or_subpath(&norm_child, &norm_parent)
            && !is_inherited_worktree
        {
            return Err(HostError::permission_denied(format!(
                "Child directory '{}' is outside authorized parent '{}'",
                norm_child.display(),
                norm_parent.display()
            )));
        }
        if crate::workspace_resolver::paths_equal(&norm_child, &norm_parent) {
            return Ok(WorkspacePublicSummary::from(&parent));
        }

        let now = now_ms();
        if let Some(existing) = self.records.values_mut().find(|r| {
            r.ephemeral
                && !r.revoked
                && r.parent_workspace_id.as_deref() == Some(parent_workspace_id)
                && r.workspace_id.starts_with("ws_scoped_")
                && r.root_path == canonical
        }) {
            existing.last_used_at_ms = now;
            return Ok(WorkspacePublicSummary::from(&*existing));
        }

        let child_name = canonical
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("subproject")
            .to_string();
        let workspace_id = format!("ws_scoped_{}", &Uuid::new_v4().simple().to_string()[..12]);
        let record = WorkspaceRecord {
            workspace_id: workspace_id.clone(),
            name: child_name,
            root_path: canonical,
            allow_send_to_gemini: parent.allow_send_to_gemini,
            created_at_ms: now,
            last_used_at_ms: now,
            revoked: false,
            ephemeral: true,
            parent_workspace_id: Some(parent_workspace_id.to_string()),
            allow_subdirectory_dispatch: true,
        };
        let summary = WorkspacePublicSummary::from(&record);
        self.records.insert(workspace_id, record);
        Ok(summary)
    }

    pub fn list_authorized_root_specs(&self) -> Vec<crate::workspace_resolver::AuthorizedRootSpec> {
        let mut specs: Vec<crate::workspace_resolver::AuthorizedRootSpec> = self
            .records
            .values()
            .filter(|r| !r.revoked && !r.ephemeral && r.allow_send_to_gemini)
            .map(|r| crate::workspace_resolver::AuthorizedRootSpec {
                workspace_id: r.workspace_id.clone(),
                root_path: r.root_path.clone(),
                allow_subdirectory_dispatch: r.allow_subdirectory_dispatch,
            })
            .collect();
        specs.sort_by(|a, b| a.workspace_id.cmp(&b.workspace_id));
        specs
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
            allow_subdirectory_dispatch: false,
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

    /// Local-only full active workspace records (including exact `root_path`) for desktop `gcb-host` Setup UI.
    pub fn list_active_records(&self) -> Vec<WorkspaceRecord> {
        let mut items: Vec<WorkspaceRecord> = self
            .records
            .values()
            .filter(|r| !r.revoked && !r.ephemeral && r.allow_send_to_gemini)
            .cloned()
            .collect();
        items.sort_by(|a, b| b.last_used_at_ms.cmp(&a.last_used_at_ms));
        items
    }

    pub fn update_workspace_options(
        &mut self,
        workspace_id: &str,
        allow_subdirectory_dispatch: Option<bool>,
    ) -> HostResult<WorkspacePublicSummary> {
        let _lock_guard = self.acquire_state_lock();
        let _ = self.reload_from_disk();
        let rec = self.records.get_mut(workspace_id).ok_or_else(|| {
            HostError::permission_denied(format!("Unknown workspaceId '{workspace_id}'"))
        })?;
        if rec.revoked {
            return Err(HostError::permission_denied(format!(
                "Workspace '{workspace_id}' authorization has been revoked"
            )));
        }
        if let Some(flag) = allow_subdirectory_dispatch {
            rec.allow_subdirectory_dispatch = flag;
        }
        rec.last_used_at_ms = now_ms();
        let summary = WorkspacePublicSummary::from(&*rec);
        if !rec.ephemeral {
            self.save()?;
        }
        Ok(summary)
    }

    pub fn revoke(&mut self, workspace_id: &str) -> HostResult<bool> {
        let _lock_guard = self.acquire_state_lock();
        let _ = self.reload_from_disk();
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
        let title = prompt_title
            .unwrap_or("Select Project Folder for Gemini Coding Bridge")
            .to_string();
        let (tx, rx) = tokio::sync::oneshot::channel();
        std::thread::Builder::new()
            .name("gcb-folder-picker".to_string())
            .spawn(move || {
                let _ = tx.send(windows_picker::pick_folder(&title));
            })
            .map_err(|e| {
                HostError::permission_denied(format!("Failed spawning folder dialog thread: {e}"))
            })?;
        return rx.await.map_err(|_| {
            HostError::permission_denied("Native folder dialog exited abnormally")
        })?;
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

fn restrict_dir_permissions(path: &Path) {
    crate::filesystem::restrict_owner_only_dir(path);
}

fn restrict_file_permissions(path: &Path) {
    crate::filesystem::restrict_owner_only_file(path);
}

#[cfg(windows)]
mod windows_picker {
    use crate::error::{HostError, HostResult};
    use std::ffi::{c_void, OsString};
    use std::os::windows::ffi::OsStringExt;
    use std::path::PathBuf;
    use std::ptr;
    use windows_sys::core::{GUID, HRESULT, PCWSTR, PWSTR};
    use windows_sys::Win32::Foundation::{HWND, S_FALSE, S_OK};
    use windows_sys::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, CLSCTX_INPROC_SERVER,
        COINIT_APARTMENTTHREADED, COINIT_DISABLE_OLE1DDE,
    };
    use windows_sys::Win32::UI::Shell::{
        FileOpenDialog, FILEOPENDIALOGOPTIONS, FOS_FORCEFILESYSTEM, FOS_NOCHANGEDIR,
        FOS_PATHMUSTEXIST, FOS_PICKFOLDERS, SIGDN, SIGDN_FILESYSPATH,
    };

    /// `IID_IFileDialog` (`{42f85136-db7e-439c-85f1-e4075d135fc8}`) from `ShObjIdl_core.h`.
    const IID_IFILE_DIALOG: GUID = GUID::from_u128(0x42f85136_db7e_439c_85f1_e4075d135fc8);

    /// `HRESULT_FROM_WIN32(ERROR_CANCELLED)` (`0x800704C7`).
    const HRESULT_ERROR_CANCELLED: HRESULT = 0x8007_04C7u32 as HRESULT;

    pub(super) const REQUIRED_DIALOG_OPTIONS: FILEOPENDIALOGOPTIONS =
        FOS_PICKFOLDERS | FOS_FORCEFILESYSTEM | FOS_PATHMUSTEXIST | FOS_NOCHANGEDIR;

    #[repr(C)]
    pub(super) struct IFileDialog {
        lp_vtbl: *const IFileDialogVtbl,
    }

    #[repr(C)]
    pub(super) struct IFileDialogVtbl {
        _query_interface: *const c_void,
        _add_ref: *const c_void,
        pub(super) release: unsafe extern "system" fn(*mut c_void) -> u32,
        pub(super) show: unsafe extern "system" fn(*mut c_void, HWND) -> HRESULT,
        _set_file_types: *const c_void,
        _set_file_type_index: *const c_void,
        _get_file_type_index: *const c_void,
        _advise: *const c_void,
        _unadvise: *const c_void,
        pub(super) set_options:
            unsafe extern "system" fn(*mut c_void, FILEOPENDIALOGOPTIONS) -> HRESULT,
        pub(super) get_options:
            unsafe extern "system" fn(*mut c_void, *mut FILEOPENDIALOGOPTIONS) -> HRESULT,
        _set_default_folder: *const c_void,
        _set_folder: *const c_void,
        _get_folder: *const c_void,
        _get_current_selection: *const c_void,
        _set_file_name: *const c_void,
        _get_file_name: *const c_void,
        pub(super) set_title: unsafe extern "system" fn(*mut c_void, PCWSTR) -> HRESULT,
        _set_ok_button_label: *const c_void,
        _set_file_name_label: *const c_void,
        pub(super) get_result:
            unsafe extern "system" fn(*mut c_void, *mut *mut IShellItem) -> HRESULT,
        _add_place: *const c_void,
        _set_default_extension: *const c_void,
        _close: *const c_void,
        _set_client_guid: *const c_void,
        _clear_client_data: *const c_void,
        _set_filter: *const c_void,
    }

    #[repr(C)]
    pub(super) struct IShellItem {
        lp_vtbl: *const IShellItemVtbl,
    }

    #[repr(C)]
    pub(super) struct IShellItemVtbl {
        _query_interface: *const c_void,
        _add_ref: *const c_void,
        pub(super) release: unsafe extern "system" fn(*mut c_void) -> u32,
        _bind_to_handler: *const c_void,
        _get_parent: *const c_void,
        pub(super) get_display_name:
            unsafe extern "system" fn(*mut c_void, SIGDN, *mut PWSTR) -> HRESULT,
        _get_attributes: *const c_void,
        _compare: *const c_void,
    }

    pub(super) struct ComStaGuard;

    impl ComStaGuard {
        pub(super) fn init() -> HostResult<Self> {
            let hr = unsafe {
                CoInitializeEx(
                    ptr::null(),
                    (COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE) as u32,
                )
            };
            if hr == S_OK || hr == S_FALSE {
                Ok(Self)
            } else {
                Err(HostError::permission_denied(format!(
                    "Failed initializing COM STA for folder dialog (0x{:08X})",
                    hr as u32
                )))
            }
        }
    }

    impl Drop for ComStaGuard {
        fn drop(&mut self) {
            unsafe { CoUninitialize() };
        }
    }

    pub(super) struct FileDialogGuard(*mut IFileDialog);

    impl FileDialogGuard {
        pub(super) fn create_configured(title: &str) -> HostResult<Self> {
            let mut raw: *mut c_void = ptr::null_mut();
            let hr = unsafe {
                CoCreateInstance(
                    &FileOpenDialog,
                    ptr::null_mut(),
                    CLSCTX_INPROC_SERVER,
                    &IID_IFILE_DIALOG,
                    &mut raw,
                )
            };
            if hr < 0 || raw.is_null() {
                return Err(HostError::permission_denied(format!(
                    "Failed creating native folder dialog (0x{:08X})",
                    hr as u32
                )));
            }
            let guard = Self(raw.cast::<IFileDialog>());

            let mut options = guard.options()?;
            options |= REQUIRED_DIALOG_OPTIONS;
            let hr = unsafe { ((*(*guard.0).lp_vtbl).set_options)(guard.0.cast(), options) };
            if hr < 0 {
                return Err(HostError::permission_denied(format!(
                    "Failed configuring folder dialog options (0x{:08X})",
                    hr as u32
                )));
            }

            let wide_title = encode_wide_null_terminated(title);
            let hr = unsafe {
                ((*(*guard.0).lp_vtbl).set_title)(guard.0.cast(), wide_title.as_ptr())
            };
            if hr < 0 {
                return Err(HostError::permission_denied(format!(
                    "Failed setting folder dialog title (0x{:08X})",
                    hr as u32
                )));
            }

            Ok(guard)
        }

        pub(super) fn options(&self) -> HostResult<FILEOPENDIALOGOPTIONS> {
            let mut options: FILEOPENDIALOGOPTIONS = 0;
            let hr = unsafe { ((*(*self.0).lp_vtbl).get_options)(self.0.cast(), &mut options) };
            if hr < 0 {
                return Err(HostError::permission_denied(format!(
                    "Failed reading folder dialog options (0x{:08X})",
                    hr as u32
                )));
            }
            Ok(options)
        }

        fn show(&self) -> HostResult<()> {
            let hr = unsafe { ((*(*self.0).lp_vtbl).show)(self.0.cast(), ptr::null_mut()) };
            if hr == HRESULT_ERROR_CANCELLED {
                return Err(HostError::user_rejected(
                    "User cancelled native folder dialog",
                ));
            }
            if hr < 0 {
                return Err(HostError::permission_denied(format!(
                    "Native folder dialog failed (0x{:08X})",
                    hr as u32
                )));
            }
            Ok(())
        }

        fn result_item(&self) -> HostResult<ShellItemGuard> {
            let mut item: *mut IShellItem = ptr::null_mut();
            let hr = unsafe { ((*(*self.0).lp_vtbl).get_result)(self.0.cast(), &mut item) };
            if hr < 0 || item.is_null() {
                return Err(HostError::permission_denied(format!(
                    "Failed reading selected folder from dialog (0x{:08X})",
                    hr as u32
                )));
            }
            Ok(ShellItemGuard(item))
        }
    }

    impl Drop for FileDialogGuard {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe { ((*(*self.0).lp_vtbl).release)(self.0.cast()) };
            }
        }
    }

    pub(super) struct ShellItemGuard(pub(super) *mut IShellItem);

    impl ShellItemGuard {
        pub(super) fn file_system_path(&self) -> HostResult<PathBuf> {
            let mut raw_path: PWSTR = ptr::null_mut();
            let hr = unsafe {
                ((*(*self.0).lp_vtbl).get_display_name)(
                    self.0.cast(),
                    SIGDN_FILESYSPATH,
                    &mut raw_path,
                )
            };
            if hr < 0 || raw_path.is_null() {
                return Err(HostError::permission_denied(format!(
                    "Failed resolving selected folder path (0x{:08X})",
                    hr as u32
                )));
            }
            let _mem_guard = CoTaskMemGuard(raw_path);
            let path = unsafe { decode_wide_null_terminated(raw_path) };
            if path.as_os_str().is_empty() {
                return Err(HostError::user_rejected("No folder selected"));
            }
            Ok(path)
        }
    }

    impl Drop for ShellItemGuard {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe { ((*(*self.0).lp_vtbl).release)(self.0.cast()) };
            }
        }
    }

    struct CoTaskMemGuard(PWSTR);

    impl Drop for CoTaskMemGuard {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe { CoTaskMemFree(self.0.cast()) };
            }
        }
    }

    pub(super) fn encode_wide_null_terminated(s: &str) -> Vec<u16> {
        s.encode_utf16()
            .filter(|&unit| unit != 0)
            .chain(std::iter::once(0))
            .collect()
    }

    pub(super) unsafe fn decode_wide_null_terminated(ptr: *const u16) -> PathBuf {
        let mut len = 0usize;
        while *ptr.add(len) != 0 {
            len += 1;
        }
        let slice = std::slice::from_raw_parts(ptr, len);
        PathBuf::from(OsString::from_wide(slice))
    }

    pub(super) fn pick_folder(title: &str) -> HostResult<PathBuf> {
        let _com = ComStaGuard::init()?;
        let dialog = FileDialogGuard::create_configured(title)?;
        dialog.show()?;
        let item = dialog.result_item()?;
        item.file_system_path()
    }
}

#[cfg(all(test, windows))]
mod windows_picker_tests {
    use super::windows_picker::{
        decode_wide_null_terminated, encode_wide_null_terminated, ComStaGuard, FileDialogGuard,
        IFileDialogVtbl, IShellItem, IShellItemVtbl, ShellItemGuard, REQUIRED_DIALOG_OPTIONS,
    };
    use std::ffi::c_void;
    use std::mem::{offset_of, size_of};
    use std::ptr;
    use windows_sys::core::GUID;
    use windows_sys::Win32::UI::Shell::SHCreateItemFromParsingName;

    /// `IID_IShellItem` (`{43826d1e-e718-42ee-bc55-a1e261c37bfe}`).
    const IID_ISHELL_ITEM: GUID = GUID::from_u128(0x43826d1e_e718_42ee_bc55_a1e261c37bfe);

    #[test]
    fn com_vtable_slot_offsets_match_shobjidl() {
        let slot = size_of::<usize>();
        assert_eq!(offset_of!(IFileDialogVtbl, release), 2 * slot);
        assert_eq!(offset_of!(IFileDialogVtbl, show), 3 * slot);
        assert_eq!(offset_of!(IFileDialogVtbl, set_options), 9 * slot);
        assert_eq!(offset_of!(IFileDialogVtbl, get_options), 10 * slot);
        assert_eq!(offset_of!(IFileDialogVtbl, set_title), 17 * slot);
        assert_eq!(offset_of!(IFileDialogVtbl, get_result), 20 * slot);

        assert_eq!(offset_of!(IShellItemVtbl, release), 2 * slot);
        assert_eq!(offset_of!(IShellItemVtbl, get_display_name), 5 * slot);
    }

    #[test]
    fn wide_string_round_trip_handles_unicode_and_interior_nuls() {
        let encoded = encode_wide_null_terminated("C:\\项目\\a\0b\\demo");
        assert_eq!(*encoded.last().unwrap(), 0);
        assert!(!encoded[..encoded.len() - 1].contains(&0));
        let decoded = unsafe { decode_wide_null_terminated(encoded.as_ptr()) };
        assert_eq!(decoded.to_string_lossy(), "C:\\项目\\ab\\demo");
    }

    #[test]
    fn configures_modern_file_open_dialog_with_folder_picker_flags() {
        std::thread::spawn(|| {
            let _com = ComStaGuard::init().expect("COM STA init failed");
            let dialog = FileDialogGuard::create_configured("选择项目文件夹 / Select Folder")
                .expect("FileOpenDialog creation failed");
            let opts = dialog.options().expect("GetOptions failed");
            assert_eq!(opts & REQUIRED_DIALOG_OPTIONS, REQUIRED_DIALOG_OPTIONS);
        })
        .join()
        .expect("picker thread panicked");
    }

    #[test]
    fn shell_item_reads_unicode_filesystem_path() {
        let dir = tempfile::Builder::new()
            .prefix("gcb-picker-中文-")
            .tempdir()
            .expect("create temp dir");
        let expected = std::fs::canonicalize(dir.path()).expect("canonicalize temp dir");
        let wide_dir = encode_wide_null_terminated(&dir.path().to_string_lossy());

        let actual = std::thread::spawn(move || {
            let _com = ComStaGuard::init().expect("COM STA init failed");
            let mut raw: *mut c_void = ptr::null_mut();
            let hr = unsafe {
                SHCreateItemFromParsingName(
                    wide_dir.as_ptr(),
                    ptr::null_mut(),
                    &IID_ISHELL_ITEM,
                    &mut raw,
                )
            };
            assert!(hr >= 0 && !raw.is_null(), "SHCreateItemFromParsingName failed: 0x{:08X}", hr as u32);
            let item = ShellItemGuard(raw.cast::<IShellItem>());
            item.file_system_path().expect("GetDisplayName failed")
        })
        .join()
        .expect("shell item thread panicked");

        assert_eq!(
            std::fs::canonicalize(actual).expect("canonicalize returned path"),
            expected
        );
    }
}
