use std::fs;

use catalyst_release_runtime::{ReleaseInstallError, read_bounded_regular_nofollow};

#[test]
fn reads_one_bounded_regular_file() {
    let root = tempfile::tempdir().unwrap();
    let path = root.path().join("manifest.json");
    fs::write(&path, b"{\"schemaVersion\":1}").unwrap();

    assert_eq!(
        read_bounded_regular_nofollow(&path, 1024).unwrap(),
        b"{\"schemaVersion\":1}"
    );
}

#[test]
fn rejects_a_sparse_oversized_file() {
    let root = tempfile::tempdir().unwrap();
    let path = root.path().join("manifest.json");
    fs::File::create(&path).unwrap().set_len(1025).unwrap();

    assert_eq!(
        read_bounded_regular_nofollow(&path, 1024),
        Err(ReleaseInstallError::Integrity)
    );
}

#[test]
fn rejects_a_directory_as_a_special_path_type() {
    let root = tempfile::tempdir().unwrap();
    assert_eq!(
        read_bounded_regular_nofollow(root.path(), 1024),
        Err(ReleaseInstallError::Integrity)
    );
}

#[cfg(unix)]
#[test]
fn rejects_symlinks_and_fifos_without_blocking() {
    use std::os::unix::fs::symlink;

    let root = tempfile::tempdir().unwrap();
    let target = root.path().join("target");
    fs::write(&target, b"{}").unwrap();
    let link = root.path().join("link");
    symlink(&target, &link).unwrap();
    assert_eq!(
        read_bounded_regular_nofollow(&link, 1024),
        Err(ReleaseInstallError::Integrity)
    );

    let fifo = root.path().join("fifo");
    assert!(
        std::process::Command::new("mkfifo")
            .arg(&fifo)
            .status()
            .unwrap()
            .success()
    );
    assert_eq!(
        read_bounded_regular_nofollow(&fifo, 1024),
        Err(ReleaseInstallError::Integrity)
    );
}
