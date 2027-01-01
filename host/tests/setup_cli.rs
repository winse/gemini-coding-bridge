use gcb_host::rpc::HostServer;
use gcb_host::setup::{
    extension_asset_name, host_executable_filename, inspect_installed_extension,
    inspect_setup_snapshot, install_chrome_extension, load_setup_prefs,
    normalize_manifest_exe_path, parse_sha256sums_entry, resolve_configured_extension_dir,
    resolve_local_extension_dir, run_setup_bind,
    run_setup_doctor, run_setup_register, save_setup_prefs, sha256_hex_file,
    update_native_host_binary_dir, validate_extension_id, validate_zip_archive_safety,
    BindOptions, ExtensionInstallOptions, RegisterOptions, SetupUiPrefs,
    BUILTIN_GOOGLE_EXTENSION_ID, HOST_MANIFEST_FILENAME,
};
use gcb_host::transport::RpcRequest;
use serde_json::{json, Value};
use std::io::{Read, Write};
use std::net::TcpListener;
use std::path::Path;
use std::process::Command;
use tempfile::TempDir;

#[test]
fn validates_strict_32_char_extension_id_and_rejects_wildcards() {
    let valid = "abcdefghijklmnopabcdefghijklmnop";
    assert_eq!(validate_extension_id(valid).unwrap(), valid);

    // Wildcards, uppercase, wrong length, or out-of-range hex chars [q-z0-9] must fail
    for bad in [
        "*",
        "abcdefghijklmnop*",
        "ABCDEFGHIJKLMNOPABCDEFGHIJKLMNOP",
        "0123456789abcdef0123456789abcdef",
        "short",
    ] {
        assert!(
            validate_extension_id(bad).is_err(),
            "Expected invalid extension ID '{bad}' to be rejected"
        );
    }
}

