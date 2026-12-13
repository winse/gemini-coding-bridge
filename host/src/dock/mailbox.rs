use serde::{Deserialize, Serialize};
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

pub const MAILBOX_DIR_NAME: &str = ".gcb-task";
pub const DONE_SENTINEL: &str = "DONE";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskMailboxMeta {
    pub task_id: String,
    pub conv_id: String,
    pub caller_agent: String,
    pub workspace_root: String,
    pub effective_root: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub worktree_path: Option<String>,
    pub target: String,
    pub created_at_ms: u64,
}

#[derive(Debug, Clone)]
pub struct TaskMailbox {
    pub task_id: String,
    pub round_num: u32,
    pub dir: PathBuf,
    pub brief_path: PathBuf,
    pub result_path: PathBuf,
    pub brief_rel_path: String,
    pub result_rel_path: String,
    pub meta_path: PathBuf,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MailboxPollState {
    Pending,
    InProgress { partial_text: String },
    Completed { final_text: String },
}

impl TaskMailbox {
    /// Initializes `<effective_root>/.gcb-task/<task_id>/` and writes `<effective_root>/.gcb-task/.gitignore` (`*\n`).
    pub fn create(
        effective_root: &Path,
        workspace_root: &Path,
        worktree_path: Option<&Path>,
        task_id: Option<String>,
        conv_id: &str,
        caller_agent: &str,
        target: &str,
        brief_markdown: &str,
    ) -> io::Result<Self> {
        let base_dir = effective_root.join(MAILBOX_DIR_NAME);
        fs::create_dir_all(&base_dir)?;

        let gitignore_path = base_dir.join(".gitignore");
        if !gitignore_path.exists() {
            fs::write(&gitignore_path, "*\n")?;
        }

        let now_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as u64;
        let id = task_id.unwrap_or_else(|| format!("t-{now_ms}-{}", std::process::id()));

        let task_dir = base_dir.join(&id);
        fs::create_dir_all(&task_dir)?;

        let brief_path = task_dir.join("brief.md");
        let result_path = task_dir.join("result.md");
        let meta_path = task_dir.join("meta.json");

        fs::write(&brief_path, brief_markdown)?;

        let meta = TaskMailboxMeta {
            task_id: id.clone(),
            conv_id: conv_id.to_string(),
            caller_agent: caller_agent.to_string(),
            workspace_root: workspace_root.to_string_lossy().into_owned(),
            effective_root: effective_root.to_string_lossy().into_owned(),
            worktree_path: worktree_path.map(|p| p.to_string_lossy().into_owned()),
            target: target.to_string(),
            created_at_ms: now_ms,
        };
        let meta_bytes = serde_json::to_vec_pretty(&meta)
            .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))?;
        fs::write(&meta_path, meta_bytes)?;

        let brief_rel_path = format!("{MAILBOX_DIR_NAME}/{id}/brief.md");
        let result_rel_path = format!("{MAILBOX_DIR_NAME}/{id}/result.md");

