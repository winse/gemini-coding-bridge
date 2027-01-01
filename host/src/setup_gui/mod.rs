mod dialogs;

use self::dialogs::{
    pick_path_dialog, show_browser_keepalive_guide, show_setup_done_dialog, write_clipboard_text,
};
use crate::resolve_default_data_dir;
use crate::setup::{
    discover_host_executable, format_unified_install_human_summary, inspect_installed_extension,
    inspect_setup_snapshot, load_setup_prefs, normalize_manifest_exe_path,
    resolve_configured_extension_dir, resolve_extension_dir, resolve_local_extension_dir,
    run_authorize_dir, run_init_chrome_profile, run_install_agent_with_chrome_opts,
    run_setup_bind, run_setup_unregister, run_unified_setup_install_with_progress,
    save_setup_prefs, AgentChromeEnvOptions, BindOptions, ExtensionInstallOptions,
    ExtensionProgress, ExtensionProgressCallback, InitProfileOptions, LocalWorkspaceDetail,
    SetupSnapshot, SetupUiPrefs, UnifiedInstallOptions, UnifiedInstallReport,
    BUILTIN_GOOGLE_EXTENSION_ID,
};
use crate::workspace::WorkspaceRegistry;
use std::ffi::{c_void, OsStr, OsString};
use std::os::windows::ffi::{OsStrExt, OsStringExt};
use std::path::PathBuf;
use std::ptr;
use std::sync::Arc;
use windows_sys::Win32::Foundation::{COLORREF, HINSTANCE, HWND, LPARAM, LRESULT, WPARAM};
use windows_sys::Win32::Graphics::Gdi::{
    BeginPaint, CreateFontW, CreatePen, CreateSolidBrush, DeleteObject, EndPaint, FillRect,
    InvalidateRect, RoundRect, SelectObject, SetBkColor, SetBkMode, SetTextColor, UpdateWindow,
    CLEARTYPE_QUALITY, CLIP_DEFAULT_PRECIS, DEFAULT_CHARSET, DEFAULT_PITCH, FF_DONTCARE, FW_BOLD,
    FW_NORMAL, FW_SEMIBOLD, HBRUSH, HDC, HFONT, HGDIOBJ, OUT_DEFAULT_PRECIS, PAINTSTRUCT, PS_SOLID,
    TRANSPARENT,
};
use windows_sys::Win32::System::Console::{FreeConsole, GetConsoleProcessList, GetConsoleWindow};
use windows_sys::Win32::System::LibraryLoader::GetModuleHandleW;
use windows_sys::Win32::UI::Controls::{
    InitCommonControlsEx, ICC_STANDARD_CLASSES, INITCOMMONCONTROLSEX,
};
use windows_sys::Win32::UI::HiDpi::{
    GetDpiForWindow, SetProcessDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
};
use windows_sys::Win32::UI::Shell::ShellExecuteW;
use windows_sys::Win32::UI::WindowsAndMessaging::{
    CreateWindowExW, DefWindowProcW, DestroyWindow, DispatchMessageW, GetMessageW,
    GetSystemMetrics, GetWindowLongPtrW, GetWindowTextLengthW, GetWindowTextW, IsDialogMessageW,
    LoadCursorW, LoadIconW, LoadImageW, MessageBoxW, PostMessageW, PostQuitMessage,
    RegisterClassExW, SendMessageW, SetWindowLongPtrW, SetWindowPos, SetWindowTextW, ShowWindow,
    TranslateMessage, BN_CLICKED, BS_AUTOCHECKBOX, BS_AUTORADIOBUTTON, BS_DEFPUSHBUTTON,
    BS_PUSHBUTTON, CREATESTRUCTW, CS_HREDRAW, CS_VREDRAW, ES_AUTOHSCROLL, ES_AUTOVSCROLL,
    ES_MULTILINE, ES_READONLY, GWLP_USERDATA, HICON, IDC_ARROW, IDYES, IMAGE_ICON,
    LR_DEFAULTSIZE, MB_ICONERROR, MB_ICONINFORMATION, MB_ICONWARNING, MB_OK, MB_YESNO, MSG,
    SM_CXSCREEN, SM_CXSMICON, SM_CYSCREEN, SM_CYSMICON, SW_HIDE, SW_SHOW, SW_SHOWNORMAL, WM_APP,
    WM_COMMAND, WM_CREATE, WM_CTLCOLORBTN, WM_CTLCOLOREDIT, WM_CTLCOLORLISTBOX,
    WM_CTLCOLORSTATIC, WM_DESTROY, WM_PAINT, WM_SETFONT, WNDCLASSEXW, WS_BORDER, WS_CAPTION,
    WS_CHILD, WS_EX_CLIENTEDGE, WS_GROUP, WS_HSCROLL, WS_MINIMIZEBOX, WS_OVERLAPPED, WS_SYSMENU,
    WS_TABSTOP, WS_VISIBLE, WS_VSCROLL,
};

// `EnableWindow` lives in User32; declare directly to keep Cargo features minimal.
#[link(name = "user32")]
extern "system" {
    fn EnableWindow(hWnd: HWND, bEnable: i32) -> i32;
}

const SS_LEFT: u32 = 0;
const SS_NOPREFIX: u32 = 0x0000_0080;
const SS_ENDELLIPSIS: u32 = 0x0000_4000;
const BM_GETCHECK: u32 = 0x00F0;
const BM_SETCHECK: u32 = 0x00F1;
const BST_CHECKED: usize = 1;
const EM_SETCUEBANNER: u32 = 0x1501;
const ICC_PROGRESS_CLASS: u32 = 0x0000_0020;
const PBS_SMOOTH: u32 = 0x01;
const PBM_SETPOS: u32 = 0x0402;
const PBM_SETRANGE32: u32 = 0x0406;

// Win32 LISTBOX constants
const LBS_NOTIFY: u32 = 0x0001;
const LBS_NOINTEGRALHEIGHT: u32 = 0x0100;
const LB_ADDSTRING: u32 = 0x0180;
const LB_RESETCONTENT: u32 = 0x0184;
const LB_SETCURSEL: u32 = 0x0186;
const LB_GETCURSEL: u32 = 0x0188;

const WM_APP_SETUP_DONE: u32 = WM_APP + 1;
const WM_APP_SETUP_PROGRESS: u32 = WM_APP + 2;

const ID_LBL_BANNER: i32 = 100;
// Card 1: All-in-One Extension Download & Auto-Bind Host (Zero Extension ID Input)
const ID_EDIT_EXT_DIR: i32 = 101;
const ID_BTN_OPEN_EXT_DIR: i32 = 102;
const ID_BTN_COPY_EXT_DIR: i32 = 103;
const ID_BTN_IMPORT_EXT_DIR: i32 = 105;
const ID_LBL_EXT_STATUS: i32 = 106;
const ID_CHK_COPY_HOST: i32 = 107;
const ID_CHK_CONSENT: i32 = 108;
const ID_BTN_ONE_CLICK_SETUP: i32 = 109;
const ID_BTN_BIND_ONLY: i32 = 110;
const ID_BTN_UNREGISTER: i32 = 111;
const ID_CHK_SHOW_DONE_DIALOG: i32 = 112;
const ID_RADIO_MODE_DOWNLOAD: i32 = 113;
const ID_RADIO_MODE_LOCAL: i32 = 114;
const ID_EDIT_EXT_ID_READONLY: i32 = 115;
const ID_LBL_HOST_STATUS: i32 = 116;
const ID_LBL_PROGRESS_STATUS: i32 = 117;
const ID_PROGRESS_BAR: i32 = 118;

// Card 2: External Agent Dock (gcb-dock) & Multi-Account Chrome
const ID_CHK_AGENT_ANTIGRAVITY: i32 = 201;
const ID_CHK_AGENT_CURSOR: i32 = 202;
const ID_CHK_AGENT_CODEX: i32 = 203;
const ID_CHK_AGENT_CLAUDE: i32 = 204;
const ID_EDIT_CHROME_DATA_DIR: i32 = 205;
const ID_BTN_BROWSE_CHROME_DIR: i32 = 206;
const ID_EDIT_CHROME_PROFILE: i32 = 207;
const ID_BTN_INSTALL_DOCK: i32 = 208;
const ID_LBL_DOCK_STATUS: i32 = 209;
const ID_BTN_INIT_PROFILE: i32 = 210;

// Card 3: Authorized Project Directories
const ID_LIST_WORKSPACES: i32 = 301;
const ID_EDIT_WORKSPACE: i32 = 302;
const ID_BTN_BROWSE_WS: i32 = 303;
const ID_CHK_ALLOW_SUBDIRS: i32 = 304;
const ID_BTN_ADD_WS: i32 = 305;
const ID_BTN_TOGGLE_SUBDIRS: i32 = 306;
const ID_BTN_REVOKE_WS: i32 = 307;

// Card 4: Browser Keep-Alive & Anti-Throttling
const ID_BTN_COPY_CHROME_PERF: i32 = 410;
const ID_BTN_COPY_EDGE_PERF: i32 = 411;
const ID_BTN_COPY_GEMINI_DOMAIN: i32 = 412;
const ID_BTN_KEEPALIVE_GUIDE: i32 = 413;

// Footer & Diagnostics
const ID_BTN_DOCTOR: i32 = 401;
const ID_BTN_OPEN_DIR: i32 = 402;
const ID_EDIT_LOG: i32 = 403;

const fn rgb(r: u8, g: u8, b: u8) -> COLORREF {
    (r as u32) | ((g as u32) << 8) | ((b as u32) << 16)
}

const COL_BG_CANVAS: COLORREF = rgb(246, 247, 249);
const COL_BG_CARD: COLORREF = rgb(255, 255, 255);
const COL_BG_BANNER_OK: COLORREF = rgb(240, 253, 244);
const COL_BG_BANNER_WARN: COLORREF = rgb(255, 251, 235);
const COL_BG_LOG: COLORREF = rgb(248, 249, 251);
const COL_BORDER: COLORREF = rgb(224, 227, 232);
const COL_TEXT_PRIMARY: COLORREF = rgb(17, 24, 39);
const COL_TEXT_MUTED: COLORREF = rgb(95, 99, 108);
const COL_TEXT_OK: COLORREF = rgb(21, 128, 61);
const COL_TEXT_WARN: COLORREF = rgb(180, 83, 9);
const COL_TEXT_INFO: COLORREF = rgb(29, 78, 216);

struct AppState {
    dpi: i32,
    install_dir: PathBuf,
    data_dir: PathBuf,
    prefs: SetupUiPrefs,
    mode_local: bool,
    download_revealed: bool,
    local_revealed: bool,
    banner_ok: bool,
    ext_installed: bool,
    host_exe_present: bool,
    setup_busy: bool,
    workspace_items: Vec<LocalWorkspaceDetail>,

    font_title: HFONT,
    font_section: HFONT,
    font_bold: HFONT,
    font_regular: HFONT,
    font_small: HFONT,
    font_mono: HFONT,

    brush_canvas: HBRUSH,
    brush_card: HBRUSH,
    brush_banner_ok: HBRUSH,
    brush_banner_warn: HBRUSH,
    brush_log: HBRUSH,

    lbl_banner: HWND,
    radio_mode_download: HWND,
    radio_mode_local: HWND,
    lbl_mode_hint: HWND,
    lbl_progress_status: HWND,
    progress_bar: HWND,
    edit_ext_dir: HWND,
    btn_open_ext: HWND,
    btn_copy_ext: HWND,
    lbl_ext_status: HWND,
    lbl_ext_id: HWND,
    edit_ext_id: HWND,
    lbl_host_status: HWND,
    c1_step_hint: HWND,
    chk_copy_host: HWND,
    chk_consent: HWND,
    chk_show_done_dialog: HWND,
    btn_one_click: HWND,
    btn_bind_only: HWND,
    btn_import_dir: HWND,

    chk_antigravity: HWND,
    chk_cursor: HWND,
    chk_codex: HWND,
    chk_claude: HWND,
    edit_chrome_data_dir: HWND,
    edit_chrome_profile: HWND,
    lbl_dock_status: HWND,

    list_workspaces: HWND,
    edit_workspace: HWND,
    chk_allow_subdirs: HWND,

    edit_log: HWND,
    card_controls: Vec<HWND>,
    card_muted_labels: Vec<HWND>,
    canvas_muted_labels: Vec<HWND>,
}

