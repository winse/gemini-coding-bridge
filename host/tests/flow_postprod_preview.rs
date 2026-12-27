use gcb_host::flow::manifest::{init_flow_project_on_disk, FlowManifest};
use gcb_host::flow::post_prod::{run_assemble_video, AssembleVideoOptions};
use serde_json::Value;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

fn project(root: &Path, ratio: &str) -> PathBuf {
    let mut manifest: FlowManifest =
        serde_json::from_str(include_str!("../../docs/examples/v13-jing-ye-si.json")).unwrap();
    manifest.defaults.aspect_ratio = ratio.to_string();
    init_flow_project_on_disk(root, Some("诗词 预演"), &manifest, true)
        .unwrap()
        .0
}

#[tokio::test]
async fn preview_keeps_all_originals_and_matches_the_ass_canvas_to_the_render() {
    for (ratio, x, y) in [("9:16", 1080, 1920), ("16:9", 1920, 1080)] {
        let tmp = tempfile::tempdir().unwrap();
        let dir = project(tmp.path(), ratio);
        let ass = dir.join("04_audio_sub/subtitles.ass");
        let video = dir.join("05_final/静夜思_启蒙版.mp4");
        let jobs = dir.join("jobs.json");
        fs::write(&ass, b"hand-edited").unwrap();
        fs::write(&video, b"previous").unwrap();
        let before = fs::read(&jobs).unwrap();
        let result = run_assemble_video(
            &dir,
            AssembleVideoOptions {
                dry_run: true,
                ..Default::default()
            },
        )
        .await
        .unwrap();
        assert_eq!(fs::read(&ass).unwrap(), b"hand-edited");
        assert_eq!(fs::read(&video).unwrap(), b"previous");
        assert!(fs::read(&jobs).unwrap() == before);
        let report = &result["report"];
        assert_eq!(report["dryRun"], true);
        let checks = &report["preflight"];
        assert!(checks["python"].is_string() && checks["remedies"].is_array());
        for key in ["ffmpeg", "ffprobe", "assFilter", "chineseFontDetected"] {
            assert!(checks[key].is_boolean(), "{key}");
        }
        assert_eq!(report["shots"].as_array().unwrap().len(), 4);
        assert!(report["assSubtitlePath"].is_null());
        let text = report["assSubtitleContent"].as_str().unwrap();
        assert!(text.contains(&format!("PlayResX: {x}")));
        assert!(text.contains(&format!("PlayResY: {y}")));
        assert!(text.contains("}chuáng"));
        let cmd = report["ffmpegCommand"].as_array().unwrap();
        let filter = cmd
            .iter()
            .filter_map(Value::as_str)
            .find(|arg| arg.contains("scale="))
            .unwrap();
        assert!(filter.contains(&format!("scale={x}:{y}:")));
        assert!(filter.contains(&format!("pad={x}:{y}:")));
    }
}

#[tokio::test]
async fn missing_report_or_invalid_render_cannot_republish_an_old_video() {
    let tmp = tempfile::tempdir().unwrap();
    let dir = project(tmp.path(), "9:16");
    for id in ["01", "02", "03", "04"] {
        fs::write(dir.join(format!("03_clips/{id}.mp4")), b"clip").unwrap();
    }
    let script = tmp.path().join("broken.py");
    let jobs = dir.join("jobs.json");
    let video = dir.join("05_final/静夜思_启蒙版.mp4");
    fs::write(&video, b"last good file").unwrap();
    let before = fs::read(&jobs).unwrap();
    for body in [
        "print('no report')",
        "print('{\"ok\":false}')",
        "import pathlib, sys\npathlib.Path(sys.argv[sys.argv.index('--output') + 1]).write_bytes(b'bad')\nprint('{\"ok\":true}')"
    ] {
        fs::write(&script, body).unwrap();
        let result = run_assemble_video(&dir, AssembleVideoOptions {
            script_override: Some(script.clone()),
            ..Default::default()
        }).await;
        assert!(result.is_err(), "{body}");
        assert_eq!(fs::read(&video).unwrap(), b"last good file");
        assert!(fs::read(&jobs).unwrap() == before);
    }
}

#[tokio::test]
async fn four_local_clips_with_custom_audio_render_in_both_orientations() {
    let has_tools = ["ffmpeg", "ffprobe"].into_iter().all(|tool| {
        Command::new(tool)
            .arg("-version")
            .output()
            .is_ok_and(|r| r.status.success())
    });
    if !has_tools {
        eprintln!("Skipping local video render because ffmpeg or ffprobe is unavailable.");
        return;
    }
    for (ratio, width, height) in [("9:16", 1080, 1920), ("16:9", 1920, 1080)] {
        let tmp = tempfile::tempdir().unwrap();
        let dir = project(tmp.path(), ratio);
        for (i, color) in ["blue", "purple", "teal", "navy"].into_iter().enumerate() {
            let id = format!("{:02}", i + 1);
            // No ambient stream. The first clip is shorter than the narration.
            let seconds = if i == 0 { "0.8" } else { "2" };
            let tone = 220 + i * 70;
            let result = Command::new("ffmpeg")
                .args([
                    "-v",
                    "error",
                    "-f",
                    "lavfi",
                    "-i",
                    &format!("color=c={color}:s=160x90:d={seconds}"),
                    "-f",
                    "lavfi",
                    "-i",
                    &format!("sine=frequency={tone}:duration=1"),
                    "-map",
                    "0:v",
                    "-c:v",
                    "libx264",
                ])
                .arg(dir.join(format!("03_clips/{id}.mp4")))
                .args(["-map", "1:a"])
                .arg(dir.join(format!("04_audio_sub/{id}_custom.wav")))
                .status()
                .unwrap();
            assert!(result.success());
        }
        let old_video = dir.join("05_final/静夜思_启蒙版.mp4");
        let old_ass = dir.join("04_audio_sub/subtitles.ass");
        fs::write(&old_video, b"previous movie").unwrap();
        fs::write(&old_ass, b"previous subtitles").unwrap();
        let rendered = run_assemble_video(&dir, AssembleVideoOptions::default())
            .await
            .unwrap();
        let report = &rendered["report"];
        let previous = Path::new(report["previousOutputDir"].as_str().unwrap());
        assert_eq!(fs::read(previous.join("静夜思_启蒙版.mp4")).unwrap(), b"previous movie");
        assert_eq!(fs::read(previous.join("subtitles.ass")).unwrap(), b"previous subtitles");
        assert_eq!(report["width"], width);
        assert_eq!(report["height"], height);
        assert_eq!(report["outputPath"], rendered["outputPath"]);
        assert!(Path::new(report["assSubtitlePath"].as_str().unwrap()).is_file());
        assert!(report["shots"][0]["clonePadSec"].as_f64().unwrap() > 0.0);
        assert!(report["shots"]
            .as_array()
            .unwrap()
            .iter()
            .all(|s| s["narrationSource"] == "custom"));
        let file = Path::new(report["outputPath"].as_str().unwrap());
        let decode = Command::new("ffmpeg")
            .args(["-v", "error", "-xerror", "-i"])
            .arg(file)
            .args(["-f", "null", "-"])
            .status()
            .unwrap();
        assert!(decode.success());
    }
}
