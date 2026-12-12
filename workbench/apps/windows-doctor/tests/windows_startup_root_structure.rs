#[test]
fn windows_launcher_uses_only_the_ephemeral_stage_pipe_for_progress() {
    let source = include_str!("../src/windows/platform.rs");
    let start = source
        .find("fn start_stage_channel")
        .expect("Windows stage-channel implementation");
    let end = source[start..]
        .find("fn spawn_electron")
        .map(|offset| start + offset)
        .expect("stage-channel implementation boundary");
    let body = &source[start..end];

    let pipe = body
        .find("create_user_only_pipe")
        .expect("user-only stage pipe");
    let validator = body
        .find("StageChannelServer::create")
        .expect("stage frame validator");

    assert!(pipe < validator);
    assert!(source.contains("create_user_only_pipe_with_access(name, PIPE_ACCESS_DUPLEX)"));
    assert!(!body.contains("Diagnostics"));
    assert!(!body.contains("startup.jsonl"));
    assert!(!body.contains("Spool"));
}

#[test]
fn windows_launcher_does_not_create_a_second_startup_diagnostics_store() {
    let source = include_str!("../src/windows/platform.rs");

    assert!(!source.contains("DiagnosticsAdmission"));
    assert!(!source.contains("run_spool_watcher"));
    assert!(!source.contains("persist_failure_event"));
}

#[test]
fn windows_native_preflight_is_bounded_without_borrowing_platform_state() {
    let source = include_str!("../src/windows/platform.rs");
    let start = source
        .find("fn prepare_launch_environment")
        .expect("Windows launch-environment implementation");
    let end = source[start..]
        .find("fn start_stage_channel")
        .map(|offset| start + offset)
        .expect("Windows launch-environment implementation boundary");
    let body = &source[start..end];

    assert!(body.contains("run_owned_task_with_timeout"));
    assert!(body.contains("WINDOWS_NATIVE_PREFLIGHT_TIMEOUT_MS"));
    assert!(body.contains("NATIVE_PREFLIGHT_TIMEOUT_SUPPORT_CODE"));
    assert!(body.contains("NATIVE_PREFLIGHT_FAILED_SUPPORT_CODE"));
    assert!(body.contains("resolve_and_preflight_install_root"));
    assert!(!body.contains("canonical_install_root()"));
    assert!(!body.contains("self."));
}

#[test]
fn supervisor_has_no_unbounded_install_root_or_preflight_call_before_spawn() {
    let source = include_str!("../src/launch.rs");
    let start = source
        .find("pub fn run(&mut self")
        .expect("launcher supervisor run implementation");
    let end = source[start..]
        .find("let launch =")
        .map(|offset| start + offset)
        .expect("Electron request construction boundary");
    let body = &source[start..end];

    assert!(body.contains("prepare_launch_environment()"));
    assert!(!body.contains("canonical_install_root()"));
    assert!(!body.contains("preflight_environment("));
}

#[test]
fn child_exit_keeps_only_a_bounded_post_ack_scheduler_fallback() {
    let source = include_str!("../src/windows/platform.rs");
    let start = source
        .find("fn next_signal")
        .expect("Windows signal implementation");
    let end = source[start..]
        .find("fn show_startup_failure")
        .map(|offset| start + offset)
        .expect("Windows signal implementation boundary");
    let body = &source[start..end];

    assert!(body.contains("receive_supervision_signal"));
    assert!(body.contains("WINDOWS_CHILD_EXIT_SIGNAL_GRACE_MS"));
    assert!(!body.contains("Ok(LaunchSignal::ChildExited"));
}

#[test]
fn authenticated_terminal_stage_is_acked_before_launcher_completion() {
    let source = include_str!("../src/windows/platform.rs");
    let start = source
        .find("fn run_stage_pipe")
        .expect("Windows stage pipe implementation");
    let end = source[start..]
        .find("fn create_user_only_pipe")
        .map(|offset| start + offset)
        .expect("Windows stage pipe boundary");
    let body = &source[start..end];

    let accepted = body
        .find("channel.accept_frame")
        .expect("authenticated frame");
    let ack = body.find("write_startup_ack").expect("terminal ACK");
    let complete = body
        .find("sender.send(LaunchSignal::StartupCompleted)")
        .expect("Launcher completion signal");
    assert!(accepted < ack);
    assert!(ack < complete);
    assert!(body.contains("STARTUP_STAGE_ACK_TIMEOUT_MS"));
    assert!(source.contains(".read(true)"));
    assert!(source.contains("read_startup_ack(pipe)"));
}