impl AppState {
    fn new(dpi: i32) -> Self {
        let default_dir = resolve_default_data_dir();
        let prefs = load_setup_prefs(&default_dir);
        let mode_local = prefs.custom_extension_dir.is_some();
        let download_revealed = inspect_installed_extension(&default_dir, None).installed;
        let local_revealed = prefs
            .custom_extension_dir
            .as_deref()
            .map(|d| inspect_installed_extension(&default_dir, Some(std::path::Path::new(d))).installed)
            .unwrap_or(false);
        let scale = |px: i32| (px * dpi + 48) / 96;
        Self {
            dpi,
            install_dir: default_dir.clone(),
            data_dir: default_dir,
            prefs,
            mode_local,
            download_revealed,
            local_revealed,
            banner_ok: false,
            ext_installed: false,
            host_exe_present: false,
            setup_busy: false,
            workspace_items: Vec::new(),
            font_title: create_font("Microsoft YaHei UI", -scale(18), FW_BOLD as i32),
            font_section: create_font("Microsoft YaHei UI", -scale(14), FW_BOLD as i32),
            font_bold: create_font("Microsoft YaHei UI", -scale(12), FW_SEMIBOLD as i32),
            font_regular: create_font("Microsoft YaHei UI", -scale(12), FW_NORMAL as i32),
            font_small: create_font("Microsoft YaHei UI", -scale(11), FW_NORMAL as i32),
            font_mono: create_font("Consolas", -scale(12), FW_NORMAL as i32),
            brush_canvas: unsafe { CreateSolidBrush(COL_BG_CANVAS) },
            brush_card: unsafe { CreateSolidBrush(COL_BG_CARD) },
            brush_banner_ok: unsafe { CreateSolidBrush(COL_BG_BANNER_OK) },
            brush_banner_warn: unsafe { CreateSolidBrush(COL_BG_BANNER_WARN) },
            brush_log: unsafe { CreateSolidBrush(COL_BG_LOG) },
            lbl_banner: ptr::null_mut(),
            radio_mode_download: ptr::null_mut(),
            radio_mode_local: ptr::null_mut(),
            lbl_mode_hint: ptr::null_mut(),
            lbl_progress_status: ptr::null_mut(),
            progress_bar: ptr::null_mut(),
            edit_ext_dir: ptr::null_mut(),
            btn_open_ext: ptr::null_mut(),
            btn_copy_ext: ptr::null_mut(),
            lbl_ext_status: ptr::null_mut(),
            lbl_ext_id: ptr::null_mut(),
            edit_ext_id: ptr::null_mut(),
            lbl_host_status: ptr::null_mut(),
            c1_step_hint: ptr::null_mut(),
            chk_copy_host: ptr::null_mut(),
            chk_consent: ptr::null_mut(),
            chk_show_done_dialog: ptr::null_mut(),
            btn_one_click: ptr::null_mut(),
            btn_bind_only: ptr::null_mut(),
            btn_import_dir: ptr::null_mut(),
            chk_antigravity: ptr::null_mut(),
            chk_cursor: ptr::null_mut(),
            chk_codex: ptr::null_mut(),
            chk_claude: ptr::null_mut(),
            edit_chrome_data_dir: ptr::null_mut(),
            edit_chrome_profile: ptr::null_mut(),
            lbl_dock_status: ptr::null_mut(),
            list_workspaces: ptr::null_mut(),
            edit_workspace: ptr::null_mut(),
            chk_allow_subdirs: ptr::null_mut(),
            edit_log: ptr::null_mut(),
            card_controls: Vec::new(),
            card_muted_labels: Vec::new(),
            canvas_muted_labels: Vec::new(),
        }
    }

    fn s(&self, px: i32) -> i32 {
        (px * self.dpi + 48) / 96
    }

    fn destroy_gdi(&mut self) {
        unsafe {
            for obj in [
                self.font_title as HGDIOBJ,
                self.font_section as HGDIOBJ,
                self.font_bold as HGDIOBJ,
                self.font_regular as HGDIOBJ,
                self.font_small as HGDIOBJ,
                self.font_mono as HGDIOBJ,
                self.brush_canvas as HGDIOBJ,
                self.brush_card as HGDIOBJ,
                self.brush_banner_ok as HGDIOBJ,
                self.brush_banner_warn as HGDIOBJ,
                self.brush_log as HGDIOBJ,
            ] {
                if !obj.is_null() {
                    DeleteObject(obj);
                }
            }
        }
    }
}

fn to_wide(s: &str) -> Vec<u16> {
    OsStr::new(s)
        .encode_wide()
        .chain(std::iter::once(0))
        .collect()
}

fn create_font(face: &str, height: i32, weight: i32) -> HFONT {
    let face_w = to_wide(face);
    unsafe {
        CreateFontW(
            height,
            0,
            0,
            0,
            weight,
            0,
            0,
            0,
            DEFAULT_CHARSET as u32,
            OUT_DEFAULT_PRECIS as u32,
            CLIP_DEFAULT_PRECIS as u32,
            CLEARTYPE_QUALITY as u32,
            (DEFAULT_PITCH | FF_DONTCARE) as u32,
            face_w.as_ptr(),
        )
    }
}

fn set_font(hwnd: HWND, font: HFONT) {
    unsafe {
        SendMessageW(hwnd, WM_SETFONT, font as WPARAM, 1);
    }
}

fn set_text(hwnd: HWND, text: &str) {
    let w = to_wide(text);
    unsafe {
        SetWindowTextW(hwnd, w.as_ptr());
    }
}

fn set_enabled(hwnd: HWND, enabled: bool) {
    unsafe {
        EnableWindow(hwnd, if enabled { 1 } else { 0 });
    }
}

fn set_cue_banner(hwnd: HWND, placeholder: &str) {
    let w = to_wide(placeholder);
    unsafe {
        SendMessageW(hwnd, EM_SETCUEBANNER, 1, w.as_ptr() as LPARAM);
    }
}

fn get_text(hwnd: HWND) -> String {
    unsafe {
        let len = GetWindowTextLengthW(hwnd);
        if len <= 0 {
            return String::new();
        }
        let mut buf = vec![0u16; (len as usize) + 1];
        let read = GetWindowTextW(hwnd, buf.as_mut_ptr(), buf.len() as i32);
        if read <= 0 {
            return String::new();
        }
        OsString::from_wide(&buf[..read as usize])
            .to_string_lossy()
            .into_owned()
    }
}

fn is_checked(hwnd: HWND) -> bool {
    unsafe { SendMessageW(hwnd, BM_GETCHECK, 0, 0) as usize == BST_CHECKED }
}

fn set_checked(hwnd: HWND, checked: bool) {
    unsafe {
        SendMessageW(
            hwnd,
            BM_SETCHECK,
            if checked { BST_CHECKED } else { 0 },
            0,
        );
    }
}

fn listbox_reset(hwnd: HWND) {
    unsafe {
        SendMessageW(hwnd, LB_RESETCONTENT, 0, 0);
    }
}

fn listbox_add(hwnd: HWND, text: &str) {
    let w = to_wide(text);
    unsafe {
        SendMessageW(hwnd, LB_ADDSTRING, 0, w.as_ptr() as LPARAM);
    }
}

fn listbox_selected_index(hwnd: HWND) -> Option<usize> {
    let idx = unsafe { SendMessageW(hwnd, LB_GETCURSEL, 0, 0) as isize };
    if idx >= 0 {
        Some(idx as usize)
    } else {
        None
    }
}

fn listbox_set_selected(hwnd: HWND, idx: usize) {
    unsafe {
        SendMessageW(hwnd, LB_SETCURSEL, idx, 0);
    }
}

#[allow(clippy::too_many_arguments)]
fn create_child(
    parent: HWND,
    hinst: HINSTANCE,
    class: &str,
    text: &str,
    style: u32,
    ex_style: u32,
    x: i32,
    y: i32,
    w: i32,
    h: i32,
    id: i32,
) -> HWND {
    let cls = to_wide(class);
    let txt = to_wide(text);
    unsafe {
        CreateWindowExW(
            ex_style,
            cls.as_ptr(),
            txt.as_ptr(),
            WS_CHILD | WS_VISIBLE | style,
            x,
            y,
            w,
            h,
            parent,
            id as isize as *mut c_void,
            hinst,
            ptr::null(),
        )
    }
}

fn format_snapshot_log(snap: &SetupSnapshot) -> String {
    let mut lines = Vec::new();
    let ext_line = if snap.extension.installed {
        format!(
            "已解压就绪 ✓ (v{}) -> {}",
            snap.extension.version.as_deref().unwrap_or("unknown"),
            snap.extension.extension_dir
        )
    } else {
        format!(
            "尚未就绪（请在卡片 1 选择「下载最新扩展并解压」或「本地扩展目录」，默认目录：{}）",
            snap.extension.extension_dir
        )
    };
    lines.push(format!("[1] Chrome 扩展包    : {ext_line}"));
    lines.push(format!(
        "    Native Host 状态 : {}",
        if snap.doctor.healthy {
            "已自动绑定 ✓（固定扩展 ID + HKCU 注册表就绪）"
        } else {
            "待绑定或存在配置项缺失"
        }
    ));
    lines.push(format!(
        "    扩展 32 位 ID    : {} (只读)",
        snap.extension_id
            .as_deref()
            .unwrap_or(BUILTIN_GOOGLE_EXTENSION_ID)
    ));
    let default_exe = std::path::Path::new(&snap.install_dir).join("gcb-host.exe");
    let host_exe_line = match snap.host_exe_path.as_deref() {
        Some(p) if std::path::Path::new(p).is_file() => format!("{p} (存在 ✓)"),
        Some(p) => format!("{p} (本地文件不存在 ✗)"),
        None if default_exe.is_file() => {
            format!("(未绑定；默认目录存在 {})", default_exe.display())
        }
        None => format!("(未配置；默认目录未检测到 {})", default_exe.display()),
    };
    lines.push(format!("    Host 可执行文件  : {host_exe_line}"));
    lines.push(format!(
        "[2] GCB Dock 外部协同: Antigravity={} | Cursor={} | Codex={} | Claude={} | 防套娃Skill={}",
        if snap.dock_status.antigravity { "✓" } else { "-" },
        if snap.dock_status.cursor { "✓" } else { "-" },
        if snap.dock_status.codex { "✓" } else { "-" },
        if snap.dock_status.claude { "✓" } else { "-" },
        if snap.dock_status.skill_installed { "✓" } else { "-" }
    ));
    let daemon_line = if snap.dock_status.daemon_online {
        format!(
            "在线 ✓ (127.0.0.1:{}, Chrome扩展已连接={})",
            snap.dock_status.daemon_port.unwrap_or(0),
            if snap.dock_status.extension_connected {
                "是"
            } else {
                "否"
            }
        )
    } else {
        "当前休眠（仅在实际发起后台页面任务 gcb_dispatch 时按需唤醒 Chrome）".to_string()
    };
    lines.push(format!("    Loopback 守护进程: {daemon_line}"));
    lines.push(format!(
        "[3] 授权目录 ({} 个)  : 未授权目录在首次派活时也会自动弹窗确认加入；敏感凭据（.env / 私钥）受硬策略强制隔离。",
        snap.workspace_details.len()
    ));
    if !snap.doctor.issues.is_empty() {
        lines.push("[!] 待处理诊断项:".to_string());
        for issue in &snap.doctor.issues {
            lines.push(format!("    - {issue}"));
        }
    }
    lines.join("\r\n")
}

fn populate_workspace_listbox(state: &mut AppState, items: Vec<LocalWorkspaceDetail>) {
    let prev_sel = listbox_selected_index(state.list_workspaces);
    listbox_reset(state.list_workspaces);
    state.workspace_items = items;
    if state.workspace_items.is_empty() {
        listbox_add(
            state.list_workspaces,
            "（暂无预授权目录 — 可在下方添加，或首次使用时在弹窗中一键确认加入）",
        );
    } else {
        for item in &state.workspace_items {
            let scope_tag = if item.allow_subdirectory_dispatch {
                "子目录自动收窄:开 ✓"
            } else {
                "仅精确根目录"
            };
            let label = format!("{}  [{}]  —  {}", item.name, scope_tag, item.root_path);
            listbox_add(state.list_workspaces, &label);
        }
        let next_sel = prev_sel
            .unwrap_or(0)
            .min(state.workspace_items.len().saturating_sub(1));
        listbox_set_selected(state.list_workspaces, next_sel);
    }
}

