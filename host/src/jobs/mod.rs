use crate::error::{HostError, HostResult};
use crate::filesystem::safe_path::resolve_workspace_path;
use crate::policy::redact_secrets;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::path::Path;
use std::process::Stdio;
use std::sync::{Arc, RwLock as StdRwLock};
use std::time::{Duration, Instant};
use tokio::io::AsyncReadExt;
use tokio::process::Command;
use tokio::sync::{Mutex, Notify};
use uuid::Uuid;

pub const JOB_RING_BUFFER_MAX_BYTES: usize = 4 * 1024 * 1024; // 4 MiB per SPEC 8.2
pub const SHELL_RETURN_BUDGET_BYTES: usize = 12 * 1024; // 12 KiB per SPEC 11.3
pub const DEFAULT_COMMAND_TIMEOUT_MS: u64 = 120_000; // 120s per SPEC 8.2
pub const DEFAULT_UI_WAIT_THRESHOLD_MS: u64 = 10_000; // 10s per SPEC 8.2
pub const MAX_CONCURRENT_JOBS_PER_WORKSPACE: usize = 4; // V3 parallel subagents + background job cap

const ALLOWED_ENV_KEYS: &[&str] = &[
    "PATH",
    "PATHEXT",
    "SYSTEMROOT",
    "SYSTEMDRIVE",
    "WINDIR",
    "COMSPEC",
    "TEMP",
    "TMP",
    "TMPDIR",
    "HOME",
    "USERPROFILE",
    "APPDATA",
    "LOCALAPPDATA",
    "PROGRAMFILES",
    "PROGRAMFILES(X86)",
    "JAVA_HOME",
    "MAVEN_HOME",
    "M2_HOME",
    "GRADLE_HOME",
    "FLUTTER_ROOT",
    "FLUTTER_HOME",
    "PUB_CACHE",
    "DART_SDK",
    "CARGO_HOME",
    "RUSTUP_HOME",
    "GOPATH",
    "GOROOT",
    "NVM_BIN",
    "PNPM_HOME",
    "LANG",
    "LC_ALL",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum JobStatus {
    Running,
    Exited,
    Failed,
}

struct BoundedRingBuffer {
    max_bytes: usize,
    base_offset: usize,
    total_written: usize,
    buf: VecDeque<u8>,
}

impl BoundedRingBuffer {
    fn new(max_bytes: usize) -> Self {
        Self {
            max_bytes,
            base_offset: 0,
            total_written: 0,
            buf: VecDeque::new(),
        }
    }

    fn push_bytes(&mut self, chunk: &[u8]) {
        for &b in chunk {
            if self.buf.len() == self.max_bytes {
                self.buf.pop_front();
                self.base_offset += 1;
            }
            self.buf.push_back(b);
            self.total_written += 1;
        }
    }

    fn read_from_cursor(&self, cursor: usize, max_len: usize) -> (Vec<u8>, usize, bool) {
        let dropped = cursor < self.base_offset;
        let effective_start = cursor.max(self.base_offset);
        if effective_start >= self.total_written {
            return (Vec::new(), self.total_written, dropped);
        }
        let rel_start = effective_start - self.base_offset;
        let available = self.buf.len().saturating_sub(rel_start);
        let take_len = available.min(max_len);
        let bytes: Vec<u8> = self
            .buf
            .iter()
            .skip(rel_start)
            .take(take_len)
            .copied()
            .collect();
        let next_cursor = effective_start + take_len;
        (bytes, next_cursor, dropped)
    }

    fn snapshot_all(&self) -> (Vec<u8>, bool) {
        let bytes: Vec<u8> = self.buf.iter().copied().collect();
        (bytes, self.base_offset > 0)
    }
}

struct JobSharedState {
    status: JobStatus,
    exit_code: Option<i32>,
    timed_out: bool,
    stopped_by_user: bool,
    stdout_ring: BoundedRingBuffer,
    stderr_ring: BoundedRingBuffer,
    started_at: Instant,
    finished_at: Option<Instant>,
    pid: Option<u32>,
    #[cfg(windows)]
    win_job: Option<WinJobHandle>,
}

#[derive(Clone)]
struct ManagedJob {
    job_id: String,
    session_id: String,
    workspace_id: String,
    command_label: String,
    state: Arc<Mutex<JobSharedState>>,
    notify: Arc<Notify>,
}

pub struct JobManager {
    jobs: StdRwLock<HashMap<String, ManagedJob>>,
}

impl Default for JobManager {
    fn default() -> Self {
        Self::new()
    }
}

#[derive(Debug, Clone)]
pub struct ValidatedCommandSpec {
    pub label: String,
    pub cwd_rel: String,
    pub timeout_ms: u64,
    pub wait_ms: u64,
    pub mode: CommandLaunchMode,
}

#[derive(Debug, Clone)]
pub enum CommandLaunchMode {
    Program { program: String, args: Vec<String> },
    Script { shell: String, script: String },
}

pub fn parse_and_validate_command(
    canonical_root: &Path,
    args: &Value,
    default_wait_ms: u64,
) -> HostResult<ValidatedCommandSpec> {
    let raw_cwd = args.get("cwd").and_then(|v| v.as_str()).unwrap_or(".");
    let resolved_cwd = resolve_workspace_path(canonical_root, raw_cwd, true, false, false)?;
    if !resolved_cwd.absolute.exists() || !resolved_cwd.absolute.is_dir() {
        return Err(HostError::invalid_path(format!(
            "Working directory '{}' does not exist",
            resolved_cwd.relative
        )));
    }

    let timeout_ms = args
        .get("timeoutMs")
        .and_then(|v| v.as_u64())
        .unwrap_or(DEFAULT_COMMAND_TIMEOUT_MS)
        .clamp(500, 3_600_000);

    let wait_ms = args
        .get("waitMs")
        .and_then(|v| v.as_u64())
        .unwrap_or(default_wait_ms)
        .min(timeout_ms);

    let has_program = args.get("program").and_then(|v| v.as_str()).is_some();
    let has_shell = args.get("shell").and_then(|v| v.as_str()).is_some()
        || args.get("script").and_then(|v| v.as_str()).is_some();

    if has_program && has_shell {
        return Err(HostError::invalid_args(
            "Specify either (program + args) OR (shell + script), not both",
        ));
    }

    if has_program {
        let program = args
            .get("program")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| HostError::invalid_args("Non-empty 'program' is required"))?;
        if program.contains('\0') {
            return Err(HostError::invalid_args("Program contains null byte"));
        }
        let argv: Vec<String> = if let Some(arr) = args.get("args") {
            let list = arr
                .as_array()
                .ok_or_else(|| HostError::invalid_args("'args' must be an array of strings"))?;
            let mut out = Vec::with_capacity(list.len());
            for item in list {
                let s = item
                    .as_str()
                    .ok_or_else(|| HostError::invalid_args("Every element in 'args' must be a string"))?;
                if s.contains('\0') {
                    return Err(HostError::invalid_args("Command argument contains null byte"));
                }
                out.push(s.to_string());
            }
            out
        } else {
            Vec::new()
        };

        let label = if argv.is_empty() {
            program.to_string()
        } else {
            format!("{} {}", program, argv.join(" "))
        };
        Ok(ValidatedCommandSpec {
            label,
            cwd_rel: resolved_cwd.relative,
            timeout_ms,
            wait_ms,
            mode: CommandLaunchMode::Program {
                program: program.to_string(),
                args: argv,
            },
        })
    } else if has_shell {
        let shell = args
            .get("shell")
            .and_then(|v| v.as_str())
            .ok_or_else(|| HostError::invalid_args("Script mode requires 'shell' ('powershell' | 'cmd')"))?;
        if !matches!(shell, "powershell" | "cmd") {
            return Err(HostError::invalid_args(
                "'shell' must be 'powershell' or 'cmd'",
            ));
        }
        let script = args
            .get("script")
            .and_then(|v| v.as_str())
            .filter(|s| !s.trim().is_empty())
            .ok_or_else(|| HostError::invalid_args("Script mode requires non-empty 'script'"))?;
        if script.contains('\0') {
            return Err(HostError::invalid_args("Script contains null byte"));
        }
        Ok(ValidatedCommandSpec {
            label: format!("[{shell}] {}", script.lines().next().unwrap_or("")),
            cwd_rel: resolved_cwd.relative,
            timeout_ms,
            wait_ms,
            mode: CommandLaunchMode::Script {
                shell: shell.to_string(),
                script: script.to_string(),
            },
        })
    } else {
        Err(HostError::invalid_args(
            "Command requires 'program' or ('shell' + 'script')",
        ))
    }
}

