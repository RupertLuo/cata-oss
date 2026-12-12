use std::{collections::VecDeque, path::PathBuf};

use catalyst_doctor_engine::{NATIVE_PREFLIGHT_TIMEOUT_SUPPORT_CODE, StartupStage};
use catalyst_windows_doctor::{
    ChildHandle, ElectronLaunch, LaunchError, LaunchOutcome, LaunchPlatform, LaunchRequest,
    LaunchSignal, LaunchSupervisor, STAGE_CREDENTIAL_ENV, STAGE_PIPE_ENV, STARTUP_SESSION_ENV,
    StartupSession,
};

#[cfg(feature = "startup-fault-injection")]
use catalyst_windows_doctor::TestFault;

#[test]
fn child_exit_before_renderer_ready_reports_startup_failure_with_incident() {
    let platform = FakePlatform::child_exit(0xc000_0135_u32 as i32);

    let mut supervisor = LaunchSupervisor::new(platform);
    let result = supervisor.run(LaunchRequest::normal()).unwrap();

    assert!(matches!(
        result,
        LaunchOutcome::StartupFailed {
            code,
            last_confirmed_stage: Some(StartupStage::ElectronProcessStarted),
            ..
        } if code == "CAT-ELECTRON-EARLY-EXIT"
    ));
    assert_eq!(
        supervisor.into_platform().failure_facts,
        [std::collections::BTreeMap::from([(
            "exitCode".into(),
            (0xc000_0135_u32 as i32).to_string(),
        )])]
    );
}

#[test]
fn completed_stage_returns_started_without_reporting_failure() {
    let platform = FakePlatform::signals([LaunchSignal::StartupCompleted]);

    let result = LaunchSupervisor::new(platform)
        .run(LaunchRequest::normal())
        .unwrap();

    assert_eq!(result, LaunchOutcome::Started);
}

#[test]
fn electron_receives_only_the_private_startup_channel_settings() {
    let mut supervisor =
        LaunchSupervisor::new(FakePlatform::signals([LaunchSignal::StartupCompleted]));

    assert_eq!(
        supervisor.run(LaunchRequest::normal()).unwrap(),
        LaunchOutcome::Started
    );
    let platform = supervisor.into_platform();
    let launch = platform.launches.first().unwrap();
    assert_eq!(
        launch.executable,
        PathBuf::from(r"C:\Program Files\Catalyst").join("Cata.exe")
    );
    assert_eq!(launch.environment.len(), 3);
    assert!(launch.environment[STARTUP_SESSION_ENV].starts_with("startup-"));
    assert!(launch.environment[STAGE_PIPE_ENV].starts_with(r"\\.\pipe\Catalyst.Startup."));
    assert_eq!(launch.environment[STAGE_CREDENTIAL_ENV].len(), 32);
}

#[test]
fn updated_request_forwards_the_electron_builder_argument_unchanged() {
    let mut supervisor =
        LaunchSupervisor::new(FakePlatform::signals([LaunchSignal::StartupCompleted]));

    assert_eq!(
        supervisor.run(LaunchRequest::updated()).unwrap(),
        LaunchOutcome::Started
    );
    let launch = supervisor.into_platform().launches.remove(0);
    assert_eq!(
        launch.executable,
        PathBuf::from(r"C:\Program Files\Catalyst").join("Cata.exe")
    );
    assert_eq!(launch.arguments, ["--updated"]);
}

#[test]
fn blocking_preflight_failure_is_reported_before_electron_spawns() {
    let mut platform = FakePlatform::signals([]);
    platform.preflight_code = Some("CAT-INSTALL-INTEGRITY-FAILED");
    let mut supervisor = LaunchSupervisor::new(platform);

    let result = supervisor.run(LaunchRequest::normal()).unwrap();

    assert!(matches!(
        result,
        LaunchOutcome::StartupFailed { code, .. } if code == "CAT-INSTALL-INTEGRITY-FAILED"
    ));
    assert!(supervisor.into_platform().launches.is_empty());
}

#[test]
fn native_preflight_timeout_preserves_its_support_code_and_never_spawns_electron() {
    let mut platform = FakePlatform::signals([]);
    platform.preflight_code = Some(NATIVE_PREFLIGHT_TIMEOUT_SUPPORT_CODE);
    let mut supervisor = LaunchSupervisor::new(platform);

    let result = supervisor.run(LaunchRequest::normal()).unwrap();

    assert!(matches!(
        result,
        LaunchOutcome::StartupFailed { code, .. }
            if code == NATIVE_PREFLIGHT_TIMEOUT_SUPPORT_CODE
    ));
    assert!(supervisor.into_platform().launches.is_empty());
}

#[test]
fn smoke_request_uses_only_the_installed_launcher_as_its_test_child() {
    let mut supervisor =
        LaunchSupervisor::new(FakePlatform::signals([LaunchSignal::StartupCompleted]));

    assert_eq!(
        supervisor.run(LaunchRequest::smoke()).unwrap(),
        LaunchOutcome::Started
    );
    let platform = supervisor.into_platform();
    let launch = platform.launches.first().unwrap();
    assert_eq!(
        launch.executable,
        PathBuf::from(r"C:\Program Files\Catalyst").join("Cata Launcher.exe")
    );
    assert_eq!(launch.arguments, ["--launcher-smoke-child"]);
    assert_eq!(launch.environment.len(), 3);
}