fn apply_snapshot(hwnd: HWND, state: &mut AppState, prefill_inputs: bool) -> SetupSnapshot {
    let snap = inspect_setup_snapshot(&state.install_dir, &state.data_dir);
    state.ext_installed = snap.extension.installed;
    state.banner_ok = snap.doctor.healthy && snap.extension.installed;

    let configured_agents_count = [
        snap.dock_status.antigravity,
        snap.dock_status.cursor,
        snap.dock_status.codex,
        snap.dock_status.claude,
    ]
    .into_iter()
    .filter(|b| *b)
    .count();

    let banner_text = if snap.doctor.healthy && snap.extension.installed {
        let ext_ver = snap
            .extension
            .version
            .as_deref()
            .unwrap_or(crate::rpc::HOST_VERSION);
        format!(
            "● 扩展 (v{}) 与本地 Host 已就绪 · 在 Chrome 开发者模式加载目录即可（免填 ID）· 已授权 {} 个目录 · 已接入 {} 个宿主",
            ext_ver,
            snap.workspace_details.len(),
            configured_agents_count
        )
    } else if snap.doctor.healthy {
        "○ 本地 Host 已绑定 · 请在卡片 1 选择「下载最新扩展并解压」或「本地扩展目录」"
            .to_string()
    } else {
        "○ 尚未完成配置 · 请在卡片 1 选择「下载最新扩展并解压」或「本地扩展目录」"
            .to_string()
    };
    set_text(state.lbl_banner, &banner_text);
    let readonly_ext_id = snap
        .extension_id
        .as_deref()
        .unwrap_or(BUILTIN_GOOGLE_EXTENSION_ID);
    set_text(state.edit_ext_id, readonly_ext_id);
    let default_exe = state.install_dir.join("gcb-host.exe");
    let (host_ok, host_status_text) = match snap.host_exe_path.as_deref() {
        Some(p) if std::path::Path::new(p).is_file() => (true, format!("✓ 本地 Host 存在：{p}")),
        Some(p) => (false, format!("✗ 已绑定但本地 exe 不存在：{p}")),
        None if default_exe.is_file() => (
            false,
            "○ 默认目录存在 gcb-host.exe（尚未绑定 Native Host）".to_string(),
        ),
        None => (
            false,
            "✗ 本地未检测到 gcb-host.exe（文件不存在，尚未部署）".to_string(),
        ),
    };
    state.host_exe_present = host_ok;
    set_text(state.lbl_host_status, &host_status_text);
    state.download_revealed = inspect_installed_extension(&state.install_dir, None).installed;
    state.local_revealed = state
        .prefs
        .custom_extension_dir
        .as_deref()
        .map(|d| {
            inspect_installed_extension(&state.install_dir, Some(std::path::Path::new(d)))
                .installed
        })
        .unwrap_or(false);
    sync_card1_mode_ui(hwnd, state);

    let dock_summary = format!(
        "当前状态: Antigravity [{}] · Cursor [{}] · Codex [{}] · Claude [{}] · 防套娃 Skill [{}]",
        if snap.dock_status.antigravity { "已接入" } else { "未配置" },
        if snap.dock_status.cursor { "已接入" } else { "未配置" },
        if snap.dock_status.codex { "已接入" } else { "未配置" },
        if snap.dock_status.claude { "已接入" } else { "未配置" },
        if snap.dock_status.skill_installed { "已就绪" } else { "未投放" }
    );
    set_text(state.lbl_dock_status, &dock_summary);

    if prefill_inputs {
        if let Some(ref c_dir) = snap.dock_status.chrome_user_data_dir {
            set_text(state.edit_chrome_data_dir, c_dir);
        }
        if let Some(ref c_prof) = snap.dock_status.chrome_profile_directory {
            set_text(state.edit_chrome_profile, c_prof);
        }
    }

    populate_workspace_listbox(state, snap.workspace_details.clone());
    if !state.setup_busy {
        set_text(state.edit_log, &format_snapshot_log(&snap));
    }
    unsafe {
        InvalidateRect(hwnd, ptr::null(), 1);
    }
    snap
}

fn set_visible(hwnd: HWND, visible: bool) {
    unsafe {
        ShowWindow(hwnd, if visible { SW_SHOW } else { SW_HIDE });
    }
}

fn set_progress_pos(hwnd: HWND, percent: u8) {
    unsafe {
        SendMessageW(hwnd, PBM_SETPOS, percent.min(100) as WPARAM, 0);
    }
}

fn sync_card1_mode_ui(hwnd: HWND, state: &mut AppState) {
    set_checked(state.radio_mode_download, !state.mode_local);
    set_checked(state.radio_mode_local, state.mode_local);
    set_visible(state.btn_one_click, !state.mode_local);
    set_visible(state.btn_import_dir, state.mode_local);

    let revealed = !state.setup_busy
        && if state.mode_local {
            state.local_revealed
        } else {
            state.download_revealed
        };
    let show_idle_hint = !state.setup_busy && !revealed;
    let show_progress = state.setup_busy;

    set_visible(state.lbl_mode_hint, show_idle_hint);
    set_visible(state.lbl_progress_status, show_progress);
    set_visible(state.progress_bar, show_progress);
    set_visible(state.edit_ext_dir, revealed);
    set_visible(state.btn_open_ext, revealed);
    set_visible(state.btn_copy_ext, revealed);
    set_visible(state.lbl_ext_status, revealed);
    set_visible(state.lbl_ext_id, revealed);
    set_visible(state.edit_ext_id, revealed);

    if state.mode_local {
        set_text(
            state.lbl_mode_hint,
            "点击上方「选择本地扩展目录」挑选已解压或构建好的扩展目录（如 chrome-mv3）。\r\n选定并绑定后，此处将显示扩展目录、状态与 32 位只读 ID。",
        );
        if let Some(ref custom_dir) = state.prefs.custom_extension_dir {
            let ext = inspect_installed_extension(
                &state.install_dir,
                Some(std::path::Path::new(custom_dir)),
            );
            state.ext_installed = ext.installed;
            set_text(state.edit_ext_dir, custom_dir);
            if !state.setup_busy {
                let msg = if ext.installed {
                    format!(
                        "✓ 本地扩展目录已绑定 (v{}) · 在 Chrome 开发者模式加载此目录",
                        ext.version.as_deref().unwrap_or("unknown")
                    )
                } else {
                    "○ 所选目录缺少 manifest.json · 请重新构建或重新选择目录".to_string()
                };
                set_text(state.lbl_ext_status, &msg);
            }
        } else {
            state.ext_installed = false;
            set_text(state.edit_ext_dir, "");
            if !state.setup_busy {
                set_text(
                    state.lbl_ext_status,
                    "○ 尚未选择本地扩展目录 · 请点击上方按钮选择目录",
                );
            }
        }
    } else {
        set_text(
            state.lbl_mode_hint,
            "点击上方「下载最新扩展并解压」从 GitHub 下载官方扩展并自动绑定 Host。\r\n下载解压完成后，此处将显示扩展目录、状态与 32 位只读 ID。",
        );
        let ext = inspect_installed_extension(&state.install_dir, None);
        state.ext_installed = ext.installed;
        set_text(state.edit_ext_dir, &ext.extension_dir);
        if !state.setup_busy {
            let msg = if ext.installed {
                format!(
                    "✓ 官方扩展已就绪 (v{}) · 在 Chrome 开发者模式加载此目录",
                    ext.version.as_deref().unwrap_or("unknown")
                )
            } else {
                "○ 尚未下载 · 请点击上方「下载最新扩展并解压」".to_string()
            };
            set_text(state.lbl_ext_status, &msg);
        }
    }
    set_text(
        state.c1_step_hint,
        if revealed {
            "Chrome 打开 chrome://extensions/ 开启开发者模式并加载上方目录"
        } else {
            "完成扩展下载或选择目录后，在 Chrome 打开 chrome://extensions/ 加载扩展"
        },
    );
    unsafe {
        InvalidateRect(hwnd, ptr::null(), 1);
    }
}

fn show_msg(owner: HWND, title: &str, body: &str, flags: u32) -> i32 {
    let t = to_wide(title);
    let b = to_wide(body);
    unsafe { MessageBoxW(owner, b.as_ptr(), t.as_ptr(), flags) }
}

fn open_folder_in_explorer(hwnd: HWND, dir: &std::path::Path) {
    let _ = std::fs::create_dir_all(dir);
    let op = to_wide("open");
    let target = to_wide(&dir.to_string_lossy());
    unsafe {
        ShellExecuteW(
            hwnd,
            op.as_ptr(),
            target.as_ptr(),
            ptr::null(),
            ptr::null(),
            SW_SHOWNORMAL,
        );
    }
}

fn resolve_source_host_exe(install_dir: &std::path::Path) -> Option<PathBuf> {
    std::env::current_exe()
        .ok()
        .filter(|p| p.is_file())
        .or_else(|| discover_host_executable(install_dir))
        .filter(|p| p.is_file())
}

fn start_one_click_setup(hwnd: HWND, state: &mut AppState, local_dir: Option<PathBuf>) {
    if state.setup_busy {
        return;
    }
    if !is_checked(state.chk_consent) {
        show_msg(
            hwnd,
            "需要知情确认",
            "请先勾选云端数据传输与本地用户权限知情确认框。",
            MB_OK | MB_ICONWARNING,
        );
        return;
    }

    state.setup_busy = true;
    set_enabled(state.radio_mode_download, false);
    set_enabled(state.radio_mode_local, false);
    set_enabled(state.btn_one_click, false);
    set_enabled(state.btn_bind_only, false);
    set_enabled(state.btn_import_dir, false);
    set_enabled(state.btn_open_ext, false);
    set_enabled(state.btn_copy_ext, false);
    if local_dir.is_some() {
        state.mode_local = true;
        set_text(state.btn_import_dir, "正在绑定本地目录...");
        set_text(
            state.lbl_banner,
            "● 正在切换本地扩展目录并同步绑定本地 Host，请稍候...",
        );
    } else {
        state.mode_local = false;
        set_text(state.btn_one_click, "正在下载并绑定...");
        set_text(
            state.lbl_banner,
            "● 正在下载官方 Chrome 扩展并同步绑定本地 Host，请稍候...",
        );
    }

    let resolved_local_dir = match local_dir {
        Some(dir_path) => match resolve_local_extension_dir(&dir_path) {
            Ok(ext_root) => Some(normalize_manifest_exe_path(&ext_root)),
            Err(err) => {
                state.setup_busy = false;
                set_enabled(state.radio_mode_download, true);
                set_enabled(state.radio_mode_local, true);
                set_enabled(state.btn_one_click, true);
                set_enabled(state.btn_bind_only, true);
                set_enabled(state.btn_import_dir, true);
                set_enabled(state.btn_open_ext, true);
                set_enabled(state.btn_copy_ext, true);
                set_text(state.btn_one_click, "下载最新扩展并解压");
                set_text(state.btn_import_dir, "选择本地扩展目录");
                apply_snapshot(hwnd, state, false);
                let msg = err.to_string();
                set_text(state.edit_log, &format!("[本地目录无效] {msg}"));
                show_msg(hwnd, "本地扩展目录无效", &msg, MB_OK | MB_ICONERROR);
                return;
            }
        },
        None => None,
    };

    let status_text = if let Some(ref dir_path) = resolved_local_dir {
        format!(
            "正在切换本地调试目录 {} 并自动绑定本地 Host...",
            dir_path.display()
        )
    } else {
        format!(
            "正在从 GitHub Releases 下载官方 Chrome 扩展 (v{})、校验 SHA-256 并自动绑定 Host...",
            crate::rpc::HOST_VERSION
        )
    };
    if let Some(ref dir_path) = resolved_local_dir {
        set_text(state.edit_ext_dir, &dir_path.to_string_lossy());
        set_progress_pos(state.progress_bar, 15);
        set_text(
            state.lbl_progress_status,
            "正在校验本地扩展目录并绑定 Host... (15%)",
        );
    } else {
        set_progress_pos(state.progress_bar, 5);
        set_text(
            state.lbl_progress_status,
            "正在准备从 GitHub 下载官方扩展包... (5%)",
        );
    }
    sync_card1_mode_ui(hwnd, state);
    set_text(state.edit_log, &status_text);

    let install_dir = state.install_dir.clone();
    let data_dir = state.data_dir.clone();
    let copy_host = is_checked(state.chk_copy_host);
    let Some(source_host_exe) = resolve_source_host_exe(&install_dir) else {
        state.setup_busy = false;
        set_enabled(state.radio_mode_download, true);
        set_enabled(state.radio_mode_local, true);
        set_enabled(state.btn_one_click, true);
        set_enabled(state.btn_bind_only, true);
        set_enabled(state.btn_import_dir, true);
        set_enabled(state.btn_open_ext, true);
        set_enabled(state.btn_copy_ext, true);
        set_text(state.btn_one_click, "下载最新扩展并解压");
        set_text(state.btn_import_dir, "选择本地扩展目录");
        apply_snapshot(hwnd, state, false);
        let msg = "未在本地检测到存在的 gcb-host.exe，无法完成 Host 绑定。";
        set_text(state.edit_log, &format!("[绑定中止] {msg}"));
        show_msg(hwnd, "未找到 gcb-host.exe", msg, MB_OK | MB_ICONERROR);
        return;
    };
    let ws_text = get_text(state.edit_workspace).trim().to_string();
    let initial_workspace = if ws_text.is_empty() {
        None
    } else {
        Some(PathBuf::from(&ws_text))
    };
    let allow_sub = is_checked(state.chk_allow_subdirs);
    let hwnd_raw = hwnd as isize;

    std::thread::spawn(move || {
        let mut ext_opts = ExtensionInstallOptions::for_install_dir(install_dir.clone());
        if let Some(ref debug_dir) = resolved_local_dir {
            // Directly switch the active extension directory to the picked local debug folder
            // instead of copying back into the default install directory.
            ext_opts.extension_dir = Some(debug_dir.clone());
            ext_opts.local_dir = Some(debug_dir.clone());
        }

        let progress_cb: ExtensionProgressCallback = Arc::new(move |prog: ExtensionProgress| {
            let payload = Box::into_raw(Box::new(prog)) as LPARAM;
            unsafe {
                let _ = PostMessageW(hwnd_raw as HWND, WM_APP_SETUP_PROGRESS, 0, payload);
            }
        });
        let res = run_unified_setup_install_with_progress(
            UnifiedInstallOptions {
                install_dir: install_dir.clone(),
                data_dir: data_dir.clone(),
                bin_dir: None,
                home_override: None,
                source_host_exe: Some(source_host_exe),
                copy_host_to_install_dir: copy_host,
                extension_id: String::new(),
                initial_workspace: initial_workspace.clone(),
                allow_send_to_gemini: true,
                skip_extension: false,
                skip_register: false,
                extension_opts: ext_opts,
                agent_target: None,
            },
            Some(progress_cb),
        );

        if let Ok(ref report) = res {
            if let Some(ref ws_path) = initial_workspace {
                let _ = run_authorize_dir(&data_dir, ws_path, allow_sub);
            }
            let mut next_prefs = load_setup_prefs(&data_dir);
            next_prefs.custom_extension_dir = if resolved_local_dir.is_some() {
                Some(report.extension_dir.clone())
            } else {
                None
            };
            let _ = save_setup_prefs(&data_dir, &next_prefs);
        }

        let payload: Box<Result<UnifiedInstallReport, String>> =
            Box::new(res.map_err(|e| e.to_string()));
        let ptr = Box::into_raw(payload) as LPARAM;
        unsafe {
            let _ = PostMessageW(hwnd_raw as HWND, WM_APP_SETUP_DONE, 0, ptr);
        }
    });
}