impl JobManager {
    pub fn new() -> Self {
        Self {
            jobs: StdRwLock::new(HashMap::new()),
        }
    }

    pub fn has_running_job_in_workspace(&self, workspace_id: &str) -> bool {
        let guard = self.jobs.read().unwrap();
        guard.values().any(|j| {
            j.workspace_id == workspace_id
                && j.state
                    .try_lock()
                    .map(|s| s.status == JobStatus::Running)
                    .unwrap_or(true)
        })
    }

    pub async fn launch_job(
        &self,
        session_id: &str,
        workspace_id: &str,
        canonical_root: &Path,
        spec: ValidatedCommandSpec,
        wait_for_completion: bool,
    ) -> HostResult<Value> {
        // Snapshot existing jobs for workspace without holding std lock across .await
        let existing_in_ws: Vec<ManagedJob> = {
            let guard = self.jobs.read().unwrap();
            guard
                .values()
                .filter(|j| j.workspace_id == workspace_id)
                .cloned()
                .collect()
        };

        let mut running_in_ws = 0usize;
        for existing in existing_in_ws {
            let st = existing.state.lock().await;
            if st.status == JobStatus::Running {
                running_in_ws += 1;
                if wait_for_completion && existing.session_id == session_id {
                    return Err(HostError::permission_denied(format!(
                        "Another foreground command job ('{}') is still running in this session; poll or stop it first",
                        existing.job_id
                    )));
                }
            }
        }
        if running_in_ws >= MAX_CONCURRENT_JOBS_PER_WORKSPACE {
            return Err(HostError::permission_denied(format!(
                "Workspace concurrency cap ({MAX_CONCURRENT_JOBS_PER_WORKSPACE} running jobs) reached; wait for active jobs to finish"
            )));
        }

        let resolved_cwd =
            resolve_workspace_path(canonical_root, &spec.cwd_rel, true, false, false)?;
        let mut cmd = build_os_command(&spec.mode)?;
        cmd.current_dir(&resolved_cwd.absolute)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .env_clear();

        for (k, v) in std::env::vars() {
            let upper = k.to_ascii_uppercase();
            if ALLOWED_ENV_KEYS.contains(&upper.as_str()) {
                cmd.env(k, v);
            }
        }

        #[cfg(unix)]
        {
            cmd.process_group(0);
        }

        #[cfg(windows)]
        let win_job = Some(WinJobHandle::create()?);

        let mut child = cmd.spawn().map_err(|e| {
            HostError::invalid_args(format!("Failed spawning command '{}': {e}", spec.label))
        })?;

        let pid = child.id();

        #[cfg(windows)]
        if let Some(ref job) = win_job {
            if let Err(err) = job.assign_child(&child) {
                let _ = child.start_kill();
                return Err(err);
            }
        }

        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| HostError::invalid_protocol("Failed capturing child stdout"))?;
        let stderr = child
            .stderr
            .take()
            .ok_or_else(|| HostError::invalid_protocol("Failed capturing child stderr"))?;

