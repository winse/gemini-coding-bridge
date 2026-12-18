//! Durable per-Google-account conversation history store.
//!
//! The browser extension keeps its working copy of conversation checkpoints in IndexedDB, which
//! Chrome can wipe at any time (clear site data, profile reset, extension reinstall under a new ID).
//! This module mirrors those checkpoints to the host's data directory so they survive, with one
//! isolated database directory per signed-in Google (Gemini) account:
//!
//! ```text
//! <data_dir>/accounts/<accountKey>/account.json        index + metadata of this account's DB
//! <data_dir>/accounts/<accountKey>/checkpoints/<id>.json
//! <data_dir>/accounts/<accountKey>/backups/<id>.d<day>.json   first overwrite of each UTC day
//! <data_dir>/accounts/<accountKey>/backups/<id>.deleted.json  copy kept when a session is deleted
//! ```
//!
//! Native Messaging frames are capped at 768 KiB, so checkpoints travel in 32k-character chunks
//! (`history.put` / `history.get`).

use crate::error::{HostError, HostResult};
use crate::workspace::now_ms;
use serde_json::{json, Map, Value};
use std::collections::{HashMap, VecDeque};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use tempfile::NamedTempFile;

/// Characters per transport chunk. 32k chars stay comfortably below the 768 KiB frame cap even
/// under worst-case JSON escaping (`\uXXXX` = 6 bytes/char -> 192 KiB).
pub const HISTORY_CHUNK_CHARS: usize = 32_000;
const MAX_CHUNKS: u64 = 4096;
const MAX_LIST_ITEMS: usize = 500;
const BACKUP_KEEP_DAYS: usize = 3;
const MS_PER_DAY: u64 = 86_400_000;
/// Abandoned chunked uploads idle longer than 5 minutes are evicted automatically.
pub const PENDING_UPLOAD_TTL_MS: u64 = 5 * 60 * 1000;
const MAX_READ_CACHE_ENTRIES: usize = 4;
const READ_CACHE_TTL_MS: u64 = 60_000;

struct PendingUpload {
    upload_id: String,
    count: u64,
    next_index: u64,
    updated_at_ms: u64,
    buf: String,
}

struct IndexedCheckpointText {
    text: String,
    total_chars: usize,
    /// Byte offset of char `0`, `HISTORY_CHUNK_CHARS`, `2 * HISTORY_CHUNK_CHARS`, ...
    chunk_byte_offsets: Vec<usize>,
}

impl IndexedCheckpointText {
    fn from_string(text: String) -> Self {
        let mut chunk_byte_offsets = Vec::with_capacity((text.len() / HISTORY_CHUNK_CHARS) + 2);
        let mut total_chars = 0usize;
        for (byte_idx, _) in text.char_indices() {
            if total_chars % HISTORY_CHUNK_CHARS == 0 {
                chunk_byte_offsets.push(byte_idx);
            }
            total_chars += 1;
        }
        Self {
            text,
            total_chars,
            chunk_byte_offsets,
        }
    }

    fn byte_index_of_char(&self, target_char: usize) -> usize {
        if target_char >= self.total_chars {
            return self.text.len();
        }
        if self.chunk_byte_offsets.is_empty() {
            return 0;
        }
        let bucket = target_char / HISTORY_CHUNK_CHARS;
        let rem = target_char % HISTORY_CHUNK_CHARS;
        let base_byte = self
            .chunk_byte_offsets
            .get(bucket)
            .copied()
            .unwrap_or(self.text.len());
        if rem == 0 || base_byte >= self.text.len() {
            return base_byte;
        }
        self.text[base_byte..]
            .char_indices()
            .nth(rem)
            .map(|(rel, _)| base_byte + rel)
            .unwrap_or(self.text.len())
    }

    fn slice_chars(&self, char_offset: usize, max_chars: usize) -> (&str, usize) {
        if char_offset >= self.total_chars || max_chars == 0 {
            return ("", self.total_chars);
        }
        let end_char = char_offset.saturating_add(max_chars).min(self.total_chars);
        let start_byte = self.byte_index_of_char(char_offset);
        let end_byte = self.byte_index_of_char(end_char);
        (&self.text[start_byte..end_byte], end_char)
    }
}

