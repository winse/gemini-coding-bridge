use super::*;

impl HostServer {
    fn resolve_optional_workspace(&self, params: &Value) -> (Option<String>, Option<PathBuf>) {
        self.sync_workspaces_from_disk();
        let ws_id = params
            .get("workspaceId")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let root = ws_id.as_deref().and_then(|id| {
            self.inner
                .workspaces
                .read()
                .unwrap()
                .get_authorized(id)
                .ok()
                .map(|w| w.root_path.clone())
        });
        (ws_id, root)
    }

    pub(super) async fn handle_mcp_list_servers(&self, params: &Value) -> HostResult<Value> {
        let (ws_id, root) = self.resolve_optional_workspace(params);
        self.inner
            .mcp
            .list_servers_and_tools(ws_id.as_deref(), root.as_deref(), false)
            .await
    }

    pub(super) async fn handle_mcp_refresh_tools(&self, params: &Value) -> HostResult<Value> {
        let (ws_id, root) = self.resolve_optional_workspace(params);
        self.inner
            .mcp
            .list_servers_and_tools(ws_id.as_deref(), root.as_deref(), true)
            .await
    }

    pub(super) async fn handle_mcp_save_server(&self, params: &Value) -> HostResult<Value> {
        let server_id = required_str(params, "serverId")?;
        let raw_cfg = params
            .get("config")
            .cloned()
            .ok_or_else(|| HostError::invalid_args("Missing 'config' object"))?;
        let cfg: McpServerConfig = serde_json::from_value(raw_cfg)
            .map_err(|e| HostError::invalid_args(format!("Invalid MCP server config: {e}")))?;
        let (ws_id, root) = self.resolve_optional_workspace(params);
        self.inner
            .mcp
            .save_server(server_id, cfg, ws_id.as_deref(), root.as_deref())
            .await
    }

    pub(super) async fn handle_mcp_import_json(&self, params: &Value) -> HostResult<Value> {
        let json_text = required_str(params, "jsonText")?;
        let (ws_id, root) = self.resolve_optional_workspace(params);
        self.inner
            .mcp
            .import_json_snippet(json_text, ws_id.as_deref(), root.as_deref())
            .await
    }

    pub(super) async fn handle_mcp_remove_server(&self, params: &Value) -> HostResult<Value> {
        let server_id = required_str(params, "serverId")?;
        let (ws_id, root) = self.resolve_optional_workspace(params);
        self.inner
            .mcp
            .remove_server(server_id, ws_id.as_deref(), root.as_deref())
            .await
    }

    pub(super) async fn handle_mcp_toggle_server(&self, params: &Value) -> HostResult<Value> {
        let server_id = required_str(params, "serverId")?;
        let enabled = params
            .get("enabled")
            .and_then(|v| v.as_bool())
            .ok_or_else(|| HostError::invalid_args("Missing boolean 'enabled'"))?;
        let (ws_id, root) = self.resolve_optional_workspace(params);
        self.inner
            .mcp
            .toggle_server(server_id, enabled, ws_id.as_deref(), root.as_deref())
            .await
    }

    pub(super) async fn handle_mcp_update_tool(&self, params: &Value) -> HostResult<Value> {
        let server_id = required_str(params, "serverId")?;
        let tool_name = required_str(params, "toolName")?;
        let enabled = params.get("enabled").and_then(|v| v.as_bool());
        let read_only = params.get("readOnlyOverride").and_then(|v| v.as_bool());
        let (ws_id, root) = self.resolve_optional_workspace(params);
        self.inner
            .mcp
            .update_tool_policy(
                server_id,
                tool_name,
                enabled,
                read_only,
                ws_id.as_deref(),
                root.as_deref(),
            )
            .await
    }

