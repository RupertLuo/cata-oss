use super::*;
use rusqlite::OptionalExtension as _;
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::io::{BufRead as _, BufReader as SyncBufReader, Read};
use std::path::Component;
use tokio::io::AsyncReadExt;

#[derive(Clone, Debug, Deserialize, Eq, PartialEq)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct FunAsrFinishedEvent {
    kind: String,
    session_id: String,
    state: String,
    manifest_path: String,
    artifacts: Vec<FunAsrFinishedArtifact>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct FunAsrFinishedArtifact {
    role: String,
    source: String,
    path: String,
}

#[derive(Debug)]
enum FinishLiveFailure {
    Process,
    MissingEvent,
    DuplicateEvent,
    InvalidEvent,
    SessionMismatch,
    Incomplete,
    MissingPlayback,
    DuplicatePlayback,
    WrongPlaybackSource,
    InvalidPlaybackPath,
}

impl FinishLiveFailure {
    const fn diagnostic(&self) -> &'static str {
        match self {
            Self::Process => "finish process did not exit successfully",
            Self::MissingEvent => "finish output did not contain live.finished",
            Self::DuplicateEvent => "finish output contained multiple live.finished events",
            Self::InvalidEvent => "finish output contained an invalid live.finished event",
            Self::SessionMismatch => "finish event session did not match the owned session",
            Self::Incomplete => "finish event was not completed",
            Self::MissingPlayback => "finish event did not contain a playback artifact",
            Self::DuplicatePlayback => "finish event contained multiple playback artifacts",
            Self::WrongPlaybackSource => "finish playback source did not match the meeting kind",
            Self::InvalidPlaybackPath => {
                "finish playback path was not the session recording.m4a file"
            }
        }
    }
}

pub async fn run_finish_live_command(
    invocation: &FunAsrInvocation,
    session_id: &str,
    source: MeetingTranscriptionSource,
) -> Result<PathBuf, MeetingTranscriptionError> {
    let (child, pid) = spawn_finish_live_command(invocation, session_id)?;
    collect_finish_live_command(
        child,
        pid,
        invocation,
        session_id,
        source,
        &SystemMeetingProcessTerminator,
    )
    .await
    .map_err(|failure| failure.error)
}

pub(super) struct FinishLiveCommandFailure {
    pub(super) error: MeetingTranscriptionError,
    pub(super) cleanup_failed: bool,
}

impl From<MeetingTranscriptionError> for FinishLiveCommandFailure {
    fn from(error: MeetingTranscriptionError) -> Self {
        Self {
            error,
            cleanup_failed: false,
        }
    }
}

pub(super) async fn run_tracked_finish_live_command(
    invocation: &FunAsrInvocation,
    session_id: &str,
    source: MeetingTranscriptionSource,
    shared: &Arc<Mutex<ManagedSession>>,
    process_terminator: &dyn MeetingProcessTerminator,
    expected_generation: u64,
) -> Result<(PathBuf, u64), MeetingTranscriptionError> {
    let (child, pid, generation) = {
        let mut current = shared.lock().await;
        if !current.admission_open
            || current.resource.session_id.as_deref() != Some(session_id)
            || current.generation != expected_generation
            || current.resource.state != MeetingTranscriptionState::Stopping
        {
            return Err(MeetingTranscriptionError::LiveFinish);
        }
        let generation = next_process_generation();
        let (child, pid) = spawn_finish_live_command(invocation, session_id)?;
        current.generation = generation;
        current.stdout_failure_generation = None;
        current.stdout_reader_done_generation = None;
        current.process_owner = Some(ProcessOwner {
            generation,
            pid: Some(pid),
            phase: ProcessPhase::FinishWait,
        });
        (child, pid, generation)
    };
    match collect_finish_live_command(
        child,
        pid,
        invocation,
        session_id,
        source,
        process_terminator,
    )
    .await
    {
        Ok(recording) => Ok((recording, generation)),
        Err(failure) => {
            if failure.cleanup_failed {
                let mut current = shared.lock().await;
                quarantine_process_owner(&mut current, generation, Some(pid));
            }
            Err(failure.error)
        }
    }
}

pub(super) fn spawn_finish_live_command(
    invocation: &FunAsrInvocation,
    session_id: &str,
) -> Result<(Child, u32), MeetingTranscriptionError> {
    let (mut command, pending_control) = meeting_command(invocation).map_err(|error| {
        tracing::warn!(
            session_id,
            code = "meeting_live_finish_failed",
            %error,
            "FunASR finish-live supervisor could not be prepared"
        );
        MeetingTranscriptionError::LiveFinish
    })?;
    command.stdout(Stdio::piped()).stderr(Stdio::piped());
    configure_meeting_command(&mut command);
    let mut child = command.spawn().map_err(|error| {
        tracing::warn!(
            session_id,
            code = "meeting_live_finish_failed",
            %error,
            "FunASR finish-live command could not be started"
        );
        MeetingTranscriptionError::LiveFinish
    })?;
    let pid = child.id().ok_or_else(|| {
        tracing::warn!(
            session_id,
            code = "meeting_live_finish_failed",
            "FunASR finish-live command did not expose a process ID"
        );
        MeetingTranscriptionError::LiveFinish
    })?;
    if let Err(error) = attach_meeting_child(pid, pending_control) {
        let _ = child.start_kill();
        tracing::warn!(
            session_id,
            code = "meeting_live_finish_failed",
            %error,
            "FunASR finish-live supervisor attachment failed"
        );
        return Err(MeetingTranscriptionError::LiveFinish);
    }
    Ok((child, pid))
}