struct ReadCacheEntry {
    cache_key: String,
    etag: String,
    cached_at_ms: u64,
    indexed: Arc<IndexedCheckpointText>,
}

pub struct AccountHistoryStore {
    root: PathBuf,
    uploads: Mutex<HashMap<String, PendingUpload>>,
    account_locks: Mutex<HashMap<String, Arc<Mutex<()>>>>,
    read_cache: Mutex<VecDeque<ReadCacheEntry>>,
}

/// Normalizes and validates an account key (`[a-z0-9._@+-]`, 1..=128 chars, no `..`).
pub fn normalize_account_key(raw: &str) -> HostResult<String> {
    let key = raw.trim().to_ascii_lowercase();
    let ok = !key.is_empty()
        && key.len() <= 128
        && !key.contains("..")
        && key
            .chars()
            .next()
            .map(|c| c.is_ascii_alphanumeric())
            .unwrap_or(false)
        && key
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '@' | '+' | '-'));
    if !ok {
        return Err(HostError::invalid_args(format!(
            "Invalid accountKey '{raw}' (allowed: a-z 0-9 . _ @ + -, max 128 chars)"
        )));
    }
    Ok(key)
}

/// Validates a checkpoint session id (`[A-Za-z0-9._-]`, 1..=128 chars, not starting with `.`).
pub fn validate_session_id(raw: &str) -> HostResult<&str> {
    let ok = !raw.is_empty()
        && raw.len() <= 128
        && !raw.starts_with('.')
        && raw
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'));
    if !ok {
        return Err(HostError::invalid_args(format!(
            "Invalid sessionId '{raw}' (allowed: A-Z a-z 0-9 . _ -, max 128 chars)"
        )));
    }
    Ok(raw)
}

fn io_err(what: &str, e: impl std::fmt::Display) -> HostError {
    HostError::permission_denied(format!("History store: {what}: {e}"))
}

fn str_param<'a>(params: &'a Value, key: &str) -> HostResult<&'a str> {
    params
        .get(key)
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| HostError::invalid_args(format!("Missing required string parameter '{key}'")))
}

fn write_atomic(path: &Path, bytes: &[u8]) -> HostResult<()> {
    let parent = path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    let mut tmp = NamedTempFile::new_in(parent).map_err(|e| io_err("create temp file", e))?;
    tmp.write_all(bytes).map_err(|e| io_err("write temp file", e))?;
    let _ = tmp.as_file().sync_data();
    crate::filesystem::persist_temp_file_atomic(tmp, path)
        .map_err(|e| io_err("commit file", e.error))?;
    crate::filesystem::restrict_owner_only_file(path);
    Ok(())
}

fn compute_file_etag(meta: &fs::Metadata) -> String {
    let mtime = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis())
        .unwrap_or(0);
    format!("{}-{}", meta.len(), mtime)
}

fn summarize(session_id: &str, v: &Value, bytes: u64) -> Value {
    let s = |p: Option<&Value>| p.and_then(|x| x.as_str()).unwrap_or("").to_string();
    let len_of = |key: &str| v.get(key).and_then(|x| x.as_array()).map(|a| a.len()).unwrap_or(0);
    let platform = {
        let p = s(v.get("platform"));
        if p.is_empty() {
            "gemini".to_string()
        } else {
            p
        }
    };
    json!({
        "sessionId": session_id,
        "updatedAtMs": v.get("updatedAtMs").and_then(|x| x.as_u64()).unwrap_or_else(now_ms),
        "platform": platform,
        "conversationKey": s(v.get("binding").and_then(|b| b.get("conversationKey"))),
        "title": s(v.get("title")),
        "projectName": s(v.get("projectName")),
        "round": v.get("round").and_then(|x| x.as_u64()).unwrap_or(0),
        "state": s(v.get("state")),
        "messageCount": len_of("messages"),
        "logCount": len_of("logs"),
        "bytes": bytes,
    })
}

