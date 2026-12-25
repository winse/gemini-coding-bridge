use crate::workspace::now_ms;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::fs;
use std::path::{Path, PathBuf};

const MAX_OVERRIDE_FILE_BYTES: usize = 256 * 1024;
const ALLOWED_PLATFORMS: &[&str] = &["gemini", "aistudio", "chatgpt", "flow"];

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SelectorOverridesSnapshot {
    pub path: String,
    pub exists: bool,
    pub valid: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    pub updated_at_ms: u64,
    pub overrides: Value,
}

/// Resolves `~/.gcb/selector-overrides.json` (or `GCB_SELECTOR_OVERRIDES_PATH` / `GCB_HOME_OVERRIDE`).
pub fn resolve_selector_overrides_path(home_override: Option<&Path>) -> PathBuf {
    if let Ok(explicit) = std::env::var("GCB_SELECTOR_OVERRIDES_PATH") {
        let trimmed = explicit.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }
    if let Some(h) = home_override {
        return h.join(".gcb").join("selector-overrides.json");
    }
    if let Ok(h) = std::env::var("GCB_HOME_OVERRIDE") {
        let trimmed = h.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed)
                .join(".gcb")
                .join("selector-overrides.json");
        }
    }
    let home = std::env::var("USERPROFILE")
        .or_else(|_| std::env::var("HOME"))
        .map(PathBuf::from)
        .unwrap_or_else(|_| PathBuf::from("."));
    home.join(".gcb").join("selector-overrides.json")
}

fn sanitize_selector_list(val: &Value) -> Option<Vec<String>> {
    match val {
        Value::String(s) => {
            let trimmed = s.trim();
            if trimmed.is_empty() || trimmed.len() > 512 {
                None
            } else {
                Some(vec![trimmed.to_string()])
            }
        }
        Value::Array(arr) => {
            let mut out = Vec::new();
            for item in arr.iter().take(32) {
                if let Some(s) = item.as_str() {
                    let trimmed = s.trim();
                    if !trimmed.is_empty() && trimmed.len() <= 512 && !out.contains(&trimmed.to_string()) {
                        out.push(trimmed.to_string());
                    }
                }
            }
            if out.is_empty() {
                None
            } else {
                Some(out)
            }
        }
        _ => None,
    }
}

fn sanitize_anchor_override(val: &Value) -> Option<Value> {
    if let Some(list) = sanitize_selector_list(val) {
        return Some(json!({ "primary": list, "mode": "prepend" }));
    }
    let obj = val.as_object()?;
    let mut out = Map::new();
    for tier in ["primary", "fallback", "semantic"] {
        if let Some(raw_tier) = obj.get(tier) {
            if let Some(list) = sanitize_selector_list(raw_tier) {
                out.insert(tier.to_string(), Value::Array(list.into_iter().map(Value::String).collect()));
            }
        }
    }
    if out.is_empty() {
        return None;
    }
    let mode = obj
        .get("mode")
        .and_then(Value::as_str)
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| s == "replace" || s == "prepend")
        .unwrap_or_else(|| "prepend".to_string());
    out.insert("mode".to_string(), Value::String(mode));
    Some(Value::Object(out))
}

fn sanitize_overrides_root(raw: &Value) -> Result<Value, String> {
    let root_obj = raw
        .as_object()
        .ok_or_else(|| "Root of selector-overrides.json must be a JSON object".to_string())?;
    // Allow either `{ "gemini": { ... } }` or `{ "platforms": { "gemini": { ... } } }`
    let source_map = root_obj
        .get("platforms")
        .and_then(Value::as_object)
        .unwrap_or(root_obj);

    let mut clean_platforms = Map::new();
    for (plat_key, plat_val) in source_map {
        let norm_plat = plat_key.trim().to_ascii_lowercase();
        if !ALLOWED_PLATFORMS.contains(&norm_plat.as_str()) {
            continue;
        }
        let Some(anchors_obj) = plat_val.as_object() else {
            continue;
        };
        let mut clean_anchors = Map::new();
        for (anchor_key, anchor_val) in anchors_obj {
            let trimmed_anchor = anchor_key.trim();
            if trimmed_anchor.is_empty() || trimmed_anchor.len() > 64 {
                continue;
            }
            if let Some(sanitized) = sanitize_anchor_override(anchor_val) {
                clean_anchors.insert(trimmed_anchor.to_string(), sanitized);
            }
        }
        if !clean_anchors.is_empty() {
            clean_platforms.insert(norm_plat, Value::Object(clean_anchors));
        }
    }

    Ok(Value::Object(clean_platforms))
}