        Ok(Self {
            task_id: id,
            round_num: 1,
            dir: task_dir,
            brief_path,
            result_path,
            brief_rel_path,
            result_rel_path,
            meta_path,
        })
    }

    /// Creates a follow-up round mailbox (`brief-rN.md` & `result-rN.md`) inside the existing task directory.
    pub fn create_followup_round(
        effective_root: &Path,
        task_id: &str,
        round_num: u32,
        followup_markdown: &str,
    ) -> io::Result<Self> {
        let base_dir = effective_root.join(MAILBOX_DIR_NAME);
        fs::create_dir_all(&base_dir)?;
        let gitignore_path = base_dir.join(".gitignore");
        if !gitignore_path.exists() {
            fs::write(&gitignore_path, "*\n")?;
        }

        let task_dir = base_dir.join(task_id);
        fs::create_dir_all(&task_dir)?;

        let brief_name = format!("brief-r{round_num}.md");
        let result_name = format!("result-r{round_num}.md");
        let brief_path = task_dir.join(&brief_name);
        let result_path = task_dir.join(&result_name);
        let meta_path = task_dir.join("meta.json");

        fs::write(&brief_path, followup_markdown)?;

        Ok(Self {
            task_id: task_id.to_string(),
            round_num,
            dir: task_dir,
            brief_path,
            result_path,
            brief_rel_path: format!("{MAILBOX_DIR_NAME}/{task_id}/{brief_name}"),
            result_rel_path: format!("{MAILBOX_DIR_NAME}/{task_id}/{result_name}"),
            meta_path,
        })
    }

    /// Short trigger prompt (<= 300 chars) injected into Gemini Web / AI Studio composer.
    pub fn build_short_trigger_prompt(&self, effective_root: &Path) -> String {
        format!(
            "你正在作为本地工程子代理执行独立任务（工作目录：{}）。\n请先读取 {} 并按要求完成所有步骤（使用本地工具读写代码与运行验证命令）。\n将最终结果、修改文件清单与验证输出写入 {}，全部完成后在最后一行单独写 DONE。",
            effective_root.display(),
            self.brief_rel_path,
            self.result_rel_path
        )
    }

    /// Checks whether `result.md` (or `result-rN.md`) has converged with a trailing `DONE` line.
    pub fn check_status(&self) -> io::Result<MailboxPollState> {
        if !self.result_path.exists() {
            return Ok(MailboxPollState::Pending);
        }
        let raw = fs::read_to_string(&self.result_path)?;
        if let Some(stripped) = strip_trailing_done_line(&raw) {
            return Ok(MailboxPollState::Completed {
                final_text: stripped,
            });
        }
        Ok(MailboxPollState::InProgress { partial_text: raw })
    }

    /// Dual-safety fallback: when the extension reports AgentRuntime reached terminal state (`completed`),
    /// but the model forgot to write `result.md` or omitted `DONE`, automatically seals `result.md`
    /// combining any partial text / final prose reply and modified file list.
    pub fn finalize_from_agent_turn(
        &self,
        fallback_reply: &str,
        changed_files: &[String],
    ) -> io::Result<String> {
        match self.check_status()? {
            MailboxPollState::Completed { final_text } => Ok(final_text),
            MailboxPollState::InProgress { partial_text } if !partial_text.trim().is_empty() => {
                let body = append_changed_files_if_missing(partial_text.trim_end(), changed_files);
                let merged = format!("{body}\n{DONE_SENTINEL}\n");
                fs::write(&self.result_path, &merged)?;
                Ok(body)
            }
            _ => {
                let base_reply = if fallback_reply.trim().is_empty() {
                    "(子代理已完成工具循环，未生成额外摘要文本)"
                } else {
                    fallback_reply.trim()
                };
                let body = append_changed_files_if_missing(base_reply, changed_files);
                let persisted = format!("{body}\n{DONE_SENTINEL}\n");
                fs::write(&self.result_path, persisted)?;
                Ok(body)
            }
        }
    }
}

fn append_changed_files_if_missing(body: &str, changed_files: &[String]) -> String {
    if changed_files.is_empty() {
        return body.to_string();
    }
    let already_mentions_all = changed_files.iter().all(|f| body.contains(f.as_str()));
    if already_mentions_all {
        return body.to_string();
    }
    let mut out = body.to_string();
    out.push_str("\n\n### Changed Files\n");
    for f in changed_files {
        out.push_str(&format!("- `{f}`\n"));
    }
    out.trim_end().to_string()
}

pub fn strip_trailing_done_line(content: &str) -> Option<String> {
    let lines: Vec<&str> = content.lines().collect();
    let last_non_empty_idx = lines.iter().rposition(|line| !line.trim().is_empty())?;
    if lines[last_non_empty_idx].trim() == DONE_SENTINEL {
        let body = lines[..last_non_empty_idx].join("\n").trim_end().to_string();
        Some(body)
    } else {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn mailbox_gitignore_done_and_fallback_seal() {
        let root = tempdir().unwrap();
        let mb = TaskMailbox::create(
            root.path(),
            root.path(),
            None,
            Some("t-unit-01".to_string()),
            "conv_01",
            "cursor",
            "gemini-web",
            "# Goal\nAdd unit test",
        )
        .unwrap();

        assert_eq!(
            fs::read_to_string(root.path().join(".gcb-task/.gitignore")).unwrap(),
            "*\n"
        );
        assert_eq!(mb.check_status().unwrap(), MailboxPollState::Pending);

        fs::write(&mb.result_path, "Working on step 1...\n").unwrap();
        assert!(matches!(
            mb.check_status().unwrap(),
            MailboxPollState::InProgress { .. }
        ));

        fs::write(&mb.result_path, "Step 1 ok\nStep 2 ok\nDONE\n\n").unwrap();
        assert_eq!(
            mb.check_status().unwrap(),
            MailboxPollState::Completed {
                final_text: "Step 1 ok\nStep 2 ok".to_string()
            }
        );

        // Followup round fallback seal when model omitted result-r2.md
        let mb2 = TaskMailbox::create_followup_round(
            root.path(),
            "t-unit-01",
            2,
            "Please also update docs",
        )
        .unwrap();
        let sealed = mb2
            .finalize_from_agent_turn("Updated README as requested.", &["README.md".to_string()])
            .unwrap();
        assert!(sealed.contains("Updated README as requested."));
        assert!(sealed.contains("README.md"));
        assert!(matches!(
            mb2.check_status().unwrap(),
            MailboxPollState::Completed { .. }
        ));
    }
}