impl AccountHistoryStore {
    pub fn new(root: PathBuf) -> Self {
        Self {
            root,
            uploads: Mutex::new(HashMap::new()),
            account_locks: Mutex::new(HashMap::new()),
            read_cache: Mutex::new(VecDeque::with_capacity(MAX_READ_CACHE_ENTRIES)),
        }
    }

    fn lock_account(&self, key: &str) -> Arc<Mutex<()>> {
        let mut map = self.account_locks.lock().unwrap();
        map.entry(key.to_string())
            .or_insert_with(|| Arc::new(Mutex::new(())))
            .clone()
    }

    pub fn prune_stale_uploads(&self, current_ms: u64) -> usize {
        let mut uploads = self.uploads.lock().unwrap();
        let before = uploads.len();
        uploads.retain(|_, up| current_ms.saturating_sub(up.updated_at_ms) < PENDING_UPLOAD_TTL_MS);
        before.saturating_sub(uploads.len())
    }

    pub fn pending_upload_count(&self) -> usize {
        self.uploads.lock().unwrap().len()
    }

    fn invalidate_read_cache(&self, cache_key: &str) {
        let mut cache = self.read_cache.lock().unwrap();
        cache.retain(|entry| entry.cache_key != cache_key);
    }

    fn load_indexed_checkpoint(
        &self,
        cache_key: &str,
        path: &Path,
    ) -> HostResult<Option<(String, Arc<IndexedCheckpointText>)>> {
        let Ok(meta) = fs::metadata(path) else {
            return Ok(None);
        };
        let etag = compute_file_etag(&meta);
        let now = now_ms();

        {
            let mut cache = self.read_cache.lock().unwrap();
            cache.retain(|entry| now.saturating_sub(entry.cached_at_ms) < READ_CACHE_TTL_MS);
            if let Some(pos) = cache
                .iter()
                .position(|entry| entry.cache_key == cache_key && entry.etag == etag)
            {
                let mut hit = cache.remove(pos).expect("position verified");
                hit.cached_at_ms = now;
                let indexed = Arc::clone(&hit.indexed);
                cache.push_back(hit);
                return Ok(Some((etag, indexed)));
            }
        }

        let Ok(text) = fs::read_to_string(path) else {
            return Ok(None);
        };
        let fresh_etag = fs::metadata(path)
            .ok()
            .map(|m| compute_file_etag(&m))
            .unwrap_or(etag);
        let indexed = Arc::new(IndexedCheckpointText::from_string(text));

        {
            let mut cache = self.read_cache.lock().unwrap();
            cache.retain(|entry| entry.cache_key != cache_key);
            while cache.len() >= MAX_READ_CACHE_ENTRIES {
                cache.pop_front();
            }
            cache.push_back(ReadCacheEntry {
                cache_key: cache_key.to_string(),
                etag: fresh_etag.clone(),
                cached_at_ms: now,
                indexed: Arc::clone(&indexed),
            });
        }

        Ok(Some((fresh_etag, indexed)))
    }

    fn account_dir(&self, key: &str) -> PathBuf {
        self.root.join(key)
    }

    fn checkpoint_path(&self, key: &str, session_id: &str) -> PathBuf {
        self.account_dir(key)
            .join("checkpoints")
            .join(format!("{session_id}.json"))
    }

    fn index_path(&self, key: &str) -> PathBuf {
        self.account_dir(key).join("account.json")
    }

    /// Loads `account.json`, rebuilding the session index from `checkpoints/` when missing or corrupt.
    fn load_account(&self, key: &str) -> Map<String, Value> {
        if let Ok(text) = fs::read_to_string(self.index_path(key)) {
            if let Ok(Value::Object(obj)) = serde_json::from_str::<Value>(&text) {
                if obj.get("sessions").map(|s| s.is_object()).unwrap_or(false) {
                    return obj;
                }
            }
        }
        let mut sessions = Map::new();
        if let Ok(rd) = fs::read_dir(self.account_dir(key).join("checkpoints")) {
            for entry in rd.flatten() {
                let path = entry.path();
                if path.extension().and_then(|e| e.to_str()) != Some("json") {
                    continue;
                }
                let Some(stem) = path.file_stem().and_then(|s| s.to_str()) else {
                    continue;
                };
                let Ok(text) = fs::read_to_string(&path) else {
                    continue;
                };
                if let Ok(v) = serde_json::from_str::<Value>(&text) {
                    if v.is_object() {
                        sessions.insert(stem.to_string(), summarize(stem, &v, text.len() as u64));
                    }
                }
            }
        }
        let now = now_ms();
        let mut obj = Map::new();
        obj.insert("accountKey".into(), json!(key));
        obj.insert("label".into(), json!(""));
        obj.insert("firstSeenAtMs".into(), json!(now));
        obj.insert("lastSeenAtMs".into(), json!(now));
        obj.insert("sessions".into(), Value::Object(sessions));
        obj
    }