        let job_id = format!("job-{}", &Uuid::new_v4().simple().to_string()[..12]);
        let shared = Arc::new(Mutex::new(JobSharedState {
            status: JobStatus::Running,
            exit_code: None,
            timed_out: false,
            stopped_by_user: false,
            stdout_ring: BoundedRingBuffer::new(JOB_RING_BUFFER_MAX_BYTES),
            stderr_ring: BoundedRingBuffer::new(JOB_RING_BUFFER_MAX_BYTES),
            started_at: Instant::now(),
            finished_at: None,
            pid,
            #[cfg(windows)]
            win_job,
        }));
        let notify = Arc::new(Notify::new());

        let state_out = Arc::clone(&shared);
        let notify_out = Arc::clone(&notify);
        let out_reader = tokio::spawn(async move {
            let mut reader = stdout;
            let mut chunk = [0u8; 8192];
            while let Ok(n) = reader.read(&mut chunk).await {
                if n == 0 {
                    break;
                }
                {
                    let mut st = state_out.lock().await;
                    st.stdout_ring.push_bytes(&chunk[..n]);
                }
                notify_out.notify_waiters();
            }
        });

        let state_err = Arc::clone(&shared);
        let notify_err = Arc::clone(&notify);
        let err_reader = tokio::spawn(async move {
            let mut reader = stderr;
            let mut chunk = [0u8; 8192];
            while let Ok(n) = reader.read(&mut chunk).await {
                if n == 0 {
                    break;
                }
                {
                    let mut st = state_err.lock().await;
                    st.stderr_ring.push_bytes(&chunk[..n]);
                }
                notify_err.notify_waiters();
            }
        });