pub(super) async fn collect_finish_live_command(
    mut child: Child,
    pid: u32,
    invocation: &FunAsrInvocation,
    session_id: &str,
    source: MeetingTranscriptionSource,
    process_terminator: &dyn MeetingProcessTerminator,
) -> Result<PathBuf, FinishLiveCommandFailure> {
    let stdout = child
        .stdout
        .take()
        .ok_or(MeetingTranscriptionError::LiveFinish)
        .map_err(FinishLiveCommandFailure::from)?;
    let stderr = child
        .stderr
        .take()
        .ok_or(MeetingTranscriptionError::LiveFinish)
        .map_err(FinishLiveCommandFailure::from)?;
    let line_limit = invocation.stdout_line_limit;
    let mut stdout_reader = tokio::spawn(async move {
        read_bounded_stdout_to_end(&mut BufReader::new(stdout), line_limit).await
    });
    let mut stderr_reader = tokio::spawn(async move {
        let mut stderr_bytes = Vec::new();
        BufReader::new(stderr)
            .read_to_end(&mut stderr_bytes)
            .await
            .map(|_| stderr_bytes)
    });
    let output = tokio::select! {
        read = &mut stdout_reader => {
            let stdout = read
                .map_err(|_| FinishLiveCommandFailure::from(MeetingTranscriptionError::LiveFinish))?;
            match stdout {
                Ok(stdout) => {
                    let status = child
                        .wait()
                        .await
                        .map_err(|_| FinishLiveCommandFailure::from(MeetingTranscriptionError::LiveFinish))?;
                    let stderr = (&mut stderr_reader).await
                        .map_err(|_| FinishLiveCommandFailure::from(MeetingTranscriptionError::LiveFinish))?
                        .map_err(|_| FinishLiveCommandFailure::from(MeetingTranscriptionError::LiveFinish))?;
                    Ok(std::process::Output { status, stdout, stderr })
                }
                Err(MeetingTranscriptionError::StdoutLineTooLarge) => {
                    let cleanup_confirmed = terminate_child_tree_and_reap_bounded(
                        &mut child,
                        Some(pid),
                        process_terminator,
                        PROCESS_CLEANUP_TIMEOUT,
                    )
                    .await;
                    if !cleanup_confirmed {
                        tracing::error!(
                            session_id,
                            pid,
                            "oversize finish-live child was not confirmed stopped"
                        );
                    }
                    Err(FinishLiveCommandFailure {
                        error: MeetingTranscriptionError::StdoutLineTooLarge,
                        cleanup_failed: !cleanup_confirmed,
                    })
                }
                Err(_) => Err(MeetingTranscriptionError::LiveFinish.into()),
            }
        }
        status = child.wait() => {
            let status = status
                .map_err(|_| FinishLiveCommandFailure::from(MeetingTranscriptionError::LiveFinish))?;
            let stdout = match (&mut stdout_reader)
                .await
                .map_err(|_| FinishLiveCommandFailure::from(MeetingTranscriptionError::LiveFinish))?
            {
                Ok(stdout) => stdout,
                Err(MeetingTranscriptionError::StdoutLineTooLarge) => {
                    let cleanup_confirmed = terminate_pid_bounded(
                        pid,
                        process_terminator,
                        PROCESS_CLEANUP_TIMEOUT,
                    )
                    .await;
                    return Err(FinishLiveCommandFailure {
                        error: MeetingTranscriptionError::StdoutLineTooLarge,
                        cleanup_failed: !cleanup_confirmed,
                    });
                }
                Err(error) => return Err(FinishLiveCommandFailure::from(error)),
            };
            let stderr = (&mut stderr_reader).await
                .map_err(|_| FinishLiveCommandFailure::from(MeetingTranscriptionError::LiveFinish))?
                .map_err(|_| FinishLiveCommandFailure::from(MeetingTranscriptionError::LiveFinish))?;
            Ok(std::process::Output { status, stdout, stderr })
        }
    };
    let output = output?;
    let selected = select_finished_live_recording(
        output.status.success(),
        &output.stdout,
        session_id,
        source,
        &invocation.output,
    );
    if selected.is_err() {
        let funasr_code = finish_error_code(&output.stdout);
        let funasr_reason = finish_error_reason(&output.stdout);
        tracing::warn!(
            session_id,
            code = "meeting_live_finish_failed",
            funasr_code = funasr_code.as_deref().unwrap_or("unavailable"),
            funasr_reason = funasr_reason.unwrap_or("unavailable"),
            stderr = %String::from_utf8_lossy(&output.stderr).trim(),
            "FunASR finish-live command failed boundary validation"
        );
    }
    selected.map_err(FinishLiveCommandFailure::from)
}

fn finish_error_code(stdout: &[u8]) -> Option<String> {
    stdout
        .split(|byte| *byte == b'\n')
        .filter(|line| !line.is_empty())
        .filter_map(|line| serde_json::from_slice::<serde_json::Value>(line).ok())
        .find_map(|value| {
            if value.get("kind").and_then(serde_json::Value::as_str) != Some("error") {
                return None;
            }
            let code = value.get("code").and_then(serde_json::Value::as_str)?;
            (code.len() <= 64
                && !code.is_empty()
                && code
                    .bytes()
                    .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'_'))
            .then(|| code.to_owned())
        })
}

fn finish_error_reason(stdout: &[u8]) -> Option<&'static str> {
    stdout
        .split(|byte| *byte == b'\n')
        .filter(|line| !line.is_empty())
        .filter_map(|line| serde_json::from_slice::<serde_json::Value>(line).ok())
        .find_map(|value| {
            if value.get("kind").and_then(serde_json::Value::as_str) != Some("error") {
                return None;
            }
            match value.get("message").and_then(serde_json::Value::as_str)? {
                "live transcript recovery failed" => Some("transcript_recovery_failed"),
                "live artifact export failed" => Some("artifact_export_failed"),
                "live finish model configuration is invalid" => Some("configuration_invalid"),
                "live session is in use" => Some("session_in_use"),
                "live session is not valid for finishing" => Some("session_invalid"),
                "live transcript recovery timed out" => Some("transcript_recovery_timed_out"),
                _ => None,
            }
        })
}

pub fn select_finished_live_recording(
    process_succeeded: bool,
    stdout: &[u8],
    session_id: &str,
    source: MeetingTranscriptionSource,
    output: &Path,
) -> Result<PathBuf, MeetingTranscriptionError> {
    select_finished_live_recording_inner(process_succeeded, stdout, session_id, source, output)
        .map_err(|failure| {
            tracing::warn!(
                session_id,
                code = "meeting_live_finish_failed",
                diagnostic = failure.diagnostic(),
                "FunASR finish-live output was rejected"
            );
            MeetingTranscriptionError::LiveFinish
        })
}

fn select_finished_live_recording_inner(
    process_succeeded: bool,
    stdout: &[u8],
    session_id: &str,
    source: MeetingTranscriptionSource,
    output: &Path,
) -> Result<PathBuf, FinishLiveFailure> {
    if !process_succeeded {
        return Err(FinishLiveFailure::Process);
    }
    let mut finished = None;
    for line in stdout
        .split(|byte| *byte == b'\n')
        .filter(|line| !line.is_empty())
    {
        let value: serde_json::Value = match serde_json::from_slice(line) {
            Ok(value) => value,
            Err(_) => continue,
        };
        if value.get("kind").and_then(serde_json::Value::as_str) != Some("live.finished") {
            continue;
        }
        let event: FunAsrFinishedEvent =
            serde_json::from_value(value).map_err(|_| FinishLiveFailure::InvalidEvent)?;
        if finished.replace(event).is_some() {
            return Err(FinishLiveFailure::DuplicateEvent);
        }
    }
    let finished = finished.ok_or(FinishLiveFailure::MissingEvent)?;
    if finished.kind != "live.finished" {
        return Err(FinishLiveFailure::InvalidEvent);
    }
    if finished.session_id != session_id {
        return Err(FinishLiveFailure::SessionMismatch);
    }
    if finished.state != "completed" {
        return Err(FinishLiveFailure::Incomplete);
    }
    let playback = finished
        .artifacts
        .iter()
        .filter(|artifact| artifact.role == "playback")
        .collect::<Vec<_>>();
    let [playback] = playback.as_slice() else {
        return Err(if playback.is_empty() {
            FinishLiveFailure::MissingPlayback
        } else {
            FinishLiveFailure::DuplicatePlayback
        });
    };
    let expected_source = match source {
        MeetingTranscriptionSource::OfflineLive => "microphone",
        MeetingTranscriptionSource::OnlineLive => "mixed",
        MeetingTranscriptionSource::AudioUpload => {
            return Err(FinishLiveFailure::WrongPlaybackSource);
        }
    };
    if playback.source != expected_source {
        return Err(FinishLiveFailure::WrongPlaybackSource);
    }
    let output = output
        .canonicalize()
        .map_err(|_| FinishLiveFailure::InvalidPlaybackPath)?;
    let relative = Path::new(&playback.path);
    if !relative_path_is_recording_m4a(relative) {
        return Err(FinishLiveFailure::InvalidPlaybackPath);
    }
    let candidate = output.join(relative);
    if fs::symlink_metadata(&candidate)
        .map_err(|_| FinishLiveFailure::InvalidPlaybackPath)?
        .file_type()
        .is_symlink()
    {
        return Err(FinishLiveFailure::InvalidPlaybackPath);
    }
    let resolved = candidate
        .canonicalize()
        .map_err(|_| FinishLiveFailure::InvalidPlaybackPath)?;
    if resolved.parent() != Some(output.as_path())
        || !resolved.is_file()
        || fs::symlink_metadata(&resolved)
            .map_err(|_| FinishLiveFailure::InvalidPlaybackPath)?
            .file_type()
            .is_symlink()
    {
        return Err(FinishLiveFailure::InvalidPlaybackPath);
    }
    Ok(resolved)
}

