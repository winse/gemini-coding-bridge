pub mod coordinator;
pub mod events;
pub mod mailbox;
pub mod session_store;

/// Exact Gemini menu labels. The task's legacy `model` is the short display name.
#[derive(Clone, Debug, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WebModelSelection {
    pub current_label: String,
    pub primary_label: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub submenu_parent: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub submenu_label: Option<String>,
}
