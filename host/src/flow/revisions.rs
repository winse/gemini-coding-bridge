//! Content identity for the three independent parts of a shot. Never use file
//! timestamps: replacing a frame under the same name must invalidate the clip.
use super::manifest::{
    FlowJobsLedger, FlowManifest, FlowShotDef, FlowShotJobRecord, ShotStageStatus,
};
use super::orchestrator::resolve_safe_character_ref_path;
use crate::filesystem::compute_sha256_prefixed;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::path::Path;

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FlowBudget {
    pub image_requests: u32,
    pub candidates_per_shot: u8,
    pub video_requests: u32,
}

impl FlowJobsLedger {
    pub fn usage(&self) -> (u64, u64) {
        self.shots
            .iter()
            .chain(&self.retired_shots)
            .fold((0, 0), |(images, videos), s| {
                (
                    images + u64::from(s.image_attempts),
                    videos + u64::from(s.video_attempts),
                )
            })
    }

    pub fn budget_usage(&self) -> Value {
        let (images, videos) = self.usage();
        json!({"imageRequests":images,"videoRequests":videos,"chargedCredits":null})
    }

    pub fn budget_block(&self, stage: &str, shots: usize, candidates: u8) -> Option<&'static str> {
        if shots == 0 {
            return None;
        }
        let Some(limit) = self.budget else {
            return Some("BUDGET_REQUIRED");
        };
        let (images, videos) = self.usage();
        let allowed = if stage == "images" {
            candidates <= limit.candidates_per_shot
                && images + shots as u64 <= limit.image_requests.into()
        } else {
            videos + shots as u64 <= limit.video_requests.into()
        };
        (!allowed).then_some("BUDGET_EXCEEDED")
    }
}

#[derive(Debug, Default, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ShotInputs {
    pub image: String,
    pub video: String,
    pub post: String,
}

fn digest(value: Value) -> String {
    compute_sha256_prefixed(value.to_string().as_bytes())
}

fn file_hash(path: &Path) -> Option<String> {
    if !std::fs::symlink_metadata(path).is_ok_and(|entry| entry.is_file()) {
        return None;
    }
    let mut file = std::fs::File::open(path).ok()?;
    let mut hash = Sha256::new();
    std::io::copy(&mut file, &mut hash).ok()?;
    Some(hex::encode(hash.finalize()))
}

impl ShotInputs {
    pub fn capture(
        dir: &Path,
        m: &FlowManifest,
        shot: &FlowShotDef,
        rec: &FlowShotJobRecord,
    ) -> Self {
        let refs: Vec<_> = m
            .characters
            .iter()
            .filter(|c| shot.character_refs.contains(&c.id))
            .map(|c| {
                (
                    &c.id,
                    &c.ref_path,
                    resolve_safe_character_ref_path(dir, &c.id, &c.ref_path)
                        .ok()
                        .and_then(|path| file_hash(&path)),
                )
            })
            .collect();
        let frame = rec
            .approved_frame_rel_path
            .as_ref()
            .and_then(|rel| file_hash(&dir.join(rel)));
        let audio = file_hash(&dir.join(format!("04_audio_sub/{}_custom.wav", shot.shot_id)));
        let image = digest(json!([
            m.project_id,
            shot.shot_id,
            m.compose_image_prompt(shot),
            refs,
            m.defaults.aspect_ratio,
            m.defaults.image_model,
            m.defaults.candidates_per_shot
        ]));
        let video = digest(json!([
            image,
            m.compose_video_prompt(shot),
            m.defaults.video_model,
            frame
        ]));
        let post = digest(json!([
            video,
            shot.line_cn,
            shot.pinyin_tokens,
            shot.target_duration_sec,
            audio
        ]));
        Self { image, video, post }
    }
}

impl FlowShotJobRecord {
    pub fn reconcile_inputs(&mut self, dir: &Path, m: &FlowManifest, shot: &FlowShotDef) -> bool {
        use ShotStageStatus::{Stale, Submitted, Succeeded};
        let current = ShotInputs::capture(dir, m, shot, self);
        // Files imported into a new project acquire a baseline. A later
        // manifest edit cannot re-label those files as fresh.
        let saved = self.inputs.get_or_insert_with(|| current.clone());
        let mut changed = false;
        for (status, old, new) in [
            (&mut self.image_status, &mut saved.image, &current.image),
            (&mut self.video_status, &mut saved.video, &current.video),
        ] {
            if matches!(*status, Succeeded | Stale) {
                let next = if old == new { Succeeded } else { Stale };
                changed |= *status != next;
                *status = next;
            } else if *status != Submitted && old != new {
                old.clone_from(new);
                changed = true;
            }
        }
        self.post_outdated = saved.post != current.post;
        changed
    }
}