        let state_wait = Arc::clone(&shared);
        let notify_wait = Arc::clone(&notify);
        let timeout_dur = Duration::from_millis(spec.timeout_ms);
        tokio::spawn(async move {
            let wait_res = tokio::time::timeout(timeout_dur, child.wait()).await;
            match wait_res {
                Ok(Ok(exit_status)) => {
                    let _ = tokio::join!(out_reader, err_reader);
                    let mut st = state_wait.lock().await;
                    st.finished_at = Some(Instant::now());
                    st.exit_code = exit_status
                        .code()
                        .or(Some(if exit_status.success() { 0 } else { -1 }));
                    st.status = if st.stopped_by_user {
                        JobStatus::Failed
                    } else {
                        JobStatus::Exited
                    };
                }
                Ok(Err(_)) => {
                    let _ = tokio::join!(out_reader, err_reader);
                    let mut st = state_wait.lock().await;
                    st.finished_at = Some(Instant::now());
                    st.status = JobStatus::Failed;
                }
                Err(_) => {
                    {
                        let mut st = state_wait.lock().await;
                        st.timed_out = true;
                        terminate_process_tree(&st);
                    }
                    let _ = child.start_kill();
                    let _ = child.wait().await;
                    let _ = tokio::join!(out_reader, err_reader);
                    let mut st = state_wait.lock().await;
                    st.finished_at = Some(Instant::now());
                    st.status = JobStatus::Failed;
                    st.exit_code = Some(-1);
                }
            }
            notify_wait.notify_waiters();
        });

        {
            let mut guard = self.jobs.write().unwrap();
            guard.insert(
                job_id.clone(),
                ManagedJob {
                    job_id: job_id.clone(),
                    session_id: session_id.to_string(),
                    workspace_id: workspace_id.to_string(),
                    command_label: spec.label.clone(),
                    state: Arc::clone(&shared),
                    notify: Arc::clone(&notify),
                },
            );
        }

        if !wait_for_completion {
            return Ok(json!({
                "jobId": job_id,
                "command": spec.label,
                "running": true,
                "status": "running",
                "stdoutCursor": 0,
                "stderrCursor": 0
            }));
        }

