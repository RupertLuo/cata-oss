use std::{collections::BTreeMap, path::PathBuf, time::Instant};
#[cfg(any(windows, test))]
use std::{
    sync::mpsc::{self, Receiver},
    thread,
    time::Duration,
};

use catalyst_doctor_engine::{
    DeadlinePolicy, StartupDecision, StartupSnapshot, StartupStage, StartupStageEvent,
};
use thiserror::Error;

pub const STARTUP_SESSION_ENV: &str = "CATALYST_STARTUP_SESSION_ID";
pub const STAGE_PIPE_ENV: &str = "CATALYST_STAGE_PIPE";
pub const STAGE_CREDENTIAL_ENV: &str = "CATALYST_STAGE_CREDENTIAL";

pub trait LaunchPlatform {
    fn prepare_launch_environment(&mut self) -> Result<PathBuf, &'static str>;
    fn start_stage_channel(&mut self, session: &StartupSession) -> Result<(), LaunchError>;
    fn spawn_electron(&mut self, request: &ElectronLaunch) -> Result<ChildHandle, LaunchError>;
    fn next_signal(&mut self, deadline_ms: u64) -> Result<LaunchSignal, LaunchError>;
    fn show_startup_failure(
        &mut self,
        session: &StartupSession,
        code: &str,
        facts: &BTreeMap<String, String>,
    ) -> Result<(), LaunchError>;
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[cfg(any(windows, test))]
pub(crate) enum BoundedTaskError {
    DeadlineExceeded,
    WorkerUnavailable,
}

#[cfg(any(windows, test))]
pub(crate) fn run_owned_task_with_timeout<T, F>(
    thread_name: &str,
    timeout: Duration,
    task: F,
) -> Result<T, BoundedTaskError>
where
    T: Send + 'static,
    F: FnOnce() -> T + Send + 'static,
{
    let (sender, receiver) = mpsc::sync_channel(1);
    thread::Builder::new()
        .name(thread_name.into())
        .spawn(move || {
            let _ = sender.send(task());
        })
        .map_err(|_| BoundedTaskError::WorkerUnavailable)?;
    match receiver.recv_timeout(timeout) {
        Ok(result) => Ok(result),
        Err(mpsc::RecvTimeoutError::Timeout) => Err(BoundedTaskError::DeadlineExceeded),
        Err(mpsc::RecvTimeoutError::Disconnected) => Err(BoundedTaskError::WorkerUnavailable),
    }
}

#[cfg(any(windows, test))]
pub(crate) fn receive_supervision_signal<F>(
    receiver: &Receiver<LaunchSignal>,
    deadline: Duration,
    child_exit_grace: Duration,
    mut child_exit_code: F,
) -> Result<LaunchSignal, LaunchError>
where
    F: FnMut() -> Result<Option<i32>, LaunchError>,
{
    match receiver.recv_timeout(deadline) {
        Ok(signal) => Ok(signal),
        Err(mpsc::RecvTimeoutError::Timeout) => {
            let Some(exit_code) = child_exit_code()? else {
                return Ok(LaunchSignal::DeadlineExpired);
            };
            // Successful terminal delivery is synchronized by the duplex-pipe ACK. This is only
            // an abnormal fallback for scheduler delay between ACK completion and mpsc delivery.
            match receiver.recv_timeout(child_exit_grace) {
                Ok(signal) => Ok(signal),
                Err(mpsc::RecvTimeoutError::Timeout | mpsc::RecvTimeoutError::Disconnected) => {
                    Ok(LaunchSignal::ChildExited { exit_code })
                }
            }
        }
        Err(mpsc::RecvTimeoutError::Disconnected) => {
            if let Some(exit_code) = child_exit_code()? {
                Ok(LaunchSignal::ChildExited { exit_code })
            } else {
                Err(LaunchError::SignalClosed)
            }
        }
    }
}

pub struct LaunchSupervisor<P> {
    platform: P,
}

impl<P: LaunchPlatform> LaunchSupervisor<P> {
    pub fn new(platform: P) -> Self {
        Self { platform }
    }

