use crate::error::{ErrorCode, HostError, HostResult};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};

pub const PROTOCOL_VERSION: u32 = 1;
pub const MAX_FRAME_BYTES: usize = 768 * 1024; // 768 KiB bidirectional cap (< Chrome 1 MiB Host->Extension limit)
pub const MAX_JSON_DEPTH: usize = 32;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RpcRequest {
    pub v: u32,
    pub id: String,
    pub method: String,
    #[serde(default)]
    pub params: Value,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RpcResponse {
    pub v: u32,
    pub id: String,
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<HostError>,
}

impl RpcResponse {
    pub fn success(id: impl Into<String>, result: Value) -> Self {
        Self {
            v: PROTOCOL_VERSION,
            id: id.into(),
            ok: true,
            result: Some(result),
            error: None,
        }
    }

    pub fn failure(id: impl Into<String>, error: HostError) -> Self {
        Self {
            v: PROTOCOL_VERSION,
            id: id.into(),
            ok: false,
            result: None,
            error: Some(error),
        }
    }
}

/// Non-recursive lexical scan to cap JSON nesting depth before serde_json parsing.
pub fn validate_json_depth(input: &str, max_depth: usize) -> HostResult<()> {
    let mut depth: usize = 0;
    let mut in_string = false;
    let mut escaped = false;

    for ch in input.chars() {
        if in_string {
            if escaped {
                escaped = false;
            } else if ch == '\\' {
                escaped = true;
            } else if ch == '"' {
                in_string = false;
            }
            continue;
        }

        match ch {
            '"' => in_string = true,
            '{' | '[' => {
                depth += 1;
                if depth > max_depth {
                    return Err(HostError::invalid_protocol(format!(
                        "JSON nesting depth exceeds maximum allowed ({max_depth})"
                    )));
                }
            }
            '}' | ']' => {
                if depth == 0 {
                    return Err(HostError::invalid_protocol("Unbalanced JSON brackets"));
                }
                depth -= 1;
            }
            _ => {}
        }
    }

    if in_string || depth != 0 {
        return Err(HostError::invalid_protocol("Incomplete or unbalanced JSON payload"));
    }

    Ok(())
}

pub fn decode_rpc_request(bytes: &[u8]) -> HostResult<RpcRequest> {
    if bytes.is_empty() {
        return Err(HostError::invalid_protocol("Empty RPC frame"));
    }
    if bytes.len() > MAX_FRAME_BYTES {
        return Err(HostError::new(
            ErrorCode::OutputLimit,
            format!(
                "Incoming RPC frame {} bytes exceeds {} KiB limit",
                bytes.len(),
                MAX_FRAME_BYTES / 1024
            ),
            false,
        ));
    }

    let text = std::str::from_utf8(bytes)
        .map_err(|_| HostError::invalid_protocol("RPC frame is not valid UTF-8"))?;

    validate_json_depth(text, MAX_JSON_DEPTH)?;

    let raw: Value = serde_json::from_str(text)
        .map_err(|e| HostError::invalid_protocol(format!("Malformed RPC JSON: {e}")))?;

    let obj = raw
        .as_object()
        .ok_or_else(|| HostError::invalid_protocol("RPC frame must be a JSON object"))?;

    let version = obj
        .get("v")
        .and_then(|v| v.as_u64())
        .ok_or_else(|| HostError::invalid_protocol("Missing integer protocol version 'v'"))?;

    if version != PROTOCOL_VERSION as u64 {
        return Err(HostError::version_mismatch(format!(
            "Unsupported RPC protocol version {version}; expected {PROTOCOL_VERSION}"
        )));
    }

    let id = obj
        .get("id")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty() && s.len() <= 128)
        .ok_or_else(|| HostError::invalid_protocol("Missing or invalid RPC 'id'"))?
        .to_string();

    let method = obj
        .get("method")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty() && s.len() <= 64)
        .ok_or_else(|| HostError::invalid_protocol("Missing or invalid RPC 'method'"))?
        .to_string();

    let params = obj.get("params").cloned().unwrap_or(Value::Object(Default::default()));
    if !params.is_object() && !params.is_null() {
        return Err(HostError::invalid_protocol("RPC 'params' must be an object"));
    }

    Ok(RpcRequest {
        v: PROTOCOL_VERSION,
        id,
        method,
        params: if params.is_null() {
            Value::Object(Default::default())
        } else {
            params
        },
    })
}

