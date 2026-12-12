use std::collections::{HashMap, VecDeque};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use catalyst_local_api::{
    ApiState, FailureSnapshotResource, MeetingTranscriptSegmentResource,
    MeetingTranscriptionContinueRequest, MeetingTranscriptionInspectionResource,
    MeetingTranscriptionPort, MeetingTranscriptionPortError, MeetingTranscriptionPortFuture,
    MeetingTranscriptionProgressResource, MeetingTranscriptionResource, MeetingTranscriptionSource,
    MeetingTranscriptionStage, MeetingTranscriptionStartRequest, MeetingTranscriptionState,
};
use serde::Deserialize;
use thiserror::Error;
use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, Command};
use tokio::sync::Mutex;

mod live_cleanup;
mod live_continue;
mod live_seal;
#[cfg(windows)]
mod windows_job;

pub(crate) use live_seal::indexed_recovered_live_segments;
pub use live_seal::{
    FunAsrFinishedArtifact, FunAsrFinishedEvent, run_finish_live_command,
    select_finished_live_recording,
};

const DEFAULT_LIVE_START_TIMEOUT: Duration = Duration::from_secs(30);
const DEFAULT_LIVE_LISTENER_EXIT_TIMEOUT: Duration = Duration::from_secs(30);
const DEFAULT_LIVE_INSPECTION_TIMEOUT: Duration = Duration::from_secs(5);
const LIVE_PROCESS_POLL_INTERVAL: Duration = Duration::from_millis(25);
const DEFAULT_STDOUT_LINE_LIMIT: usize = 1024 * 1024;
const STDOUT_LINE_TOO_LARGE: &str = "meeting_funasr_stdout_line_too_large";
const PROCESS_CLEANUP_TIMEOUT: Duration = Duration::from_secs(2);
const LIVE_TRANSCRIPT_WINDOW_SEGMENTS: usize = 200;
const LIVE_TRANSCRIPT_WINDOW_BYTES: usize = 512 * 1024;

#[derive(Clone, Debug)]
pub struct MeetingTranscriptionConfig {
    binary: PathBuf,
    config: PathBuf,
    root: PathBuf,
    stdout_line_limit: usize,
    /// Native process supervisor the host already resolved for this core, kept
    /// so every FunASR launch reuses that path instead of guessing one from the
    /// core executable's own directory.
    process_supervisor: Option<PathBuf>,
}

impl MeetingTranscriptionConfig {
    pub fn new(
        binary: PathBuf,
        config: PathBuf,
        root: PathBuf,
    ) -> Result<Self, MeetingTranscriptionError> {
        Self::new_with_stdout_line_limit(binary, config, root, DEFAULT_STDOUT_LINE_LIMIT)
    }

    pub fn new_with_stdout_line_limit(
        binary: PathBuf,
        config: PathBuf,
        root: PathBuf,
        stdout_line_limit: usize,
    ) -> Result<Self, MeetingTranscriptionError> {
        if stdout_line_limit == 0 {
            return Err(MeetingTranscriptionError::Configuration(
                "meeting_funasr_stdout_line_limit_invalid",
            ));
        }
        let binary = canonical_regular_file(binary, "meeting_funasr_binary_invalid")?;
        let config = canonical_regular_file(config, "meeting_funasr_config_invalid")?;
        fs::create_dir_all(&root).map_err(|_| MeetingTranscriptionError::Storage)?;
        let root = root
            .canonicalize()
            .map_err(|_| MeetingTranscriptionError::Storage)?;
        Ok(Self {
            binary,
            config,
            root,
            stdout_line_limit,
            process_supervisor: None,
        })
    }

    /// Records the supervisor the host resolved and passed to this process. A
    /// `None` keeps the development fallback that probes next to the core
    /// executable.
    pub fn with_process_supervisor(mut self, process_supervisor: Option<PathBuf>) -> Self {
        self.process_supervisor = process_supervisor;
        self
    }

    pub fn from_environment(
        root: PathBuf,
        process_supervisor: Option<PathBuf>,
    ) -> Result<Self, MeetingTranscriptionError> {
        let binary = std::env::var_os("CATALYST_FUNASR_BIN")
            .map(PathBuf::from)
            .ok_or(MeetingTranscriptionError::Configuration(
                "meeting_funasr_binary_missing",
            ))?;
        let config = std::env::var_os("CATALYST_FUNASR_CONFIG")
            .map(PathBuf::from)
            .ok_or(MeetingTranscriptionError::Configuration(
                "meeting_funasr_config_missing",
            ))?;
        Ok(Self::new(binary, config, root)?.with_process_supervisor(process_supervisor))
    }

    pub fn binary(&self) -> &Path {
        &self.binary
    }

    pub fn config(&self) -> &Path {
        &self.config
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    pub fn invocation(
        &self,
        session_id: &str,
        request: &MeetingTranscriptionStartRequest,
    ) -> Result<FunAsrInvocation, MeetingTranscriptionError> {
        if !valid_session_id(session_id) {
            return Err(MeetingTranscriptionError::InvalidSession);
        }
        let output = self.root.join(session_id);
        if output.parent() != Some(self.root.as_path()) {
            return Err(MeetingTranscriptionError::InvalidSession);
        }
        let config = utf8(&self.config)?;
        let output_value = utf8(&output)?;
        let mut args = match request.source {
            MeetingTranscriptionSource::AudioUpload => {
                let input = request
                    .input_path
                    .as_ref()
                    .ok_or(MeetingTranscriptionError::AudioInput)?;
                if !input.is_absolute() || !input.is_file() {
                    return Err(MeetingTranscriptionError::AudioInput);
                }
                let input = input
                    .canonicalize()
                    .map_err(|_| MeetingTranscriptionError::AudioInput)?;
                vec!["transcribe".to_owned(), utf8(&input)?]
            }
            MeetingTranscriptionSource::OfflineLive => vec!["listen".to_owned()],
            MeetingTranscriptionSource::OnlineLive => {
                vec!["listen".to_owned(), "--conference".to_owned()]
            }
        };
        args.push("--speaker".to_owned());
        args.push("--jsonl-events".to_owned());
        if request.source != MeetingTranscriptionSource::AudioUpload {
            args.push("--control-stdin".to_owned());
            args.push("--session-id".to_owned());
            args.push(session_id.to_owned());
        }
        args.extend([
            "--config".to_owned(),
            config,
            "--output".to_owned(),
            output_value,
        ]);
        Ok(FunAsrInvocation {
            program: self.binary.clone(),
            args,
            output,
            stdout_line_limit: self.stdout_line_limit,
            process_supervisor: self.process_supervisor.clone(),
        })
    }

    pub fn inspect_live_invocation(
        &self,
        session_id: &str,
    ) -> Result<FunAsrInvocation, MeetingTranscriptionError> {
        let output = self.existing_live_output(session_id)?;
        Ok(FunAsrInvocation {
            program: self.binary.clone(),
            args: vec![
                "inspect-live".to_owned(),
                "--output".to_owned(),
                utf8(&output)?,
                "--jsonl-events".to_owned(),
            ],
            output,
            stdout_line_limit: self.stdout_line_limit,
            process_supervisor: self.process_supervisor.clone(),
        })
    }

    pub fn continue_live_invocation(
        &self,
        session_id: &str,
    ) -> Result<FunAsrInvocation, MeetingTranscriptionError> {
        let output = self.existing_live_output(session_id)?;
        Ok(FunAsrInvocation {
            program: self.binary.clone(),
            args: vec![
                "continue-live".to_owned(),
                "--output".to_owned(),
                utf8(&output)?,
                "--config".to_owned(),
                utf8(&self.config)?,
                "--speaker".to_owned(),
                "--jsonl-events".to_owned(),
                "--control-stdin".to_owned(),
            ],
            output,
            stdout_line_limit: self.stdout_line_limit,
            process_supervisor: self.process_supervisor.clone(),
        })
    }

    fn existing_live_output(&self, session_id: &str) -> Result<PathBuf, MeetingTranscriptionError> {
        if !valid_session_id(session_id) {
            return Err(MeetingTranscriptionError::InvalidSession);
        }
        let output = self
            .root
            .join(session_id)
            .canonicalize()
            .map_err(|_| MeetingTranscriptionError::InvalidSession)?;
        if output.parent() != Some(self.root.as_path()) || !output.is_dir() {
            return Err(MeetingTranscriptionError::InvalidSession);
        }
        Ok(output)
    }

    pub fn finish_live_invocation(
        &self,
        output: &Path,
    ) -> Result<FunAsrInvocation, MeetingTranscriptionError> {
        let output = output
            .canonicalize()
            .map_err(|_| MeetingTranscriptionError::LiveFinish)?;
        if output.parent() != Some(self.root.as_path()) || !output.is_dir() {
            return Err(MeetingTranscriptionError::LiveFinish);
        }
        Ok(FunAsrInvocation {
            program: self.binary.clone(),
            args: vec![
                "finish-live".to_owned(),
                "--output".to_owned(),
                utf8(&output).map_err(|_| MeetingTranscriptionError::LiveFinish)?,
                "--config".to_owned(),
                utf8(&self.config).map_err(|_| MeetingTranscriptionError::LiveFinish)?,
                "--m4a".to_owned(),
                "--jsonl-events".to_owned(),
            ],
            output,
            stdout_line_limit: self.stdout_line_limit,
            process_supervisor: self.process_supervisor.clone(),
        })
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct FunAsrInvocation {
    pub program: PathBuf,
    pub args: Vec<String>,
    pub output: PathBuf,
    pub stdout_line_limit: usize,
    /// Supervisor that must own this launch's process tree on Windows.
    pub process_supervisor: Option<PathBuf>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct FinalMeetingTranscript {
    pub path: PathBuf,
    pub markdown: String,
    pub segments: Vec<MeetingTranscriptSegmentResource>,
}

pub type TerminationFuture<'a> =
    std::pin::Pin<Box<dyn std::future::Future<Output = std::io::Result<()>> + Send + 'a>>;

pub trait MeetingProcessTerminator: Send + Sync {
    fn terminate_child<'a>(&'a self, child: &'a mut Child) -> TerminationFuture<'a>;
    fn terminate_pid(&self, pid: u32) -> TerminationFuture<'_>;
}

struct SystemMeetingProcessTerminator;

impl MeetingProcessTerminator for SystemMeetingProcessTerminator {
    fn terminate_child<'a>(&'a self, child: &'a mut Child) -> TerminationFuture<'a> {
        Box::pin(async move {
            let pid = child
                .id()
                .ok_or_else(|| std::io::Error::other("meeting child pid unavailable"))?;
            #[cfg(unix)]
            Command::new("/bin/kill")
                .arg("-KILL")
                .arg(format!("-{pid}"))
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status()
                .await?;
            #[cfg(windows)]
            self.terminate_pid(pid).await?;
            child.wait().await?;
            #[cfg(unix)]
            self.terminate_pid(pid).await?;
            Ok(())
        })
    }

    fn terminate_pid(&self, pid: u32) -> TerminationFuture<'_> {
        Box::pin(async move {
            #[cfg(windows)]
            {
                windows_job::force_and_release(pid).await
            }
            #[cfg(unix)]
            {
                let _ = Command::new("/bin/kill")
                    .arg("-KILL")
                    .arg(format!("-{pid}"))
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .status()
                    .await?;
                let deadline = Instant::now() + Duration::from_secs(1);
                loop {
                    let exists = Command::new("/bin/kill")
                        .arg("-0")
                        .arg(format!("-{pid}"))
                        .stdin(Stdio::null())
                        .stdout(Stdio::null())
                        .stderr(Stdio::null())
                        .status()
                        .await?
                        .success();
                    if !exists {
                        return Ok(());
                    }
                    if Instant::now() >= deadline {
                        return Err(std::io::Error::other(
                            "meeting process group remained alive",
                        ));
                    }
                    tokio::time::sleep(LIVE_PROCESS_POLL_INTERVAL).await;
                }
            }
            #[cfg(not(any(unix, windows)))]
            {
                Err(std::io::Error::other(
                    "meeting process-tree termination is unsupported",
                ))
            }
        })
    }
}

fn configure_meeting_command(command: &mut Command) {
    command.kill_on_drop(true);
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;

        command.as_std_mut().process_group(0);
    }
}

#[cfg(windows)]
type PendingMeetingControl = windows_job::PendingControl;

#[cfg(not(windows))]
struct PendingMeetingControl;

fn meeting_command(
    invocation: &FunAsrInvocation,
) -> std::io::Result<(Command, PendingMeetingControl)> {
    #[cfg(windows)]
    {
        windows_job::supervised_command(
            &invocation.program,
            &invocation.args,
            invocation.process_supervisor.as_deref(),
        )
    }
    #[cfg(not(windows))]
    {
        let mut command = Command::new(&invocation.program);
        command.args(&invocation.args);
        Ok((command, PendingMeetingControl))
    }
}

fn attach_meeting_child(pid: u32, pending: PendingMeetingControl) -> std::io::Result<()> {
    #[cfg(windows)]
    {
        windows_job::attach(pid, pending)
    }
    #[cfg(not(windows))]
    {
        let _ = (pid, pending);
        Ok(())
    }
}

struct AbortOwner<'a>(&'a AtomicBool);

impl Drop for AbortOwner<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}

