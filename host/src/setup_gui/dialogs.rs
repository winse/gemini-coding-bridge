use std::ffi::{c_void, OsStr, OsString};
use std::os::windows::ffi::{OsStrExt, OsStringExt};
use std::path::PathBuf;
use std::ptr;
use windows_sys::core::{GUID, HRESULT, PCWSTR, PWSTR};
use windows_sys::Win32::Foundation::{HWND, S_FALSE, S_OK};
use windows_sys::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, CLSCTX_INPROC_SERVER,
    COINIT_APARTMENTTHREADED, COINIT_DISABLE_OLE1DDE,
};
use windows_sys::Win32::System::DataExchange::{
    CloseClipboard, EmptyClipboard, GetClipboardData, OpenClipboard, SetClipboardData,
};
use windows_sys::Win32::System::Memory::{GlobalAlloc, GlobalLock, GlobalUnlock, GMEM_MOVEABLE};
use windows_sys::Win32::UI::Shell::{
    FileOpenDialog, FILEOPENDIALOGOPTIONS, FOS_FILEMUSTEXIST, FOS_FORCEFILESYSTEM,
    FOS_NOCHANGEDIR, FOS_PATHMUSTEXIST, FOS_PICKFOLDERS, SIGDN, SIGDN_FILESYSPATH,
};
use windows_sys::Win32::UI::Controls::{
    TaskDialogIndirect, TASKDIALOGCONFIG, TASKDIALOGCONFIG_0, TDCBF_NO_BUTTON, TDCBF_YES_BUTTON,
    TDF_ALLOW_DIALOG_CANCELLATION, TDF_POSITION_RELATIVE_TO_WINDOW, TDF_VERIFICATION_FLAG_CHECKED,
    TD_INFORMATION_ICON,
};
use windows_sys::Win32::UI::WindowsAndMessaging::{
    MessageBoxW, IDYES, MB_ICONINFORMATION, MB_OK, MB_YESNO,
};

const CF_UNICODETEXT: u32 = 13;

pub(super) fn to_wide(s: &str) -> Vec<u16> {
    OsStr::new(s)
        .encode_wide()
        .chain(std::iter::once(0))
        .collect()
}

pub(super) fn write_clipboard_text(owner: HWND, text: &str) -> bool {
    let wide = to_wide(text);
    let byte_len = wide.len() * std::mem::size_of::<u16>();
    unsafe {
        if OpenClipboard(owner) == 0 {
            return false;
        }
        let _ = EmptyClipboard();
        let hmem = GlobalAlloc(GMEM_MOVEABLE, byte_len);
        if hmem.is_null() {
            CloseClipboard();
            return false;
        }
        let dst = GlobalLock(hmem) as *mut u16;
        if dst.is_null() {
            CloseClipboard();
            return false;
        }
        ptr::copy_nonoverlapping(wide.as_ptr(), dst, wide.len());
        GlobalUnlock(hmem);
        let ok = !SetClipboardData(CF_UNICODETEXT, hmem).is_null();
        CloseClipboard();
        ok
    }
}

