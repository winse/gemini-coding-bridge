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

const DEFAULT_WEB_LEVELS: [(&str, &str); 3] = [
    ("Low", "Thinking level"),
    ("Medium", "Thinking level"),
    ("High", "Thinking level"),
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
    let catalog = try_read_running_daemon(cfg)
        .filter(|d| d.extension_connected)
        .and_then(|d| read_catalog(&d, &cfg.client_name, false))
        .unwrap_or_default();
    with_default_web_levels(catalog, target)
}

fn with_default_web_levels(mut catalog: Catalog, target: &str) -> Catalog {
    // Orca can create its first ACP session while the worker tab is busy or
    // unavailable. In that case Dock returns a cached model list that may
    // predate the submenu snapshot and therefore has no effort levels. The
    // Gemini Web models all expose the same Low/Medium/High control, so keep
    // the ACP picker usable until a live catalog is available again.
    if channel(target) == "gemini-web"
        && catalog.levels.is_empty()
        && catalog.models.iter().any(|model| !model.auto)
    {
        catalog.levels = DEFAULT_WEB_LEVELS
            .into_iter()
            .map(|(label, submenu_parent)| Level {
                label: label.to_string(),
                submenu_parent: submenu_parent.to_string(),
            })
            .collect();
    }
    catalog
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

fn channel(target: &str) -> &str {
    match target {
        "gemini" => "gemini-web",
        "ai-studio" | "google-ai-studio" => "aistudio",
        other => other,
    }
}

impl AcpSessionState {
    /// Orca builds its model catalog from the first disposable session.  A
    /// generic `gemini-web` current model leaves every concrete model with an
    /// unknown effort list because custom ACP agents do not run Orca's effort
    /// probe.  Pin that first session to the model currently shown by Dock so
    /// the thought-level options seed the selected model's effort list.
    pub(super) fn select_orca_page_model(&mut self) {
        if !self.orca
            || self.model.is_some()
            || channel(&self.target) != "gemini-web"
            || self.catalog.source != "live"
        {
            return;
        }
        self.model = self.catalog.current_model.clone();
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
        let current = if target == "gemini-web" {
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
        let effort_metadata = |model: Option<&Model>| {
            let Some(_model) = model.filter(|model| !model.auto) else {
                return Value::Null;
            };
            if self.catalog.levels.is_empty() {
                return Value::Null;
            }
            // T3's ACP registry adapter reads `reasoningEfforts` as labeled
            // choices. A string-only array is silently ignored, which makes
            // every model appear to have no reasoning control.
            let reasoning_efforts: Vec<Value> = self
                .catalog
                .levels
                .iter()
                .map(|level| {
                    json!({
                        "value": level.label.to_lowercase(),
                        "label": level.label
                    })
                })
                .collect();
            // Orca renders the per-model effort control from the complete
            // `_meta` shape.  `reasoningEfforts` declares the choices, while
            // `reasoningEffort` identifies the level currently in force.
            // Dock does not expose a page-level effort separately, so use the
            // explicit session override when present and otherwise the first
            // advertised level as the page default.
            let current_effort = selected_level
                .and_then(|selected| {
                    self.catalog
                        .levels
                        .iter()
                        .find(|level| level.label.eq_ignore_ascii_case(selected))
                })
                .or_else(|| self.catalog.levels.first())
                .map(|level| level.label.to_lowercase());
            json!({
                // Keep the declaration in ACP _meta so clients that understand
                // model effort metadata can seed every model from one session.
                "supportsReasoningEffort": true,
                "reasoningEffort": current_effort,
                "reasoningEfforts": reasoning_efforts,
                // Keep the compact alias for clients that used the earlier
                // GCB metadata shape.
                "effortOptions": reasoning_efforts
                    .iter()
                    .filter_map(|effort| effort["value"].as_str())
                    .collect::<Vec<_>>()
            })
        };
        let mut add = |id: &str, name: &str, model: Option<&Model>| {
            let metadata = effort_metadata(model);
            let mut option = json!({ "value": id, "name": name });
            if !metadata.is_null() {
                // Orca's initial model probe reads the model choices from
                // `configOptions` before it has a live `models` response.
                // Keep the effort declaration on each choice as well.
                option["_meta"] = metadata.clone();
            }
            options.push(option);
            let mut item = json!({ "modelId": id, "name": name });
            if !metadata.is_null() {
                item["_meta"] = metadata;
            }
            models.push(item);
        };
        for (id, name) in CHANNELS {
            if id == "gemini-web" && self.orca && self.catalog.source == "live" {
                if let Some(page) = &self.catalog.current_model {
                    let page_model = self.catalog.models.iter().find(|model| model.name == *page);
                    add(id, &format!("Gemini Web (page · {page})"), page_model);
                    continue;
                }
            }
            add(id, name, None);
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
                    Some(item),
                );
            }
            if let Some(name) = self
                .model
                .as_ref()
                .filter(|_| target == "gemini-web" && self.web_model().is_none())
            {
                add(&current, &format!("Gemini Web · {name} (unverified)"), None);
            }
        }
        if !CHANNELS.iter().any(|(id, _)| *id == target) {
            add(target, target, None);
        }
        let mut config = vec![json!({
            "id": "model", "name": "Platform / Model", "category": "model", "type": "select",
            "currentValue": current, "options": options
        })];
        // T3's ACP registry probe only materializes the per-model reasoning
        // control when the initial config list also contains a thought-level
        // option.  A newly created Orca/T3 session starts on the generic
        // `gemini-web` channel before the client selects a concrete model, so
        // `web_model()` is still `None` at this point.  Advertise the shared
        // web levels whenever the catalog has at least one concrete model.
        // The model metadata above still keeps the control absent for Auto.
        let show_levels = (!self.catalog.levels.is_empty()
            && (self.web_model().is_some_and(|m| !m.auto)
                || (channel(&self.target) == "gemini-web"
                    && self.catalog.models.iter().any(|m| !m.auto))))
            || selected_level.is_some();
        // Even if the menu became unavailable, keep a persisted override visible and clearable.
        if show_levels {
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
                let (target, model) = if CHANNELS.iter().any(|(id, _)| *id == channel(value)) {
                    (channel(value).to_owned(), None)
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
                    self.resume_candidate = None;
                } else if model == self.model {
                    return Ok(());
                }
                self.target = target;
                self.model = model;
                self.selection = None;
                self.initialize_model();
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
                self.apply_level(level.as_ref())?;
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

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicBool;
    use std::sync::Arc;

    #[test]
    fn cached_web_models_get_default_effort_levels() {
        let catalog = Catalog {
            current_model: Some("Neon".into()),
            models: vec![
                Model {
                    name: "Auto".into(),
                    primary_label: "Auto".into(),
                    auto: true,
                },
                Model {
                    name: "Helium".into(),
                    primary_label: "Everyday help".into(),
                    auto: false,
                },
                Model {
                    name: "Neon".into(),
                    primary_label: "Deeper analysis".into(),
                    auto: false,
                },
            ],
            levels: Vec::new(),
            source: "cached".into(),
        };

        let catalog = with_default_web_levels(catalog, "gemini-web");
        assert_eq!(
            catalog
                .levels
                .iter()
                .map(|level| level.label.as_str())
                .collect::<Vec<_>>(),
            ["Low", "Medium", "High"]
        );
    }

    #[test]
    fn auto_only_catalog_does_not_get_effort_levels() {
        let catalog = Catalog {
            models: vec![Model {
                name: "Auto".into(),
                primary_label: "Auto".into(),
                auto: true,
            }],
            source: "cached".into(),
            ..Catalog::default()
        };

        let catalog = with_default_web_levels(catalog, "gemini-web");
        assert!(catalog.levels.is_empty());
    }

    #[test]
    fn generic_web_session_seeds_thought_level_for_acp_model_probe() {
        let session = AcpSessionState {
            session_id: "probe".into(),
            cwd: String::new(),
            target: "gemini-web".into(),
            model: None,
            selection: None,
            catalog: Catalog {
                models: vec![Model {
                    name: "Helium".into(),
                    primary_label: "Helium".into(),
                    auto: false,
                }],
                levels: DEFAULT_WEB_LEVELS
                    .into_iter()
                    .map(|(label, submenu_parent)| Level {
                        label: label.into(),
                        submenu_parent: submenu_parent.into(),
                    })
                    .collect(),
                ..Catalog::default()
            },
            orca: false,
            mode: "edit".into(),
            conv_id: None,
            resume_candidate: None,
            active_task_id: None,
            cancel_flag: Arc::new(AtomicBool::new(false)),
        };

        let result = session.session_result();
        let options = result["configOptions"]
            .as_array()
            .unwrap();
        assert_eq!(options[1]["id"], "thought_level");
        assert_eq!(options[1]["currentValue"], "_page");
        let helium = options[0]["options"]
            .as_array()
            .unwrap()
            .iter()
            .find(|option| option["value"] == "gemini-web:helium")
            .unwrap();
        assert_eq!(
            helium["_meta"]["reasoningEfforts"],
            json!([
                { "value": "low", "label": "Low" },
                { "value": "medium", "label": "Medium" },
                { "value": "high", "label": "High" }
            ])
        );
    }
}