fn handle_setup_progress(state: &mut AppState, prog: ExtensionProgress) {
    if !state.setup_busy {
        return;
    }
    set_progress_pos(state.progress_bar, prog.percent);
    let line = if prog.message.ends_with("%)") {
        prog.message
    } else {
        format!("{} ({}%)", prog.message, prog.percent)
    };
    set_text(state.lbl_progress_status, &line);
    set_text(state.edit_log, &line);
    unsafe {
        InvalidateRect(state.lbl_progress_status, ptr::null(), 1);
    }
}

fn handle_one_click_setup_done(hwnd: HWND, state: &mut AppState, lparam: LPARAM) {
    state.setup_busy = false;
    set_enabled(state.radio_mode_download, true);
    set_enabled(state.radio_mode_local, true);
    set_enabled(state.btn_one_click, true);
    set_enabled(state.btn_bind_only, true);
    set_enabled(state.btn_import_dir, true);
    set_enabled(state.btn_open_ext, true);
    set_enabled(state.btn_copy_ext, true);
    set_text(state.btn_one_click, "下载最新扩展并解压");
    set_text(state.btn_import_dir, "选择本地扩展目录");

    if lparam == 0 {
        apply_snapshot(hwnd, state, false);
        return;
    }
    let result = unsafe { Box::from_raw(lparam as *mut Result<UnifiedInstallReport, String>) };
    match *result {
        Ok(report) => {
            set_progress_pos(state.progress_bar, 100);
            state.prefs = load_setup_prefs(&state.data_dir);
            state.mode_local = state.prefs.custom_extension_dir.is_some();
            if state.mode_local {
                state.local_revealed = true;
            } else {
                state.download_revealed = true;
            }
            set_checked(state.chk_show_done_dialog, state.prefs.show_setup_done_dialog);
            set_text(state.edit_workspace, "");
            apply_snapshot(hwnd, state, false);
            let human_log = format_unified_install_human_summary(&report).replace('\n', "\r\n");
            set_text(state.edit_log, &human_log);

            if state.prefs.show_setup_done_dialog {
                let ext_dir_str = report.extension_dir.clone();
                let note_block = report
                    .extension
                    .as_ref()
                    .and_then(|e| e.note.as_deref())
                    .map(|n| format!("提示：{n}\n\n"))
                    .unwrap_or_default();
                let content = format!(
                    "{note_block}扩展目录：\n{ext_dir_str}\n\n\
                    最后一步（仅需在浏览器操作一次）：\n\
                    1. 打开 Chrome 访问 chrome://extensions/\n\
                    2. 开启右上角「开发者模式」\n\
                    3. 点击「加载已解压的扩展程序」，选择上述目录即可\n\
                    （已内置固定扩展 ID 并自动绑定，无需复制或填写任何 ID！）\n\n\
                    是否立即打开扩展目录并把路径复制到剪贴板？"
                );
                let outcome = show_setup_done_dialog(
                    hwnd,
                    "一键安装完成",
                    "扩展准备与 Native Host 自动绑定已全部完成！",
                    &content,
                    state.prefs.show_setup_done_dialog,
                );
                if outcome.show_every_time != state.prefs.show_setup_done_dialog {
                    state.prefs.show_setup_done_dialog = outcome.show_every_time;
                    set_checked(state.chk_show_done_dialog, outcome.show_every_time);
                    let _ = save_setup_prefs(&state.data_dir, &state.prefs);
                }
                if outcome.open_folder {
                    let _ = write_clipboard_text(hwnd, &ext_dir_str);
                    open_folder_in_explorer(hwnd, std::path::Path::new(&ext_dir_str));
                }
            }
        }
        Err(err_msg) => {
            apply_snapshot(hwnd, state, false);
            set_text(state.edit_log, &format!("[一键安装失败] {err_msg}"));
            show_msg(
                hwnd,
                "一键安装失败",
                &format!(
                    "{err_msg}\n\n如果当前网络无法直连 GitHub Releases 或正在本地调试，可切换到卡片 1 的「本地扩展目录」直接选择本地目录，或先点「仅绑定 Host」。"
                ),
                MB_OK | MB_ICONERROR,
            );
        }
    }
}

fn handle_bind_only(hwnd: HWND, state: &mut AppState) {
    if state.setup_busy {
        return;
    }
    if !is_checked(state.chk_consent) {
        show_msg(
            hwnd,
            "需要知情确认",
            "请先勾选云端数据传输与本地用户权限知情确认框。",
            MB_OK | MB_ICONWARNING,
        );
        return;
    }

    let Some(source_host_exe) = resolve_source_host_exe(&state.install_dir) else {
        let msg = "未在本地检测到存在的 gcb-host.exe，无法绑定 Native Host。";
        set_text(state.edit_log, &format!("[绑定失败] {msg}"));
        show_msg(hwnd, "未找到 gcb-host.exe", msg, MB_OK | MB_ICONERROR);
        return;
    };
    let ws_text = get_text(state.edit_workspace).trim().to_string();
    let initial_workspace = if ws_text.is_empty() {
        None
    } else {
        Some(PathBuf::from(&ws_text))
    };
    let copy_host = is_checked(state.chk_copy_host);

    match run_setup_bind(BindOptions {
        extension_id: String::new(),
        install_dir: state.install_dir.clone(),
        data_dir: state.data_dir.clone(),
        source_host_exe,
        copy_host_to_install_dir: copy_host,
        initial_workspace: initial_workspace.clone(),
        allow_send_to_gemini: true,
    }) {
        Ok(_report) => {
            if let Some(ref ws_path) = initial_workspace {
                let allow_sub = is_checked(state.chk_allow_subdirs);
                let _ = run_authorize_dir(&state.data_dir, ws_path, allow_sub);
                set_text(state.edit_workspace, "");
            }
            apply_snapshot(hwnd, state, false);
            show_msg(
                hwnd,
                "Native Host 绑定成功",
                "已完成 gcb-host 部署、内置固定扩展 ID 清单写入与 HKCU 注册表配置（免填扩展 ID）！",
                MB_OK | MB_ICONINFORMATION,
            );
        }
        Err(err) => {
            set_text(state.edit_log, &format!("[绑定失败] {err}"));
            show_msg(hwnd, "绑定失败", &err.to_string(), MB_OK | MB_ICONERROR);
        }
    }
}

fn handle_install_dock(hwnd: HWND, state: &mut AppState) {
    let mut selected = Vec::new();
    if is_checked(state.chk_antigravity) {
        selected.push("antigravity");
    }
    if is_checked(state.chk_cursor) {
        selected.push("cursor");
    }
    if is_checked(state.chk_codex) {
        selected.push("codex");
    }
    if is_checked(state.chk_claude) {
        selected.push("claude");
    }
    if selected.is_empty() {
        show_msg(
            hwnd,
            "未选择宿主 Agent",
            "请至少勾选一个要接入 GCB Dock 的外部宿主（Antigravity / Cursor / Codex / Claude Code）。",
            MB_OK | MB_ICONWARNING,
        );
        return;
    }

    let selector = selected.join(",");
    let explicit_exe = discover_host_executable(&state.install_dir);

    let chrome_dir = get_text(state.edit_chrome_data_dir).trim().to_string();
    let chrome_prof = get_text(state.edit_chrome_profile).trim().to_string();
    let chrome_opts = AgentChromeEnvOptions {
        chrome_user_data_dir: if chrome_dir.is_empty() {
            None
        } else {
            Some(chrome_dir)
        },
        chrome_profile_directory: if chrome_prof.is_empty() {
            None
        } else {
            Some(chrome_prof)
        },
        chrome_bin: None,
    };

    match run_install_agent_with_chrome_opts(
        &selector,
        &state.install_dir,
        explicit_exe.as_deref(),
        None,
        false,
        &chrome_opts,
    ) {
        Ok(report) => {
            apply_snapshot(hwnd, state, false);
            let mut summary = Vec::new();
            summary.push(format!(
                "✓ 已成功写入 GCB Dock MCP 配置与防套娃 Skill：\r\n  Skill: {}",
                report.skill_path
            ));
            for item in &report.agents {
                summary.push(format!("  • {:11} -> {}", item.agent, item.config_path));
            }
            if let Some(ref d) = chrome_opts.chrome_user_data_dir {
                summary.push(format!("  • 多账号 Chrome 数据目录: {d}"));
            }
            if let Some(ref p) = chrome_opts.chrome_profile_directory {
                summary.push(format!("  • Chrome Profile 子目录: {p}"));
            }
            set_text(state.edit_log, &summary.join("\r\n"));
            show_msg(
                hwnd,
                "GCB Dock 配置已更新",
                &summary.join("\n"),
                MB_OK | MB_ICONINFORMATION,
            );
        }
        Err(err) => {
            set_text(state.edit_log, &format!("[Dock 配置写入失败] {err}"));
            show_msg(
                hwnd,
                "Dock 配置写入失败",
                &err.to_string(),
                MB_OK | MB_ICONERROR,
            );
        }
    }
}