    fn save_account(&self, key: &str, obj: &Map<String, Value>) -> HostResult<()> {
        let text = serde_json::to_vec_pretty(&Value::Object(obj.clone()))
            .map_err(|e| io_err("serialize account index", e))?;
        write_atomic(&self.index_path(key), &text)
    }

    fn sessions_mut(obj: &mut Map<String, Value>) -> &mut Map<String, Value> {
        if !obj.get("sessions").map(|s| s.is_object()).unwrap_or(false) {
            obj.insert("sessions".into(), Value::Object(Map::new()));
        }
        obj.get_mut("sessions")
            .and_then(|s| s.as_object_mut())
            .expect("sessions object ensured")
    }

    /// `history.put`: receives one ordered chunk of a checkpoint JSON document; commits on the last chunk.
    pub fn put_chunk(&self, params: &Value) -> HostResult<Value> {
        let key = normalize_account_key(str_param(params, "accountKey")?)?;
        let session_id = validate_session_id(str_param(params, "sessionId")?)?.to_string();
        let upload_id = str_param(params, "uploadId")?.to_string();
        let index = params
            .get("index")
            .and_then(|v| v.as_u64())
            .ok_or_else(|| HostError::invalid_args("history.put requires integer 'index'"))?;
        let count = params
            .get("count")
            .and_then(|v| v.as_u64())
            .filter(|c| *c >= 1 && *c <= MAX_CHUNKS)
            .ok_or_else(|| HostError::invalid_args("history.put requires 'count' in 1..=4096"))?;
        let data = params
            .get("data")
            .and_then(|v| v.as_str())
            .ok_or_else(|| HostError::invalid_args("history.put requires string 'data'"))?;
        if index >= count {
            return Err(HostError::invalid_args("history.put chunk index out of range"));
        }
        let label = params
            .get("accountLabel")
            .and_then(|v| v.as_str())
            .map(|s| s.chars().take(160).collect::<String>());

        let now = now_ms();
        let upload_key = format!("{key}|{session_id}");
        let full = {
            let mut uploads = self.uploads.lock().unwrap();
            uploads
                .retain(|_, up| now.saturating_sub(up.updated_at_ms) < PENDING_UPLOAD_TTL_MS);
            if index == 0 {
                uploads.insert(
                    upload_key.clone(),
                    PendingUpload {
                        upload_id: upload_id.clone(),
                        count,
                        next_index: 0,
                        updated_at_ms: now,
                        buf: String::with_capacity(
                            (count as usize).saturating_mul(data.len()).min(16 * 1024 * 1024),
                        ),
                    },
                );
            }
            let Some(up) = uploads.get_mut(&upload_key) else {
                return Err(HostError::invalid_args("history.put chunk without an open upload"));
            };
            if up.upload_id != upload_id || up.count != count || up.next_index != index {
                uploads.remove(&upload_key);
                return Err(HostError::invalid_args("history.put chunk out of order"));
            }
            up.buf.push_str(data);
            up.updated_at_ms = now;
            up.next_index += 1;
            if up.next_index < up.count {
                return Ok(json!({ "ok": true, "committed": false, "received": index + 1 }));
            }
            uploads.remove(&upload_key).map(|u| u.buf).unwrap_or_default()
        };

        let value: Value = serde_json::from_str(&full)
            .map_err(|e| HostError::invalid_args(format!("history.put payload is not valid JSON: {e}")))?;
        let Some(obj) = value.as_object() else {
            return Err(HostError::invalid_args("history.put payload must be a JSON object"));
        };
        if obj.get("sessionId").and_then(|v| v.as_str()) != Some(session_id.as_str()) {
            return Err(HostError::invalid_args("history.put payload sessionId mismatch"));
        }

        // Serialize disk mutations per accountKey rather than holding the global uploads mutex.
        let acct_lock = self.lock_account(&key);
        let _guard = acct_lock.lock().unwrap();
        let acc_dir = self.account_dir(&key);
        let dir = acc_dir.join("checkpoints");
        fs::create_dir_all(&dir).map_err(|e| io_err("create account dir", e))?;
        crate::filesystem::restrict_owner_only_dir(&acc_dir);
        let path = self.checkpoint_path(&key, &session_id);
        self.backup_existing(&key, &session_id, &path);
        write_atomic(&path, full.as_bytes())?;
        self.invalidate_read_cache(&upload_key);

        let mut account = self.load_account(&key);
        let commit_now = now_ms();
        account.insert("accountKey".into(), json!(key));
        account.insert("lastSeenAtMs".into(), json!(commit_now));
        if let Some(l) = label.filter(|l| !l.trim().is_empty()) {
            account.insert("label".into(), json!(l));
        }
        let summary = summarize(&session_id, &value, full.len() as u64);
        Self::sessions_mut(&mut account).insert(session_id.clone(), summary);
        self.save_account(&key, &account)?;
        Ok(json!({ "ok": true, "committed": true, "bytes": full.len() }))
    }