fn relative_path_is_recording_m4a(path: &Path) -> bool {
    path == Path::new("recording.m4a")
        && !path.is_absolute()
        && !path.as_os_str().is_empty()
        && !path.components().any(|component| {
            matches!(
                component,
                Component::Prefix(_)
                    | Component::RootDir
                    | Component::CurDir
                    | Component::ParentDir
            )
        })
        && path.to_str().is_some_and(|value| {
            !value.starts_with('/')
                && !value.starts_with('\\')
                && !looks_like_windows_absolute_path(value)
        })
}

fn looks_like_windows_absolute_path(path: &str) -> bool {
    path.as_bytes().get(1).is_some_and(|byte| *byte == b':')
        && path.as_bytes().first().is_some_and(u8::is_ascii_alphabetic)
}

impl LocalBackendMeetingTranscriptionPort {
    pub(super) async fn seal_live_session(
        &self,
    ) -> Result<MeetingTranscriptionResource, MeetingTranscriptionPortError> {
        if self.abort_in_progress.load(Ordering::Acquire) {
            return Err(MeetingTranscriptionPortError::active());
        }
        let (output, session_id, source, generation) = {
            let shared = self.shared.lock().await;
            if !shared.admission_open
                || self.abort_in_progress.load(Ordering::Acquire)
                || !matches!(
                    shared.resource.source,
                    Some(
                        MeetingTranscriptionSource::OfflineLive
                            | MeetingTranscriptionSource::OnlineLive
                    )
                )
                || !matches!(
                    shared.resource.state,
                    MeetingTranscriptionState::Recording | MeetingTranscriptionState::Paused
                )
            {
                return Err(MeetingTranscriptionPortError::invalid_request());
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
            let source = shared
                .resource
                .source
                .ok_or_else(MeetingTranscriptionPortError::failed)?;
            (output, session_id, source, shared.generation)
        };
        let finish_invocation = match self.config.finish_live_invocation(&output) {
            Ok(invocation) => invocation,
            Err(_) => {
                let mut child = {
                    let mut shared = self.shared.lock().await;
                    if shared.resource.session_id.as_deref() != Some(&session_id)
                        || shared.generation != generation
                    {
                        return Err(MeetingTranscriptionPortError::active());
                    }
                    let pid = shared
                        .child
                        .as_ref()
                        .and_then(Child::id)
                        .ok_or_else(MeetingTranscriptionPortError::invalid_request)?;
                    shared.process_owner = Some(ProcessOwner {
                        generation,
                        pid: Some(pid),
                        phase: ProcessPhase::SealWait,
                    });
                    shared.child.take()
                };
                if let Some(child) = child.as_mut() {
                    let _ = self.process_terminator.terminate_child(child).await;
                }
                publish_live_finish_failure(
                    &self.shared,
                    &self.api_state,
                    &session_id,
                    generation,
                    "meeting_live_finish_failed",
                    false,
                )
                .await;
                return Err(MeetingTranscriptionPortError::failed());
            }
        };
        let mut child = {
            let mut shared = self.shared.lock().await;
            if !shared.admission_open
                || self.abort_in_progress.load(Ordering::Acquire)
                || shared.resource.session_id.as_deref() != Some(&session_id)
                || shared.generation != generation
                || !matches!(
                    shared.resource.state,
                    MeetingTranscriptionState::Recording | MeetingTranscriptionState::Paused
                )
            {
                return Err(MeetingTranscriptionPortError::invalid_request());
            }
            let pid = shared
                .child
                .as_ref()
                .and_then(Child::id)
                .ok_or_else(MeetingTranscriptionPortError::invalid_request)?;
            shared.resource.state = MeetingTranscriptionState::Stopping;
            shared.process_owner = Some(ProcessOwner {
                generation,
                pid: Some(pid),
                phase: ProcessPhase::SealWait,
            });
            let child = shared
                .child
                .take()
                .ok_or_else(MeetingTranscriptionPortError::invalid_request)?;
            shared.resource.progress = None;
            finish_pause(&mut shared);
            update_elapsed(&mut shared);
            child
        };
        publish(&self.api_state, &self.current().await);

        let interrupt_result = async {
            let mut stdin = child
                .stdin
                .take()
                .ok_or_else(|| std::io::Error::other("meeting control stdin unavailable"))?;
            stdin
                .write_all(b"{\"schema\":1,\"command\":\"interrupt\"}\n")
                .await?;
            stdin.shutdown().await
        }
        .await;
        if interrupt_result.is_err() {
            let _ = self.process_terminator.terminate_child(&mut child).await;
            publish_live_finish_failure(
                &self.shared,
                &self.api_state,
                &session_id,
                generation,
                "meeting_live_finish_failed",
                false,
            )
            .await;
            return Err(MeetingTranscriptionPortError::failed());
        }
        spawn_live_seal_waiter(
            child,
            LiveSealWaiter {
                finish_invocation,
                shared: Arc::clone(&self.shared),
                api_state: self.api_state.clone(),
                process_terminator: Arc::clone(&self.process_terminator),
                listener_exit_timeout: self.live_listener_exit_timeout,
                session_id,
                source,
                generation,
            },
        );
        Ok(self.current().await)
    }
}

struct LiveSealWaiter {
    finish_invocation: FunAsrInvocation,
    shared: Arc<Mutex<ManagedSession>>,
    api_state: ApiState,
    process_terminator: Arc<dyn MeetingProcessTerminator>,
    listener_exit_timeout: Duration,
    session_id: String,
    source: MeetingTranscriptionSource,
    generation: u64,
}

fn spawn_live_seal_waiter(mut listener: Child, waiter: LiveSealWaiter) {
    let LiveSealWaiter {
        finish_invocation,
        shared,
        api_state,
        process_terminator,
        listener_exit_timeout,
        session_id,
        source,
        generation,
    } = waiter;
    tokio::spawn(async move {
        let listener_pid = listener.id();
        let listener_status = match tokio::time::timeout(listener_exit_timeout, listener.wait())
            .await
        {
            Ok(Ok(status)) => status,
            Ok(Err(wait_error)) => {
                let termination = terminate_listener_tree_and_reap(
                    &mut listener,
                    listener_pid,
                    process_terminator.as_ref(),
                    listener_exit_timeout,
                )
                .await;
                if termination.is_ok() {
                    clear_process_owner_if_current(&shared, &session_id, generation, listener_pid)
                        .await;
                }
                tracing::error!(
                    session_id,
                    error = %wait_error,
                    termination = ?termination,
                    "meeting live listener wait failed; durable finish was not started"
                );
                publish_live_finish_failure(
                    &shared,
                    &api_state,
                    &session_id,
                    generation,
                    "meeting_funasr_exit_failed",
                    false,
                )
                .await;
                return;
            }
            Err(_) => {
                let (status, terminate_error) = match terminate_listener_tree_and_reap(
                    &mut listener,
                    listener_pid,
                    process_terminator.as_ref(),
                    listener_exit_timeout,
                )
                .await
                {
                    Ok(reaped) => reaped,
                    Err(termination_error) => {
                        tracing::error!(
                            session_id,
                            %termination_error,
                            "meeting live listener remained unconfirmed after tree termination"
                        );
                        publish_live_finish_failure(
                            &shared,
                            &api_state,
                            &session_id,
                            generation,
                            "meeting_funasr_exit_failed",
                            false,
                        )
                        .await;
                        return;
                    }
                };
                tracing::warn!(
                    session_id,
                    %terminate_error,
                    "meeting live listener exceeded graceful exit timeout; tree terminated and reaped before durable finish"
                );
                status
            }
        };
        if wait_for_stdout_settlement(&shared, &session_id, generation).await
            == StdoutSettlement::TimedOut
        {
            let mut current = shared.lock().await;
            clear_process_owner(&mut current, generation, listener_pid);
            return;
        }
        {
            let mut current = shared.lock().await;
            if !current.admission_open
                || current.generation != generation
                || current.stdout_failure_generation == Some(generation)
                || current.resource.error_code.as_deref() == Some(STDOUT_LINE_TOO_LARGE)
            {
                clear_process_owner(&mut current, generation, listener_pid);
                return;
            }
        }
        if !listener_status.success() {
            let stderr = {
                let current = shared.lock().await;
                stderr_tail_text(current.stderr_tail.as_ref())
            };
            let exit_code = listener_status.code();
            tracing::warn!(
                session_id,
                ?exit_code,
                %stderr,
                "meeting live listener exited unsuccessfully; attempting durable finish"
            );
        }

        let (recording, finish_generation) = match run_tracked_finish_live_command(
            &finish_invocation,
            &session_id,
            source,
            &shared,
            process_terminator.as_ref(),
            generation,
        )
        .await
        {
            Ok(result) => result,
            Err(error) => {
                let failure_generation = {
                    let mut current = shared.lock().await;
                    clear_process_owner(&mut current, generation, listener_pid);
                    if current.resource.session_id.as_deref() != Some(&session_id) {
                        return;
                    }
                    if !current.admission_open
                        && !current
                            .process_owner
                            .is_some_and(|owner| owner.phase == ProcessPhase::CleanupQuarantine)
                    {
                        return;
                    }
                    current.generation
                };
                let code = if matches!(error, MeetingTranscriptionError::StdoutLineTooLarge) {
                    STDOUT_LINE_TOO_LARGE
                } else {
                    "meeting_live_finish_failed"
                };
                publish_live_finish_failure(
                    &shared,
                    &api_state,
                    &session_id,
                    failure_generation,
                    code,
                    false,
                )
                .await;
                return;
            }
        };
        let completed = {
            let mut current = shared.lock().await;
            if current.resource.session_id.as_deref() != Some(&session_id)
                || current.generation != finish_generation
                || current.resource.state == MeetingTranscriptionState::Aborted
                || current.stdout_failure_generation == Some(finish_generation)
                || current.resource.error_code.as_deref() == Some(STDOUT_LINE_TOO_LARGE)
            {
                clear_process_owner(&mut current, finish_generation, None);
                return;
            }
            current.resource.state = MeetingTranscriptionState::Completed;
            current.resource.transcript_path = None;
            current.resource.progress = None;
            current.resource.recording_available = true;
            current.resource.recording_paths = vec![recording];
            set_transcription_failure(&mut current.resource, None);
            clear_process_owner(&mut current, finish_generation, None);
            current.transcribing_started_at = None;
            update_elapsed(&mut current);
            current.resource.clone()
        };
        publish(&api_state, &completed);
    });
}

async fn terminate_listener_tree_and_reap(
    listener: &mut Child,
    listener_pid: Option<u32>,
    process_terminator: &dyn MeetingProcessTerminator,
    timeout: Duration,
) -> Result<(std::process::ExitStatus, String), String> {
    let terminate_error = match listener_pid {
        Some(pid) => {
            match tokio::time::timeout(timeout, process_terminator.terminate_pid(pid)).await {
                Ok(Ok(())) => String::new(),
                Ok(Err(error)) => error.to_string(),
                Err(_) => "listener tree termination timed out".to_owned(),
            }
        }
        None => "listener pid is unavailable".to_owned(),
    };
    match tokio::time::timeout(timeout, listener.wait()).await {
        Ok(Ok(status)) if terminate_error.is_empty() => Ok((status, terminate_error)),
        Ok(Ok(_)) => Err(format!(
            "listener exited but process-tree termination was not confirmed: {terminate_error}"
        )),
        Ok(Err(error)) => Err(format!("{terminate_error}; listener reap failed: {error}")),
        Err(_) => Err(format!("{terminate_error}; listener reap timed out")),
    }
}

async fn clear_process_owner_if_current(
    shared: &Arc<Mutex<ManagedSession>>,
    session_id: &str,
    generation: u64,
    pid: Option<u32>,
) {
    let mut current = shared.lock().await;
    if current.resource.session_id.as_deref() == Some(session_id)
        && current.generation == generation
    {
        clear_process_owner(&mut current, generation, pid);
    }
}

pub(super) async fn publish_live_finish_failure(
    shared: &Arc<Mutex<ManagedSession>>,
    api_state: &ApiState,
    session_id: &str,
    generation: u64,
    code: &str,
    release_listener: bool,
) {
    let failed = {
        let mut current = shared.lock().await;
        if current.resource.session_id.as_deref() != Some(session_id)
            || current.generation != generation
            || current.resource.state == MeetingTranscriptionState::Aborted
            || current.stdout_failure_generation == Some(generation)
            || (current.resource.error_code.as_deref() == Some(STDOUT_LINE_TOO_LARGE)
                && code != STDOUT_LINE_TOO_LARGE)
        {
            clear_process_owner(&mut current, generation, None);
            return;
        }
        if release_listener {
            current.child = None;
        }
        let durable_recording = current
            .output
            .as_deref()
            .zip(current.resource.source)
            .and_then(|(output, source)| {
                verified_incremental_recording(output, session_id, source)
            });
        current.resource.state = MeetingTranscriptionState::Failed;
        current.resource.transcript_path = None;
        current.resource.progress = None;
        current.resource.recording_paths = durable_recording.into_iter().collect();
        current.resource.recording_available = !current.resource.recording_paths.is_empty();
        set_transcription_failure(&mut current.resource, Some(code));
        clear_process_owner(&mut current, generation, None);
        current.transcribing_started_at = None;
        update_elapsed(&mut current);
        current.resource.clone()
    };
    publish(api_state, &failed);
}

#[derive(Deserialize)]
struct DurableLiveSession {
    session_id: String,
    source: String,
    sample_rate: u64,
    captured_end_sample: u64,
    vad_consumed_sample: u64,
    state: String,
}

#[derive(Deserialize)]
struct DurableLiveSegment {
    segment_id: String,
    sequence: u64,
    start_sample: u64,
    end_sample: u64,
    text: String,
    #[serde(default)]
    speaker: String,
    source: String,
}

#[derive(Deserialize)]
struct DurableSpeakerWindow {
    assignments: HashMap<String, String>,
}

struct IndexedLiveSegment {
    segment_id: String,
    durable_sequence: u64,
    resource: MeetingTranscriptSegmentResource,
}

pub(crate) struct IndexedRecoveredLiveSegments {
    connection: rusqlite::Connection,
    _index_root: TranscriptIndexRoot,
    previous: Option<MeetingTranscriptSegmentResource>,
    current: Option<IndexedLiveSegment>,
    next: Option<IndexedLiveSegment>,
    next_sequence: u64,
}

struct TranscriptIndexRoot(PathBuf);

impl Drop for TranscriptIndexRoot {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

impl Iterator for IndexedRecoveredLiveSegments {
    type Item = Result<catalyst_meeting::LiveTranscriptSegment, catalyst_meeting::MeetingError>;