        let deadline = Instant::now() + Duration::from_millis(spec.wait_ms);
        loop {
            let notified = notify.notified();
            {
                let st = shared.lock().await;
                if st.status != JobStatus::Running {
                    return Ok(format_terminal_command_output(&job_id, &st));
                }
            }
            let now = Instant::now();
            if now >= deadline {
                let st = shared.lock().await;
                if st.status != JobStatus::Running {
                    return Ok(format_terminal_command_output(&job_id, &st));
                }
                let (out_bytes, out_next, _) =
                    st.stdout_ring.read_from_cursor(0, SHELL_RETURN_BUDGET_BYTES / 2);
                let (err_bytes, err_next, _) =
                    st.stderr_ring.read_from_cursor(0, SHELL_RETURN_BUDGET_BYTES / 2);
                let (out_clean, out_redacted) = redact_secrets(&String::from_utf8_lossy(&out_bytes));
                let (err_clean, err_redacted) = redact_secrets(&String::from_utf8_lossy(&err_bytes));
                return Ok(json!({
                    "jobId": job_id,
                    "status": "running",
                    "running": true,
                    "timedOut": false,
                    "durationMs": st.started_at.elapsed().as_millis() as u64,
                    "stdout": out_clean,
                    "stderr": err_clean,
                    "stdoutCursor": out_next,
                    "stderrCursor": err_next,
                    "redacted": out_redacted || err_redacted
                }));
            }
            let _ = tokio::time::timeout(deadline - now, notified).await;
        }
    }

    pub async fn poll_job(
        &self,
        session_id: &str,
        workspace_id: &str,
        job_id: &str,
        stdout_cursor: usize,
        stderr_cursor: usize,
        limit_bytes: usize,
        wait_ms: u64,
    ) -> HostResult<Value> {
        let job = {
            let guard = self.jobs.read().unwrap();
            guard
                .get(job_id)
                .cloned()
                .ok_or_else(|| HostError::invalid_args(format!("Unknown jobId '{job_id}'")))?
        };

        if job.session_id != session_id || job.workspace_id != workspace_id {
            return Err(HostError::session_mismatch(
                "jobId does not belong to current session and workspace",
            ));
        }

        let capped_limit = limit_bytes.clamp(512, SHELL_RETURN_BUDGET_BYTES);
        if wait_ms > 0 {
            let notified = job.notify.notified();
            let should_wait = {
                let st = job.state.lock().await;
                st.status == JobStatus::Running
                    && st.stdout_ring.total_written <= stdout_cursor
                    && st.stderr_ring.total_written <= stderr_cursor
            };
            if should_wait {
                let _ =
                    tokio::time::timeout(Duration::from_millis(wait_ms.min(10_000)), notified)
                        .await;
            }
        }

        let st = job.state.lock().await;
        let half = capped_limit / 2;
        let (out_bytes, out_next, out_dropped) = st.stdout_ring.read_from_cursor(stdout_cursor, half);
        let (err_bytes, err_next, err_dropped) = st.stderr_ring.read_from_cursor(stderr_cursor, half);

        let (out_str, out_redacted) = redact_secrets(&String::from_utf8_lossy(&out_bytes));
        let (err_str, err_redacted) = redact_secrets(&String::from_utf8_lossy(&err_bytes));

        let duration_ms = st
            .finished_at
            .unwrap_or_else(Instant::now)
            .duration_since(st.started_at)
            .as_millis() as u64;

        Ok(json!({
            "jobId": job.job_id,
            "command": job.command_label,
            "status": st.status,
            "running": st.status == JobStatus::Running,
            "exitCode": st.exit_code,
            "timedOut": st.timed_out,
            "durationMs": duration_ms,
            "stdout": out_str,
            "stderr": err_str,
            "stdoutCursor": out_next,
            "stderrCursor": err_next,
            "truncated": out_dropped || err_dropped || out_next < st.stdout_ring.total_written || err_next < st.stderr_ring.total_written,
            "redacted": out_redacted || err_redacted
        }))
    }

    pub async fn stop_job(
        &self,
        session_id: &str,
        workspace_id: &str,
        job_id: &str,
    ) -> HostResult<Value> {
        let job = {
            let guard = self.jobs.read().unwrap();
            guard
                .get(job_id)
                .cloned()
                .ok_or_else(|| HostError::invalid_args(format!("Unknown jobId '{job_id}'")))?
        };
        if job.session_id != session_id || job.workspace_id != workspace_id {
            return Err(HostError::session_mismatch(
                "jobId does not belong to current session and workspace",
            ));
        }

        let deadline = Instant::now() + Duration::from_secs(3);
        loop {
            let notified = job.notify.notified();
            {
                let mut st = job.state.lock().await;
                if st.status != JobStatus::Running {
                    return Ok(json!({
                        "jobId": job_id,
                        "stopped": true,
                        "status": st.status,
                        "exitCode": st.exit_code
                    }));
                }
                st.stopped_by_user = true;
                terminate_process_tree(&st);
            }
            let now = Instant::now();
            if now >= deadline {
                let st = job.state.lock().await;
                return Ok(json!({
                    "jobId": job_id,
                    "stopped": st.status != JobStatus::Running,
                    "status": st.status,
                    "exitCode": st.exit_code
                }));
            }
            let _ = tokio::time::timeout(deadline - now, notified).await;
        }
    }

    pub async fn stop_all_for_session(&self, session_id: &str) {
        let matched: Vec<ManagedJob> = {
            let guard = self.jobs.read().unwrap();
            guard
                .values()
                .filter(|j| j.session_id == session_id)
                .cloned()
                .collect()
        };
        for job in matched {
            let mut st = job.state.lock().await;
            if st.status == JobStatus::Running {
                st.stopped_by_user = true;
                terminate_process_tree(&st);
            }
        }
    }

    pub async fn shutdown_all(&self) {
        let all: Vec<ManagedJob> = {
            let guard = self.jobs.read().unwrap();
            guard.values().cloned().collect()
        };
        for job in all {
            let mut st = job.state.lock().await;
            if st.status == JobStatus::Running {
                st.stopped_by_user = true;
                terminate_process_tree(&st);
            }
        }
    }
}

