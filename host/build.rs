use std::env;
use std::fs;
use std::path::{Path, PathBuf};

fn push_res_entry(out: &mut Vec<u8>, res_type: u16, res_name: u16, data: &[u8]) {
    let data_size = data.len() as u32;
    let header_size: u32 = 32;
    out.extend_from_slice(&data_size.to_le_bytes());
    out.extend_from_slice(&header_size.to_le_bytes());
    // Numeric Type: 0xFFFF + u16 id
    out.extend_from_slice(&0xFFFFu16.to_le_bytes());
    out.extend_from_slice(&res_type.to_le_bytes());
    // Numeric Name: 0xFFFF + u16 id
    out.extend_from_slice(&0xFFFFu16.to_le_bytes());
    out.extend_from_slice(&res_name.to_le_bytes());
    // DataVersion (u32), MemoryFlags (u16 = MOVEABLE|PURE), LanguageId (u16 = en-US), Version (u32), Characteristics (u32)
    out.extend_from_slice(&0u32.to_le_bytes());
    out.extend_from_slice(&0x0030u16.to_le_bytes());
    out.extend_from_slice(&0x0409u16.to_le_bytes());
    out.extend_from_slice(&0u32.to_le_bytes());
    out.extend_from_slice(&0u32.to_le_bytes());
    out.extend_from_slice(data);
    while out.len() % 4 != 0 {
        out.push(0);
    }
}

/// Compiles a standard Windows `.ico` file directly into a Win32 `.res` resource file
/// containing `RT_ICON` (3) entries and `RT_GROUP_ICON` (14, ID=1) without external tools (`rc.exe`).
fn build_icon_res(ico_path: &Path, res_out_path: &Path) {
    let ico = fs::read(ico_path)
        .unwrap_or_else(|e| panic!("Failed reading icon '{}': {e}", ico_path.display()));
    assert!(ico.len() >= 6, "Invalid .ico header");
    let reserved = u16::from_le_bytes([ico[0], ico[1]]);
    let ico_type = u16::from_le_bytes([ico[2], ico[3]]);
    let count = u16::from_le_bytes([ico[4], ico[5]]) as usize;
    assert!(
        reserved == 0 && ico_type == 1 && count > 0,
        "Unsupported .ico header (reserved={reserved}, type={ico_type}, count={count})"
    );
    assert!(ico.len() >= 6 + count * 16, "Truncated .ico directory");

    let mut res = Vec::with_capacity(ico.len() + 1024);
    // 32-byte empty RES signature header
    res.extend_from_slice(&0u32.to_le_bytes());
    res.extend_from_slice(&32u32.to_le_bytes());
    res.extend_from_slice(&0xFFFFu16.to_le_bytes());
    res.extend_from_slice(&0u16.to_le_bytes());
    res.extend_from_slice(&0xFFFFu16.to_le_bytes());
    res.extend_from_slice(&0u16.to_le_bytes());
    res.extend_from_slice(&0u32.to_le_bytes());
    res.extend_from_slice(&0u16.to_le_bytes());
    res.extend_from_slice(&0u16.to_le_bytes());
    res.extend_from_slice(&0u32.to_le_bytes());
    res.extend_from_slice(&0u32.to_le_bytes());

    let mut grp = Vec::with_capacity(6 + count * 14);
    grp.extend_from_slice(&0u16.to_le_bytes());
    grp.extend_from_slice(&1u16.to_le_bytes());
    grp.extend_from_slice(&(count as u16).to_le_bytes());

    for i in 0..count {
        let entry_off = 6 + i * 16;
        let entry = &ico[entry_off..entry_off + 16];
        let bytes_in_res =
            u32::from_le_bytes([entry[8], entry[9], entry[10], entry[11]]) as usize;
        let img_offset =
            u32::from_le_bytes([entry[12], entry[13], entry[14], entry[15]]) as usize;
        let img_end = img_offset + bytes_in_res;
        assert!(img_end <= ico.len(), "Truncated .ico image #{i}");

        let icon_id = (i + 1) as u16;
        push_res_entry(&mut res, 3, icon_id, &ico[img_offset..img_end]);

        // GRPICONDIRENTRY = first 12 bytes of ICONDIRENTRY + u16 resource ID
        grp.extend_from_slice(&entry[0..12]);
        grp.extend_from_slice(&icon_id.to_le_bytes());
    }

    push_res_entry(&mut res, 14, 1, &grp);
    fs::write(res_out_path, &res)
        .unwrap_or_else(|e| panic!("Failed writing icon .res '{}': {e}", res_out_path.display()));
}

fn main() {
    println!("cargo:rerun-if-changed=build.rs");
    println!("cargo:rerun-if-changed=gcb-host.exe.manifest");
    println!("cargo:rerun-if-changed=assets/gcb-app.ico");

    let target_os = env::var("CARGO_CFG_TARGET_OS").unwrap_or_default();
    let target_env = env::var("CARGO_CFG_TARGET_ENV").unwrap_or_default();

    // On Windows MSVC, embed:
    // 1. An `asInvoker` + Common-Controls v6 + PerMonitorV2 manifest so renaming the portable
    //    Setup archive binary to `gcb-setup.exe` never triggers Windows UAC Installer Detection.
    // 2. Multi-resolution Gemini Coding Bridge application icon (`RT_GROUP_ICON` ID=1).
    if target_os == "windows" && target_env == "msvc" {
        let manifest_dir = PathBuf::from(env::var("CARGO_MANIFEST_DIR").unwrap());
        let out_dir = PathBuf::from(env::var("OUT_DIR").unwrap());

        let manifest = manifest_dir.join("gcb-host.exe.manifest");
        println!("cargo:rustc-link-arg-bin=gcb-host=/MANIFEST:EMBED");
        println!(
            "cargo:rustc-link-arg-bin=gcb-host=/MANIFESTINPUT:{}",
            manifest.display()
        );

        let ico_path = manifest_dir.join("assets").join("gcb-app.ico");
        if ico_path.is_file() {
            let res_path = out_dir.join("gcb-app-icon.res");
            build_icon_res(&ico_path, &res_path);
            println!("cargo:rustc-link-arg-bin=gcb-host={}", res_path.display());
        }
    }
}
