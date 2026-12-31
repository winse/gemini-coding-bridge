use std::env;
use std::path::PathBuf;

fn main() {
    println!("cargo:rerun-if-changed=build.rs");
    println!("cargo:rerun-if-changed=gcb-host.exe.manifest");

    let target_os = env::var("CARGO_CFG_TARGET_OS").unwrap_or_default();
    let target_env = env::var("CARGO_CFG_TARGET_ENV").unwrap_or_default();

    // Embed an `asInvoker` + Common-Controls v6 + PerMonitorV2 manifest into `gcb-host.exe` on
    // Windows MSVC so renaming the portable setup package binary to `gcb-setup.exe` never triggers
    // Windows UAC Installer Detection prompts.
    if target_os == "windows" && target_env == "msvc" {
        let manifest = PathBuf::from(env::var("CARGO_MANIFEST_DIR").unwrap())
            .join("gcb-host.exe.manifest");
        println!("cargo:rustc-link-arg-bin=gcb-host=/MANIFEST:EMBED");
        println!(
            "cargo:rustc-link-arg-bin=gcb-host=/MANIFESTINPUT:{}",
            manifest.display()
        );
    }
}