fn handle_init_profile(hwnd: HWND, state: &mut AppState) {
    let custom_dir = get_text(state.edit_chrome_data_dir).trim().to_string();
    let profile_dir = if custom_dir.is_empty() {
        None
    } else {
        Some(PathBuf::from(custom_dir))
    };
    let explicit_exe = discover_host_executable(&state.install_dir);

    match run_init_chrome_profile(InitProfileOptions {
        profile_dir,
        home_override: None,
        install_dir: state.install_dir.clone(),
        host_exe_path: explicit_exe,
        chrome_bin: None,
        start_url: None,
        bind_agent_target: None,
        create_desktop_shortcut: false,
        dry_run: false,
    }) {
        Ok(report) => {
            set_text(state.edit_chrome_data_dir, &report.profile_dir);
            let msg = format!(
                "✓ 独立小号浏览器目录已初始化！\r\n  隔离目录: {}\r\n  启动脚本: {}\r\n  后续步骤:\r\n  1) 双击上述启动脚本打开独立 Chrome 并登录小号、加载卡片 1 的扩展目录\r\n  2) 点击左侧「一键写入外部 Agent Dock 配置」即可自动绑定该隔离目录",
                report.profile_dir, report.launcher_script_path
            );
            set_text(state.edit_log, &msg);
            show_msg(
                hwnd,
                "独立小号 Chrome 目录已就绪",
                &msg.replace("\r\n", "\n"),
                MB_OK | MB_ICONINFORMATION,
            );
        }
        Err(err) => {
            set_text(state.edit_log, &format!("[初始化隔离目录失败] {err}"));
            show_msg(
                hwnd,
                "初始化隔离目录失败",
                &err.to_string(),
                MB_OK | MB_ICONERROR,
            );
        }
    }
}

fn handle_add_workspace(hwnd: HWND, state: &mut AppState) {
    let mut ws_text = get_text(state.edit_workspace).trim().to_string();
    if ws_text.is_empty() {
        if let Some(picked) = pick_path_dialog(hwnd, "选择要加入授权列表的项目目录或顶层父目录", true) {
            ws_text = picked.to_string_lossy().into_owned();
            set_text(state.edit_workspace, &ws_text);
        } else {
            return;
        }
    }
    let allow_subdirs = is_checked(state.chk_allow_subdirs);
    match run_authorize_dir(&state.data_dir, std::path::Path::new(&ws_text), allow_subdirs) {
        Ok(_) => {
            set_text(state.edit_workspace, "");
            apply_snapshot(hwnd, state, false);
        }
        Err(err) => {
            set_text(state.edit_log, &format!("[目录授权失败] {err}"));
            show_msg(hwnd, "目录授权失败", &err.to_string(), MB_OK | MB_ICONERROR);
        }
    }
}

fn handle_toggle_workspace_subdirs(hwnd: HWND, state: &mut AppState) {
    let Some(sel) = listbox_selected_index(state.list_workspaces) else {
        show_msg(
            hwnd,
            "请先选择目录",
            "请在上方已授权目录列表中选中一条项目记录。",
            MB_OK | MB_ICONINFORMATION,
        );
        return;
    };
    let Some(item) = state.workspace_items.get(sel).cloned() else {
        return;
    };
    let next_flag = !item.allow_subdirectory_dispatch;
    let res = WorkspaceRegistry::load(&state.data_dir)
        .and_then(|mut reg| reg.update_workspace_options(&item.workspace_id, Some(next_flag)));
    match res {
        Ok(_) => {
            apply_snapshot(hwnd, state, false);
        }
        Err(err) => {
            set_text(state.edit_log, &format!("[更新目录策略失败] {err}"));
            show_msg(
                hwnd,
                "更新目录策略失败",
                &err.to_string(),
                MB_OK | MB_ICONERROR,
            );
        }
    }
}

fn handle_revoke_workspace(hwnd: HWND, state: &mut AppState) {
    let Some(sel) = listbox_selected_index(state.list_workspaces) else {
        show_msg(
            hwnd,
            "请先选择目录",
            "请在上方已授权目录列表中选中要撤销的项目记录。",
            MB_OK | MB_ICONINFORMATION,
        );
        return;
    };
    let Some(item) = state.workspace_items.get(sel).cloned() else {
        return;
    };
    let confirm = show_msg(
        hwnd,
        "确认撤销目录授权",
        &format!(
            "确定要撤销对「{}」({}) 的本地访问授权吗？\n（撤销后下次访问该目录将重新弹窗确认）",
            item.name, item.root_path
        ),
        MB_YESNO | MB_ICONWARNING,
    );
    if confirm != IDYES {
        return;
    }
    let res = WorkspaceRegistry::load(&state.data_dir)
        .and_then(|mut reg| reg.revoke(&item.workspace_id));
    match res {
        Ok(_) => {
            apply_snapshot(hwnd, state, false);
        }
        Err(err) => {
            set_text(state.edit_log, &format!("[撤销目录失败] {err}"));
            show_msg(hwnd, "撤销目录失败", &err.to_string(), MB_OK | MB_ICONERROR);
        }
    }
}

fn handle_unregister(hwnd: HWND, state: &mut AppState) {
    let confirm = show_msg(
        hwnd,
        "确认解除绑定",
        "将移除 Windows HKCU NativeMessagingHosts 注册项与本地清单文件（保留已下载的扩展与授权项目记录）。是否继续？",
        MB_YESNO | MB_ICONWARNING,
    );
    if confirm != IDYES {
        return;
    }
    match run_setup_unregister(&state.install_dir, &state.data_dir, false) {
        Ok(_) => {
            apply_snapshot(hwnd, state, false);
            set_text(
                state.edit_log,
                "[已解除绑定] 已移除 HKCU 注册表项与 com.geminicoding.bridge.json 清单文件。",
            );
        }
        Err(err) => {
            set_text(state.edit_log, &format!("[解除绑定失败] {err}"));
            show_msg(hwnd, "解除绑定失败", &err.to_string(), MB_OK | MB_ICONERROR);
        }
    }
}