pub struct LocalBackendMeetingTranscriptionPort {
    config: MeetingTranscriptionConfig,
    api_state: ApiState,
    shared: Arc<Mutex<ManagedSession>>,
    process_terminator: Arc<dyn MeetingProcessTerminator>,
    live_start_timeout: Duration,
    live_listener_exit_timeout: Duration,
    live_inspection_timeout: Duration,
    abort_in_progress: AtomicBool,
}

struct ManagedSession {
    resource: MeetingTranscriptionResource,
    started_at: Option<Instant>,
    paused_at: Option<Instant>,
    paused_duration: Duration,
    child: Option<Child>,
    output: Option<PathBuf>,
    segment_indices: HashMap<String, usize>,
    process_owner: Option<ProcessOwner>,
    transcribing_started_at: Option<Instant>,
    elapsed_offset_ms: u64,
    preserve_output_on_start_failure: bool,
    stderr_tail: Option<StderrTail>,
    generation: u64,
    stdout_failure_generation: Option<u64>,
    stdout_reader_done_generation: Option<u64>,
    admission_open: bool,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
struct ProcessOwner {
    generation: u64,
    pid: Option<u32>,
    phase: ProcessPhase,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum ProcessPhase {
    SpawnClaim,
    Running,
    UploadWait,
    StopWait,
    InterruptWait,
    SealWait,
    FinishWait,
    Inspect,
    OverflowTermination,
    FailureTermination,
    AbortTermination,
    CleanupQuarantine,
}

impl Default for ManagedSession {
    fn default() -> Self {
        Self {
            resource: MeetingTranscriptionResource::idle(),
            started_at: None,
            paused_at: None,
            paused_duration: Duration::ZERO,
            child: None,
            output: None,
            segment_indices: HashMap::new(),
            process_owner: None,
            transcribing_started_at: None,
            elapsed_offset_ms: 0,
            preserve_output_on_start_failure: false,
            stderr_tail: None,
            generation: 0,
            stdout_failure_generation: None,
            stdout_reader_done_generation: None,
            admission_open: true,
        }
    }
}

impl LocalBackendMeetingTranscriptionPort {
    pub fn new(config: MeetingTranscriptionConfig, api_state: ApiState) -> Self {
        Self::new_with_process_terminator(
            config,
            api_state,
            Arc::new(SystemMeetingProcessTerminator),
        )
    }

    pub fn new_with_process_terminator(
        config: MeetingTranscriptionConfig,
        api_state: ApiState,
        process_terminator: Arc<dyn MeetingProcessTerminator>,
    ) -> Self {
        Self::new_with_process_terminator_and_timeouts(
            config,
            api_state,
            process_terminator,
            DEFAULT_LIVE_START_TIMEOUT,
            DEFAULT_LIVE_LISTENER_EXIT_TIMEOUT,
            DEFAULT_LIVE_INSPECTION_TIMEOUT,
        )
    }

    pub fn new_with_start_timeout(
        config: MeetingTranscriptionConfig,
        api_state: ApiState,
        live_start_timeout: Duration,
    ) -> Self {
        Self::new_with_process_terminator_and_timeouts(
            config,
            api_state,
            Arc::new(SystemMeetingProcessTerminator),
            live_start_timeout,
            DEFAULT_LIVE_LISTENER_EXIT_TIMEOUT,
            DEFAULT_LIVE_INSPECTION_TIMEOUT,
        )
    }

    pub fn new_with_timeouts(
        config: MeetingTranscriptionConfig,
        api_state: ApiState,
        live_start_timeout: Duration,
        live_listener_exit_timeout: Duration,
    ) -> Self {
        Self::new_with_process_terminator_and_timeouts(
            config,
            api_state,
            Arc::new(SystemMeetingProcessTerminator),
            live_start_timeout,
            live_listener_exit_timeout,
            DEFAULT_LIVE_INSPECTION_TIMEOUT,
        )
    }

    pub fn new_with_process_terminator_and_timeouts(
        config: MeetingTranscriptionConfig,
        api_state: ApiState,
        process_terminator: Arc<dyn MeetingProcessTerminator>,
        live_start_timeout: Duration,
        live_listener_exit_timeout: Duration,
        live_inspection_timeout: Duration,
    ) -> Self {
        Self {
            config,
            api_state,
            shared: Arc::new(Mutex::new(ManagedSession::default())),
            process_terminator,
            live_start_timeout,
            live_listener_exit_timeout,
            live_inspection_timeout,
            abort_in_progress: AtomicBool::new(false),
        }
    }

    pub fn from_environment(
        root: PathBuf,
        api_state: ApiState,
        process_supervisor: Option<PathBuf>,
    ) -> Result<Self, MeetingTranscriptionError> {
        Ok(Self::new(
            MeetingTranscriptionConfig::from_environment(root, process_supervisor)?,
            api_state,
        ))
    }

    pub async fn shutdown(&self) {
        let (mut child, owner, shutdown_generation, finish_was_active) = {
            let mut shared = self.shared.lock().await;
            shared.admission_open = false;
            let finish_was_active = shared.resource.state == MeetingTranscriptionState::Stopping
                && shared
                    .process_owner
                    .is_some_and(|owner| owner.phase == ProcessPhase::FinishWait);
            let shutdown_generation = next_process_generation();
            shared.generation = shutdown_generation;
            let child = shared.child.take();
            let owner = shared.process_owner.or_else(|| {
                child.as_ref().map(|child| ProcessOwner {
                    generation: shutdown_generation,
                    pid: child.id(),
                    phase: ProcessPhase::FailureTermination,
                })
            });
            shared.process_owner = owner.map(|owner| ProcessOwner {
                generation: shutdown_generation,
                pid: owner.pid.or_else(|| child.as_ref().and_then(Child::id)),
                phase: ProcessPhase::FailureTermination,
            });
            (
                child,
                shared.process_owner,
                shutdown_generation,
                finish_was_active,
            )
        };
        let cleanup_confirmed = if let Some(child) = child.as_mut() {
            terminate_child_tree_and_reap_bounded(
                child,
                owner.and_then(|owner| owner.pid),
                self.process_terminator.as_ref(),
                PROCESS_CLEANUP_TIMEOUT,
            )
            .await
        } else if let Some(pid) = owner.and_then(|owner| owner.pid) {
            terminate_pid_bounded(
                pid,
                self.process_terminator.as_ref(),
                PROCESS_CLEANUP_TIMEOUT,
            )
            .await
        } else {
            owner.is_none()
        };
        let failed = {
            let mut shared = self.shared.lock().await;
            if cleanup_confirmed {
                clear_process_owner(&mut shared, shutdown_generation, None);
            } else {
                quarantine_process_owner(&mut shared, shutdown_generation, None);
                tracing::error!(
                    generation = shutdown_generation,
                    pid = ?owner.and_then(|owner| owner.pid),
                    "meeting shutdown process cleanup was not confirmed"
                );
            }
            if finish_was_active && shared.resource.state == MeetingTranscriptionState::Stopping {
                shared.resource.state = MeetingTranscriptionState::Failed;
                shared.resource.progress = None;
                shared.resource.recording_paths.clear();
                shared.resource.recording_available = false;
                set_transcription_failure(&mut shared.resource, Some("meeting_live_finish_failed"));
                Some(shared.resource.clone())
            } else {
                None
            }
        };
        if let Some(failed) = failed {
            publish(&self.api_state, &failed);
        }
    }