    fn next(&mut self) -> Option<Self::Item> {
        let current = self.current.take()?;
        let following = match indexed_segment_after(&self.connection, &current) {
            Ok(segment) => segment,
            Err(error) => return Some(Err(error)),
        };
        let next = self.next.take().or(following);
        let mut window = Vec::with_capacity(3);
        if let Some(previous) = &self.previous {
            window.push(previous.clone());
        }
        let current_index = window.len();
        window.push(current.resource.clone());
        if let Some(next) = &next {
            window.push(next.resource.clone());
        }
        normalize_finalized_segments(&mut window);
        let normalized = window.remove(current_index);
        self.previous = Some(normalized.clone());
        self.current = next;
        self.next = match &self.current {
            Some(current) => match indexed_segment_after(&self.connection, current) {
                Ok(segment) => segment,
                Err(error) => return Some(Err(error)),
            },
            None => None,
        };
        let sequence = self.next_sequence;
        self.next_sequence = match sequence.checked_add(1) {
            Some(value) => value,
            None => return Some(Err(catalyst_meeting::MeetingError::InvalidRecord)),
        };
        Some(Ok(catalyst_meeting::LiveTranscriptSegment {
            sequence,
            start_ms: normalized.start_ms,
            end_ms: normalized.end_ms.unwrap_or(normalized.start_ms),
            speaker: normalized.speaker,
            text: normalized.text,
        }))
    }
}

pub(crate) fn indexed_recovered_live_segments(
    output: &Path,
    expected_session_id: &str,
    expected_source: MeetingTranscriptionSource,
) -> Result<IndexedRecoveredLiveSegments, MeetingTranscriptionError> {
    let session_bytes = fs::read(output.join("session.json"))
        .map_err(|_| MeetingTranscriptionError::InvalidTranscript)?;
    if session_bytes.len() > 64 * 1024 {
        return Err(MeetingTranscriptionError::InvalidTranscript);
    }
    let session: DurableLiveSession = serde_json::from_slice(&session_bytes)
        .map_err(|_| MeetingTranscriptionError::InvalidTranscript)?;
    let expected_source = match expected_source {
        MeetingTranscriptionSource::OfflineLive => "offline",
        MeetingTranscriptionSource::OnlineLive => "online",
        MeetingTranscriptionSource::AudioUpload => {
            return Err(MeetingTranscriptionError::InvalidTranscript);
        }
    };
    if session.session_id != expected_session_id
        || session.source != expected_source
        || session.sample_rate == 0
        || session.vad_consumed_sample > session.captured_end_sample
        || session.state != "completed"
        || session.vad_consumed_sample != session.captured_end_sample
    {
        return Err(MeetingTranscriptionError::InvalidTranscript);
    }

    let mut nonce = [0_u8; 16];
    getrandom::fill(&mut nonce).map_err(|_| MeetingTranscriptionError::Storage)?;
    let index_root = output.join(format!(
        ".live-transcript-index-{}",
        nonce
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect::<String>()
    ));
    fs::create_dir(&index_root).map_err(|_| MeetingTranscriptionError::Storage)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        fs::set_permissions(&index_root, fs::Permissions::from_mode(0o700))
            .map_err(|_| MeetingTranscriptionError::Storage)?;
    }
    let index_root = TranscriptIndexRoot(index_root);
    let mut connection = rusqlite::Connection::open(index_root.0.join("index.sqlite3"))
        .map_err(|_| MeetingTranscriptionError::Storage)?;
    connection
        .execute_batch(
            "PRAGMA journal_mode = OFF;
             PRAGMA synchronous = OFF;
             DROP TABLE IF EXISTS indexed_segments;
             CREATE TABLE indexed_segments (
                segment_id TEXT PRIMARY KEY NOT NULL,
                durable_sequence INTEGER NOT NULL,
                start_ms INTEGER NOT NULL,
                end_ms INTEGER NOT NULL,
                source TEXT NOT NULL,
                speaker TEXT NOT NULL,
                text TEXT NOT NULL
             ) STRICT;
             CREATE INDEX indexed_segments_order
                ON indexed_segments(start_ms, end_ms, durable_sequence, segment_id);",
        )
        .map_err(|_| MeetingTranscriptionError::Storage)?;
    {
        let transaction = connection
            .transaction()
            .map_err(|_| MeetingTranscriptionError::Storage)?;
        let mut insert = transaction
            .prepare(
                "INSERT INTO indexed_segments
                    (segment_id,durable_sequence,start_ms,end_ms,source,speaker,text)
                 VALUES (?1,?2,?3,?4,?5,?6,?7)",
            )
            .map_err(|_| MeetingTranscriptionError::Storage)?;
        visit_bounded_jsonl::<DurableLiveSegment>(&output.join("segments.jsonl"), |segment| {
            if segment.segment_id.is_empty()
                || segment.end_sample <= segment.start_sample
                || segment.end_sample > session.vad_consumed_sample
            {
                return Err(MeetingTranscriptionError::InvalidTranscript);
            }
            if segment.text.trim().is_empty() {
                return Ok(());
            }
            let start_ms = sample_to_ms(segment.start_sample, session.sample_rate)?;
            let end_ms = sample_to_ms(segment.end_sample, session.sample_rate)?;
            let speaker = normalize_durable_speaker(&segment.source, &segment.speaker)?;
            insert
                .execute(rusqlite::params![
                    segment.segment_id,
                    i64::try_from(segment.sequence)
                        .map_err(|_| MeetingTranscriptionError::InvalidTranscript)?,
                    i64::try_from(start_ms)
                        .map_err(|_| MeetingTranscriptionError::InvalidTranscript)?,
                    i64::try_from(end_ms)
                        .map_err(|_| MeetingTranscriptionError::InvalidTranscript)?,
                    segment.source,
                    speaker,
                    normalize_text_spacing(&segment.text),
                ])
                .map_err(|_| MeetingTranscriptionError::InvalidTranscript)?;
            Ok(())
        })?;
        drop(insert);
        transaction
            .commit()
            .map_err(|_| MeetingTranscriptionError::Storage)?;
    }
    let speaker_path = output.join("speaker-windows.jsonl");
    if speaker_path.is_file() {
        visit_bounded_jsonl::<DurableSpeakerWindow>(&speaker_path, |window| {
            for (segment_id, speaker) in window.assignments {
                if segment_id.is_empty() || !valid_speaker(&speaker) {
                    return Err(MeetingTranscriptionError::InvalidTranscript);
                }
                let source = connection
                    .query_row(
                        "SELECT source FROM indexed_segments WHERE segment_id = ?1",
                        [&segment_id],
                        |row| row.get::<_, String>(0),
                    )
                    .optional()
                    .map_err(|_| MeetingTranscriptionError::InvalidTranscript)?;
                let Some(source) = source else {
                    continue;
                };
                let speaker = normalize_durable_speaker(&source, &speaker)?;
                connection
                    .execute(
                        "UPDATE indexed_segments SET speaker = ?1 WHERE segment_id = ?2",
                        rusqlite::params![speaker, segment_id],
                    )
                    .map_err(|_| MeetingTranscriptionError::Storage)?;
            }
            Ok(())
        })?;
    }
    let current = first_indexed_segment(&connection)
        .map_err(|_| MeetingTranscriptionError::InvalidTranscript)?;
    let next = match &current {
        Some(current) => indexed_segment_after(&connection, current)
            .map_err(|_| MeetingTranscriptionError::InvalidTranscript)?,
        None => None,
    };
    Ok(IndexedRecoveredLiveSegments {
        connection,
        _index_root: index_root,
        previous: None,
        current,
        next,
        next_sequence: 0,
    })
}

fn visit_bounded_jsonl<T: for<'de> Deserialize<'de>>(
    path: &Path,
    mut visit: impl FnMut(T) -> Result<(), MeetingTranscriptionError>,
) -> Result<(), MeetingTranscriptionError> {
    let file = fs::File::open(path).map_err(|_| MeetingTranscriptionError::InvalidTranscript)?;
    let mut reader = SyncBufReader::new(file);
    let mut line = Vec::new();
    loop {
        line.clear();
        let read = reader
            .by_ref()
            .take((DEFAULT_STDOUT_LINE_LIMIT + 1) as u64)
            .read_until(b'\n', &mut line)
            .map_err(|_| MeetingTranscriptionError::InvalidTranscript)?;
        if read == 0 {
            return Ok(());
        }
        if line.len() > DEFAULT_STDOUT_LINE_LIMIT && line.last() != Some(&b'\n') {
            return Err(MeetingTranscriptionError::InvalidTranscript);
        }
        while matches!(line.last(), Some(b'\n' | b'\r')) {
            line.pop();
        }
        if line.iter().all(u8::is_ascii_whitespace) {
            continue;
        }
        visit(
            serde_json::from_slice(&line)
                .map_err(|_| MeetingTranscriptionError::InvalidTranscript)?,
        )?;
    }
}

fn first_indexed_segment(
    connection: &rusqlite::Connection,
) -> Result<Option<IndexedLiveSegment>, catalyst_meeting::MeetingError> {
    read_indexed_segment(
        connection,
        "SELECT segment_id,durable_sequence,start_ms,end_ms,speaker,text
           FROM indexed_segments
          ORDER BY start_ms,end_ms,durable_sequence,segment_id LIMIT 1",
        rusqlite::params![],
    )
}

fn indexed_segment_after(
    connection: &rusqlite::Connection,
    current: &IndexedLiveSegment,
) -> Result<Option<IndexedLiveSegment>, catalyst_meeting::MeetingError> {
    read_indexed_segment(
        connection,
        "SELECT segment_id,durable_sequence,start_ms,end_ms,speaker,text
           FROM indexed_segments
          WHERE (start_ms,end_ms,durable_sequence,segment_id) > (?1,?2,?3,?4)
          ORDER BY start_ms,end_ms,durable_sequence,segment_id LIMIT 1",
        rusqlite::params![
            i64::try_from(current.resource.start_ms)
                .map_err(|_| catalyst_meeting::MeetingError::InvalidRecord)?,
            i64::try_from(current.resource.end_ms.unwrap_or(current.resource.start_ms))
                .map_err(|_| catalyst_meeting::MeetingError::InvalidRecord)?,
            i64::try_from(current.durable_sequence)
                .map_err(|_| catalyst_meeting::MeetingError::InvalidRecord)?,
            current.segment_id,
        ],
    )
}

fn read_indexed_segment<P: rusqlite::Params>(
    connection: &rusqlite::Connection,
    sql: &str,
    params: P,
) -> Result<Option<IndexedLiveSegment>, catalyst_meeting::MeetingError> {
    let raw = connection
        .query_row(sql, params, |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, i64>(1)?,
                row.get::<_, i64>(2)?,
                row.get::<_, i64>(3)?,
                row.get::<_, String>(4)?,
                row.get::<_, String>(5)?,
            ))
        })
        .optional()?;
    raw.map(
        |(segment_id, durable_sequence, start_ms, end_ms, speaker, text)| {
            Ok(IndexedLiveSegment {
                segment_id,
                durable_sequence: u64::try_from(durable_sequence)
                    .map_err(|_| catalyst_meeting::MeetingError::InvalidRecord)?,
                resource: MeetingTranscriptSegmentResource {
                    start_ms: u64::try_from(start_ms)
                        .map_err(|_| catalyst_meeting::MeetingError::InvalidRecord)?,
                    end_ms: Some(
                        u64::try_from(end_ms)
                            .map_err(|_| catalyst_meeting::MeetingError::InvalidRecord)?,
                    ),
                    speaker: Some(speaker),
                    text,
                },
            })
        },
    )
    .transpose()
}

