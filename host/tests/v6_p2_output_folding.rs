use gcb_host::output_filter::process_command_output_with_exit_code;
use std::fs;
use tempfile::tempdir;

#[test]
fn p2_1_success_output_over_4kib_is_aggressively_folded_and_spilled() {
    let dir = tempdir().unwrap();
    let root = dir.path();

    let mut raw = String::from("Starting build...\n");
    for i in 1..=200 {
        raw.push_str(&format!(
            "[build step {i:03}] processing module_alpha_{i} with payload detail abcdefghijklmnopqrstuvwxyz\n"
        ));
    }
    raw.push_str("Finished release target(s) in 1.24s\n");
    assert!(raw.len() > 16 * 1024);

    // exitCode == 0 triggers aggressive 4 KiB folding + lossless spill to .gcb/logs/
    let ok_res = process_command_output_with_exit_code(
        Some(root),
        "p2-ok-job",
        &raw,
        "",
        24 * 1024,
        true,
        false,
        Some(0),
    );
    assert!(ok_res.truncated_or_compacted);
    assert!(ok_res.ai_stdout.contains("GCB Success-Folded"));
    assert!(ok_res.ai_stdout.contains("Finished release target(s)"));
    assert!(ok_res.ai_stdout.len() < 4600);
    let log_rel = ok_res.metrics.log_file.as_ref().expect("expected spilled log path");
    let spilled = fs::read_to_string(root.join(log_rel)).unwrap();
    assert!(spilled.contains("[build step 100]"));

    // Non-zero exitCode does NOT apply aggressive 4 KiB success folding
    let fail_res = process_command_output_with_exit_code(
        Some(root),
        "p2-fail-job",
        &raw,
        "",
        24 * 1024,
        true,
        false,
        Some(1),
    );
    assert!(!fail_res.ai_stdout.contains("GCB Success-Folded"));
    assert!(fail_res.ai_stdout.len() > 10 * 1024);
}
