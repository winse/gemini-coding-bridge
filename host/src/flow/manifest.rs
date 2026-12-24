use crate::error::{HostError, HostResult};
use crate::workspace::now_ms;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use uuid::Uuid;

pub const FLOW_MANIFEST_SCHEMA_VERSION: &str = "1.0";
pub const FLOW_JOBS_SCHEMA_VERSION: &str = "1.0";

pub const SUBDIR_CANDIDATES: &str = "01_candidates";
pub const SUBDIR_APPROVED: &str = "02_approved";
pub const SUBDIR_CLIPS: &str = "03_clips";
pub const SUBDIR_AUDIO_SUB: &str = "04_audio_sub";
pub const SUBDIR_FINAL: &str = "05_final";

pub const FLOW_PROJECT_SUBDIRS: &[&str] = &[
    SUBDIR_CANDIDATES,
    SUBDIR_APPROVED,
    SUBDIR_CLIPS,
    SUBDIR_AUDIO_SUB,
    SUBDIR_FINAL,
];

fn default_aspect_ratio() -> String {
    "16:9".to_string()
}

fn default_image_model() -> String {
    "nano-banana-2".to_string()
}

fn default_video_model() -> String {
    "veo-3.1-fast".to_string()
}

fn default_candidates_per_shot() -> u8 {
    2
}

