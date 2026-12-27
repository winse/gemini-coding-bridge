use super::manifest::{
    is_safe_single_segment, load_manifest_from_dir, read_jobs_ledger, reconcile_ledger_with_disk,
    write_json_atomic, SUBDIR_AUDIO_SUB, SUBDIR_CLIPS, SUBDIR_FINAL,
};
use crate::error::{HostError, HostResult};
use crate::filesystem::CrossProcessFileLock;
use crate::workspace::now_ms;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::Duration;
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

const EMBEDDED_ASSEMBLER: &[u8] = include_bytes!("../../../scripts/flow-postprod/assemble_poem.py");

fn install_embedded_assembler(data_dir: &Path) -> HostResult<PathBuf> {
    let digest = crate::filesystem::compute_sha256_prefixed(EMBEDDED_ASSEMBLER);
    let dir = data_dir
        .join("flow-postprod")
        .join(env!("CARGO_PKG_VERSION"))
        .join(digest.trim_start_matches("sha256:"));
    let script = dir.join("assemble_poem.py");
    if std::fs::read(&script).is_ok_and(|bytes| bytes == EMBEDDED_ASSEMBLER) {
        return Ok(script);
    }
    let install = || -> std::io::Result<()> {
        std::fs::create_dir_all(&dir)?;
        let mut tmp = tempfile::NamedTempFile::new_in(&dir)?;
        tmp.write_all(EMBEDDED_ASSEMBLER)?;
        tmp.flush()?;
        crate::filesystem::persist_temp_file_atomic(tmp, &script).map_err(|e| e.error)?;
        Ok(())
    };
    install().map_err(|e| {
        HostError::unknown_outcome(format!("Cannot install embedded Flow assembler: {e}"))
    })?;
    Ok(script)
}

