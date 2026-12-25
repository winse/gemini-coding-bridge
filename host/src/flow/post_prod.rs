use super::manifest::{
    is_safe_single_segment, load_manifest_from_dir, load_or_init_jobs_ledger,
    reconcile_ledger_with_disk, write_json_atomic, SUBDIR_CLIPS, SUBDIR_FINAL,
};
use crate::error::{HostError, HostResult};
use crate::workspace::now_ms;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use tokio::process::Command;

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AssembleVideoOptions {
    pub output_filename: Option<String>,
    pub tts_voice: Option<String>,
    pub bgm_duck_db: Option<f64>,
    pub crossfade_sec: Option<f64>,
    pub dry_run: bool,
    pub allow_silent_tts_fallback: bool,
    pub script_override: Option<PathBuf>,
}

pub fn discover_assemble_poem_script(explicit: Option<&Path>) -> HostResult<PathBuf> {
    if let Some(p) = explicit {
        if p.is_file() {
            return Ok(p.to_path_buf());
        }
    }
    if let Ok(env_path) = std::env::var("GCB_FLOW_POSTPROD_SCRIPT") {
        let p = PathBuf::from(env_path.trim());
        if p.is_file() {
            return Ok(p);
        }
    }

    let mut candidates: Vec<PathBuf> = Vec::new();
    // Compile-time repo root (works reliably during `cargo test` and local source builds)
    let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    if let Some(repo_root) = manifest_dir.parent() {
        candidates.push(
            repo_root
                .join("scripts")
                .join("flow-postprod")
                .join("assemble_poem.py"),
        );
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(exe_dir) = exe.parent() {
            candidates.push(
                exe_dir
                    .join("scripts")
                    .join("flow-postprod")
                    .join("assemble_poem.py"),
            );
            candidates.push(exe_dir.join("assemble_poem.py"));
            if let Some(parent) = exe_dir.parent() {
                if let Some(grand) = parent.parent() {
                    candidates.push(
                        grand
                            .join("scripts")
                            .join("flow-postprod")
                            .join("assemble_poem.py"),
                    );
                }
            }
        }
    }
    if let Ok(cwd) = std::env::current_dir() {
        candidates.push(
            cwd.join("scripts")
                .join("flow-postprod")
                .join("assemble_poem.py"),
        );
    }

    for cand in candidates {
        if cand.is_file() {
            return Ok(cand);
        }
    }

    Err(HostError::tool_not_found(
        "Could not locate scripts/flow-postprod/assemble_poem.py (set GCB_FLOW_POSTPROD_SCRIPT to override)",
    ))
}

fn resolve_python_binary() -> &'static str {
    if cfg!(windows) {
        "python"
    } else {
        "python3"
    }
}

