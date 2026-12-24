use gcb_host::rpc::HostServer;
use gcb_host::setup::{
    host_executable_filename, inspect_setup_snapshot, run_setup_bind, run_setup_doctor,
    run_setup_register, update_native_host_binary_dir, validate_extension_id, BindOptions,
    RegisterOptions, HOST_MANIFEST_FILENAME,
};
use gcb_host::transport::RpcRequest;
use serde_json::{json, Value};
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
fn host_and_setup_binaries_report_cargo_package_version() {
    let expected_ver = env!("CARGO_PKG_VERSION");

    let host_out = Command::new(env!("CARGO_BIN_EXE_gcb-host"))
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

    let setup_out = Command::new(env!("CARGO_BIN_EXE_gcb-setup"))
        .arg("--version")
        .output()
        .expect("run gcb-setup --version");
    assert!(
        setup_out.status.success(),
        "gcb-setup --version stderr: {}",
        String::from_utf8_lossy(&setup_out.stderr)
    );
    assert_eq!(
        String::from_utf8_lossy(&setup_out.stdout).trim(),
        format!("gcb-setup {expected_ver}")
    );
}