#[test]
fn setup_register_and_doctor_cli_preauthorizes_workspace_and_writes_manifest() {
    std::env::set_var("GCB_SKIP_WIN_REG_CHECK", "1");
    let install_dir = TempDir::new().unwrap();
    let data_dir = TempDir::new().unwrap();
    let project_dir = TempDir::new().unwrap();
    std::fs::write(
        project_dir.path().join("Cargo.toml"),
        "[package]\nname=\"demo\"\n",
    )
    .unwrap();

    let exe_path = env!("CARGO_BIN_EXE_gcb-host");
    let ext_id = "abcdefghijklmnopabcdefghijklmnop";

    // Invoke real `gcb-host register` CLI subcommand (with registry writes skipped so developer HKCU stays untouched)
    let out = Command::new(exe_path)
        .env("GCB_SKIP_WIN_REG_CHECK", "1")
        .args([
            "register",
            "--extension-id",
            ext_id,
            "--install-dir",
            &install_dir.path().to_string_lossy(),
            "--data-dir",
            &data_dir.path().to_string_lossy(),
            "--workspace",
            &project_dir.path().to_string_lossy(),
        ])
        .output()
        .expect("run gcb-host register");

    assert!(
        out.status.success(),
        "stderr: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    let report: Value = serde_json::from_slice(&out.stdout).expect("json report");
    assert_eq!(report["ok"], true);
    assert_eq!(report["extensionId"], ext_id);
    assert!(report["initialWorkspaceId"]
        .as_str()
        .unwrap()
        .starts_with("ws-"));

    // Verify generated com.geminicoding.bridge.json manifest
    let manifest_file = install_dir.path().join(HOST_MANIFEST_FILENAME);
    assert!(manifest_file.is_file());
    let manifest: Value =
        serde_json::from_str(&std::fs::read_to_string(&manifest_file).unwrap()).unwrap();
    assert_eq!(manifest["name"], "com.geminicoding.bridge");
    assert_eq!(manifest["type"], "stdio");
    assert_eq!(
        manifest["allowed_origins"][0],
        format!("chrome-extension://{ext_id}/")
    );

    // Run doctor check
    let doc = run_setup_doctor(install_dir.path(), data_dir.path());
    assert!(doc.healthy, "doctor issues: {:?}", doc.issues);
    assert_eq!(doc.authorized_workspaces, 1);

    // Inspect snapshot reflects bound ID and authorized workspace
    let snap = inspect_setup_snapshot(install_dir.path(), data_dir.path());
    assert_eq!(snap.extension_id.as_deref(), Some(ext_id));
    assert_eq!(snap.workspaces.len(), 1);

    // Also test direct programmatic error when cloud consent is false
    let err = run_setup_register(RegisterOptions {
        extension_id: ext_id.to_string(),
        install_dir: install_dir.path().to_path_buf(),
        data_dir: data_dir.path().to_path_buf(),
        host_exe_path: None,
        initial_workspace: Some(project_dir.path().to_path_buf()),
        allow_send_to_gemini: false,
    })
    .unwrap_err();
    assert_eq!(err.code.as_str(), "USER_REJECTED");
}

#[test]
fn setup_bind_deploys_host_and_skips_identical_recopy() {
    std::env::set_var("GCB_SKIP_WIN_REG_CHECK", "1");
    let src_dir = TempDir::new().unwrap();
    let install_dir = TempDir::new().unwrap();
    let data_dir = TempDir::new().unwrap();
    let project_dir = TempDir::new().unwrap();
    let fake_exe = src_dir.path().join(if cfg!(windows) { "gcb-host.exe" } else { "gcb-host" });
    std::fs::write(&fake_exe, b"fake-host-binary-v1").unwrap();

    let ext_id = "lefoamfogedkpmjmcnchcpfkjdeogbpm";
    let first = run_setup_bind(BindOptions {
        extension_id: ext_id.to_string(),
        install_dir: install_dir.path().to_path_buf(),
        data_dir: data_dir.path().to_path_buf(),
        source_host_exe: fake_exe.clone(),
        copy_host_to_install_dir: true,
        initial_workspace: Some(project_dir.path().to_path_buf()),
        allow_send_to_gemini: true,
    })
    .expect("first bind succeeds");
    assert!(first.host_copied);
    assert!(first.doctor.healthy);
    assert_eq!(first.setup.extension_id, ext_id);

    // Second bind with identical binary should skip redundant copy
    let second = run_setup_bind(BindOptions {
        extension_id: ext_id.to_string(),
        install_dir: install_dir.path().to_path_buf(),
        data_dir: data_dir.path().to_path_buf(),
        source_host_exe: fake_exe,
        copy_host_to_install_dir: true,
        initial_workspace: None,
        allow_send_to_gemini: true,
    })
    .expect("second bind succeeds");
    assert!(!second.host_copied);
    assert!(second.doctor.healthy);
}

#[test]
fn update_native_host_binary_dir_switches_between_custom_dir_and_default_preserving_origins() {
    std::env::set_var("GCB_SKIP_WIN_REG_CHECK", "1");
    let exe_name = host_executable_filename();
    let default_dir = TempDir::new().unwrap();
    let custom_dir = TempDir::new().unwrap();
    let empty_dir = TempDir::new().unwrap();

    let default_exe = default_dir.path().join(exe_name);
    let custom_exe = custom_dir.path().join(exe_name);
    let wrong_exe = custom_dir.path().join("other-tool.exe");
    std::fs::write(&default_exe, b"default-bin").unwrap();
    std::fs::write(&custom_exe, b"custom-bin").unwrap();
    std::fs::write(&wrong_exe, b"wrong-bin").unwrap();

    let custom_ext_id = "abcdefghijklmnopabcdefghijklmnop";
    run_setup_register(RegisterOptions {
        extension_id: custom_ext_id.to_string(),
        install_dir: default_dir.path().to_path_buf(),
        data_dir: default_dir.path().to_path_buf(),
        host_exe_path: Some(default_exe.clone()),
        initial_workspace: None,
        allow_send_to_gemini: true,
    })
    .expect("initial register");

    // 1. Switch to custom directory (with surrounding quotes + whitespace)
    let quoted_custom = format!("  \"{}\"  ", custom_dir.path().display());
    let switched = update_native_host_binary_dir(default_dir.path(), Some(&quoted_custom), None)
        .expect("switch to custom dir");
    assert!(switched.ok);
    assert!(!switched.using_default);
    assert!(switched.host_exe_path.ends_with(exe_name));

    let manifest_path = default_dir.path().join(HOST_MANIFEST_FILENAME);
    let manifest: Value =
        serde_json::from_str(&std::fs::read_to_string(&manifest_path).unwrap()).unwrap();
    assert_eq!(manifest["path"].as_str(), Some(switched.host_exe_path.as_str()));
    let origins = manifest["allowed_origins"].as_array().unwrap();
    assert!(
        origins
            .iter()
            .any(|v| v.as_str() == Some(&format!("chrome-extension://{custom_ext_id}/"))),
        "must preserve existing custom extension ID"
    );

    // 2. Reject directory missing gcb-host executable
    let missing_err = update_native_host_binary_dir(
        default_dir.path(),
        Some(&empty_dir.path().to_string_lossy()),
        None,
    )
    .unwrap_err();
    assert_eq!(missing_err.code.as_str(), "INVALID_ARGS");

    // 3. Reject pointing to an unrelated executable
    let wrong_err = update_native_host_binary_dir(
        default_dir.path(),
        Some(&wrong_exe.to_string_lossy()),
        None,
    )
    .unwrap_err();
    assert_eq!(wrong_err.code.as_str(), "INVALID_ARGS");

    // 4. Reset back to default (AppData/install_dir) with None / blank string
    let reset = update_native_host_binary_dir(default_dir.path(), None, None)
        .expect("reset back to default");
    assert!(reset.ok);
    assert!(reset.using_default);
    let manifest_after: Value =
        serde_json::from_str(&std::fs::read_to_string(&manifest_path).unwrap()).unwrap();
    assert_eq!(
        manifest_after["path"].as_str(),
        Some(reset.host_exe_path.as_str())
    );
}

#[tokio::test]
async fn rpc_hello_and_setup_set_host_dir_roundtrip() {
    std::env::set_var("GCB_SKIP_WIN_REG_CHECK", "1");
    let exe_name = host_executable_filename();
    let data_dir = TempDir::new().unwrap();
    let custom_dir = TempDir::new().unwrap();
    std::fs::write(data_dir.path().join(exe_name), b"default-bin").unwrap();
    std::fs::write(custom_dir.path().join(exe_name), b"custom-bin").unwrap();

    let server = HostServer::new(data_dir.path().to_path_buf()).expect("HostServer::new");
    let hello_resp = server
        .handle_request(RpcRequest {
            v: 1,
            id: "1".to_string(),
            method: "hello".to_string(),
            params: json!({ "protocolVersion": 1 }),
        })
        .await;
    assert!(hello_resp.ok);
    let hello_res = hello_resp.result.unwrap();
    assert!(hello_res["hostExePath"].as_str().is_some());
    assert!(hello_res["hostDir"].as_str().is_some());
    assert!(hello_res["defaultHostDir"].as_str().is_some());

    let set_resp = server
        .handle_request(RpcRequest {
            v: 1,
            id: "2".to_string(),
            method: "setup.set_host_dir".to_string(),
            params: json!({
                "hostDir": custom_dir.path().to_string_lossy(),
                "extensionId": "abcdefghijklmnopabcdefghijklmnop"
            }),
        })
        .await;
    assert!(set_resp.ok, "error: {:?}", set_resp.error);
    let set_res = set_resp.result.unwrap();
    assert_eq!(set_res["usingDefault"], false);

    let reset_resp = server
        .handle_request(RpcRequest {
            v: 1,
            id: "3".to_string(),
            method: "setup.set_host_dir".to_string(),
            params: json!({ "hostDir": null }),
        })
        .await;
    assert!(reset_resp.ok, "error: {:?}", reset_resp.error);
    assert_eq!(reset_resp.result.unwrap()["usingDefault"], true);
}

#[test]
fn host_binary_reports_cargo_package_version_and_unified_help() {
    let expected_ver = env!("CARGO_PKG_VERSION");
    let host_bin = Path::new(env!("CARGO_BIN_EXE_gcb-host"));

    let host_out = Command::new(host_bin)
        .arg("--version")
        .output()
        .expect("run gcb-host --version");
    assert!(
        host_out.status.success(),
        "gcb-host --version stderr: {}",
        String::from_utf8_lossy(&host_out.stderr)
    );
    assert_eq!(
        String::from_utf8_lossy(&host_out.stdout).trim(),
        format!("gcb-host {expected_ver}")
    );

    // Backwards-compatible `gcb-host setup --version` also reports unified gcb-host identity
    let sub_setup_out = Command::new(host_bin)
        .args(["setup", "--version"])
        .output()
        .expect("run gcb-host setup --version");
    assert!(
        sub_setup_out.status.success(),
        "gcb-host setup --version stderr: {}",
        String::from_utf8_lossy(&sub_setup_out.stderr)
    );
    assert_eq!(
        String::from_utf8_lossy(&sub_setup_out.stdout).trim(),
        format!("gcb-host {expected_ver}")
    );

    let help_out = Command::new(host_bin)
        .arg("--help")
        .output()
        .expect("run gcb-host --help");
    assert!(help_out.status.success());
    let help_text = String::from_utf8_lossy(&help_out.stdout);
    assert!(help_text.contains("gcb-host install"));
    assert!(help_text.contains("Default interactive Setup"));
    assert!(!help_text.contains("gcb-setup"));
}

fn crc32_ieee(data: &[u8]) -> u32 {
    let mut crc = 0xFFFF_FFFFu32;
    for &b in data {
        crc ^= b as u32;
        for _ in 0..8 {
            if (crc & 1) != 0 {
                crc = (crc >> 1) ^ 0xEDB8_8320;
            } else {
                crc >>= 1;
            }
        }
    }
    !crc
}

/// Builds a valid uncompressed (STORE, method 0) ZIP archive in pure Rust for deterministic tests.
fn build_test_zip(entries: &[(&str, &[u8])]) -> Vec<u8> {
    let mut out = Vec::new();
    let mut cd = Vec::new();
    for &(name, data) in entries {
        let offset = out.len() as u32;
        let crc = crc32_ieee(data);
        let size = data.len() as u32;
        let name_bytes = name.as_bytes();
        let name_len = name_bytes.len() as u16;

        // Local File Header
        out.extend_from_slice(&0x0403_4b50u32.to_le_bytes());
        out.extend_from_slice(&20u16.to_le_bytes()); // version needed
        out.extend_from_slice(&0u16.to_le_bytes()); // flags
        out.extend_from_slice(&0u16.to_le_bytes()); // method STORE
        out.extend_from_slice(&0u16.to_le_bytes()); // mod time
        out.extend_from_slice(&0u16.to_le_bytes()); // mod date
        out.extend_from_slice(&crc.to_le_bytes());
        out.extend_from_slice(&size.to_le_bytes());
        out.extend_from_slice(&size.to_le_bytes());
        out.extend_from_slice(&name_len.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes()); // extra len
        out.extend_from_slice(name_bytes);
        out.extend_from_slice(data);

        // Central Directory Header
        cd.extend_from_slice(&0x0201_4b50u32.to_le_bytes());
        cd.extend_from_slice(&20u16.to_le_bytes()); // version made by
        cd.extend_from_slice(&20u16.to_le_bytes()); // version needed
        cd.extend_from_slice(&0u16.to_le_bytes()); // flags
        cd.extend_from_slice(&0u16.to_le_bytes()); // method STORE
        cd.extend_from_slice(&0u16.to_le_bytes()); // mod time
        cd.extend_from_slice(&0u16.to_le_bytes()); // mod date
        cd.extend_from_slice(&crc.to_le_bytes());
        cd.extend_from_slice(&size.to_le_bytes());
        cd.extend_from_slice(&size.to_le_bytes());
        cd.extend_from_slice(&name_len.to_le_bytes());
        cd.extend_from_slice(&0u16.to_le_bytes()); // extra len
        cd.extend_from_slice(&0u16.to_le_bytes()); // comment len
        cd.extend_from_slice(&0u16.to_le_bytes()); // disk start
        cd.extend_from_slice(&0u16.to_le_bytes()); // internal attr
        cd.extend_from_slice(&0u32.to_le_bytes()); // external attr
        cd.extend_from_slice(&offset.to_le_bytes());
        cd.extend_from_slice(name_bytes);
    }

    let cd_offset = out.len() as u32;
    let cd_size = cd.len() as u32;
    out.extend_from_slice(&cd);

    // End of Central Directory (EOCD)
    out.extend_from_slice(&0x0605_4b50u32.to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes()); // disk number
    out.extend_from_slice(&0u16.to_le_bytes()); // cd disk
    out.extend_from_slice(&(entries.len() as u16).to_le_bytes());
    out.extend_from_slice(&(entries.len() as u16).to_le_bytes());
    out.extend_from_slice(&cd_size.to_le_bytes());
    out.extend_from_slice(&cd_offset.to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes()); // comment len
    out
}

#[test]
fn parse_sha256sums_and_validate_zip_safety_blocks_zip_slip_and_invalid_archives() {
    let sample_hash = "a".repeat(64);
    let sums = format!(
        "# comment\n{sample_hash}  *gemini-coding-bridge-extension-v0.3.65-google-chrome.zip\n"
    );
    assert_eq!(
        parse_sha256sums_entry(
            &sums,
            "gemini-coding-bridge-extension-v0.3.65-google-chrome.zip"
        ),
        Some(sample_hash)
    );
    assert_eq!(parse_sha256sums_entry(&sums, "other.zip"), None);

    let tmp = TempDir::new().unwrap();

    // 1. Valid extension zip
    let valid_zip = tmp.path().join("valid.zip");
    let manifest = br#"{"manifest_version":3,"name":"GCB","version":"0.3.65","key":"MIIBIjAN"}"#;
    std::fs::write(
        &valid_zip,
        build_test_zip(&[("manifest.json", manifest), ("background.js", b"console.log(1);")]),
    )
    .unwrap();
    let summary = validate_zip_archive_safety(&valid_zip).expect("valid zip passes");
    assert_eq!(summary.entry_count, 2);
    assert!(summary.has_manifest_json);

    // 2. Zip-Slip path traversal must be rejected
    let slip_zip = tmp.path().join("slip.zip");
    std::fs::write(
        &slip_zip,
        build_test_zip(&[("manifest.json", manifest), ("../evil.txt", b"boom")]),
    )
    .unwrap();
    let slip_err = validate_zip_archive_safety(&slip_zip).unwrap_err();
    assert_eq!(slip_err.code.as_str(), "PERMISSION_DENIED");

    // 3. Missing manifest.json must be rejected
    let no_manifest_zip = tmp.path().join("nomanifest.zip");
    std::fs::write(&no_manifest_zip, build_test_zip(&[("readme.txt", b"hello")])).unwrap();
    assert!(validate_zip_archive_safety(&no_manifest_zip).is_err());

    // 4. Garbage non-ZIP file must be rejected
    let bogus = tmp.path().join("notazip.zip");
    std::fs::write(&bogus, b"<html>404 Not Found</html>").unwrap();
    assert!(validate_zip_archive_safety(&bogus).is_err());
}

#[test]
fn install_chrome_extension_extracts_local_zip_unwraps_nested_root_and_upgrades_in_place() {
    let tmp = TempDir::new().unwrap();
    let install_dir = tmp.path().join("app");

    // Initial install from flat zip (v0.3.64) with explicit SHA-256 verification
    let zip_v1 = tmp.path().join("ext-v1.zip");
    let manifest_v1 =
        br#"{"manifest_version":3,"name":"Gemini Coding Bridge","version":"0.3.64","key":"FIXEDKEY"}"#;
    std::fs::write(
        &zip_v1,
        build_test_zip(&[("manifest.json", manifest_v1), ("sidepanel.html", b"<html>v1</html>")]),
    )
    .unwrap();
    let sha_v1 = sha256_hex_file(&zip_v1).unwrap();

    // Wrong SHA-256 must fail before extraction
    let mut bad_opts = ExtensionInstallOptions::for_install_dir(install_dir.clone());
    bad_opts.local_zip = Some(zip_v1.clone());
    bad_opts.expected_sha256 = Some("0".repeat(64));
    assert!(install_chrome_extension(bad_opts).is_err());

    let mut opts_v1 = ExtensionInstallOptions::for_install_dir(install_dir.clone());
    opts_v1.local_zip = Some(zip_v1);
    opts_v1.expected_sha256 = Some(sha_v1);
    let rep1 = install_chrome_extension(opts_v1).expect("v1 install succeeds");
    assert!(rep1.ok);
    assert!(rep1.sha256_verified);
    assert_eq!(rep1.manifest_version.as_deref(), Some("0.3.64"));
    assert_eq!(rep1.extension_id_hint, BUILTIN_GOOGLE_EXTENSION_ID);

    let status1 = inspect_installed_extension(&install_dir, None);
    assert!(status1.installed);
    assert_eq!(status1.version.as_deref(), Some("0.3.64"));
    assert!(status1.has_fixed_key);

    // Upgrade from nested `chrome-mv3/` zip (v0.3.65)
    let zip_v2 = tmp.path().join("ext-v2.zip");
    let manifest_v2 =
        br#"{"manifest_version":3,"name":"Gemini Coding Bridge","version":"0.3.65","key":"FIXEDKEY"}"#;
    std::fs::write(
        &zip_v2,
        build_test_zip(&[
            ("chrome-mv3/manifest.json", manifest_v2),
            ("chrome-mv3/sidepanel.html", b"<html>v2</html>"),
        ]),
    )
    .unwrap();

    let mut opts_v2 = ExtensionInstallOptions::for_install_dir(install_dir.clone());
    opts_v2.local_zip = Some(zip_v2);
    let rep2 = install_chrome_extension(opts_v2).expect("v2 upgrade succeeds");
    assert_eq!(rep2.manifest_version.as_deref(), Some("0.3.65"));

    let status2 = inspect_installed_extension(&install_dir, None);
    assert!(status2.installed);
    assert_eq!(status2.version.as_deref(), Some("0.3.65"));
    let html = std::fs::read_to_string(install_dir.join("extension").join("sidepanel.html")).unwrap();
    assert_eq!(html, "<html>v2</html>");
}

fn spawn_single_shot_http_fixture(
    asset_name: String,
    zip_bytes: Vec<u8>,
    sums_body: String,
    max_requests: usize,
) -> (String, std::thread::JoinHandle<()>) {
    let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback test server");
    let addr = listener.local_addr().unwrap();
    let base_url = format!("http://127.0.0.1:{}", addr.port());
    let handle = std::thread::spawn(move || {
        for _ in 0..max_requests {
            let Ok((mut stream, _)) = listener.accept() else {
                break;
            };
            let mut req_buf = [0u8; 2048];
            let n = stream.read(&mut req_buf).unwrap_or(0);
            let req_text = String::from_utf8_lossy(&req_buf[..n]);
            let req_path = req_text
                .lines()
                .next()
                .and_then(|l| l.split_whitespace().nth(1))
                .unwrap_or("/");
            let (status, body): (&str, Vec<u8>) = if req_path == format!("/{asset_name}") {
                ("200 OK", zip_bytes.clone())
            } else if req_path == "/SHA256SUMS.txt" {
                ("200 OK", sums_body.as_bytes().to_vec())
            } else {
                ("404 Not Found", b"not found".to_vec())
            };
            let header = format!(
                "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                body.len()
            );
            let _ = stream.write_all(header.as_bytes());
            let _ = stream.write_all(&body);
            let _ = stream.flush();
        }
    });
    (base_url, handle)
}

#[test]
fn install_chrome_extension_downloads_over_http_and_enforces_sha256sums() {
    let tag = "v0.3.65";
    let asset = extension_asset_name(tag);
    let manifest =
        br#"{"manifest_version":3,"name":"Gemini Coding Bridge","version":"0.3.65","key":"FIXEDKEY"}"#;
    let zip_bytes = build_test_zip(&[
        ("manifest.json", manifest),
        ("content.js", b"console.log('ok');"),
    ]);

    let tmp = TempDir::new().unwrap();
    let scratch_zip = tmp.path().join("hash.zip");
    std::fs::write(&scratch_zip, &zip_bytes).unwrap();
    let good_sha = sha256_hex_file(&scratch_zip).unwrap();
    let good_sums = format!("{good_sha}  {asset}\n");

    // 1. Valid SHA256SUMS.txt -> download, verify, and unpack cleanly
    let (base_url, srv_good) =
        spawn_single_shot_http_fixture(asset.clone(), zip_bytes.clone(), good_sums, 2);
    let install_dir = tmp.path().join("good-install");
    let mut opts = ExtensionInstallOptions::for_install_dir(install_dir.clone());
    opts.version = Some(tag.to_string());
    opts.base_url = Some(base_url);
    let report = install_chrome_extension(opts).expect("HTTP download + SHA256 verify succeeds");
    let _ = srv_good.join();
    assert!(report.ok);
    assert!(report.sha256_verified);
    assert_eq!(report.sha256, good_sha);
    assert_eq!(report.manifest_version.as_deref(), Some("0.3.65"));
    assert!(install_dir.join("extension").join("manifest.json").is_file());

    // 2. Tampered SHA256SUMS.txt -> rejected before extraction
    let bad_sums = format!("{}  {asset}\n", "f".repeat(64));
    let (bad_url, srv_bad) = spawn_single_shot_http_fixture(asset, zip_bytes, bad_sums, 2);
    let bad_dir = tmp.path().join("bad-install");
    let mut bad_opts = ExtensionInstallOptions::for_install_dir(bad_dir.clone());
    bad_opts.version = Some(tag.to_string());
    bad_opts.base_url = Some(bad_url);
    let err = install_chrome_extension(bad_opts).unwrap_err();
    let _ = srv_bad.join();
    assert_eq!(err.code.as_str(), "PERMISSION_DENIED");
    assert!(!bad_dir.join("extension").join("manifest.json").exists());
}

#[test]
fn unified_setup_install_cli_deploys_extracts_and_autobinds() {
    let tmp = TempDir::new().unwrap();
    let portable_dir = tmp.path().join("portable");
    let install_dir = tmp.path().join("installed");
    std::fs::create_dir_all(&portable_dir).unwrap();
    std::fs::create_dir_all(&install_dir).unwrap();

    // Simulate a portable Setup archive binary named `gcb-setup(.exe)` upgrading an older
    // `gcb-host(.exe)` already present in `install_dir`.
    let host_bin = Path::new(env!("CARGO_BIN_EXE_gcb-host"));
    let portable_setup_name = if cfg!(windows) {
        "gcb-setup.exe"
    } else {
        "gcb-setup"
    };
    let portable_setup_bin = portable_dir.join(portable_setup_name);
    std::fs::copy(host_bin, &portable_setup_bin).unwrap();

    let stale_host_path = install_dir.join(host_executable_filename());
    std::fs::write(&stale_host_path, b"stale-old-host-binary").unwrap();

    let ext_zip = tmp.path().join("offline-ext.zip");
    let manifest =
        br#"{"manifest_version":3,"name":"Gemini Coding Bridge","version":"0.3.65","key":"FIXEDKEY"}"#;
    std::fs::write(&ext_zip, build_test_zip(&[("manifest.json", manifest)])).unwrap();

    let out = Command::new(&portable_setup_bin)
        .env("GCB_SKIP_WIN_REG_CHECK", "1")
        .args([
            "install",
            "--install-dir",
            &install_dir.to_string_lossy(),
            "--extension-zip",
            &ext_zip.to_string_lossy(),
            "--no-bin-links",
            "--json",
        ])
        .output()
        .expect("run portable gcb-setup install");

    assert!(
        out.status.success(),
        "stdout: {}\nstderr: {}",
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );

    let report: Value = serde_json::from_slice(&out.stdout).expect("valid JSON report");
    assert_eq!(report["ok"], true);
    assert_eq!(report["hostCopied"], true);
    assert_eq!(report["doctor"]["healthy"], true);
    assert!(stale_host_path.is_file());
    assert_eq!(
        sha256_hex_file(&stale_host_path).unwrap(),
        sha256_hex_file(host_bin).unwrap(),
        "portable gcb-setup must overwrite stale gcb-host with itself"
    );
    assert!(!install_dir.join("gcb-setup").exists());
    assert!(!install_dir.join("gcb-setup.exe").exists());
    assert!(install_dir.join("extension").join("manifest.json").is_file());
    assert!(install_dir.join(HOST_MANIFEST_FILENAME).is_file());

    // Verify zero-ID auto-bind wrote the built-in official Google extension ID
    let manifest_json: Value = serde_json::from_str(
        &std::fs::read_to_string(install_dir.join(HOST_MANIFEST_FILENAME)).unwrap(),
    )
    .unwrap();
    assert_eq!(
        manifest_json["allowed_origins"][0],
        format!("chrome-extension://{BUILTIN_GOOGLE_EXTENSION_ID}/")
    );

    // Snapshot sees both healthy Native Host and unpacked extension
    std::env::set_var("GCB_SKIP_WIN_REG_CHECK", "1");
    let snap = inspect_setup_snapshot(&install_dir, &install_dir);
    assert!(snap.doctor.healthy);
    assert!(snap.extension.installed);
    assert_eq!(snap.extension.version.as_deref(), Some("0.3.65"));
}

#[test]
fn install_chrome_extension_syncs_local_debug_directory_directly_and_from_repo_root() {
    let tmp = TempDir::new().unwrap();
    let install_dir = tmp.path().join("app");

    // 1. Direct unpacked extension folder (e.g. chrome-mv3/)
    let local_ext = tmp.path().join("local-ext");
    std::fs::create_dir_all(local_ext.join("assets")).unwrap();
    std::fs::write(
        local_ext.join("manifest.json"),
        br#"{"manifest_version":3,"name":"Gemini Coding Bridge","version":"0.3.71","key":"FIXEDKEY"}"#,
    )
    .unwrap();
    std::fs::write(local_ext.join("assets").join("app.js"), b"console.log('v71');").unwrap();

    let mut opts = ExtensionInstallOptions::for_install_dir(install_dir.clone());
    opts.local_dir = Some(local_ext.clone());
    let rep = install_chrome_extension(opts).expect("direct local_dir install succeeds");
    assert!(rep.ok);
    assert!(!rep.sha256_verified);
    assert_eq!(rep.manifest_version.as_deref(), Some("0.3.71"));
    assert_eq!(rep.entry_count, 3);
    assert_eq!(
        std::fs::read_to_string(install_dir.join("extension").join("assets").join("app.js")).unwrap(),
        "console.log('v71');"
    );

    // 2. Picking a repository root containing extension/.output/chrome-mv3 resolves automatically
    let repo_root = tmp.path().join("fake-repo");
    let nested_build = repo_root.join("extension").join(".output").join("chrome-mv3");
    std::fs::create_dir_all(&nested_build).unwrap();
    std::fs::write(
        nested_build.join("manifest.json"),
        br#"{"manifest_version":3,"name":"Gemini Coding Bridge","version":"0.3.72","key":"FIXEDKEY"}"#,
    )
    .unwrap();
    std::fs::write(nested_build.join("sidepanel.html"), b"<html>v72</html>").unwrap();

    let mut opts_repo = ExtensionInstallOptions::for_install_dir(install_dir.clone());
    opts_repo.local_dir = Some(repo_root);
    let rep2 = install_chrome_extension(opts_repo).expect("repo root local_dir install succeeds");
    assert_eq!(rep2.manifest_version.as_deref(), Some("0.3.72"));
    assert_eq!(
        std::fs::read_to_string(install_dir.join("extension").join("sidepanel.html")).unwrap(),
        "<html>v72</html>"
    );

    // 3. Re-selecting the already installed target extension dir keeps files in place
    let mut opts_same = ExtensionInstallOptions::for_install_dir(install_dir.clone());
    opts_same.local_dir = Some(install_dir.join("extension"));
    let rep3 = install_chrome_extension(opts_same).expect("in-place local_dir succeeds");
    assert_eq!(rep3.manifest_version.as_deref(), Some("0.3.72"));

    // 4. Directory without manifest.json is rejected
    let empty_dir = tmp.path().join("empty");
    std::fs::create_dir_all(&empty_dir).unwrap();
    let mut opts_bad = ExtensionInstallOptions::for_install_dir(install_dir);
    opts_bad.local_dir = Some(empty_dir);
    assert!(install_chrome_extension(opts_bad).is_err());
}

#[test]
fn setup_ui_prefs_persist_custom_debug_dir_and_done_dialog_toggle() {
    std::env::set_var("GCB_SKIP_WIN_REG_CHECK", "1");
    let tmp = TempDir::new().unwrap();
    let install_dir = tmp.path().join("app");
    let data_dir = tmp.path().join("data");
    let debug_ext = tmp.path().join("repo").join("extension").join(".output").join("chrome-mv3");
    std::fs::create_dir_all(&debug_ext).unwrap();
    std::fs::write(
        debug_ext.join("manifest.json"),
        br#"{"manifest_version":3,"name":"Gemini Coding Bridge","version":"0.3.72","key":"FIXEDKEY"}"#,
    )
    .unwrap();

    // Defaults: no custom dir, show done dialog enabled
    let defaults = load_setup_prefs(&data_dir);
    assert_eq!(defaults, SetupUiPrefs::default());
    assert!(defaults.show_setup_done_dialog);
    assert!(defaults.custom_extension_dir.is_none());
    let (resolved_default, is_custom) = resolve_configured_extension_dir(&install_dir, &data_dir);
    assert!(!is_custom);
    assert_eq!(resolved_default, install_dir.join("extension"));

    // Picking repo root resolves to chrome-mv3 and switches in-place without copying to default dir
    let located = resolve_local_extension_dir(&tmp.path().join("repo")).expect("locate debug root");
    assert_eq!(located, debug_ext);

    let mut opts = ExtensionInstallOptions::for_install_dir(install_dir.clone());
    opts.extension_dir = Some(located.clone());
    opts.local_dir = Some(located.clone());
    let expected_ext_dir = normalize_manifest_exe_path(&located);
    let rep = install_chrome_extension(opts).expect("in-place debug switch succeeds");
    assert_eq!(Path::new(&rep.extension_dir), expected_ext_dir.as_path());
    assert!(!install_dir.join("extension").exists(), "must not copy into default extension dir");
    assert!(rep.note.as_deref().unwrap_or("").contains("已切换并直接使用本地调试目录"));

    // Save prefs with custom debug dir + disabled done dialog
    let saved = SetupUiPrefs {
        custom_extension_dir: Some(rep.extension_dir.clone()),
        show_setup_done_dialog: false,
    };
    save_setup_prefs(&data_dir, &saved).expect("save setup prefs");
    let reloaded = load_setup_prefs(&data_dir);
    assert_eq!(reloaded, saved);
    assert!(!reloaded.show_setup_done_dialog);

    // Snapshot & configured resolver now point to the custom local debug directory
    let (resolved_custom, is_custom_now) = resolve_configured_extension_dir(&install_dir, &data_dir);
    assert!(is_custom_now);
    assert_eq!(resolved_custom, expected_ext_dir);

    let snap = inspect_setup_snapshot(&install_dir, &data_dir);
    assert!(snap.extension.installed);
    assert_eq!(snap.extension.version.as_deref(), Some("0.3.72"));
    assert_eq!(Path::new(&snap.extension.extension_dir), expected_ext_dir.as_path());
}
