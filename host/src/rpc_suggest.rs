use super::*;
use crate::filesystem::suggest::{
    execute_read_workspace_file_chunk, execute_resolve_workspace_mentions,
    execute_suggest_workspace_files, SuggestWorkspaceSpec,
};

impl HostServer {
    fn resolve_authorized_workspace_specs(
        &self,
        params: &Value,
    ) -> HostResult<Vec<SuggestWorkspaceSpec>> {
        self.sync_workspaces_from_disk();
        let mut requested_ids: Vec<String> = Vec::new();

        if let Some(arr) = params.get("workspaceIds").and_then(|v| v.as_array()) {
            for item in arr {
                if let Some(id) = item.as_str().map(str::trim).filter(|s| !s.is_empty()) {
                    if !requested_ids.iter().any(|existing| existing == id) {
                        requested_ids.push(id.to_string());
                    }
                }
            }
        }
        if let Some(single) = params
            .get("workspaceId")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            if !requested_ids.iter().any(|existing| existing == single) {
                requested_ids.insert(0, single.to_string());
            }
        }

        if requested_ids.is_empty() {
            return Err(HostError::invalid_args(
                "Missing 'workspaceIds' or 'workspaceId' parameter",
            ));
        }

        let ws_guard = self.inner.workspaces.read().unwrap();
        let mut specs = Vec::with_capacity(requested_ids.len());
        for (idx, ws_id) in requested_ids.iter().enumerate() {
            let auth = ws_guard.get_authorized(ws_id)?;
            specs.push(SuggestWorkspaceSpec {
                workspace_id: auth.workspace_id.clone(),
                folder_name: auth.name.clone(),
                canonical_root: auth.root_path.clone(),
                is_primary: idx == 0,
            });
        }
        Ok(specs)
    }

    pub(super) async fn handle_workspace_suggest_files(
        &self,
        params: &Value,
    ) -> HostResult<Value> {
        let specs = self.resolve_authorized_workspace_specs(params)?;
        let index_mgr = self.inner.search_index.clone();
        let params_owned = params.clone();
        tokio::task::spawn_blocking(move || {
            execute_suggest_workspace_files(&specs, &index_mgr, &params_owned)
        })
        .await
        .map_err(|e| HostError::invalid_protocol(format!("suggest_files worker failed: {e}")))?
    }

    pub(super) async fn handle_workspace_resolve_mentions(
        &self,
        params: &Value,
    ) -> HostResult<Value> {
        let specs = self.resolve_authorized_workspace_specs(params)?;
        let index_mgr = self.inner.search_index.clone();
        let params_owned = params.clone();
        tokio::task::spawn_blocking(move || {
            execute_resolve_workspace_mentions(&specs, &index_mgr, &params_owned)
        })
        .await
        .map_err(|e| HostError::invalid_protocol(format!("resolve_mentions worker failed: {e}")))?
    }

    pub(super) async fn handle_workspace_read_file_chunk(
        &self,
        params: &Value,
    ) -> HostResult<Value> {
        let workspace_id = required_str(params, "workspaceId")?.to_string();
        self.sync_workspaces_from_disk();
        let canonical_root = {
            let ws_guard = self.inner.workspaces.read().unwrap();
            ws_guard.get_authorized(&workspace_id)?.root_path.clone()
        };
        let index_mgr = self.inner.search_index.clone();
        let params_owned = params.clone();
        tokio::task::spawn_blocking(move || {
            execute_read_workspace_file_chunk(
                &canonical_root,
                &workspace_id,
                &index_mgr,
                &params_owned,
            )
        })
        .await
        .map_err(|e| HostError::invalid_protocol(format!("read_file_chunk worker failed: {e}")))?
    }
}