    pub fn run(&mut self, request: LaunchRequest) -> Result<LaunchOutcome, LaunchError> {
        let session = StartupSession::generate()?;
        let install_root = match self.platform.prepare_launch_environment() {
            Ok(root) => root,
            Err(code) => return self.startup_failed(&session, code),
        };
        let startup_supervision_available = self.platform.start_stage_channel(&session).is_ok();
        #[cfg(feature = "startup-fault-injection")]
        let launch = if let Some(fault) = request.test_fault {
            if fault == TestFault::ElectronSpawn {
                ElectronLaunch::new(
                    install_root.join("Catalyst Missing Test Child.exe"),
                    Vec::new(),
                    &session,
                )
            } else {
                ElectronLaunch::new(
                    install_root.join("Cata Launcher.exe"),
                    vec!["--launcher-fault-child".into(), fault.as_str().into()],
                    &session,
                )
            }
        } else if request.smoke {
            ElectronLaunch::new(
                install_root.join("Cata Launcher.exe"),
                vec!["--launcher-smoke-child".into()],
                &session,
            )
        } else {
            ElectronLaunch::new(
                install_root.join("Cata.exe"),
                request.electron_arguments.clone(),
                &session,
            )
        };
        #[cfg(not(feature = "startup-fault-injection"))]
        let launch = if request.smoke {
            ElectronLaunch::new(
                install_root.join("Cata Launcher.exe"),
                vec!["--launcher-smoke-child".into()],
                &session,
            )
        } else {
            ElectronLaunch::new(
                install_root.join("Cata.exe"),
                request.electron_arguments.clone(),
                &session,
            )
        };
        let mut last_confirmed_stage = Some(StartupStage::ElectronSpawnRequested);
        if self.platform.spawn_electron(&launch).is_err() {
            return self.startup_failed_at(
                &session,
                "CAT-ELECTRON-SPAWN-FAILED",
                BTreeMap::new(),
                last_confirmed_stage,
            );
        }
        last_confirmed_stage = Some(StartupStage::ElectronProcessStarted);
        if !startup_supervision_available {
            return Ok(LaunchOutcome::Started);
        }
        let policy = DeadlinePolicy::initial_windows();
        let clock = Instant::now();
        let mut snapshot = StartupSnapshot::at(StartupStage::ElectronReady, 0, 0);
        loop {
            let signal = match self.platform.next_signal(1_000) {
                Ok(signal) => signal,
                Err(_) => return Ok(LaunchOutcome::Started),
            };
            match signal {
                LaunchSignal::StartupCompleted => return Ok(LaunchOutcome::Started),
                LaunchSignal::StageProgress(event) => {
                    last_confirmed_stage = Some(event.stage);
                    if event.stage == StartupStage::StartupCompleted {
                        return Ok(LaunchOutcome::Started);
                    }
                    let now_ms = elapsed_ms(clock);
                    let awaiting_stage = awaited_after(event.stage);
                    if awaiting_stage == snapshot.awaiting_stage {
                        snapshot.last_progress_ms = now_ms;
                    } else {
                        snapshot = StartupSnapshot::at(awaiting_stage, now_ms, now_ms);
                    }
                }
                LaunchSignal::ChildExited { exit_code } => {
                    #[cfg(feature = "startup-fault-injection")]
                    if let Some(code) = request.test_fault.and_then(TestFault::exit_code) {
                        return self.startup_failed_at(
                            &session,
                            code,
                            BTreeMap::from([("exitCode".into(), exit_code.to_string())]),
                            last_confirmed_stage,
                        );
                    }
                    return self.startup_failed_at(
                        &session,
                        "CAT-ELECTRON-EARLY-EXIT",
                        BTreeMap::from([("exitCode".into(), exit_code.to_string())]),
                        last_confirmed_stage,
                    );
                }
                LaunchSignal::DeadlineExpired => {
                    if policy.classify(&snapshot, elapsed_ms(clock))
                        == StartupDecision::ReportFailure
                    {
                        return self.startup_failed_at(
                            &session,
                            timeout_code(snapshot.awaiting_stage),
                            BTreeMap::new(),
                            last_confirmed_stage,
                        );
                    }
                }
            }
        }
    }

    pub fn into_platform(self) -> P {
        self.platform
    }

    fn startup_failed(
        &mut self,
        session: &StartupSession,
        code: &str,
    ) -> Result<LaunchOutcome, LaunchError> {
        self.startup_failed_with_facts(session, code, BTreeMap::new())
    }

    fn startup_failed_with_facts(
        &mut self,
        session: &StartupSession,
        code: &str,
        facts: BTreeMap<String, String>,
    ) -> Result<LaunchOutcome, LaunchError> {
        self.startup_failed_at(session, code, facts, None)
    }

    fn startup_failed_at(
        &mut self,
        session: &StartupSession,
        code: &str,
        facts: BTreeMap<String, String>,
        last_confirmed_stage: Option<StartupStage>,
    ) -> Result<LaunchOutcome, LaunchError> {
        self.platform.show_startup_failure(session, code, &facts)?;
        Ok(LaunchOutcome::StartupFailed {
            incident_id: session.incident_id.clone(),
            code: code.into(),
            last_confirmed_stage,
        })
    }
}

#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct LaunchRequest {
    smoke: bool,
    electron_arguments: Vec<String>,
    #[cfg(feature = "startup-fault-injection")]
    test_fault: Option<TestFault>,
}

