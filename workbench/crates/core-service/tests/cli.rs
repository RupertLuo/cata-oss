use std::process::Command;

#[test]
fn help_exposes_the_private_skill_conversation_gate() {
    let output = Command::new(env!("CARGO_BIN_EXE_catalyst-core-service"))
        .arg("--help")
        .output()
        .unwrap();
    assert!(output.status.success());
    let stdout = String::from_utf8(output.stdout).unwrap();
    assert!(stdout.contains("conversation-smoke"));
    assert!(stdout.contains("doctor"));
    assert!(!stdout.contains("claude"));
}

#[test]
fn serve_help_exposes_the_secure_sidecar_boundary() {
    let output = Command::new(env!("CARGO_BIN_EXE_catalyst-core-service"))
        .args(["serve", "--help"])
        .output()
        .unwrap();
    assert!(output.status.success());
    let stdout = String::from_utf8(output.stdout).unwrap();
    assert!(stdout.contains("--app-server"));
    assert!(stdout.contains("--settings-file"));
    assert!(stdout.contains("--selected-channel-dir"));
    assert!(stdout.contains("--conversation-workspace-root"));
    assert!(stdout.contains("--ppt-pro-dir"));
    assert!(!stdout.contains("--officecli-bin"));
    assert!(stdout.contains("--selected-channel-server-url"));
    assert!(stdout.contains("--selected-channel-rss-server-url"));
    assert!(stdout.contains("--research-repository-dir"));
    assert!(stdout.contains("--transfer-station-dir"));
    assert!(stdout.contains("--origin"));
    assert!(stdout.contains("--shutdown-on-stdin-eof"));
    assert!(!stdout.contains("claude"));
}