fn default_target_duration_sec() -> f64 {
    6.0
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct FlowManifestDefaults {
    #[serde(default = "default_aspect_ratio")]
    pub aspect_ratio: String,
    #[serde(default = "default_image_model")]
    pub image_model: String,
    #[serde(default = "default_video_model")]
    pub video_model: String,
    #[serde(default = "default_candidates_per_shot")]
    pub candidates_per_shot: u8,
}

impl Default for FlowManifestDefaults {
    fn default() -> Self {
        Self {
            aspect_ratio: default_aspect_ratio(),
            image_model: default_image_model(),
            video_model: default_video_model(),
            candidates_per_shot: default_candidates_per_shot(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct FlowCharacterDef {
    pub id: String,
    pub ref_path: String,
    pub prompt_desc: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PinyinToken {
    #[serde(rename = "char")]
    pub ch: String,
    pub py: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct FlowShotDef {
    pub shot_id: String,
    pub line_cn: String,
    #[serde(default)]
    pub pinyin_tokens: Vec<PinyinToken>,
    #[serde(default = "default_target_duration_sec")]
    pub target_duration_sec: f64,
    #[serde(default)]
    pub character_refs: Vec<String>,
    pub image_prompt: String,
    pub video_prompt: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub audio_prompt: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct FlowManifest {
    pub schema_version: String,
    pub project_id: String,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub author: Option<String>,
    #[serde(default)]
    pub defaults: FlowManifestDefaults,
    #[serde(default)]
    pub style_lock: String,
    #[serde(default)]
    pub negative_constraints: String,
    #[serde(default)]
    pub characters: Vec<FlowCharacterDef>,
    pub shots: Vec<FlowShotDef>,
}

pub fn is_safe_single_segment(seg: &str) -> bool {
    let trimmed = seg.trim();
    if trimmed.is_empty() || trimmed == "." || trimmed == ".." {
        return false;
    }
    !trimmed.chars().any(|c| {
        matches!(
            c,
            '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|' | '\0'
        ) || c.is_control()
    })
}

impl FlowManifest {
    pub fn validate(&self) -> HostResult<()> {
        if self.schema_version.trim() != FLOW_MANIFEST_SCHEMA_VERSION {
            return Err(HostError::invalid_args(format!(
                "Unsupported Flow manifest schema_version '{}' (expected '{}')",
                self.schema_version, FLOW_MANIFEST_SCHEMA_VERSION
            )));
        }
        if !is_safe_single_segment(&self.project_id) {
            return Err(HostError::invalid_args(format!(
                "Invalid manifest project_id '{}': must be a non-empty single directory slug",
                self.project_id
            )));
        }
        if self.title.trim().is_empty() {
            return Err(HostError::invalid_args("Manifest title must not be empty"));
        }
        if !matches!(self.defaults.aspect_ratio.as_str(), "16:9" | "9:16") {
            return Err(HostError::invalid_args(format!(
                "Invalid defaults.aspect_ratio '{}' (expected '16:9' or '9:16')",
                self.defaults.aspect_ratio
            )));
        }
        if !(1..=2).contains(&self.defaults.candidates_per_shot) {
            return Err(HostError::invalid_args(format!(
                "Invalid defaults.candidates_per_shot {} (expected 1 or 2)",
                self.defaults.candidates_per_shot
            )));
        }
        if self.shots.is_empty() {
            return Err(HostError::invalid_args(
                "Manifest shots array must contain at least one shot",
            ));
        }

        let mut char_ids = HashSet::new();
        for ch in &self.characters {
            if ch.id.trim().is_empty() {
                return Err(HostError::invalid_args("Character id must not be empty"));
            }
            if !char_ids.insert(ch.id.as_str()) {
                return Err(HostError::invalid_args(format!(
                    "Duplicate character id '{}' in manifest",
                    ch.id
                )));
            }
            if ch.ref_path.trim().is_empty() {
                return Err(HostError::invalid_args(format!(
                    "Character '{}' ref_path must not be empty",
                    ch.id
                )));
            }
        }

        let mut shot_ids = HashSet::new();
        for shot in &self.shots {
            if !is_safe_single_segment(&shot.shot_id) {
                return Err(HostError::invalid_args(format!(
                    "Invalid shot_id '{}': must be a safe filename token",
                    shot.shot_id
                )));
            }
            if !shot_ids.insert(shot.shot_id.as_str()) {
                return Err(HostError::invalid_args(format!(
                    "Duplicate shot_id '{}' in manifest",
                    shot.shot_id
                )));
            }
            if !(1.0..=30.0).contains(&shot.target_duration_sec) {
                return Err(HostError::invalid_args(format!(
                    "Shot '{}' target_duration_sec {} out of supported range [1.0, 30.0]",
                    shot.shot_id, shot.target_duration_sec
                )));
            }
            if shot.image_prompt.trim().is_empty() || shot.video_prompt.trim().is_empty() {
                return Err(HostError::invalid_args(format!(
                    "Shot '{}' must provide non-empty image_prompt and video_prompt",
                    shot.shot_id
                )));
            }
            for cref in &shot.character_refs {
                if !char_ids.contains(cref.as_str()) {
                    return Err(HostError::invalid_args(format!(
                        "Shot '{}' references unknown character_ref '{}'",
                        shot.shot_id, cref
                    )));
                }
            }
            if !shot.line_cn.trim().is_empty() {
                if shot.pinyin_tokens.is_empty() {
                    return Err(HostError::invalid_args(format!(
                        "Shot '{}' has non-empty line_cn '{}' but empty pinyin_tokens (pre-verified pinyin_tokens required)",
                        shot.shot_id, shot.line_cn
                    )));
                }
                let reconstructed: String = shot
                    .pinyin_tokens
                    .iter()
                    .map(|t| t.ch.as_str())
                    .collect();
                if reconstructed != shot.line_cn {
                    return Err(HostError::invalid_args(format!(
                        "Shot '{}' pinyin_tokens characters '{}' do not match line_cn '{}'",
                        shot.shot_id, reconstructed, shot.line_cn
                    )));
                }
            }
        }

        Ok(())
    }

    pub fn character_map(&self) -> HashMap<&str, &FlowCharacterDef> {
        self.characters.iter().map(|c| (c.id.as_str(), c)).collect()
    }

    pub fn compose_image_prompt(&self, shot: &FlowShotDef) -> String {
        let mut parts: Vec<String> = Vec::new();
        if !self.style_lock.trim().is_empty() {
            parts.push(self.style_lock.trim().to_string());
        }
        let cmap = self.character_map();
        for cid in &shot.character_refs {
            if let Some(ch) = cmap.get(cid.as_str()) {
                if !ch.prompt_desc.trim().is_empty() {
                    parts.push(format!("Character ({}): {}.", ch.id, ch.prompt_desc.trim()));
                }
            }
        }
        parts.push(shot.image_prompt.trim().to_string());
        parts.push(
            "No text, no subtitles, no Chinese characters, no letters, no watermark.".to_string(),
        );
        parts.join(" ")
    }

    pub fn compose_video_prompt(&self, shot: &FlowShotDef) -> String {
        let mut parts: Vec<String> = Vec::new();
        if !self.style_lock.trim().is_empty() {
            parts.push(self.style_lock.trim().to_string());
        }
        let cmap = self.character_map();
        for cid in &shot.character_refs {
            if let Some(ch) = cmap.get(cid.as_str()) {
                if !ch.prompt_desc.trim().is_empty() {
                    parts.push(format!("Character ({}): {}.", ch.id, ch.prompt_desc.trim()));
                }
            }
        }
        parts.push(shot.video_prompt.trim().to_string());
        if let Some(ref audio) = shot.audio_prompt {
            if !audio.trim().is_empty() {
                parts.push(audio.trim().to_string());
            }
        }
        if !self.negative_constraints.trim().is_empty() {
            parts.push(format!("Constraints: {}", self.negative_constraints.trim()));
        }
        parts.join(" ")
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum FlowQueueState {
    Idle,
    Running,
    CoolingDown,
    PausedNeedsHuman,
    Completed,
    Failed,
}

impl FlowQueueState {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Idle => "idle",
            Self::Running => "running",
            Self::CoolingDown => "cooling_down",
            Self::PausedNeedsHuman => "paused_needs_human",
            Self::Completed => "completed",
            Self::Failed => "failed",
        }
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ShotStageStatus {
    Pending,
    AwaitingApproval,
    Submitted,
    Succeeded,
    Failed,
    Skipped,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FlowShotJobRecord {
    pub shot_id: String,
    pub image_status: ShotStageStatus,
    pub video_status: ShotStageStatus,
    pub image_attempts: u32,
    pub video_attempts: u32,
    #[serde(default)]
    pub candidate_rel_paths: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub approved_frame_rel_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub clip_rel_path: Option<String>,
    #[serde(default)]
    pub in_project_asset_ids: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_rpc_batch_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_error: Option<String>,
    pub updated_at_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FlowJobsLedger {
    pub schema_version: String,
    pub project_id: String,
    pub title: String,
    pub project_dir_name: String,
    pub queue_state: FlowQueueState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_stage: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub current_shot_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pause_reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pause_detail: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub final_video_rel_path: Option<String>,
    #[serde(default)]
    pub auto_advance_videos: bool,
    pub created_at_ms: u64,
    pub updated_at_ms: u64,
    pub shots: Vec<FlowShotJobRecord>,
}

impl FlowJobsLedger {
    pub fn new_from_manifest(project_dir_name: &str, manifest: &FlowManifest) -> Self {
        let ts = now_ms();
        let shots = manifest
            .shots
            .iter()
            .map(|s| FlowShotJobRecord {
                shot_id: s.shot_id.clone(),
                image_status: ShotStageStatus::Pending,
                video_status: ShotStageStatus::AwaitingApproval,
                image_attempts: 0,
                video_attempts: 0,
                candidate_rel_paths: Vec::new(),
                approved_frame_rel_path: None,
                clip_rel_path: None,
                in_project_asset_ids: Vec::new(),
                last_rpc_batch_id: None,
                last_error: None,
                updated_at_ms: ts,
            })
            .collect();

        Self {
            schema_version: FLOW_JOBS_SCHEMA_VERSION.to_string(),
            project_id: manifest.project_id.clone(),
            title: manifest.title.clone(),
            project_dir_name: project_dir_name.to_string(),
            queue_state: FlowQueueState::Idle,
            active_stage: None,
            current_shot_id: None,
            pause_reason: None,
            pause_detail: None,
            final_video_rel_path: None,
            auto_advance_videos: false,
            created_at_ms: ts,
            updated_at_ms: ts,
            shots,
        }
    }

    pub fn shot_mut(&mut self, shot_id: &str) -> Option<&mut FlowShotJobRecord> {
        self.shots.iter_mut().find(|s| s.shot_id == shot_id)
    }
}

pub fn write_json_atomic<T: Serialize>(target_path: &Path, value: &T) -> HostResult<()> {
    if let Some(parent) = target_path.parent() {
        fs::create_dir_all(parent).map_err(|e| {
            HostError::unknown_outcome(format!(
                "Failed creating parent directory '{}': {e}",
                parent.display()
            ))
        })?;
    }
    let serialized = serde_json::to_vec_pretty(value).map_err(|e| {
        HostError::invalid_protocol(format!(
            "Failed serializing JSON for '{}': {e}",
            target_path.display()
        ))
    })?;
    let tmp_name = format!(
        ".{}.tmp-{}",
        target_path
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("flow.json"),
        Uuid::new_v4()
    );
    let tmp_path = target_path.with_file_name(tmp_name);
    fs::write(&tmp_path, &serialized).map_err(|e| {
        HostError::unknown_outcome(format!(
            "Failed writing temp file '{}': {e}",
            tmp_path.display()
        ))
    })?;
    fs::rename(&tmp_path, target_path).map_err(|e| {
        let _ = fs::remove_file(&tmp_path);
        HostError::unknown_outcome(format!(
            "Failed atomically renaming '{}' -> '{}': {e}",
            tmp_path.display(),
            target_path.display()
        ))
    })?;
    Ok(())
}

pub fn load_manifest_from_dir(project_dir: &Path) -> HostResult<FlowManifest> {
    let manifest_path = project_dir.join("manifest.json");
    let raw = fs::read_to_string(&manifest_path).map_err(|e| {
        HostError::invalid_path(format!(
            "Cannot read Flow manifest '{}': {e}",
            manifest_path.display()
        ))
    })?;
    let manifest: FlowManifest = serde_json::from_str(&raw).map_err(|e| {
        HostError::invalid_args(format!(
            "Invalid JSON in Flow manifest '{}': {e}",
            manifest_path.display()
        ))
    })?;
    manifest.validate()?;
    Ok(manifest)
}

pub fn load_or_init_jobs_ledger(
    project_dir: &Path,
    manifest: &FlowManifest,
) -> HostResult<FlowJobsLedger> {
    let project_dir_name = project_dir
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or(&manifest.project_id);
    let jobs_path = project_dir.join("jobs.json");
    let mut ledger = if jobs_path.is_file() {
        let raw = fs::read_to_string(&jobs_path).map_err(|e| {
            HostError::unknown_outcome(format!("Failed reading '{}': {e}", jobs_path.display()))
        })?;
        serde_json::from_str::<FlowJobsLedger>(&raw).map_err(|e| {
            HostError::invalid_protocol(format!("Corrupted jobs.json '{}': {e}", jobs_path.display()))
        })?
    } else {
        FlowJobsLedger::new_from_manifest(project_dir_name, manifest)
    };

    // Ensure any newly added manifest shots are present in `ledger.shots` in manifest order
    let mut existing_by_id: HashMap<String, FlowShotJobRecord> = ledger
        .shots
        .drain(..)
        .map(|s| (s.shot_id.clone(), s))
        .collect();
    let ts = now_ms();
    for shot in &manifest.shots {
        let rec = existing_by_id
            .remove(&shot.shot_id)
            .unwrap_or_else(|| FlowShotJobRecord {
                shot_id: shot.shot_id.clone(),
                image_status: ShotStageStatus::Pending,
                video_status: ShotStageStatus::AwaitingApproval,
                image_attempts: 0,
                video_attempts: 0,
                candidate_rel_paths: Vec::new(),
                approved_frame_rel_path: None,
                clip_rel_path: None,
                in_project_asset_ids: Vec::new(),
                last_rpc_batch_id: None,
                last_error: None,
                updated_at_ms: ts,
            });
        ledger.shots.push(rec);
    }

    reconcile_ledger_with_disk(project_dir, manifest, &mut ledger);
    write_json_atomic(&jobs_path, &ledger)?;
    Ok(ledger)
}

fn is_non_empty_file(path: &Path) -> bool {
    fs::metadata(path)
        .map(|m| m.is_file() && m.len() > 0)
        .unwrap_or(false)
}

fn find_approved_frame(approved_dir: &Path, shot_id: &str) -> Option<String> {
    for ext in ["png", "webp", "jpg", "jpeg"] {
        let filename = format!("{shot_id}.{ext}");
        if is_non_empty_file(&approved_dir.join(&filename)) {
            return Some(format!("{SUBDIR_APPROVED}/{filename}"));
        }
    }
    None
}

fn find_candidate_frames(candidates_dir: &Path, shot_id: &str) -> Vec<String> {
    let Ok(entries) = fs::read_dir(candidates_dir) else {
        return Vec::new();
    };
    let prefix = format!("{shot_id}_v");
    let mut found: Vec<String> = entries
        .flatten()
        .filter_map(|e| {
            let path = e.path();
            if !is_non_empty_file(&path) {
                return None;
            }
            let name = e.file_name().to_string_lossy().into_owned();
            let lower = name.to_ascii_lowercase();
            let is_img = lower.ends_with(".png")
                || lower.ends_with(".webp")
                || lower.ends_with(".jpg")
                || lower.ends_with(".jpeg");
            if is_img && name.starts_with(&prefix) {
                Some(format!("{SUBDIR_CANDIDATES}/{name}"))
            } else {
                None
            }
        })
        .collect();
    found.sort();
    found
}

/**
 * Reconciles `jobs.json` with actual files in `01_candidates/`, `02_approved/`, `03_clips/`, and `05_final/`.
 * Guarantees crash/refresh recovery never re-runs or double-bills shots that already landed on disk.
 */
pub fn reconcile_ledger_with_disk(
    project_dir: &Path,
    manifest: &FlowManifest,
    ledger: &mut FlowJobsLedger,
) -> bool {
    let mut changed = false;
    let ts = now_ms();
    let candidates_dir = project_dir.join(SUBDIR_CANDIDATES);
    let approved_dir = project_dir.join(SUBDIR_APPROVED);
    let clips_dir = project_dir.join(SUBDIR_CLIPS);
    let final_dir = project_dir.join(SUBDIR_FINAL);
    let expected_candidates = manifest.defaults.candidates_per_shot as usize;

    for rec in &mut ledger.shots {
        // 1. Reconcile Stage 1 candidates (`01_candidates/{shot_id}_v*.png`)
        let disk_candidates = find_candidate_frames(&candidates_dir, &rec.shot_id);
        if disk_candidates != rec.candidate_rel_paths {
            rec.candidate_rel_paths = disk_candidates;
            rec.updated_at_ms = ts;
            changed = true;
        }
        if rec.candidate_rel_paths.len() >= expected_candidates
            && rec.image_status != ShotStageStatus::Succeeded
        {
            rec.image_status = ShotStageStatus::Succeeded;
            rec.updated_at_ms = ts;
            changed = true;
        }

        // 2. Reconcile Stage 2 approved start frame (`02_approved/{shot_id}.png`)
        let disk_approved = find_approved_frame(&approved_dir, &rec.shot_id);
        if disk_approved != rec.approved_frame_rel_path {
            rec.approved_frame_rel_path = disk_approved;
            rec.updated_at_ms = ts;
            changed = true;
        }
        if rec.approved_frame_rel_path.is_some()
            && rec.video_status == ShotStageStatus::AwaitingApproval
        {
            rec.video_status = ShotStageStatus::Pending;
            rec.updated_at_ms = ts;
            changed = true;
        } else if rec.approved_frame_rel_path.is_none()
            && rec.video_status == ShotStageStatus::Pending
        {
            rec.video_status = ShotStageStatus::AwaitingApproval;
            rec.updated_at_ms = ts;
            changed = true;
        }

        // 3. Reconcile Stage 2 rendered video clip (`03_clips/{shot_id}.mp4`)
        let clip_filename = format!("{}.mp4", rec.shot_id);
        let clip_abs = clips_dir.join(&clip_filename);
        if is_non_empty_file(&clip_abs) {
            let rel = Some(format!("{SUBDIR_CLIPS}/{clip_filename}"));
            if rec.clip_rel_path != rel || rec.video_status != ShotStageStatus::Succeeded {
                rec.clip_rel_path = rel;
                rec.video_status = ShotStageStatus::Succeeded;
                rec.last_error = None;
                rec.updated_at_ms = ts;
                changed = true;
            }
        } else if rec.clip_rel_path.is_some() && rec.video_status == ShotStageStatus::Succeeded {
            // Clip was removed from disk manually -> reset to Pending/AwaitingApproval so user can regenerate
            rec.clip_rel_path = None;
            rec.video_status = if rec.approved_frame_rel_path.is_some() {
                ShotStageStatus::Pending
            } else {
                ShotStageStatus::AwaitingApproval
            };
            rec.updated_at_ms = ts;
            changed = true;
        }
    }

    // 4. Reconcile Stage 3 final MP4 (`05_final/*.mp4`)
    if let Ok(entries) = fs::read_dir(&final_dir) {
        let mut mp4s: Vec<String> = entries
            .flatten()
            .filter_map(|e| {
                let p = e.path();
                if !is_non_empty_file(&p) {
                    return None;
                }
                let name = e.file_name().to_string_lossy().into_owned();
                if name.to_ascii_lowercase().ends_with(".mp4") {
                    Some(format!("{SUBDIR_FINAL}/{name}"))
                } else {
                    None
                }
            })
            .collect();
        mp4s.sort();
        let latest = mp4s.into_iter().next();
        if latest != ledger.final_video_rel_path {
            ledger.final_video_rel_path = latest;
            changed = true;
        }
    }

    if changed {
        ledger.updated_at_ms = ts;
    }
    changed
}

/**
 * Initializes the 5-layer standard project directory under `flow_studio_root`,
 * validates and atomically writes `manifest.json` and `jobs.json`.
 */
pub fn init_flow_project_on_disk(
    flow_studio_root: &Path,
    project_dir_name: Option<&str>,
    manifest: &FlowManifest,
    overwrite_manifest: bool,
) -> HostResult<(PathBuf, FlowJobsLedger)> {
    manifest.validate()?;
    let dir_name = project_dir_name
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&manifest.project_id);
    if !is_safe_single_segment(dir_name) {
        return Err(HostError::invalid_path(format!(
            "Invalid Flow project directory name '{dir_name}'"
        )));
    }

    fs::create_dir_all(flow_studio_root.join("_assets")).map_err(|e| {
        HostError::unknown_outcome(format!(
            "Failed creating FlowStudio/_assets directory: {e}"
        ))
    })?;

    let project_dir = flow_studio_root.join(dir_name);
    for sub in FLOW_PROJECT_SUBDIRS {
        fs::create_dir_all(project_dir.join(sub)).map_err(|e| {
            HostError::unknown_outcome(format!(
                "Failed creating Flow project subdirectory '{sub}': {e}"
            ))
        })?;
    }

    let manifest_path = project_dir.join("manifest.json");
    if manifest_path.exists() && !overwrite_manifest {
        return Err(HostError::patch_conflict(format!(
            "Flow manifest already exists at '{}' (pass overwriteManifest: true to replace)",
            manifest_path.display()
        )));
    }
    write_json_atomic(&manifest_path, manifest)?;

    let ledger = load_or_init_jobs_ledger(&project_dir, manifest)?;
    Ok((project_dir, ledger))
}
