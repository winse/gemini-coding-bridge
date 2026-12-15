use std::env;
use std::io;
use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use super::daemon_state::DaemonRecord;
use crate::plugins::{discover_default_loaded_plugins, WebPlatformPluginSpec};

pub const DEFAULT_GEMINI_URL: &str = "https://gemini.google.com/app";
pub const DEFAULT_AISTUDIO_URL: &str = "https://aistudio.google.com/prompts/new_chat";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct WebPlatformTargetSpec {
    pub id: &'static str,
    pub mcp_target: &'static str,
    pub aliases: &'static [&'static str],
    pub default_url: &'static str,
}

/// Core built-in platforms ONLY (`gemini` and `aistudio`).
/// External platforms (such as `chatgpt`) are discovered dynamically via `crate::plugins`.
pub const BUILTIN_WEB_PLATFORMS: &[WebPlatformTargetSpec] = &[
    WebPlatformTargetSpec {
        id: "gemini",
        mcp_target: "gemini-web",
        aliases: &["gemini", "gemini-web"],
        default_url: DEFAULT_GEMINI_URL,
    },
    WebPlatformTargetSpec {
        id: "aistudio",
        mcp_target: "aistudio",
        aliases: &["aistudio", "ai-studio", "google-ai-studio"],
        default_url: DEFAULT_AISTUDIO_URL,
    },
];

pub fn resolve_builtin_platform_spec(target: &str) -> &'static WebPlatformTargetSpec {
    let norm = target.trim().to_ascii_lowercase();
    for spec in BUILTIN_WEB_PLATFORMS {
        if spec.aliases.iter().any(|alias| *alias == norm) {
            return spec;
        }
    }
    &BUILTIN_WEB_PLATFORMS[0]
}

pub fn resolve_target_default_url<'a>(
    target: &str,
    loaded_plugins: &'a [WebPlatformPluginSpec],
) -> &'a str {
    for plugin in loaded_plugins {
        if plugin.matches_target_alias(target) {
            return plugin.new_chat_url.as_str();
        }
    }
    resolve_builtin_platform_spec(target).default_url
}

pub fn mcp_dispatch_target_enum_values_with_plugins(
    loaded_plugins: &[WebPlatformPluginSpec],
) -> Vec<String> {
    let mut out: Vec<String> = BUILTIN_WEB_PLATFORMS
        .iter()
        .map(|s| s.mcp_target.to_string())
        .collect();
    for plugin in loaded_plugins {
        let t = plugin.effective_mcp_target().to_string();
        if !out.contains(&t) {
            out.push(t);
        }
    }
    out.push("auto".to_string());
    out
}

pub fn mcp_dispatch_target_enum_values() -> Vec<String> {
    let loaded = discover_default_loaded_plugins();
    mcp_dispatch_target_enum_values_with_plugins(&loaded)
}

#[derive(Debug, Clone, Default)]
pub struct BrowserLaunchConfig {
    /// Custom Chrome executable path (`--chrome-bin` or `GCB_CHROME_BIN`).
    pub chrome_bin: Option<PathBuf>,
    /// Custom Chrome User Data Directory for multi-account / isolated browser instances
    /// (`--chrome-user-data-dir` or `GCB_CHROME_USER_DATA_DIR` / `GCB_CHROME_DATA_DIR`).
    pub user_data_dir: Option<PathBuf>,
    /// Optional Chrome profile directory inside user-data-dir (`--chrome-profile` or `GCB_CHROME_PROFILE_DIRECTORY`, e.g. `Default`, `Profile 2`).
    pub profile_directory: Option<String>,
    /// Optional custom startup URL (`--chrome-url` or `GCB_CHROME_URL`).
    pub url_override: Option<String>,
    /// Disable automatic browser launch (`--no-auto-launch` or `GCB_AUTO_LAUNCH_BROWSER=0`).
    pub disable_auto_launch: bool,
    /// Maximum seconds to wait for Chrome + GCB extension + `gcb-host` loopback port to come online.
    pub wait_timeout_sec: Option<u64>,
}

impl BrowserLaunchConfig {
    pub fn resolve_effective(&self, default_target: Option<&str>, call_target: Option<&str>) -> ResolvedBrowserLaunch {
        let loaded_plugins = discover_default_loaded_plugins();
        self.resolve_effective_with_plugins(default_target, call_target, &loaded_plugins)
    }

