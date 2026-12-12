use std::process::Command;
use tempfile::TempDir;

fn isolated_catalyst_command() -> (TempDir, Command) {
    let codex_home = TempDir::new().expect("temporary CODEX_HOME");
    let mut command = Command::new(env!("CARGO_BIN_EXE_catalyst-codex"));
    command.env("CODEX_HOME", codex_home.path());
    (codex_home, command)
}

#[test]
fn prints_help() {
    const SEEDED_SECRET: &str = "seeded-secret-marker-7f3c";
    let (_codex_home, mut command) = isolated_catalyst_command();
    let output = command
        .env("CATALYST_GLM_API_KEY", SEEDED_SECRET)
        .arg("--help")
        .output()
        .expect("catalyst-codex should start");

    assert!(output.status.success());
    let stdout = String::from_utf8(output.stdout).expect("help should be UTF-8");
    let stderr = String::from_utf8(output.stderr).expect("help errors should be UTF-8");
    assert!(stdout.contains("Usage:"));
    assert!(!stdout.contains(SEEDED_SECRET));
    assert!(!stderr.contains(SEEDED_SECRET));
}

#[test]
fn prints_version() {
    let (_codex_home, mut command) = isolated_catalyst_command();
    let output = command
        .arg("--version")
        .output()
        .expect("catalyst-codex should start");

    assert!(output.status.success());
    let stdout = String::from_utf8(output.stdout).expect("version should be UTF-8");
    assert!(stdout.contains(env!("CARGO_PKG_VERSION")));
}