    /// Copies the previous version once per UTC day so a bad overwrite (e.g. a DOM-reconstructed
    /// checkpoint replacing a rich one) can always be recovered manually.
    fn backup_existing(&self, key: &str, session_id: &str, current: &Path) {
        if !current.exists() {
            return;
        }
        let dir = self.account_dir(key).join("backups");
        if fs::create_dir_all(&dir).is_err() {
            return;
        }
        let day = now_ms() / MS_PER_DAY;
        let target = dir.join(format!("{session_id}.d{day}.json"));
        if !target.exists() {
            let _ = fs::copy(current, &target);
        }
        let prefix = format!("{session_id}.d");
        let mut days: Vec<(u64, PathBuf)> = Vec::new();
        if let Ok(rd) = fs::read_dir(&dir) {
            for entry in rd.flatten() {
                let name = entry.file_name().to_string_lossy().to_string();
                if let Some(rest) = name.strip_prefix(&prefix) {
                    if let Some(num) = rest.strip_suffix(".json").and_then(|n| n.parse::<u64>().ok()) {
                        days.push((num, entry.path()));
                    }
                }
            }
        }
        days.sort_by(|a, b| b.0.cmp(&a.0));
        for (_, path) in days.into_iter().skip(BACKUP_KEEP_DAYS) {
            let _ = fs::remove_file(path);
        }
    }

    /// `history.get`: returns one chunk of a stored checkpoint document in O(1) per cached chunk.
    pub fn get_chunk(&self, params: &Value) -> HostResult<Value> {
        let key = normalize_account_key(str_param(params, "accountKey")?)?;
        let session_id = validate_session_id(str_param(params, "sessionId")?)?.to_string();
        let offset = params.get("offset").and_then(|v| v.as_u64()).unwrap_or(0) as usize;
        let cache_key = format!("{key}|{session_id}");
        let path = self.checkpoint_path(&key, &session_id);

        let acct_lock = self.lock_account(&key);
        let _guard = acct_lock.lock().unwrap();

        let Some((etag, indexed)) = self.load_indexed_checkpoint(&cache_key, &path)? else {
            return Ok(json!({ "exists": false }));
        };

        let total = indexed.total_chars;
        let (slice, next) = indexed.slice_chars(offset, HISTORY_CHUNK_CHARS);
        Ok(json!({
            "exists": true,
            "total": total,
            "offset": offset,
            "data": slice,
            "done": next >= total,
            "etag": etag,
        }))
    }