    async fn start_session(
        &self,
        request: MeetingTranscriptionStartRequest,
    ) -> Result<MeetingTranscriptionResource, MeetingTranscriptionPortError> {
        if self.abort_in_progress.load(Ordering::Acquire) {
            return Err(MeetingTranscriptionPortError::active());
        }
        let session_id = next_session_id();
        let generation = next_process_generation();
        let invocation = self
            .config
            .invocation(&session_id, &request)
            .map_err(map_port_error)?;
        fs::create_dir_all(&invocation.output)
            .map_err(|_| MeetingTranscriptionPortError::failed())?;

        let mut starting = MeetingTranscriptionResource::starting(&session_id, request.source);
        starting.input_name = request.input_path.as_ref().and_then(|path| {
            path.file_name()
                .and_then(|name| name.to_str())
                .map(ToOwned::to_owned)
        });
        if request.source == MeetingTranscriptionSource::AudioUpload {
            starting.state = MeetingTranscriptionState::Transcribing;
            starting.progress = Some(MeetingTranscriptionProgressResource {
                stage: MeetingTranscriptionStage::Validating,
                processed_ms: 0,
                total_ms: None,
                completed_segments: 0,
                total_segments: None,
                estimated_remaining_ms: None,
            });
        }
        {
            let mut shared = self.shared.lock().await;
            if !shared.admission_open
                || self.abort_in_progress.load(Ordering::Acquire)
                || active_state(shared.resource.state)
                || shared.child.is_some()
                || shared.process_owner.is_some()
            {
                return Err(MeetingTranscriptionPortError::active());
            }
            shared.resource = starting.clone();
            shared.started_at =
                (request.source == MeetingTranscriptionSource::AudioUpload).then(Instant::now);
            shared.paused_at = None;
            shared.paused_duration = Duration::ZERO;
            shared.output = Some(invocation.output.clone());
            shared.segment_indices.clear();
            shared.process_owner = Some(ProcessOwner {
                generation,
                pid: None,
                phase: ProcessPhase::SpawnClaim,
            });
            shared.transcribing_started_at =
                (request.source == MeetingTranscriptionSource::AudioUpload).then(Instant::now);
            shared.elapsed_offset_ms = 0;
            shared.preserve_output_on_start_failure = false;
            shared.generation = generation;
            shared.stdout_failure_generation = None;
            shared.stdout_reader_done_generation = None;
        }
        publish(&self.api_state, &starting);

        let audio_upload = request.source == MeetingTranscriptionSource::AudioUpload;
        let (mut command, pending_control) = match meeting_command(&invocation) {
            Ok(command) => command,
            Err(_) => {
                self.fail(&session_id, generation, "meeting_funasr_spawn_failed")
                    .await;
                return Err(MeetingTranscriptionPortError::unavailable());
            }
        };
        command.stdout(Stdio::piped()).stderr(Stdio::piped());
        configure_meeting_command(&mut command);
        if !audio_upload {
            command.stdin(Stdio::piped());
        }
        let mut child = match command.spawn() {
            Ok(child) => child,
            Err(_) => {
                let failed = self
                    .fail(&session_id, generation, "meeting_funasr_spawn_failed")
                    .await;
                return Err(if failed {
                    MeetingTranscriptionPortError::failed()
                } else {
                    MeetingTranscriptionPortError::active()
                });
            }
        };
        let Some(child_pid) = child.id() else {
            let _ = child.kill().await;
            self.fail(&session_id, generation, "meeting_funasr_spawn_failed")
                .await;
            return Err(MeetingTranscriptionPortError::failed());
        };
        if attach_meeting_child(child_pid, pending_control).is_err() {
            let _ = child.kill().await;
            self.fail(&session_id, generation, "meeting_funasr_spawn_failed")
                .await;
            return Err(MeetingTranscriptionPortError::failed());
        }
        let Some(stdout) = child.stdout.take() else {
            let _ = self.process_terminator.terminate_child(&mut child).await;
            self.fail(&session_id, generation, "meeting_funasr_spawn_failed")
                .await;
            return Err(MeetingTranscriptionPortError::failed());
        };
        let Some(stderr) = child.stderr.take() else {
            let _ = self.process_terminator.terminate_child(&mut child).await;
            self.fail(&session_id, generation, "meeting_funasr_spawn_failed")
                .await;
            return Err(MeetingTranscriptionPortError::failed());
        };
        let stderr_tail = new_stderr_tail();
        spawn_stderr_reader(stderr, Arc::clone(&stderr_tail));
        let mut spawned_child = Some(child);
        {
            let mut shared = self.shared.lock().await;
            if !shared.admission_open || shared.generation != generation {
                drop(shared);
                if let Some(child) = spawned_child.as_mut() {
                    let _ = self.process_terminator.terminate_child(child).await;
                }
                let mut shared = self.shared.lock().await;
                clear_process_owner(&mut shared, generation, None);
                return Err(MeetingTranscriptionPortError::active());
            }
            shared.stderr_tail = Some(Arc::clone(&stderr_tail));
            if !audio_upload {
                shared.child = spawned_child.take();
            }
            shared.process_owner = Some(ProcessOwner {
                generation,
                pid: Some(child_pid),
                phase: if audio_upload {
                    ProcessPhase::UploadWait
                } else {
                    ProcessPhase::Running
                },
            });
        }
        let active = self.current().await;
        if audio_upload {
            publish(&self.api_state, &active);
        }
        spawn_stdout_reader(
            stdout,
            Arc::clone(&self.shared),
            self.api_state.clone(),
            Arc::clone(&self.process_terminator),
            session_id,
            generation,
            invocation.stdout_line_limit,
        );
        if audio_upload {
            spawn_upload_waiter(
                spawned_child.expect("audio upload child remains owned by waiter"),
                invocation.output,
                Arc::clone(&self.shared),
                self.api_state.clone(),
                Arc::clone(&self.process_terminator),
                active.session_id.clone().unwrap_or_default(),
                generation,
            );
            return Ok(active);
        }
        spawn_live_process_watcher(
            Arc::clone(&self.shared),
            self.api_state.clone(),
            Arc::clone(&self.process_terminator),
            active.session_id.clone().unwrap_or_default(),
            generation,
            invocation.output,
            self.live_start_timeout,
        );
        self.wait_for_live_start(&active.session_id.unwrap_or_default(), generation)
            .await
    }

    async fn wait_for_live_start(
        &self,
        session_id: &str,
        generation: u64,
    ) -> Result<MeetingTranscriptionResource, MeetingTranscriptionPortError> {
        loop {
            let resource = {
                let shared = self.shared.lock().await;
                if shared.resource.session_id.as_deref() != Some(session_id)
                    || shared.generation != generation
                {
                    return Err(MeetingTranscriptionPortError::active());
                }
                shared.resource.clone()
            };
            match resource.state {
                MeetingTranscriptionState::Recording => return Ok(resource),
                MeetingTranscriptionState::Failed | MeetingTranscriptionState::Aborted => {
                    return Err(MeetingTranscriptionPortError::failed());
                }
                MeetingTranscriptionState::Starting => {
                    tokio::time::sleep(LIVE_PROCESS_POLL_INTERVAL).await;
                }
                _ => return Err(MeetingTranscriptionPortError::failed()),
            }
        }
    }

    async fn stop_session(
        &self,
    ) -> Result<MeetingTranscriptionResource, MeetingTranscriptionPortError> {
        if self.abort_in_progress.load(Ordering::Acquire) {
            return Err(MeetingTranscriptionPortError::active());
        }
        let (mut child, output, session_id, generation) = {
            let mut shared = self.shared.lock().await;
            if self.abort_in_progress.load(Ordering::Acquire) {
                return Err(MeetingTranscriptionPortError::active());
            }
            let pid = shared
                .child
                .as_ref()
                .and_then(Child::id)
                .ok_or_else(MeetingTranscriptionPortError::invalid_request)?;
            let output = shared
                .output
                .clone()
                .ok_or_else(MeetingTranscriptionPortError::failed)?;
            let session_id = shared
                .resource
                .session_id
                .clone()
                .ok_or_else(MeetingTranscriptionPortError::failed)?;
            shared.resource.state = MeetingTranscriptionState::Stopping;
            shared.process_owner = Some(ProcessOwner {
                generation: shared.generation,
                pid: Some(pid),
                phase: ProcessPhase::StopWait,
            });
            let child = shared
                .child
                .take()
                .ok_or_else(MeetingTranscriptionPortError::invalid_request)?;
            finish_pause(&mut shared);
            update_elapsed(&mut shared);
            (child, output, session_id, shared.generation)
        };
        publish(&self.api_state, &self.current().await);

        let stop_result = async {
            let mut stdin = child
                .stdin
                .take()
                .ok_or_else(|| std::io::Error::other("meeting control stdin unavailable"))?;
            stdin
                .write_all(b"{\"schema\":1,\"command\":\"stop\"}\n")
                .await?;
            stdin.shutdown().await
        }
        .await;
        if stop_result.is_err() {
            let _ = self.process_terminator.terminate_child(&mut child).await;
            self.fail(&session_id, generation, "meeting_transcription_stop_failed")
                .await;
            return Err(MeetingTranscriptionPortError::failed());
        }
        spawn_live_waiter(
            child,
            output,
            Arc::clone(&self.shared),
            self.api_state.clone(),
            Arc::clone(&self.process_terminator),
            session_id,
            generation,
        );
        Ok(self.current().await)
    }

    async fn set_paused(
        &self,
        pause: bool,
    ) -> Result<MeetingTranscriptionResource, MeetingTranscriptionPortError> {
        let resource = {
            let mut shared = self.shared.lock().await;
            let expected = if pause {
                MeetingTranscriptionState::Recording
            } else {
                MeetingTranscriptionState::Paused
            };
            if shared.resource.state != expected {
                return Err(MeetingTranscriptionPortError::invalid_request());
            }
            let child = shared
                .child
                .as_mut()
                .ok_or_else(MeetingTranscriptionPortError::invalid_request)?;
            let stdin = child
                .stdin
                .as_mut()
                .ok_or_else(MeetingTranscriptionPortError::invalid_request)?;
            let command = if pause {
                b"{\"schema\":1,\"command\":\"pause\"}\n".as_slice()
            } else {
                b"{\"schema\":1,\"command\":\"resume\"}\n".as_slice()
            };
            stdin
                .write_all(command)
                .await
                .map_err(|_| MeetingTranscriptionPortError::failed())?;
            stdin
                .flush()
                .await
                .map_err(|_| MeetingTranscriptionPortError::failed())?;
            if pause {
                update_elapsed(&mut shared);
                shared.paused_at = Some(Instant::now());
                shared.resource.state = MeetingTranscriptionState::Paused;
            } else {
                finish_pause(&mut shared);
                shared.resource.state = MeetingTranscriptionState::Recording;
            }
            shared.resource.clone()
        };
        publish(&self.api_state, &resource);
        Ok(resource)
    }

    async fn abort_session(
        &self,
    ) -> Result<MeetingTranscriptionResource, MeetingTranscriptionPortError> {
        self.abort_in_progress
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .map_err(|_| MeetingTranscriptionPortError::active())?;
        let _abort_owner = AbortOwner(&self.abort_in_progress);
        let (mut child, pid, output, session_id, generation, transcribing, preserve_recording) = {
            let mut shared = self.shared.lock().await;
            if !shared.admission_open {
                return Err(MeetingTranscriptionPortError::active());
            }
            let output = shared
                .output
                .clone()
                .ok_or_else(MeetingTranscriptionPortError::failed)?;
            let session_id = shared
                .resource
                .session_id
                .clone()
                .ok_or_else(MeetingTranscriptionPortError::failed)?;
            let generation = shared.generation;
            let transcribing = shared.resource.state == MeetingTranscriptionState::Transcribing;
            let preserve_recording = transcribing
                && shared.resource.source != Some(MeetingTranscriptionSource::AudioUpload);
            let child = if transcribing {
                None
            } else {
                Some(
                    shared
                        .child
                        .take()
                        .ok_or_else(MeetingTranscriptionPortError::invalid_request)?,
                )
            };
            let pid = child
                .as_ref()
                .and_then(Child::id)
                .or_else(|| shared.process_owner.and_then(|owner| owner.pid))
                .ok_or_else(MeetingTranscriptionPortError::invalid_request)?;
            shared.process_owner = Some(ProcessOwner {
                generation,
                pid: Some(pid),
                phase: ProcessPhase::AbortTermination,
            });
            (
                child,
                pid,
                output,
                session_id,
                generation,
                transcribing,
                preserve_recording,
            )
        };

        let termination = if let Some(child) = child.as_mut() {
            matches!(
                tokio::time::timeout(
                    Duration::from_secs(10),
                    self.process_terminator.terminate_child(child),
                )
                .await,
                Ok(Ok(()))
            )
        } else {
            matches!(
                tokio::time::timeout(
                    Duration::from_secs(10),
                    self.process_terminator.terminate_pid(pid),
                )
                .await,
                Ok(Ok(()))
            )
        };

        let resource = {
            let mut shared = self.shared.lock().await;
            if shared.generation != generation {
                clear_process_owner(&mut shared, generation, Some(pid));
                return Err(MeetingTranscriptionPortError::active());
            }
            if !termination {
                let child_is_running = child
                    .as_mut()
                    .is_some_and(|child| matches!(child.try_wait(), Ok(None)));
                if child_is_running {
                    shared.child = child.take();
                }
                shared.process_owner = Some(ProcessOwner {
                    generation,
                    pid: Some(pid),
                    phase: if transcribing {
                        ProcessPhase::FinishWait
                    } else {
                        ProcessPhase::Running
                    },
                });
                return Err(MeetingTranscriptionPortError::failed());
            }
            clear_process_owner(&mut shared, generation, Some(pid));
            shared.resource.state = MeetingTranscriptionState::Aborted;
            if !preserve_recording {
                shared.resource.segments.clear();
            }
            shared.resource.transcript_path = None;
            shared.resource.progress = None;
            shared.resource.recording_available = preserve_recording;
            shared.resource.recording_paths = if preserve_recording {
                recording_paths(&output)
            } else {
                Vec::new()
            };
            set_transcription_failure(
                &mut shared.resource,
                transcribing.then_some("meeting_transcription_cancelled"),
            );
            shared.transcribing_started_at = None;
            update_elapsed(&mut shared);
            shared.resource.clone()
        };

        if !preserve_recording {
            let _ = fs::remove_dir_all(output);
        }
        debug_assert_eq!(resource.session_id.as_deref(), Some(session_id.as_str()));
        publish(&self.api_state, &resource);
        Ok(resource)
    }