pub(crate) fn read_recovered_live_segments(
    output: &Path,
) -> Result<Vec<MeetingTranscriptSegmentResource>, MeetingTranscriptionError> {
    read_durable_live_segments(output, true)
}

pub(super) fn read_interrupted_live_segments(
    output: &Path,
) -> Result<Vec<MeetingTranscriptSegmentResource>, MeetingTranscriptionError> {
    read_durable_live_segments(output, false)
}

fn read_durable_live_segments(
    output: &Path,
    require_complete: bool,
) -> Result<Vec<MeetingTranscriptSegmentResource>, MeetingTranscriptionError> {
    let session: DurableLiveSession = serde_json::from_slice(
        &fs::read(output.join("session.json"))
            .map_err(|_| MeetingTranscriptionError::InvalidTranscript)?,
    )
    .map_err(|_| MeetingTranscriptionError::InvalidTranscript)?;
    if session.sample_rate == 0
        || session.vad_consumed_sample > session.captured_end_sample
        || (require_complete
            && (session.state != "completed"
                || session.vad_consumed_sample != session.captured_end_sample))
        || (!require_complete && !matches!(session.state.as_str(), "capturing" | "capture-stopped"))
    {
        return Err(MeetingTranscriptionError::InvalidTranscript);
    }

    let committed_speakers = read_committed_speakers(output)?;
    let journal = fs::read_to_string(output.join("segments.jsonl"))
        .map_err(|_| MeetingTranscriptionError::InvalidTranscript)?;
    let mut seen_ids = HashSet::new();
    let mut durable_segments = Vec::new();
    for line in journal.lines().filter(|line| !line.trim().is_empty()) {
        let segment: DurableLiveSegment =
            serde_json::from_str(line).map_err(|_| MeetingTranscriptionError::InvalidTranscript)?;
        if segment.segment_id.is_empty()
            || !seen_ids.insert(segment.segment_id.clone())
            || segment.end_sample <= segment.start_sample
            || segment.end_sample > session.vad_consumed_sample
            || segment.text.trim().is_empty()
        {
            return Err(MeetingTranscriptionError::InvalidTranscript);
        }
        let start_ms = sample_to_ms(segment.start_sample, session.sample_rate)?;
        let end_ms = sample_to_ms(segment.end_sample, session.sample_rate)?;
        let speaker = committed_speakers
            .get(&segment.segment_id)
            .map(String::as_str)
            .unwrap_or(&segment.speaker);
        durable_segments.push((
            segment.sequence,
            MeetingTranscriptSegmentResource {
                start_ms,
                end_ms: Some(end_ms),
                speaker: Some(normalize_durable_speaker(&segment.source, speaker)?),
                text: normalize_text_spacing(&segment.text),
            },
        ));
    }
    durable_segments.sort_by_key(|(sequence, segment)| {
        (
            segment.start_ms,
            segment.end_ms.unwrap_or_default(),
            *sequence,
        )
    });
    let mut segments = durable_segments
        .into_iter()
        .map(|(_, segment)| segment)
        .collect::<Vec<_>>();
    normalize_finalized_segments(&mut segments);
    Ok(segments)
}

