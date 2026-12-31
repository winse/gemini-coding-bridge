use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Mutex};
use tokio::sync::broadcast;

use crate::workspace::now_ms;

const MAX_BUFFERED_EVENTS_PER_TASK: usize = 256;
const BROADCAST_CAPACITY: usize = 256;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum DockStreamEvent {
    SessionStarted {
        task_id: String,
        conv_id: String,
        session_id: String,
        workspace_root: String,
        effective_root: String,
        target: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        model: Option<String>,
        mode: String,
        timestamp_ms: u64,
    },
    StageChanged {
        task_id: String,
        conv_id: String,
        stage: String,
        round: u32,
        #[serde(skip_serializing_if = "Option::is_none")]
        platform: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        tab_id: Option<i64>,
        #[serde(skip_serializing_if = "Option::is_none")]
        thinking_summary: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        queue_wait_ms: Option<u64>,
        timestamp_ms: u64,
    },
    ThinkingDelta {
        task_id: String,
        conv_id: String,
        summary: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        delta: Option<String>,
        timestamp_ms: u64,
    },
    TextDelta {
        task_id: String,
        conv_id: String,
        delta: String,
        timestamp_ms: u64,
    },
    ToolStart {
        task_id: String,
        conv_id: String,
        operation_id: String,
        tool: String,
        summary: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        args_preview: Option<Value>,
        timestamp_ms: u64,
    },
    ToolEnd {
        task_id: String,
        conv_id: String,
        operation_id: String,
        tool: String,
        ok: bool,
        duration_ms: u64,
        summary: String,
        timestamp_ms: u64,
    },
    FileChanged {
        task_id: String,
        conv_id: String,
        path: String,
        action: String,
        timestamp_ms: u64,
    },
    NeedsApproval {
        task_id: String,
        conv_id: String,
        kind: String,
        reason: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        recovery_hint: Option<String>,
        timestamp_ms: u64,
    },
    Completed {
        task_id: String,
        conv_id: String,
        final_reply: String,
        changed_files: Vec<String>,
        result_path: String,
        elapsed_sec: f64,
        timestamp_ms: u64,
    },
    Error {
        task_id: String,
        conv_id: String,
        code: String,
        message: String,
        retryable: bool,
        timestamp_ms: u64,
    },
    Cancelled {
        task_id: String,
        conv_id: String,
        reason: String,
        timestamp_ms: u64,
    },
}

impl DockStreamEvent {
    pub fn task_id(&self) -> &str {
        match self {
            Self::SessionStarted { task_id, .. }
            | Self::StageChanged { task_id, .. }
            | Self::ThinkingDelta { task_id, .. }
            | Self::TextDelta { task_id, .. }
            | Self::ToolStart { task_id, .. }
            | Self::ToolEnd { task_id, .. }
            | Self::FileChanged { task_id, .. }
            | Self::NeedsApproval { task_id, .. }
            | Self::Completed { task_id, .. }
            | Self::Error { task_id, .. }
            | Self::Cancelled { task_id, .. } => task_id,
        }
    }

    pub fn event_name(&self) -> &'static str {
        match self {
            Self::SessionStarted { .. } => "session_started",
            Self::StageChanged { .. } => "stage_changed",
            Self::ThinkingDelta { .. } => "thinking_delta",
            Self::TextDelta { .. } => "text_delta",
            Self::ToolStart { .. } => "tool_start",
            Self::ToolEnd { .. } => "tool_end",
            Self::FileChanged { .. } => "file_changed",
            Self::NeedsApproval { .. } => "needs_approval",
            Self::Completed { .. } => "completed",
            Self::Error { .. } => "error",
            Self::Cancelled { .. } => "cancelled",
        }
    }

    pub fn is_terminal(&self) -> bool {
        matches!(
            self,
            Self::Completed { .. }
                | Self::Error { .. }
                | Self::Cancelled { .. }
                | Self::NeedsApproval { .. }
        )
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SequencedDockEvent {
    pub seq: u64,
    #[serde(flatten)]
    pub event: DockStreamEvent,
}

struct TaskChannel {
    next_seq: u64,
    history: VecDeque<SequencedDockEvent>,
    sender: broadcast::Sender<SequencedDockEvent>,
    updated_at_ms: u64,
}

#[derive(Clone)]
pub struct DockEventBus {
    channels: Arc<Mutex<HashMap<String, TaskChannel>>>,
}

impl DockEventBus {
    pub fn new() -> Self {
        Self {
            channels: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    pub fn publish(&self, event: DockStreamEvent) -> SequencedDockEvent {
        let task_id = event.task_id().to_string();
        let mut guard = self.channels.lock().unwrap();
        if guard.len() > 128 && !guard.contains_key(&task_id) {
            let mut entries: Vec<(String, u64)> = guard
                .iter()
                .map(|(k, v)| (k.clone(), v.updated_at_ms))
                .collect();
            entries.sort_by_key(|(_, ts)| *ts);
            for (old_key, _) in entries.into_iter().take(32) {
                guard.remove(&old_key);
            }
        }
        let ch = guard.entry(task_id).or_insert_with(|| {
            let (tx, _) = broadcast::channel(BROADCAST_CAPACITY);
            TaskChannel {
                next_seq: 1,
                history: VecDeque::with_capacity(MAX_BUFFERED_EVENTS_PER_TASK),
                sender: tx,
                updated_at_ms: now_ms(),
            }
        });
        let seq = ch.next_seq;
        ch.next_seq += 1;
        ch.updated_at_ms = now_ms();
        let wrapped = SequencedDockEvent { seq, event };
        ch.history.push_back(wrapped.clone());
        while ch.history.len() > MAX_BUFFERED_EVENTS_PER_TASK {
            ch.history.pop_front();
        }
        let _ = ch.sender.send(wrapped.clone());
        wrapped
    }

    pub fn current_seq(&self, task_id: &str) -> u64 {
        let guard = self.channels.lock().unwrap();
        guard
            .get(task_id)
            .map(|c| c.next_seq.saturating_sub(1))
            .unwrap_or(0)
    }

    pub fn subscribe(
        &self,
        task_id: &str,
        after_seq: u64,
    ) -> (Vec<SequencedDockEvent>, broadcast::Receiver<SequencedDockEvent>) {
        let mut guard = self.channels.lock().unwrap();
        let ch = guard.entry(task_id.to_string()).or_insert_with(|| {
            let (tx, _) = broadcast::channel(BROADCAST_CAPACITY);
            TaskChannel {
                next_seq: 1,
                history: VecDeque::with_capacity(MAX_BUFFERED_EVENTS_PER_TASK),
                sender: tx,
                updated_at_ms: now_ms(),
            }
        });
        let backlog: Vec<SequencedDockEvent> = ch
            .history
            .iter()
            .filter(|e| e.seq > after_seq)
            .cloned()
            .collect();
        let rx = ch.sender.subscribe();
        (backlog, rx)
    }
}

impl Default for DockEventBus {
    fn default() -> Self {
        Self::new()
    }
}
