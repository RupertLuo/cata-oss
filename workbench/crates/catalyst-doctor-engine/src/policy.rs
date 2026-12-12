use crate::StartupStage;

/// Allows the existing 60 s elevated ffmpeg repair window plus validation overhead while
/// guaranteeing that AV hooks, offline volumes, and filesystem metadata calls cannot block the
/// native Launcher indefinitely.
pub const WINDOWS_NATIVE_PREFLIGHT_TIMEOUT_MS: u64 = 75_000;
// The authenticated terminal ACK is the real handshake. This short interval only covers an
// exceptional scheduler delay between a successful ACK write and the in-process signal send.
pub const WINDOWS_CHILD_EXIT_SIGNAL_GRACE_MS: u64 = 50;
pub const STARTUP_STAGE_ACK_TIMEOUT_MS: u64 = 1_000;
pub const WINDOWS_ELECTRON_READY_ABSOLUTE_CAP_MS: u64 = 135_000;
// After ElectronReady, a pending data-root relocation may consume its full 300 s worker budget
// before a relaunch can reach the normal 60 s critical vendor/config step. Keep the Launcher
// outside both bounds and add 30 s for IPC delivery plus scheduler/AV variance.
pub const WINDOWS_VENDOR_CHECK_ABSOLUTE_CAP_MS: u64 = 390_000;
pub const WINDOWS_LOCAL_BACKEND_ABSOLUTE_CAP_MS: u64 = 660_000;
// Conservative Renderer envelope: 3 x 20 s loads + 2 x 10 s cache recovery + the 45 s
// backend-request watchdog + the 20 s business-ready watchdog + a 10 s fallback = 155 s.
// Keep the native terminal deadline strictly outside that owned recovery budget.
pub const WINDOWS_RENDERER_READY_ABSOLUTE_CAP_MS: u64 = 180_000;
pub const NATIVE_PREFLIGHT_TIMEOUT_SUPPORT_CODE: &str = "CAT-LAUNCHER-PREFLIGHT-TIMEOUT";
pub const NATIVE_PREFLIGHT_FAILED_SUPPORT_CODE: &str = "CAT-LAUNCHER-PREFLIGHT-FAILED";

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct StageDeadline {
    pub stage: StartupStage,
    pub no_progress_ms: u64,
    pub absolute_cap_ms: u64,
}

impl StageDeadline {
    pub const fn new(stage: StartupStage, no_progress_ms: u64, absolute_cap_ms: u64) -> Self {
        Self {
            stage,
            no_progress_ms,
            absolute_cap_ms,
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct DeadlinePolicy {
    deadlines: Vec<StageDeadline>,
}

impl DeadlinePolicy {
    pub fn initial_windows() -> Self {
        Self {
            deadlines: vec![
                StageDeadline::new(StartupStage::SignatureFastCheckComplete, 5_000, 10_000),
                StageDeadline::new(StartupStage::ElectronProcessStarted, 15_000, 30_000),
                // Bounded data-root resolution/preflight, Electron readiness, startup-shell
                // fallback, and cache preparation all complete before ElectronReady is emitted.
                StageDeadline::new(
                    StartupStage::ElectronReady,
                    45_000,
                    WINDOWS_ELECTRON_READY_ABSOLUTE_CAP_MS,
                ),
                StageDeadline::new(
                    StartupStage::VendorCheckComplete,
                    30_000,
                    WINDOWS_VENDOR_CHECK_ABSOLUTE_CAP_MS,
                ),
                // Electron may use three bounded 150 s Local Backend attempts plus backoff.
                // Launcher remains the outer safety boundary and must not report a timeout first.
                StageDeadline::new(
                    StartupStage::LocalBackendTransportReady,
                    60_000,
                    WINDOWS_LOCAL_BACKEND_ABSOLUTE_CAP_MS,
                ),
                StageDeadline::new(
                    StartupStage::RendererReady,
                    45_000,
                    WINDOWS_RENDERER_READY_ABSOLUTE_CAP_MS,
                ),
            ],
        }
    }

    pub fn classify(&self, snapshot: &StartupSnapshot, now_ms: u64) -> StartupDecision {
        if snapshot.awaiting_stage == StartupStage::StartupCompleted {
            return StartupDecision::Complete;
        }
        let Some(deadline) = self
            .deadlines
            .iter()
            .find(|deadline| deadline.stage == snapshot.awaiting_stage)
        else {
            return StartupDecision::Continue;
        };
        if now_ms.saturating_sub(snapshot.stage_started_ms) > deadline.absolute_cap_ms {
            return StartupDecision::ReportFailure;
        }
        if now_ms.saturating_sub(snapshot.last_progress_ms) > deadline.no_progress_ms {
            return StartupDecision::ConfirmLiveness;
        }
        StartupDecision::Continue
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct StartupSnapshot {
    pub awaiting_stage: StartupStage,
    pub stage_started_ms: u64,
    pub last_progress_ms: u64,
}

impl StartupSnapshot {
    pub const fn at(
        awaiting_stage: StartupStage,
        stage_started_ms: u64,
        last_progress_ms: u64,
    ) -> Self {
        Self {
            awaiting_stage,
            stage_started_ms,
            last_progress_ms,
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum StartupDecision {
    Continue,
    ConfirmLiveness,
    ReportFailure,
    Complete,
}
