#![cfg(windows)]

use catalyst_windows_doctor::windows::startup_blocking_support_code;

fn complete_install(root: &std::path::Path) {
    for relative in [
        "Cata.exe",
        "Cata Launcher.exe",
        "ffmpeg.dll",
        "resources/app.asar",
        "resources/catalyst/bin/catalyst-core-service.exe",
        "resources/catalyst/bin/catalyst-app-server.exe",
        "resources/catalyst/funasr/bin/catalyst-funasr.exe",
        "resources/catalyst/funasr/config.json",
        "resources/catalyst/skills/private-skills-manifest.json",
        "resources/catalyst/skills/private-skills.bundle",
    ] {
        let path = root.join(relative);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, b"fixture").unwrap();
    }
    std::fs::write(
        root.join("resources/catalyst/active.json"),
        serde_json::to_vec(&serde_json::json!({
            "schemaVersion": 4,
            "platform": "windows-x64",
            "bundled": { "paths": {
                "core": "bin/catalyst-core-service.exe",
                "appServer": "bin/catalyst-app-server.exe",
                "privateSkillsRelease": "skills"
            }}
        }))
        .unwrap(),
    )
    .unwrap();
}

#[test]
fn complete_install_has_no_blocking_issue() {
    let install = tempfile::tempdir().unwrap();
    complete_install(install.path());
    assert_eq!(startup_blocking_support_code(install.path()), None);
}

#[test]
fn missing_electron_runtime_file_is_an_integrity_failure() {
    let install = tempfile::tempdir().unwrap();
    complete_install(install.path());
    std::fs::remove_file(install.path().join("ffmpeg.dll")).unwrap();
    assert_eq!(
        startup_blocking_support_code(install.path()),
        Some("CAT-INSTALL-INTEGRITY-FAILED")
    );
}

#[test]
fn missing_manifest_target_is_an_integrity_failure() {
    let install = tempfile::tempdir().unwrap();
    complete_install(install.path());
    std::fs::remove_file(
        install
            .path()
            .join("resources/catalyst/bin/catalyst-core-service.exe"),
    )
    .unwrap();
    assert_eq!(
        startup_blocking_support_code(install.path()),
        Some("CAT-INSTALL-INTEGRITY-FAILED")
    );
}

#[test]
fn reparse_point_cannot_satisfy_an_install_file_check() {
    use std::os::windows::fs::symlink_file;
    let install = tempfile::tempdir().unwrap();
    let outside = tempfile::NamedTempFile::new().unwrap();
    complete_install(install.path());
    let app_asar = install.path().join("resources/app.asar");
    std::fs::remove_file(&app_asar).unwrap();
    symlink_file(outside.path(), &app_asar).unwrap();
    assert_eq!(
        startup_blocking_support_code(install.path()),
        Some("CAT-INSTALL-INTEGRITY-FAILED")
    );
}

#[test]
fn malformed_manifest_path_is_rejected() {
    let install = tempfile::tempdir().unwrap();
    complete_install(install.path());
    std::fs::write(
        install.path().join("resources/catalyst/active.json"),
        br#"{"schemaVersion":4,"platform":"windows-x64","bundled":{"paths":{"core":"../escape.exe","appServer":"bin/catalyst-app-server.exe","privateSkillsRelease":"skills"}}}"#,
    )
    .unwrap();
    assert_eq!(
        startup_blocking_support_code(install.path()),
        Some("CAT-INSTALL-INTEGRITY-FAILED")
    );
}