    pub fn resolve_effective_with_plugins(
        &self,
        default_target: Option<&str>,
        call_target: Option<&str>,
        loaded_plugins: &[WebPlatformPluginSpec],
    ) -> ResolvedBrowserLaunch {
        let disabled_by_env = env::var("GCB_AUTO_LAUNCH_BROWSER")
            .ok()
            .map(|v| {
                let t = v.trim().to_ascii_lowercase();
                matches!(t.as_str(), "0" | "false" | "no" | "off")
            })
            .unwrap_or(false);

        let chrome_bin = self
            .chrome_bin
            .clone()
            .or_else(|| non_empty_env_path(&["GCB_CHROME_BIN", "CHROME_BIN"]));

        let user_data_dir = self.user_data_dir.clone().or_else(|| {
            non_empty_env_path(&[
                "GCB_CHROME_USER_DATA_DIR",
                "GCB_CHROME_DATA_DIR",
                "CHROME_USER_DATA_DIR",
            ])
        });

        let profile_directory = self.profile_directory.clone().or_else(|| {
            non_empty_env_str(&["GCB_CHROME_PROFILE_DIRECTORY", "GCB_CHROME_PROFILE"])
        });

        let target_hint = call_target
            .filter(|s| !s.trim().is_empty())
            .or(default_target)
            .unwrap_or("gemini-web");

        let default_url = resolve_target_default_url(target_hint, loaded_plugins);

        let target_url = self
            .url_override
            .clone()
            .filter(|s| !s.trim().is_empty())
            .or_else(|| non_empty_env_str(&["GCB_CHROME_URL"]))
            .unwrap_or_else(|| default_url.to_string());

        let timeout_sec = self
            .wait_timeout_sec
            .or_else(|| {
                env::var("GCB_AUTO_LAUNCH_TIMEOUT_SEC")
                    .ok()
                    .and_then(|s| s.trim().parse::<u64>().ok())
            })
            .unwrap_or(25)
            .clamp(1, 120);

        ResolvedBrowserLaunch {
            enabled: !self.disable_auto_launch && !disabled_by_env,
            chrome_bin,
            user_data_dir,
            profile_directory,
            target_url,
            wait_timeout: Duration::from_secs(timeout_sec),
        }
    }
}

#[derive(Debug, Clone)]
pub struct ResolvedBrowserLaunch {
    pub enabled: bool,
    pub chrome_bin: Option<PathBuf>,
    pub user_data_dir: Option<PathBuf>,
    pub profile_directory: Option<String>,
    pub target_url: String,
    pub wait_timeout: Duration,
}

fn non_empty_env_str(keys: &[&str]) -> Option<String> {
    for k in keys {
        if let Ok(val) = env::var(k) {
            let trimmed = val.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_string());
            }
        }
    }
    None
}

fn non_empty_env_path(keys: &[&str]) -> Option<PathBuf> {
    non_empty_env_str(keys).map(PathBuf::from)
}



pub fn is_daemon_port_reachable(daemon: &DaemonRecord) -> bool {
    let Ok(addr) = format!("127.0.0.1:{}", daemon.port).parse::<SocketAddr>() else {
        return false;
    };
    TcpStream::connect_timeout(&addr, Duration::from_millis(600)).is_ok()
}

/// Discovers an installed Google Chrome / Chromium / Edge executable on the current OS.
pub fn discover_chrome_executable(explicit: Option<&Path>) -> Option<PathBuf> {
    if let Some(p) = explicit {
        if p.is_file() || p.exists() {
            return Some(p.to_path_buf());
        }
    }

    #[cfg(windows)]
    {
        let mut candidates: Vec<PathBuf> = Vec::new();
        for env_key in ["PROGRAMFILES", "PROGRAMFILES(X86)", "LOCALAPPDATA"] {
            if let Ok(base) = env::var(env_key) {
                let b = PathBuf::from(base);
                candidates.push(b.join("Google").join("Chrome").join("Application").join("chrome.exe"));
                candidates.push(b.join("Chromium").join("Application").join("chrome.exe"));
                candidates.push(
                    b.join("Microsoft")
                        .join("Edge")
                        .join("Application")
                        .join("msedge.exe"),
                );
            }
        }
        if let Some(found) = candidates.into_iter().find(|p| p.is_file()) {
            return Some(found);
        }
    }

    #[cfg(target_os = "macos")]
    {
        let candidates = [
            "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
            "/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary",
            "/Applications/Chromium.app/Contents/MacOS/Chromium",
            "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
            "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
        ];
        for c in candidates {
            let p = PathBuf::from(c);
            if p.is_file() {
                return Some(p);
            }
        }
    }

    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let names = [
            "google-chrome",
            "google-chrome-stable",
            "chromium",
            "chromium-browser",
            "microsoft-edge",
            "brave-browser",
        ];
        if let Ok(path_var) = env::var("PATH") {
            for dir in env::split_paths(&path_var) {
                for name in names {
                    let candidate = dir.join(name);
                    if candidate.is_file() {
                        return Some(candidate);
                    }
                }
            }
        }
    }

    None
}