    async fn current(&self) -> MeetingTranscriptionResource {
        let mut shared = self.shared.lock().await;
        update_elapsed(&mut shared);
        shared.resource.clone()
    }

    async fn fail(&self, session_id: &str, generation: u64, code: &str) -> bool {
        let failed = {
            let mut shared = self.shared.lock().await;
            if shared.resource.session_id.as_deref() != Some(session_id)
                || shared.generation != generation
            {
                clear_process_owner(&mut shared, generation, None);
                return false;
            }
            if shared.stdout_failure_generation == Some(generation) {
                return false;
            }
            shared.child = None;
            clear_process_owner(&mut shared, generation, None);
            shared.resource.state = MeetingTranscriptionState::Failed;
            set_transcription_failure(&mut shared.resource, Some(code));
            shared.resource.recording_paths = shared
                .output
                .as_deref()
                .map(recording_paths)
                .unwrap_or_default();
            shared.resource.recording_available = !shared.resource.recording_paths.is_empty();
            update_elapsed(&mut shared);
            shared.resource.clone()
        };
        publish(&self.api_state, &failed);
        true
    }
}

impl MeetingTranscriptionPort for LocalBackendMeetingTranscriptionPort {
    fn status(&self) -> MeetingTranscriptionPortFuture<'_, MeetingTranscriptionResource> {
        Box::pin(async move { Ok(self.current().await) })
    }

    fn start(
        &self,
        request: MeetingTranscriptionStartRequest,
    ) -> MeetingTranscriptionPortFuture<'_, MeetingTranscriptionResource> {
        Box::pin(async move { self.start_session(request).await })
    }

    fn stop(&self) -> MeetingTranscriptionPortFuture<'_, MeetingTranscriptionResource> {
        Box::pin(async move { self.stop_session().await })
    }

    fn seal_live(&self) -> MeetingTranscriptionPortFuture<'_, MeetingTranscriptionResource> {
        Box::pin(async move { self.seal_live_session().await })
    }

    fn inspect_live(
        &self,
        session_id: &str,
    ) -> MeetingTranscriptionPortFuture<'_, MeetingTranscriptionInspectionResource> {
        let session_id = session_id.to_owned();
        Box::pin(async move { self.inspect_live_session(&session_id).await })
    }

    fn continue_live(
        &self,
        request: MeetingTranscriptionContinueRequest,
    ) -> MeetingTranscriptionPortFuture<'_, MeetingTranscriptionResource> {
        Box::pin(async move { self.continue_live_session(request).await })
    }

    fn interrupt_live(&self) -> MeetingTranscriptionPortFuture<'_, MeetingTranscriptionResource> {
        Box::pin(async move { self.interrupt_live_session().await })
    }

    fn finalize_live(
        &self,
        request: MeetingTranscriptionContinueRequest,
    ) -> MeetingTranscriptionPortFuture<'_, MeetingTranscriptionResource> {
        Box::pin(async move { self.finalize_interrupted_live_session(request).await })
    }

    fn cleanup_live(&self, session_id: &str) -> MeetingTranscriptionPortFuture<'_, ()> {
        let session_id = session_id.to_owned();
        Box::pin(async move { self.cleanup_live_session(&session_id).await })
    }

    fn pause(&self) -> MeetingTranscriptionPortFuture<'_, MeetingTranscriptionResource> {
        Box::pin(async move { self.set_paused(true).await })
    }

    fn resume(&self) -> MeetingTranscriptionPortFuture<'_, MeetingTranscriptionResource> {
        Box::pin(async move { self.set_paused(false).await })
    }

    fn abort(&self) -> MeetingTranscriptionPortFuture<'_, MeetingTranscriptionResource> {
        Box::pin(async move { self.abort_session().await })
    }
}