fn build_controls(hwnd: HWND, hinst: HINSTANCE, state: &mut AppState) {
    let dpi = state.dpi;
    let s = |px: i32| (px * dpi + 48) / 96;

    // Header & Status Banner (width 940, outer margin 20 -> inner 900)
    let title = create_child(
        hwnd,
        hinst,
        "STATIC",
        &format!(
            "Gemini Coding Bridge (gcb-host v{}) · 一站式扩展安装、Host 绑定与 Dock 协同",
            crate::rpc::HOST_VERSION
        ),
        SS_LEFT,
        0,
        s(20),
        s(14),
        s(900),
        s(24),
        0,
    );
    set_font(title, state.font_title);

    let subtitle = create_child(
        hwnd,
        hinst,
        "STATIC",
        "免管理员权限 · 32 位扩展 ID 只读展示 · 支持「下载最新扩展并解压」或「本地扩展目录」",
        SS_LEFT,
        0,
        s(20),
        s(40),
        s(900),
        s(18),
        0,
    );
    set_font(subtitle, state.font_small);
    state.canvas_muted_labels.push(subtitle);

    let banner = create_child(
        hwnd,
        hinst,
        "STATIC",
        "正在检查本地配置...",
        SS_LEFT,
        0,
        s(32),
        s(73),
        s(876),
        s(20),
        ID_LBL_BANNER,
    );
    set_font(banner, state.font_bold);
    state.lbl_banner = banner;

    // =========================================================================
    // Top-Left Card (x=20..464, y=110..398): 1. Chrome 扩展与本地 Host 绑定
    // =========================================================================
    let c1_title = create_child(
        hwnd,
        hinst,
        "STATIC",
        "1. Chrome 扩展与本地 Host 绑定",
        SS_LEFT,
        0,
        s(34),
        s(120),
        s(416),
        s(20),
        0,
    );
    set_font(c1_title, state.font_section);
    state.card_controls.push(c1_title);

    let radio_download = create_child(
        hwnd,
        hinst,
        "BUTTON",
        "下载最新扩展并解压",
        WS_TABSTOP | WS_GROUP | BS_AUTORADIOBUTTON as u32,
        0,
        s(34),
        s(144),
        s(190),
        s(20),
        ID_RADIO_MODE_DOWNLOAD,
    );
    set_font(radio_download, state.font_bold);
    state.radio_mode_download = radio_download;
    state.card_controls.push(radio_download);

    let radio_local = create_child(
        hwnd,
        hinst,
        "BUTTON",
        "本地扩展目录",
        WS_TABSTOP | BS_AUTORADIOBUTTON as u32,
        0,
        s(232),
        s(144),
        s(160),
        s(20),
        ID_RADIO_MODE_LOCAL,
    );
    set_font(radio_local, state.font_bold);
    state.radio_mode_local = radio_local;
    state.card_controls.push(radio_local);

    let btn_one_click = create_child(
        hwnd,
        hinst,
        "BUTTON",
        "下载最新扩展并解压",
        WS_TABSTOP | BS_DEFPUSHBUTTON as u32,
        0,
        s(34),
        s(170),
        s(206),
        s(30),
        ID_BTN_ONE_CLICK_SETUP,
    );
    set_font(btn_one_click, state.font_bold);
    state.btn_one_click = btn_one_click;

    let btn_import_dir = create_child(
        hwnd,
        hinst,
        "BUTTON",
        "选择本地扩展目录",
        WS_TABSTOP | BS_DEFPUSHBUTTON as u32,
        0,
        s(34),
        s(170),
        s(206),
        s(30),
        ID_BTN_IMPORT_EXT_DIR,
    );
    set_font(btn_import_dir, state.font_bold);
    state.btn_import_dir = btn_import_dir;

    let btn_bind_only = create_child(
        hwnd,
        hinst,
        "BUTTON",
        "仅绑定 Host",
        WS_TABSTOP | BS_PUSHBUTTON as u32,
        0,
        s(248),
        s(170),
        s(100),
        s(30),
        ID_BTN_BIND_ONLY,
    );
    set_font(btn_bind_only, state.font_regular);
    state.btn_bind_only = btn_bind_only;

    let btn_unreg = create_child(
        hwnd,
        hinst,
        "BUTTON",
        "解除绑定",
        WS_TABSTOP | BS_PUSHBUTTON as u32,
        0,
        s(356),
        s(170),
        s(94),
        s(30),
        ID_BTN_UNREGISTER,
    );
    set_font(btn_unreg, state.font_regular);

    let lbl_mode_hint = create_child(
        hwnd,
        hinst,
        "STATIC",
        "",
        SS_LEFT,
        0,
        s(34),
        s(214),
        s(416),
        s(52),
        0,
    );
    set_font(lbl_mode_hint, state.font_small);
    state.lbl_mode_hint = lbl_mode_hint;
    state.card_muted_labels.push(lbl_mode_hint);

    let lbl_progress_status = create_child(
        hwnd,
        hinst,
        "STATIC",
        "",
        SS_LEFT | SS_NOPREFIX | SS_ENDELLIPSIS,
        0,
        s(34),
        s(214),
        s(416),
        s(18),
        ID_LBL_PROGRESS_STATUS,
    );
    set_font(lbl_progress_status, state.font_small);
    state.lbl_progress_status = lbl_progress_status;

    let progress_bar = create_child(
        hwnd,
        hinst,
        "msctls_progress32",
        "",
        PBS_SMOOTH,
        0,
        s(34),
        s(238),
        s(416),
        s(18),
        ID_PROGRESS_BAR,
    );
    unsafe {
        SendMessageW(progress_bar, PBM_SETRANGE32, 0, 100);
        SendMessageW(progress_bar, PBM_SETPOS, 0, 0);
    }
    state.progress_bar = progress_bar;

    let edit_ext_dir = create_child(
        hwnd,
        hinst,
        "EDIT",
        "",
        WS_TABSTOP | ES_AUTOHSCROLL as u32 | ES_READONLY as u32,
        WS_EX_CLIENTEDGE,
        s(34),
        s(208),
        s(262),
        s(24),
        ID_EDIT_EXT_DIR,
    );
    set_font(edit_ext_dir, state.font_mono);
    state.edit_ext_dir = edit_ext_dir;

    let btn_open_ext = create_child(
        hwnd,
        hinst,
        "BUTTON",
        "打开目录",
        WS_TABSTOP | BS_PUSHBUTTON as u32,
        0,
        s(302),
        s(207),
        s(72),
        s(26),
        ID_BTN_OPEN_EXT_DIR,
    );
    set_font(btn_open_ext, state.font_regular);
    state.btn_open_ext = btn_open_ext;

    let btn_copy_ext = create_child(
        hwnd,
        hinst,
        "BUTTON",
        "复制路径",
        WS_TABSTOP | BS_PUSHBUTTON as u32,
        0,
        s(378),
        s(207),
        s(72),
        s(26),
        ID_BTN_COPY_EXT_DIR,
    );
    set_font(btn_copy_ext, state.font_regular);
    state.btn_copy_ext = btn_copy_ext;

    let lbl_ext_status = create_child(
        hwnd,
        hinst,
        "STATIC",
        "",
        SS_LEFT | SS_NOPREFIX | SS_ENDELLIPSIS,
        0,
        s(34),
        s(236),
        s(416),
        s(16),
        ID_LBL_EXT_STATUS,
    );
    set_font(lbl_ext_status, state.font_small);
    state.lbl_ext_status = lbl_ext_status;

    let lbl_ext_id = create_child(
        hwnd,
        hinst,
        "STATIC",
        "扩展 32 位 ID（只读）:",
        SS_LEFT,
        0,
        s(34),
        s(259),
        s(124),
        s(16),
        0,
    );
    set_font(lbl_ext_id, state.font_small);
    state.lbl_ext_id = lbl_ext_id;
    state.card_muted_labels.push(lbl_ext_id);

    let edit_ext_id = create_child(
        hwnd,
        hinst,
        "EDIT",
        "",
        WS_TABSTOP | ES_AUTOHSCROLL as u32 | ES_READONLY as u32,
        WS_EX_CLIENTEDGE,
        s(160),
        s(256),
        s(290),
        s(22),
        ID_EDIT_EXT_ID_READONLY,
    );
    set_font(edit_ext_id, state.font_mono);
    state.edit_ext_id = edit_ext_id;

    let lbl_host_status = create_child(
        hwnd,
        hinst,
        "STATIC",
        "",
        SS_LEFT | SS_NOPREFIX | SS_ENDELLIPSIS,
        0,
        s(34),
        s(286),
        s(416),
        s(16),
        ID_LBL_HOST_STATUS,
    );
    set_font(lbl_host_status, state.font_small);
    state.lbl_host_status = lbl_host_status;

    let chk_copy = create_child(
        hwnd,
        hinst,
        "BUTTON",
        "同步 gcb-host.exe 到默认安装目录",
        WS_TABSTOP | BS_AUTOCHECKBOX as u32,
        0,
        s(34),
        s(308),
        s(416),
        s(18),
        ID_CHK_COPY_HOST,
    );
    set_font(chk_copy, state.font_small);
    set_checked(chk_copy, true);
    state.chk_copy_host = chk_copy;
    state.card_controls.push(chk_copy);

    let chk_show_done = create_child(
        hwnd,
        hinst,
        "BUTTON",
        "完成后自动弹出 Chrome 加载指引对话框",
        WS_TABSTOP | BS_AUTOCHECKBOX as u32,
        0,
        s(34),
        s(328),
        s(416),
        s(18),
        ID_CHK_SHOW_DONE_DIALOG,
    );
    set_font(chk_show_done, state.font_small);
    set_checked(chk_show_done, state.prefs.show_setup_done_dialog);
    state.chk_show_done_dialog = chk_show_done;
    state.card_controls.push(chk_show_done);

    let chk_consent = create_child(
        hwnd,
        hinst,
        "BUTTON",
        "知悉授权目录代码将随会话发往网页模型，命令以当前用户运行",
        WS_TABSTOP | BS_AUTOCHECKBOX as u32,
        0,
        s(34),
        s(348),
        s(416),
        s(18),
        ID_CHK_CONSENT,
    );
    set_font(chk_consent, state.font_small);
    set_checked(chk_consent, true);
    state.chk_consent = chk_consent;
    state.card_controls.push(chk_consent);

    let c1_step_hint = create_child(
        hwnd,
        hinst,
        "STATIC",
        "Chrome 打开 chrome://extensions/ 开启开发者模式并加载上方目录",
        SS_LEFT,
        0,
        s(34),
        s(370),
        s(416),
        s(16),
        0,
    );
    set_font(c1_step_hint, state.font_small);
    state.c1_step_hint = c1_step_hint;
    state.card_muted_labels.push(c1_step_hint);

    // =========================================================================
    // Top-Right Card (x=476..920, y=110..398): 2. GCB Dock 外部 Agent 协同与多账号
    // =========================================================================
    let c2_title = create_child(
        hwnd,
        hinst,
        "STATIC",
        "2. GCB Dock 外部 Agent 协同与多账号 Chrome",
        SS_LEFT,
        0,
        s(490),
        s(122),
        s(416),
        s(20),
        0,
    );
    set_font(c2_title, state.font_section);
    state.card_controls.push(c2_title);

    let c2_sub = create_child(
        hwnd,
        hinst,
        "STATIC",
        "一键把 gcb-host mcp-stdio 与防套娃 Skill (~/.agents/skills/gcb-dock) 写入外部宿主：",
        SS_LEFT,
        0,
        s(490),
        s(146),
        s(416),
        s(18),
        0,
    );
    set_font(c2_sub, state.font_small);
    state.card_muted_labels.push(c2_sub);

    let chk_ag = create_child(
        hwnd,
        hinst,
        "BUTTON",
        "Antigravity",
        WS_TABSTOP | BS_AUTOCHECKBOX as u32,
        0,
        s(490),
        s(168),
        s(98),
        s(22),
        ID_CHK_AGENT_ANTIGRAVITY,
    );
    set_font(chk_ag, state.font_regular);
    set_checked(chk_ag, true);
    state.chk_antigravity = chk_ag;
    state.card_controls.push(chk_ag);

    let chk_cur = create_child(
        hwnd,
        hinst,
        "BUTTON",
        "Cursor",
        WS_TABSTOP | BS_AUTOCHECKBOX as u32,
        0,
        s(596),
        s(168),
        s(82),
        s(22),
        ID_CHK_AGENT_CURSOR,
    );
    set_font(chk_cur, state.font_regular);
    set_checked(chk_cur, true);
    state.chk_cursor = chk_cur;
    state.card_controls.push(chk_cur);

    let chk_cdx = create_child(
        hwnd,
        hinst,
        "BUTTON",
        "Codex CLI",
        WS_TABSTOP | BS_AUTOCHECKBOX as u32,
        0,
        s(686),
        s(168),
        s(96),
        s(22),
        ID_CHK_AGENT_CODEX,
    );
    set_font(chk_cdx, state.font_regular);
    set_checked(chk_cdx, true);
    state.chk_codex = chk_cdx;
    state.card_controls.push(chk_cdx);

    let chk_cld = create_child(
        hwnd,
        hinst,
        "BUTTON",
        "Claude Code",
        WS_TABSTOP | BS_AUTOCHECKBOX as u32,
        0,
        s(790),
        s(168),
        s(116),
        s(22),
        ID_CHK_AGENT_CLAUDE,
    );
    set_font(chk_cld, state.font_regular);
    set_checked(chk_cld, true);
    state.chk_claude = chk_cld;
    state.card_controls.push(chk_cld);

    let c2_dir_lbl = create_child(
        hwnd,
        hinst,
        "STATIC",
        "离线自动唤醒 Chrome 数据目录（选填 · 用于多账号隔离 --user-data-dir）：",
        SS_LEFT,
        0,
        s(490),
        s(198),
        s(416),
        s(18),
        0,
    );
    set_font(c2_dir_lbl, state.font_bold);
    state.card_controls.push(c2_dir_lbl);

    let edit_cdir = create_child(
        hwnd,
        hinst,
        "EDIT",
        "",
        WS_TABSTOP | ES_AUTOHSCROLL as u32,
        WS_EX_CLIENTEDGE,
        s(490),
        s(218),
        s(318),
        s(26),
        ID_EDIT_CHROME_DATA_DIR,
    );
    set_font(edit_cdir, state.font_mono);
    set_cue_banner(edit_cdir, "留空使用系统默认 Chrome；例 D:\\chrome-gemini-work");
    state.edit_chrome_data_dir = edit_cdir;

    let btn_cdir = create_child(
        hwnd,
        hinst,
        "BUTTON",
        "选择目录...",
        WS_TABSTOP | BS_PUSHBUTTON as u32,
        0,
        s(814),
        s(217),
        s(92),
        s(28),
        ID_BTN_BROWSE_CHROME_DIR,
    );
    set_font(btn_cdir, state.font_regular);

    let c2_prof_lbl = create_child(
        hwnd,
        hinst,
        "STATIC",
        "Chrome Profile 子目录名（选填 · 例 Default / Profile 1）：",
        SS_LEFT,
        0,
        s(490),
        s(252),
        s(270),
        s(18),
        0,
    );
    set_font(c2_prof_lbl, state.font_bold);
    state.card_controls.push(c2_prof_lbl);

    let edit_cprof = create_child(
        hwnd,
        hinst,
        "EDIT",
        "",
        WS_TABSTOP | ES_AUTOHSCROLL as u32,
        WS_EX_CLIENTEDGE,
        s(490),
        s(272),
        s(416),
        s(26),
        ID_EDIT_CHROME_PROFILE,
    );
    set_font(edit_cprof, state.font_mono);
    set_cue_banner(edit_cprof, "留空默认当前 Profile；多账号可填 Default 或 Profile 2");
    state.edit_chrome_profile = edit_cprof;

    let lbl_dock_st = create_child(
        hwnd,
        hinst,
        "STATIC",
        "",
        SS_LEFT,
        0,
        s(490),
        s(306),
        s(416),
        s(36),
        ID_LBL_DOCK_STATUS,
    );
    set_font(lbl_dock_st, state.font_small);
    state.lbl_dock_status = lbl_dock_st;
    state.card_muted_labels.push(lbl_dock_st);

    let btn_install_dock = create_child(
        hwnd,
        hinst,
        "BUTTON",
        "一键写入外部 Agent Dock 配置",
        WS_TABSTOP | BS_PUSHBUTTON as u32,
        0,
        s(490),
        s(354),
        s(236),
        s(32),
        ID_BTN_INSTALL_DOCK,
    );
    set_font(btn_install_dock, state.font_bold);

    let btn_init_profile = create_child(
        hwnd,
        hinst,
        "BUTTON",
        "初始化独立小号目录",
        WS_TABSTOP | BS_PUSHBUTTON as u32,
        0,
        s(734),
        s(354),
        s(172),
        s(32),
        ID_BTN_INIT_PROFILE,
    );
    set_font(btn_init_profile, state.font_regular);

    // =========================================================================
    // Middle Full-Width Card (x=20..920, y=408..596): 3. 授权项目目录管理
    // =========================================================================
    let c3_title = create_child(
        hwnd,
        hinst,
        "STATIC",
        "3. 已授权本地项目目录管理（未预先添加的目录在首次派活时也会自动弹窗确认加入）",
        SS_LEFT,
        0,
        s(34),
        s(418),
        s(872),
        s(20),
        0,
    );
    set_font(c3_title, state.font_section);
    state.card_controls.push(c3_title);

    let list_ws = create_child(
        hwnd,
        hinst,
        "LISTBOX",
        "",
        WS_TABSTOP | WS_VSCROLL | WS_HSCROLL | LBS_NOTIFY | LBS_NOINTEGRALHEIGHT,
        WS_EX_CLIENTEDGE,
        s(34),
        s(442),
        s(872),
        s(82),
        ID_LIST_WORKSPACES,
    );
    set_font(list_ws, state.font_mono);
    state.list_workspaces = list_ws;

    let edit_ws = create_child(
        hwnd,
        hinst,
        "EDIT",
        "",
        WS_TABSTOP | ES_AUTOHSCROLL as u32,
        WS_EX_CLIENTEDGE,
        s(34),
        s(532),
        s(434),
        s(26),
        ID_EDIT_WORKSPACE,
    );
    set_font(edit_ws, state.font_mono);
    set_cue_banner(
        edit_ws,
        "输入或浏览要预授权的工程目录 / 顶层代码父目录（如 E:\\winsegit）",
    );
    state.edit_workspace = edit_ws;

    let btn_browse_ws = create_child(
        hwnd,
        hinst,
        "BUTTON",
        "浏览...",
        WS_TABSTOP | BS_PUSHBUTTON as u32,
        0,
        s(474),
        s(531),
        s(76),
        s(28),
        ID_BTN_BROWSE_WS,
    );
    set_font(btn_browse_ws, state.font_regular);

    let btn_add_ws = create_child(
        hwnd,
        hinst,
        "BUTTON",
        "+ 添加授权目录",
        WS_TABSTOP | BS_PUSHBUTTON as u32,
        0,
        s(556),
        s(531),
        s(118),
        s(28),
        ID_BTN_ADD_WS,
    );
    set_font(btn_add_ws, state.font_bold);

    let btn_toggle_sub = create_child(
        hwnd,
        hinst,
        "BUTTON",
        "切换子目录收窄",
        WS_TABSTOP | BS_PUSHBUTTON as u32,
        0,
        s(680),
        s(531),
        s(118),
        s(28),
        ID_BTN_TOGGLE_SUBDIRS,
    );
    set_font(btn_toggle_sub, state.font_regular);

    let btn_revoke_ws = create_child(
        hwnd,
        hinst,
        "BUTTON",
        "撤销选中",
        WS_TABSTOP | BS_PUSHBUTTON as u32,
        0,
        s(804),
        s(531),
        s(102),
        s(28),
        ID_BTN_REVOKE_WS,
    );
    set_font(btn_revoke_ws, state.font_regular);

    let chk_subdirs = create_child(
        hwnd,
        hinst,
        "BUTTON",
        "新添加目录允许按子仓库自动收窄派发作用域（推荐开启：授权顶层父目录后，子项目会话严格锁定在各自子文件夹内防串台）",
        WS_TABSTOP | BS_AUTOCHECKBOX as u32,
        0,
        s(34),
        s(566),
        s(872),
        s(20),
        ID_CHK_ALLOW_SUBDIRS,
    );
    set_font(chk_subdirs, state.font_small);
    set_checked(chk_subdirs, true);
    state.chk_allow_subdirs = chk_subdirs;
    state.card_controls.push(chk_subdirs);

    // =========================================================================
    // Card 4 (x=20..920, y=604..684): 4. 浏览器后台常驻与防休眠节流优化
    // =========================================================================
    let c4_title = create_child(
        hwnd,
        hinst,
        "STATIC",
        "4. 浏览器后台常驻与防休眠节流（防切后台断流：加白名单 + 关节能/效率模式 + 独立小窗不最小化）",
        SS_LEFT,
        0,
        s(34),
        s(614),
        s(872),
        s(18),
        0,
    );
    set_font(c4_title, state.font_section);
    state.card_controls.push(c4_title);

    let btn_cp_chrome = create_child(
        hwnd,
        hinst,
        "BUTTON",
        "复制 chrome://settings/performance",
        WS_TABSTOP | BS_PUSHBUTTON as u32,
        0,
        s(34),
        s(642),
        s(242),
        s(28),
        ID_BTN_COPY_CHROME_PERF,
    );
    set_font(btn_cp_chrome, state.font_regular);

    let btn_cp_edge = create_child(
        hwnd,
        hinst,
        "BUTTON",
        "复制 edge://settings/system",
        WS_TABSTOP | BS_PUSHBUTTON as u32,
        0,
        s(284),
        s(642),
        s(208),
        s(28),
        ID_BTN_COPY_EDGE_PERF,
    );
    set_font(btn_cp_edge, state.font_regular);

    let btn_cp_dom = create_child(
        hwnd,
        hinst,
        "BUTTON",
        "复制白名单 gemini.google.com",
        WS_TABSTOP | BS_PUSHBUTTON as u32,
        0,
        s(500),
        s(642),
        s(208),
        s(28),
        ID_BTN_COPY_GEMINI_DOMAIN,
    );
    set_font(btn_cp_dom, state.font_regular);

    let btn_ka_guide = create_child(
        hwnd,
        hinst,
        "BUTTON",
        "查看常驻设置与独立小窗指南",
        WS_TABSTOP | BS_PUSHBUTTON as u32,
        0,
        s(716),
        s(642),
        s(190),
        s(28),
        ID_BTN_KEEPALIVE_GUIDE,
    );
    set_font(btn_ka_guide, state.font_bold);

    // =========================================================================
    // Bottom Diagnostics & Log Area (y=696..820)
    // =========================================================================
    let btn_doctor = create_child(
        hwnd,
        hinst,
        "BUTTON",
        "刷新状态 / 全链路体检",
        WS_TABSTOP | BS_PUSHBUTTON as u32,
        0,
        s(20),
        s(696),
        s(176),
        s(30),
        ID_BTN_DOCTOR,
    );
    set_font(btn_doctor, state.font_regular);

    let btn_open_dir = create_child(
        hwnd,
        hinst,
        "BUTTON",
        "打开本地安装与数据目录",
        WS_TABSTOP | BS_PUSHBUTTON as u32,
        0,
        s(204),
        s(696),
        s(186),
        s(30),
        ID_BTN_OPEN_DIR,
    );
    set_font(btn_open_dir, state.font_regular);

    let footer_tip = create_child(
        hwnd,
        hinst,
        "STATIC",
        "提示：只需在 Chrome 开发者模式加载卡片 1 中的扩展目录即可自动连接，无需手动复制扩展 ID。",
        SS_LEFT,
        0,
        s(404),
        s(702),
        s(516),
        s(20),
        0,
    );
    set_font(footer_tip, state.font_small);
    state.canvas_muted_labels.push(footer_tip);

    let edit_log = create_child(
        hwnd,
        hinst,
        "EDIT",
        "",
        WS_TABSTOP
            | WS_BORDER
            | WS_VSCROLL
            | ES_MULTILINE as u32
            | ES_READONLY as u32
            | ES_AUTOVSCROLL as u32,
        0,
        s(20),
        s(732),
        s(900),
        s(88),
        ID_EDIT_LOG,
    );
    set_font(edit_log, state.font_mono);
    state.edit_log = edit_log;
}

