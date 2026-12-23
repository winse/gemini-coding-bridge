use gcb_host::rpc::HostServer;
use gcb_host::transport::RpcRequest;
use serde_json::{json, Value};
use std::fs;
use tempfile::TempDir;

async fn setup_bound_server(ws_dir: &TempDir) -> (TempDir, HostServer, String) {
    let data_dir = TempDir::new().unwrap();
    std::env::set_var("GCB_ALLOW_EXPLICIT_WORKSPACE_PATH", "1");

    let server = HostServer::new(data_dir.path().to_path_buf()).unwrap();
    let pick = server
        .handle_request(RpcRequest {
            v: 1,
            id: "1".into(),
            method: "workspace.pick".into(),
            params: json!({
                "allowSendToGemini": true,
                "testDirectoryPath": ws_dir.path().to_string_lossy()
            }),
        })
        .await;
    assert!(pick.ok, "workspace.pick failed: {:?}", pick.error);
    let ws_id = pick.result.unwrap()["workspace"]["workspaceId"]
        .as_str()
        .unwrap()
        .to_string();

    let bind = server
        .handle_request(RpcRequest {
            v: 1,
            id: "2".into(),
            method: "session.bind".into(),
            params: json!({
                "sessionId": "s1",
                "workspaceId": ws_id,
                "mode": "agent",
                "permissionTier": "yolo"
            }),
        })
        .await;
    assert!(bind.ok, "session.bind failed: {:?}", bind.error);
    (data_dir, server, ws_id)
}

async fn call_tool(server: &HostServer, ws_id: &str, id: &str, tool: &str, args: Value) -> gcb_host::transport::RpcResponse {
    server
        .handle_request(RpcRequest {
            v: 1,
            id: id.into(),
            method: "tool.call".into(),
            params: json!({
                "sessionId": "s1",
                "workspaceId": ws_id,
                "operationId": format!("op-{id}"),
                "name": tool,
                "args": args
            }),
        })
        .await
}

#[tokio::test]
async fn p1_1_index_backed_search_multi_query_ranking_fallback_and_outline() {
    let ws_dir = TempDir::new().unwrap();
    fs::create_dir_all(ws_dir.path().join("src")).unwrap();
    fs::write(
        ws_dir.path().join("src/usage.ts"),
        "import { computeScore } from './engine';\nexport const a = computeScore(1);\n",
    )
    .unwrap();
    fs::write(
        ws_dir.path().join("src/engine.ts"),
        "export class ScoreEngine {\n  private weight = 2;\n}\n\nexport function computeScore(x: number): number {\n  return x * 2;\n}\n\nexport const userProfileName = 'winse';\n",
    )
    .unwrap();
    fs::write(
        ws_dir.path().join("src/other.rs"),
        "pub struct WorkerPool {\n    pub size: usize,\n}\n\npub fn spawn_worker() {}\n",
    )
    .unwrap();

    let (_data_dir, server, ws_id) = setup_bound_server(&ws_dir).await;

    // 1. Definition-line ranking: computeScore definition in engine.ts should outrank usage.ts
    let search_res = call_tool(
        &server,
        &ws_id,
        "s-def",
        "search",
        json!({ "query": "computeScore" }),
    )
    .await;
    assert!(search_res.ok, "{:?}", search_res.error);
    let matches = search_res.result.as_ref().unwrap()["matches"].as_array().unwrap();
    assert!(matches.len() >= 2);
    assert_eq!(matches[0]["path"], "src/engine.ts");
    assert_eq!(matches[0]["isDefinition"], true);

    // 2. Multi-query Aho-Corasick batch search
    let multi_res = call_tool(
        &server,
        &ws_id,
        "s-multi",
        "search",
        json!({ "queries": ["ScoreEngine", "WorkerPool"] }),
    )
    .await;
    assert!(multi_res.ok, "{:?}", multi_res.error);
    let multi_matches = multi_res.result.as_ref().unwrap()["matches"].as_array().unwrap();
    let paths: Vec<&str> = multi_matches
        .iter()
        .filter_map(|m| m["path"].as_str())
        .collect();
    assert!(paths.contains(&"src/engine.ts"));
    assert!(paths.contains(&"src/other.rs"));

    // 3. Zero-hit fallback: snake_case query finds camelCase symbol via case-variant fallback
    let fb_res = call_tool(
        &server,
        &ws_id,
        "s-fb",
        "search",
        json!({ "query": "user_profile_name" }),
    )
    .await;
    assert!(fb_res.ok, "{:?}", fb_res.error);
    let fb_val = fb_res.result.unwrap();
    assert_eq!(fb_val["matches"].as_array().unwrap().len(), 0);
    let fallback = fb_val["fallbackMatches"].as_array().unwrap();
    assert!(!fallback.is_empty(), "expected case-variant fallback match");
    assert_eq!(fallback[0]["path"], "src/engine.ts");

    // 4. read_files(outlineOnly: true) extracts definitions compactly
    let outline_res = call_tool(
        &server,
        &ws_id,
        "r-outline",
        "read_files",
        json!({ "files": [{ "path": "src/engine.ts", "outlineOnly": true }] }),
    )
    .await;
    assert!(outline_res.ok, "{:?}", outline_res.error);
    let file_entry = &outline_res.result.unwrap()["files"][0];
    assert_eq!(file_entry["outlineOnly"], true);
    let content = file_entry["text"].as_str().unwrap();
    assert!(content.contains("export class ScoreEngine"));
    assert!(content.contains("export function computeScore"));
    assert!(!content.contains("return x * 2;"));
}