#[cfg(test)]
#[test]
fn embedded_assembler_supports_a_clean_install_and_repairs_partial_scripts() {
    let tmp = tempfile::tempdir().unwrap();
    let data = tmp.path().join("安装 目录");
    let script = install_embedded_assembler(&data).unwrap();
    assert_eq!(std::fs::read(&script).unwrap(), EMBEDDED_ASSEMBLER);
    std::fs::write(&script, b"partial").unwrap();
    assert_eq!(install_embedded_assembler(&data).unwrap(), script);
    assert_eq!(std::fs::read(&script).unwrap(), EMBEDDED_ASSEMBLER);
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

    if !cfg!(debug_assertions) {
        return install_embedded_assembler(&crate::resolve_default_data_dir());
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

    install_embedded_assembler(&crate::resolve_default_data_dir())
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
    let _project_lock = if opts.dry_run {
        None
    } else {
        Some(
            CrossProcessFileLock::acquire(&project_dir.join(".flow-batch.lock"), Duration::ZERO)
                .map_err(|e| {
                    HostError::unknown_outcome(format!("Cannot reserve Flow project: {e}"))
                })?,
        )
    };
    let manifest = load_manifest_from_dir(project_dir)?;
    let mut ledger = read_jobs_ledger(project_dir, &manifest)?;
    if !opts.dry_run
        && ledger.shots.iter().any(|s| {
            matches!(
                s.video_status,
                super::manifest::ShotStageStatus::Stale
                    | super::manifest::ShotStageStatus::Submitted
            )
        })
    {
        return Err(HostError::invalid_args(
            "Resolve stale or unconfirmed clips before assembling",
        ));
    }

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
    let staging = if opts.dry_run {
        tempfile::tempdir()
    } else {
        tempfile::Builder::new()
            .prefix(".flow-assemble-")
            .tempdir_in(project_dir)
    }
    .map_err(|e| HostError::unknown_outcome(format!("Cannot create render directory: {e}")))?;
    let staging_path = staging.path().join("render.mp4");

    let mut cmd = Command::new(resolve_python_binary());
    cmd.stdin(std::process::Stdio::null())
        .env("PYTHONUTF8", "1")
        .env("PYTHONIOENCODING", "utf-8")
        .env("GCB_FLOW_POSTPROD_WORKDIR", staging.path())
        .kill_on_drop(true)
        .arg(&script_path)
        .arg("--project-dir")
        .arg(project_dir)
        .arg("--output")
        .arg(&staging_path)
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

    let output = tokio::time::timeout(Duration::from_secs(1800), cmd.output())
        .await
        .map_err(|_| HostError::timeout("Post-production exceeded its 30 minute limit"))?
        .map_err(|e| {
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

    let mut report = extract_last_json_object(&stdout_str).ok_or_else(|| {
        HostError::unknown_outcome(
            "Post-production returned no JSON report; previous output was preserved",
        )
    })?;
    if report.get("ok").and_then(Value::as_bool) != Some(true) {
        return Err(HostError::unknown_outcome(format!(
            "Post-production report did not confirm success; previous output was preserved: {}",
            report
        )));
    }
    if !opts.dry_run {
        let valid_output = staging_path.is_file()
            && std::fs::metadata(&staging_path)
                .map(|m| m.len() > 0)
                .unwrap_or(false);
        if !valid_output {
            return Err(HostError::unknown_outcome(
                "Post-production report succeeded but output MP4 is missing or empty; previous output was preserved",
            ));
        }
        let probe = tokio::time::timeout(
            Duration::from_secs(60),
            Command::new("ffprobe")
                .kill_on_drop(true)
                .stdin(std::process::Stdio::null())
                .args([
                    "-v",
                    "error",
                    "-show_entries",
                    "stream=codec_type,width,height:format=duration",
                    "-of",
                    "json",
                ])
                .arg(&staging_path)
                .output(),
        )
        .await
        .map_err(|_| HostError::timeout("ffprobe verification timed out"))?
        .map_err(|e| {
            HostError::unknown_outcome(format!("Cannot verify rendered MP4 with ffprobe: {e}"))
        })?;
        let streams: Value = serde_json::from_slice(&probe.stdout).unwrap_or(Value::Null);
        let (width, height) = if manifest.defaults.aspect_ratio == "9:16" {
            (1080, 1920)
        } else {
            (1920, 1080)
        };
        let has_video = streams["streams"].as_array().is_some_and(|items| {
            items.iter().any(|item| {
                item["codec_type"] == "video" && item["width"] == width && item["height"] == height
            })
        });
        let has_audio = streams["streams"]
            .as_array()
            .is_some_and(|items| items.iter().any(|item| item["codec_type"] == "audio"));
        let duration_ok = streams["format"]["duration"]
            .as_str()
            .and_then(|s| s.parse::<f64>().ok())
            .zip(report["totalDurationSec"].as_f64())
            .is_some_and(|(actual, expected)| expected > 0.0 && (actual - expected).abs() <= 0.25);
        if !probe.status.success() || !has_video || !has_audio || !duration_ok {
            return Err(HostError::unknown_outcome(
                "Rendered MP4 failed stream, dimension or duration checks; previous output was preserved",
            ));
        }
        let decode = tokio::time::timeout(
            Duration::from_secs(300),
            Command::new("ffmpeg")
                .args(["-v", "error", "-nostdin", "-xerror", "-i"])
                .arg(&staging_path)
                .args(["-map", "0:v:0", "-map", "0:a:0", "-f", "null", "-"])
                .stdin(std::process::Stdio::null())
                .kill_on_drop(true)
                .output(),
        )
        .await
        .map_err(|_| HostError::timeout("Decode verification timed out"))?
        .map_err(|e| HostError::unknown_outcome(format!("Cannot verify render: {e}")))?;
        if !decode.status.success() {
            return Err(HostError::unknown_outcome(
                "Cannot decode the new video and audio streams",
            ));
        }
        let subtitle = project_dir.join(SUBDIR_AUDIO_SUB).join("subtitles.ass");
        let stage_ass = staging.path().join("subtitles.ass");
        if !std::fs::metadata(&stage_ass).is_ok_and(|file| file.is_file() && file.len() > 0) {
            return Err(HostError::unknown_outcome(
                "Post-production did not generate subtitles",
            ));
        }
        let ass = std::fs::read_to_string(&stage_ass).map_err(|e| {
            HostError::unknown_outcome(format!("Cannot read generated subtitles: {e}"))
        })?;
        if !valid_subtitles(
            &ass,
            width,
            height,
            report["totalDurationSec"].as_f64().unwrap_or_default(),
        ) {
            return Err(HostError::unknown_outcome(
                "Invalid subtitle canvas or timing",
            ));
        }
        if load_manifest_from_dir(project_dir)? != manifest {
            return Err(HostError::patch_conflict(
                "Manifest changed during post-production",
            ));
        }
        reconcile_ledger_with_disk(project_dir, &manifest, &mut ledger);
        for (rec, shot) in ledger.shots.iter_mut().zip(&manifest.shots) {
            if rec.video_status != super::manifest::ShotStageStatus::Succeeded {
                return Err(HostError::patch_conflict(
                    "Clip inputs changed during post-production",
                ));
            }
            rec.inputs = Some(super::revisions::ShotInputs::capture(
                project_dir,
                &manifest,
                shot,
                rec,
            ));
            rec.post_outdated = false;
        }
        ledger.final_video_rel_path = Some(format!("{SUBDIR_FINAL}/{out_name}"));
        ledger.updated_at_ms = now_ms();
        // Backups live outside the render tempdir. Retain them on success
        // and on any rollback failure, never competing with the current MP4.
        let previous = if output_path.exists() || subtitle.exists() {
            let history = project_dir.join(SUBDIR_FINAL).join(".history");
            std::fs::create_dir_all(&history).map_err(|e| {
                HostError::unknown_outcome(format!("Cannot create render history: {e}"))
            })?;
            Some(
                tempfile::Builder::new()
                    .prefix("previous-")
                    .tempdir_in(history)
                    .map_err(|e| {
                        HostError::unknown_outcome(format!("Cannot create backup: {e}"))
                    })?,
            )
        } else {
            None
        };
        let mut published = Vec::new();
        let result = (|| -> HostResult<()> {
            for (src, dest) in [(&stage_ass, &subtitle), (&staging_path, &output_path)] {
                let backup = if dest.exists() {
                    let previous = previous
                        .as_ref()
                        .ok_or_else(|| HostError::patch_conflict("Output appeared during render"))?
                        .path()
                        .join(dest.file_name().unwrap());
                    std::fs::copy(dest, &previous).map_err(|e| {
                        HostError::unknown_outcome(format!(
                            "Cannot back up {}: {e}",
                            dest.display()
                        ))
                    })?;
                    Some(previous)
                } else {
                    None
                };
                std::fs::rename(src, dest).map_err(|e| {
                    HostError::unknown_outcome(format!("Cannot publish {}: {e}", dest.display()))
                })?;
                published.push((dest, backup));
            }
            write_json_atomic(&project_dir.join("jobs.json"), &ledger)
        })();
        if let Err(err) = result {
            let mut failed_restore = Vec::new();
            for (dest, backup) in published.into_iter().rev() {
                let restored = match backup {
                    Some(previous) => std::fs::rename(previous, dest),
                    None => std::fs::remove_file(dest),
                };
                if let Err(e) = restored {
                    failed_restore.push(format!("{}: {e}", dest.display()));
                }
            }
            if !failed_restore.is_empty() {
                let backup = previous.map(|d| d.keep());
                return Err(HostError::unknown_outcome(format!(
                    "{}; failed restoring {:?}; backups: {:?}",
                    err.message, failed_restore, backup
                )));
            }
            return Err(err);
        }
        if let Some(dir) = previous {
            report["previousOutputDir"] = json!(dir.keep());
        }
        report["assSubtitlePath"] = json!(subtitle);
    }
    report["outputPath"] = json!(output_path);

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

fn valid_subtitles(ass: &str, width: u32, height: u32, duration: f64) -> bool {
    fn seconds(time: &str) -> Option<f64> {
        let mut parts = time.split(':');
        let h = parts.next()?.parse::<u32>().ok()?;
        let m = parts.next()?.parse::<u32>().ok()?;
        let s = parts.next()?.parse::<f64>().ok()?;
        (parts.next().is_none() && m < 60 && (0.0..60.0).contains(&s))
            .then_some(f64::from(h) * 3600.0 + f64::from(m) * 60.0 + s)
    }
    let mut last = std::collections::HashMap::new();
    for line in ass.lines().filter_map(|l| l.strip_prefix("Dialogue:")) {
        let mut fields = line.split(',');
        let layer = fields.next().unwrap_or_default();
        let (Some(start), Some(end)) = (
            fields.next().and_then(seconds),
            fields.next().and_then(seconds),
        ) else {
            return false;
        };
        if start >= end
            || end > duration + 0.01
            || last.insert(layer, start).is_some_and(|old| old > start)
        {
            return false;
        }
    }
    !last.is_empty()
        && ass.lines().any(|l| l == format!("PlayResX: {width}"))
        && ass.lines().any(|l| l == format!("PlayResY: {height}"))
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
