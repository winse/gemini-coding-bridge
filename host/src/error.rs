use serde::{Deserialize, Serialize};
use std::fmt;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum ErrorCode {
    HostUnavailable,
    VersionMismatch,
    InvalidProtocol,
    SessionMismatch,
    InvalidPath,
    SensitiveFile,
    PermissionDenied,
    ApprovalRequired,
    UserRejected,
    FileChanged,
    PatchConflict,
    ToolNotFound,
    InvalidArgs,
    Timeout,
    OutputLimit,
    UnknownOutcome,
    PlatformBlocked,
    McpToolError,
}

impl ErrorCode {
    pub fn as_str(&self) -> &'static str {
        match self {
            ErrorCode::HostUnavailable => "HOST_UNAVAILABLE",
            ErrorCode::VersionMismatch => "VERSION_MISMATCH",
            ErrorCode::InvalidProtocol => "INVALID_PROTOCOL",
            ErrorCode::SessionMismatch => "SESSION_MISMATCH",
            ErrorCode::InvalidPath => "INVALID_PATH",
            ErrorCode::SensitiveFile => "SENSITIVE_FILE",
            ErrorCode::PermissionDenied => "PERMISSION_DENIED",
            ErrorCode::ApprovalRequired => "APPROVAL_REQUIRED",
            ErrorCode::UserRejected => "USER_REJECTED",
            ErrorCode::FileChanged => "FILE_CHANGED",
            ErrorCode::PatchConflict => "PATCH_CONFLICT",
            ErrorCode::ToolNotFound => "TOOL_NOT_FOUND",
            ErrorCode::InvalidArgs => "INVALID_ARGS",
            ErrorCode::Timeout => "TIMEOUT",
            ErrorCode::OutputLimit => "OUTPUT_LIMIT",
            ErrorCode::UnknownOutcome => "UNKNOWN_OUTCOME",
            ErrorCode::PlatformBlocked => "PLATFORM_BLOCKED",
            ErrorCode::McpToolError => "MCP_TOOL_ERROR",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HostError {
    pub code: ErrorCode,
    pub message: String,
    pub retryable: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub details: Option<serde_json::Value>,
}

impl HostError {
    pub fn new(code: ErrorCode, message: impl Into<String>, retryable: bool) -> Self {
        Self {
            code,
            message: sanitize_error_message(&message.into()),
            retryable,
            details: None,
        }
    }

    pub fn with_details(mut self, details: serde_json::Value) -> Self {
        self.details = Some(details);
        self
    }

    pub fn invalid_protocol(msg: impl Into<String>) -> Self {
        Self::new(ErrorCode::InvalidProtocol, msg, false)
    }

    pub fn version_mismatch(msg: impl Into<String>) -> Self {
        Self::new(ErrorCode::VersionMismatch, msg, false)
    }

    pub fn session_mismatch(msg: impl Into<String>) -> Self {
        Self::new(ErrorCode::SessionMismatch, msg, false)
    }

    pub fn invalid_path(msg: impl Into<String>) -> Self {
        Self::new(ErrorCode::InvalidPath, msg, false)
    }

    pub fn sensitive_file(msg: impl Into<String>) -> Self {
        Self::new(ErrorCode::SensitiveFile, msg, false)
    }

    pub fn permission_denied(msg: impl Into<String>) -> Self {
        Self::new(ErrorCode::PermissionDenied, msg, false)
    }

    pub fn approval_required(msg: impl Into<String>) -> Self {
        Self::new(ErrorCode::ApprovalRequired, msg, true)
    }

    pub fn user_rejected(msg: impl Into<String>) -> Self {
        Self::new(ErrorCode::UserRejected, msg, false)
    }

    pub fn file_changed(msg: impl Into<String>) -> Self {
        Self::new(ErrorCode::FileChanged, msg, true)
    }

    pub fn patch_conflict(msg: impl Into<String>) -> Self {
        Self::new(ErrorCode::PatchConflict, msg, false)
    }

    pub fn tool_not_found(msg: impl Into<String>) -> Self {
        Self::new(ErrorCode::ToolNotFound, msg, false)
    }

    pub fn invalid_args(msg: impl Into<String>) -> Self {
        Self::new(ErrorCode::InvalidArgs, msg, false)
    }

    pub fn timeout(msg: impl Into<String>) -> Self {
        Self::new(ErrorCode::Timeout, msg, true)
    }

    pub fn output_limit(msg: impl Into<String>) -> Self {
        Self::new(ErrorCode::OutputLimit, msg, false)
    }

    pub fn unknown_outcome(msg: impl Into<String>) -> Self {
        Self::new(ErrorCode::UnknownOutcome, msg, false)
    }
}

impl fmt::Display for HostError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "[{}] {}", self.code.as_str(), self.message)
    }
}

impl std::error::Error for HostError {}

pub type HostResult<T> = Result<T, HostError>;

fn sanitize_error_message(raw: &str) -> String {
    let trimmed = raw.lines().next().unwrap_or("Operation failed").trim();
    const MAX_ERR_BYTES: usize = 2560;
    if trimmed.len() > MAX_ERR_BYTES {
        let mut cut = MAX_ERR_BYTES;
        while cut > 0 && !trimmed.is_char_boundary(cut) {
            cut -= 1;
        }
        format!("{}...", &trimmed[..cut])
    } else {
        trimmed.to_string()
    }
}