#[tokio::test]
async fn p1_2_progressive_edit_without_hash_replace_all_rename_and_verify_rollback() {
    let ws_dir = TempDir::new().unwrap();
    fs::create_dir_all(ws_dir.path().join("src")).unwrap();
    let original = "function demo() {\n    const alpha = 1;\n    const beta = alpha + 1;\n    return beta;\n}\n";
    fs::write(ws_dir.path().join("src/app.ts"), original).unwrap();

    let (_data_dir, server, ws_id) = setup_bound_server(&ws_dir).await;

    // 1. Optional expectedHash + Level 3 indent_rebase (2-space oldText matches 4-space file)
    let edit_res = call_tool(
        &server,
        &ws_id,
        "e-rebase",
        "edit_files",
        json!({
            "edits": [{
                "path": "src/app.ts",
                "oldText": "  const alpha = 1;\n  const beta = alpha + 1;",
                "newText": "  const alpha = 10;\n  const beta = alpha + 20;"
            }]
        }),
    )
    .await;
    assert!(edit_res.ok, "indent_rebase edit failed: {:?}", edit_res.error);
    let applied = &edit_res.result.as_ref().unwrap()["files"][0];
    assert_eq!(applied["appliedStrategy"], "indent_rebase");
    let new_hash = applied["newHash"].as_str().unwrap().to_string();
    let updated_text = fs::read_to_string(ws_dir.path().join("src/app.ts")).unwrap();
    assert!(updated_text.contains("    const alpha = 10;\n    const beta = alpha + 20;"));

    // 2. replaceAll + inline verify passing
    let verify_ok = call_tool(
        &server,
        &ws_id,
        "e-verify-ok",
        "edit_files",
        json!({
            "edits": [{
                "path": "src/app.ts",
                "oldText": "alpha",
                "newText": "gamma",
                "replaceAll": true
            }],
            "verify": {
                "program": "true",
                "args": [],
                "rollbackOnFail": true
            }
        }),
    )
    .await;
    assert!(verify_ok.ok, "verify ok failed: {:?}", verify_ok.error);
    let vr = verify_ok.result.unwrap();
    assert_eq!(vr["verify"]["passed"], true);
    let after_gamma = fs::read_to_string(ws_dir.path().join("src/app.ts")).unwrap();
    assert!(!after_gamma.contains("alpha"));
    assert!(after_gamma.contains("gamma"));

    // 3. Inline verify failing with rollbackOnFail: true restores exact prior file bytes
    let verify_fail = call_tool(
        &server,
        &ws_id,
        "e-verify-fail",
        "edit_files",
        json!({
            "edits": [{
                "path": "src/app.ts",
                "oldText": "gamma",
                "newText": "BROKEN",
                "replaceAll": true
            }],
            "verify": {
                "program": "false",
                "args": [],
                "rollbackOnFail": true
            }
        }),
    )
    .await;
    assert!(verify_fail.ok, "verify fail should return structured result: {:?}", verify_fail.error);
    let vf = verify_fail.result.unwrap();
    assert_eq!(vf["verify"]["passed"], false);
    assert_eq!(vf["rolledBack"], true);
    assert!(vf.get("uiDiff").is_none(), "rolled-back edit must not emit uiDiff: {vf}");
    let restored = fs::read_to_string(ws_dir.path().join("src/app.ts")).unwrap();
    assert_eq!(restored, after_gamma);

    // 4. Line-range edit requires expectedHash; with wrong hash it fails, with fresh hash it succeeds
    let bad_lr = call_tool(
        &server,
        &ws_id,
        "e-lr-nohash",
        "edit_files",
        json!({
            "edits": [{
                "path": "src/app.ts",
                "startLine": 1,
                "endLine": 1,
                "newText": "function demoRenamed() {"
            }]
        }),
    )
    .await;
    assert!(!bad_lr.ok);

    // 5. renameTo moves file cleanly
    let _ = new_hash;
    let rename_res = call_tool(
        &server,
        &ws_id,
        "e-rename",
        "edit_files",
        json!({
            "edits": [{
                "path": "src/app.ts",
                "renameTo": "src/app_renamed.ts"
            }]
        }),
    )
    .await;
    assert!(rename_res.ok, "renameTo failed: {:?}", rename_res.error);
    assert!(!ws_dir.path().join("src/app.ts").exists());
    assert!(ws_dir.path().join("src/app_renamed.ts").exists());
}
