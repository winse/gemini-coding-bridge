use super::*;
use crate::dock::coordinator::{normalize_dock_timeout_sec, RegisterDockTaskInput};
use crate::dock::mailbox::TaskMailbox;
use crate::dock::WebModelSelection;
use crate::mcp_server::LoopbackClientContext;
use crate::workspace_prompt::prompt_authorize_workspace_on_demand;
use crate::workspace_resolver::{
    resolve_workspace, verify_followup_workspace, WorkspaceAuthScope, WorkspaceCandidateInput,
    WorkspaceError,
};

fn web_model_selection(args: &Value) -> HostResult<Option<WebModelSelection>> {
    let Some(raw) = args.get("model_selection").filter(|v| !v.is_null()) else {
        return Ok(None);
    };
    let selection: WebModelSelection = serde_json::from_value(raw.clone())
        .map_err(|_| HostError::invalid_args("Invalid model_selection"))?;
    if selection.submenu_parent.is_some() != selection.submenu_label.is_some()
        || [
            Some(&selection.current_label), Some(&selection.primary_label),
            selection.submenu_parent.as_ref(), selection.submenu_label.as_ref(),
        ].into_iter().flatten().any(|s| s.trim().is_empty() || s.chars().count() > 180)
    {
        return Err(HostError::invalid_args("Invalid Gemini model or thinking level"));
    }
    Ok(Some(selection))
}

impl HostServer {
    pub async fn execute_loopback_mcp_tool(
        &self,
        query_workspace: Option<&str>,
        tool_name: &str,
        args: &Value,
    ) -> HostResult<Value> {
        let ctx = LoopbackClientContext {
            query_workspace: query_workspace.map(str::to_string),
            client_cwd: None,
            client_roots: Vec::new(),
            client_name: None,
        };
        self.execute_loopback_mcp_tool_with_context(&ctx, tool_name, args)
            .await
    }

    /// Executes an MCP tool call from Loopback `/mcp` (or `gcb-host mcp-stdio` proxy),
    /// supporting both V7 local index/edit tools and V8 Dock reverse orchestration tools.
    pub async fn execute_loopback_mcp_tool_with_context(
        &self,
        client_ctx: &LoopbackClientContext,
        tool_name: &str,
        args: &Value,
    ) -> HostResult<Value> {
        match tool_name {
            "gcb_status" => {
                let task_id = args.get("task_id").and_then(|v| v.as_str());
                let include_all = args.get("all").and_then(|v| v.as_bool()).unwrap_or(false);
                return Ok(self.inner.dock.status_report(task_id, include_all));
            }
            "gcb_cancel" => {
                let key = args
                    .get("task_id")
                    .or_else(|| args.get("conv_id"))
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| {
                        HostError::invalid_args("gcb_cancel requires 'task_id' or 'conv_id'")
                    })?;
                return self.cancel_dock_task_and_resources(key).await;
            }
            "gcb_dispatch" => {
                return self.handle_mcp_gcb_dispatch(client_ctx, args).await;
            }
            "gcb_followup" => {
                return self.handle_mcp_gcb_followup(client_ctx, args).await;
            }
            "lesson_search" => {
                let lessons_ovr = self.inner.lessons_dir_override.clone();
                let args_owned = args.clone();
                return tokio::task::spawn_blocking(move || {
                    crate::lessons::execute_lesson_search(lessons_ovr.as_deref(), None, &args_owned)
                })
                .await
                .map_err(|e| HostError::unknown_outcome(format!("lesson_search panicked: {e}")))?;
            }
            "lesson_record" => {
                let lessons_ovr = self.inner.lessons_dir_override.clone();
                let args_owned = args.clone();
                let src_client = client_ctx.client_name.clone();
                return tokio::task::spawn_blocking(move || {
                    crate::lessons::execute_lesson_record(
                        lessons_ovr.as_deref(),
                        None,
                        &args_owned,
                        src_client.as_deref(),
                    )
                })
                .await
                .map_err(|e| HostError::unknown_outcome(format!("lesson_record panicked: {e}")))?;
            }
            "flow_inspect" => {
                let studio_root = self
                    .resolve_flow_rpc_workspace_root(args)
                    .ok()
                    .map(|r| crate::flow::resolve_flow_studio_root(&r));
                let dl_override = self.effective_flow_downloads_dir();
                return self
                    .inner
                    .flow
                    .execute_flow_inspect_with_context(
                        args,
                        studio_root.as_deref(),
                        dl_override.as_deref(),
                        Some(&self.inner.data_dir),
                    )
                    .await;
            }
            "browser_list_tabs"
            | "browser_screenshot"
            | "browser_read_page"
            | "browser_act"
            | "browser_eval" => {
                let ws_root = if tool_name == "browser_screenshot"
                    && args
                        .get("savePath")
                        .or_else(|| args.get("save_path"))
                        .and_then(Value::as_str)
                        .is_some_and(|s| !s.trim().is_empty())
                {
                    self.resolve_flow_rpc_workspace_root(args).ok()
                } else {
                    None
                };
                return self
                    .inner
                    .browser
                    .execute_tool(tool_name, args, ws_root.as_deref())
                    .await;
            }
            _ => {}
        }