    pub(super) fn handle_mcp_import_candidates(&self, params: &Value) -> HostResult<Value> {
        let extra: Vec<PathBuf> = params
            .get("extraPaths")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|x| x.as_str().map(PathBuf::from))
                    .collect()
            })
            .unwrap_or_default();
        let candidates = self.inner.mcp.list_import_candidates(&extra);
        Ok(json!({ "candidates": candidates }))
    }

    pub(super) async fn handle_mcp_set_project_trust(&self, params: &Value) -> HostResult<Value> {
        let workspace_id = required_str(params, "workspaceId")?;
        let trusted = params
            .get("trusted")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        let root = self
            .inner
            .workspaces
            .read()
            .unwrap()
            .get_authorized(workspace_id)
            .ok()
            .map(|w| w.root_path.clone());
        self.inner
            .mcp
            .set_project_trust(workspace_id, root.as_deref(), trusted)
            .await
    }


    pub(super) async fn handle_worktree_create(&self, params: &Value) -> HostResult<Value> {
        let parent_workspace_id = required_str(params, "parentWorkspaceId")?;
        let parent_session_id = required_str(params, "parentSessionId")?;
        let subagent_id = required_str(params, "subagentId")?;

        let parent_root = {
            let ws = self.inner.workspaces.read().unwrap();
            ws.get_authorized(parent_workspace_id)?.root_path.clone()
        };

        let wt_path = create_git_worktree(
            &self.inner.data_dir,
            &parent_root,
            parent_session_id,
            subagent_id,
        )
        .await?;

        let summary = self
            .inner
            .workspaces
            .write()
            .unwrap()
            .register_ephemeral_worktree(parent_workspace_id, subagent_id, &wt_path)?;

        let rec = WorktreeRecord {
            worktree_workspace_id: summary.workspace_id.clone(),
            parent_workspace_id: parent_workspace_id.to_string(),
            parent_session_id: parent_session_id.to_string(),
            subagent_id: subagent_id.to_string(),
            root_path: wt_path,
        };
        self.inner
            .worktrees
            .write()
            .unwrap()
            .insert(summary.workspace_id.clone(), rec);

        Ok(json!({
            "worktreeWorkspaceId": summary.workspace_id,
            "workspace": summary
        }))
    }

    pub(super) async fn handle_worktree_diff(&self, params: &Value) -> HostResult<Value> {
        let wt_ws_id = required_str(params, "worktreeWorkspaceId")?;
        let wt_root = {
            let wts = self.inner.worktrees.read().unwrap();
            wts.get(wt_ws_id)
                .map(|r| r.root_path.clone())
                .ok_or_else(|| HostError::invalid_args(format!("Unknown worktree '{wt_ws_id}'")))?
        };
        let report = inspect_worktree_diff(&wt_root).await?;
        Ok(serde_json::to_value(report).unwrap_or_else(|_| json!({})))
    }

    pub(super) async fn handle_worktree_apply(&self, params: &Value) -> HostResult<Value> {
        let wt_ws_id = required_str(params, "worktreeWorkspaceId")?;
        let filter_paths = params.get("paths").and_then(|v| v.as_array()).map(|arr| {
            arr.iter()
                .filter_map(|x| x.as_str().map(str::to_string))
                .collect::<Vec<_>>()
        });

        let expected_parent_ws = params.get("parentWorkspaceId").and_then(|v| v.as_str());
        let (wt_rec, parent_root) = {
            let wts = self.inner.worktrees.read().unwrap();
            let rec = wts
                .get(wt_ws_id)
                .cloned()
                .ok_or_else(|| HostError::invalid_args(format!("Unknown worktree '{wt_ws_id}'")))?;
            if let Some(exp) = expected_parent_ws {
                if exp != rec.parent_workspace_id {
                    return Err(HostError::session_mismatch(format!(
                        "Worktree parentWorkspaceId '{}' != expected '{}'",
                        rec.parent_workspace_id, exp
                    )));
                }
            }
            let ws = self.inner.workspaces.read().unwrap();
            let p_root = ws.get_authorized(&rec.parent_workspace_id)?.root_path.clone();
            (rec, p_root)
        };

        let applied = apply_worktree_changes(
            &wt_rec.root_path,
            &parent_root,
            &self.inner.snapshots,
            &wt_rec.parent_session_id,
            &wt_rec.parent_workspace_id,
            &wt_rec.subagent_id,
            filter_paths.as_deref(),
        )
        .await?;

        if !applied.is_empty() {
            self.inner.search_index.invalidate(&parent_root);
            self.inner.verification.lock().unwrap().changed(&wt_rec.parent_session_id, &parent_root);
            let mut sessions = self.inner.sessions.write().unwrap();
            if let Some(parent_sess) = sessions.get_mut(&wt_rec.parent_session_id) {
                for p in &applied {
                    if !parent_sess.modified_files.contains(p) {
                        parent_sess.modified_files.push(p.clone());
                    }
                }
                parent_sess.last_test_status = "pending_retest".to_string();
            }
        }

        Ok(json!({ "ok": true, "appliedFiles": applied }))
    }

    pub(super) async fn handle_worktree_cleanup(&self, params: &Value) -> HostResult<Value> {
        let wt_ws_id = required_str(params, "worktreeWorkspaceId")?;
        let record = self.inner.worktrees.read().unwrap().get(wt_ws_id).cloned();
        let Some(wt_rec) = record else {
            return Ok(json!({ "cleaned": false }));
        };

        let parent_root = {
            let ws = self.inner.workspaces.read().unwrap();
            ws.get_authorized(&wt_rec.parent_workspace_id)
                .map(|p| p.root_path.clone())
                .ok()
        };
        let p_root = parent_root.ok_or_else(|| HostError::permission_denied("Parent unavailable"))?;
        cleanup_git_worktree(&p_root, &wt_rec.root_path).await?;
        self.inner.worktrees.write().unwrap().remove(wt_ws_id);
        self.inner.workspaces.write().unwrap().remove_ephemeral(wt_ws_id);
        Ok(json!({ "cleaned": true, "worktreeWorkspaceId": wt_ws_id }))
    }


    pub(super) fn handle_operation_status(&self, params: &Value) -> HostResult<Value> {
        let operation_id = required_str(params, "operationId")?;
        let rec = {
            let j = self.inner.journal.lock().unwrap();
            j.get(operation_id).cloned()
        };
        let Some(rec) = rec else {
            return Ok(json!({
                "operationId": operation_id,
                "found": false,
                "state": "NOT_FOUND"
            }));
        };

        let mut current_hashes = HashMap::new();
        if let Ok(ws) = self
            .inner
            .workspaces
            .read()
            .unwrap()
            .get_authorized(&rec.workspace_id)
        {
            let root = match &rec.edit {
                Some(link) => self.inner.snapshots.lookup(&link.task, &link.checkpoint_id)
                    .ok().and_then(|cp| cp.effective_root)
                    .filter(|r| fs::canonicalize(&ws.root_path).is_ok_and(|p| r.starts_with(p))
                        && fs::canonicalize(r).is_ok_and(|p| p == *r)),
                None => Some(ws.root_path.clone()),
            };
            if let Some(root) = root {
                for rel in rec.before_hashes.keys().chain(rec.after_hashes.keys()) {
                    if current_hashes.contains_key(rel) {
                        continue;
                    }
                    let Ok(resolved) = resolve_workspace_path(&root, rel, false, true, true) else {
                        continue;
                    };
                    let hash = match fs::read(&resolved.absolute) {
                        Ok(bytes) => Some(compute_sha256_prefixed(&bytes)),
                        Err(err) if err.kind() == std::io::ErrorKind::NotFound => None,
                        Err(_) => continue,
                    };
                    current_hashes.insert(rel.clone(), hash);
                }
            }
        }

        let tracker = self.inner.verification.lock().unwrap();
        let session_summary = self
            .inner
            .sessions
            .read()
            .unwrap()
            .get(&rec.session_id)
            .map(|s| {
                json!({
                    "modifiedFiles": s.modified_files,
                    "lastTestStatus": tracker.status(s.task_id())
                        .unwrap_or(&s.last_test_status)
                })
            });

        Ok(json!({
            "operationId": rec.operation_id,
            "found": true,
            "toolName": rec.tool_name,
            "state": rec.state,
            "beforeHashes": rec.before_hashes,
            "afterHashes": rec.after_hashes,
            "currentHashes": current_hashes,
            "cachedResult": rec.cached_result,
            "error": rec.error,
            "sessionSummary": session_summary
        }))
    }

    pub(super) fn handle_logs_export(&self, params: &Value) -> HostResult<Value> {
        let session_id = params.get("sessionId").and_then(|v| v.as_str());
        let ops = if let Some(sid) = session_id {
            self.inner
                .journal
                .lock()
                .unwrap()
                .list_session_operations(sid)
                .into_iter()
                .cloned()
                .collect::<Vec<_>>()
        } else {
            Vec::new()
        };
        let mut sess_info =
            session_id.and_then(|sid| self.inner.sessions.read().unwrap().get(sid).cloned());
        if let Some(session) = &mut sess_info {
            let task = session.task_id();
            if let Some(status) = self.inner.verification.lock().unwrap().status(task) {
                session.last_test_status = status.into();
            }
        }
        Ok(json!({
            "dataDirHint": self.inner.data_dir.file_name().and_then(|s| s.to_str()).unwrap_or("GeminiCodingBridge"),
            "session": sess_info,
            "operations": ops
        }))
    }

    pub(super) fn handle_list_checkpoints(&self, params: &Value) -> HostResult<Value> {
        let session_id = required_str(params, "sessionId")?;
        let checkpoints: Vec<Value> = self.inner.snapshots.list_session_checkpoints(session_id)?
            .into_iter().map(|cp| json!({
                "checkpointId":cp.checkpoint_id, "sessionId":cp.session_id,
                "workspaceId":cp.workspace_id, "operationId":cp.operation_id,
                "createdAtMs":cp.created_at_ms, "files":cp.files,
                "requiresConfirmation":cp.needs_confirmation()
            })).collect();
        Ok(json!({ "checkpoints": checkpoints }))
    }

    pub(super) fn handle_restore_checkpoint(&self, params: &Value) -> HostResult<Value> {
        let session_id = required_str(params, "sessionId")?;
        let workspace_id = required_str(params, "workspaceId")?;
        let checkpoint_id = required_str(params, "checkpointId")?;
        let cp = self.inner.snapshots.lookup(session_id, checkpoint_id)?;
        if cp.workspace_id != workspace_id {
            return Err(HostError::session_mismatch("Snapshot belongs to another workspace"));
        }
        if cp.needs_confirmation() && params.get("confirmLegacy").and_then(Value::as_bool) != Some(true) {
            return Err(HostError::approval_required("Legacy snapshot has no post-edit hashes. Confirm files before restoring."));
        }
        self.sync_workspaces_from_disk();
        let root = {
            let ws = self.inner.workspaces.read().unwrap();
            let authorized = &ws.get_authorized(workspace_id)?.root_path;
            let root = cp.effective_root.as_ref().unwrap_or(authorized);
            let resolved = fs::canonicalize(root)
                .map_err(|_| HostError::invalid_path("Original checkpoint workspace is unavailable"))?;
            if !resolved.starts_with(fs::canonicalize(authorized)
                .map_err(|_| HostError::invalid_path("Original authorized directory is unavailable"))?) {
                return Err(HostError::session_mismatch("Original checkpoint workspace has changed"));
            }
            resolved
        };
        let restored = self
            .inner
            .snapshots
            .restore_checkpoint(session_id, checkpoint_id, &root)?;
        if !restored.is_empty() && !cp.is_restored() {
            self.inner.search_index.invalidate(&root);
            self.inner.verification.lock().unwrap().changed(session_id, &root);
            let mut sessions = self.inner.sessions.write().unwrap();
            for s in sessions.values_mut() {
                if s.session_id == session_id || s.effective_root.as_deref() == Some(root.as_path()) {
                    s.last_test_status = "pending_retest".into();
                }
            }
        }
        Ok(json!({ "ok": true, "restoredFiles": restored }))
    }

    /// Cross-browser shared project definitions (multi-folder projects). The extension stores these
    /// in `chrome.storage.local`, which is per browser profile; the host mirrors them so that every
    /// browser connected to the same host sees identical projects.
    fn projects_file(&self) -> PathBuf {
        self.inner.data_dir.join("projects.json")
    }

    pub(super) fn handle_projects_get(&self) -> HostResult<Value> {
        let path = self.projects_file();
        let Ok(text) = fs::read_to_string(&path) else {
            return Ok(json!({ "exists": false, "projects": [] }));
        };
        let parsed: Value = serde_json::from_str(&text).unwrap_or_else(|_| json!([]));
        let projects = if parsed.is_array() { parsed } else { json!([]) };
        Ok(json!({ "exists": true, "projects": projects }))
    }

    pub(super) fn handle_projects_set(&self, params: &Value) -> HostResult<Value> {
        use std::io::Write;
        let projects = params
            .get("projects")
            .filter(|v| v.is_array())
            .ok_or_else(|| HostError::invalid_args("projects.set requires a 'projects' array"))?;
        let serialized = serde_json::to_string_pretty(projects)
            .map_err(|e| HostError::invalid_args(format!("serialize projects: {e}")))?;
        let path = self.projects_file();
        let lock_path = path.with_extension("json.lock");
        let _lock = crate::filesystem::CrossProcessFileLock::acquire(
            &lock_path,
            std::time::Duration::from_secs(5),
        )
        .ok();
        let parent = path
            .parent()
            .filter(|p| !p.as_os_str().is_empty())
            .unwrap_or_else(|| std::path::Path::new("."));
        let mut tmp = tempfile::NamedTempFile::new_in(parent).map_err(|e| {
            HostError::invalid_args(format!("create temp projects file failed: {e}"))
        })?;
        tmp.write_all(serialized.as_bytes()).map_err(|e| {
            HostError::invalid_args(format!("write projects file failed: {e}"))
        })?;
        let _ = tmp.as_file().sync_data();
        crate::filesystem::persist_temp_file_atomic(tmp, &path).map_err(|e| {
            HostError::invalid_args(format!("commit projects file failed: {}", e.error))
        })?;
        crate::filesystem::restrict_owner_only_file(&path);
        Ok(json!({ "ok": true }))
    }



    pub(super) fn handle_logs_clear(&self) -> HostResult<Value> {
        let active: Vec<String> = self.inner.sessions.read().unwrap().keys().cloned().collect();
        let removed = self.inner.journal.lock().unwrap().clear_completed(&active)?;
        Ok(json!({
            "clearedOperations": removed,
            "preservedActiveSessions": active.len()
        }))
    }
}
