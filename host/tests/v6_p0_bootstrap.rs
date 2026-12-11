use gcb_host::filesystem::read::collect_workspace_bootstrap;
use gcb_host::jobs::DEFAULT_UI_WAIT_THRESHOLD_MS;
use std::fs;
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