fn format_terminal_command_output(job_id: &str, st: &JobSharedState) -> Value {
    let (raw_out, out_ring_dropped) = st.stdout_ring.snapshot_all();
    let (raw_err, err_ring_dropped) = st.stderr_ring.snapshot_all();

    let out_full = String::from_utf8_lossy(&raw_out);
    let err_full = String::from_utf8_lossy(&raw_err);

    let (out_budgeted, out_trunc) = summarize_stream(&out_full, (SHELL_RETURN_BUDGET_BYTES * 5) / 10);
    let (err_budgeted, err_trunc) = summarize_stream(&err_full, (SHELL_RETURN_BUDGET_BYTES * 5) / 10);

    let (out_clean, out_redacted) = redact_secrets(&out_budgeted);
    let (err_clean, err_redacted) = redact_secrets(&err_budgeted);

    let duration_ms = st
        .finished_at
        .unwrap_or_else(Instant::now)
        .duration_since(st.started_at)
        .as_millis() as u64;

    json!({
        "jobId": job_id,
        "status": st.status,
        "running": false,
        "exitCode": st.exit_code.unwrap_or(-1),
        "stdout": out_clean,
        "stderr": err_clean,
        "rawStdoutBytes": st.stdout_ring.total_written,
        "rawStderrBytes": st.stderr_ring.total_written,
        "durationMs": duration_ms,
        "truncated": out_ring_dropped || err_ring_dropped || out_trunc || err_trunc,
        "timedOut": st.timed_out,
        "redacted": out_redacted || err_redacted
    })
}

fn summarize_stream(full: &str, max_bytes: usize) -> (String, bool) {
    if full.len() <= max_bytes {
        return (full.to_string(), false);
    }

    let mut key_errors = Vec::new();
    for line in full.lines() {
        let lower = line.to_ascii_lowercase();
        if lower.contains("error")
            || lower.contains("failed")
            || lower.contains("exception")
            || lower.contains("panic")
        {
            key_errors.push(line);
            if key_errors.len() >= 15 {
                break;
            }
        }
    }

    let error_header = if key_errors.is_empty() {
        String::new()
    } else {
        let joined = key_errors.join("\n");
        let cap = max_bytes / 3;
        let mut cut = joined.len().min(cap);
        while cut > 0 && !joined.is_char_boundary(cut) {
            cut -= 1;
        }
        format!("[Key Diagnostic Lines]\n{}\n...\n", &joined[..cut])
    };

    let tail_budget = max_bytes.saturating_sub(error_header.len() + 32);
    let mut tail_start = full.len().saturating_sub(tail_budget);
    while tail_start < full.len() && !full.is_char_boundary(tail_start) {
        tail_start += 1;
    }

    (format!("{}[Tail]\n{}", error_header, &full[tail_start..]), true)
}

