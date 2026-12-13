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
        if let Some(code) = gcb_host::setup::try_handle_v8_agent_cli(&args) {
            std::process::exit(code);
        }
    }
    win_gui::run();
}

#[cfg(not(windows))]
fn main() {
    let args: Vec<String> = std::env::args().collect();
    if let Some(code) = gcb_host::setup::try_handle_v8_agent_cli(&args) {
        std::process::exit(code);
    }
    eprintln!(
        "gcb-setup CLI subcommands: `install-agent [antigravity|cursor|codex|claude|all] [--dry-run]`, `authorize-dir <path> [--allow-subdirectories]`, `resolve-workspace --dir <path>`, `doctor-agent`.
(Windows GUI mode runs on Windows; for Native Host binding on Unix/macOS use `gcb-host register --extension-id <32-char-id>`.)"
    );
    std::process::exit(1);
}

#[cfg(windows)]
mod win_gui {
    use gcb_host::resolve_default_data_dir;
    use gcb_host::setup::{
        discover_host_executable, inspect_setup_snapshot, run_setup_bind, run_setup_unregister,
        validate_extension_id, BindOptions, SetupSnapshot,
    };
    use std::ffi::{c_void, OsStr, OsString};
    use std::os::windows::ffi::{OsStrExt, OsStringExt};
    use std::path::PathBuf;
    use std::ptr;
    use windows_sys::core::{GUID, HRESULT, PCWSTR, PWSTR};
    use windows_sys::Win32::Foundation::{COLORREF, HINSTANCE, HWND, LPARAM, LRESULT, S_FALSE, S_OK, WPARAM};
    use windows_sys::Win32::Graphics::Gdi::{
        BeginPaint, CreateFontW, CreatePen, CreateSolidBrush, DeleteObject, EndPaint, FillRect,
        InvalidateRect, RoundRect, SelectObject, SetBkColor, SetBkMode, SetTextColor,
        UpdateWindow, CLEARTYPE_QUALITY, CLIP_DEFAULT_PRECIS, DEFAULT_CHARSET, DEFAULT_PITCH,
        FF_DONTCARE, FW_BOLD, FW_NORMAL, FW_SEMIBOLD, HBRUSH, HDC, HFONT, HGDIOBJ,
        OUT_DEFAULT_PRECIS, PAINTSTRUCT, PS_SOLID, TRANSPARENT,
    };
    use windows_sys::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, CLSCTX_INPROC_SERVER,
        COINIT_APARTMENTTHREADED, COINIT_DISABLE_OLE1DDE,
    };
    use windows_sys::Win32::System::DataExchange::{CloseClipboard, GetClipboardData, OpenClipboard};
    use windows_sys::Win32::System::LibraryLoader::GetModuleHandleW;
    use windows_sys::Win32::System::Memory::{GlobalLock, GlobalUnlock};
    use windows_sys::Win32::UI::Controls::{InitCommonControlsEx, ICC_STANDARD_CLASSES, INITCOMMONCONTROLSEX};
    use windows_sys::Win32::UI::HiDpi::{
        GetDpiForWindow, SetProcessDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
    };
    use windows_sys::Win32::UI::Shell::{
        FileOpenDialog, ShellExecuteW, FILEOPENDIALOGOPTIONS, FOS_FILEMUSTEXIST,
        FOS_FORCEFILESYSTEM, FOS_NOCHANGEDIR, FOS_PATHMUSTEXIST, FOS_PICKFOLDERS, SIGDN,
        SIGDN_FILESYSPATH,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        CreateWindowExW, DefWindowProcW, DestroyWindow, DispatchMessageW, GetMessageW,
        GetSystemMetrics, GetWindowLongPtrW, GetWindowTextLengthW, GetWindowTextW,
        IsDialogMessageW, LoadCursorW, MessageBoxW, PostQuitMessage, RegisterClassExW,
        SendMessageW, SetWindowLongPtrW, SetWindowPos, SetWindowTextW, ShowWindow,
        TranslateMessage, BN_CLICKED, BS_AUTOCHECKBOX, BS_DEFPUSHBUTTON,
        BS_PUSHBUTTON, CREATESTRUCTW, CS_HREDRAW, CS_VREDRAW, EN_CHANGE, ES_AUTOHSCROLL,
        ES_AUTOVSCROLL, ES_MULTILINE, ES_READONLY, GWLP_USERDATA, IDC_ARROW, IDYES, MB_ICONERROR,
        MB_ICONINFORMATION, MB_ICONWARNING, MB_OK, MB_YESNO, MSG, SM_CXSCREEN, SM_CYSCREEN,
        SW_SHOW, SW_SHOWNORMAL, WM_COMMAND, WM_CREATE, WM_CTLCOLORBTN, WM_CTLCOLOREDIT,
        WM_CTLCOLORSTATIC, WM_DESTROY, WM_PAINT, WM_SETFONT, WNDCLASSEXW, WS_BORDER, WS_CAPTION,
        WS_CHILD, WS_EX_CLIENTEDGE, WS_MINIMIZEBOX, WS_OVERLAPPED, WS_SYSMENU, WS_TABSTOP,
        WS_VISIBLE, WS_VSCROLL,
    };

    const SS_LEFT: u32 = 0;
    const CF_UNICODETEXT: u32 = 13;
    const BM_GETCHECK: u32 = 0x00F0;
    const BM_SETCHECK: u32 = 0x00F1;
    const BST_CHECKED: usize = 1;
    const EM_SETCUEBANNER: u32 = 0x1501;

    const ID_EDIT_EXT_ID: i32 = 101;
    const ID_BTN_PASTE_ID: i32 = 102;
    const ID_LBL_EXT_STATUS: i32 = 103;
    const ID_EDIT_HOST_EXE: i32 = 104;
    const ID_BTN_BROWSE_EXE: i32 = 105;
    const ID_CHK_COPY_HOST: i32 = 106;
    const ID_EDIT_WORKSPACE: i32 = 107;
    const ID_BTN_BROWSE_WS: i32 = 108;
    const ID_CHK_CONSENT: i32 = 109;
    const ID_BTN_BIND: i32 = 110;
    const ID_BTN_DOCTOR: i32 = 111;
    const ID_BTN_OPEN_DIR: i32 = 112;
    const ID_BTN_UNREGISTER: i32 = 113;
    const ID_EDIT_LOG: i32 = 114;
    const ID_LBL_BANNER: i32 = 115;

    const fn rgb(r: u8, g: u8, b: u8) -> COLORREF {
        (r as u32) | ((g as u32) << 8) | ((b as u32) << 16)
    }

    const COL_BG_CANVAS: COLORREF = rgb(247, 247, 248);
    const COL_BG_CARD: COLORREF = rgb(255, 255, 255);
    const COL_BG_BANNER_OK: COLORREF = rgb(240, 253, 244);
    const COL_BG_BANNER_WARN: COLORREF = rgb(255, 251, 235);
    const COL_BG_LOG: COLORREF = rgb(244, 244, 246);
    const COL_BORDER: COLORREF = rgb(224, 227, 232);
    const COL_TEXT_PRIMARY: COLORREF = rgb(15, 15, 16);
    const COL_TEXT_MUTED: COLORREF = rgb(93, 93, 100);
    const COL_TEXT_OK: COLORREF = rgb(21, 128, 61);
    const COL_TEXT_WARN: COLORREF = rgb(180, 83, 9);
    const COL_TEXT_ERR: COLORREF = rgb(185, 28, 28);

    struct AppState {
        dpi: i32,
        install_dir: PathBuf,
        data_dir: PathBuf,
        banner_ok: bool,
        ext_valid: bool,

        font_title: HFONT,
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
        edit_workspace: HWND,
        chk_consent: HWND,
        edit_log: HWND,
        static_card_labels: Vec<HWND>,
        static_muted_labels: Vec<HWND>,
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
                font_title: create_font("Microsoft YaHei UI", -scale(18), FW_BOLD as i32),
                font_bold: create_font("Microsoft YaHei UI", -scale(13), FW_SEMIBOLD as i32),
                font_regular: create_font("Microsoft YaHei UI", -scale(13), FW_NORMAL as i32),
                font_small: create_font("Microsoft YaHei UI", -scale(12), FW_NORMAL as i32),
                font_mono: create_font("Consolas", -scale(13), FW_NORMAL as i32),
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
                edit_workspace: ptr::null_mut(),
                chk_consent: ptr::null_mut(),
                edit_log: ptr::null_mut(),
                static_card_labels: Vec::new(),
                static_muted_labels: Vec::new(),
            }
        }

        fn s(&self, px: i32) -> i32 {
            (px * self.dpi + 48) / 96
        }

        fn destroy_gdi(&mut self) {
            unsafe {
                for obj in [
                    self.font_title as HGDIOBJ,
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
            SendMessageW(hwnd, BM_SETCHECK, if checked { BST_CHECKED } else { 0 }, 0);
        }
    }

    fn read_clipboard_text(owner: HWND) -> Option<String> {
        unsafe {
            if OpenClipboard(owner) == 0 {
                return None;
            }
            let handle = GetClipboardData(CF_UNICODETEXT);
            let result = if !handle.is_null() {
                let ptr = GlobalLock(handle) as *const u16;
                if !ptr.is_null() {
                    let mut len = 0usize;
                    while *ptr.add(len) != 0 && len < 4096 {
                        len += 1;
                    }
                    let slice = std::slice::from_raw_parts(ptr, len);
                    let text = OsString::from_wide(slice).to_string_lossy().into_owned();
                    GlobalUnlock(handle);
                    Some(text)
                } else {
                    None
                }
            } else {
                None
            };
            CloseClipboard();
            result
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
            "[自检状态] {}",
            if snap.doctor.healthy {
                "正常（Native Host 与 HKCU 注册表已就绪）"
            } else {
                "尚未完成绑定或存在配置异常"
            }
        ));
        lines.push(format!(
            "  绑定扩展 ID : {}",
            snap.extension_id.as_deref().unwrap_or("(未绑定)")
        ));
        lines.push(format!(
            "  Host 路径   : {}",
            snap.host_exe_path.as_deref().unwrap_or("(未配置)")
        ));
        lines.push(format!("  清单文件    : {}", snap.manifest_path));
        lines.push(format!(
            "  HKCU 注册表 : {}",
            if snap.doctor.registry_configured { "已写入 ✓" } else { "未检测到" }
        ));
        lines.push(format!("  已授权项目  : {} 个", snap.workspaces.len()));
        for ws in &snap.workspaces {
            lines.push(format!("    • {} ({})", ws.name, ws.display_hint));
        }
        if !snap.doctor.issues.is_empty() {
            lines.push("  待处理问题:".to_string());
            for issue in &snap.doctor.issues {
                lines.push(format!("    - {issue}"));
            }
        }
        lines.join("\r\n")
    }

    fn refresh_ext_id_status(hwnd: HWND, state: &mut AppState) {
        let raw = get_text(state.edit_ext_id);
        let trimmed = raw.trim();
        state.ext_valid = validate_extension_id(trimmed).is_ok();
        let msg = if state.ext_valid {
            "✓ 32 位合法扩展 ID"
        } else if trimmed.is_empty() {
            "请从 Chrome 扩展侧边栏「设置」面板复制 32 位 ID"
        } else {
            "格式错误：需 32 位小写字母 (a-p)，禁止空格或通配符 *"
        };
        set_text(state.lbl_ext_status, msg);
        unsafe {
            InvalidateRect(state.lbl_ext_status, ptr::null(), 1);
            InvalidateRect(hwnd, ptr::null(), 0);
        }
    }

    fn apply_snapshot(hwnd: HWND, state: &mut AppState, prefill_inputs: bool) {
        let snap = inspect_setup_snapshot(&state.install_dir, &state.data_dir);
        state.banner_ok = snap.doctor.healthy;

        let banner_text = if snap.doctor.healthy {
            let id_short = snap
                .extension_id
                .as_deref()
                .map(|id| format!("{}...{}", &id[..8], &id[id.len() - 6..]))
                .unwrap_or_else(|| "未知".to_string());
            format!(
                "● 已完成绑定 · 扩展 {} · 已授权 {} 个本地项目 · 返回 Chrome 点击「检测连接」即可使用",
                id_short, snap.workspaces.len()
            )
        } else {
            "○ 尚未绑定 · 填写下方 32 位 Chrome 扩展 ID 并点击「一键绑定并初始化」即可完成全部配置".to_string()
        };
        set_text(state.lbl_banner, &banner_text);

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
        }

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
        if let Err(err) = validate_extension_id(&ext_id) {
            set_text(state.edit_log, &format!("[校验失败] {err}"));
            show_msg(
                hwnd,
                "扩展 ID 格式不正确",
                "请输入合法的 32 位小写 Chrome 扩展 ID（仅限字母 a-p，可在扩展「设置」面板一键复制）。",
                MB_OK | MB_ICONWARNING,
            );
            return;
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
            extension_id: ext_id.clone(),
            install_dir: state.install_dir.clone(),
            data_dir: state.data_dir.clone(),
            source_host_exe,
            copy_host_to_install_dir: copy_host,
            initial_workspace,
            allow_send_to_gemini: true,
        }) {
            Ok(report) => {
                set_text(state.edit_host_exe, &report.setup.host_exe_path);
                apply_snapshot(hwnd, state, false);
                let mut log = Vec::new();
                log.push("✓ 一键绑定与初始化成功！".to_string());
                log.push(format!("  扩展 ID     : {}", report.setup.extension_id));
                log.push(format!(
                    "  Host 路径   : {}{}",
                    report.setup.host_exe_path,
                    if report.host_copied {
                        "（已自动同步到默认目录）"
                    } else {
                        ""
                    }
                ));
                log.push(format!("  清单文件    : {}", report.setup.manifest_path));
                log.push(format!(
                    "  HKCU 注册表 : {} ({})",
                    report.setup.registry_key,
                    if report.setup.registry_written { "已写入 ✓" } else { "跳过" }
                ));
                if let Some(ws_name) = report.setup.initial_workspace_name {
                    log.push(format!("  已授权项目  : {ws_name} ✓"));
                }
                log.push(format!(
                    "  环境自检    : {}（当前已授权 {} 个工作区）",
                    if report.doctor.healthy { "全部通过 ✓" } else { "存在警告" },
                    report.doctor.authorized_workspaces
                ));
                log.push(String::new());
                log.push("下一步：回到 Chrome 扩展侧边栏「设置」或主工作台，即可自动连接本地 Host。".to_string());
                set_text(state.edit_log, &log.join("\r\n"));

                show_msg(
                    hwnd,
                    "绑定成功",
                    "已完成 Native Host 部署、清单写入、HKCU 注册表配置与环境自检！\n\n现在可以回到 Chrome 扩展直接使用（无需再拷贝或执行任何脚本命令）。",
                    MB_OK | MB_ICONINFORMATION,
                );
            }
            Err(err) => {
                let msg = format!("[绑定失败] {err}");
                set_text(state.edit_log, &msg);
                show_msg(hwnd, "绑定失败", &err.to_string(), MB_OK | MB_ICONERROR);
            }
        }
    }

    fn handle_unregister(hwnd: HWND, state: &mut AppState) {
        let confirm = show_msg(
            hwnd,
            "确认解除绑定",
            "将移除 Windows HKCU NativeMessagingHosts 注册项与本地清单文件（保留已授权项目记录与日志）。是否继续？",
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

    fn pick_path_dialog(owner: HWND, title: &str, pick_folder: bool) -> Option<PathBuf> {
        const IID_IFILE_DIALOG: GUID = GUID::from_u128(0x42f85136_db7e_439c_85f1_e4075d135fc8);

        #[repr(C)]
        struct IFileDialog {
            lp_vtbl: *const IFileDialogVtbl,
        }
        #[repr(C)]
        struct IFileDialogVtbl {
            _qi: *const c_void,
            _ar: *const c_void,
            release: unsafe extern "system" fn(*mut c_void) -> u32,
            show: unsafe extern "system" fn(*mut c_void, HWND) -> HRESULT,
            _sft: *const c_void,
            _sfti: *const c_void,
            _gfti: *const c_void,
            _adv: *const c_void,
            _unadv: *const c_void,
            set_options: unsafe extern "system" fn(*mut c_void, FILEOPENDIALOGOPTIONS) -> HRESULT,
            get_options: unsafe extern "system" fn(*mut c_void, *mut FILEOPENDIALOGOPTIONS) -> HRESULT,
            _sdf: *const c_void,
            _sf: *const c_void,
            _gf: *const c_void,
            _gcs: *const c_void,
            _sfn: *const c_void,
            _gfn: *const c_void,
            set_title: unsafe extern "system" fn(*mut c_void, PCWSTR) -> HRESULT,
            _sok: *const c_void,
            _sfnl: *const c_void,
            get_result: unsafe extern "system" fn(*mut c_void, *mut *mut IShellItem) -> HRESULT,
            _ap: *const c_void,
            _sde: *const c_void,
            _cls: *const c_void,
            _scg: *const c_void,
            _ccd: *const c_void,
            _sfil: *const c_void,
        }
        #[repr(C)]
        struct IShellItem {
            lp_vtbl: *const IShellItemVtbl,
        }
        #[repr(C)]
        struct IShellItemVtbl {
            _qi: *const c_void,
            _ar: *const c_void,
            release: unsafe extern "system" fn(*mut c_void) -> u32,
            _bth: *const c_void,
            _gp: *const c_void,
            get_display_name: unsafe extern "system" fn(*mut c_void, SIGDN, *mut PWSTR) -> HRESULT,
            _ga: *const c_void,
            _cmp: *const c_void,
        }

        unsafe {
            let hr_com = CoInitializeEx(
                ptr::null(),
                (COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE) as u32,
            );
            let need_uninit = hr_com == S_OK || hr_com == S_FALSE;
            let mut raw: *mut c_void = ptr::null_mut();
            let hr = CoCreateInstance(
                &FileOpenDialog,
                ptr::null_mut(),
                CLSCTX_INPROC_SERVER,
                &IID_IFILE_DIALOG,
                &mut raw,
            );
            if hr < 0 || raw.is_null() {
                if need_uninit {
                    CoUninitialize();
                }
                return None;
            }
            let dlg = raw.cast::<IFileDialog>();
            let mut opts: FILEOPENDIALOGOPTIONS = 0;
            let _ = ((*(*dlg).lp_vtbl).get_options)(dlg.cast(), &mut opts);
            opts |= FOS_FORCEFILESYSTEM | FOS_PATHMUSTEXIST | FOS_NOCHANGEDIR;
            if pick_folder {
                opts |= FOS_PICKFOLDERS;
            } else {
                opts |= FOS_FILEMUSTEXIST;
            }
            let _ = ((*(*dlg).lp_vtbl).set_options)(dlg.cast(), opts);
            let title_w = to_wide(title);
            let _ = ((*(*dlg).lp_vtbl).set_title)(dlg.cast(), title_w.as_ptr());

            let mut selected = None;
            if ((*(*dlg).lp_vtbl).show)(dlg.cast(), owner) >= 0 {
                let mut item: *mut IShellItem = ptr::null_mut();
                if ((*(*dlg).lp_vtbl).get_result)(dlg.cast(), &mut item) >= 0 && !item.is_null() {
                    let mut raw_path: PWSTR = ptr::null_mut();
                    if ((*(*item).lp_vtbl).get_display_name)(
                        item.cast(),
                        SIGDN_FILESYSPATH,
                        &mut raw_path,
                    ) >= 0
                        && !raw_path.is_null()
                    {
                        let mut len = 0usize;
                        while *raw_path.add(len) != 0 {
                            len += 1;
                        }
                        let slice = std::slice::from_raw_parts(raw_path, len);
                        selected = Some(PathBuf::from(OsString::from_wide(slice)));
                        CoTaskMemFree(raw_path.cast());
                    }
                    ((*(*item).lp_vtbl).release)(item.cast());
                }
            }
            ((*(*dlg).lp_vtbl).release)(dlg.cast());
            if need_uninit {
                CoUninitialize();
            }
            selected
        }
    }

    fn build_controls(hwnd: HWND, hinst: HINSTANCE, state: &mut AppState) {
        let dpi = state.dpi;
        let s = |px: i32| (px * dpi + 48) / 96;

        let title = create_child(
            hwnd,
            hinst,
            "STATIC",
            "Gemini Coding Bridge · 本地初始化与一键绑定",
            SS_LEFT,
            0,
            s(24),
            s(16),
            s(632),
            s(26),
            0,
        );
        set_font(title, state.font_title);

        let subtitle = create_child(
            hwnd,
            hinst,
            "STATIC",
            "填入 Chrome 扩展固定 ID，点击「一键绑定」即可自动完成 Host 部署、清单写入与 HKCU 注册（免管理员权限）",
            SS_LEFT,
            0,
            s(24),
            s(44),
            s(632),
            s(20),
            0,
        );
        set_font(subtitle, state.font_small);
        state.static_muted_labels.push(subtitle);

        let banner = create_child(
            hwnd,
            hinst,
            "STATIC",
            "正在检查本地配置...",
            SS_LEFT,
            0,
            s(36),
            s(82),
            s(608),
            s(22),
            ID_LBL_BANNER,
        );
        set_font(banner, state.font_bold);
        state.lbl_banner = banner;

        let lbl1 = create_child(
            hwnd,
            hinst,
            "STATIC",
            "1. Chrome 扩展固定 ID（必填 · 可在扩展侧边栏「设置」面板一键复制）",
            SS_LEFT,
            0,
            s(40),
            s(136),
            s(600),
            s(20),
            0,
        );
        set_font(lbl1, state.font_bold);
        state.static_card_labels.push(lbl1);

        let edit_ext = create_child(
            hwnd,
            hinst,
            "EDIT",
            "",
            WS_TABSTOP | ES_AUTOHSCROLL as u32,
            WS_EX_CLIENTEDGE,
            s(40),
            s(160),
            s(486),
            s(28),
            ID_EDIT_EXT_ID,
        );
        set_font(edit_ext, state.font_mono);
        set_cue_banner(edit_ext, "例如：lefoamfogedkpmjmcnchcpfkjdeogbpm（32 位小写字母 a-p）");
        state.edit_ext_id = edit_ext;

        let btn_paste = create_child(
            hwnd,
            hinst,
            "BUTTON",
            "粘贴剪贴板",
            WS_TABSTOP | BS_PUSHBUTTON as u32,
            0,
            s(534),
            s(159),
            s(106),
            s(30),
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
            s(40),
            s(192),
            s(600),
            s(18),
            ID_LBL_EXT_STATUS,
        );
        set_font(lbl_ext_status, state.font_small);
        state.lbl_ext_status = lbl_ext_status;

        let lbl2 = create_child(
            hwnd,
            hinst,
            "STATIC",
            "2. 本地 gcb-host.exe 路径（已自动检测）",
            SS_LEFT,
            0,
            s(40),
            s(220),
            s(600),
            s(20),
            0,
        );
        set_font(lbl2, state.font_bold);
        state.static_card_labels.push(lbl2);

        let edit_exe = create_child(
            hwnd,
            hinst,
            "EDIT",
            "",
            WS_TABSTOP | ES_AUTOHSCROLL as u32,
            WS_EX_CLIENTEDGE,
            s(40),
            s(244),
            s(486),
            s(28),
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
            s(534),
            s(243),
            s(106),
            s(30),
            ID_BTN_BROWSE_EXE,
        );
        set_font(btn_browse_exe, state.font_regular);

        let chk_copy = create_child(
            hwnd,
            hinst,
            "BUTTON",
            "绑定时自动同步 gcb-host.exe 到默认安装目录（%LOCALAPPDATA%\\GeminiCodingBridge）",
            WS_TABSTOP | BS_AUTOCHECKBOX as u32,
            0,
            s(40),
            s(278),
            s(600),
            s(22),
            ID_CHK_COPY_HOST,
        );
        set_font(chk_copy, state.font_small);
        set_checked(chk_copy, true);
        state.chk_copy_host = chk_copy;

        let lbl3 = create_child(
            hwnd,
            hinst,
            "STATIC",
            "3. 初始授权本地项目目录（选填 · 也可绑定后在扩展侧边栏随时添加）",
            SS_LEFT,
            0,
            s(40),
            s(310),
            s(600),
            s(20),
            0,
        );
        set_font(lbl3, state.font_bold);
        state.static_card_labels.push(lbl3);

        let edit_ws = create_child(
            hwnd,
            hinst,
            "EDIT",
            "",
            WS_TABSTOP | ES_AUTOHSCROLL as u32,
            WS_EX_CLIENTEDGE,
            s(40),
            s(334),
            s(486),
            s(28),
            ID_EDIT_WORKSPACE,
        );
        set_font(edit_ws, state.font_mono);
        set_cue_banner(edit_ws, "留空跳过，或点击右侧选择本地项目文件夹");
        state.edit_workspace = edit_ws;

        let btn_browse_ws = create_child(
            hwnd,
            hinst,
            "BUTTON",
            "选择目录...",
            WS_TABSTOP | BS_PUSHBUTTON as u32,
            0,
            s(534),
            s(333),
            s(106),
            s(30),
            ID_BTN_BROWSE_WS,
        );
        set_font(btn_browse_ws, state.font_regular);

        let chk_consent = create_child(
            hwnd,
            hinst,
            "BUTTON",
            "我已知悉：授权项目的代码片段与命令摘要将随会话发往云端；本地命令以当前用户权限运行",
            WS_TABSTOP | BS_AUTOCHECKBOX as u32,
            0,
            s(40),
            s(374),
            s(600),
            s(22),
            ID_CHK_CONSENT,
        );
        set_font(chk_consent, state.font_small);
        set_checked(chk_consent, true);
        state.chk_consent = chk_consent;

        let btn_bind = create_child(
            hwnd,
            hinst,
            "BUTTON",
            "一键绑定并初始化",
            WS_TABSTOP | BS_DEFPUSHBUTTON as u32,
            0,
            s(24),
            s(422),
            s(210),
            s(36),
            ID_BTN_BIND,
        );
        set_font(btn_bind, state.font_bold);

        let btn_doctor = create_child(
            hwnd,
            hinst,
            "BUTTON",
            "刷新状态 / 自检",
            WS_TABSTOP | BS_PUSHBUTTON as u32,
            0,
            s(246),
            s(422),
            s(140),
            s(36),
            ID_BTN_DOCTOR,
        );
        set_font(btn_doctor, state.font_regular);

        let btn_open_dir = create_child(
            hwnd,
            hinst,
            "BUTTON",
            "打开安装目录",
            WS_TABSTOP | BS_PUSHBUTTON as u32,
            0,
            s(398),
            s(422),
            s(128),
            s(36),
            ID_BTN_OPEN_DIR,
        );
        set_font(btn_open_dir, state.font_regular);

        let btn_unreg = create_child(
            hwnd,
            hinst,
            "BUTTON",
            "解除绑定",
            WS_TABSTOP | BS_PUSHBUTTON as u32,
            0,
            s(538),
            s(422),
            s(118),
            s(36),
            ID_BTN_UNREGISTER,
        );
        set_font(btn_unreg, state.font_regular);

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
            s(24),
            s(470),
            s(632),
            s(124),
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
                    RoundRect(
                        hdc,
                        state.s(24),
                        state.s(72),
                        state.s(656),
                        state.s(112),
                        state.s(8),
                        state.s(8),
                    );

                    SelectObject(hdc, state.brush_card as HGDIOBJ);
                    RoundRect(
                        hdc,
                        state.s(24),
                        state.s(124),
                        state.s(656),
                        state.s(408),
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
                        SetTextColor(hdc, if state.banner_ok { COL_TEXT_OK } else { COL_TEXT_WARN });
                        SetBkColor(hdc, if state.banner_ok { COL_BG_BANNER_OK } else { COL_BG_BANNER_WARN });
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
                    if ctrl == state.chk_copy_host
                        || ctrl == state.chk_consent
                        || state.static_card_labels.contains(&ctrl)
                    {
                        SetTextColor(hdc, COL_TEXT_PRIMARY);
                        SetBkColor(hdc, COL_BG_CARD);
                        return state.brush_card as LRESULT;
                    }
                    if state.static_muted_labels.contains(&ctrl) {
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
            WM_CTLCOLOREDIT => {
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
                        (ID_BTN_BROWSE_WS, BN_CLICKED) => {
                            if let Some(path) =
                                pick_path_dialog(hwnd, "选择要授权的本地项目目录", true)
                            {
                                set_text(state.edit_workspace, &path.to_string_lossy());
                            }
                        }
                        (ID_BTN_BIND, BN_CLICKED) => {
                            handle_bind(hwnd, state);
                        }
                        (ID_BTN_DOCTOR, BN_CLICKED) => {
                            apply_snapshot(hwnd, state, false);
                        }
                        (ID_BTN_OPEN_DIR, BN_CLICKED) => {
                            open_install_dir(hwnd, state);
                        }
                        (ID_BTN_UNREGISTER, BN_CLICKED) => {
                            handle_unregister(hwnd, state);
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

            let win_w = 696;
            let win_h = 650;
            let screen_w = GetSystemMetrics(SM_CXSCREEN);
            let screen_h = GetSystemMetrics(SM_CYSCREEN);
            let x = (screen_w - win_w).max(0) / 2;
            let y = (screen_h - win_h).max(0) / 2;

            let title = to_wide("Gemini Coding Bridge · 本地初始化与绑定");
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
                let scaled_w = (696 * dpi + 48) / 96;
                let scaled_h = (650 * dpi + 48) / 96;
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
