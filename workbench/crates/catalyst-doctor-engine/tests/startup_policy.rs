use catalyst_doctor_engine::{
    DeadlinePolicy, MAX_STAGE_ACK_BYTES, NATIVE_PREFLIGHT_FAILED_SUPPORT_CODE,
    NATIVE_PREFLIGHT_TIMEOUT_SUPPORT_CODE, STARTUP_STAGE_ACK_TIMEOUT_MS, StartupDecision,
    StartupSnapshot, StartupStage, WINDOWS_CHILD_EXIT_SIGNAL_GRACE_MS,
    WINDOWS_NATIVE_PREFLIGHT_TIMEOUT_MS, WINDOWS_RENDERER_READY_ABSOLUTE_CAP_MS,
    WINDOWS_VENDOR_CHECK_ABSOLUTE_CAP_MS,
};

#[test]
fn windows_native_preflight_deadline_and_support_codes_are_stable() {
    assert_eq!(WINDOWS_NATIVE_PREFLIGHT_TIMEOUT_MS, 75_000);
    assert_eq!(WINDOWS_CHILD_EXIT_SIGNAL_GRACE_MS, 50);
    assert_eq!(STARTUP_STAGE_ACK_TIMEOUT_MS, 1_000);
    assert_eq!(MAX_STAGE_ACK_BYTES, 512);
    assert_eq!(
        NATIVE_PREFLIGHT_TIMEOUT_SUPPORT_CODE,
        "CAT-LAUNCHER-PREFLIGHT-TIMEOUT"
    );
    assert_eq!(
        NATIVE_PREFLIGHT_FAILED_SUPPORT_CODE,
        "CAT-LAUNCHER-PREFLIGHT-FAILED"
    );
}

#[test]
fn heartbeat_resets_progress_deadline_but_not_absolute_cap() {
    let policy = DeadlinePolicy::initial_windows();
    let snapshot = StartupSnapshot::at(StartupStage::LocalBackendTransportReady, 1_000, 5_000);

    assert_eq!(
        policy.classify(&snapshot, 64_999),
        StartupDecision::Continue
    );
    assert_eq!(
        policy.classify(&snapshot, 65_001),
        StartupDecision::ConfirmLiveness
    );
    assert_eq!(
        policy.classify(&snapshot, 661_001),
        StartupDecision::ReportFailure
    );
}

#[test]
fn completed_startup_is_terminal_success() {
    let policy = DeadlinePolicy::initial_windows();
    let snapshot = StartupSnapshot::at(StartupStage::StartupCompleted, 1_000, 1_000);

    assert_eq!(
        policy.classify(&snapshot, u64::MAX),
        StartupDecision::Complete
    );
}

#[test]
fn elapsed_time_saturates_when_a_clock_moves_backwards() {
    let policy = DeadlinePolicy::initial_windows();
    let snapshot = StartupSnapshot::at(StartupStage::ElectronReady, 2_000, 2_000);

    assert_eq!(policy.classify(&snapshot, 1_000), StartupDecision::Continue);
}

#[test]
fn launcher_renderer_cap_outlives_all_electron_recovery_attempts() {
    let policy = DeadlinePolicy::initial_windows();
    let snapshot = StartupSnapshot::at(StartupStage::RendererReady, 0, 0);
    // Independent worked budget: three 20 s loads, two 10 s cache recoveries, the 45 s
    // backend-request watchdog, the 20 s business-ready watchdog, and a 10 s fallback load.
    let renderer_recovery_budget_ms = 3 * 20_000 + 2 * 10_000 + 45_000 + 20_000 + 10_000;

    assert!(WINDOWS_RENDERER_READY_ABSOLUTE_CAP_MS > renderer_recovery_budget_ms);
    assert_ne!(
        policy.classify(&snapshot, renderer_recovery_budget_ms),
        StartupDecision::ReportFailure
    );
    assert_eq!(
        policy.classify(&snapshot, WINDOWS_RENDERER_READY_ABSOLUTE_CAP_MS + 1),
        StartupDecision::ReportFailure
    );
}

#[test]
fn launcher_vendor_cap_outlives_relocation_and_the_bounded_electron_vendor_step() {
    // Electron can spend 300 s completing a pending data-root relocation before the normal
    // 60 s critical vendor/config step becomes reachable on the next launch.
    const LEGAL_VENDOR_STAGE_WORK_MS: u64 = 300_000 + 60_000;
    const { assert!(WINDOWS_VENDOR_CHECK_ABSOLUTE_CAP_MS > LEGAL_VENDOR_STAGE_WORK_MS) };
    assert_eq!(WINDOWS_VENDOR_CHECK_ABSOLUTE_CAP_MS, 390_000);
}

#[test]
fn launcher_electron_ready_cap_outlives_bounded_pre_window_work() {
    let policy = DeadlinePolicy::initial_windows();
    let snapshot = StartupSnapshot::at(StartupStage::ElectronReady, 0, 0);

    assert_ne!(
        policy.classify(&snapshot, 120_000),
        StartupDecision::ReportFailure
    );
    assert_eq!(
        policy.classify(&snapshot, 135_001),
        StartupDecision::ReportFailure
    );
}