fn read_committed_speakers(
    output: &Path,
) -> Result<HashMap<String, String>, MeetingTranscriptionError> {
    let path = output.join("speaker-windows.jsonl");
    if !path.is_file() {
        return Ok(HashMap::new());
    }
    let journal =
        fs::read_to_string(path).map_err(|_| MeetingTranscriptionError::InvalidTranscript)?;
    let mut speakers = HashMap::new();
    for line in journal.lines().filter(|line| !line.trim().is_empty()) {
        let window: DurableSpeakerWindow =
            serde_json::from_str(line).map_err(|_| MeetingTranscriptionError::InvalidTranscript)?;
        for (segment_id, speaker) in window.assignments {
            if segment_id.is_empty() || !valid_speaker(&speaker) {
                return Err(MeetingTranscriptionError::InvalidTranscript);
            }
            speakers.insert(segment_id, speaker);
        }
    }
    Ok(speakers)
}

fn sample_to_ms(sample: u64, sample_rate: u64) -> Result<u64, MeetingTranscriptionError> {
    sample
        .checked_mul(1_000)
        .map(|value| value / sample_rate)
        .ok_or(MeetingTranscriptionError::InvalidTranscript)
}

fn normalize_durable_speaker(
    source: &str,
    speaker: &str,
) -> Result<String, MeetingTranscriptionError> {
    let default = match source {
        "mono" => "SPK0",
        "microphone" => "MIC-SPK0",
        "system" => "SYS-SPK0",
        _ => return Err(MeetingTranscriptionError::InvalidTranscript),
    };
    if speaker.is_empty() {
        return Ok(default.to_owned());
    }
    if !valid_speaker(speaker) {
        return Err(MeetingTranscriptionError::InvalidTranscript);
    }
    match source {
        "microphone" if !speaker.starts_with("MIC-") => Ok(format!("MIC-{speaker}")),
        "system" if !speaker.starts_with("SYS-") => Ok(format!("SYS-{speaker}")),
        _ => Ok(speaker.to_owned()),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DurableM4aCheckpoint {
    schema_version: u64,
    session_id: String,
    source: String,
    duration_samples: u64,
    m4a_byte_size: u64,
    m4a_sha256: String,
}

#[derive(Deserialize)]
struct DurableCaptureSession {
    session_id: String,
    source: String,
    state: String,
    captured_end_sample: u64,
}

fn verified_incremental_recording(
    output: &Path,
    session_id: &str,
    source: MeetingTranscriptionSource,
) -> Option<PathBuf> {
    let recording = output.join("recording.m4a");
    let checkpoint_path = output.join("recording.m4a.capture.json");
    let recording_metadata = fs::symlink_metadata(&recording).ok()?;
    let checkpoint_metadata = fs::symlink_metadata(&checkpoint_path).ok()?;
    if !recording_metadata.file_type().is_file()
        || recording_metadata.file_type().is_symlink()
        || !checkpoint_metadata.file_type().is_file()
        || checkpoint_metadata.file_type().is_symlink()
    {
        return None;
    }
    let checkpoint: DurableM4aCheckpoint =
        serde_json::from_slice(&fs::read(&checkpoint_path).ok()?).ok()?;
    let session: DurableCaptureSession =
        serde_json::from_slice(&fs::read(output.join("session.json")).ok()?).ok()?;
    let expected_source = match source {
        MeetingTranscriptionSource::OfflineLive => "offline",
        MeetingTranscriptionSource::OnlineLive => "online",
        MeetingTranscriptionSource::AudioUpload => return None,
    };
    if checkpoint.schema_version != 1
        || checkpoint.session_id != session_id
        || checkpoint.source != expected_source
        || checkpoint.duration_samples == 0
        || checkpoint.duration_samples != session.captured_end_sample
        || checkpoint.m4a_byte_size == 0
        || checkpoint.m4a_byte_size != recording_metadata.len()
        || checkpoint.m4a_sha256.len() != 64
        || session.session_id != session_id
        || session.source != expected_source
        || !matches!(session.state.as_str(), "capture-stopped" | "completed")
    {
        return None;
    }
    let mut file = fs::File::open(&recording).ok()?;
    let mut hasher = Sha256::new();
    let mut buffer = [0_u8; 64 * 1024];
    loop {
        let read = file.read(&mut buffer).ok()?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
    }
    if format!("{:x}", hasher.finalize()) != checkpoint.m4a_sha256.to_ascii_lowercase()
        || fs::metadata(&recording).ok()?.len() != checkpoint.m4a_byte_size
    {
        return None;
    }
    Some(recording)
}

#[cfg(test)]
mod durable_recording_tests {
    use super::*;
    use sha2::{Digest, Sha256};

    fn test_api_state() -> ApiState {
        let token = catalyst_local_api::CapabilityToken::generate().unwrap();
        ApiState::new(
            catalyst_local_api::RequestAuthenticator::new(token, ["http://tauri.localhost"]),
            catalyst_local_api::BootstrapSnapshot::new(
                "meeting-live-seal-test",
                catalyst_local_api::ProductState::Ready,
                36,
            ),
            catalyst_local_api::ProductSnapshot::new(
                1,
                catalyst_local_api::ProductState::Ready,
                catalyst_local_api::AccountSnapshot::active(),
                catalyst_local_api::RuntimeSnapshot::ready(36),
            ),
            catalyst_local_api::EventJournal::new("meeting-live-seal-test", 8),
        )
    }

    #[test]
    fn indexed_history_matches_canonical_recovery_order_and_normalization() {
        let temp = tempfile::tempdir().unwrap();
        fs::write(
            temp.path().join("session.json"),
            r#"{"captured_end_sample":48000,"sample_rate":16000,"session_id":"session-indexed","source":"offline","state":"completed","vad_consumed_sample":48000}"#,
        )
        .unwrap();
        fs::write(
            temp.path().join("segments.jsonl"),
            concat!(
                "{\"end_sample\":48000,\"segment_id\":\"segment-3\",\"sequence\":3,\"source\":\"mono\",\"speaker\":\"SPK0\",\"start_sample\":32000,\"text\":\"继续。\"}\n",
                "{\"end_sample\":24000,\"segment_id\":\"segment-2\",\"sequence\":2,\"source\":\"mono\",\"speaker\":\"SPK1\",\"start_sample\":16000,\"text\":\"，嗯\"}\n",
                "{\"end_sample\":16000,\"segment_id\":\"segment-1\",\"sequence\":1,\"source\":\"mono\",\"speaker\":\"SPK0\",\"start_sample\":0,\"text\":\"开始。\"}\n",
            ),
        )
        .unwrap();
        fs::write(
            temp.path().join("speaker-windows.jsonl"),
            "{\"assignments\":{\"segment-3\":\"SPK0\",\"retired-segment\":\"SPK1\"}}\n",
        )
        .unwrap();

        let canonical = read_recovered_live_segments(temp.path()).unwrap();
        let indexed = indexed_recovered_live_segments(
            temp.path(),
            "session-indexed",
            MeetingTranscriptionSource::OfflineLive,
        )
        .unwrap()
        .collect::<Result<Vec<_>, _>>()
        .unwrap();

        assert_eq!(indexed.len(), canonical.len());
        for (sequence, (indexed, canonical)) in indexed.iter().zip(canonical).enumerate() {
            assert_eq!(indexed.sequence, sequence as u64);
            assert_eq!(indexed.start_ms, canonical.start_ms);
            assert_eq!(indexed.end_ms, canonical.end_ms.unwrap());
            assert_eq!(indexed.speaker, canonical.speaker);
            assert_eq!(indexed.text, canonical.text);
        }
        assert!(
            fs::read_dir(temp.path())
                .unwrap()
                .filter_map(Result::ok)
                .all(|entry| !entry
                    .file_name()
                    .to_string_lossy()
                    .starts_with(".live-transcript-index-"))
        );
    }

    #[cfg(unix)]
    #[test]
    fn indexed_history_does_not_follow_a_predictable_staging_symlink() {
        use std::os::unix::fs::symlink;

        let temp = tempfile::tempdir().unwrap();
        fs::write(
            temp.path().join("session.json"),
            r#"{"captured_end_sample":16000,"sample_rate":16000,"session_id":"session-symlink","source":"offline","state":"completed","vad_consumed_sample":16000}"#,
        )
        .unwrap();
        fs::write(
            temp.path().join("segments.jsonl"),
            "{\"end_sample\":16000,\"segment_id\":\"segment-1\",\"sequence\":1,\"source\":\"mono\",\"speaker\":\"SPK0\",\"start_sample\":0,\"text\":\"内容\"}\n",
        )
        .unwrap();
        let external = temp.path().join("external.sqlite3");
        let external_db = rusqlite::Connection::open(&external).unwrap();
        external_db
            .execute_batch("CREATE TABLE sentinel(value TEXT);")
            .unwrap();
        drop(external_db);
        symlink(
            &external,
            temp.path().join(".live-transcript-index.sqlite3"),
        )
        .unwrap();

        assert!(
            indexed_recovered_live_segments(
                temp.path(),
                "session-symlink",
                MeetingTranscriptionSource::OfflineLive,
            )
            .is_ok()
        );
        let external_db = rusqlite::Connection::open(&external).unwrap();
        let sentinel_exists: bool = external_db
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE name = 'sentinel')",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert!(sentinel_exists);
    }

    #[test]
    fn finish_failure_can_publish_a_checkpoint_verified_incremental_m4a() {
        let temp = tempfile::tempdir().unwrap();
        let recording = b"durable incremental m4a";
        fs::write(temp.path().join("recording.m4a"), recording).unwrap();
        fs::write(
            temp.path().join("session.json"),
            r#"{"captured_end_sample":16000,"sample_rate":16000,"schema_version":1,"session_id":"session-1","source":"offline","state":"capture-stopped","vad_consumed_sample":0}"#,
        )
        .unwrap();
        fs::write(
            temp.path().join("recording.m4a.capture.json"),
            format!(
                r#"{{"durationSamples":16000,"m4aByteSize":{},"m4aSha256":"{:x}","microphonePcmSha256":null,"monoPcmSha256":"{}","schemaVersion":1,"sessionId":"session-1","source":"offline","systemPcmSha256":null}}"#,
                recording.len(),
                Sha256::digest(recording),
                "a".repeat(64),
            ),
        )
        .unwrap();

        assert_eq!(
            verified_incremental_recording(
                temp.path(),
                "session-1",
                MeetingTranscriptionSource::OfflineLive,
            ),
            Some(temp.path().join("recording.m4a")),
        );

        fs::write(temp.path().join("recording.m4a"), b"tampered").unwrap();
        assert_eq!(
            verified_incremental_recording(
                temp.path(),
                "session-1",
                MeetingTranscriptionSource::OfflineLive,
            ),
            None,
        );
    }

    #[tokio::test]
    async fn finish_failure_with_durable_m4a_remains_failed_and_exposes_recording() {
        let temp = tempfile::tempdir().unwrap();
        let recording = b"durable incremental m4a";
        let recording_path = temp.path().join("recording.m4a");
        fs::write(&recording_path, recording).unwrap();
        fs::write(
            temp.path().join("session.json"),
            r#"{"captured_end_sample":16000,"sample_rate":16000,"schema_version":1,"session_id":"session-1","source":"offline","state":"capture-stopped","vad_consumed_sample":0}"#,
        )
        .unwrap();
        fs::write(
            temp.path().join("recording.m4a.capture.json"),
            format!(
                r#"{{"durationSamples":16000,"m4aByteSize":{},"m4aSha256":"{:x}","microphonePcmSha256":null,"monoPcmSha256":"{}","schemaVersion":1,"sessionId":"session-1","source":"offline","systemPcmSha256":null}}"#,
                recording.len(),
                Sha256::digest(recording),
                "a".repeat(64),
            ),
        )
        .unwrap();
        let mut managed = ManagedSession {
            resource: MeetingTranscriptionResource::starting(
                "session-1",
                MeetingTranscriptionSource::OfflineLive,
            ),
            ..ManagedSession::default()
        };
        managed.resource.state = MeetingTranscriptionState::Transcribing;
        managed.output = Some(temp.path().to_path_buf());
        let shared = Arc::new(Mutex::new(managed));

        publish_live_finish_failure(
            &shared,
            &test_api_state(),
            "session-1",
            0,
            "meeting_transcription_finish_failed",
            true,
        )
        .await;

        let current = shared.lock().await;
        assert_eq!(current.resource.state, MeetingTranscriptionState::Failed);
        assert_eq!(current.resource.recording_paths, vec![recording_path]);
        assert!(current.resource.recording_available);
        assert_eq!(
            current.resource.error_code.as_deref(),
            Some("meeting_transcription_finish_failed")
        );
    }

    #[test]
    fn finish_failure_logs_only_a_bounded_safe_error_code() {
        assert_eq!(
            finish_error_code(
                br#"{"kind":"progress"}
{"code":"live_session_in_use","kind":"error","message":"private transcript"}
"#,
            ),
            Some("live_session_in_use".to_owned())
        );
        assert_eq!(
            finish_error_code(
                br#"{"code":"SECRET/token","kind":"error"}
"#
            ),
            None
        );
    }

    #[test]
    fn finish_failure_reason_is_limited_to_known_non_sensitive_values() {
        assert_eq!(
            finish_error_reason(
                br#"{"code":"live_finish_failed","kind":"error","message":"live transcript recovery failed"}
"#,
            ),
            Some("transcript_recovery_failed")
        );
        assert_eq!(
            finish_error_reason(
                br#"{"code":"live_finish_failed","kind":"error","message":"private transcript"}
"#,
            ),
            None
        );
    }
}
