use gcb_host::error::ErrorCode;
use gcb_host::filesystem::edit::{
    commit_prepared_edits, prepare_edit_files, prepare_write_file, rollback_prepared_edits,
};
use serde_json::json;
use std::fs;
use std::path::PathBuf;
use tempfile::TempDir;

const ORIGINAL: &[u8] = b"\xef\xbb\xbfAlpha\r\nBeta\r\n";

fn fixture() -> (TempDir, PathBuf) {
    let tmp = TempDir::new().unwrap();
    let root = tmp.path().canonicalize().unwrap();
    fs::write(root.join("a.txt"), ORIGINAL).unwrap();
    fs::write(root.join("b.txt"), b"Beta\n").unwrap();
    (tmp, root)
}

#[test]
fn collisions_fail_at_preview_without_writing_anything() {
    let (_tmp, root) = fixture();
    for (from, first, second) in [
        ("b.txt", "c.txt", "c.txt"),
        ("b.txt", "dir\\file", "dir/file"),
        ("b.txt", "file", "file/nested"),
        ("a.txt", "c.txt", "d.txt"),
        #[cfg(any(windows, target_os = "macos"))]
        ("b.txt", "Dir/File.TXT", "dir/file.txt"),
    ] {
        let result = prepare_edit_files(
            &root,
            &json!({"edits": [
                {"path":"a.txt","renameTo":first}, {"path":from,"renameTo":second}
            ]}),
        );
        let err = result.expect_err("conflicting rename preview must fail");
        assert_eq!(err.code, ErrorCode::PatchConflict);
    }
    assert_eq!(fs::read(root.join("a.txt")).unwrap(), ORIGINAL);
    assert_eq!(fs::read(root.join("b.txt")).unwrap(), b"Beta\n");
    assert_eq!(fs::read_dir(root).unwrap().count(), 2);
}

#[test]
fn sequential_hunks_can_rename_the_same_file_and_restore_its_exact_bytes() {
    let (_tmp, root) = fixture();
    let (prepared, _) = prepare_edit_files(
        &root,
        &json!({"edits": [
            {"path":"a.txt","oldText":"Alpha","newText":"First"},
            {"path":"a.txt","oldText":"First","newText":"Final","renameTo":"c.txt"}
        ]}),
    )
    .unwrap();
    assert_eq!(prepared.len(), 1);
    commit_prepared_edits(&root, &prepared).unwrap();
    assert!(!root.join("a.txt").exists());
    assert_eq!(
        fs::read(root.join("c.txt")).unwrap(),
        b"\xef\xbb\xbfFinal\r\nBeta\r\n"
    );
    rollback_prepared_edits(&root, &prepared).unwrap();
    assert_eq!(fs::read(root.join("a.txt")).unwrap(), ORIGINAL);
    assert!(!root.join("c.txt").exists());
}

#[test]
fn stale_second_edit_does_not_leave_first_file_modified() {
    let (_tmp, root) = fixture();
    let (prepared, _) = prepare_edit_files(
        &root,
        &json!({"edits": [
            {"path":"a.txt","oldText":"Alpha","newText":"First"},
            {"path":"b.txt","oldText":"Beta","newText":"Second"}
        ]}),
    )
    .unwrap();
    fs::write(root.join("b.txt"), b"external").unwrap();
    let (err, details) = commit_prepared_edits(&root, &prepared).unwrap_err();
    assert_eq!(err.code, ErrorCode::FileChanged);
    assert_eq!(fs::read(root.join("a.txt")).unwrap(), ORIGINAL);
    assert_eq!(fs::read(root.join("b.txt")).unwrap(), b"external");
    assert_eq!(details["appliedPaths"], json!([]));
    assert_eq!(details["residualPaths"], json!([]));
}