        // If `workspace_dir` / `dir` / `cwd` or MCP `roots/list` / `client_cwd` is supplied as a filesystem path,
        // resolve via `workspace_resolver` first; otherwise preserve V7 `?workspace=<id|name>` / `arguments.folder` selector compatibility.
        self.sync_workspaces_from_disk();
        let explicit_path_arg = args
            .get("workspace_dir")
            .or_else(|| args.get("dir"))
            .or_else(|| args.get("cwd"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty());

        if explicit_path_arg.is_some()
            || !client_ctx.client_roots.is_empty()
            || client_ctx.client_cwd.is_some()
        {
            if args
                .get("folder")
                .or_else(|| args.get("workspace"))
                .and_then(|v| v.as_str())
                .map(|s| !s.trim().is_empty())
                .unwrap_or(false)
                || client_ctx
                    .query_workspace
                    .as_deref()
                    .map(|s| !s.trim().is_empty())
                    .unwrap_or(false)
            {
                // Let explicit V7 workspace ID/name selector run below if explicit_path_arg was not set
                if explicit_path_arg.is_some() {
                    let (ws_id, eff_root, proj_name, _) =
                        self.resolve_authorized_dock_workspace(explicit_path_arg, client_ctx).await?;
                    return self
                        .execute_local_mcp_fs_tool(&ws_id, eff_root, proj_name, tool_name, args)
                        .await;
                }
            } else {
                let (ws_id, eff_root, proj_name, _) =
                    self.resolve_authorized_dock_workspace(explicit_path_arg, client_ctx).await?;
                return self
                    .execute_local_mcp_fs_tool(&ws_id, eff_root, proj_name, tool_name, args)
                    .await;
            }
        }

        let query_workspace = client_ctx.query_workspace.as_deref();
        self.sync_workspaces_from_disk();
        let requested_ws = args
            .get("folder")
            .or_else(|| args.get("workspace"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .or_else(|| query_workspace.map(str::trim).filter(|s| !s.is_empty()));

        let (workspace_id, root, project_name) = {
            let reg = self.inner.workspaces.read().unwrap();
            let active = reg.list_active();
            let is_flow_tool = matches!(
                tool_name,
                "flow_init_project" | "flow_batch_run" | "flow_get_status" | "flow_assemble_video"
            );
            let dl_override = self.effective_flow_downloads_dir();
            let chosen_id = if let Some(selector) = requested_ws {
                active
                    .into_iter()
                    .find(|w| {
                        w.workspace_id == selector
                            || w.name.eq_ignore_ascii_case(selector)
                            || w.display_hint.eq_ignore_ascii_case(selector)
                    })
                    .map(|w| w.workspace_id)
                    .ok_or_else(|| {
                        HostError::permission_denied(format!(
                            "Workspace '{selector}' is not authorized in GCB"
                        ))
                    })?
            } else if is_flow_tool {
                if let Some((linked_id, _, _)) = crate::flow::find_authorized_linked_flow_workspace(
                    &reg,
                    dl_override.as_deref(),
                ) {
                    linked_id
                } else if active.len() == 1 {
                    active[0].workspace_id.clone()
                } else if active.is_empty() {
                    return Err(HostError::permission_denied(
                        "No authorized workspace in GCB; authorize a folder first",
                    ));
                } else {
                    return Err(HostError::invalid_args(
                        "Multiple workspaces are authorized; link Downloads/FlowStudio via `gcb-host init-flow-studio` or specify ?workspace=<id|name> / arguments.folder",
                    ));
                }
            } else if active.len() == 1 {
                active[0].workspace_id.clone()
            } else if active.is_empty() {
                return Err(HostError::permission_denied(
                    "No authorized workspace in GCB; authorize a folder first",
                ));
            } else {
                return Err(HostError::invalid_args(
                    "Multiple workspaces are authorized; specify ?workspace=<id|name> or arguments.folder",
                ));
            };
            let full = reg.get_authorized(&chosen_id)?;
            (full.workspace_id.clone(), full.root_path.clone(), full.name.clone())
        };

        self.execute_local_mcp_fs_tool(&workspace_id, root, project_name, tool_name, args)
            .await
    }

    async fn execute_local_mcp_fs_tool(
        &self,
        workspace_id: &str,
        root: PathBuf,
        project_name: String,
        tool_name: &str,
        args: &Value,
    ) -> HostResult<Value> {
        match tool_name {
            "flow_init_project" => {
                let eff_root = self.resolve_flow_tool_root_for_active(&root, args, tool_name);
                let dl_override = self.effective_flow_downloads_dir();
                return self.inner.flow.execute_flow_init_project_with_context(
                    &eff_root,
                    args,
                    dl_override.as_deref(),
                    Some(&self.inner.data_dir),
                );
            }
            "flow_batch_run" => {
                let eff_root = self.resolve_flow_tool_root_for_active(&root, args, tool_name);
                return self.inner.flow.execute_flow_batch_run(&eff_root, args).await;
            }
            "flow_get_status" => {
                let eff_root = self.resolve_flow_tool_root_for_active(&root, args, tool_name);
                return self.inner.flow.execute_flow_get_status(&eff_root, args);
            }
            "flow_assemble_video" => {
                let eff_root = self.resolve_flow_tool_root_for_active(&root, args, tool_name);
                return self
                    .inner
                    .flow
                    .execute_flow_assemble_video(&eff_root, args)
                    .await;
            }
            "project_info" | "list_files" | "search" | "read_files" => {
                let tool_owned = tool_name.to_string();
                let args_owned = args.clone();
                let index_mgr = self.inner.search_index.clone();
                tokio::task::spawn_blocking(move || match tool_owned.as_str() {
                    "project_info" => execute_project_info(&root, &project_name),
                    "list_files" => execute_list_files_with_index(&root, &args_owned, Some(&index_mgr)),
                    "search" => execute_search_with_index(&root, &args_owned, Some(&index_mgr)),
                    "read_files" => execute_read_files(&root, &args_owned),
                    _ => Err(HostError::tool_not_found(format!("Unknown tool '{tool_owned}'"))),
                })
                .await
                .map_err(|e| HostError::unknown_outcome(format!("Blocking task panicked: {e}")))?
            }
            "edit_files" | "write_file" => {
                let srv = self.clone();
                let ws_id_owned = workspace_id.to_string();
                let tool_owned = tool_name.to_string();
                let args_owned = args.clone();
                tokio::task::spawn_blocking(move || {
                    let lock_path = srv
                        .inner
                        .data_dir
                        .join("locks")
                        .join(format!("{ws_id_owned}.edit.lock"));
                    let _ws_edit_lock = crate::filesystem::CrossProcessFileLock::acquire(
                        &lock_path,
                        std::time::Duration::from_secs(10),
                    )
                    .map_err(|e| {
                        HostError::patch_conflict(format!(
                            "Workspace '{ws_id_owned}' is currently locked by another active edit process: {e}"
                        ))
                    })?;

                    let (prepared, _preview) = if tool_owned == "edit_files" {
                        prepare_edit_files(&root, &args_owned)?
                    } else {
                        let (single, prev) = prepare_write_file(&root, &args_owned)?;
                        (vec![single], prev)
                    };
                    let mut rel_paths: Vec<String> = Vec::with_capacity(prepared.len());
                    for e in &prepared {
                        if !rel_paths.contains(&e.relative_path) {
                            rel_paths.push(e.relative_path.clone());
                        }
                        if let Some(ref dest) = e.rename_to {
                            if !rel_paths.contains(dest) {
                                rel_paths.push(dest.clone());
                            }
                        }
                    }
                    // Enforce mutual exclusion against active web Agent sessions holding file leases
                    srv.inner.leases.lock().unwrap().check_can_acquire(
                        &ws_id_owned,
                        "mcp-loopback",
                        &rel_paths,
                        None,
                    )?;
                    let operation = format!("loopback-{}", uuid::Uuid::new_v4().simple());
                    let (committed, _) = srv.inner.snapshots.commit_batch(
                        "mcp-loopback", "mcp-loopback", &ws_id_owned, &operation, &root, &prepared,
                    ).inspect_err(|_| srv.inner.search_index.invalidate(&root))?;
                    let checkpoint_id = committed["checkpointId"].clone();
                    for pe in &prepared {
                        if let Some(ref dest) = pe.rename_to {
                            if dest != &pe.relative_path {
                                srv.inner.search_index.remove_path(&root, &pe.relative_path);
                            }
                            srv.inner.search_index.record_access(&root, dest, 2.0, true);
                        } else {
                            srv.inner
                                .search_index
                                .record_access(&root, &pe.relative_path, 2.0, true);
                        }
                    }
                    let mut out = json!({
                        "applied": true,
                        "workspaceId": ws_id_owned,
                        "files": committed.get("files").cloned().unwrap_or(committed)
                    });
                    out["checkpointId"] = checkpoint_id;
                    Ok(out)
                })
                .await
                .map_err(|e| HostError::unknown_outcome(format!("Blocking edit task panicked: {e}")))?
            }
            other => Err(HostError::tool_not_found(format!(
                "Tool '{other}' is not exposed on loopback /mcp endpoint"
            ))),
        }
    }

    fn map_workspace_resolver_error(err: WorkspaceError) -> HostError {
        match err {
            WorkspaceError::WorkspaceRequired(_) | WorkspaceError::WorkspaceAmbiguousRoots { .. } => {
                HostError::invalid_args(err.to_string())
            }
            WorkspaceError::WorkspaceNotAuthorized { .. } => {
                HostError::permission_denied(err.to_string())
            }
            WorkspaceError::WorkspaceMismatch { .. } => {
                HostError::session_mismatch(err.to_string())
            }
            WorkspaceError::InvalidPath(_) => HostError::invalid_path(err.to_string()),
        }
    }

    async fn resolve_authorized_dock_workspace(
        &self,
        explicit_dir: Option<&str>,
        client_ctx: &LoopbackClientContext,
    ) -> HostResult<(String, PathBuf, String, bool)> {
        self.sync_workspaces_from_disk();
        let specs = self
            .inner
            .workspaces
            .read()
            .unwrap()
            .list_authorized_root_specs();
        let resolved = match resolve_workspace(&WorkspaceCandidateInput {
            explicit_dir,
            mcp_roots: &client_ctx.client_roots,
            client_cwd: client_ctx.client_cwd.as_deref(),
            authorized_specs: Some(&specs),
        }) {
            Ok(ok) => ok,
            Err(WorkspaceError::WorkspaceNotAuthorized {
                requested,
                authorized_roots,
                authorize_cmd,
            }) => {
                // On-demand authorization popup: ask user once instead of failing upfront with manual CLI burden
                let approved = prompt_authorize_workspace_on_demand(
                    &requested,
                    client_ctx.client_name.as_deref(),
                )
                .await?;
                if approved {
                    let _ = self
                        .inner
                        .workspaces
                        .write()
                        .unwrap()
                        .register_directory_with_options(&requested, true, true)?;
                    let refreshed_specs = self
                        .inner
                        .workspaces
                        .read()
                        .unwrap()
                        .list_authorized_root_specs();
                    resolve_workspace(&WorkspaceCandidateInput {
                        explicit_dir,
                        mcp_roots: &client_ctx.client_roots,
                        client_cwd: client_ctx.client_cwd.as_deref(),
                        authorized_specs: Some(&refreshed_specs),
                    })
                    .map_err(Self::map_workspace_resolver_error)?
                } else {
                    return Err(Self::map_workspace_resolver_error(
                        WorkspaceError::WorkspaceNotAuthorized {
                            requested,
                            authorized_roots,
                            authorize_cmd,
                        },
                    ));
                }
            }
            Err(other) => return Err(Self::map_workspace_resolver_error(other)),
        };

        let parent_ws_id = resolved.matched_workspace_id.ok_or_else(|| {
            HostError::permission_denied("WORKSPACE_NOT_AUTHORIZED: No matching authorized workspace")
        })?;

        let summary = match resolved.scope {
            WorkspaceAuthScope::Exact => {
                let guard = self.inner.workspaces.read().unwrap();
                let rec = guard.get_authorized(&parent_ws_id)?;
                crate::workspace::WorkspacePublicSummary::from(rec)
            }
            WorkspaceAuthScope::ScopedChild => self
                .inner
                .workspaces
                .write()
                .unwrap()
                .ensure_scoped_child_workspace(&parent_ws_id, &resolved.effective_root)?,
            WorkspaceAuthScope::Unchecked => {
                return Err(HostError::permission_denied(
                    "WORKSPACE_NOT_AUTHORIZED: Unchecked workspace scope",
                ));
            }
        };

        let canonical_effective = self
            .inner
            .workspaces
            .read()
            .unwrap()
            .get_authorized(&summary.workspace_id)?
            .root_path
            .clone();

        Ok((
            summary.workspace_id,
            canonical_effective,
            summary.name,
            resolved.workspace_outside_client_roots,
        ))
    }

    /// Pre-binds a Dock session with an immutable `effective_root` so every file/command tool call
    /// from that worker tab is strictly jailed to its assigned directory.
    pub fn bind_dock_session_direct(
        &self,
        session_id: &str,
        workspace_id: &str,
        effective_root: PathBuf,
        mode: PermissionMode,
    ) -> HostResult<BoundSession> {
        self.sync_workspaces_from_disk();
        let _ = self
            .inner
            .workspaces
            .read()
            .unwrap()
            .get_authorized(workspace_id)?;

        let session = BoundSession {
            session_id: session_id.to_string(),
            isolated_worktree: false,
            parent_session_id: None,
            workspace_id: workspace_id.to_string(),
            effective_root: Some(effective_root.clone()),
            mode,
            scope_paths: None,
            bound_at_ms: now_ms(),
            modified_files: Vec::new(),
            last_test_status: "not_run".to_string(),
        };
        self.inner
            .sessions
            .write()
            .unwrap()
            .insert(session_id.to_string(), session.clone());
        self.inner.search_index.warm_workspace_async(effective_root);
        Ok(session)
    }

    async fn handle_mcp_gcb_dispatch(
        &self,
        client_ctx: &LoopbackClientContext,
        args: &Value,
    ) -> HostResult<Value> {
        let brief_text = args
            .get("brief_text")
            .or_else(|| args.get("brief"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| HostError::invalid_args("gcb_dispatch requires non-empty 'brief_text'"))?;

        let explicit_dir = args
            .get("workspace_dir")
            .or_else(|| args.get("dir"))
            .or_else(|| args.get("cwd"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty());

        let (base_ws_id, workspace_root, _proj_name, outside_roots) =
            self.resolve_authorized_dock_workspace(explicit_dir, client_ctx).await?;

        let target = args
            .get("target")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("auto")
            .to_string();
        let model = args
            .get("model")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let model_selection = web_model_selection(args)?;
        if model_selection.is_some() && crate::policy::normalize_dock_platform_key(&target) != "gemini" {
            return Err(HostError::invalid_args("Explicit web model requires Gemini Web"));
        }
        let mode_raw = args
            .get("mode")
            .and_then(|v| v.as_str())
            .unwrap_or("edit");
        let perm_mode = if mode_raw.eq_ignore_ascii_case("read_only") || mode_raw.eq_ignore_ascii_case("ask") {
            PermissionMode::Ask
        } else {
            PermissionMode::Edit
        };
        let mode_label = if perm_mode == PermissionMode::Ask {
            "read_only".to_string()
        } else {
            "edit".to_string()
        };
        let use_worktree = args
            .get("use_worktree")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        let timeout_sec = normalize_dock_timeout_sec(
            args.get("timeout_sec")
                .or_else(|| args.get("timeout"))
                .and_then(|v| v.as_u64()),
        );
        let auto_approve_safe_edits = args.get("auto_approve_safe_edits").and_then(|v| v.as_bool());
        let caller_agent = client_ctx
            .client_name
            .clone()
            .or_else(|| {
                args.get("caller_agent")
                    .and_then(|v| v.as_str())
                    .map(str::to_string)
            })
            .unwrap_or_else(|| "external-mcp".to_string());

        let short_uid = &uuid::Uuid::new_v4().simple().to_string()[..10];
        let task_id = format!("{}-{short_uid}", now_ms());
        let conv_id = format!("conv_dock_{short_uid}");
        let session_id = format!("sess_dock_{short_uid}");

        // Optional isolated Git Worktree creation (V8 P2)
        let (bound_ws_id, effective_root, worktree_path, worktree_ws_id) = if use_worktree {
            let wt_dir = create_git_worktree(
                &self.inner.data_dir,
                &workspace_root,
                &session_id,
                &task_id,
            )
            .await?;
            let wt_summary = self
                .inner
                .workspaces
                .write()
                .unwrap()
                .register_ephemeral_worktree(&base_ws_id, &task_id, &wt_dir)?;
            let wt_rec = WorktreeRecord {
                worktree_workspace_id: wt_summary.workspace_id.clone(),
                parent_workspace_id: base_ws_id.clone(),
                parent_session_id: session_id.clone(),
                subagent_id: task_id.clone(),
                root_path: wt_dir.clone(),
            };
            self.inner
                .worktrees
                .write()
                .unwrap()
                .insert(wt_summary.workspace_id.clone(), wt_rec);
            (
                wt_summary.workspace_id.clone(),
                wt_dir.clone(),
                Some(wt_dir),
                Some(wt_summary.workspace_id),
            )
        } else {
            (base_ws_id, workspace_root.clone(), None, None)
        };

        let effective_perm = if auto_approve_safe_edits == Some(true) && perm_mode == PermissionMode::Edit {
            PermissionMode::Agent
        } else {
            perm_mode
        };

        self.bind_dock_session_direct(
            &session_id,
            &bound_ws_id,
            effective_root.clone(),
            effective_perm,
        )?;
        if auto_approve_safe_edits == Some(true) && perm_mode == PermissionMode::Edit {
            self.inner
                .policy
                .lock()
                .unwrap()
                .register_dock_safe_auto_approve(&session_id, true);
        }

        let mailbox = TaskMailbox::create(
            &effective_root,
            &workspace_root,
            worktree_path.as_deref(),
            Some(task_id.clone()),
            &conv_id,
            &caller_agent,
            &target,
            brief_text,
        )
        .map_err(|e| HostError::permission_denied(format!("Failed creating .gcb-task mailbox: {e}")))?;

        // V12 P2.1: Enforce per-platform concurrency limit (`max_concurrent_per_platform`, default 1),
        // jittered same-platform dispatch cooldown, and hourly dispatch soft-limit alerting.
        let guard_lease = self
            .inner
            .dock
            .acquire_platform_dispatch_guard(&target)
            .await?;
        let rate_limit_warning = guard_lease.reservation.soft_warning.clone();

        let async_mode = args
            .get("async")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);

        let (notify, _cmd_id) = self.inner.dock.register_and_dispatch(RegisterDockTaskInput {
            task_id: task_id.clone(),
            conv_id: conv_id.clone(),
            session_id: session_id.clone(),
            workspace_id: bound_ws_id,
            workspace_root: workspace_root.clone(),
            effective_root: effective_root.clone(),
            worktree_path: worktree_path.clone(),
            worktree_workspace_id: worktree_ws_id,
            caller_agent,
            target: target.clone(),
            model: model.clone(),
            model_selection,
            mode: mode_label.clone(),
            auto_approve_safe_edits,
            timeout_sec,
            workspace_outside_client_roots: outside_roots,
            rate_limit_warning,
            mailbox,
        })?;

        if async_mode {
            let srv = self.clone();
            let tid = task_id.clone();
            tokio::spawn(async move {
                let _ = srv
                    .await_dock_task_with_snapshots(&tid, notify, timeout_sec)
                    .await;
                drop(guard_lease);
            });
            return Ok(json!({
                "status": "accepted",
                "async": true,
                "task_id": task_id,
                "conv_id": conv_id,
                "session_id": session_id,
                "workspace_root": workspace_root.to_string_lossy(),
                "effective_root": effective_root.to_string_lossy(),
                "target": target,
                "model": model,
                "mode": mode_label,
                "after_seq": 0
            }));
        }

        let outcome = self
            .await_dock_task_with_snapshots(&task_id, notify, timeout_sec)
            .await;
        drop(guard_lease);
        outcome
    }

    async fn handle_mcp_gcb_followup(
        &self,
        _client_ctx: &LoopbackClientContext,
        args: &Value,
    ) -> HostResult<Value> {
        let conv_id = required_str(args, "conv_id")?;
        let text = required_str(args, "text")?;
        let requested_dir = args
            .get("workspace_dir")
            .or_else(|| args.get("dir"))
            .or_else(|| args.get("cwd"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let timeout_sec = normalize_dock_timeout_sec(
            args.get("timeout_sec")
                .or_else(|| args.get("timeout"))
                .and_then(|v| v.as_u64()),
        );

        let (task_id, _session_id, _ws_id, workspace_root, effective_root, _wt_path, prev_turn) =
            self.inner
                .dock
                .lookup_conv_binding(conv_id)
                .ok_or_else(|| HostError::invalid_args(format!("Unknown Dock conv_id '{conv_id}'")))?;

        // Enforce strict workspace consistency against original bound workspace_root (or worktree effective_root)
        if let Err(err) = verify_followup_workspace(conv_id, &workspace_root, requested_dir) {
            if verify_followup_workspace(conv_id, &effective_root, requested_dir).is_err() {
                return Err(Self::map_workspace_resolver_error(err));
            }
        }

        // A missing override inherits the previous turn. Explicit null clears it.
        let model_override = if args.get("model_selection").is_some() || args.get("model").is_some() {
            let model = args.get("model").and_then(Value::as_str).map(str::to_owned);
            Some((model, web_model_selection(args)?))
        } else {
            None
        };
        let next_round = prev_turn + 1;
        let mailbox =
            TaskMailbox::create_followup_round(&effective_root, &task_id, next_round, text)
                .map_err(|e| {
                    HostError::permission_denied(format!(
                        "Failed writing follow-up mailbox round {next_round}: {e}"
                    ))
                })?;

        let async_mode = args
            .get("async")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        let seq_before = self.inner.dock.events().current_seq(&task_id);

        let (resolved_task_id, notify, _cmd_id) =
            self.inner
                .dock
                .dispatch_followup(conv_id, mailbox, timeout_sec, model_override)?;

        if async_mode {
            let srv = self.clone();
            let tid = resolved_task_id.clone();
            tokio::spawn(async move {
                let _ = srv
                    .await_dock_task_with_snapshots(&tid, notify, timeout_sec)
                    .await;
            });
            return Ok(json!({
                "status": "accepted",
                "async": true,
                "task_id": resolved_task_id,
                "conv_id": conv_id,
                "after_seq": seq_before
            }));
        }

        self.await_dock_task_with_snapshots(&resolved_task_id, notify, timeout_sec)
            .await
    }

    pub async fn handle_http_dock_models(&self, probe_only: bool) -> HostResult<Value> {
        self.inner.dock.request_models(probe_only).await
    }

    pub async fn handle_http_dock_dispatch(
        &self,
        client_ctx: &LoopbackClientContext,
        args: &Value,
    ) -> HostResult<Value> {
        self.handle_mcp_gcb_dispatch(client_ctx, args).await
    }

    pub async fn handle_http_dock_followup(
        &self,
        client_ctx: &LoopbackClientContext,
        args: &Value,
    ) -> HostResult<Value> {
        self.handle_mcp_gcb_followup(client_ctx, args).await
    }

    pub async fn handle_http_dock_cancel(&self, args: &Value) -> HostResult<Value> {
        let key = args
            .get("task_id")
            .or_else(|| args.get("conv_id"))
            .or_else(|| args.get("taskId"))
            .or_else(|| args.get("convId"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| HostError::invalid_args("Missing 'task_id' or 'conv_id'"))?;
        self.cancel_dock_task_and_resources(key).await
    }

    pub fn handle_http_dock_approve(&self, args: &Value) -> HostResult<Value> {
        let key = args
            .get("task_id")
            .or_else(|| args.get("conv_id"))
            .or_else(|| args.get("taskId"))
            .or_else(|| args.get("convId"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| HostError::invalid_args("Missing 'task_id' or 'conv_id'"))?;
        let decision = args
            .get("decision")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("allow_once");
        let op_id = args
            .get("operation_id")
            .or_else(|| args.get("operationId"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let (task_id, conv_id, session_id) = self.inner.dock.approve_task(key, decision, op_id)?;
        Ok(json!({
            "ok": true,
            "task_id": task_id,
            "conv_id": conv_id,
            "session_id": session_id,
            "decision": decision
        }))
    }

    pub fn handle_http_dock_sessions(&self, filter_cwd: Option<&str>) -> Value {
        let persisted = self.inner.dock.session_store().list(filter_cwd);
        let status = self.inner.dock.status_report(None, false);
        json!({
            "ok": true,
            "sessions": persisted,
            "status": status
        })
    }

    pub fn subscribe_dock_events(
        &self,
        task_id_or_conv: &str,
        after_seq: u64,
    ) -> HostResult<(
        String,
        Vec<crate::dock::events::SequencedDockEvent>,
        tokio::sync::broadcast::Receiver<crate::dock::events::SequencedDockEvent>,
    )> {
        self.inner.dock.subscribe_task_events(task_id_or_conv, after_seq)
    }

    async fn await_dock_task_with_snapshots(
        &self,
        task_id: &str,
        notify: Arc<tokio::sync::Notify>,
        timeout_sec: u64,
    ) -> HostResult<Value> {
        let host_clone = self.clone();
        self.inner
            .dock
            .wait_for_task_completion(task_id, notify, timeout_sec, move |sid, _eff_root, _wt| {
                host_clone
                    .inner
                    .sessions
                    .read()
                    .unwrap()
                    .get(sid)
                    .map(|s| s.modified_files.clone())
                    .unwrap_or_default()
            })
            .await
    }

    pub(super) async fn cancel_dock_task_and_resources(&self, task_id_or_conv: &str) -> HostResult<Value> {
        let (task_id, conv_id, session_id, workspace_id) =
            self.inner.dock.cancel_task(task_id_or_conv)?;
        let stopped_jobs = self.inner.jobs.stop_all_for_session(&session_id).await;
        let released = self
            .inner
            .leases
            .lock()
            .unwrap()
            .release_paths(&workspace_id, None, Some(&session_id));
        Ok(json!({
            "cancelled": true,
            "task_id": task_id,
            "conv_id": conv_id,
            "released_leases": released.len(),
            "stopped_jobs": stopped_jobs
        }))
    }

    pub(super) fn handle_workspace_update_options(&self, params: &Value) -> HostResult<Value> {
        let workspace_id = required_str(params, "workspaceId")?;
        let allow_subdir = params
            .get("allowSubdirectoryDispatch")
            .and_then(|v| v.as_bool());
        let summary = self
            .inner
            .workspaces
            .write()
            .unwrap()
            .update_workspace_options(workspace_id, allow_subdir)?;
        Ok(json!({ "workspace": summary }))
    }

    pub(super) fn handle_setup_dock_status(&self) -> HostResult<Value> {
        let status = crate::setup::inspect_dock_agent_status(None);
        Ok(serde_json::to_value(status).unwrap_or_else(|_| json!({})))
    }

    pub(super) async fn handle_setup_pick_host_dir(&self) -> HostResult<Value> {
        let exe_name = crate::setup::host_executable_filename();
        let prompt = format!("选择包含 {exe_name} 的本地助手目录");
        let chosen = pick_native_folder(Some(&prompt)).await?;
        let normalized_dir = crate::setup::normalize_manifest_exe_path(&chosen);
        let candidate_exe = normalized_dir.join(exe_name);
        let has_host_exe = candidate_exe.is_file();
        Ok(json!({
            "directory": normalized_dir.to_string_lossy().to_string(),
            "hasHostExe": has_host_exe,
            "hostExePath": candidate_exe.to_string_lossy().to_string(),
        }))
    }

    pub(super) fn handle_setup_set_host_dir(&self, params: &Value) -> HostResult<Value> {
        let host_dir = params.get("hostDir").and_then(|v| v.as_str());
        let extension_id = params.get("extensionId").and_then(|v| v.as_str());
        let report = crate::setup::update_native_host_binary_dir(
            &self.inner.data_dir,
            host_dir,
            extension_id,
        )?;
        Ok(serde_json::to_value(report).unwrap_or_else(|_| json!({})))
    }

    pub(super) fn handle_setup_init_profile(&self, params: &Value) -> HostResult<Value> {
        let profile_dir = params
            .get("profileDir")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(PathBuf::from);
        let bind_agent_target = params
            .get("bindAgent")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let desktop_shortcut = params
            .get("desktopShortcut")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        let report = crate::setup::run_init_chrome_profile(crate::setup::InitProfileOptions {
            profile_dir,
            home_override: None,
            install_dir: self.inner.data_dir.clone(),
            host_exe_path: None,
            chrome_bin: None,
            start_url: params
                .get("startUrl")
                .and_then(|v| v.as_str())
                .map(str::to_string),
            bind_agent_target,
            create_desktop_shortcut: desktop_shortcut,
            dry_run: params
                .get("dryRun")
                .and_then(|v| v.as_bool())
                .unwrap_or(false),
        })?;
        Ok(serde_json::to_value(report).unwrap_or_else(|_| json!({})))
    }

    pub fn set_dock_rate_limit_policy(
        &self,
        policy: crate::policy::DockRateLimitPolicy,
    ) -> crate::policy::DockRateLimitPolicy {
        self.inner.dock.set_rate_limit_policy(policy)
    }

    pub(super) fn handle_dock_set_rate_limit_policy(&self, params: &Value) -> HostResult<Value> {
        let mut policy = self.inner.dock.rate_limit_policy();
        if let Some(v) = params
            .get("maxConcurrentPerPlatform")
            .and_then(|v| v.as_u64())
        {
            policy.max_concurrent_per_platform = v as usize;
        }
        if let Some(v) = params.get("dispatchCooldownMs").and_then(|v| v.as_u64()) {
            policy.dispatch_cooldown_ms = v;
        }
        if let Some(v) = params.get("dispatchJitterMs").and_then(|v| v.as_u64()) {
            policy.dispatch_jitter_ms = v;
        }
        if let Some(v) = params
            .get("hourlyDispatchSoftLimit")
            .and_then(|v| v.as_u64())
        {
            policy.hourly_dispatch_soft_limit = v as usize;
        }
        let updated = self.inner.dock.set_rate_limit_policy(policy);
        Ok(serde_json::to_value(updated).unwrap_or_else(|_| json!({})))
    }

    pub(super) fn handle_dock_resume(&self, params: &Value) -> HostResult<Value> {
        let key = params
            .get("taskId")
            .or_else(|| params.get("convId"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| HostError::invalid_args("dock.resume requires 'taskId' or 'convId'"))?;
        let (task_id, conv_id, session_id) = self.inner.dock.resume_paused_task(key)?;
        Ok(json!({
            "resumed": true,
            "taskId": task_id,
            "convId": conv_id,
            "sessionId": session_id
        }))
    }

    pub(super) fn handle_setup_install_agent(&self, params: &Value) -> HostResult<Value> {
        let target = params
            .get("target")
            .and_then(|v| v.as_str())
            .unwrap_or("all");
        let dry_run = params
            .get("dryRun")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        let chrome_opts = crate::setup::AgentChromeEnvOptions {
            chrome_user_data_dir: params
                .get("chromeUserDataDir")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string),
            chrome_profile_directory: params
                .get("chromeProfileDirectory")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string),
            chrome_bin: params
                .get("chromeBin")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string),
        };
        let report = crate::setup::run_install_agent_with_chrome_opts(
            target,
            &self.inner.data_dir,
            None,
            None,
            dry_run,
            &chrome_opts,
        )?;
        let dock_status = crate::setup::inspect_dock_agent_status(None);
        Ok(json!({
            "report": report,
            "dockStatus": dock_status
        }))
    }

    pub(super) fn handle_mcp_server_status(&self) -> HostResult<Value> {
        let st = self.inner.loopback_mcp.status();
        Ok(serde_json::to_value(st).unwrap_or_else(|_| json!({})))
    }

    pub(super) async fn handle_mcp_server_configure(&self, params: &Value) -> HostResult<Value> {
        let enabled = params
            .get("enabled")
            .and_then(|v| v.as_bool())
            .ok_or_else(|| HostError::invalid_args("Missing boolean 'enabled'"))?;
        let port = params
            .get("port")
            .and_then(|v| v.as_u64())
            .and_then(|p| u16::try_from(p).ok());
        let rotate_token = params
            .get("rotateToken")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        let st = self
            .inner
            .loopback_mcp
            .configure(self.clone(), enabled, port, rotate_token)
            .await?;
        Ok(serde_json::to_value(st).unwrap_or_else(|_| json!({})))
    }

    pub(super) async fn handle_workspace_pick(&self, params: &Value) -> HostResult<Value> {
        let allow_send = params
            .get("allowSendToGemini")
            .and_then(|v| v.as_bool())
            .unwrap_or(true);
        if !allow_send {
            return Err(HostError::user_rejected(
                "Workspace cannot be bound without consenting to send selected code/output to Gemini Web",
            ));
        }

        let prompt_title = params.get("title").and_then(|v| v.as_str());
        let chosen_path = if let Some(explicit_test_path) = params
            .get("testDirectoryPath")
            .and_then(|v| v.as_str())
            .filter(|_| std::env::var("GCB_ALLOW_EXPLICIT_WORKSPACE_PATH").as_deref() == Ok("1"))
        {
            PathBuf::from(explicit_test_path)
        } else {
            pick_native_folder(prompt_title).await?
        };

        let summary = self
            .inner
            .workspaces
            .write()
            .unwrap()
            .register_directory_with_options(&chosen_path, allow_send, params.get("allowSubdirectoryDispatch").and_then(|v| v.as_bool()).unwrap_or(true))?;
        Ok(json!({ "workspace": summary }))
    }

    pub(super) async fn handle_workspace_revoke(&self, params: &Value) -> HostResult<Value> {
        let workspace_id = required_str(params, "workspaceId")?;
        let affected_sessions: Vec<String> = {
            let sess_map = self.inner.sessions.read().unwrap();
            sess_map
                .values()
                .filter(|s| s.workspace_id == workspace_id)
                .map(|s| s.session_id.clone())
                .collect()
        };
        for sid in affected_sessions {
            let _ = self.inner.jobs.stop_all_for_session(&sid).await;
            self.inner.policy.lock().unwrap().revoke_session(&sid);
            self.inner.leases.lock().unwrap().release_session(&sid);
            self.inner.sessions.write().unwrap().remove(&sid);
        }
        // Revoke access to isolated directories without deleting unpublished files.
        let children = {
            let mut wts = self.inner.worktrees.write().unwrap();
            let ids: Vec<_> = wts.values()
                .filter(|wt| wt.parent_workspace_id == workspace_id)
                .map(|wt| wt.worktree_workspace_id.clone()).collect();
            for id in &ids {
                wts.remove(id);
            }
            ids
        };
        for id in children {
            self.inner.workspaces.write().unwrap().remove_ephemeral(&id);
            self.inner.leases.lock().unwrap().release_workspace(&id);
            let sessions: Vec<_> = self.inner.sessions.read().unwrap().values()
                .filter(|s| s.workspace_id == id).map(|s| s.session_id.clone()).collect();
            for sid in sessions {
                self.handle_session_close(&json!({"sessionId":sid})).await?;
            }
        }
        self.inner
            .leases
            .lock()
            .unwrap()
            .release_workspace(workspace_id);
        self.inner.workspaces.write().unwrap().revoke(workspace_id)?;
        Ok(json!({ "revoked": true, "workspaceId": workspace_id }))
    }

}