/// Builds the exact command line arguments passed to Chrome / Edge for multi-account support
/// and zero background tab throttling / window-occlusion freezing during long streaming tasks.
pub fn build_chrome_launch_args(cfg: &ResolvedBrowserLaunch) -> Vec<String> {
    let mut args = Vec::new();
    if let Some(ref data_dir) = cfg.user_data_dir {
        args.push(format!("--user-data-dir={}", data_dir.display()));
    }
    if let Some(ref prof) = cfg.profile_directory {
        let trimmed = prof.trim();
        if !trimmed.is_empty() {
            args.push(format!("--profile-directory={trimmed}"));
        }
    }
    if env::var("GCB_CHROME_ALLOW_THROTTLING").as_deref() != Ok("1") {
        args.push("--disable-background-timer-throttling".to_string());
        args.push("--disable-renderer-backgrounding".to_string());
        args.push("--disable-backgrounding-occluded-windows".to_string());
        args.push("--disable-features=CalculateNativeWinOcclusion,IntensiveWakeUpThrottling".to_string());
    }
    args.push("--new-tab".to_string());
    args.push(cfg.target_url.clone());
    args
}

/// Spawns Chrome detached with the target Gemini / AI Studio URL and optional `--user-data-dir` / `--profile-directory`.
/// Falls back to OS default URL opener only when no Chrome binary is found AND no custom `user_data_dir` was requested.
pub fn spawn_browser_for_gemini(cfg: &ResolvedBrowserLaunch) -> io::Result<String> {
    // Test hook: allow unit/integration tests to simulate browser launch without opening GUI windows
    if let Ok(hook_script) = env::var("GCB_TEST_BROWSER_LAUNCH_RECORD") {
        let trimmed = hook_script.trim();
        if !trimmed.is_empty() {
            let record = serde_json::json!({
                "url": cfg.target_url,
                "userDataDir": cfg.user_data_dir.as_ref().map(|p| p.to_string_lossy().into_owned()),
                "profileDirectory": cfg.profile_directory,
                "chromeBin": cfg.chrome_bin.as_ref().map(|p| p.to_string_lossy().into_owned()),
            });
            let _ = std::fs::write(trimmed, serde_json::to_vec_pretty(&record).unwrap_or_default());
            return Ok(format!("recorded test launch -> {}", cfg.target_url));
        }
    }

    if let Some(chrome_exe) = discover_chrome_executable(cfg.chrome_bin.as_deref()) {
        let args = build_chrome_launch_args(cfg);
        let mut cmd = Command::new(&chrome_exe);
        cmd.args(&args)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());

        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            const DETACHED_PROCESS: u32 = 0x0000_0008;
            const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
            cmd.creation_flags(DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP);
        }

        let _child = cmd.spawn()?;
        return Ok(format!("{} {}", chrome_exe.display(), args.join(" ")));
    }

    if cfg.user_data_dir.is_some() || cfg.profile_directory.is_some() {
        return Err(io::Error::new(
            io::ErrorKind::NotFound,
            "Could not locate Chrome executable while GCB_CHROME_USER_DATA_DIR / GCB_CHROME_PROFILE_DIRECTORY was specified; set GCB_CHROME_BIN to your chrome executable path.",
        ));
    }

    // Fallback to OS default browser URL handler when no custom profile dir was requested
    open_url_with_os_default(&cfg.target_url)?;
    Ok(format!("os-default-open {}", cfg.target_url))
}

fn open_url_with_os_default(url: &str) -> io::Result<()> {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        Command::new("rundll32.exe")
            .creation_flags(CREATE_NO_WINDOW)
            .args(["url.dll,FileProtocolHandler", url])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()?;
        return Ok(());
    }
    #[cfg(target_os = "macos")]
    {
        Command::new("open")
            .arg(url)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()?;
        return Ok(());
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        Command::new("xdg-open")
            .arg(url)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()?;
        return Ok(());
    }
}