#[test]
fn verification_rollback_cannot_erase_newer_contents() {
    let (_tmp, root) = fixture();
    let (created, _) =
        prepare_write_file(&root, &json!({"path":"new.txt","content":"created"})).unwrap();
    let (mut prepared, _) = prepare_edit_files(
        &root,
        &json!({"edits": [
            {"path":"a.txt","oldText":"Alpha","newText":"First"}
        ]}),
    )
    .unwrap();
    prepared.push(created);
    commit_prepared_edits(&root, &prepared).unwrap();
    fs::write(root.join("a.txt"), b"edited after write").unwrap();
    fs::write(root.join("new.txt"), b"edited after creation").unwrap();
    assert!(rollback_prepared_edits(&root, &prepared).is_err());
    assert_eq!(fs::read(root.join("a.txt")).unwrap(), b"edited after write");
    assert_eq!(
        fs::read(root.join("new.txt")).unwrap(),
        b"edited after creation"
    );
}

#[test]
fn failed_staging_cleans_only_new_nested_directories() {
    let (_tmp, root) = fixture();
    fs::create_dir(root.join("existing")).unwrap();
    let (prepared, _) = prepare_edit_files(
        &root,
        &json!({"edits": [
            {"path":"a.txt","renameTo":"existing/one/two/new.txt"},
            {"path":"b.txt","oldText":"Beta","newText":"Second"}
        ]}),
    )
    .unwrap();
    fs::write(root.join("b.txt"), b"newer").unwrap();
    let (error, details) = commit_prepared_edits(&root, &prepared).unwrap_err();
    assert_eq!(error.code, ErrorCode::FileChanged);
    assert!(root.join("existing").is_dir());
    assert!(!root.join("existing/one").exists());
    assert_eq!(fs::read(root.join("a.txt")).unwrap(), ORIGINAL);
    assert_eq!(fs::read(root.join("b.txt")).unwrap(), b"newer");
    assert_eq!(details["remaining"], json!(["a.txt", "b.txt"]));
    assert_eq!(details["completed"], json!([]));
}

#[test]
fn commit_preflight_rejects_independently_prepared_overlapping_writes() {
    let (_tmp, root) = fixture();
    let (mut prepared, _) = prepare_edit_files(
        &root,
        &json!({"edits": [
            {"path":"a.txt","renameTo":"new.txt"}
        ]}),
    )
    .unwrap();
    let (conflicting, _) =
        prepare_write_file(&root, &json!({"path":"new.txt","content":"test"})).unwrap();
    prepared.push(conflicting);
    let (error, details) = commit_prepared_edits(&root, &prepared).unwrap_err();
    assert_eq!(error.code, ErrorCode::PatchConflict);
    assert_eq!(details["appliedPaths"], json!([]));
    assert!(!root.join("new.txt").exists());
    assert_eq!(fs::read(root.join("a.txt")).unwrap(), ORIGINAL);
}

#[cfg(windows)]
#[test]
fn blocked_source_deletion_reverses_both_prior_rename_and_partial_target() {
    use std::os::windows::fs::OpenOptionsExt;
    let (_tmp, root) = fixture();
    let (prepared, _) = prepare_edit_files(
        &root,
        &json!({"edits": [
            {"path":"a.txt","renameTo":"c.txt"},
            {"path":"b.txt","renameTo":"d.txt"}
        ]}),
    )
    .unwrap();
    // Keep b readable and writable, but deliberately deny FILE_SHARE_DELETE.
    let _open = fs::OpenOptions::new()
        .read(true)
        .share_mode(3)
        .open(root.join("b.txt"))
        .unwrap();
    let (err, details) = commit_prepared_edits(&root, &prepared).unwrap_err();
    assert_eq!(err.code, ErrorCode::PermissionDenied);
    assert!(!root.join("d.txt").exists());
    assert!(!root.join("c.txt").exists());
    assert_eq!(fs::read(root.join("a.txt")).unwrap(), ORIGINAL);
    assert_eq!(fs::read(root.join("b.txt")).unwrap(), b"Beta\n");
    assert_eq!(details["appliedPaths"], json!(["c.txt", "a.txt", "d.txt"]));
    assert_eq!(details["restoredPaths"], json!(["d.txt", "a.txt", "c.txt"]));
    assert_eq!(details["residualPaths"], json!([]));
    assert_eq!(details["rolledBack"], true);
}
