use crate::error::{HostError, HostResult};
use crate::filesystem::safe_path::resolve_workspace_path;
use crate::output_filter::rtk::{maybe_rewrite_for_rtk, strip_rtk_stderr_noise};
use crate::output_filter::{clean_terminal_hygiene, process_command_output_with_exit_code, ProcessedCommandOutput};
use crate::policy::redact_secrets;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, RwLock as StdRwLock};
use std::time::{Duration, Instant};
use tokio::io::AsyncReadExt;
use tokio::process::Command;
use tokio::sync::{Mutex, Notify};
use uuid::Uuid;

pub const JOB_RING_BUFFER_MAX_BYTES: usize = 4 * 1024 * 1024; // 4 MiB per SPEC 8.2
pub const SHELL_RETURN_BUDGET_BYTES: usize = 32 * 1024; // 32 KiB inline command output budget
pub const DEFAULT_COMMAND_TIMEOUT_MS: u64 = 120_000; // 120s per SPEC 8.2
pub const DEFAULT_UI_WAIT_THRESHOLD_MS: u64 = 25_000; // V6 P0.3: 25s default sync wait before background promotion
pub const MAX_CONCURRENT_JOBS_PER_WORKSPACE: usize = 4; // V3 parallel subagents + background job cap
pub const MAX_COMPLETED_JOBS_RETAINED: usize = 32; // Cap retained finished jobs to bound memory
pub const COMPLETED_JOB_RETENTION_TTL: Duration = Duration::from_secs(15 * 60); // 15 min TTL for finished jobs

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

#[derive(Debug, Clone, Default)]
pub struct JobFilterOptions {
    pub operation_id: Option<String>,
    pub enable_builtin_compactor: bool,
    pub rtk_binary: Option<PathBuf>,
}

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
        if chunk.is_empty() || self.max_bytes == 0 {
            return;
        }
        self.total_written += chunk.len();
        if chunk.len() >= self.max_bytes {
            let tail = &chunk[chunk.len() - self.max_bytes..];
            self.buf.clear();
            self.buf.extend(tail.iter().copied());
            self.base_offset = self.total_written - self.max_bytes;
            return;
        }
        let new_len = self.buf.len() + chunk.len();
        if new_len > self.max_bytes {
            let overflow = new_len - self.max_bytes;
            self.buf.drain(..overflow);
            self.base_offset += overflow;
        }
        self.buf.extend(chunk.iter().copied());
    }

    fn shrink_to_fit(&mut self) {
        self.buf.shrink_to_fit();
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
    last_output_at: Option<Instant>,
    finished_at: Option<Instant>,
    pid: Option<u32>,
    final_processed: Option<ProcessedCommandOutput>,
    #[cfg(windows)]
    win_job: Option<WinJobHandle>,
}