/// Ensures a live, TCP-reachable `DaemonRecord` is online. If offline and auto-launch is enabled,
/// launches Chrome on the Gemini / AI Studio URL (with optional `user-data-dir` / `profile-directory`)
/// and polls until `gcb-host` writes `daemon.json` and listens on `127.0.0.1:<port>`.
pub fn ensure_daemon_online_or_launch<F>(
    mut load_daemon: F,
    launch_cfg: &ResolvedBrowserLaunch,
    already_launched_in_session: &mut bool,
) -> Result<DaemonRecord, String>
where
    F: FnMut() -> io::Result<DaemonRecord>,
{
    if let Ok(rec) = load_daemon() {
        if is_daemon_port_reachable(&rec) {
            return Ok(rec);
        }
    }

    if !launch_cfg.enabled {
        return Err(
            "GCB host daemon is offline and auto-launch is disabled (GCB_AUTO_LAUNCH_BROWSER=0)."
                .to_string(),
        );
    }

    let mut launch_desc = String::from("waiting for recently launched browser");
    if !*already_launched_in_session {
        match spawn_browser_for_gemini(launch_cfg) {
            Ok(desc) => {
                *already_launched_in_session = true;
                launch_desc = desc;
            }
            Err(err) => {
                return Err(format!(
                    "GCB host daemon is offline and automatic Chrome launch failed: {err}"
                ));
            }
        }
    }

    let deadline = Instant::now() + launch_cfg.wait_timeout;
    while Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(250));
        if let Ok(rec) = load_daemon() {
            if is_daemon_port_reachable(&rec) {
                return Ok(rec);
            }
        }
    }

    // One final check at deadline
    if let Ok(rec) = load_daemon() {
        if is_daemon_port_reachable(&rec) {
            return Ok(rec);
        }
    }

    let data_dir_hint = launch_cfg
        .user_data_dir
        .as_ref()
        .map(|d| {
            format!(
                " Ensure the Gemini Coding Bridge extension is installed and bound inside Chrome profile directory '{}'.",
                d.display()
            )
        })
        .unwrap_or_else(|| {
            " Ensure the Gemini Coding Bridge extension is enabled and bound via gcb-setup.".to_string()
        });

    Err(format!(
        "Auto-launched browser ({launch_desc}) and waited {}s, but GCB loopback daemon still did not come online.{data_dir_hint}",
        launch_cfg.wait_timeout.as_secs()
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builds_multi_account_chrome_launch_arguments() {
        let cfg = ResolvedBrowserLaunch {
            enabled: true,
            chrome_bin: Some(PathBuf::from("/usr/bin/google-chrome")),
            user_data_dir: Some(PathBuf::from("/tmp/chrome-acct-2")),
            profile_directory: Some("Profile 2".to_string()),
            target_url: DEFAULT_GEMINI_URL.to_string(),
            wait_timeout: Duration::from_secs(10),
        };
        let args = build_chrome_launch_args(&cfg);
        assert_eq!(
            args,
            vec![
                "--user-data-dir=/tmp/chrome-acct-2",
                "--profile-directory=Profile 2",
                "--disable-background-timer-throttling",
                "--disable-renderer-backgrounding",
                "--disable-backgrounding-occluded-windows",
                "--disable-features=CalculateNativeWinOcclusion,IntensiveWakeUpThrottling",
                "--new-tab",
                "https://gemini.google.com/app"
            ]
        );
    }

    #[test]
    fn selects_builtin_urls_by_default_and_activates_plugin_urls_only_when_loaded() {
        let raw = BrowserLaunchConfig::default();
        let no_plugins: Vec<WebPlatformPluginSpec> = Vec::new();
        let resolved = raw.resolve_effective_with_plugins(Some("aistudio"), None, &no_plugins);
        assert_eq!(resolved.target_url, DEFAULT_AISTUDIO_URL);

        let resolved_call = raw.resolve_effective_with_plugins(None, Some("ai-studio"), &no_plugins);
        assert_eq!(resolved_call.target_url, DEFAULT_AISTUDIO_URL);

        // Without ChatGPT plugin loaded, unknown target falls back cleanly to built-in Gemini
        let fallback_without_plugin =
            raw.resolve_effective_with_plugins(Some("gemini-web"), Some("chatgpt"), &no_plugins);
        assert_eq!(fallback_without_plugin.target_url, DEFAULT_GEMINI_URL);
        assert_eq!(
            mcp_dispatch_target_enum_values_with_plugins(&no_plugins),
            vec!["gemini-web", "aistudio", "auto"]
        );

        // Once ChatGPT plugin is loaded, target="chatgpt" / "openai" unlocks dynamically
        let tmp = tempfile::tempdir().unwrap();
        let mgr = crate::plugins::PluginManager::new_with_dirs(
            tmp.path().join("data"),
            tmp.path().join("plugins"),
            vec![tmp.path().join("plugins")],
        );
        mgr.install_bundled("chatgpt").unwrap();
        let loaded = mgr.list_loaded_specs();
        let resolved_chatgpt =
            raw.resolve_effective_with_plugins(Some("gemini-web"), Some("openai"), &loaded);
        assert_eq!(resolved_chatgpt.target_url, "https://chatgpt.com/");
        assert_eq!(
            mcp_dispatch_target_enum_values_with_plugins(&loaded),
            vec!["gemini-web", "aistudio", "chatgpt", "auto"]
        );
    }
}
