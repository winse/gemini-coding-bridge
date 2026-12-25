#![cfg_attr(windows, windows_subsystem = "windows")]

#[cfg(windows)]
fn attach_parent_console_if_cli() {
    use windows_sys::Win32::System::Console::{AttachConsole, ATTACH_PARENT_PROCESS};
    unsafe {
        let _ = AttachConsole(ATTACH_PARENT_PROCESS);
    }
}

#[cfg(windows)]
fn main() {
    let args: Vec<String> = std::env::args().collect();
    if args.len() > 1 {
        attach_parent_console_if_cli();
        if matches!(
            args.get(1).map(String::as_str),
            Some("--version" | "-V" | "version")
        ) {
            println!("gcb-setup {}", gcb_host::rpc::HOST_VERSION);
            return;
        }
        if let Some(code) = gcb_host::setup::try_handle_v8_agent_cli(&args) {
            std::process::exit(code);
        }
    }
    win_gui::run();
}

#[cfg(not(windows))]
fn main() {
    let args: Vec<String> = std::env::args().collect();
    if matches!(
        args.get(1).map(String::as_str),
        Some("--version" | "-V" | "version")
    ) {
        println!("gcb-setup {}", gcb_host::rpc::HOST_VERSION);
        return;
    }
    if let Some(code) = gcb_host::setup::try_handle_v8_agent_cli(&args) {
        std::process::exit(code);
    }
    eprintln!(
        "gcb-setup CLI subcommands:\n  install-agent [antigravity|cursor|codex|claude|auto|all] [--chrome-user-data-dir <dir>] [--chrome-profile <name>] [--dry-run]\n  init-profile [--profile-dir <dir>] [--bind-agent <auto|all|...>] [--desktop-shortcut]\n  init-flow-studio [--drive-dir <path>] [--downloads-dir <path>] [--check] [--dry-run]\n  authorize-dir <path> [--allow-subdirectories|--no-subdirectories]\n  resolve-workspace --dir <path>\n  doctor-agent [--fix] [--connect-agents]\n(Windows GUI mode runs on Windows; for zero-copy Native Host binding on Unix/macOS run `gcb-host register`.)"
    );
    std::process::exit(1);
}

#[cfg(windows)]
#[path = "gcb_setup/dialogs.rs"]
mod win_dialogs;