fn build_os_command(mode: &CommandLaunchMode) -> HostResult<Command> {
    match mode {
        CommandLaunchMode::Program { program, args } => {
            #[cfg(windows)]
            {
                let lower = program.to_ascii_lowercase();
                if lower.ends_with(".cmd") || lower.ends_with(".bat") {
                    let mut c = Command::new("cmd.exe");
                    c.arg("/d").arg("/s").arg("/c").arg(program);
                    c.args(args);
                    return Ok(c);
                }
            }
            let mut c = Command::new(program);
            c.args(args);
            Ok(c)
        }
        CommandLaunchMode::Script { shell, script } => match shell.as_str() {
            "powershell" => {
                #[cfg(windows)]
                {
                    let exe = if which_exists("pwsh.exe") {
                        "pwsh.exe"
                    } else {
                        "powershell.exe"
                    };
                    let mut c = Command::new(exe);
                    c.args(["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script]);
                    return Ok(c);
                }
                #[cfg(not(windows))]
                {
                    if which_exists("pwsh") {
                        let mut c = Command::new("pwsh");
                        c.args(["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script]);
                        Ok(c)
                    } else {
                        Err(HostError::invalid_args(
                            "PowerShell ('pwsh') is not installed on this non-Windows host",
                        ))
                    }
                }
            }
            "cmd" => {
                #[cfg(windows)]
                {
                    let mut c = Command::new("cmd.exe");
                    c.args(["/d", "/s", "/c", script]);
                    return Ok(c);
                }
                #[cfg(not(windows))]
                {
                    let _ = script;
                    Err(HostError::invalid_args(
                        "Windows 'cmd' shell is only available on Windows hosts",
                    ))
                }
            }
            other => Err(HostError::invalid_args(format!("Unsupported shell '{other}'"))),
        },
    }
}

fn which_exists(bin_name: &str) -> bool {
    std::env::var_os("PATH")
        .map(|paths| {
            std::env::split_paths(&paths).any(|dir| dir.join(bin_name).is_file())
        })
        .unwrap_or(false)
}

fn terminate_process_tree(st: &JobSharedState) {
    #[cfg(windows)]
    {
        if let Some(ref job) = st.win_job {
            job.terminate();
        }
    }
    #[cfg(unix)]
    {
        if let Some(pid) = st.pid {
            unsafe {
                let _ = libc::kill(-(pid as i32), libc::SIGKILL);
            }
        }
    }
}

#[cfg(windows)]
struct WinJobHandle(windows_sys::Win32::Foundation::HANDLE);

#[cfg(windows)]
unsafe impl Send for WinJobHandle {}
#[cfg(windows)]
unsafe impl Sync for WinJobHandle {}

#[cfg(windows)]
impl WinJobHandle {
    fn create() -> HostResult<Self> {
        use windows_sys::Win32::System::JobObjects::{
            CreateJobObjectW, JobObjectExtendedLimitInformation, SetInformationJobObject,
            JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        };
        unsafe {
            let handle = CreateJobObjectW(std::ptr::null(), std::ptr::null());
            if handle.is_null() {
                return Err(HostError::permission_denied(
                    "Failed creating Windows Job Object for process tree isolation",
                ));
            }
            let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
            info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            let ok = SetInformationJobObject(
                handle,
                JobObjectExtendedLimitInformation,
                &info as *const _ as *const _,
                std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            );
            if ok == 0 {
                windows_sys::Win32::Foundation::CloseHandle(handle);
                return Err(HostError::permission_denied(
                    "Failed configuring JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE",
                ));
            }
            Ok(Self(handle))
        }
    }

    fn assign_child(&self, child: &tokio::process::Child) -> HostResult<()> {
        use windows_sys::Win32::System::JobObjects::AssignProcessToJobObject;
        let Some(raw) = child.raw_handle() else {
            return Err(HostError::permission_denied("Missing child process handle"));
        };
        unsafe {
            if AssignProcessToJobObject(self.0, raw as _) == 0 {
                return Err(HostError::permission_denied(
                    "Failed associating child process with Windows Job Object; refusing execution",
                ));
            }
        }
        Ok(())
    }

    fn terminate(&self) {
        use windows_sys::Win32::System::JobObjects::TerminateJobObject;
        unsafe {
            let _ = TerminateJobObject(self.0, 1);
        }
    }
}

#[cfg(windows)]
impl Drop for WinJobHandle {
    fn drop(&mut self) {
        unsafe {
            if !self.0.is_null() {
                windows_sys::Win32::Foundation::CloseHandle(self.0);
            }
        }
    }
}