#[cfg(feature = "startup-fault-injection")]
#[test]
fn injected_child_exit_preserves_the_boundary_specific_support_code() {
    for (fault, expected) in [
        (TestFault::ElectronReady, "CAT-ELECTRON-EARLY-EXIT"),
        (TestFault::VendorCheck, "CAT-VENDOR-CHECK-TIMEOUT"),
        (TestFault::LocalBackendSpawn, "CAT-CORE-SPAWN-FAILED"),
        (
            TestFault::LocalBackendTransport,
            "CAT-CORE-TRANSPORT-TIMEOUT",
        ),
        (TestFault::RendererLoad, "CAT-RENDERER-LOAD-FAILED"),
    ] {
        let platform = FakePlatform::child_exit(23);
        let result = LaunchSupervisor::new(platform)
            .run(LaunchRequest::fault(fault))
            .unwrap();
        assert!(matches!(
            result,
            LaunchOutcome::StartupFailed { code, .. } if code == expected
        ));
    }
}

#[test]
fn electron_spawn_failure_is_reported_by_the_native_launcher() {
    let mut platform = FakePlatform::signals([]);
    platform.spawn_error = true;
    let result = LaunchSupervisor::new(platform)
        .run(LaunchRequest::normal())
        .unwrap();

    assert!(matches!(
        result,
        LaunchOutcome::StartupFailed {
            code,
            last_confirmed_stage: Some(StartupStage::ElectronSpawnRequested),
            ..
        } if code == "CAT-ELECTRON-SPAWN-FAILED"
    ));
}

#[test]
fn broken_install_root_reports_a_specific_code() {
    let mut platform = FakePlatform::signals([]);
    platform.install_root_error = true;

    let result = LaunchSupervisor::new(platform)
        .run(LaunchRequest::normal())
        .unwrap();

    assert!(matches!(
        result,
        LaunchOutcome::StartupFailed { code, .. } if code == "CAT-INSTALL-ROOT-INVALID"
    ));
}

#[test]
fn journal_start_failure_does_not_block_electron_startup() {
    let mut platform = FakePlatform::signals([]);
    platform.stage_channel_error = true;

    let result = LaunchSupervisor::new(platform)
        .run(LaunchRequest::normal())
        .unwrap();

    assert_eq!(result, LaunchOutcome::Started);
}

#[test]
fn stage_channel_loss_after_spawn_does_not_replace_product_startup() {
    let platform = FakePlatform::signals([]);

    let result = LaunchSupervisor::new(platform)
        .run(LaunchRequest::normal())
        .unwrap();

    assert_eq!(result, LaunchOutcome::Started);
}

struct FakePlatform {
    signals: VecDeque<LaunchSignal>,
    failure_incidents: Vec<String>,
    failure_codes: Vec<String>,
    failure_facts: Vec<std::collections::BTreeMap<String, String>>,
    launches: Vec<ElectronLaunch>,
    spawn_error: bool,
    install_root_error: bool,
    stage_channel_error: bool,
    preflight_code: Option<&'static str>,
}

impl FakePlatform {
    fn child_exit(exit_code: i32) -> Self {
        Self::signals([LaunchSignal::ChildExited { exit_code }])
    }

    fn signals(signals: impl IntoIterator<Item = LaunchSignal>) -> Self {
        Self {
            signals: signals.into_iter().collect(),
            failure_incidents: Vec::new(),
            failure_codes: Vec::new(),
            failure_facts: Vec::new(),
            launches: Vec::new(),
            spawn_error: false,
            install_root_error: false,
            stage_channel_error: false,
            preflight_code: None,
        }
    }
}

impl LaunchPlatform for FakePlatform {
    fn prepare_launch_environment(&mut self) -> Result<PathBuf, &'static str> {
        if self.install_root_error {
            return Err("CAT-INSTALL-ROOT-INVALID");
        }
        if let Some(code) = self.preflight_code {
            return Err(code);
        }
        Ok(PathBuf::from(r"C:\Program Files\Catalyst"))
    }

    fn start_stage_channel(&mut self, _session: &StartupSession) -> Result<(), LaunchError> {
        if self.stage_channel_error {
            return Err(LaunchError::Platform);
        }
        Ok(())
    }

    fn spawn_electron(&mut self, request: &ElectronLaunch) -> Result<ChildHandle, LaunchError> {
        self.launches.push(request.clone());
        if self.spawn_error {
            return Err(LaunchError::Platform);
        }
        Ok(ChildHandle::from_pid(42))
    }

    fn next_signal(&mut self, _deadline_ms: u64) -> Result<LaunchSignal, LaunchError> {
        self.signals.pop_front().ok_or(LaunchError::SignalClosed)
    }

    fn show_startup_failure(
        &mut self,
        session: &StartupSession,
        code: &str,
        facts: &std::collections::BTreeMap<String, String>,
    ) -> Result<(), LaunchError> {
        self.failure_incidents.push(session.incident_id.clone());
        self.failure_codes.push(code.to_owned());
        self.failure_facts.push(facts.clone());
        Ok(())
    }
}