#[derive(Clone)]
struct ManagedJob {
    job_id: String,
    log_id: String,
    session_id: String,
    workspace_id: String,
    workspace_root: PathBuf,
    command_label: String,
    enable_compactor: bool,
    rtk_used: bool,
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

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CommandTimeoutPolicy {
    /// Background jobs (`start_job`): never time out; run until natural exit or explicit `stop_job`.
    UnlimitedBackground,
    /// Interactive commands (`run_command`): unlimited by default and once promoted to a background job;
    /// an explicit positive `timeoutMs` within the synchronous `waitMs` window still enforces a sync timeout.
    SyncOptionalUnlimitedBackground,
    /// Synchronous inline commands (e.g., `edit_files` / `write_file` `verify`): bounded default and cap.
    Bounded { default_ms: u64, max_ms: u64 },
}

#[derive(Debug, Clone)]
pub struct ValidatedCommandSpec {
    pub label: String,
    pub cwd_rel: String,
    /// `None` means unlimited execution duration (never auto-killed by timeout).
    pub timeout_ms: Option<u64>,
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
    parse_and_validate_command_with_policy(
        canonical_root,
        args,
        default_wait_ms,
        CommandTimeoutPolicy::SyncOptionalUnlimitedBackground,
    )
}

pub fn parse_and_validate_command_with_policy(
    canonical_root: &Path,
    args: &Value,
    default_wait_ms: u64,
    timeout_policy: CommandTimeoutPolicy,
) -> HostResult<ValidatedCommandSpec> {
    let raw_cwd = args.get("cwd").and_then(|v| v.as_str()).unwrap_or(".");
    let resolved_cwd = resolve_workspace_path(canonical_root, raw_cwd, true, false, false)?;
    if !resolved_cwd.absolute.exists() || !resolved_cwd.absolute.is_dir() {
        return Err(HostError::invalid_path(format!(
            "Working directory '{}' does not exist",
            resolved_cwd.relative
        )));
    }

    let raw_wait_ms = args
        .get("waitMs")
        .and_then(|v| v.as_u64())
        .unwrap_or(default_wait_ms)
        .clamp(100, 60_000);

    let enforce_bg_timeout = args
        .get("enforceBackgroundTimeout")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let timeout_ms = match timeout_policy {
        CommandTimeoutPolicy::UnlimitedBackground => None,
        CommandTimeoutPolicy::SyncOptionalUnlimitedBackground => {
            match args.get("timeoutMs").and_then(|v| v.as_u64()) {
                None | Some(0) => None,
                Some(raw) => {
                    let clamped = raw.max(500);
                    // Default behavior: enforce explicit timeout within the synchronous `waitMs` window
                    // so background-promoted long tasks are not unexpectedly killed unless the caller
                    // explicitly opts into `enforceBackgroundTimeout: true`.
                    if clamped <= raw_wait_ms || enforce_bg_timeout {
                        Some(clamped)
                    } else {
                        None
                    }
                }
            }
        }
        CommandTimeoutPolicy::Bounded { default_ms, max_ms } => {
            let clamped = args
                .get("timeoutMs")
                .and_then(|v| v.as_u64())
                .filter(|&v| v > 0)
                .unwrap_or(default_ms)
                .clamp(500, max_ms);
            Some(clamped)
        }
    };

    let wait_ms = match timeout_policy {
        CommandTimeoutPolicy::Bounded { .. } => {
            timeout_ms.map(|t| raw_wait_ms.min(t)).unwrap_or(raw_wait_ms)
        }
        CommandTimeoutPolicy::UnlimitedBackground
        | CommandTimeoutPolicy::SyncOptionalUnlimitedBackground => raw_wait_ms,
    };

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

    pub fn prune_completed_jobs(&self, ttl: Duration, max_completed: usize) -> usize {
        let candidates: Vec<(String, ManagedJob)> = {
            let guard = self.jobs.read().unwrap();
            guard.iter().map(|(k, v)| (k.clone(), v.clone())).collect()
        };
        let now = Instant::now();
        let mut completed: Vec<(String, Instant)> = Vec::new();
        let mut expired_ids: Vec<String> = Vec::new();
        for (id, job) in candidates {
            if let Ok(st) = job.state.try_lock() {
                if st.status != JobStatus::Running {
                    let fin = st.finished_at.unwrap_or(st.started_at);
                    if now.saturating_duration_since(fin) >= ttl {
                        expired_ids.push(id);
                    } else {
                        completed.push((id, fin));
                    }
                }
            }
        }
        if completed.len() > max_completed {
            completed.sort_by_key(|(_, fin)| *fin);
            let overflow = completed.len() - max_completed;
            for (id, _) in completed.into_iter().take(overflow) {
                expired_ids.push(id);
            }
        }
        if expired_ids.is_empty() {
            return 0;
        }
        let mut guard = self.jobs.write().unwrap();
        let mut removed = 0usize;
        for id in expired_ids {
            if let Some(job) = guard.get(&id) {
                let still_finished = job
                    .state
                    .try_lock()
                    .map(|st| st.status != JobStatus::Running)
                    .unwrap_or(false);
                if still_finished && guard.remove(&id).is_some() {
                    removed += 1;
                }
            }
        }
        removed
    }

    pub fn job_count(&self) -> usize {
        self.jobs.read().unwrap().len()
    }

    pub async fn launch_job(
        &self,
        session_id: &str,
        workspace_id: &str,
        canonical_root: &Path,
        spec: ValidatedCommandSpec,
        wait_for_completion: bool,
        filter_opts: JobFilterOptions,
    ) -> HostResult<Value> {
        self.prune_completed_jobs(COMPLETED_JOB_RETENTION_TTL, MAX_COMPLETED_JOBS_RETAINED);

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

        // V5 Layer 2: Transparently wrap eligible read/test commands via local `rtk` when enabled & safe!
        let mut effective_mode = spec.mode.clone();
        let mut rtk_used = false;
        if let (Some(ref rtk_bin), CommandLaunchMode::Program { ref program, ref args }) =
            (&filter_opts.rtk_binary, &spec.mode)
        {
            if let Some((rtk_prog, rtk_args)) =
                maybe_rewrite_for_rtk(rtk_bin, program, args, cfg!(windows))
            {
                effective_mode = CommandLaunchMode::Program {
                    program: rtk_prog,
                    args: rtk_args,
                };
                rtk_used = true;
            }
        }

        let mut cmd = build_os_command(&effective_mode)?;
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
        let log_id = filter_opts
            .operation_id
            .clone()
            .unwrap_or_else(|| job_id.clone());

        let shared = Arc::new(Mutex::new(JobSharedState {
            status: JobStatus::Running,
            exit_code: None,
            timed_out: false,
            stopped_by_user: false,
            stdout_ring: BoundedRingBuffer::new(JOB_RING_BUFFER_MAX_BYTES),
            stderr_ring: BoundedRingBuffer::new(JOB_RING_BUFFER_MAX_BYTES),
            started_at: Instant::now(),
            last_output_at: None,
            finished_at: None,
            pid,
            final_processed: None,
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
                    st.last_output_at = Some(Instant::now());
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
                    st.last_output_at = Some(Instant::now());
                }
                notify_err.notify_waiters();
            }
        });

        let state_wait = Arc::clone(&shared);
        let notify_wait = Arc::clone(&notify);
        let effective_timeout_ms = if wait_for_completion {
            spec.timeout_ms
        } else {
            None
        };
        let timeout_dur = effective_timeout_ms.map(Duration::from_millis);
        tokio::spawn(async move {
            let wait_res = match timeout_dur {
                Some(dur) => tokio::time::timeout(dur, child.wait()).await,
                None => Ok(child.wait().await),
            };
            match wait_res {
                Ok(Ok(exit_status)) => {
                    drain_pipe_readers_after_exit(out_reader, err_reader, &state_wait, &notify_wait)
                        .await;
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
                    drain_pipe_readers_after_exit(out_reader, err_reader, &state_wait, &notify_wait)
                        .await;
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
                    drain_pipe_readers_after_exit(out_reader, err_reader, &state_wait, &notify_wait)
                        .await;
                    let mut st = state_wait.lock().await;
                    st.finished_at = Some(Instant::now());
                    st.status = JobStatus::Failed;
                    st.exit_code = Some(-1);
                }
            }
            notify_wait.notify_waiters();
        });

        let managed = ManagedJob {
            job_id: job_id.clone(),
            log_id: log_id.clone(),
            session_id: session_id.to_string(),
            workspace_id: workspace_id.to_string(),
            workspace_root: canonical_root.to_path_buf(),
            command_label: spec.label.clone(),
            enable_compactor: filter_opts.enable_builtin_compactor,
            rtk_used,
            state: Arc::clone(&shared),
            notify: Arc::clone(&notify),
        };

        {
            let mut guard = self.jobs.write().unwrap();
            guard.insert(job_id.clone(), managed.clone());
        }

        if !wait_for_completion {
            return Ok(json!({
                "jobId": job_id,
                "command": spec.label,
                "running": true,
                "status": "running",
                "rtkUsed": rtk_used,
                "pid": pid,
                "durationMs": 0,
                "stdoutCursor": 0,
                "stderrCursor": 0,
                "totalStdoutBytes": 0,
                "totalStderrBytes": 0,
                "lastOutputAgeMs": Value::Null
            }));
        }

        let deadline = if effective_timeout_ms.is_some_and(|t| t <= spec.wait_ms) {
            None
        } else {
            Some(Instant::now() + Duration::from_millis(spec.wait_ms))
        };
        loop {
            let notified = notify.notified();
            {
                let mut st = shared.lock().await;
                if st.status != JobStatus::Running {
                    return Ok(format_terminal_command_output(&managed, &mut st));
                }
            }
            if let Some(deadline) = deadline {
                let now = Instant::now();
                if now >= deadline {
                    let mut st = shared.lock().await;
                    if st.status != JobStatus::Running {
                        return Ok(format_terminal_command_output(&managed, &mut st));
                    }
                    let (out_bytes, out_next, _) =
                        st.stdout_ring.read_from_cursor(0, SHELL_RETURN_BUDGET_BYTES / 2);
                    let (err_bytes, err_next, _) =
                        st.stderr_ring.read_from_cursor(0, SHELL_RETURN_BUDGET_BYTES / 2);
                    let raw_err = String::from_utf8_lossy(&err_bytes);
                    let filtered_err = if rtk_used {
                        strip_rtk_stderr_noise(&raw_err)
                    } else {
                        raw_err.to_string()
                    };
                    let (out_clean, out_redacted) =
                        redact_secrets(&clean_terminal_hygiene(&String::from_utf8_lossy(&out_bytes)));
                    let (err_clean, err_redacted) =
                        redact_secrets(&clean_terminal_hygiene(&filtered_err));
                    let last_output_age_ms = st
                        .last_output_at
                        .map(|t| t.elapsed().as_millis() as u64);
                    return Ok(json!({
                        "jobId": job_id,
                        "status": "running",
                        "running": true,
                        "promotedToBackground": true,
                        "timedOut": false,
                        "rtkUsed": rtk_used,
                        "pid": st.pid,
                        "durationMs": st.started_at.elapsed().as_millis() as u64,
                        "stdout": out_clean,
                        "stderr": err_clean,
                        "stdoutCursor": out_next,
                        "stderrCursor": err_next,
                        "totalStdoutBytes": st.stdout_ring.total_written,
                        "totalStderrBytes": st.stderr_ring.total_written,
                        "lastOutputAgeMs": last_output_age_ms,
                        "redacted": out_redacted || err_redacted
                    }));
                }
                let _ = tokio::time::timeout(deadline - now, notified).await;
            } else {
                notified.await;
            }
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

        let mut st = job.state.lock().await;
        let half = capped_limit / 2;
        let (out_bytes, out_next, out_dropped) = st.stdout_ring.read_from_cursor(stdout_cursor, half);
        let (err_bytes, err_next, err_dropped) = st.stderr_ring.read_from_cursor(stderr_cursor, half);

        let raw_err_chunk = String::from_utf8_lossy(&err_bytes);
        let filtered_err_chunk = if job.rtk_used {
            strip_rtk_stderr_noise(&raw_err_chunk)
        } else {
            raw_err_chunk.to_string()
        };

        let (out_str, out_redacted) =
            redact_secrets(&clean_terminal_hygiene(&String::from_utf8_lossy(&out_bytes)));
        let (err_str, err_redacted) =
            redact_secrets(&clean_terminal_hygiene(&filtered_err_chunk));

        let duration_ms = st
            .finished_at
            .unwrap_or_else(Instant::now)
            .duration_since(st.started_at)
            .as_millis() as u64;
        let last_output_age_ms = st
            .last_output_at
            .map(|t| t.elapsed().as_millis() as u64);

        let is_running = st.status == JobStatus::Running;
        if !is_running {
            let final_out = ensure_final_processed(&job, &mut st);
            return Ok(json!({
                "jobId": job.job_id,
                "command": job.command_label,
                "status": st.status,
                "running": false,
                "exitCode": st.exit_code,
                "timedOut": st.timed_out,
                "pid": st.pid,
                "durationMs": duration_ms,
                "stdout": out_str,
                "stderr": err_str,
                "finalStdout": final_out.ai_stdout,
                "finalStderr": final_out.ai_stderr,
                "uiStdout": final_out.ui_stdout,
                "uiStderr": final_out.ui_stderr,
                "compaction": final_out.metrics,
                "stdoutCursor": out_next,
                "stderrCursor": err_next,
                "totalStdoutBytes": st.stdout_ring.total_written,
                "totalStderrBytes": st.stderr_ring.total_written,
                "lastOutputAgeMs": last_output_age_ms,
                "truncated": out_dropped || err_dropped || final_out.truncated_or_compacted,
                "redacted": out_redacted || err_redacted || final_out.redacted
            }));
        }

        Ok(json!({
            "jobId": job.job_id,
            "command": job.command_label,
            "status": st.status,
            "running": true,
            "exitCode": st.exit_code,
            "timedOut": st.timed_out,
            "rtkUsed": job.rtk_used,
            "pid": st.pid,
            "durationMs": duration_ms,
            "stdout": out_str,
            "stderr": err_str,
            "stdoutCursor": out_next,
            "stderrCursor": err_next,
            "totalStdoutBytes": st.stdout_ring.total_written,
            "totalStderrBytes": st.stderr_ring.total_written,
            "lastOutputAgeMs": last_output_age_ms,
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

    pub async fn stop_all_for_session(&self, session_id: &str) -> usize {
        let matched: Vec<ManagedJob> = {
            let guard = self.jobs.read().unwrap();
            guard
                .values()
                .filter(|j| j.session_id == session_id)
                .cloned()
                .collect()
        };
        let mut stopped = 0usize;
        for job in matched {
            let mut st = job.state.lock().await;
            if st.status == JobStatus::Running {
                st.stopped_by_user = true;
                terminate_process_tree(&st);
                stopped += 1;
            }
        }
        stopped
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

/// Drains `out_reader` and `err_reader` after the main child process exits, without hanging
/// forever when a detached grandchild process inherits stdout/stderr pipe handles.
async fn drain_pipe_readers_after_exit(
    mut out_reader: tokio::task::JoinHandle<()>,
    mut err_reader: tokio::task::JoinHandle<()>,
    state: &Arc<Mutex<JobSharedState>>,
    notify: &Arc<Notify>,
) {
    const PIPE_DRAIN_IDLE_GRACE: Duration = Duration::from_millis(1_500);
    const PIPE_DRAIN_MAX_WAIT: Duration = Duration::from_secs(5);

    let exit_at = Instant::now();
    let hard_deadline = exit_at + PIPE_DRAIN_MAX_WAIT;
    let mut out_done = out_reader.is_finished();
    let mut err_done = err_reader.is_finished();

    loop {
        if out_done && err_done {
            return;
        }
        let now = Instant::now();
        if now >= hard_deadline {
            break;
        }
        let idle_anchor = {
            let st = state.lock().await;
            st.last_output_at
                .map(|t| t.max(exit_at))
                .unwrap_or(exit_at)
        };
        let idle_deadline = (idle_anchor + PIPE_DRAIN_IDLE_GRACE).min(hard_deadline);
        if now >= idle_deadline {
            break;
        }
        let remaining = idle_deadline.saturating_duration_since(now);
        let notified = notify.notified();
        tokio::select! {
            _ = &mut out_reader, if !out_done => {
                out_done = true;
            }
            _ = &mut err_reader, if !err_done => {
                err_done = true;
            }
            _ = notified => {
                // Fresh output arrived; loop recalculates idle deadline up to hard_deadline.
            }
            _ = tokio::time::sleep(remaining) => {
                // Check again at top of loop in case output raced right before timer woke.
            }
        }
    }

    if !out_done {
        out_reader.abort();
    }
    if !err_done {
        err_reader.abort();
    }
}

fn ensure_final_processed(job: &ManagedJob, st: &mut JobSharedState) -> ProcessedCommandOutput {
    if let Some(ref cached) = st.final_processed {
        return cached.clone();
    }
    let (raw_out, _) = st.stdout_ring.snapshot_all();
    let (raw_err, _) = st.stderr_ring.snapshot_all();
    st.stdout_ring.shrink_to_fit();
    st.stderr_ring.shrink_to_fit();
    let out_full = String::from_utf8_lossy(&raw_out);
    let err_full = String::from_utf8_lossy(&raw_err);

    let processed = process_command_output_with_exit_code(
        Some(&job.workspace_root),
        &job.log_id,
        &out_full,
        &err_full,
        (SHELL_RETURN_BUDGET_BYTES * 5) / 10,
        job.enable_compactor,
        job.rtk_used,
        st.exit_code,
    );
    st.final_processed = Some(processed.clone());
    processed
}

fn format_terminal_command_output(job: &ManagedJob, st: &mut JobSharedState) -> Value {
    let (_, out_ring_dropped) = st.stdout_ring.snapshot_all();
    let (_, err_ring_dropped) = st.stderr_ring.snapshot_all();
    let processed = ensure_final_processed(job, st);

    let duration_ms = st
        .finished_at
        .unwrap_or_else(Instant::now)
        .duration_since(st.started_at)
        .as_millis() as u64;

    json!({
        "jobId": job.job_id,
        "status": st.status,
        "running": false,
        "exitCode": st.exit_code.unwrap_or(-1),
        "stdout": processed.ai_stdout,
        "stderr": processed.ai_stderr,
        "uiStdout": processed.ui_stdout,
        "uiStderr": processed.ui_stderr,
        "compaction": processed.metrics,
        "rawStdoutBytes": st.stdout_ring.total_written,
        "rawStderrBytes": st.stderr_ring.total_written,
        "durationMs": duration_ms,
        "truncated": out_ring_dropped || err_ring_dropped || processed.truncated_or_compacted,
        "timedOut": st.timed_out,
        "redacted": processed.redacted
    })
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
        .map(|paths| std::env::split_paths(&paths).any(|dir| dir.join(bin_name).is_file()))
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