#[allow(dead_code)]
pub(super) fn read_clipboard_text(owner: HWND) -> Option<String> {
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

pub(super) struct SetupDoneDialogOutcome {
    pub open_folder: bool,
    pub show_every_time: bool,
}

pub(super) fn show_setup_done_dialog(
    owner: HWND,
    title: &str,
    main_instruction: &str,
    content: &str,
    show_every_time_default: bool,
) -> SetupDoneDialogOutcome {
    let title_w = to_wide(title);
    let main_w = to_wide(main_instruction);
    let content_w = to_wide(content);
    let verify_w = to_wide("每次安装/切换扩展目录完成后显示此提示框");

    let mut flags = TDF_ALLOW_DIALOG_CANCELLATION | TDF_POSITION_RELATIVE_TO_WINDOW;
    if show_every_time_default {
        flags |= TDF_VERIFICATION_FLAG_CHECKED;
    }

    unsafe {
        let mut cfg: TASKDIALOGCONFIG = std::mem::zeroed();
        cfg.cbSize = std::mem::size_of::<TASKDIALOGCONFIG>() as u32;
        cfg.hwndParent = owner;
        cfg.dwFlags = flags;
        cfg.dwCommonButtons = TDCBF_YES_BUTTON | TDCBF_NO_BUTTON;
        cfg.pszWindowTitle = title_w.as_ptr();
        cfg.Anonymous1 = TASKDIALOGCONFIG_0 {
            pszMainIcon: TD_INFORMATION_ICON,
        };
        cfg.pszMainInstruction = main_w.as_ptr();
        cfg.pszContent = content_w.as_ptr();
        cfg.nDefaultButton = IDYES;
        cfg.pszVerificationText = verify_w.as_ptr();

        let mut clicked_button: i32 = 0;
        let mut verification_checked: i32 = if show_every_time_default { 1 } else { 0 };
        let hr = TaskDialogIndirect(
            &cfg,
            &mut clicked_button,
            ptr::null_mut(),
            &mut verification_checked,
        );
        if hr >= 0 {
            return SetupDoneDialogOutcome {
                open_folder: clicked_button == IDYES,
                show_every_time: verification_checked != 0,
            };
        }
    }

    // Graceful fallback if TaskDialogIndirect is unavailable.
    let fallback_body = format!("{main_instruction}\n\n{content}");
    let t = to_wide(title);
    let b = to_wide(&fallback_body);
    let clicked = unsafe { MessageBoxW(owner, b.as_ptr(), t.as_ptr(), MB_YESNO | MB_ICONINFORMATION) };
    SetupDoneDialogOutcome {
        open_folder: clicked == IDYES,
        show_every_time: show_every_time_default,
    }
}

pub(super) fn show_browser_keepalive_guide(owner: HWND) {
    let guide = concat!(
        "为什么需要配置浏览器后台常驻？\n",
        "切换到其他标签页、最小化窗口或被全屏软件遮挡时，浏览器的后台节流（Background Tab Throttling）与系统窗口遮挡检测（Window Occlusion）会冻结后台 JS 与流式渲染，导致长回答暂停或连接超时。\n\n",
        "【方法一：Google Chrome（约 3 分钟）】\n",
        "1. 地址栏输入 chrome://settings/performance 回车（或 设置 -> 性能）；\n",
        "2. 在「常规 -> 始终让这些网站保持活跃状态」点击添加，手动输入 gemini.google.com 与 aistudio.google.com；\n",
        "3. 滚到「电源」区块关闭「节能模式（Energy Saver）」。\n\n",
        "【方法二：Microsoft Edge（约 3 分钟）】\n",
        "1. 地址栏输入 edge://settings/system 回车（或 设置 -> 系统和性能 -> 优化性能）；\n",
        "2. 在「睡眠标签页 -> 从不将这些网站置于睡眠状态」添加 gemini.google.com 与 aistudio.google.com；\n",
        "3. 关闭上方的「效率模式（Efficiency Mode）」（右上角绿叶图标消失）。\n\n",
        "【额外技巧：独立小窗口防遮挡 + 自动启动防节流】\n",
        "• 跑长任务或 Dock 后台子代理时，将 Gemini 标签页单独拖成独立小窗，切勿点最小化，在桌面角落露出一小角或放在副屏即可彻底避开系统遮挡冻结；\n",
        "• 通过 gcb-host 离线自动唤醒的浏览器实例已默认附加 --disable-background-timer-throttling 与防遮挡参数。"
    );
    let t = to_wide("浏览器后台常驻与防休眠节流完整指南（Chrome / Edge）");
    let b = to_wide(guide);
    unsafe {
        MessageBoxW(owner, b.as_ptr(), t.as_ptr(), MB_OK | MB_ICONINFORMATION);
    }
}

pub(super) fn pick_path_dialog(owner: HWND, title: &str, pick_folder: bool) -> Option<PathBuf> {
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
