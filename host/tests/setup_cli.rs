use gcb_host::setup::{
    inspect_setup_snapshot, run_setup_bind, run_setup_doctor, run_setup_register,
    validate_extension_id, BindOptions, RegisterOptions, HOST_MANIFEST_FILENAME,
};
use serde_json::Value;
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