    /// `history.list`: summaries of one account's checkpoints, newest first.
    pub fn list(&self, params: &Value) -> HostResult<Value> {
        let key = normalize_account_key(str_param(params, "accountKey")?)?;
        let acct_lock = self.lock_account(&key);
        let _guard = acct_lock.lock().unwrap();
        if !self.account_dir(&key).exists() {
            return Ok(json!({ "exists": false, "items": [], "total": 0, "truncated": false }));
        }
        let account = self.load_account(&key);
        let mut items: Vec<Value> = account
            .get("sessions")
            .and_then(|s| s.as_object())
            .map(|m| m.values().cloned().collect())
            .unwrap_or_default();
        items.sort_by(|a, b| {
            let au = a.get("updatedAtMs").and_then(|v| v.as_u64()).unwrap_or(0);
            let bu = b.get("updatedAtMs").and_then(|v| v.as_u64()).unwrap_or(0);
            bu.cmp(&au)
        });
        let total = items.len();
        let truncated = total > MAX_LIST_ITEMS;
        items.truncate(MAX_LIST_ITEMS);
        Ok(json!({
            "exists": true,
            "accountKey": key,
            "label": account.get("label").cloned().unwrap_or(json!("")),
            "items": items,
            "total": total,
            "truncated": truncated,
        }))
    }

    /// `history.delete`: removes a checkpoint (keeping one `.deleted.json` safety copy).
    pub fn delete(&self, params: &Value) -> HostResult<Value> {
        let key = normalize_account_key(str_param(params, "accountKey")?)?;
        let session_id = validate_session_id(str_param(params, "sessionId")?)?.to_string();
        let cache_key = format!("{key}|{session_id}");
        let acct_lock = self.lock_account(&key);
        let _guard = acct_lock.lock().unwrap();
        let path = self.checkpoint_path(&key, &session_id);
        let existed = path.exists();
        if existed {
            let backups = self.account_dir(&key).join("backups");
            let _ = fs::create_dir_all(&backups);
            let safety = backups.join(format!("{session_id}.deleted.json"));
            if fs::rename(&path, &safety).is_err() {
                let _ = fs::copy(&path, &safety);
                fs::remove_file(&path).map_err(|e| io_err("remove checkpoint", e))?;
            }
        }
        self.invalidate_read_cache(&cache_key);
        if self.index_path(&key).exists() || existed {
            let mut account = self.load_account(&key);
            Self::sessions_mut(&mut account).remove(&session_id);
            self.save_account(&key, &account)?;
        }
        Ok(json!({ "ok": true, "deleted": existed }))
    }

    /// `history.accounts`: one entry per account database on this machine.
    pub fn list_accounts(&self) -> HostResult<Value> {
        let mut out: Vec<Value> = Vec::new();
        if let Ok(rd) = fs::read_dir(&self.root) {
            for entry in rd.flatten() {
                if !entry.path().is_dir() {
                    continue;
                }
                let name = entry.file_name().to_string_lossy().to_string();
                let Ok(key) = normalize_account_key(&name) else {
                    continue;
                };
                let acct_lock = self.lock_account(&key);
                let _guard = acct_lock.lock().unwrap();
                let account = self.load_account(&key);
                let sessions = account.get("sessions").and_then(|s| s.as_object());
                let latest = sessions
                    .map(|m| {
                        m.values()
                            .filter_map(|v| v.get("updatedAtMs").and_then(|x| x.as_u64()))
                            .max()
                            .unwrap_or(0)
                    })
                    .unwrap_or(0);
                out.push(json!({
                    "accountKey": key,
                    "label": account.get("label").cloned().unwrap_or(json!("")),
                    "sessionCount": sessions.map(|m| m.len()).unwrap_or(0),
                    "lastSeenAtMs": account.get("lastSeenAtMs").cloned().unwrap_or(json!(0)),
                    "latestUpdatedAtMs": latest,
                }));
            }
        }
        out.sort_by(|a, b| {
            let au = a.get("latestUpdatedAtMs").and_then(|v| v.as_u64()).unwrap_or(0);
            let bu = b.get("latestUpdatedAtMs").and_then(|v| v.as_u64()).unwrap_or(0);
            bu.cmp(&au)
        });
        Ok(json!({ "accounts": out }))
    }
}