/// Loads and validates `~/.gcb/selector-overrides.json` without ever throwing fatal errors on startup/handshake.
pub fn load_selector_overrides_snapshot(path_override: Option<&Path>) -> SelectorOverridesSnapshot {
    let path = path_override
        .map(Path::to_path_buf)
        .unwrap_or_else(|| resolve_selector_overrides_path(None));
    let path_str = path.to_string_lossy().into_owned();

    if !path.is_file() {
        return SelectorOverridesSnapshot {
            path: path_str,
            exists: false,
            valid: true,
            error: None,
            updated_at_ms: 0,
            overrides: json!({}),
        };
    }

    let meta = match fs::metadata(&path) {
        Ok(m) => m,
        Err(e) => {
            return SelectorOverridesSnapshot {
                path: path_str,
                exists: true,
                valid: false,
                error: Some(format!("Failed reading metadata for selector-overrides.json: {e}")),
                updated_at_ms: now_ms(),
                overrides: json!({}),
            };
        }
    };

    let updated_at_ms = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or_else(now_ms);

    if meta.len() as usize > MAX_OVERRIDE_FILE_BYTES {
        return SelectorOverridesSnapshot {
            path: path_str,
            exists: true,
            valid: false,
            error: Some(format!(
                "selector-overrides.json exceeds {MAX_OVERRIDE_FILE_BYTES} byte limit"
            )),
            updated_at_ms,
            overrides: json!({}),
        };
    }

    let raw_str = match fs::read_to_string(&path) {
        Ok(s) => s,
        Err(e) => {
            return SelectorOverridesSnapshot {
                path: path_str,
                exists: true,
                valid: false,
                error: Some(format!("Failed reading selector-overrides.json: {e}")),
                updated_at_ms,
                overrides: json!({}),
            };
        }
    };

    let parsed: Value = match serde_json::from_str(&raw_str) {
        Ok(v) => v,
        Err(e) => {
            return SelectorOverridesSnapshot {
                path: path_str,
                exists: true,
                valid: false,
                error: Some(format!("Invalid JSON in selector-overrides.json: {e}")),
                updated_at_ms,
                overrides: json!({}),
            };
        }
    };

    match sanitize_overrides_root(&parsed) {
        Ok(clean) => SelectorOverridesSnapshot {
            path: path_str,
            exists: true,
            valid: true,
            error: None,
            updated_at_ms,
            overrides: clean,
        },
        Err(err) => SelectorOverridesSnapshot {
            path: path_str,
            exists: true,
            valid: false,
            error: Some(err),
            updated_at_ms,
            overrides: json!({}),
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn loads_valid_and_handles_missing_or_malformed_selector_overrides() {
        let dir = tempdir().unwrap();
        let file = dir.path().join("selector-overrides.json");

        let missing = load_selector_overrides_snapshot(Some(&file));
        assert!(!missing.exists);
        assert!(missing.valid);
        assert_eq!(missing.overrides, json!({}));

        fs::write(&file, "{ not valid json").unwrap();
        let bad = load_selector_overrides_snapshot(Some(&file));
        assert!(bad.exists);
        assert!(!bad.valid);
        assert!(bad.error.is_some());

        fs::write(
            &file,
            r#"{
              "gemini": {
                "composerInputs": ["div.new-editor[contenteditable=\"true\"]"],
                "sendButtons": {
                  "primary": ["button.new-send"],
                  "fallback": ["button[aria-label='Send']"],
                  "mode": "replace"
                }
              },
              "flow": {
                "promptInput": ["textarea[data-flow-hotpatch='1']"]
              },
              "unknown_platform": {
                "composerInputs": ["ignored"]
              }
            }"#,
        )
        .unwrap();
        let ok = load_selector_overrides_snapshot(Some(&file));
        assert!(ok.exists);
        assert!(ok.valid);
        assert!(ok.overrides.get("unknown_platform").is_none());
        assert_eq!(
            ok.overrides["gemini"]["composerInputs"]["primary"],
            json!(["div.new-editor[contenteditable=\"true\"]"])
        );
        assert_eq!(ok.overrides["gemini"]["composerInputs"]["mode"], "prepend");
        assert_eq!(ok.overrides["gemini"]["sendButtons"]["mode"], "replace");
        assert_eq!(
            ok.overrides["flow"]["promptInput"]["primary"],
            json!(["textarea[data-flow-hotpatch='1']"])
        );
        assert_eq!(ok.overrides["flow"]["promptInput"]["mode"], "prepend");
    }
}
