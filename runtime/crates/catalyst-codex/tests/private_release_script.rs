#[cfg(windows)]
fn dry_run(script: &std::path::Path) -> String {
    let mut command = std::process::Command::new("powershell.exe");
    command
        .args(["-NoProfile", "-ExecutionPolicy", "Bypass", "-File"])
        .arg(script)
        .arg("-DryRun");
    let output = command.output().unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8(output.stdout).unwrap()
}

#[cfg(windows)]
fn repository() -> std::path::PathBuf {
    let canonical = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../..")
        .canonicalize()
        .expect("repository root must exist");
    let display = canonical.to_string_lossy();
    std::path::PathBuf::from(display.strip_prefix(r"\\?\").unwrap_or(&display))
}

#[cfg(windows)]
#[test]
fn dry_run_builds_and_publishes_skill_release_without_rebuilding_runtime() {
    let repository = repository();
    let script = repository.join("scripts/build-private-release.ps1");
    let stdout = dry_run(&script);

    let ordered = [
        "RELEASE_STEP:VERIFY_PRE",
        "RELEASE_STEP:PACK_RELEASE",
        "RELEASE_STEP:VERIFY_RELEASE",
        "RELEASE_STEP:PUBLISH",
        "RELEASE_STEP:CHECKSUM",
    ];
    let mut previous = 0;
    for marker in ordered {
        let position = stdout
            .find(marker)
            .unwrap_or_else(|| panic!("dry-run output is missing {marker}:\n{stdout}"));
        assert!(
            position >= previous,
            "release steps are out of order:\n{stdout}"
        );
        previous = position;
    }
    assert!(!stdout.contains("CATALYST_PRIVATE_SKILLS_BUNDLE="));
    assert!(!stdout.contains("cargo build --locked --release"));
    assert!(!stdout.contains("build-package.ps1"));
    let contents = std::fs::read_to_string(script).unwrap();
    assert!(contents.contains("[System.IO.Path]::IsPathRooted"));
    assert!(!contents.contains("[System.IO.Path]::IsPathFullyQualified"));
}