impl LaunchRequest {
    pub const fn normal() -> Self {
        Self {
            smoke: false,
            electron_arguments: Vec::new(),
            #[cfg(feature = "startup-fault-injection")]
            test_fault: None,
        }
    }

    pub fn updated() -> Self {
        Self {
            smoke: false,
            electron_arguments: vec!["--updated".into()],
            #[cfg(feature = "startup-fault-injection")]
            test_fault: None,
        }
    }

    pub const fn smoke() -> Self {
        Self {
            smoke: true,
            electron_arguments: Vec::new(),
            #[cfg(feature = "startup-fault-injection")]
            test_fault: None,
        }
    }

    #[cfg(feature = "startup-fault-injection")]
    pub const fn fault(test_fault: TestFault) -> Self {
        Self {
            smoke: false,
            electron_arguments: Vec::new(),
            test_fault: Some(test_fault),
        }
    }
}

#[cfg(feature = "startup-fault-injection")]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum TestFault {
    ElectronSpawn,
    ElectronReady,
    VendorCheck,
    LocalBackendSpawn,
    LocalBackendTransport,
    RendererLoad,
}

#[cfg(feature = "startup-fault-injection")]
impl TestFault {
    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "electron-spawn" => Some(Self::ElectronSpawn),
            "electron-ready" => Some(Self::ElectronReady),
            "vendor-check" => Some(Self::VendorCheck),
            "core-spawn" => Some(Self::LocalBackendSpawn),
            "core-transport" => Some(Self::LocalBackendTransport),
            "renderer-load" => Some(Self::RendererLoad),
            _ => None,
        }
    }

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::ElectronSpawn => "electron-spawn",
            Self::ElectronReady => "electron-ready",
            Self::VendorCheck => "vendor-check",
            Self::LocalBackendSpawn => "core-spawn",
            Self::LocalBackendTransport => "core-transport",
            Self::RendererLoad => "renderer-load",
        }
    }

    const fn exit_code(self) -> Option<&'static str> {
        match self {
            Self::ElectronSpawn => None,
            Self::ElectronReady => Some("CAT-ELECTRON-EARLY-EXIT"),
            Self::VendorCheck => Some("CAT-VENDOR-CHECK-TIMEOUT"),
            Self::LocalBackendSpawn => Some("CAT-CORE-SPAWN-FAILED"),
            Self::LocalBackendTransport => Some("CAT-CORE-TRANSPORT-TIMEOUT"),
            Self::RendererLoad => Some("CAT-RENDERER-LOAD-FAILED"),
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct StartupSession {
    pub startup_session_id: String,
    pub incident_id: String,
    pub stage_pipe: String,
    pub credential: String,
}

impl StartupSession {
    pub fn generate() -> Result<Self, LaunchError> {
        let mut random = [0_u8; 16];
        getrandom::fill(&mut random).map_err(|_| LaunchError::RandomUnavailable)?;
        let suffix = hex(&random);
        Ok(Self {
            startup_session_id: format!("startup-{suffix}"),
            incident_id: format!("incident-{suffix}"),
            stage_pipe: format!(r"\\.\pipe\Catalyst.Startup.startup-{suffix}"),
            credential: suffix,
        })
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ElectronLaunch {
    pub executable: PathBuf,
    pub arguments: Vec<String>,
    pub environment: BTreeMap<String, String>,
}

impl ElectronLaunch {
    fn new(executable: PathBuf, arguments: Vec<String>, session: &StartupSession) -> Self {
        Self {
            executable,
            arguments,
            environment: BTreeMap::from([
                (
                    STARTUP_SESSION_ENV.into(),
                    session.startup_session_id.clone(),
                ),
                (STAGE_PIPE_ENV.into(), session.stage_pipe.clone()),
                (STAGE_CREDENTIAL_ENV.into(), session.credential.clone()),
            ]),
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct ChildHandle {
    pub pid: u32,
}

impl ChildHandle {
    pub const fn from_pid(pid: u32) -> Self {
        Self { pid }
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum LaunchSignal {
    StartupCompleted,
    StageProgress(StartupStageEvent),
    ChildExited { exit_code: i32 },
    DeadlineExpired,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum LaunchOutcome {
    Started,
    StartupFailed {
        incident_id: String,
        code: String,
        last_confirmed_stage: Option<StartupStage>,
    },
}

#[derive(Debug, Error)]
pub enum LaunchError {
    #[error("secure randomness is unavailable")]
    RandomUnavailable,
    #[error("launch signal channel closed")]
    SignalClosed,
    #[error("Windows launch operation failed")]
    Platform,
}

fn hex(bytes: &[u8]) -> String {
    const DIGITS: &[u8; 16] = b"0123456789abcdef";
    let mut output = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        output.push(DIGITS[(byte >> 4) as usize] as char);
        output.push(DIGITS[(byte & 0x0f) as usize] as char);
    }
    output
}

fn elapsed_ms(start: Instant) -> u64 {
    start.elapsed().as_millis().try_into().unwrap_or(u64::MAX)
}

fn awaited_after(stage: StartupStage) -> StartupStage {
    match stage {
        StartupStage::LauncherStarted | StartupStage::SignatureFastCheckComplete => {
            StartupStage::ElectronProcessStarted
        }
        StartupStage::ElectronSpawnRequested | StartupStage::ElectronProcessStarted => {
            StartupStage::ElectronReady
        }
        StartupStage::ElectronReady => StartupStage::VendorCheckComplete,
        StartupStage::VendorCheckComplete
        | StartupStage::LocalBackendSpawnRequested
        | StartupStage::LocalBackendProcessStarted => StartupStage::LocalBackendTransportReady,
        StartupStage::LocalBackendTransportReady | StartupStage::RendererLoadStarted => {
            StartupStage::RendererReady
        }
        StartupStage::RendererReady | StartupStage::StartupCompleted => StartupStage::RendererReady,
    }
}

fn timeout_code(awaiting_stage: StartupStage) -> &'static str {
    match awaiting_stage {
        StartupStage::ElectronProcessStarted | StartupStage::ElectronReady => {
            "CAT-ELECTRON-STARTUP-TIMEOUT"
        }
        StartupStage::VendorCheckComplete => "CAT-VENDOR-CHECK-TIMEOUT",
        StartupStage::LocalBackendTransportReady => "CAT-CORE-TRANSPORT-TIMEOUT",
        StartupStage::RendererReady | StartupStage::StartupCompleted => {
            "CAT-RENDERER-STARTUP-TIMEOUT"
        }
        _ => "CAT-STARTUP-TIMEOUT",
    }
}

#[cfg(test)]
mod tests {
    use std::{
        sync::mpsc,
        time::{Duration, Instant},
    };

    use super::{
        BoundedTaskError, LaunchSignal, receive_supervision_signal, run_owned_task_with_timeout,
    };

    #[test]
    fn owned_task_returns_at_deadline_without_waiting_for_worker_shutdown() {
        let (release_sender, release_receiver) = mpsc::channel();
        let (finished_sender, finished_receiver) = mpsc::channel();
        let started = Instant::now();

        let result = run_owned_task_with_timeout(
            "bounded-task-test",
            Duration::from_millis(10),
            move || {
                release_receiver.recv().unwrap();
                finished_sender.send(()).unwrap();
                42
            },
        );

        assert_eq!(result, Err(BoundedTaskError::DeadlineExceeded));
        assert!(started.elapsed() < Duration::from_secs(1));
        release_sender.send(()).unwrap();
        finished_receiver
            .recv_timeout(Duration::from_secs(1))
            .unwrap();
    }

    #[test]
    fn completed_owned_task_returns_its_value() {
        assert_eq!(
            run_owned_task_with_timeout("bounded-task-test", Duration::from_secs(1), || 42),
            Ok(42)
        );
    }

    #[test]
    fn completion_signal_wins_the_post_ack_scheduler_fallback_window() {
        let (signal_sender, signal_receiver) = mpsc::channel();
        let (exit_observed_sender, exit_observed_receiver) = mpsc::channel();
        let producer = std::thread::spawn(move || {
            exit_observed_receiver.recv().unwrap();
            signal_sender.send(LaunchSignal::StartupCompleted).unwrap();
        });

        let signal = receive_supervision_signal(
            &signal_receiver,
            Duration::ZERO,
            Duration::from_millis(50),
            || {
                exit_observed_sender.send(()).unwrap();
                Ok(Some(0))
            },
        )
        .unwrap();

        assert_eq!(signal, LaunchSignal::StartupCompleted);
        producer.join().unwrap();
    }

    #[test]
    fn child_exit_is_returned_when_the_grace_window_has_no_signal() {
        let (_signal_sender, signal_receiver) = mpsc::channel();

        let signal = receive_supervision_signal(
            &signal_receiver,
            Duration::ZERO,
            Duration::from_millis(1),
            || Ok(Some(23)),
        )
        .unwrap();

        assert_eq!(signal, LaunchSignal::ChildExited { exit_code: 23 });
    }
}
