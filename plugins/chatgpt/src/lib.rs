use std::ffi::c_char;

/// Embedded UTF-8 NUL-terminated ChatGPT Web plugin specification JSON.
const PLUGIN_MANIFEST_CSTR: &[u8] = concat!(include_str!("../plugin.json"), "\0").as_bytes();

/// Returns the GCB Native Web Platform Plugin ABI version (`1`).
#[no_mangle]
pub extern "C" fn gcb_plugin_api_version() -> u32 {
    1
}

/// Returns a static pointer to a NUL-terminated UTF-8 JSON `WebPlatformPluginSpec`.
#[no_mangle]
pub extern "C" fn gcb_plugin_manifest_json() -> *const c_char {
    PLUGIN_MANIFEST_CSTR.as_ptr() as *const c_char
}
