use gcb_host::filesystem::read::collect_workspace_bootstrap;
use gcb_host::jobs::DEFAULT_UI_WAIT_THRESHOLD_MS;
use gcb_host::rpc::HostServer;
use gcb_host::transport::RpcRequest;
use gcb_host::workspace::WorkspaceRegistry;
use serde_json::json;
use std::fs;
use std::process::Command;
use tempfile::tempdir;

#[test]
fn bootstrap_snapshot_collects_stack_tree_scripts_and_truncates_large_agents_md() {
    let dir = tempdir().unwrap();
    let root = dir.path();

    fs::write(
        root.join("package.json"),
        r#"{"name":"demo","scripts":{"test":"vitest run","typecheck":"tsc --noEmit"}}"#,
    )
    .unwrap();
    fs::write(root.join("tsconfig.json"), "{}").unwrap();
    fs::create_dir_all(root.join("src/utils")).unwrap();
    fs::write(root.join("src/index.ts"), "export const x = 1;\n").unwrap();
    fs::write(root.join("src/utils/helper.ts"), "export function help() {}\n").unwrap();

    // Create an AGENTS.md larger than 6 KiB with multiple headings
    let mut agents = String::from("# Project Guide\n\n## Architecture\n");
    agents.push_str(&"Rule line for agent execution.\n".repeat(260));
    agents.push_str("\n## Verification\nRun tests.\n");
    fs::write(root.join("AGENTS.md"), &agents).unwrap();

    let canonical = fs::canonicalize(root).unwrap();
    let snap = collect_workspace_bootstrap(&canonical, "demo");

    assert_eq!(snap["projectName"], "demo");
    let langs = snap["languages"].as_array().unwrap();
    assert!(langs.iter().any(|v| v.as_str() == Some("TypeScript")));

    let scripts = snap["scripts"].as_array().unwrap();
    assert!(scripts.iter().any(|v| v.as_str() == Some("npm run test")));
    assert!(scripts.iter().any(|v| v.as_str() == Some("npm run typecheck")));

    let tree = snap["tree"].as_array().unwrap();
    assert!(tree.iter().any(|v| v.as_str() == Some("src/index.ts")));
    assert!(tree.iter().any(|v| v.as_str() == Some("package.json")));

    let instr = &snap["instructions"];
    assert_eq!(instr["path"], "AGENTS.md");
    assert_eq!(instr["truncated"], true);
    assert!(instr["content"].as_str().unwrap().len() <= 6 * 1024);
    let headings = instr["headings"].as_array().unwrap();
    assert!(headings.iter().any(|h| h.as_str().unwrap().contains("# Project Guide")));
    assert!(headings.iter().any(|h| h.as_str().unwrap().contains("## Verification")));

    assert_eq!(DEFAULT_UI_WAIT_THRESHOLD_MS, 25_000);
}

#[test]
fn bootstrap_git_single_spawn_parses_branch_and_modified_status() {
    let dir = tempdir().unwrap();
    let root = dir.path();

    let init = Command::new("git")
        .args(["init", "-b", "main"])
        .current_dir(root)
        .output();
    if init.map(|o| !o.status.success()).unwrap_or(true) {
        return;
    }
    let _ = Command::new("git")
        .args(["config", "user.email", "test@example.com"])
        .current_dir(root)
        .output();
    let _ = Command::new("git")
        .args(["config", "user.name", "Test User"])
        .current_dir(root)
        .output();

    fs::write(root.join("app.ts"), "export const v = 1;\n").unwrap();
    let _ = Command::new("git")
        .args(["add", "app.ts"])
        .current_dir(root)
        .output();
    let _ = Command::new("git")
        .args(["commit", "-m", "init"])
        .current_dir(root)
        .output();

    fs::write(root.join("app.ts"), "export const v = 2;\n").unwrap();

    let canonical = fs::canonicalize(root).unwrap();
    let snap = collect_workspace_bootstrap(&canonical, "git-demo");
    let git = &snap["git"];
    assert_eq!(git["branch"], "main");
    let status = git["status"].as_array().unwrap();
    assert!(
        status.iter().any(|v| v.as_str().unwrap_or("").contains("app.ts")),
        "expected modified app.ts in status, got: {:?}",
        status
    );
    assert!(
        status.iter().all(|v| !v.as_str().unwrap_or("").starts_with("## ")),
        "branch header line must not leak into git status lines: {:?}",
        status
    );
}

#[tokio::test]
async fn session_bind_honors_explicit_include_bootstrap_false_for_root_and_preserves_defaults() {
    let data_dir = tempdir().unwrap();
    let project_dir = tempdir().unwrap();
    fs::write(project_dir.path().join("README.md"), "# Fast Bind\n").unwrap();

    let mut reg = WorkspaceRegistry::load(data_dir.path()).unwrap();
    let ws = reg.register_directory(project_dir.path(), true).unwrap();
    let server = HostServer::new(data_dir.path().to_path_buf()).unwrap();

    // 1. Root session omitting includeBootstrap defaults to true
    let root_default = server
        .handle_request(RpcRequest {
            v: 1,
            id: "b-1".into(),
            method: "session.bind".into(),
            params: json!({
                "sessionId": "s-root-default",
                "workspaceId": ws.workspace_id,
                "mode": "edit"
            }),
        })
        .await;
    assert!(root_default.ok, "err: {:?}", root_default.error);
    assert!(root_default.result.unwrap().get("bootstrap").is_some());

    // 2. Root session explicitly passing includeBootstrap: false skips workspace/git bootstrap
    let root_fast = server
        .handle_request(RpcRequest {
            v: 1,
            id: "b-2".into(),
            method: "session.bind".into(),
            params: json!({
                "sessionId": "s-root-fast",
                "workspaceId": ws.workspace_id,
                "mode": "edit",
                "includeBootstrap": false
            }),
        })
        .await;
    assert!(root_fast.ok, "err: {:?}", root_fast.error);
    assert!(
        root_fast.result.unwrap().get("bootstrap").is_none(),
        "root session.bind with includeBootstrap=false must skip bootstrap"
    );

    // 3. Child session defaults to false unless explicitly true
    let child_default = server
        .handle_request(RpcRequest {
            v: 1,
            id: "b-3".into(),
            method: "session.bind".into(),
            params: json!({
                "sessionId": "s-child-default",
                "parentSessionId": "s-root-default",
                "workspaceId": ws.workspace_id,
                "mode": "ask"
            }),
        })
        .await;
    assert!(child_default.ok);
    assert!(child_default.result.unwrap().get("bootstrap").is_none());

    let child_explicit = server
        .handle_request(RpcRequest {
            v: 1,
            id: "b-4".into(),
            method: "session.bind".into(),
            params: json!({
                "sessionId": "s-child-explicit",
                "parentSessionId": "s-root-default",
                "workspaceId": ws.workspace_id,
                "mode": "ask",
                "includeBootstrap": true
            }),
        })
        .await;
    assert!(child_explicit.ok);
    assert!(child_explicit.result.unwrap().get("bootstrap").is_some());
}
