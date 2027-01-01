use super::{available_modes_payload, AcpSessionState};
use crate::agent_cli::client::{http_json_request, try_read_running_daemon, DockClientConfig};
use crate::dock::WebModelSelection;
use crate::mcp_server::daemon_state::DaemonRecord;
use serde::Deserialize;
use serde_json::{json, Value};
use std::time::Duration;

const CHANNELS: [(&str, &str); 3] = [
    ("gemini-web", "Gemini Web (GCB Dock)"),
    ("aistudio", "Google AI Studio (GCB Dock)"),
    ("auto", "Auto (GCB Dock Default)"),
];

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Model {
    name: String,
    primary_label: String,
    #[serde(default)]
    auto: bool,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Level {
    label: String,
    submenu_parent: String,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Catalog {
    current_model: Option<String>,
    models: Vec<Model>,
    levels: Vec<Level>,
    source: String,
}

pub(super) fn is_orca(cfg: &DockClientConfig) -> bool {
    cfg.client_name.eq_ignore_ascii_case("orca-acp")
}

pub(super) fn discover(cfg: &DockClientConfig, target: &str) -> Catalog {
    // Session creation must also work offline, without launching a browser.
    if channel(target) != "gemini-web"
        && !(is_orca(cfg) && cfg.default_target.as_deref().map(channel) == Some("gemini-web"))
    {
        return Catalog::default();
    }
    try_read_running_daemon(cfg)
        .filter(|d| d.extension_connected)
        .and_then(|d| read_catalog(&d, &cfg.client_name, false))
        .unwrap_or_default()
}

pub(super) fn read_catalog(daemon: &DaemonRecord, client: &str, probe: bool) -> Option<Catalog> {
    let path = if probe {
        "/dock/models?probe=1"
    } else {
        "/dock/models"
    };
    let (200, body) = http_json_request(
        daemon,
        "GET",
        path,
        client,
        None,
        None,
        Duration::from_secs(if probe { 3 } else { 7 }),
    )
    .ok()?
    else {
        return None;
    };
    let catalog: Catalog = serde_json::from_value(body).ok()?;
    if probe && catalog.source != "probe" {
        return None;
    }
    Some(catalog)
}

fn web_id(name: &str) -> String {
    // Never confuse Gemini's Auto model with Dock's auto-routing target.
    format!("gemini-web:{}", name.to_lowercase())
}

fn preset_id(model: &Model, level: &Level) -> String {
    format!("{}:{}", web_id(&model.name), level.label.to_lowercase())
}

fn channel(target: &str) -> &str {
    match target {
        "gemini" => "gemini-web",
        "ai-studio" | "google-ai-studio" => "aistudio",
        other => other,
    }
}

impl AcpSessionState {
    // Orca's custom ACP catalog only learns thought_level for the active model.
    // Offer the other choices as single writes too, including before the first prompt.
    fn presets(&self) -> impl Iterator<Item = (&Model, &Level)> {
        self.catalog
            .models
            .iter()
            .filter(|m| self.orca && !m.auto)
            .flat_map(|m| self.catalog.levels.iter().map(move |level| (m, level)))
    }

    pub(super) fn needs_catalog(&self) -> bool {
        channel(&self.target) == "gemini-web" && self.catalog.models.is_empty()
    }

    fn web_model(&self) -> Option<&Model> {
        if channel(&self.target) != "gemini-web" {
            return None;
        }
        let name = match self.model.as_deref() {
            Some(name) => name,
            None if self.orca && self.catalog.source == "live" => {
                self.catalog.current_model.as_deref()?
            }
            None => return None,
        };
        self.catalog.models.iter().find(|m| m.name == name)
    }

    pub(super) fn initialize_model(&mut self) {
        if channel(&self.target) != "gemini-web" {
            return;
        }
        let Some(name) = self.model.clone() else {
            return;
        };
        let item = self.catalog.models.iter().find(|m| {
            m.name.eq_ignore_ascii_case(&name) || m.primary_label == name || web_id(&m.name) == name
        });
        if let Some(selection) = self.selection.as_mut() {
            // Menu titles can change independently of the displayed model name.
            if let Some(item) = item {
                selection.primary_label = item.primary_label.clone();
                self.model = Some(item.name.clone());
                selection.current_label = if let Some(level) = &selection.submenu_label {
                    format!("{} {level}", item.name)
                } else {
                    item.name.clone()
                };
            }
            return;
        }
        let label = item.map(|m| m.name.clone()).unwrap_or(name);
        self.model = Some(label.clone());
        self.selection = Some(WebModelSelection {
            current_label: label.clone(),
            primary_label: item.map(|m| m.primary_label.clone()).unwrap_or(label),
            submenu_parent: None,
            submenu_label: None,
        });
    }

    pub(super) fn session_result(&self) -> Value {
        let mut options = Vec::new();
        let mut models = Vec::new();
        let target = channel(&self.target);
        let mut current = if target == "gemini-web" {
            self.model
                .as_deref()
                .map(web_id)
                .unwrap_or_else(|| target.into())
        } else {
            target.into()
        };
        let selected_level = self
            .selection
            .as_ref()
            .and_then(|s| s.submenu_label.as_deref());
        let mut add = |id: &str, name: &str| {
            options.push(json!({ "value": id, "name": name }));
            models.push(json!({ "modelId": id, "name": name }));
        };
        for (id, name) in CHANNELS {
            if id == "gemini-web" && self.orca && self.catalog.source == "live" {
                if let Some(page) = &self.catalog.current_model {
                    add(id, &format!("Gemini Web (page · {page})"));
                    continue;
                }
            }
            add(id, name);
        }
        if target == "gemini-web" || (self.orca && !self.catalog.models.is_empty()) {
            let suffix = if self.catalog.source == "cached" {
                " (cached)"
            } else {
                ""
            };
            for item in &self.catalog.models {
                add(
                    &web_id(&item.name),
                    &format!("Gemini Web · {}{suffix}", item.name),
                );
            }
            for (model, level) in self.presets() {
                let id = preset_id(model, level);
                if self.level_preset
                    && self.model.as_ref() == Some(&model.name)
                    && selected_level == Some(level.label.as_str())
                {
                    current = id.clone();
                }
                add(
                    &id,
                    &format!("Gemini Web · {} · {}{suffix}", model.name, level.label),
                );
            }
            if let Some(name) = self
                .model
                .as_ref()
                .filter(|_| target == "gemini-web" && self.web_model().is_none())
            {
                add(&current, &format!("Gemini Web · {name} (unverified)"));
            }
        }
        if !CHANNELS.iter().any(|(id, _)| *id == target) {
            add(target, target);
        }
        let mut config = vec![json!({
            "id": "model", "name": "Platform / Model", "category": "model", "type": "select",
            "currentValue": current, "options": options
        })];
        let show_levels =
            self.web_model().is_some_and(|m| !m.auto) && !self.catalog.levels.is_empty();
        // Even if the menu became unavailable, keep a persisted override visible and clearable.
        if show_levels || selected_level.is_some() {
            let mut levels = vec![json!({ "value": "_page", "name": "Use page setting" })];
            let offered = if show_levels {
                self.catalog.levels.as_slice()
            } else {
                &[]
            };
            for level in offered {
                levels.push(json!({ "value": level.label.to_lowercase(), "name": level.label }));
            }
            if let Some(label) =
                selected_level.filter(|s| !offered.iter().any(|l| l.label.eq_ignore_ascii_case(s)))
            {
                levels.push(json!({ "value": label.to_lowercase(), "name": format!("{label} (unverified)") }));
            }
            config.push(json!({
                "id": "thought_level", "name": "Thinking level", "category": "thought_level",
                "type": "select", "currentValue": selected_level.unwrap_or("_page").to_lowercase(),
                "options": levels
            }));
        }
        let modes = available_modes_payload(&self.mode);
        config.push(json!({
            "id": "mode", "name": "Permission Mode", "category": "mode", "type": "select",
            "currentValue": modes["currentModeId"],
            "options": [
                { "value": "edit", "name": "Edit" },
                { "value": "agent", "name": "Agent (Auto-Approve Safe Edits)" },
                { "value": "ask", "name": "Read-Only" }
            ]
        }));
        json!({
            "sessionId": self.session_id, "modes": modes,
            "models": { "currentModelId": current, "availableModels": models },
            "configOptions": config
        })
    }

    pub(super) fn configure(
        &mut self,
        key: &str,
        value: &str,
        legacy: bool,
    ) -> Result<(), &'static str> {
        if value.trim().is_empty() {
            return Err("Empty option value");
        }
        match key {
            "mode" => {
                self.mode = match value {
                    "ask" | "read_only" => "read_only",
                    "agent" => "agent",
                    "edit" => "edit",
                    _ => return Err("Unknown permission mode"),
                }
                .into();
            }
            "model" => {
                let preset = self
                    .presets()
                    .find(|(m, l)| preset_id(m, l) == value)
                    .map(|(m, l)| (m.name.clone(), l.clone()));
                let (target, model) = if CHANNELS.iter().any(|(id, _)| *id == channel(value)) {
                    (channel(value).to_owned(), None)
                } else if let Some((name, _)) = &preset {
                    ("gemini-web".into(), Some(name.clone()))
                } else if let Some(item) = self.catalog.models.iter().find(|m| {
                    (channel(&self.target) == "gemini-web" || self.orca)
                        && (web_id(&m.name) == value
                            || m.name.eq_ignore_ascii_case(value)
                            || m.primary_label == value)
                }) {
                    ("gemini-web".into(), Some(item.name.clone()))
                } else if legacy
                    && channel(&self.target) == "gemini-web"
                    && !value.starts_with("gemini-web:")
                {
                    // Older set_model clients sent an unqualified page label.
                    (self.target.clone(), Some(value.into()))
                } else {
                    return Err("Unknown or unavailable web model");
                };
                if channel(&self.target) != target {
                    // A parked tab cannot change platform.
                    self.conv_id = None;
                } else if model == self.model && preset.is_none() && !self.level_preset {
                    return Ok(());
                }
                self.target = target;
                self.model = model;
                self.selection = None;
                self.initialize_model();
                self.level_preset = preset.is_some();
                if let Some((_, level)) = preset {
                    self.apply_level(Some(&level))?;
                }
            }
            "thought_level" => {
                let clearing = value == "_page"
                    && self
                        .selection
                        .as_ref()
                        .is_some_and(|s| s.submenu_label.is_some());
                if !clearing
                    && (!self.web_model().is_some_and(|m| !m.auto)
                        || self.catalog.levels.is_empty())
                {
                    return Err("Thinking level is unavailable for this model");
                }
                let level = if value == "_page" {
                    None
                } else {
                    Some(
                        self.catalog
                            .levels
                            .iter()
                            .find(|l| l.label.to_lowercase() == value)
                            .ok_or("Unknown thinking level")?
                            .clone(),
                    )
                };
                // Leave a default route unpinned until the user requests an explicit
                // level. Then verify both the observed model and level at send time.
                if self.model.is_none() {
                    if level.is_none() {
                        return Ok(());
                    }
                    self.model = self.web_model().map(|m| m.name.clone());
                    self.initialize_model();
                }
                // Some clients echo the selected preset's level after setting the model.
                if self.level_preset
                    && level.as_ref().map(|l| &l.label)
                        == self
                            .selection
                            .as_ref()
                            .and_then(|s| s.submenu_label.as_ref())
                {
                    return Ok(());
                }
                self.apply_level(level.as_ref())?;
                self.level_preset = false;
            }
            _ => return Err("Unknown configId"),
        }
        Ok(())
    }

    fn apply_level(&mut self, level: Option<&Level>) -> Result<(), &'static str> {
        let selection = self.selection.as_mut().ok_or("No Gemini model selected")?;
        let name = self.model.as_deref().ok_or("No Gemini model selected")?;
        selection.current_label = match level {
            Some(level) => format!("{name} {}", level.label),
            None => name.into(),
        };
        selection.submenu_parent = level.map(|l| l.submenu_parent.clone());
        selection.submenu_label = level.map(|l| l.label.clone());
        Ok(())
    }
}