/// Validates that all `03_clips/{shot_id}.mp4` clips are ready (unless `dry_run`), invokes
/// `scripts/flow-postprod/assemble_poem.py`, updates `jobs.json`, and returns the structured report.
pub async fn run_assemble_video(
    project_dir: &Path,
    opts: AssembleVideoOptions,
) -> HostResult<Value> {
    let manifest = load_manifest_from_dir(project_dir)?;
    let mut ledger = load_or_init_jobs_ledger(project_dir, &manifest)?;
    reconcile_ledger_with_disk(project_dir, &manifest, &mut ledger);

    if !opts.dry_run {
        let mut missing_clips = Vec::new();
        for shot in &manifest.shots {
            let clip_path = project_dir
                .join(SUBDIR_CLIPS)
                .join(format!("{}.mp4", shot.shot_id));
            let ok = std::fs::metadata(&clip_path)
                .map(|m| m.is_file() && m.len() > 0)
                .unwrap_or(false);
            if !ok {
                missing_clips.push(format!("{SUBDIR_CLIPS}/{}.mp4", shot.shot_id));
            }
        }
        if !missing_clips.is_empty() {
            return Err(HostError::invalid_args(format!(
                "Cannot run flow_assemble_video: missing rendered video clips: {}",
                missing_clips.join(", ")
            )));
        }
    }

    let script_path = discover_assemble_poem_script(opts.script_override.as_deref())?;
    let default_out_name = format!("{}_启蒙版.mp4", sanitize_output_stem(&manifest.title));
    let out_name = match opts
        .output_filename
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(custom) => {
            if !is_safe_single_segment(custom)
                || Path::new(custom).is_absolute()
                || !custom.to_ascii_lowercase().ends_with(".mp4")
            {
                return Err(HostError::invalid_path(format!(
                    "Invalid outputFilename '{custom}': must be a single-segment .mp4 filename inside 05_final/"
                )));
            }
            custom
        }
        None => default_out_name.as_str(),
    };
    let output_path = project_dir.join(SUBDIR_FINAL).join(out_name);

    let mut cmd = Command::new(resolve_python_binary());
    cmd.env("PYTHONUTF8", "1")
        .env("PYTHONIOENCODING", "utf-8")
        .arg(&script_path)
        .arg("--project-dir")
        .arg(project_dir)
        .arg("--output")
        .arg(&output_path)
        .arg("--json-report");

    if let Some(ref voice) = opts.tts_voice {
        if !voice.trim().is_empty() {
            cmd.arg("--tts-voice").arg(voice.trim());
        }
    }
    if let Some(duck_db) = opts.bgm_duck_db {
        cmd.arg(format!("--bgm-duck-db={duck_db}"));
    }
    if let Some(xfade) = opts.crossfade_sec {
        cmd.arg(format!("--crossfade-sec={xfade}"));
    }
    if opts.dry_run {
        cmd.arg("--dry-run");
    }
    if opts.allow_silent_tts_fallback {
        cmd.arg("--allow-silent-tts-fallback");
    }

    let output = cmd.output().await.map_err(|e| {
        HostError::unknown_outcome(format!(
            "Failed launching Python post-production script '{}': {e}",
            script_path.display()
        ))
    })?;

    let stdout_str = String::from_utf8_lossy(&output.stdout).trim().to_string();
    let stderr_str = String::from_utf8_lossy(&output.stderr).trim().to_string();

    if !output.status.success() {
        let concise_err = extract_python_error_summary(&stderr_str, &stdout_str);
        return Err(HostError::unknown_outcome(format!(
            "assemble_poem.py exited with status {}: {}",
            output.status, concise_err
        )));
    }

    let report: Value = extract_last_json_object(&stdout_str).unwrap_or_else(|| {
        json!({
            "ok": true,
            "outputPath": output_path.to_string_lossy(),
            "rawStdout": stdout_str,
        })
    });

    reconcile_ledger_with_disk(project_dir, &manifest, &mut ledger);
    if !opts.dry_run && output_path.is_file() {
        ledger.final_video_rel_path = Some(format!("{SUBDIR_FINAL}/{out_name}"));
    }
    ledger.updated_at_ms = now_ms();
    write_json_atomic(&project_dir.join("jobs.json"), &ledger)?;

    Ok(json!({
        "ok": true,
        "projectId": manifest.project_id,
        "title": manifest.title,
        "dryRun": opts.dry_run,
        "outputPath": output_path.to_string_lossy(),
        "finalVideoRelPath": ledger.final_video_rel_path,
        "report": report,
    }))
}

fn sanitize_output_stem(title: &str) -> String {
    let cleaned: String = title
        .trim()
        .chars()
        .map(|c| {
            if matches!(
                c,
                '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|' | '\0'
            ) || c.is_control()
            {
                '_'
            } else {
                c
            }
        })
        .collect();
    if cleaned.is_empty() {
        "poem".to_string()
    } else {
        cleaned
    }
}

fn extract_python_error_summary(stderr: &str, stdout: &str) -> String {
    if let Some(json_err) = extract_last_json_object(stderr) {
        if let Some(msg) = json_err.get("error").and_then(Value::as_str) {
            let flattened = msg
                .lines()
                .map(str::trim)
                .filter(|l| !l.is_empty())
                .collect::<Vec<_>>()
                .join(" | ");
            if !flattened.is_empty() {
                return flattened;
            }
        }
    }
    let primary = if !stderr.is_empty() { stderr } else { stdout };
    let flattened = primary
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .collect::<Vec<_>>()
        .join(" | ");
    if flattened.is_empty() {
        "Unknown Python post-production failure".to_string()
    } else {
        flattened
    }
}

fn extract_last_json_object(stdout: &str) -> Option<Value> {
    if let Ok(v) = serde_json::from_str::<Value>(stdout) {
        return Some(v);
    }
    for line in stdout.lines().rev() {
        let trimmed = line.trim();
        if trimmed.starts_with('{') && trimmed.ends_with('}') {
            if let Ok(v) = serde_json::from_str::<Value>(trimmed) {
                return Some(v);
            }
        }
    }
    None
}