#[cfg(windows)]
mod win_gui {
    use super::win_dialogs::{pick_path_dialog, read_clipboard_text, show_browser_keepalive_guide, write_clipboard_text};
    use gcb_host::resolve_default_data_dir;
    use gcb_host::setup::{
        discover_host_executable, inspect_setup_snapshot, run_authorize_dir,
        run_init_chrome_profile, run_install_agent_with_chrome_opts, run_setup_bind,
        run_setup_unregister, validate_extension_id, AgentChromeEnvOptions, BindOptions,
        InitProfileOptions, LocalWorkspaceDetail, SetupSnapshot,
    };
    use gcb_host::workspace::WorkspaceRegistry;
    use std::ffi::{c_void, OsStr, OsString};
    use std::os::windows::ffi::{OsStrExt, OsStringExt};
    use std::path::PathBuf;
    use std::ptr;
    use windows_sys::Win32::Foundation::{
        COLORREF, HINSTANCE, HWND, LPARAM, LRESULT, WPARAM,
    };
    use windows_sys::Win32::Graphics::Gdi::{
        BeginPaint, CreateFontW, CreatePen, CreateSolidBrush, DeleteObject, EndPaint, FillRect,
        InvalidateRect, RoundRect, SelectObject, SetBkColor, SetBkMode, SetTextColor,
        UpdateWindow, CLEARTYPE_QUALITY, CLIP_DEFAULT_PRECIS, DEFAULT_CHARSET, DEFAULT_PITCH,
        FF_DONTCARE, FW_BOLD, FW_NORMAL, FW_SEMIBOLD, HBRUSH, HDC, HFONT, HGDIOBJ,
        OUT_DEFAULT_PRECIS, PAINTSTRUCT, PS_SOLID, TRANSPARENT,
    };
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
        GetSystemMetrics, GetWindowLongPtrW, GetWindowTextLengthW, GetWindowTextW,
        IsDialogMessageW, LoadCursorW, MessageBoxW, PostQuitMessage, RegisterClassExW,
        SendMessageW, SetWindowLongPtrW, SetWindowPos, SetWindowTextW, ShowWindow,
        TranslateMessage, BN_CLICKED, BS_AUTOCHECKBOX, BS_DEFPUSHBUTTON, BS_PUSHBUTTON,
        CREATESTRUCTW, CS_HREDRAW, CS_VREDRAW, EN_CHANGE, ES_AUTOHSCROLL, ES_AUTOVSCROLL,
        ES_MULTILINE, ES_READONLY, GWLP_USERDATA, IDC_ARROW, IDYES, MB_ICONERROR,
        MB_ICONINFORMATION, MB_ICONWARNING, MB_OK, MB_YESNO, MSG, SM_CXSCREEN, SM_CYSCREEN,
        SW_SHOW, SW_SHOWNORMAL, WM_COMMAND, WM_CREATE, WM_CTLCOLORBTN, WM_CTLCOLOREDIT,
        WM_CTLCOLORLISTBOX, WM_CTLCOLORSTATIC, WM_DESTROY, WM_PAINT, WM_SETFONT, WNDCLASSEXW,
        WS_BORDER, WS_CAPTION, WS_CHILD, WS_EX_CLIENTEDGE, WS_HSCROLL, WS_MINIMIZEBOX,
        WS_OVERLAPPED, WS_SYSMENU, WS_TABSTOP, WS_VISIBLE, WS_VSCROLL,
    };

    const SS_LEFT: u32 = 0;
    const BM_GETCHECK: u32 = 0x00F0;
    const BM_SETCHECK: u32 = 0x00F1;
    const BST_CHECKED: usize = 1;
    const EM_SETCUEBANNER: u32 = 0x1501;

    // Win32 LISTBOX constants
    const LBS_NOTIFY: u32 = 0x0001;
    const LBS_NOINTEGRALHEIGHT: u32 = 0x0100;
    const LB_ADDSTRING: u32 = 0x0180;
    const LB_RESETCONTENT: u32 = 0x0184;
    const LB_SETCURSEL: u32 = 0x0186;
    const LB_GETCURSEL: u32 = 0x0188;

    const ID_LBL_BANNER: i32 = 100;
    // Card 1: Native Host & Chrome Extension Binding
    const ID_EDIT_EXT_ID: i32 = 101;
    const ID_BTN_PASTE_ID: i32 = 102;
    const ID_LBL_EXT_STATUS: i32 = 103;
    const ID_EDIT_HOST_EXE: i32 = 104;
    const ID_BTN_BROWSE_EXE: i32 = 105;
    const ID_CHK_COPY_HOST: i32 = 106;
    const ID_CHK_CONSENT: i32 = 107;
    const ID_BTN_BIND: i32 = 108;
    const ID_BTN_UNREGISTER: i32 = 109;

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

    // Card 4 / Bar: Browser Keep-Alive & Anti-Throttling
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
    const COL_TEXT_ERR: COLORREF = rgb(185, 28, 28);

    struct AppState {
        dpi: i32,
        install_dir: PathBuf,
        data_dir: PathBuf,
        banner_ok: bool,
        ext_valid: bool,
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
        edit_ext_id: HWND,
        lbl_ext_status: HWND,
        edit_host_exe: HWND,
        chk_copy_host: HWND,
        chk_consent: HWND,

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
            let scale = |px: i32| (px * dpi + 48) / 96;
            Self {
                dpi,
                install_dir: default_dir.clone(),
                data_dir: default_dir,
                banner_ok: false,
                ext_valid: false,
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
                edit_ext_id: ptr::null_mut(),
                lbl_ext_status: ptr::null_mut(),
                edit_host_exe: ptr::null_mut(),
                chk_copy_host: ptr::null_mut(),
                chk_consent: ptr::null_mut(),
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
        lines.push(format!(
            "[1] Native Host 状态 : {}",
            if snap.doctor.healthy {
                "正常 ✓（清单与 HKCU 注册表已就绪）"
            } else {
                "待绑定或存在配置项缺失"
            }
        ));
        lines.push(format!(
            "    扩展固定 ID      : {}",
            snap.extension_id.as_deref().unwrap_or("(尚未绑定)")
        ));
        lines.push(format!(
            "    Host 可执行文件  : {}",
            snap.host_exe_path.as_deref().unwrap_or("(未配置)")
        ));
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
                if snap.dock_status.extension_connected { "是" } else { "否" }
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

    fn refresh_ext_id_status(hwnd: HWND, state: &mut AppState) {
        let raw = get_text(state.edit_ext_id);
        let trimmed = raw.trim();
        state.ext_valid = trimmed.is_empty() || validate_extension_id(trimmed).is_ok();
        let msg = if trimmed.is_empty() {
            "✓ 留空即可自动绑定官方固定扩展 ID（同时兼容本地开发构建，也可粘贴自定义 32 位 ID）"
        } else if state.ext_valid {
            "✓ 32 位合法自定义扩展 ID（同时保留官方及本地开发内置固定 ID）"
        } else {
            "格式错误：须为 32 位小写字母 (a-p)，禁止空格或通配符 *"
        };
        set_text(state.lbl_ext_status, msg);
        unsafe {
            InvalidateRect(state.lbl_ext_status, ptr::null(), 1);
            InvalidateRect(hwnd, ptr::null(), 0);
        }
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

    fn apply_snapshot(hwnd: HWND, state: &mut AppState, prefill_inputs: bool) {
        let snap = inspect_setup_snapshot(&state.install_dir, &state.data_dir);
        state.banner_ok = snap.doctor.healthy;

        let configured_agents_count = [
            snap.dock_status.antigravity,
            snap.dock_status.cursor,
            snap.dock_status.codex,
            snap.dock_status.claude,
        ]
        .into_iter()
        .filter(|b| *b)
        .count();

        let banner_text = if snap.doctor.healthy {
            let id_short = snap
                .extension_id
                .as_deref()
                .map(|id| format!("{}...{}", &id[..8], &id[id.len() - 6..]))
                .unwrap_or_else(|| "未知".to_string());
            format!(
                "● 本地 Host 已绑定 ({}) · 已授权 {} 个目录 · 已接入 {} 个外部 Dock 宿主 · 离线自动唤醒与按需授权已就绪",
                id_short,
                snap.workspace_details.len(),
                configured_agents_count
            )
        } else {
            "○ 尚未完成 Native Host 绑定 · 请在卡片 1 粘贴 32 位 Chrome 扩展 ID 并点击「一键绑定 Host」".to_string()
        };
        set_text(state.lbl_banner, &banner_text);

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
            if let Some(ref bound_id) = snap.extension_id {
                set_text(state.edit_ext_id, bound_id);
            } else if let Some(clip) = read_clipboard_text(hwnd) {
                if let Ok(valid_clip_id) = validate_extension_id(clip.trim()) {
                    set_text(state.edit_ext_id, &valid_clip_id);
                }
            }
            let host_guess = snap
                .host_exe_path
                .as_deref()
                .map(PathBuf::from)
                .filter(|p| p.is_file())
                .or_else(|| discover_host_executable(&state.install_dir))
                .unwrap_or_else(|| state.install_dir.join("gcb-host.exe"));
            set_text(state.edit_host_exe, &host_guess.to_string_lossy());

            if let Some(ref c_dir) = snap.dock_status.chrome_user_data_dir {
                set_text(state.edit_chrome_data_dir, c_dir);
            }
            if let Some(ref c_prof) = snap.dock_status.chrome_profile_directory {
                set_text(state.edit_chrome_profile, c_prof);
            }
        }

        populate_workspace_listbox(state, snap.workspace_details.clone());
        refresh_ext_id_status(hwnd, state);
        set_text(state.edit_log, &format_snapshot_log(&snap));
        unsafe {
            InvalidateRect(hwnd, ptr::null(), 1);
        }
    }

    fn show_msg(owner: HWND, title: &str, body: &str, flags: u32) -> i32 {
        let t = to_wide(title);
        let b = to_wide(body);
        unsafe { MessageBoxW(owner, b.as_ptr(), t.as_ptr(), flags) }
    }

    fn handle_bind(hwnd: HWND, state: &mut AppState) {
        if !is_checked(state.chk_consent) {
            show_msg(
                hwnd,
                "需要知情确认",
                "请先勾选云端数据传输与本地用户权限知情确认框。",
                MB_OK | MB_ICONWARNING,
            );
            return;
        }
        let ext_id = get_text(state.edit_ext_id).trim().to_string();
        if !ext_id.is_empty() {
            if let Err(err) = validate_extension_id(&ext_id) {
                set_text(state.edit_log, &format!("[校验失败] {err}"));
                show_msg(
                    hwnd,
                    "扩展 ID 格式不正确",
                    "留空可自动绑定官方固定扩展 ID；如需绑定自定义 ID，请输入合法的 32 位小写字母 (a-p)。",
                    MB_OK | MB_ICONWARNING,
                );
                return;
            }
        }

        let host_exe_text = get_text(state.edit_host_exe).trim().to_string();
        let source_host_exe = if host_exe_text.is_empty() {
            discover_host_executable(&state.install_dir)
                .unwrap_or_else(|| state.install_dir.join("gcb-host.exe"))
        } else {
            PathBuf::from(&host_exe_text)
        };

        let ws_text = get_text(state.edit_workspace).trim().to_string();
        let initial_workspace = if ws_text.is_empty() {
            None
        } else {
            Some(PathBuf::from(&ws_text))
        };

        let copy_host = is_checked(state.chk_copy_host);
        match run_setup_bind(BindOptions {
            extension_id: ext_id,
            install_dir: state.install_dir.clone(),
            data_dir: state.data_dir.clone(),
            source_host_exe,
            copy_host_to_install_dir: copy_host,
            initial_workspace: initial_workspace.clone(),
            allow_send_to_gemini: true,
        }) {
            Ok(report) => {
                if let Some(ref ws_path) = initial_workspace {
                    let allow_sub = is_checked(state.chk_allow_subdirs);
                    let _ = run_authorize_dir(&state.data_dir, ws_path, allow_sub);
                    set_text(state.edit_workspace, "");
                }
                set_text(state.edit_host_exe, &report.setup.host_exe_path);
                apply_snapshot(hwnd, state, false);
                show_msg(
                    hwnd,
                    "Native Host 绑定成功",
                    "已完成 gcb-host 部署、清单写入、HKCU 注册表配置与环境自检！\n\n如需让 Cursor / Antigravity / Codex / Claude Code 反向调度浏览器 Gemini，可继续点击右侧「写入/更新外部 Agent Dock 配置」。",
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
        let host_exe_raw = get_text(state.edit_host_exe).trim().to_string();
        let explicit_exe = if !host_exe_raw.is_empty() && PathBuf::from(&host_exe_raw).is_file() {
            Some(PathBuf::from(host_exe_raw))
        } else {
            None
        };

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
        let host_exe_raw = get_text(state.edit_host_exe).trim().to_string();
        let explicit_exe = if !host_exe_raw.is_empty() && PathBuf::from(&host_exe_raw).is_file() {
            Some(PathBuf::from(host_exe_raw))
        } else {
            None
        };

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
                    "✓ 独立小号浏览器目录已初始化！\r\n  隔离目录: {}\r\n  启动脚本: {}\r\n  后续步骤:\r\n  1) 双击上述启动脚本打开独立 Chrome 并登录小号、加载 GCB 扩展\r\n  2) 点击左侧「一键写入外部 Agent Dock 配置」即可自动绑定该隔离目录",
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
            Ok(_) => apply_snapshot(hwnd, state, false),
            Err(err) => {
                set_text(state.edit_log, &format!("[更新目录策略失败] {err}"));
                show_msg(hwnd, "更新目录策略失败", &err.to_string(), MB_OK | MB_ICONERROR);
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
            Ok(_) => apply_snapshot(hwnd, state, false),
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
            "将移除 Windows HKCU NativeMessagingHosts 注册项与本地清单文件（保留已授权项目记录与历史日志）。是否继续？",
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

    fn open_install_dir(hwnd: HWND, state: &AppState) {
        let _ = std::fs::create_dir_all(&state.install_dir);
        let op = to_wide("open");
        let target = to_wide(&state.install_dir.to_string_lossy());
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

    fn build_controls(hwnd: HWND, hinst: HINSTANCE, state: &mut AppState) {
        let dpi = state.dpi;
        let s = |px: i32| (px * dpi + 48) / 96;

        // Header & Status Banner (width 940, outer margin 20 -> inner 900)
        let title = create_child(
            hwnd,
            hinst,
            "STATIC",
            "Gemini Coding Bridge · 桌面控制中心（Host 绑定 · Dock 协同 · 授权目录 · 首轮上下文）",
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
            "免管理员权限 · 零公网监听端口 · 支持浏览器离线自动拉起、多账号 Chrome 数据目录隔离与未授权目录按需弹窗加入",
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
        // Top-Left Card (x=20..464, y=110..396): 1. Native Host 与 Chrome 扩展绑定
        // =========================================================================
        let c1_title = create_child(
            hwnd,
            hinst,
            "STATIC",
            "1. Native Host 与 Chrome 扩展绑定",
            SS_LEFT,
            0,
            s(34),
            s(122),
            s(416),
            s(20),
            0,
        );
        set_font(c1_title, state.font_section);
        state.card_controls.push(c1_title);

        let c1_ext_lbl = create_child(
            hwnd,
            hinst,
            "STATIC",
            "Chrome 扩展 32 位固定 ID（在扩展初始化页或「设置」一键复制）：",
            SS_LEFT,
            0,
            s(34),
            s(148),
            s(416),
            s(18),
            0,
        );
        set_font(c1_ext_lbl, state.font_bold);
        state.card_controls.push(c1_ext_lbl);

        let edit_ext = create_child(
            hwnd,
            hinst,
            "EDIT",
            "",
            WS_TABSTOP | ES_AUTOHSCROLL as u32,
            WS_EX_CLIENTEDGE,
            s(34),
            s(168),
            s(318),
            s(26),
            ID_EDIT_EXT_ID,
        );
        set_font(edit_ext, state.font_mono);
        set_cue_banner(edit_ext, "32 位小写字母 a-p");
        state.edit_ext_id = edit_ext;

        let btn_paste = create_child(
            hwnd,
            hinst,
            "BUTTON",
            "粘贴剪贴板",
            WS_TABSTOP | BS_PUSHBUTTON as u32,
            0,
            s(358),
            s(167),
            s(92),
            s(28),
            ID_BTN_PASTE_ID,
        );
        set_font(btn_paste, state.font_regular);

        let lbl_ext_status = create_child(
            hwnd,
            hinst,
            "STATIC",
            "",
            SS_LEFT,
            0,
            s(34),
            s(197),
            s(416),
            s(16),
            ID_LBL_EXT_STATUS,
        );
        set_font(lbl_ext_status, state.font_small);
        state.lbl_ext_status = lbl_ext_status;

        let c1_exe_lbl = create_child(
            hwnd,
            hinst,
            "STATIC",
            "本地 gcb-host.exe 路径（已自动探测）：",
            SS_LEFT,
            0,
            s(34),
            s(219),
            s(416),
            s(18),
            0,
        );
        set_font(c1_exe_lbl, state.font_bold);
        state.card_controls.push(c1_exe_lbl);

        let edit_exe = create_child(
            hwnd,
            hinst,
            "EDIT",
            "",
            WS_TABSTOP | ES_AUTOHSCROLL as u32,
            WS_EX_CLIENTEDGE,
            s(34),
            s(239),
            s(318),
            s(26),
            ID_EDIT_HOST_EXE,
        );
        set_font(edit_exe, state.font_mono);
        state.edit_host_exe = edit_exe;

        let btn_browse_exe = create_child(
            hwnd,
            hinst,
            "BUTTON",
            "浏览 EXE...",
            WS_TABSTOP | BS_PUSHBUTTON as u32,
            0,
            s(358),
            s(238),
            s(92),
            s(28),
            ID_BTN_BROWSE_EXE,
        );
        set_font(btn_browse_exe, state.font_regular);

        let chk_copy = create_child(
            hwnd,
            hinst,
            "BUTTON",
            "自动同步 gcb-host.exe 到 %LOCALAPPDATA%\\GeminiCodingBridge",
            WS_TABSTOP | BS_AUTOCHECKBOX as u32,
            0,
            s(34),
            s(273),
            s(416),
            s(20),
            ID_CHK_COPY_HOST,
        );
        set_font(chk_copy, state.font_small);
        set_checked(chk_copy, true);
        state.chk_copy_host = chk_copy;
        state.card_controls.push(chk_copy);

        let chk_consent = create_child(
            hwnd,
            hinst,
            "BUTTON",
            "知悉授权目录代码与命令摘要将随会话发往网页模型，命令以当前用户运行",
            WS_TABSTOP | BS_AUTOCHECKBOX as u32,
            0,
            s(34),
            s(296),
            s(416),
            s(20),
            ID_CHK_CONSENT,
        );
        set_font(chk_consent, state.font_small);
        set_checked(chk_consent, true);
        state.chk_consent = chk_consent;
        state.card_controls.push(chk_consent);

        let c1_first_turn = create_child(
            hwnd,
            hinst,
            "STATIC",
            "首轮会话自动注入：GCB/1 协议+工具签名、技术栈与2层目录树、Git分支状态、AGENTS/GEMINI/CLAUDE.md（.env/私钥硬拦截）。",
            SS_LEFT,
            0,
            s(34),
            s(320),
            s(416),
            s(30),
            0,
        );
        set_font(c1_first_turn, state.font_small);
        state.card_muted_labels.push(c1_first_turn);

        let btn_bind = create_child(
            hwnd,
            hinst,
            "BUTTON",
            "一键绑定并初始化 Host",
            WS_TABSTOP | BS_DEFPUSHBUTTON as u32,
            0,
            s(34),
            s(354),
            s(298),
            s(32),
            ID_BTN_BIND,
        );
        set_font(btn_bind, state.font_bold);

        let btn_unreg = create_child(
            hwnd,
            hinst,
            "BUTTON",
            "解除绑定",
            WS_TABSTOP | BS_PUSHBUTTON as u32,
            0,
            s(340),
            s(354),
            s(110),
            s(32),
            ID_BTN_UNREGISTER,
        );
        set_font(btn_unreg, state.font_regular);

        // =========================================================================
        // Top-Right Card (x=476..920, y=110..396): 2. GCB Dock 外部 Agent 协同与多账号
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
        // Middle Full-Width Card (x=20..920, y=408..598): 3. 授权项目目录管理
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
        // Card 4 (x=20..920, y=604..686): 4. 浏览器后台常驻与防休眠节流优化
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
            "提示：浏览器扩展「初始化与配置页」同样内置首轮会话注入开关、Dock 配置与一键弹出常驻小窗按钮。",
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
                let raw_dpi = GetDpiForWindow(hwnd) as i32;
                let dpi = if raw_dpi > 0 { raw_dpi } else { 96 };
                let mut state = Box::new(AppState::new(dpi));
                build_controls(hwnd, cs.hInstance, &mut state);
                apply_snapshot(hwnd, &mut state, true);
                SetWindowLongPtrW(hwnd, GWLP_USERDATA, Box::into_raw(state) as isize);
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
                    // Top status banner
                    RoundRect(
                        hdc,
                        state.s(20),
                        state.s(64),
                        state.s(920),
                        state.s(100),
                        state.s(8),
                        state.s(8),
                    );

                    // Card 1 (Left: Native Host Binding)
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

                    // Card 2 (Right: GCB Dock & Multi-Account Chrome)
                    RoundRect(
                        hdc,
                        state.s(476),
                        state.s(110),
                        state.s(920),
                        state.s(398),
                        state.s(10),
                        state.s(10),
                    );

                    // Card 3 (Full Width: Authorized Project Directories)
                    RoundRect(
                        hdc,
                        state.s(20),
                        state.s(408),
                        state.s(920),
                        state.s(596),
                        state.s(10),
                        state.s(10),
                    );

                    // Card 4 (Full Width: Browser Keep-Alive & Anti-Throttling)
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
                    if ctrl == state.lbl_ext_status {
                        let raw = get_text(state.edit_ext_id);
                        let col = if state.ext_valid {
                            COL_TEXT_OK
                        } else if raw.trim().is_empty() {
                            COL_TEXT_MUTED
                        } else {
                            COL_TEXT_ERR
                        };
                        SetTextColor(hdc, col);
                        SetBkColor(hdc, COL_BG_CARD);
                        return state.brush_card as LRESULT;
                    }
                    if ctrl == state.edit_log {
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
                    if ctrl == state.edit_log {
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
                        (ID_EDIT_EXT_ID, EN_CHANGE) => {
                            refresh_ext_id_status(hwnd, state);
                        }
                        (ID_BTN_PASTE_ID, BN_CLICKED) => {
                            if let Some(clip) = read_clipboard_text(hwnd) {
                                set_text(state.edit_ext_id, clip.trim());
                                refresh_ext_id_status(hwnd, state);
                            }
                        }
                        (ID_BTN_BROWSE_EXE, BN_CLICKED) => {
                            if let Some(path) = pick_path_dialog(hwnd, "选择 gcb-host.exe", false) {
                                set_text(state.edit_host_exe, &path.to_string_lossy());
                            }
                        }
                        (ID_BTN_BIND, BN_CLICKED) => {
                            handle_bind(hwnd, state);
                        }
                        (ID_BTN_UNREGISTER, BN_CLICKED) => {
                            handle_unregister(hwnd, state);
                        }
                        (ID_BTN_BROWSE_CHROME_DIR, BN_CLICKED) => {
                            if let Some(path) = pick_path_dialog(
                                hwnd,
                                "选择多账号 Chrome User Data Dir 目录",
                                true,
                            ) {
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
                            open_install_dir(hwnd, state);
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

    pub fn run() {
        unsafe {
            let _ = SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
            let icc = INITCOMMONCONTROLSEX {
                dwSize: std::mem::size_of::<INITCOMMONCONTROLSEX>() as u32,
                dwICC: ICC_STANDARD_CLASSES,
            };
            InitCommonControlsEx(&icc);

            let hinst = GetModuleHandleW(ptr::null());
            let class_name = to_wide("GcbSetupWindowClass");
            let wc = WNDCLASSEXW {
                cbSize: std::mem::size_of::<WNDCLASSEXW>() as u32,
                style: CS_HREDRAW | CS_VREDRAW,
                lpfnWndProc: Some(wnd_proc),
                cbClsExtra: 0,
                cbWndExtra: 0,
                hInstance: hinst,
                hIcon: ptr::null_mut(),
                hCursor: LoadCursorW(ptr::null_mut(), IDC_ARROW),
                hbrBackground: ptr::null_mut(),
                lpszMenuName: ptr::null(),
                lpszClassName: class_name.as_ptr(),
                hIconSm: ptr::null_mut(),
            };
            RegisterClassExW(&wc);

            let win_w = 956;
            let win_h = 870;
            let screen_w = GetSystemMetrics(SM_CXSCREEN);
            let screen_h = GetSystemMetrics(SM_CYSCREEN);
            let x = (screen_w - win_w).max(0) / 2;
            let y = (screen_h - win_h).max(0) / 2;

            let title = to_wide("Gemini Coding Bridge · 桌面初始化与 Dock 协同控制中心");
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
                ptr::null(),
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
}
