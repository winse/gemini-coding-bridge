//! Flow RPC routing and tool implementations. Tool authorization and durable
//! operation receipts remain in the main RPC dispatcher.
use super::{HostError, HostResult, HostServer, PermissionMode};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};

impl HostServer {
    pub(super) async fn dispatch_flow_rpc(
        &self,
        method: &str,
        params: &Value,
    ) -> HostResult<Value> {
        match method {
            "flow.event" => {
                let ev = params.get("event").unwrap_or(params);
                self.inner.flow.orchestrator.handle_extension_event(ev)
            }
            "flow.inspect" => {
                let studio_root = self
                    .resolve_flow_rpc_workspace_root(params)
                    .ok()
                    .map(|r| crate::flow::resolve_flow_studio_root(&r));
                let dl_override = self.effective_flow_downloads_dir();
                self.inner
                    .flow
                    .execute_flow_inspect_with_context(
                        params,
                        studio_root.as_deref(),
                        dl_override.as_deref(),
                        Some(&self.inner.data_dir),
                    )
                    .await
            }
            "flow.init_project" => {
                let root = self.resolve_flow_rpc_workspace_root(params)?;
                let dl_override = self.effective_flow_downloads_dir();
                self.inner.flow.execute_flow_init_project_with_context(
                    &root,
                    params,
                    dl_override.as_deref(),
                    Some(&self.inner.data_dir),
                )
            }
            "flow.batch_run" => {
                let root = self.resolve_flow_rpc_workspace_root(params)?;
                self.inner.flow.execute_flow_batch_run(&root, params).await
            }
            "flow.get_status" => {
                let root = self.resolve_flow_rpc_workspace_root(params)?;
                self.inner.flow.execute_flow_get_status(&root, params)
            }
            "flow.assemble_video" => {
                let root = self.resolve_flow_rpc_workspace_root(params)?;
                self.inner
                    .flow
                    .execute_flow_assemble_video(&root, params)
                    .await
            }
            "flow.pause" => {
                let target_dir = self.try_resolve_flow_project_dir_for_control(params)?;
                self.inner.flow.orchestrator.pause_queue(
                    target_dir.as_deref(),
                    params.get("reason").and_then(Value::as_str),
                )
            }
            "flow.resume" => {
                let target_dir = self.try_resolve_flow_project_dir_for_control(params)?;
                let wait = params.get("wait").and_then(Value::as_bool).unwrap_or(false);
                if wait {
                    self.inner
                        .flow
                        .orchestrator
                        .resume_queue(target_dir.as_deref())
                        .await
                } else {
                    self.inner
                        .flow
                        .orchestrator
                        .spawn_resume_queue(target_dir.as_deref())
                }
            }
            "flow.restart_tab" => self.inner.flow.orchestrator.restart_tab().await,
            other => Err(HostError::invalid_protocol(format!(
                "Unknown RPC method '{other}'"
            ))),
        }
    }

    pub(super) fn preview_flow_mutation(
        operation_id: &str,
        mode: PermissionMode,
        tool_name: &str,
        args: &Value,
    ) -> Value {
        let dry_run = args
            .get("dryRun")
            .or_else(|| args.get("dry_run"))
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let requires_approval = mode != PermissionMode::Agent
            || crate::policy::flow_requires_confirmation(tool_name, args);
        let mut risks = Vec::new();
        if tool_name == "flow_batch_run" && !dry_run {
            risks.push("该操作可能消耗 Google Flow 积分，请核对平台单价和项目累计限额".to_string());
            if let Some(budget) = args.get("budget").or_else(|| args.get("request_budget")) {
                risks.push(format!("项目累计请求上限 {budget}"));
            }
            if args.get("force").and_then(Value::as_bool) == Some(true) {
                risks.push(format!(
                    "强制重做可能重复扣费，请先核对镜头 {} 的历史回执",
                    args.get("shotIds")
                        .or_else(|| args.get("shot_ids"))
                        .unwrap_or(&Value::Null)
                ));
            }
        }
        json!({
            "operationId": operation_id,
            "tool": tool_name,
            "requiresApproval": requires_approval,
            "summary": format!("执行 Google Flow 媒体流水线工具 {tool_name}{}", if dry_run { " (dryRun)" } else { "" }),
            "expectedHashes": [],
            "risks": risks
        })
    }

    pub(super) async fn execute_flow_read(
        &self,
        root: &Path,
        tool_name: &str,
        args: &Value,
    ) -> HostResult<Value> {
        let eff_root = self.resolve_flow_tool_root_for_active(root, args, tool_name);
        match tool_name {
            "flow_inspect" => {
                let studio_root = crate::flow::resolve_flow_studio_root(&eff_root);
                let dl_override = self.effective_flow_downloads_dir();
                self.inner
                    .flow
                    .execute_flow_inspect_with_context(
                        args,
                        Some(&studio_root),
                        dl_override.as_deref(),
                        Some(&self.inner.data_dir),
                    )
                    .await
            }
            "flow_get_status" => self.inner.flow.execute_flow_get_status(&eff_root, args),
            _ => Err(HostError::tool_not_found(format!(
                "Unknown Flow tool '{tool_name}'"
            ))),
        }
    }