#[derive(Debug, Error)]
pub enum MeetingTranscriptionError {
    #[error("meeting transcription configuration is invalid")]
    Configuration(&'static str),
    #[error("meeting transcription storage is unavailable")]
    Storage,
    #[error("meeting audio input is invalid")]
    AudioInput,
    #[error("meeting session id is invalid")]
    InvalidSession,
    #[error("meeting transcript is invalid")]
    InvalidTranscript,
    #[error("meeting live finish failed")]
    LiveFinish,
    #[error("meeting transcription stdout line is too large")]
    StdoutLineTooLarge,
}

impl MeetingTranscriptionError {
    pub const fn code(&self) -> &'static str {
        match self {
            Self::Configuration(code) => code,
            Self::Storage => "meeting_transcription_storage_unavailable",
            Self::AudioInput => "meeting_audio_input_invalid",
            Self::InvalidSession => "meeting_transcription_session_invalid",
            Self::InvalidTranscript => "meeting_transcript_invalid",
            Self::LiveFinish => "meeting_live_finish_failed",
            Self::StdoutLineTooLarge => STDOUT_LINE_TOO_LARGE,
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum BoundedLineRead {
    Eof,
    Line,
}

#[derive(Debug)]
enum BoundedLineError {
    Io,
    TooLarge,
}

async fn read_bounded_line<R: AsyncBufRead + Unpin>(
    reader: &mut R,
    line: &mut Vec<u8>,
    limit: usize,
) -> Result<BoundedLineRead, BoundedLineError> {
    line.clear();
    loop {
        let available = reader.fill_buf().await.map_err(|_| BoundedLineError::Io)?;
        if available.is_empty() {
            if line.is_empty() {
                return Ok(BoundedLineRead::Eof);
            }
            if line.len() > limit {
                return Err(BoundedLineError::TooLarge);
            }
            return Ok(BoundedLineRead::Line);
        }

        let newline = available.iter().position(|byte| *byte == b'\n');
        let consumed = newline.map_or(available.len(), |index| index + 1);
        let content_bytes = consumed.saturating_sub(usize::from(newline.is_some()));
        let trailing_cr = newline.is_some()
            && if content_bytes == 0 {
                line.last() == Some(&b'\r')
            } else {
                available.get(content_bytes - 1) == Some(&b'\r')
            };
        let buffered_bytes = line.len().saturating_add(content_bytes);
        let payload_bytes = buffered_bytes.saturating_sub(usize::from(trailing_cr));
        let pending_cr = newline.is_none()
            && buffered_bytes == limit.saturating_add(1)
            && available.last() == Some(&b'\r');
        if payload_bytes > limit && !pending_cr {
            return Err(BoundedLineError::TooLarge);
        }
        line.extend_from_slice(&available[..content_bytes]);
        reader.consume(consumed);
        if newline.is_some() {
            if line.last() == Some(&b'\r') {
                line.pop();
            }
            return Ok(BoundedLineRead::Line);
        }
    }
}

async fn read_bounded_stdout_to_end<R: AsyncBufRead + Unpin>(
    reader: &mut R,
    line_limit: usize,
) -> Result<Vec<u8>, MeetingTranscriptionError> {
    let mut stdout = Vec::new();
    let mut line = Vec::new();
    loop {
        match read_bounded_line(reader, &mut line, line_limit).await {
            Ok(BoundedLineRead::Eof) => return Ok(stdout),
            Ok(BoundedLineRead::Line) => {
                stdout.extend_from_slice(&line);
                stdout.push(b'\n');
            }
            Err(BoundedLineError::TooLarge) => {
                return Err(MeetingTranscriptionError::StdoutLineTooLarge);
            }
            Err(BoundedLineError::Io) => return Err(MeetingTranscriptionError::LiveFinish),
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum ParsedMeetingStreamEvent {
    Ready,
    Partial {
        text: String,
        speaker: Option<String>,
    },
    Final {
        segment_id: String,
        segment: MeetingTranscriptSegmentResource,
    },
    SpeakerUpdate(HashMap<String, String>),
    SpeakerCommit,
    Progress(MeetingTranscriptionProgressResource),
    CaptureStopped,
    Completed,
    Error(String),
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
#[allow(dead_code)] // Strictly declares accepted JSONL envelope fields even when state uses only a subset.
struct FunAsrStreamEvent {
    #[serde(alias = "type")]
    kind: String,
    #[serde(default)]
    protocol_version: Option<u64>,
    #[serde(default)]
    id: Option<String>,
    #[serde(default)]
    text: Option<String>,
    #[serde(default)]
    start_ms: Option<u64>,
    #[serde(default)]
    end_ms: Option<u64>,
    #[serde(default)]
    speaker: Option<String>,
    #[serde(default)]
    segment_id: Option<String>,
    #[serde(default)]
    assignments: Option<HashMap<String, String>>,
    #[serde(default)]
    window_id: Option<String>,
    #[serde(default)]
    committed_through_ms: Option<u64>,
    #[serde(default)]
    stage: Option<MeetingTranscriptionStage>,
    #[serde(default)]
    processed_ms: Option<u64>,
    #[serde(default)]
    total_ms: Option<u64>,
    #[serde(default)]
    completed_segments: Option<u64>,
    #[serde(default)]
    total_segments: Option<u64>,
    #[serde(default)]
    complete: Option<bool>,
    #[serde(default)]
    finalizing: Option<bool>,
    #[serde(default)]
    recording_microphone: Option<String>,
    #[serde(default)]
    recording_system: Option<String>,
    #[serde(default)]
    source: Option<String>,
    #[serde(default)]
    audio_ms: Option<u64>,
    #[serde(default)]
    segments: Option<u64>,
    #[serde(default)]
    output_directory: Option<String>,
    #[serde(default)]
    code: Option<String>,
    #[serde(default)]
    retryable: Option<bool>,
}

pub fn parse_stream_event(line: &[u8]) -> Option<ParsedMeetingStreamEvent> {
    let event: FunAsrStreamEvent = serde_json::from_slice(line).ok()?;
    match event.kind.as_str() {
        "ready" if event.text.is_none() && event.start_ms.is_none() && event.end_ms.is_none() => {
            Some(ParsedMeetingStreamEvent::Ready)
        }
        "partial" if event.start_ms.is_none() && event.end_ms.is_none() => {
            let text = event.text?.trim().to_owned();
            if text.is_empty() {
                return None;
            }
            let speaker = match event.speaker {
                Some(speaker) if valid_speaker(&speaker) => Some(speaker),
                Some(_) => return None,
                None => None,
            };
            Some(ParsedMeetingStreamEvent::Partial { text, speaker })
        }
        "final" => {
            let text = event.text?.trim().to_owned();
            if text.is_empty() {
                return None;
            }
            let start_ms = event.start_ms?;
            let end_ms = event.end_ms?;
            if end_ms < start_ms {
                return None;
            }
            let segment_id = event
                .segment_id
                .unwrap_or_else(|| format!("legacy-{start_ms}-{end_ms}"));
            if segment_id.is_empty() {
                return None;
            }
            Some(ParsedMeetingStreamEvent::Final {
                segment_id,
                segment: MeetingTranscriptSegmentResource {
                    start_ms,
                    end_ms: Some(end_ms),
                    speaker: event.speaker,
                    text,
                },
            })
        }
        "speaker.update" if event.window_id.is_some() => {
            let assignments = event.assignments?;
            if assignments.is_empty()
                || assignments
                    .iter()
                    .any(|(segment, speaker)| segment.is_empty() || !valid_speaker(speaker))
            {
                return None;
            }
            Some(ParsedMeetingStreamEvent::SpeakerUpdate(assignments))
        }
        "speaker.commit" if event.window_id.is_some() && event.committed_through_ms.is_some() => {
            Some(ParsedMeetingStreamEvent::SpeakerCommit)
        }
        "progress" => {
            let progress = MeetingTranscriptionProgressResource {
                stage: event.stage?,
                processed_ms: event.processed_ms?,
                total_ms: event.total_ms,
                completed_segments: event.completed_segments?,
                total_segments: event.total_segments,
                estimated_remaining_ms: None,
            };
            if progress
                .total_ms
                .is_some_and(|total| progress.processed_ms > total)
                || progress
                    .total_segments
                    .is_some_and(|total| progress.completed_segments > total)
            {
                return None;
            }
            Some(ParsedMeetingStreamEvent::Progress(progress))
        }
        "capture.stopped" if event.complete == Some(false) && event.finalizing == Some(true) => {
            Some(ParsedMeetingStreamEvent::CaptureStopped)
        }
        "completed" | "file.completed" if event.complete == Some(true) => {
            Some(ParsedMeetingStreamEvent::Completed)
        }
        "error" => Some(ParsedMeetingStreamEvent::Error(event.code?)),
        _ => None,
    }
}

pub fn read_final_transcript(
    output: &Path,
) -> Result<FinalMeetingTranscript, MeetingTranscriptionError> {
    let bytes = fs::read(output.join("transcript.json"))
        .map_err(|_| MeetingTranscriptionError::InvalidTranscript)?;
    let transcript: FunAsrTranscript =
        serde_json::from_slice(&bytes).map_err(|_| MeetingTranscriptionError::InvalidTranscript)?;
    if !transcript.complete {
        return Err(MeetingTranscriptionError::InvalidTranscript);
    }
    let mut transcript_segments = transcript.segments;
    transcript_segments.retain(|segment| !segment.text.trim().is_empty());
    let mut previous_start = 0_u64;
    for (index, segment) in transcript_segments.iter().enumerate() {
        let start_ms = u64::try_from(segment.start_ms)
            .map_err(|_| MeetingTranscriptionError::InvalidTranscript)?;
        let end_ms = u64::try_from(segment.end_ms)
            .map_err(|_| MeetingTranscriptionError::InvalidTranscript)?;
        if (index != 0 && start_ms < previous_start)
            || end_ms < start_ms
            || (!segment.speaker.is_empty() && !valid_speaker(&segment.speaker))
        {
            return Err(MeetingTranscriptionError::InvalidTranscript);
        }
        previous_start = start_ms;
    }

    let labelled = transcript_segments
        .iter()
        .enumerate()
        .filter(|(_, segment)| valid_speaker(&segment.speaker))
        .map(|(index, segment)| (index, segment.speaker.clone()))
        .collect::<Vec<_>>();
    for index in 0..transcript_segments.len() {
        if !transcript_segments[index].speaker.is_empty() {
            continue;
        }
        transcript_segments[index].speaker = labelled
            .iter()
            .min_by_key(|(candidate, _)| {
                let gap = if *candidate < index {
                    transcript_segments[index]
                        .start_ms
                        .saturating_sub(transcript_segments[*candidate].end_ms)
                } else {
                    transcript_segments[*candidate]
                        .start_ms
                        .saturating_sub(transcript_segments[index].end_ms)
                };
                (gap, usize::from(*candidate > index))
            })
            .map(|(_, speaker)| speaker.clone())
            .unwrap_or_else(|| "SPK0".to_owned());
    }

    let mut segments = Vec::with_capacity(transcript_segments.len());
    for segment in transcript_segments {
        let start_ms = u64::try_from(segment.start_ms)
            .map_err(|_| MeetingTranscriptionError::InvalidTranscript)?;
        let end_ms = u64::try_from(segment.end_ms)
            .map_err(|_| MeetingTranscriptionError::InvalidTranscript)?;
        let text = normalize_text_spacing(&segment.text);
        segments.push(MeetingTranscriptSegmentResource {
            start_ms,
            end_ms: Some(end_ms),
            speaker: Some(segment.speaker),
            text,
        });
    }
    normalize_finalized_segments(&mut segments);

    let mut markdown = String::new();
    for segment in &segments {
        let end_ms = segment
            .end_ms
            .ok_or(MeetingTranscriptionError::InvalidTranscript)?;
        let speaker = segment
            .speaker
            .as_deref()
            .ok_or(MeetingTranscriptionError::InvalidTranscript)?;
        markdown.push_str(&format!(
            "[{} - {}] {} {}\n",
            format_timestamp(segment.start_ms),
            format_timestamp(end_ms),
            speaker,
            segment.text
        ));
    }
    let path = output.join("agent-transcript.md");
    let temporary = output.join("agent-transcript.md.tmp");
    fs::write(&temporary, markdown.as_bytes()).map_err(|_| MeetingTranscriptionError::Storage)?;
    fs::rename(&temporary, &path).map_err(|_| MeetingTranscriptionError::Storage)?;
    Ok(FinalMeetingTranscript {
        path,
        markdown,
        segments,
    })
}

/// A non-zero exit means the run itself failed -- the transcript may well be valid but stranded
/// where nobody will read it, so reporting it as an invalid transcript sends the reader looking in
/// the wrong place.
fn transcription_failure_code(
    process_succeeded: bool,
    error: &MeetingTranscriptionError,
) -> &'static str {
    if process_succeeded {
        error.code()
    } else {
        "meeting_funasr_exit_failed"
    }
}

pub fn read_final_transcript_after_exit(
    output: &Path,
    process_succeeded: bool,
) -> Result<FinalMeetingTranscript, MeetingTranscriptionError> {
    let transcript = read_final_transcript(output);
    match (process_succeeded, transcript) {
        (_, Ok(transcript)) => Ok(transcript),
        (true, Err(error)) => Err(error),
        (false, Err(_)) => Err(MeetingTranscriptionError::InvalidTranscript),
    }
}

#[cfg(all(test, windows))]
mod windows_process_terminator_tests {
    use super::*;
    use std::time::Duration;

    #[tokio::test]
    async fn rejects_an_unsupervised_process_by_pid() {
        let mut child = Command::new("powershell.exe")
            .args(["-NoProfile", "-Command", "Start-Sleep -Seconds 60"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("spawn test process");
        let pid = child.id().expect("test process pid");

        let termination = SystemMeetingProcessTerminator.terminate_pid(pid).await;
        assert!(
            termination.is_err(),
            "an unowned PID must not bypass the process supervisor"
        );
        child.kill().await.expect("clean up test process");
        tokio::time::timeout(Duration::from_secs(5), child.wait())
            .await
            .expect("cleaned-up process should exit")
            .expect("wait for cleaned-up process");
    }
}

#[derive(Deserialize)]
struct FunAsrTranscript {
    complete: bool,
    segments: Vec<FunAsrSegment>,
}

#[derive(Deserialize)]
struct FunAsrSegment {
    start_ms: i64,
    end_ms: i64,
    text: String,
    speaker: String,
}

const SHORT_FILLER_MAX_MS: u64 = 1_500;
const SHORT_FILLERS: &[&str] = &["嗯", "呃", "啊", "哦", "呢", "对", "对吧", "好"];

fn normalize_finalized_segments(segments: &mut Vec<MeetingTranscriptSegmentResource>) {
    for index in 1..segments.len().saturating_sub(1) {
        let Some(end_ms) = segments[index].end_ms else {
            continue;
        };
        let enclosed_speaker = segments[index - 1]
            .speaker
            .clone()
            .filter(|left| Some(left.as_str()) == segments[index + 1].speaker.as_deref());
        let content = segments[index]
            .text
            .trim_matches(is_boundary_punctuation)
            .trim();
        if enclosed_speaker.is_some()
            && end_ms.saturating_sub(segments[index].start_ms) <= SHORT_FILLER_MAX_MS
            && SHORT_FILLERS.contains(&content)
        {
            segments[index].speaker = enclosed_speaker;
        }
    }

    for segment in segments {
        segment.text = normalized_segment_text(&segment.text);
    }
}

fn normalize_text_spacing(value: &str) -> String {
    let collapsed = value.split_whitespace().collect::<Vec<_>>().join(" ");
    let mut normalized = String::with_capacity(collapsed.len());
    for character in collapsed.chars() {
        if is_boundary_punctuation(character) {
            while normalized.ends_with(char::is_whitespace) {
                normalized.pop();
            }
        }
        normalized.push(character);
    }
    normalized
}

fn normalized_segment_text(value: &str) -> String {
    let normalized = normalize_text_spacing(value);
    let trimmed = normalized.trim();
    let without_orphan = trimmed
        .trim_start_matches(is_boundary_punctuation)
        .trim_start();
    if without_orphan.is_empty() {
        trimmed.to_owned()
    } else {
        without_orphan.to_owned()
    }
}

fn is_boundary_punctuation(character: char) -> bool {
    matches!(
        character,
        '，' | '。' | '！' | '？' | '；' | '：' | '、' | ',' | '.' | '!' | '?' | ';' | ':'
    )
}

fn canonical_regular_file(
    path: PathBuf,
    code: &'static str,
) -> Result<PathBuf, MeetingTranscriptionError> {
    if !path.is_absolute() || !path.is_file() {
        return Err(MeetingTranscriptionError::Configuration(code));
    }
    path.canonicalize()
        .map_err(|_| MeetingTranscriptionError::Configuration(code))
}

fn utf8(path: &Path) -> Result<String, MeetingTranscriptionError> {
    path.to_str()
        .map(ToOwned::to_owned)
        .ok_or(MeetingTranscriptionError::InvalidSession)
}

fn valid_session_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 80
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
}

fn valid_speaker(value: &str) -> bool {
    let value = value
        .strip_prefix("MIC-")
        .or_else(|| value.strip_prefix("SYS-"))
        .unwrap_or(value);
    value.strip_prefix("SPK").is_some_and(|suffix| {
        !suffix.is_empty() && suffix.bytes().all(|byte| byte.is_ascii_digit())
    })
}

fn format_timestamp(value: u64) -> String {
    let hours = value / 3_600_000;
    let minutes = value % 3_600_000 / 60_000;
    let seconds = value % 60_000 / 1000;
    let milliseconds = value % 1000;
    format!("{hours:02}:{minutes:02}:{seconds:02}.{milliseconds:03}")
}

fn active_state(state: MeetingTranscriptionState) -> bool {
    matches!(
        state,
        MeetingTranscriptionState::Starting
            | MeetingTranscriptionState::Recording
            | MeetingTranscriptionState::Paused
            | MeetingTranscriptionState::Stopping
            | MeetingTranscriptionState::Transcribing
    )
}

fn generation_can_apply(current: &ManagedSession, session_id: &str, generation: u64) -> bool {
    current.admission_open
        && current.resource.session_id.as_deref() == Some(session_id)
        && current.generation == generation
}

fn estimate_remaining(
    current: &ManagedSession,
    progress: &MeetingTranscriptionProgressResource,
) -> Option<u64> {
    let total_ms = progress.total_ms?;
    let started_at = current.transcribing_started_at?;
    if progress.stage != MeetingTranscriptionStage::Transcribing
        || progress.completed_segments < 2
        || progress.processed_ms == 0
        || started_at.elapsed() < std::time::Duration::from_secs(5)
    {
        return None;
    }
    let remaining_audio_ms = total_ms.saturating_sub(progress.processed_ms);
    let elapsed_ms = started_at.elapsed().as_millis() as f64;
    let rate = elapsed_ms / progress.processed_ms.max(1) as f64;
    let estimate = (remaining_audio_ms as f64 * rate).round() as u64;
    Some(estimate.min(7 * 24 * 60 * 60 * 1000))
}

fn update_elapsed(shared: &mut ManagedSession) {
    if let Some(started_at) = shared.started_at {
        let endpoint = shared.paused_at.unwrap_or_else(Instant::now);
        let elapsed = endpoint
            .saturating_duration_since(started_at)
            .saturating_sub(shared.paused_duration);
        shared.resource.elapsed_ms = shared
            .elapsed_offset_ms
            .saturating_add(u64::try_from(elapsed.as_millis()).unwrap_or(u64::MAX));
    }
}

fn finish_pause(shared: &mut ManagedSession) {
    if let Some(paused_at) = shared.paused_at.take() {
        shared.paused_duration = shared.paused_duration.saturating_add(paused_at.elapsed());
    }
}

fn publish(state: &ApiState, resource: &MeetingTranscriptionResource) {
    state.publish_event(
        "meetingTranscription.updated",
        serde_json::to_value(resource).unwrap_or_else(|_| serde_json::json!({})),
    );
}

fn set_transcription_failure(resource: &mut MeetingTranscriptionResource, code: Option<&str>) {
    resource.error_code = code.map(str::to_owned);
    resource.failure = code.map(transcription_failure_snapshot);
}

fn transcription_failure_snapshot(code: &str) -> FailureSnapshotResource {
    transcription_failure_snapshot_at(code, current_time_ms())
}

fn transcription_failure_snapshot_at(code: &str, occurred_at_ms: i64) -> FailureSnapshotResource {
    let (message, action) = match code {
        "meeting_funasr_start_failed" | "meeting_funasr_start_timeout" => (
            "The meeting transcription process could not start.",
            "Check the transcription runtime and retry.",
        ),
        "meeting_funasr_exit_failed" | "meeting_funasr_process_failed" => (
            "The meeting transcription process stopped unexpectedly.",
            "Review the retained recording and retry transcription.",
        ),
        "meeting_transcript_invalid" => (
            "The meeting transcript output was invalid.",
            "Retry transcription from the retained recording.",
        ),
        "meeting_transcription_storage_unavailable" => (
            "Meeting transcription storage is unavailable.",
            "Check available disk space and retry.",
        ),
        "meeting_transcription_cancelled" => (
            "Meeting transcription was cancelled.",
            "Start transcription again when ready.",
        ),
        _ => (
            "Meeting transcription failed.",
            "Review the transcription status and retry when safe.",
        ),
    };
    FailureSnapshotResource {
        code: code.to_owned(),
        message: message.to_owned(),
        action: Some(action.to_owned()),
        occurred_at_ms,
        diagnostic: None,
    }
}

fn current_time_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .ok()
        .and_then(|duration| i64::try_from(duration.as_millis()).ok())
        .unwrap_or(i64::MAX)
}

fn spawn_live_process_watcher(
    shared: Arc<Mutex<ManagedSession>>,
    api_state: ApiState,
    process_terminator: Arc<dyn MeetingProcessTerminator>,
    session_id: String,
    generation: u64,
    output: PathBuf,
    start_timeout: Duration,
) {
    tokio::spawn(async move {
        let start_deadline = Instant::now() + start_timeout;
        loop {
            let claimed = {
                let mut current = shared.lock().await;
                if current.resource.session_id.as_deref() != Some(&session_id)
                    || current.generation != generation
                {
                    clear_process_owner(&mut current, generation, None);
                    return;
                }
                if current.stdout_failure_generation == Some(generation)
                    || (current.resource.state == MeetingTranscriptionState::Failed
                        && current.resource.error_code.as_deref() == Some(STDOUT_LINE_TOO_LARGE))
                {
                    return;
                }
                let state = current.resource.state;
                let process_exited = match current.child.as_mut() {
                    Some(child) => match child.try_wait() {
                        Ok(status) => status.is_some(),
                        Err(_) => true,
                    },
                    None => {
                        if matches!(
                            state,
                            MeetingTranscriptionState::Starting
                                | MeetingTranscriptionState::Recording
                                | MeetingTranscriptionState::Paused
                        ) {
                            true
                        } else {
                            return;
                        }
                    }
                };
                let failure_code = if state == MeetingTranscriptionState::Failed {
                    current
                        .resource
                        .error_code
                        .as_deref()
                        .or(Some("meeting_funasr_process_failed"))
                } else if process_exited {
                    match state {
                        MeetingTranscriptionState::Starting => Some("meeting_funasr_start_failed"),
                        MeetingTranscriptionState::Recording
                        | MeetingTranscriptionState::Paused => {
                            Some("meeting_funasr_process_failed")
                        }
                        _ => None,
                    }
                } else if state == MeetingTranscriptionState::Starting
                    && Instant::now() >= start_deadline
                {
                    Some("meeting_funasr_start_timeout")
                } else {
                    None
                }
                .map(ToOwned::to_owned);
                let Some(failure_code) = failure_code else {
                    if matches!(
                        state,
                        MeetingTranscriptionState::Failed
                            | MeetingTranscriptionState::Aborted
                            | MeetingTranscriptionState::Stopping
                            | MeetingTranscriptionState::Transcribing
                            | MeetingTranscriptionState::Completed
                            | MeetingTranscriptionState::Idle
                    ) {
                        return;
                    }
                    drop(current);
                    tokio::time::sleep(LIVE_PROCESS_POLL_INTERVAL).await;
                    continue;
                };
                let pid = current.child.as_ref().and_then(Child::id);
                current.process_owner = Some(ProcessOwner {
                    generation,
                    pid,
                    phase: ProcessPhase::FailureTermination,
                });
                let child = current.child.take();
                let failed_during_start = state == MeetingTranscriptionState::Starting
                    || (state == MeetingTranscriptionState::Failed && current.started_at.is_none());
                (child, failure_code, failed_during_start)
            };

            if let Some(mut child) = claimed.0 {
                let _ = process_terminator.terminate_child(&mut child).await;
            }

            let stdout_deadline = Instant::now() + Duration::from_secs(2);
            let stdout_settled = loop {
                let mut current = shared.lock().await;
                if current.resource.session_id.as_deref() != Some(&session_id)
                    || current.generation != generation
                {
                    clear_process_owner(&mut current, generation, None);
                    return;
                }
                if current.stdout_failure_generation == Some(generation) {
                    clear_process_owner(&mut current, generation, None);
                    return;
                }
                if current.stdout_reader_done_generation == Some(generation) {
                    break true;
                }
                drop(current);
                if Instant::now() >= stdout_deadline {
                    break false;
                }
                tokio::time::sleep(LIVE_PROCESS_POLL_INTERVAL).await;
            };

            let (failed, delete_output) = {
                let mut current = shared.lock().await;
                if current.resource.session_id.as_deref() != Some(&session_id)
                    || current.generation != generation
                    || current.stdout_failure_generation == Some(generation)
                {
                    clear_process_owner(&mut current, generation, None);
                    return;
                }
                let preserve_output = current.preserve_output_on_start_failure || !stdout_settled;
                update_elapsed(&mut current);
                current.resource.state = MeetingTranscriptionState::Failed;
                set_transcription_failure(&mut current.resource, Some(&claimed.1));
                current.resource.progress = None;
                current.paused_at = None;
                if claimed.2 {
                    current.started_at = None;
                    current.resource.elapsed_ms = 0;
                    current.resource.segments.clear();
                    current.resource.transcript_path = None;
                    current.resource.recording_paths = recording_paths(&output);
                    current.resource.recording_available =
                        !current.resource.recording_paths.is_empty();
                } else {
                    current.resource.recording_paths = recording_paths(&output);
                    current.resource.recording_available =
                        !current.resource.recording_paths.is_empty();
                }
                clear_process_owner(&mut current, generation, None);
                (current.resource.clone(), claimed.2 && !preserve_output)
            };
            if delete_output {
                let _ = fs::remove_dir_all(&output);
            }
            publish(&api_state, &failed);
            return;
        }
    });
}

/// Last few stderr lines of the running FunASR process, kept so a failed run can say why it
/// failed instead of surfacing a bare error code.
type StderrTail = Arc<StdMutex<VecDeque<String>>>;

const STDERR_TAIL_LINES: usize = 20;

fn new_stderr_tail() -> StderrTail {
    Arc::new(StdMutex::new(VecDeque::with_capacity(STDERR_TAIL_LINES)))
}

fn stderr_tail_text(tail: Option<&StderrTail>) -> String {
    let Some(tail) = tail else {
        return String::new();
    };
    let Ok(lines) = tail.lock() else {
        return String::new();
    };
    lines.iter().cloned().collect::<Vec<_>>().join(" | ")
}

fn spawn_stderr_reader(stderr: tokio::process::ChildStderr, tail: StderrTail) {
    tokio::spawn(async move {
        let mut reader = BufReader::new(stderr);
        let mut line = Vec::new();
        loop {
            line.clear();
            match reader.read_until(b'\n', &mut line).await {
                Ok(0) | Err(_) => return,
                Ok(_) => {}
            }
            let text = String::from_utf8_lossy(&line).trim().to_owned();
            if text.is_empty() {
                continue;
            }
            let Ok(mut lines) = tail.lock() else {
                return;
            };
            if lines.len() == STDERR_TAIL_LINES {
                lines.pop_front();
            }
            lines.push_back(text);
        }
    });
}

fn spawn_stdout_reader(
    stdout: tokio::process::ChildStdout,
    shared: Arc<Mutex<ManagedSession>>,
    api_state: ApiState,
    process_terminator: Arc<dyn MeetingProcessTerminator>,
    session_id: String,
    generation: u64,
    line_limit: usize,
) {
    tokio::spawn(async move {
        let mut reader = BufReader::new(stdout);
        let mut line = Vec::new();
        loop {
            match read_bounded_line(&mut reader, &mut line, line_limit).await {
                Ok(BoundedLineRead::Eof) | Err(BoundedLineError::Io) => {
                    mark_stdout_reader_done(&shared, &session_id, generation).await;
                    return;
                }
                Ok(BoundedLineRead::Line) => {}
                Err(BoundedLineError::TooLarge) => {
                    fail_stdout_generation(
                        &shared,
                        &api_state,
                        process_terminator.as_ref(),
                        &session_id,
                        generation,
                    )
                    .await;
                    return;
                }
            }
            let Some(event) = parse_stream_event(&line) else {
                continue;
            };
            let resource = {
                let mut current = shared.lock().await;
                if !generation_can_apply(&current, &session_id, generation)
                    || !matches!(
                        current.resource.state,
                        MeetingTranscriptionState::Starting
                            | MeetingTranscriptionState::Recording
                            | MeetingTranscriptionState::Paused
                            | MeetingTranscriptionState::Stopping
                            | MeetingTranscriptionState::Transcribing
                    )
                {
                    continue;
                }
                update_elapsed(&mut current);
                match event {
                    ParsedMeetingStreamEvent::Ready => {
                        if current.resource.state == MeetingTranscriptionState::Starting {
                            current.resource.state = MeetingTranscriptionState::Recording;
                            current.started_at = Some(Instant::now());
                            current.resource.elapsed_ms = current.elapsed_offset_ms;
                        }
                    }
                    ParsedMeetingStreamEvent::Partial { text, speaker } => {
                        if current.resource.state == MeetingTranscriptionState::Starting {
                            current.resource.state = MeetingTranscriptionState::Recording;
                            current.started_at = Some(Instant::now());
                            current.resource.elapsed_ms = current.elapsed_offset_ms;
                        }
                        if text
                            .len()
                            .saturating_add(speaker.as_ref().map_or(0, String::len))
                            <= LIVE_TRANSCRIPT_WINDOW_BYTES
                        {
                            let elapsed_ms = current.resource.elapsed_ms;
                            if let Some(partial) = current
                                .resource
                                .segments
                                .last_mut()
                                .filter(|segment| segment.end_ms.is_none())
                            {
                                partial.text = text;
                                partial.speaker = speaker;
                            } else {
                                current
                                    .resource
                                    .segments
                                    .push(MeetingTranscriptSegmentResource {
                                        start_ms: elapsed_ms,
                                        end_ms: None,
                                        speaker,
                                        text,
                                    });
                            }
                        } else if current
                            .resource
                            .segments
                            .last()
                            .is_some_and(|segment| segment.end_ms.is_none())
                        {
                            current.resource.segments.pop();
                        }
                    }
                    ParsedMeetingStreamEvent::Final {
                        segment_id,
                        segment,
                    } => {
                        if current
                            .resource
                            .segments
                            .last()
                            .is_some_and(|candidate| candidate.end_ms.is_none())
                        {
                            current.resource.segments.pop();
                        }
                        current.resource.segments.push(segment);
                        normalize_finalized_segments(&mut current.resource.segments);
                        let index = current.resource.segments.len().saturating_sub(1);
                        current.segment_indices.insert(segment_id, index);
                        let mut removed = 0;
                        while current.resource.segments.len() > LIVE_TRANSCRIPT_WINDOW_SEGMENTS
                            || live_transcript_window_bytes(&current.resource.segments)
                                > LIVE_TRANSCRIPT_WINDOW_BYTES
                        {
                            current.resource.segments.remove(0);
                            removed += 1;
                        }
                        if removed > 0 {
                            current.segment_indices.retain(|_, index| {
                                if *index < removed {
                                    false
                                } else {
                                    *index -= removed;
                                    true
                                }
                            });
                        }
                    }
                    ParsedMeetingStreamEvent::SpeakerUpdate(assignments) => {
                        for (segment_id, speaker) in assignments {
                            if let Some(index) = current.segment_indices.get(&segment_id).copied()
                                && let Some(segment) = current.resource.segments.get_mut(index)
                            {
                                segment.speaker = Some(speaker);
                            }
                        }
                    }
                    ParsedMeetingStreamEvent::SpeakerCommit => {}
                    ParsedMeetingStreamEvent::CaptureStopped => {
                        current.resource.state = MeetingTranscriptionState::Transcribing;
                        current.resource.recording_available = true;
                        current.resource.recording_paths = current
                            .output
                            .as_deref()
                            .map(recording_paths)
                            .unwrap_or_default();
                        current.transcribing_started_at = Some(Instant::now());
                        current.resource.progress = Some(MeetingTranscriptionProgressResource {
                            stage: MeetingTranscriptionStage::Validating,
                            processed_ms: 0,
                            total_ms: None,
                            completed_segments: 0,
                            total_segments: None,
                            estimated_remaining_ms: None,
                        });
                    }
                    ParsedMeetingStreamEvent::Progress(mut progress) => {
                        if current.resource.state != MeetingTranscriptionState::Transcribing {
                            current.resource.state = MeetingTranscriptionState::Transcribing;
                            current.transcribing_started_at = Some(Instant::now());
                        }
                        if current.resource.progress.as_ref().is_some_and(|previous| {
                            progress.processed_ms < previous.processed_ms
                                || progress.completed_segments < previous.completed_segments
                        }) {
                            continue;
                        }
                        progress.estimated_remaining_ms = estimate_remaining(&current, &progress);
                        current.resource.progress = Some(progress);
                    }
                    ParsedMeetingStreamEvent::Completed => {}
                    ParsedMeetingStreamEvent::Error(code) => {
                        current.resource.state = MeetingTranscriptionState::Failed;
                        set_transcription_failure(&mut current.resource, Some(&code));
                        current.resource.recording_paths = current
                            .output
                            .as_deref()
                            .map(recording_paths)
                            .unwrap_or_default();
                        current.resource.recording_available =
                            !current.resource.recording_paths.is_empty();
                    }
                }
                current.resource.clone()
            };
            publish(&api_state, &resource);
        }
    });
}

fn live_transcript_window_bytes(segments: &[MeetingTranscriptSegmentResource]) -> usize {
    segments.iter().fold(0_usize, |total, segment| {
        total
            .saturating_add(segment.text.len())
            .saturating_add(segment.speaker.as_ref().map_or(0, String::len))
    })
}

async fn fail_stdout_generation(
    shared: &Arc<Mutex<ManagedSession>>,
    api_state: &ApiState,
    process_terminator: &dyn MeetingProcessTerminator,
    session_id: &str,
    generation: u64,
) {
    let (mut child, pid) = {
        let mut current = shared.lock().await;
        if current.resource.session_id.as_deref() != Some(session_id)
            || current.generation != generation
            || !active_state(current.resource.state)
        {
            return;
        }
        current.stdout_failure_generation = Some(generation);
        current.stdout_reader_done_generation = Some(generation);
        current.preserve_output_on_start_failure = true;
        let child = current.child.take();
        let pid = child
            .as_ref()
            .and_then(Child::id)
            .or_else(|| current.process_owner.and_then(|owner| owner.pid));
        current.process_owner = Some(ProcessOwner {
            generation,
            pid,
            phase: ProcessPhase::OverflowTermination,
        });
        (child, pid)
    };

    let child_was_claimed = child.is_some();
    let cleanup_confirmed = if let Some(child) = child.as_mut() {
        let confirmed = terminate_child_tree_and_reap_bounded(
            child,
            pid,
            process_terminator,
            PROCESS_CLEANUP_TIMEOUT,
        )
        .await;
        if !confirmed {
            tracing::error!(
                session_id,
                generation,
                "oversize meeting stdout child was not confirmed stopped"
            );
        }
        confirmed
    } else if let Some(pid) = pid {
        let confirmed =
            terminate_pid_bounded(pid, process_terminator, PROCESS_CLEANUP_TIMEOUT).await;
        if !confirmed {
            tracing::error!(
                session_id,
                generation,
                pid,
                "oversize meeting stdout process tree termination failed"
            );
        }
        confirmed
    } else {
        false
    };

    let failed = {
        let mut current = shared.lock().await;
        if current.resource.session_id.as_deref() != Some(session_id)
            || current.generation != generation
            || current.stdout_failure_generation != Some(generation)
        {
            clear_process_owner(&mut current, generation, pid);
            return;
        }
        current.resource.state = MeetingTranscriptionState::Failed;
        current.resource.progress = None;
        current.resource.recording_paths = current
            .output
            .as_deref()
            .map(recording_paths)
            .unwrap_or_default();
        current.resource.recording_available = !current.resource.recording_paths.is_empty();
        set_transcription_failure(&mut current.resource, Some(STDOUT_LINE_TOO_LARGE));
        update_elapsed(&mut current);
        if cleanup_confirmed && child_was_claimed {
            clear_process_owner(&mut current, generation, pid);
        } else if !cleanup_confirmed {
            quarantine_process_owner(&mut current, generation, pid);
        }
        current.resource.clone()
    };
    publish(api_state, &failed);
}

async fn mark_stdout_reader_done(
    shared: &Arc<Mutex<ManagedSession>>,
    session_id: &str,
    generation: u64,
) {
    let mut current = shared.lock().await;
    if current.resource.session_id.as_deref() == Some(session_id)
        && current.generation == generation
    {
        current.stdout_reader_done_generation = Some(generation);
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum StdoutSettlement {
    Done,
    Failed,
    TimedOut,
}

async fn wait_for_stdout_settlement(
    shared: &Arc<Mutex<ManagedSession>>,
    session_id: &str,
    generation: u64,
) -> StdoutSettlement {
    let deadline = Instant::now() + Duration::from_secs(2);
    loop {
        let current = shared.lock().await;
        if current.resource.session_id.as_deref() != Some(session_id)
            || current.generation != generation
            || current.stdout_failure_generation == Some(generation)
        {
            return StdoutSettlement::Failed;
        }
        if current.stdout_reader_done_generation == Some(generation) {
            return StdoutSettlement::Done;
        }
        drop(current);
        if Instant::now() >= deadline {
            return StdoutSettlement::TimedOut;
        }
        tokio::time::sleep(LIVE_PROCESS_POLL_INTERVAL).await;
    }
}

fn spawn_upload_waiter(
    mut child: Child,
    output: PathBuf,
    shared: Arc<Mutex<ManagedSession>>,
    api_state: ApiState,
    process_terminator: Arc<dyn MeetingProcessTerminator>,
    session_id: String,
    generation: u64,
) {
    tokio::spawn(async move {
        let pid = child.id();
        let status = child.wait().await;
        if let Some(pid) = pid {
            let _ = process_terminator.terminate_pid(pid).await;
        }
        if wait_for_stdout_settlement(&shared, &session_id, generation).await
            == StdoutSettlement::TimedOut
        {
            let mut current = shared.lock().await;
            clear_process_owner(&mut current, generation, pid);
            return;
        }
        let process_succeeded = status.is_ok_and(|status| status.success());
        let final_transcript = read_final_transcript_after_exit(&output, process_succeeded);
        match final_transcript {
            Ok(transcript) => {
                let completed = {
                    let mut current = shared.lock().await;
                    if current.resource.session_id.as_deref() != Some(&session_id)
                        || current.generation != generation
                    {
                        clear_process_owner(&mut current, generation, pid);
                        return;
                    }
                    if current.resource.state == MeetingTranscriptionState::Aborted
                        || current.stdout_failure_generation == Some(generation)
                        || current.resource.error_code.as_deref() == Some(STDOUT_LINE_TOO_LARGE)
                    {
                        clear_process_owner(&mut current, generation, None);
                        return;
                    }
                    current.resource.state = MeetingTranscriptionState::Completed;
                    current.resource.segments = transcript.segments;
                    current.resource.transcript_path = Some(transcript.path);
                    current.resource.progress = None;
                    set_transcription_failure(&mut current.resource, None);
                    clear_process_owner(&mut current, generation, None);
                    current.transcribing_started_at = None;
                    update_elapsed(&mut current);
                    current.resource.clone()
                };
                publish(&api_state, &completed);
            }
            Err(error) => {
                let failed = {
                    let mut current = shared.lock().await;
                    if current.resource.session_id.as_deref() != Some(&session_id)
                        || current.generation != generation
                    {
                        clear_process_owner(&mut current, generation, pid);
                        return;
                    }
                    if current.resource.state == MeetingTranscriptionState::Aborted
                        || current.stdout_failure_generation == Some(generation)
                        || current.resource.error_code.as_deref() == Some(STDOUT_LINE_TOO_LARGE)
                    {
                        clear_process_owner(&mut current, generation, None);
                        return;
                    }
                    let code = transcription_failure_code(process_succeeded, &error);
                    tracing::warn!(
                        session_id = %session_id,
                        code,
                        process_succeeded,
                        stderr = %stderr_tail_text(current.stderr_tail.as_ref()),
                        "meeting audio transcription failed"
                    );
                    current.resource.state = MeetingTranscriptionState::Failed;
                    set_transcription_failure(&mut current.resource, Some(code));
                    clear_process_owner(&mut current, generation, None);
                    current.transcribing_started_at = None;
                    update_elapsed(&mut current);
                    current.resource.clone()
                };
                publish(&api_state, &failed);
            }
        }
    });
}

fn spawn_live_waiter(
    mut child: Child,
    output: PathBuf,
    shared: Arc<Mutex<ManagedSession>>,
    api_state: ApiState,
    process_terminator: Arc<dyn MeetingProcessTerminator>,
    session_id: String,
    generation: u64,
) {
    tokio::spawn(async move {
        let pid = child.id();
        let process_succeeded = child.wait().await.is_ok_and(|status| status.success());
        if let Some(pid) = pid {
            let _ = process_terminator.terminate_pid(pid).await;
        }
        if wait_for_stdout_settlement(&shared, &session_id, generation).await
            == StdoutSettlement::TimedOut
        {
            let mut current = shared.lock().await;
            clear_process_owner(&mut current, generation, pid);
            return;
        }
        let transcript = read_final_transcript_after_exit(&output, process_succeeded);
        let resource = {
            let mut current = shared.lock().await;
            if current.resource.session_id.as_deref() != Some(&session_id)
                || current.generation != generation
            {
                clear_process_owner(&mut current, generation, pid);
                return;
            }
            if current.resource.state == MeetingTranscriptionState::Aborted
                || current.stdout_failure_generation == Some(generation)
                || current.resource.error_code.as_deref() == Some(STDOUT_LINE_TOO_LARGE)
            {
                clear_process_owner(&mut current, generation, None);
                return;
            }
            match transcript {
                Ok(transcript) => {
                    current.resource.state = MeetingTranscriptionState::Completed;
                    current.resource.segments = transcript.segments;
                    current.resource.transcript_path = Some(transcript.path);
                    current.resource.progress = None;
                    current.resource.recording_available = true;
                    current.resource.recording_paths = recording_paths(&output);
                    set_transcription_failure(&mut current.resource, None);
                }
                Err(error) => {
                    let code = transcription_failure_code(process_succeeded, &error);
                    tracing::warn!(
                        session_id = %session_id,
                        code,
                        process_succeeded,
                        stderr = %stderr_tail_text(current.stderr_tail.as_ref()),
                        "meeting live transcription failed"
                    );
                    current.resource.state = MeetingTranscriptionState::Failed;
                    current.resource.recording_available =
                        (output.join("recording-microphone.wav")).is_file();
                    current.resource.recording_paths = recording_paths(&output);
                    set_transcription_failure(&mut current.resource, Some(code));
                }
            }
            clear_process_owner(&mut current, generation, None);
            current.transcribing_started_at = None;
            update_elapsed(&mut current);
            current.resource.clone()
        };
        publish(&api_state, &resource);
    });
}

fn next_session_id() -> String {
    static SEQUENCE: AtomicU64 = AtomicU64::new(1);
    let epoch_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis())
        .unwrap_or_default();
    let sequence = SEQUENCE.fetch_add(1, Ordering::Relaxed);
    format!("meeting-{epoch_ms}-{sequence}")
}

fn next_process_generation() -> u64 {
    static GENERATION: AtomicU64 = AtomicU64::new(1);
    GENERATION.fetch_add(1, Ordering::Relaxed)
}

fn clear_process_owner(current: &mut ManagedSession, generation: u64, pid: Option<u32>) {
    if current.process_owner.is_some_and(|owner| {
        owner.generation == generation
            && owner.phase != ProcessPhase::CleanupQuarantine
            && pid.is_none_or(|pid| owner.pid == Some(pid))
    }) {
        current.process_owner = None;
    }
}

fn quarantine_process_owner(current: &mut ManagedSession, generation: u64, pid: Option<u32>) {
    if let Some(owner) = current
        .process_owner
        .filter(|owner| owner.generation == generation)
    {
        current.admission_open = false;
        current.process_owner = Some(ProcessOwner {
            generation,
            pid: owner.pid.or(pid),
            phase: ProcessPhase::CleanupQuarantine,
        });
    }
}

async fn terminate_pid_bounded(
    pid: u32,
    process_terminator: &dyn MeetingProcessTerminator,
    timeout: Duration,
) -> bool {
    matches!(
        tokio::time::timeout(timeout, process_terminator.terminate_pid(pid)).await,
        Ok(Ok(()))
    )
}

async fn terminate_child_tree_and_reap_bounded(
    child: &mut Child,
    pid: Option<u32>,
    process_terminator: &dyn MeetingProcessTerminator,
    timeout: Duration,
) -> bool {
    let deadline = Instant::now() + timeout;
    if matches!(
        tokio::time::timeout(timeout, process_terminator.terminate_child(child)).await,
        Ok(Ok(()))
    ) {
        return true;
    }
    let Some(pid) = pid else {
        return false;
    };
    let remaining = deadline.saturating_duration_since(Instant::now());
    if remaining.is_zero() {
        return false;
    }
    matches!(
        tokio::time::timeout(remaining, async {
            let (tree, reap) = tokio::join!(process_terminator.terminate_pid(pid), child.wait());
            tree.and(reap.map(|_| ()))
        })
        .await,
        Ok(Ok(()))
    )
}

fn recording_paths(output: &Path) -> Vec<PathBuf> {
    ["recording-microphone.wav", "recording-system.wav"]
        .into_iter()
        .map(|name| output.join(name))
        .filter(|path| path.is_file())
        .collect()
}

fn map_port_error(error: MeetingTranscriptionError) -> MeetingTranscriptionPortError {
    match error {
        MeetingTranscriptionError::AudioInput
        | MeetingTranscriptionError::InvalidSession
        | MeetingTranscriptionError::InvalidTranscript
        | MeetingTranscriptionError::LiveFinish => MeetingTranscriptionPortError::invalid_request(),
        MeetingTranscriptionError::Configuration(_) | MeetingTranscriptionError::Storage => {
            MeetingTranscriptionPortError::unavailable()
        }
        MeetingTranscriptionError::StdoutLineTooLarge => MeetingTranscriptionPortError::failed(),
    }
}

#[cfg(test)]
mod failure_code_tests {
    use super::*;

    #[test]
    fn a_nonzero_exit_is_reported_as_a_failed_run_not_a_bad_transcript() {
        assert_eq!(
            transcription_failure_code(false, &MeetingTranscriptionError::InvalidTranscript),
            "meeting_funasr_exit_failed"
        );
    }

    #[test]
    fn a_clean_exit_keeps_the_underlying_transcript_error() {
        assert_eq!(
            transcription_failure_code(true, &MeetingTranscriptionError::InvalidTranscript),
            "meeting_transcript_invalid"
        );
        assert_eq!(
            transcription_failure_code(true, &MeetingTranscriptionError::Storage),
            "meeting_transcription_storage_unavailable"
        );
    }
}

#[cfg(test)]
mod bounded_stdout_tests {
    use super::*;

    async fn read(input: &[u8], limit: usize) -> Result<Vec<u8>, BoundedLineError> {
        let mut reader = BufReader::new(input);
        let mut line = Vec::new();
        match read_bounded_line(&mut reader, &mut line, limit).await? {
            BoundedLineRead::Line => Ok(line),
            BoundedLineRead::Eof => Ok(Vec::new()),
        }
    }

    #[tokio::test]
    async fn bounded_line_reader_handles_exact_boundary_crlf_and_eof_without_newline() {
        assert_eq!(read(b"1234\n", 4).await.unwrap(), b"1234");
        assert_eq!(read(b"1234\r\n", 4).await.unwrap(), b"1234");
        assert_eq!(read(b"1234", 4).await.unwrap(), b"1234");
        assert!(matches!(
            read(b"12345\n", 4).await,
            Err(BoundedLineError::TooLarge)
        ));
        assert!(matches!(
            read(b"12345\r\n", 4).await,
            Err(BoundedLineError::TooLarge)
        ));
        assert_eq!(read(b"1234\r", 5).await.unwrap(), b"1234\r");

        let mut split_reader = BufReader::with_capacity(5, b"1234\r\n".as_slice());
        let mut split_line = Vec::new();
        assert_eq!(
            read_bounded_line(&mut split_reader, &mut split_line, 4)
                .await
                .unwrap(),
            BoundedLineRead::Line
        );
        assert_eq!(split_line, b"1234");
    }
}

#[cfg(test)]
mod generation_apply_tests {
    use super::*;

    #[test]
    fn stale_or_shutdown_generation_cannot_apply_to_the_same_session() {
        let mut current = ManagedSession {
            resource: MeetingTranscriptionResource::starting(
                "session-1",
                MeetingTranscriptionSource::OfflineLive,
            ),
            generation: 7,
            ..ManagedSession::default()
        };

        assert!(generation_can_apply(&current, "session-1", 7));
        current.generation = 8;
        assert!(!generation_can_apply(&current, "session-1", 7));
        current.generation = 7;
        current.admission_open = false;
        assert!(!generation_can_apply(&current, "session-1", 7));
    }
}