unsafe extern "system" fn wnd_proc(
    hwnd: HWND,
    msg: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    match msg {
        WM_CREATE => {
            let cs = &*(lparam as *const CREATESTRUCTW);
            let auto_setup = !cs.lpCreateParams.is_null();
            let raw_dpi = GetDpiForWindow(hwnd) as i32;
            let dpi = if raw_dpi > 0 { raw_dpi } else { 96 };
            let mut state = Box::new(AppState::new(dpi));
            build_controls(hwnd, cs.hInstance, &mut state);
            let snap = apply_snapshot(hwnd, &mut state, true);
            let current_exe_differs = std::env::current_exe()
                .ok()
                .filter(|p| p.is_file())
                .map(|cur| {
                    let installed_exe = state.install_dir.join("gcb-host.exe");
                    !installed_exe.is_file()
                        || (!crate::setup::same_filesystem_path(&cur, &installed_exe)
                            && crate::setup::sha256_hex_file(&cur).ok()
                                != crate::setup::sha256_hex_file(&installed_exe).ok())
                })
                .unwrap_or(false);
            if auto_setup
                && (!snap.extension.installed
                    || snap.extension.version.as_deref() != Some(crate::rpc::HOST_VERSION)
                    || !snap.doctor.healthy
                    || current_exe_differs)
            {
                let (configured_dir, is_custom) =
                    resolve_configured_extension_dir(&state.install_dir, &state.data_dir);
                let auto_local_dir = if is_custom && configured_dir.is_dir() {
                    Some(configured_dir)
                } else {
                    None
                };
                start_one_click_setup(hwnd, &mut state, auto_local_dir);
            }
            SetWindowLongPtrW(hwnd, GWLP_USERDATA, Box::into_raw(state) as isize);
            0
        }
        WM_APP_SETUP_PROGRESS => {
            if lparam != 0 {
                let prog = Box::from_raw(lparam as *mut ExtensionProgress);
                let state_ptr = GetWindowLongPtrW(hwnd, GWLP_USERDATA) as *mut AppState;
                if !state_ptr.is_null() {
                    let state = &mut *state_ptr;
                    handle_setup_progress(state, *prog);
                }
            }
            0
        }
        WM_APP_SETUP_DONE => {
            let state_ptr = GetWindowLongPtrW(hwnd, GWLP_USERDATA) as *mut AppState;
            if !state_ptr.is_null() {
                let state = &mut *state_ptr;
                handle_one_click_setup_done(hwnd, state, lparam);
            } else if lparam != 0 {
                let _ = Box::from_raw(lparam as *mut Result<UnifiedInstallReport, String>);
            }
            0
        }
        WM_PAINT => {
            let state_ptr = GetWindowLongPtrW(hwnd, GWLP_USERDATA) as *mut AppState;
            let mut ps: PAINTSTRUCT = std::mem::zeroed();
            let hdc = BeginPaint(hwnd, &mut ps);
            if !state_ptr.is_null() {
                let state = &*state_ptr;
                FillRect(hdc, &ps.rcPaint, state.brush_canvas);

                let pen = CreatePen(PS_SOLID as i32, 1, COL_BORDER);
                let old_pen = SelectObject(hdc, pen as HGDIOBJ);

                let banner_brush = if state.banner_ok {
                    state.brush_banner_ok
                } else {
                    state.brush_banner_warn
                };
                let old_brush = SelectObject(hdc, banner_brush as HGDIOBJ);
                RoundRect(
                    hdc,
                    state.s(20),
                    state.s(64),
                    state.s(920),
                    state.s(100),
                    state.s(8),
                    state.s(8),
                );

                SelectObject(hdc, state.brush_card as HGDIOBJ);
                RoundRect(
                    hdc,
                    state.s(20),
                    state.s(110),
                    state.s(464),
                    state.s(398),
                    state.s(10),
                    state.s(10),
                );
                RoundRect(
                    hdc,
                    state.s(476),
                    state.s(110),
                    state.s(920),
                    state.s(398),
                    state.s(10),
                    state.s(10),
                );
                RoundRect(
                    hdc,
                    state.s(20),
                    state.s(408),
                    state.s(920),
                    state.s(596),
                    state.s(10),
                    state.s(10),
                );
                RoundRect(
                    hdc,
                    state.s(20),
                    state.s(604),
                    state.s(920),
                    state.s(684),
                    state.s(10),
                    state.s(10),
                );

                SelectObject(hdc, old_brush);
                SelectObject(hdc, old_pen);
                DeleteObject(pen as HGDIOBJ);
            }
            EndPaint(hwnd, &ps);
            0
        }
        WM_CTLCOLORSTATIC | WM_CTLCOLORBTN => {
            let state_ptr = GetWindowLongPtrW(hwnd, GWLP_USERDATA) as *mut AppState;
            if !state_ptr.is_null() {
                let state = &*state_ptr;
                let hdc = wparam as HDC;
                let ctrl = lparam as HWND;
                SetBkMode(hdc, TRANSPARENT as i32);
                if ctrl == state.lbl_banner {
                    SetTextColor(
                        hdc,
                        if state.banner_ok {
                            COL_TEXT_OK
                        } else {
                            COL_TEXT_WARN
                        },
                    );
                    SetBkColor(
                        hdc,
                        if state.banner_ok {
                            COL_BG_BANNER_OK
                        } else {
                            COL_BG_BANNER_WARN
                        },
                    );
                    return (if state.banner_ok {
                        state.brush_banner_ok
                    } else {
                        state.brush_banner_warn
                    }) as LRESULT;
                }
                if ctrl == state.lbl_progress_status {
                    SetTextColor(hdc, COL_TEXT_INFO);
                    SetBkColor(hdc, COL_BG_CARD);
                    return state.brush_card as LRESULT;
                }
                if ctrl == state.lbl_ext_status {
                    let col = if state.setup_busy {
                        COL_TEXT_INFO
                    } else if state.ext_installed {
                        COL_TEXT_OK
                    } else {
                        COL_TEXT_WARN
                    };
                    SetTextColor(hdc, col);
                    SetBkColor(hdc, COL_BG_CARD);
                    return state.brush_card as LRESULT;
                }
                if ctrl == state.lbl_host_status {
                    let col = if state.host_exe_present {
                        COL_TEXT_OK
                    } else {
                        COL_TEXT_WARN
                    };
                    SetTextColor(hdc, col);
                    SetBkColor(hdc, COL_BG_CARD);
                    return state.brush_card as LRESULT;
                }
                if ctrl == state.edit_log || ctrl == state.edit_ext_dir || ctrl == state.edit_ext_id {
                    SetTextColor(hdc, COL_TEXT_PRIMARY);
                    SetBkColor(hdc, COL_BG_LOG);
                    return state.brush_log as LRESULT;
                }
                if state.card_muted_labels.contains(&ctrl) {
                    SetTextColor(hdc, COL_TEXT_MUTED);
                    SetBkColor(hdc, COL_BG_CARD);
                    return state.brush_card as LRESULT;
                }
                if state.card_controls.contains(&ctrl) {
                    SetTextColor(hdc, COL_TEXT_PRIMARY);
                    SetBkColor(hdc, COL_BG_CARD);
                    return state.brush_card as LRESULT;
                }
                if state.canvas_muted_labels.contains(&ctrl) {
                    SetTextColor(hdc, COL_TEXT_MUTED);
                    SetBkColor(hdc, COL_BG_CANVAS);
                    return state.brush_canvas as LRESULT;
                }
                SetTextColor(hdc, COL_TEXT_PRIMARY);
                SetBkColor(hdc, COL_BG_CANVAS);
                return state.brush_canvas as LRESULT;
            }
            DefWindowProcW(hwnd, msg, wparam, lparam)
        }
        WM_CTLCOLOREDIT | WM_CTLCOLORLISTBOX => {
            let state_ptr = GetWindowLongPtrW(hwnd, GWLP_USERDATA) as *mut AppState;
            if !state_ptr.is_null() {
                let state = &*state_ptr;
                let hdc = wparam as HDC;
                let ctrl = lparam as HWND;
                if ctrl == state.edit_log || ctrl == state.edit_ext_dir || ctrl == state.edit_ext_id {
                    SetTextColor(hdc, COL_TEXT_PRIMARY);
                    SetBkColor(hdc, COL_BG_LOG);
                    return state.brush_log as LRESULT;
                }
                if ctrl == state.list_workspaces {
                    SetTextColor(hdc, COL_TEXT_PRIMARY);
                    SetBkColor(hdc, COL_BG_CARD);
                    return state.brush_card as LRESULT;
                }
            }
            DefWindowProcW(hwnd, msg, wparam, lparam)
        }
        WM_COMMAND => {
            let state_ptr = GetWindowLongPtrW(hwnd, GWLP_USERDATA) as *mut AppState;
            if !state_ptr.is_null() {
                let state = &mut *state_ptr;
                let ctrl_id = (wparam & 0xFFFF) as i32;
                let notify = ((wparam >> 16) & 0xFFFF) as u32;
                match (ctrl_id, notify) {
                    (ID_RADIO_MODE_DOWNLOAD, BN_CLICKED) => {
                        state.mode_local = false;
                        sync_card1_mode_ui(hwnd, state);
                    }
                    (ID_RADIO_MODE_LOCAL, BN_CLICKED) => {
                        state.mode_local = true;
                        sync_card1_mode_ui(hwnd, state);
                    }
                    (ID_CHK_SHOW_DONE_DIALOG, BN_CLICKED) => {
                        state.prefs.show_setup_done_dialog = is_checked(state.chk_show_done_dialog);
                        let _ = save_setup_prefs(&state.data_dir, &state.prefs);
                    }
                    (ID_BTN_OPEN_EXT_DIR, BN_CLICKED) => {
                        let target_dir = if state.mode_local {
                            state.prefs.custom_extension_dir.as_deref().map(PathBuf::from)
                        } else {
                            Some(resolve_extension_dir(&state.install_dir, None))
                        };
                        match target_dir {
                            Some(ext_dir) if ext_dir.is_dir() => {
                                open_folder_in_explorer(hwnd, &ext_dir);
                            }
                            _ => {
                                open_folder_in_explorer(hwnd, &state.install_dir);
                                let tip = if state.mode_local {
                                    "提示：尚未选择本地扩展目录，请点击「选择本地扩展目录」。"
                                } else {
                                    "提示：扩展目录尚未生成，请点击「下载最新扩展并解压」。"
                                };
                                set_text(state.edit_log, tip);
                            }
                        }
                    }
                    (ID_BTN_COPY_EXT_DIR, BN_CLICKED) => {
                        let target_dir = if state.mode_local {
                            state.prefs.custom_extension_dir.as_deref().map(PathBuf::from)
                        } else {
                            Some(resolve_extension_dir(&state.install_dir, None))
                        };
                        match target_dir {
                            Some(ext_dir) if ext_dir.is_dir() => {
                                let text = ext_dir.to_string_lossy().into_owned();
                                if write_clipboard_text(hwnd, &text) {
                                    set_text(
                                        state.edit_log,
                                        &format!(
                                            "✓ 已复制扩展目录路径：{text}\r\n请在 Chrome 打开 chrome://extensions/ -> 开启开发者模式 -> 点击「加载已解压的扩展程序」并直接粘贴路径。"
                                        ),
                                    );
                                }
                            }
                            _ => {
                                let body = if state.mode_local {
                                    "尚未选择有效的本地扩展目录。\n请先点击「选择本地扩展目录」后再复制路径。"
                                } else {
                                    "官方扩展尚未下载，目录暂不存在。\n请先点击「下载最新扩展并解压」后再复制路径。"
                                };
                                show_msg(hwnd, "扩展目录尚未就绪", body, MB_OK | MB_ICONWARNING);
                            }
                        }
                    }
                    (ID_BTN_IMPORT_EXT_DIR, BN_CLICKED) => {
                        if let Some(dir_path) = pick_path_dialog(
                            hwnd,
                            "选择本地 Chrome 扩展目录（如 extension\\.output\\chrome-mv3）",
                            true,
                        ) {
                            start_one_click_setup(hwnd, state, Some(dir_path));
                        }
                    }
                    (ID_BTN_ONE_CLICK_SETUP, BN_CLICKED) => {
                        start_one_click_setup(hwnd, state, None);
                    }
                    (ID_BTN_BIND_ONLY, BN_CLICKED) => {
                        handle_bind_only(hwnd, state);
                    }
                    (ID_BTN_UNREGISTER, BN_CLICKED) => {
                        handle_unregister(hwnd, state);
                    }
                    (ID_BTN_BROWSE_CHROME_DIR, BN_CLICKED) => {
                        if let Some(path) =
                            pick_path_dialog(hwnd, "选择多账号 Chrome User Data Dir 目录", true)
                        {
                            set_text(state.edit_chrome_data_dir, &path.to_string_lossy());
                        }
                    }
                    (ID_BTN_INSTALL_DOCK, BN_CLICKED) => {
                        handle_install_dock(hwnd, state);
                    }
                    (ID_BTN_INIT_PROFILE, BN_CLICKED) => {
                        handle_init_profile(hwnd, state);
                    }
                    (ID_BTN_BROWSE_WS, BN_CLICKED) => {
                        if let Some(path) =
                            pick_path_dialog(hwnd, "选择要授权的本地项目或父级代码目录", true)
                        {
                            set_text(state.edit_workspace, &path.to_string_lossy());
                        }
                    }
                    (ID_BTN_ADD_WS, BN_CLICKED) => {
                        handle_add_workspace(hwnd, state);
                    }
                    (ID_BTN_TOGGLE_SUBDIRS, BN_CLICKED) => {
                        handle_toggle_workspace_subdirs(hwnd, state);
                    }
                    (ID_BTN_REVOKE_WS, BN_CLICKED) => {
                        handle_revoke_workspace(hwnd, state);
                    }
                    (ID_BTN_DOCTOR, BN_CLICKED) => {
                        apply_snapshot(hwnd, state, false);
                    }
                    (ID_BTN_OPEN_DIR, BN_CLICKED) => {
                        open_folder_in_explorer(hwnd, &state.install_dir);
                    }
                    (ID_BTN_COPY_CHROME_PERF, BN_CLICKED) => {
                        if write_clipboard_text(hwnd, "chrome://settings/performance") {
                            set_text(
                                state.edit_log,
                                "✓ 已复制 chrome://settings/performance —— 粘贴到 Chrome 地址栏回车，将 gemini.google.com 加入「始终让这些网站保持活跃状态」并关闭「节能模式」。",
                            );
                        }
                    }
                    (ID_BTN_COPY_EDGE_PERF, BN_CLICKED) => {
                        if write_clipboard_text(hwnd, "edge://settings/system") {
                            set_text(
                                state.edit_log,
                                "✓ 已复制 edge://settings/system —— 粘贴到 Edge 地址栏回车，将 gemini.google.com 加入「从不将这些网站置于睡眠状态」并关闭「效率模式」。",
                            );
                        }
                    }
                    (ID_BTN_COPY_GEMINI_DOMAIN, BN_CLICKED) => {
                        if write_clipboard_text(hwnd, "gemini.google.com") {
                            set_text(
                                state.edit_log,
                                "✓ 已复制 gemini.google.com —— 请粘贴到浏览器性能设置的常驻/防睡眠白名单输入框中（若同时使用 AI Studio 也建议添加 aistudio.google.com）。",
                            );
                        }
                    }
                    (ID_BTN_KEEPALIVE_GUIDE, BN_CLICKED) => {
                        show_browser_keepalive_guide(hwnd);
                    }
                    _ => {}
                }
            }
            0
        }
        WM_DESTROY => {
            let state_ptr = GetWindowLongPtrW(hwnd, GWLP_USERDATA) as *mut AppState;
            if !state_ptr.is_null() {
                let mut state = Box::from_raw(state_ptr);
                state.destroy_gdi();
                SetWindowLongPtrW(hwnd, GWLP_USERDATA, 0);
            }
            PostQuitMessage(0);
            0
        }
        _ => DefWindowProcW(hwnd, msg, wparam, lparam),
    }
}