    pub(super) async fn execute_flow_mutation(
        &self,
        root: &Path,
        session_id: &str,
        tool_name: &str,
        args: &Value,
    ) -> HostResult<Value> {
        let eff_root = self.resolve_flow_tool_root_for_active(root, args, tool_name);
        let dl_override = self.effective_flow_downloads_dir();
        match tool_name {
            "flow_init_project" => self.inner.flow.execute_flow_init_project_with_context(
                &eff_root,
                args,
                dl_override.as_deref(),
                Some(&self.inner.data_dir),
            ),
            "flow_batch_run" => {
                self.inner
                    .flow
                    .execute_flow_batch_run_for_session(
                        &eff_root,
                        args,
                        Some(session_id.to_string()),
                    )
                    .await
            }
            "flow_assemble_video" => {
                self.inner
                    .flow
                    .execute_flow_assemble_video(&eff_root, args)
                    .await
            }
            _ => Err(HostError::tool_not_found(format!(
                "Unknown Flow tool '{tool_name}'"
            ))),
        }
    }

    /// An invalid explicit selector must not fall back to the last live batch.
    fn try_resolve_flow_project_dir_for_control(
        &self,
        params: &Value,
    ) -> HostResult<Option<PathBuf>> {
        let has_selector = ["projectId", "project_id", "projectDir", "project_dir"]
            .iter()
            .any(|key| params.get(*key).is_some());
        if let Some(workspace) = params.get("workspaceId").or_else(|| params.get("folder")) {
            if !workspace.as_str().is_some_and(|v| !v.trim().is_empty()) {
                return Err(HostError::invalid_args("Invalid Flow workspace selector"));
            }
            let root = self.resolve_flow_rpc_workspace_root(params)?;
            return crate::flow::resolve_target_project_dir(&root, params).map(Some);
        }
        if !has_selector {
            return Ok(None);
        }
        self.sync_workspaces_from_disk();
        let ws_guard = self.inner.workspaces.read().unwrap();
        let mut selected = None;
        for summary in ws_guard.list_active() {
            if let Ok(rec) = ws_guard.get_authorized(&summary.workspace_id) {
                if let Ok(dir) = crate::flow::resolve_target_project_dir(&rec.root_path, params) {
                    let canonical = std::fs::canonicalize(&dir).unwrap_or(dir);
                    if selected
                        .as_ref()
                        .is_some_and(|previous| previous != &canonical)
                    {
                        return Err(HostError::invalid_args(
                            "Ambiguous Flow project; specify workspaceId",
                        ));
                    }
                    selected = Some(canonical);
                }
            }
        }
        selected.map(Some).ok_or_else(|| {
            HostError::invalid_args(
            "Cannot resolve the selected Flow project; select a valid project before continuing",
        )
        })
    }

    /// Overrides the `Downloads/FlowStudio` path inspected for dedicated Flow workspace routing (tests).
    pub fn set_flow_downloads_dir_override(&self, dir: Option<PathBuf>) {
        *self.inner.flow_downloads_dir_override.write().unwrap() = dir;
    }

    pub(super) fn effective_flow_downloads_dir(&self) -> Option<PathBuf> {
        self.inner
            .flow_downloads_dir_override
            .read()
            .unwrap()
            .clone()
    }

    pub(super) fn resolve_flow_tool_root_for_active(
        &self,
        active_root: &Path,
        args: &Value,
        tool_name: &str,
    ) -> PathBuf {
        self.sync_workspaces_from_disk();
        let ws_guard = self.inner.workspaces.read().unwrap();
        let dl_override = self.effective_flow_downloads_dir();
        crate::flow::resolve_preferred_flow_workspace_root(
            active_root,
            &ws_guard,
            args,
            tool_name,
            dl_override.as_deref(),
        )
    }

    pub(super) fn resolve_flow_rpc_workspace_root(&self, params: &Value) -> HostResult<PathBuf> {
        self.sync_workspaces_from_disk();
        let ws_guard = self.inner.workspaces.read().unwrap();
        if let Some(ws_id) = params
            .get("workspaceId")
            .or_else(|| params.get("folder"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            if let Ok(rec) = ws_guard.get_authorized(ws_id) {
                return Ok(rec.root_path.clone());
            }
            for summary in ws_guard.list_active() {
                if summary.name.eq_ignore_ascii_case(ws_id) {
                    if let Ok(rec) = ws_guard.get_authorized(&summary.workspace_id) {
                        return Ok(rec.root_path.clone());
                    }
                }
            }
            return Err(HostError::permission_denied(format!(
                "Workspace '{ws_id}' is not authorized in GCB"
            )));
        }
        let dl_override = self.effective_flow_downloads_dir();
        if let Some((_, linked_root, _)) =
            crate::flow::find_authorized_linked_flow_workspace(&ws_guard, dl_override.as_deref())
        {
            return Ok(linked_root);
        }
        let active = ws_guard.list_active();
        if active.len() == 1 {
            return Ok(ws_guard
                .get_authorized(&active[0].workspace_id)?
                .root_path
                .clone());
        }
        Err(HostError::invalid_args(
            "Specify authorized 'workspaceId' or 'folder' for Flow project operation",
        ))
    }
}