pub fn encode_rpc_response(resp: &RpcResponse) -> HostResult<Vec<u8>> {
    let payload = serde_json::to_vec(resp)
        .map_err(|e| HostError::invalid_protocol(format!("Failed to serialize response: {e}")))?;

    if payload.len() > MAX_FRAME_BYTES {
        let fallback = RpcResponse::failure(
            resp.id.clone(),
            HostError::output_limit(format!(
                "Outgoing RPC frame ({} bytes) exceeds {} KiB cap; use paginated cursor",
                payload.len(),
                MAX_FRAME_BYTES / 1024
            )),
        );
        let fallback_bytes = serde_json::to_vec(&fallback).expect("fallback frame fits frame cap");
        return Ok(frame_bytes(&fallback_bytes));
    }

    Ok(frame_bytes(&payload))
}

pub fn frame_bytes(payload: &[u8]) -> Vec<u8> {
    let len = payload.len() as u32;
    let mut out = Vec::with_capacity(4 + payload.len());
    out.extend_from_slice(&len.to_ne_bytes());
    out.extend_from_slice(payload);
    out
}

/// Reads a single Native Messaging frame. Returns `Ok(None)` on clean EOF.
pub async fn read_raw_frame<R: AsyncRead + Unpin>(reader: &mut R) -> Result<Option<Vec<u8>>, HostError> {
    let mut len_buf = [0u8; 4];
    match reader.read_exact(&mut len_buf).await {
        Ok(_) => {}
        Err(e) if e.kind() == std::io::ErrorKind::UnexpectedEof => return Ok(None),
        Err(e) => {
            return Err(HostError::invalid_protocol(format!(
                "Failed reading frame length header: {e}"
            )))
        }
    }

    let len = u32::from_ne_bytes(len_buf) as usize;
    if len == 0 {
        return Err(HostError::invalid_protocol("Zero-length frame is not allowed"));
    }
    if len > MAX_FRAME_BYTES {
        return Err(HostError::output_limit(format!(
            "Incoming frame declares {len} bytes, exceeding {} KiB limit",
            MAX_FRAME_BYTES / 1024
        )));
    }

    let mut buf = vec![0u8; len];
    reader.read_exact(&mut buf).await.map_err(|e| {
        HostError::invalid_protocol(format!("Truncated frame payload (expected {len} bytes): {e}"))
    })?;

    Ok(Some(buf))
}

pub async fn write_response_frame<W: AsyncWrite + Unpin>(
    writer: &mut W,
    resp: &RpcResponse,
) -> HostResult<()> {
    let framed = encode_rpc_response(resp)?;
    writer
        .write_all(&framed)
        .await
        .map_err(|e| HostError::new(ErrorCode::HostUnavailable, format!("Stdout write error: {e}"), false))?;
    writer
        .flush()
        .await
        .map_err(|e| HostError::new(ErrorCode::HostUnavailable, format!("Stdout flush error: {e}"), false))?;
    Ok(())
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostCommandFrame {
    pub v: u32,
    pub kind: &'static str,
    pub cmd_id: String,
    pub method: String,
    pub params: Value,
}

impl HostCommandFrame {
    pub fn new(
        cmd_id: impl Into<String>,
        method: impl Into<String>,
        params: Value,
    ) -> Self {
        Self {
            v: PROTOCOL_VERSION,
            kind: "host_command",
            cmd_id: cmd_id.into(),
            method: method.into(),
            params,
        }
    }
}

#[derive(Debug, Clone)]
pub enum OutboundNativeFrame {
    Response(RpcResponse),
    Command(HostCommandFrame),
}

pub fn encode_host_command(cmd: &HostCommandFrame) -> HostResult<Vec<u8>> {
    let payload = serde_json::to_vec(cmd)
        .map_err(|e| HostError::invalid_protocol(format!("Failed to serialize host command: {e}")))?;
    if payload.len() > MAX_FRAME_BYTES {
        return Err(HostError::output_limit(format!(
            "Outgoing host_command frame ({} bytes) exceeds {} KiB cap",
            payload.len(),
            MAX_FRAME_BYTES / 1024
        )));
    }
    Ok(frame_bytes(&payload))
}

pub async fn write_outbound_frame<W: AsyncWrite + Unpin>(
    writer: &mut W,
    frame: &OutboundNativeFrame,
) -> HostResult<()> {
    let framed = match frame {
        OutboundNativeFrame::Response(resp) => encode_rpc_response(resp)?,
        OutboundNativeFrame::Command(cmd) => encode_host_command(cmd)?,
    };
    writer
        .write_all(&framed)
        .await
        .map_err(|e| HostError::new(ErrorCode::HostUnavailable, format!("Stdout write error: {e}"), false))?;
    writer
        .flush()
        .await
        .map_err(|e| HostError::new(ErrorCode::HostUnavailable, format!("Stdout flush error: {e}"), false))?;
    Ok(())
}