/// If launched by double-clicking in Explorer / Start Menu / Installer (sole owner of a newly
/// created console window), hide and detach that console immediately before showing the Win32 GUI.
fn hide_own_console_window() {
    unsafe {
        let mut pids = [0u32; 4];
        let count = GetConsoleProcessList(pids.as_mut_ptr(), pids.len() as u32);
        if count == 1 {
            let console_hwnd = GetConsoleWindow();
            if !console_hwnd.is_null() {
                ShowWindow(console_hwnd, SW_HIDE);
            }
            let _ = FreeConsole();
        }
    }
}

pub fn run(auto_setup: bool) {
    hide_own_console_window();
    unsafe {
        let _ = SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
        let icc = INITCOMMONCONTROLSEX {
            dwSize: std::mem::size_of::<INITCOMMONCONTROLSEX>() as u32,
            dwICC: ICC_STANDARD_CLASSES | ICC_PROGRESS_CLASS,
        };
        InitCommonControlsEx(&icc);

        let hinst = GetModuleHandleW(ptr::null());
        let icon_res_id = 1usize as *const u16;
        let app_icon = LoadIconW(hinst, icon_res_id);
        let app_icon_sm = LoadImageW(
            hinst,
            icon_res_id,
            IMAGE_ICON,
            GetSystemMetrics(SM_CXSMICON),
            GetSystemMetrics(SM_CYSMICON),
            LR_DEFAULTSIZE,
        ) as HICON;
        let class_name = to_wide("GcbSetupWindowClass");
        let wc = WNDCLASSEXW {
            cbSize: std::mem::size_of::<WNDCLASSEXW>() as u32,
            style: CS_HREDRAW | CS_VREDRAW,
            lpfnWndProc: Some(wnd_proc),
            cbClsExtra: 0,
            cbWndExtra: 0,
            hInstance: hinst,
            hIcon: app_icon,
            hCursor: LoadCursorW(ptr::null_mut(), IDC_ARROW),
            hbrBackground: ptr::null_mut(),
            lpszMenuName: ptr::null(),
            lpszClassName: class_name.as_ptr(),
            hIconSm: if !app_icon_sm.is_null() {
                app_icon_sm
            } else {
                app_icon
            },
        };
        RegisterClassExW(&wc);

        let win_w = 956;
        let win_h = 870;
        let screen_w = GetSystemMetrics(SM_CXSCREEN);
        let screen_h = GetSystemMetrics(SM_CYSCREEN);
        let x = (screen_w - win_w).max(0) / 2;
        let y = (screen_h - win_h).max(0) / 2;

        let title = to_wide("Gemini Coding Bridge Setup · 一键安装扩展与桌面控制中心");
        let create_param: *const c_void = if auto_setup { 1usize as *const c_void } else { ptr::null() };
        let hwnd = CreateWindowExW(
            0,
            class_name.as_ptr(),
            title.as_ptr(),
            WS_OVERLAPPED | WS_CAPTION | WS_SYSMENU | WS_MINIMIZEBOX | WS_VISIBLE,
            x,
            y,
            win_w,
            win_h,
            ptr::null_mut(),
            ptr::null_mut(),
            hinst,
            create_param,
        );
        if hwnd.is_null() {
            return;
        }

        let dpi = GetDpiForWindow(hwnd) as i32;
        if dpi > 0 && dpi != 96 {
            let scaled_w = (win_w * dpi + 48) / 96;
            let scaled_h = (win_h * dpi + 48) / 96;
            let sx = (screen_w - scaled_w).max(0) / 2;
            let sy = (screen_h - scaled_h).max(0) / 2;
            let _ = SetWindowPos(hwnd, ptr::null_mut(), sx, sy, scaled_w, scaled_h, 0);
        }

        ShowWindow(hwnd, SW_SHOW);
        UpdateWindow(hwnd);

        let mut msg: MSG = std::mem::zeroed();
        while GetMessageW(&mut msg, ptr::null_mut(), 0, 0) > 0 {
            if IsDialogMessageW(hwnd, &mut msg) == 0 {
                TranslateMessage(&msg);
                DispatchMessageW(&msg);
            }
        }
        let _ = DestroyWindow(hwnd);
    }
}
