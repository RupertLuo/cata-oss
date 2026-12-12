use super::*;

use catalyst_local_api::{
    MeetingTranscriptionContinueRequest, MeetingTranscriptionInspectionResource,
};
const LIVE_SAMPLE_RATE: u64 = 16_000;

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct FunAsrInspectionEvent {
    kind: String,
    session_id: String,
    source: String,
    state: String,
    sample_rate: u64,
    captured_end_sample: u64,
    mono_complete_samples: Option<u64>,
    microphone_complete_samples: Option<u64>,
    system_complete_samples: Option<u64>,
    recoverable: bool,
    error_code: Option<String>,
    failure_at_ms: Option<i64>,
}

impl LocalBackendMeetingTranscriptionPort {
    pub(super) async fn inspect_live_session(
        &self,
        session_id: &str,
    ) -> Result<MeetingTranscriptionInspectionResource, MeetingTranscriptionPortError> {
        let invocation = self
            .config
            .inspect_live_invocation(session_id)
            .map_err(map_port_error)?;
        let generation = next_process_generation();
        let (child, pid) = {
            let mut current = self.shared.lock().await;
            if !current.admission_open
                || active_state(current.resource.state)
                || current.child.is_some()
                || current.process_owner.is_some()
            {
                return Err(MeetingTranscriptionPortError::active());
            }
            current.generation = generation;
            current.stdout_failure_generation = None;
            current.stdout_reader_done_generation = None;
            current.process_owner = Some(ProcessOwner {
                generation,
                pid: None,
                phase: ProcessPhase::Inspect,
            });
            match spawn_inspection_command(&invocation) {
                Ok((child, pid)) => {
                    if !current.admission_open || current.generation != generation {
                        clear_process_owner(&mut current, generation, None);
                        return Err(MeetingTranscriptionPortError::active());
                    }
                    current.process_owner = Some(ProcessOwner {
                        generation,
                        pid: Some(pid),
                        phase: ProcessPhase::Inspect,
                    });
                    (child, pid)
                }
                Err(error) => {
                    clear_process_owner(&mut current, generation, None);
                    return Err(match error {
                        InspectionCommandFailure::Unavailable => {
                            MeetingTranscriptionPortError::unavailable()
                        }
                        _ => MeetingTranscriptionPortError::failed(),
                    });
                }
            }
        };
        let collected = run_inspection_command(
            child,
            pid,
            &invocation,
            self.live_inspection_timeout,
            self.process_terminator.as_ref(),
        )
        .await;
        {
            let mut current = self.shared.lock().await;
            if current.generation != generation {
                return Err(MeetingTranscriptionPortError::active());
            }
            if matches!(
                &collected,
                Err(InspectionCommandFailure::StdoutLineTooLarge {
                    cleanup_confirmed: false
                })
            ) {
                quarantine_process_owner(&mut current, generation, Some(pid));
            } else {
                clear_process_owner(&mut current, generation, Some(pid));
            }
        }
        let output = match collected {
            Ok(output) => output,
            Err(InspectionCommandFailure::StdoutLineTooLarge { .. }) => {
                let failed = {
                    let mut shared = self.shared.lock().await;
                    if shared.generation != generation
                        || active_state(shared.resource.state)
                        || shared.child.is_some()
                    {
                        return Err(MeetingTranscriptionPortError::active());
                    }
                    if shared.resource.session_id.as_deref() != Some(session_id) {
                        shared.resource = MeetingTranscriptionResource {
                            session_id: Some(session_id.to_owned()),
                            state: MeetingTranscriptionState::Failed,
                            ..MeetingTranscriptionResource::default()
                        };
                    } else {
                        shared.resource.state = MeetingTranscriptionState::Failed;
                    }
                    shared.output = Some(invocation.output.clone());
                    shared.preserve_output_on_start_failure = true;
                    shared.resource.recording_paths = recording_paths(&invocation.output);
                    shared.resource.recording_available =
                        !shared.resource.recording_paths.is_empty();
                    set_transcription_failure(&mut shared.resource, Some(STDOUT_LINE_TOO_LARGE));
                    shared.resource.clone()
                };
                publish(&self.api_state, &failed);
                return Err(MeetingTranscriptionPortError::failed());
            }
            Err(InspectionCommandFailure::Unavailable) => {
                return Err(MeetingTranscriptionPortError::unavailable());
            }
            Err(InspectionCommandFailure::Failed) => {
                return Err(MeetingTranscriptionPortError::failed());
            }
        };
        let event = output
            .stdout
            .split(|byte| *byte == b'\n')
            .filter(|line| !line.is_empty())
            .find_map(|line| serde_json::from_slice::<FunAsrInspectionEvent>(line).ok())
            .ok_or_else(MeetingTranscriptionPortError::failed)?;
        if event.kind != "live.inspection.completed"
            || event.session_id != session_id
            || event.sample_rate != LIVE_SAMPLE_RATE
            || event.state.is_empty()
        {
            return Err(MeetingTranscriptionPortError::failed());
        }
        let source = match event.source.as_str() {
            "offline" => MeetingTranscriptionSource::OfflineLive,
            "online" => MeetingTranscriptionSource::OnlineLive,
            _ => return Err(MeetingTranscriptionPortError::failed()),
        };
        let captured_samples = match source {
            MeetingTranscriptionSource::OfflineLive => event
                .mono_complete_samples
                .unwrap_or(event.captured_end_sample),
            MeetingTranscriptionSource::OnlineLive => event
                .microphone_complete_samples
                .unwrap_or_default()
                .max(event.system_complete_samples.unwrap_or_default()),
            MeetingTranscriptionSource::AudioUpload => unreachable!(),
        };
        let failure = inspection_failure(&event)?;
        let inspection = MeetingTranscriptionInspectionResource {
            session_id: event.session_id,
            source,
            state: event.state,
            captured_samples,
            microphone_samples: event.microphone_complete_samples,
            system_samples: event.system_complete_samples,
            recoverable: event.recoverable,
            error_code: event.error_code,
            failure,
        };
        if inspection.recoverable {
            let output = self
                .config
                .continue_live_invocation(session_id)
                .map_err(map_port_error)?
                .output;
            let elapsed_ms = inspection
                .captured_samples
                .saturating_mul(1_000)
                .checked_div(LIVE_SAMPLE_RATE)
                .unwrap_or_default();
            let segments = live_seal::read_interrupted_live_segments(&output).unwrap_or_default();
            let resource = {
                let mut shared = self.shared.lock().await;
                if !shared.admission_open
                    || shared.generation != generation
                    || active_state(shared.resource.state)
                    || shared.child.is_some()
                {
                    return Err(MeetingTranscriptionPortError::active());
                }
                shared.resource = MeetingTranscriptionResource {
                    session_id: Some(inspection.session_id.clone()),
                    source: Some(inspection.source),
                    state: MeetingTranscriptionState::Aborted,
                    elapsed_ms,
                    segments,
                    ..MeetingTranscriptionResource::default()
                };
                shared.output = Some(output);
                shared.elapsed_offset_ms = elapsed_ms;
                shared.preserve_output_on_start_failure = true;
                shared.resource.clone()
            };
            publish(&self.api_state, &resource);
        }
        if self.shared.lock().await.generation != generation {
            return Err(MeetingTranscriptionPortError::active());
        }
        Ok(inspection)
    }

    pub(super) async fn continue_live_session(
        &self,
        request: MeetingTranscriptionContinueRequest,
    ) -> Result<MeetingTranscriptionResource, MeetingTranscriptionPortError> {
        if !valid_session_id(&request.session_id) {
            return Err(MeetingTranscriptionPortError::invalid_request());
        }
        let inspection = self.inspect_live_session(&request.session_id).await?;
        if !inspection.recoverable {
            return Err(MeetingTranscriptionPortError::failed());
        }
        let invocation = self
            .config
            .continue_live_invocation(&request.session_id)
            .map_err(map_port_error)?;
        let elapsed_ms = inspection
            .captured_samples
            .saturating_mul(1_000)
            .checked_div(LIVE_SAMPLE_RATE)
            .unwrap_or_default();
        let generation = next_process_generation();
        let mut starting =
            MeetingTranscriptionResource::starting(&request.session_id, inspection.source);
        starting.elapsed_ms = elapsed_ms;
        starting.segments =
            live_seal::read_interrupted_live_segments(&invocation.output).unwrap_or_default();

        {
            let mut shared = self.shared.lock().await;
            if !shared.admission_open
                || self.abort_in_progress.load(Ordering::Acquire)
                || active_state(shared.resource.state)
                || shared.child.is_some()
            {
                return Err(MeetingTranscriptionPortError::active());
            }
            shared.resource = starting.clone();
            shared.started_at = None;
            shared.paused_at = None;
            shared.paused_duration = Duration::ZERO;
            shared.output = Some(invocation.output.clone());
            shared.segment_indices.clear();
            shared.process_owner = Some(ProcessOwner {
                generation,
                pid: None,
                phase: ProcessPhase::SpawnClaim,
            });
            shared.transcribing_started_at = None;
            shared.elapsed_offset_ms = elapsed_ms;
            shared.preserve_output_on_start_failure = true;
            shared.generation = generation;
            shared.stdout_failure_generation = None;
            shared.stdout_reader_done_generation = None;
        }
        publish(&self.api_state, &starting);

        let (mut command, pending_control) = match meeting_command(&invocation) {
            Ok(command) => command,
            Err(_) => {
                self.fail(
                    &request.session_id,
                    generation,
                    "meeting_funasr_spawn_failed",
                )
                .await;
                return Err(MeetingTranscriptionPortError::unavailable());
            }
        };
        command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        configure_meeting_command(&mut command);
        let mut child = match command.spawn() {
            Ok(child) => child,
            Err(_) => {
                self.fail(
                    &request.session_id,
                    generation,
                    "meeting_funasr_spawn_failed",
                )
                .await;
                return Err(MeetingTranscriptionPortError::failed());
            }
        };
        let Some(child_pid) = child.id() else {
            let _ = child.kill().await;
            self.fail(
                &request.session_id,
                generation,
                "meeting_funasr_spawn_failed",
            )
            .await;
            return Err(MeetingTranscriptionPortError::failed());
        };
        if attach_meeting_child(child_pid, pending_control).is_err() {
            let _ = child.kill().await;
            self.fail(
                &request.session_id,
                generation,
                "meeting_funasr_spawn_failed",
            )
            .await;
            return Err(MeetingTranscriptionPortError::failed());
        }
        let Some(stdout) = child.stdout.take() else {
            let _ = self.process_terminator.terminate_child(&mut child).await;
            self.fail(
                &request.session_id,
                generation,
                "meeting_funasr_spawn_failed",
            )
            .await;
            return Err(MeetingTranscriptionPortError::failed());
        };
        let Some(stderr) = child.stderr.take() else {
            let _ = self.process_terminator.terminate_child(&mut child).await;
            self.fail(
                &request.session_id,
                generation,
                "meeting_funasr_spawn_failed",
            )
            .await;
            return Err(MeetingTranscriptionPortError::failed());
        };
        let stderr_tail = new_stderr_tail();
        spawn_stderr_reader(stderr, Arc::clone(&stderr_tail));
        let mut spawned_child = Some(child);
        let installed = {
            let mut shared = self.shared.lock().await;
            if shared.resource.session_id.as_deref() != Some(request.session_id.as_str())
                || !shared.admission_open
                || shared.generation != generation
            {
                false
            } else {
                // Replaces the tail of the process this one continues from, so a later failure
                // reports the stderr of the run that actually failed.
                shared.stderr_tail = Some(Arc::clone(&stderr_tail));
                shared.process_owner = Some(ProcessOwner {
                    generation,
                    pid: Some(child_pid),
                    phase: ProcessPhase::Running,
                });
                shared.child = spawned_child.take();
                true
            }
        };
        if !installed {
            if let Some(child) = spawned_child.as_mut() {
                let _ = self.process_terminator.terminate_child(child).await;
            }
            let mut shared = self.shared.lock().await;
            clear_process_owner(&mut shared, generation, None);
            return Err(MeetingTranscriptionPortError::active());
        }
        spawn_stdout_reader(
            stdout,
            Arc::clone(&self.shared),
            self.api_state.clone(),
            Arc::clone(&self.process_terminator),
            request.session_id.clone(),
            generation,
            invocation.stdout_line_limit,
        );
        spawn_live_process_watcher(
            Arc::clone(&self.shared),
            self.api_state.clone(),
            Arc::clone(&self.process_terminator),
            request.session_id.clone(),
            generation,
            invocation.output,
            self.live_start_timeout,
        );
        self.wait_for_live_start(&request.session_id, generation)
            .await
    }

    pub(super) async fn interrupt_live_session(
        &self,
    ) -> Result<MeetingTranscriptionResource, MeetingTranscriptionPortError> {
        let (mut child, session_id, generation, pid) = {
            let mut shared = self.shared.lock().await;
            if !matches!(
                shared.resource.source,
                Some(
                    MeetingTranscriptionSource::OfflineLive
                        | MeetingTranscriptionSource::OnlineLive
                )
            ) || !matches!(
                shared.resource.state,
                MeetingTranscriptionState::Starting
                    | MeetingTranscriptionState::Recording
                    | MeetingTranscriptionState::Paused
            ) {
                return Err(MeetingTranscriptionPortError::invalid_request());
            }
            let generation = shared.generation;
            let pid = shared
                .child
                .as_ref()
                .and_then(Child::id)
                .ok_or_else(MeetingTranscriptionPortError::invalid_request)?;
            let session_id = shared
                .resource
                .session_id
                .clone()
                .ok_or_else(MeetingTranscriptionPortError::failed)?;
            shared.resource.state = MeetingTranscriptionState::Stopping;
            shared.process_owner = Some(ProcessOwner {
                generation,
                pid: Some(pid),
                phase: ProcessPhase::InterruptWait,
            });
            let child = shared
                .child
                .take()
                .ok_or_else(MeetingTranscriptionPortError::invalid_request)?;
            finish_pause(&mut shared);
            update_elapsed(&mut shared);
            (child, session_id, generation, pid)
        };
        publish(&self.api_state, &self.current().await);

        let flush = async {
            let stdin = child
                .stdin
                .as_mut()
                .ok_or_else(MeetingTranscriptionPortError::failed)?;
            stdin
                .write_all(b"{\"schema\":1,\"command\":\"interrupt\"}\n")
                .await
                .map_err(|_| MeetingTranscriptionPortError::failed())?;
            stdin
                .shutdown()
                .await
                .map_err(|_| MeetingTranscriptionPortError::failed())?;
            tokio::time::timeout(Duration::from_secs(10), child.wait())
                .await
                .map_err(|_| MeetingTranscriptionPortError::failed())?
                .map_err(|_| MeetingTranscriptionPortError::failed())
        }
        .await;
        if flush.is_err() {
            let _ = self.process_terminator.terminate_child(&mut child).await;
        } else {
            let _ = self.process_terminator.terminate_pid(pid).await;
        }
        if wait_for_stdout_settlement(&self.shared, &session_id, generation).await
            == StdoutSettlement::TimedOut
        {
            let mut shared = self.shared.lock().await;
            clear_process_owner(&mut shared, generation, Some(pid));
            return Err(MeetingTranscriptionPortError::failed());
        }
        let resource = {
            let mut shared = self.shared.lock().await;
            if shared.resource.session_id.as_deref() != Some(session_id.as_str())
                || shared.generation != generation
            {
                clear_process_owner(&mut shared, generation, Some(pid));
                return Err(MeetingTranscriptionPortError::active());
            }
            shared.child = None;
            clear_process_owner(&mut shared, generation, None);
            if shared.stdout_failure_generation == Some(generation) {
                return Err(MeetingTranscriptionPortError::failed());
            }
            shared.resource.state = MeetingTranscriptionState::Aborted;
            shared.resource.progress = None;
            set_transcription_failure(
                &mut shared.resource,
                flush.is_err().then_some("meeting_live_interrupt_failed"),
            );
            update_elapsed(&mut shared);
            shared.resource.clone()
        };
        publish(&self.api_state, &resource);
        flush.map(|_| resource)
    }

    pub(super) async fn finalize_interrupted_live_session(
        &self,
        request: MeetingTranscriptionContinueRequest,
    ) -> Result<MeetingTranscriptionResource, MeetingTranscriptionPortError> {
        if !valid_session_id(&request.session_id) {
            return Err(MeetingTranscriptionPortError::invalid_request());
        }
        {
            let shared = self.shared.lock().await;
            if shared.resource.session_id.as_deref() == Some(request.session_id.as_str())
                && shared.resource.state == MeetingTranscriptionState::Completed
            {
                return Ok(shared.resource.clone());
            }
        }
        let inspection = self.inspect_live_session(&request.session_id).await?;
        let completed_durable = inspection.state == "completed";
        if !inspection.recoverable && !completed_durable {
            return Err(MeetingTranscriptionPortError::failed());
        }
        let output = self.config.root().join(&request.session_id);
        let elapsed_ms = inspection
            .captured_samples
            .saturating_mul(1_000)
            .checked_div(LIVE_SAMPLE_RATE)
            .unwrap_or_default();
        let finish_invocation = match self.config.finish_live_invocation(&output) {
            Ok(invocation) => invocation,
            Err(_) => {
                let failed = {
                    let mut shared = self.shared.lock().await;
                    if !shared.admission_open
                        || active_state(shared.resource.state)
                        || shared.child.is_some()
                    {
                        return Err(MeetingTranscriptionPortError::active());
                    }
                    shared.resource = interrupted_finish_resource(
                        &request.session_id,
                        inspection.source,
                        MeetingTranscriptionState::Failed,
                        elapsed_ms,
                    );
                    set_transcription_failure(
                        &mut shared.resource,
                        Some("meeting_live_finish_failed"),
                    );
                    shared.output = Some(output);
                    shared.elapsed_offset_ms = elapsed_ms;
                    shared.preserve_output_on_start_failure = true;
                    shared.resource.clone()
                };
                publish(&self.api_state, &failed);
                return Err(MeetingTranscriptionPortError::failed());
            }
        };
        let claimed = {
            let mut shared = self.shared.lock().await;
            if !shared.admission_open
                || active_state(shared.resource.state)
                || shared.child.is_some()
                || shared.process_owner.is_some()
            {
                return Err(MeetingTranscriptionPortError::active());
            }
            shared.resource = interrupted_finish_resource(
                &request.session_id,
                inspection.source,
                MeetingTranscriptionState::Stopping,
                elapsed_ms,
            );
            shared.output = Some(output.clone());
            shared.elapsed_offset_ms = elapsed_ms;
            shared.preserve_output_on_start_failure = true;
            let generation = next_process_generation();
            shared.generation = generation;
            shared.stdout_failure_generation = None;
            shared.stdout_reader_done_generation = None;
            shared.process_owner = Some(ProcessOwner {
                generation,
                pid: None,
                phase: ProcessPhase::FinishWait,
            });
            // Keep the ownership transition, process spawn, and real PID installation in one
            // critical section. Shutdown must never observe Stopping without the child it owns.
            match live_seal::spawn_finish_live_command(&finish_invocation, &request.session_id) {
                Ok((child, pid)) => {
                    shared.process_owner = Some(ProcessOwner {
                        generation,
                        pid: Some(pid),
                        phase: ProcessPhase::FinishWait,
                    });
                    Ok((child, pid, generation, shared.resource.clone()))
                }
                Err(_) => {
                    clear_process_owner(&mut shared, generation, None);
                    shared.resource.state = MeetingTranscriptionState::Failed;
                    set_transcription_failure(
                        &mut shared.resource,
                        Some("meeting_live_finish_failed"),
                    );
                    shared.resource.recording_paths.clear();
                    shared.resource.recording_available = false;
                    Err(shared.resource.clone())
                }
            }
        };
        let (child, pid, generation, stopping) = match claimed {
            Ok(claimed) => claimed,
            Err(failed) => {
                publish(&self.api_state, &failed);
                return Err(MeetingTranscriptionPortError::failed());
            }
        };
        publish(&self.api_state, &stopping);

        let shared = Arc::clone(&self.shared);
        let api_state = self.api_state.clone();
        let session_id = request.session_id;
        let caller_session_id = session_id.clone();
        let process_terminator = Arc::clone(&self.process_terminator);
        // The background task owns the child and every terminal settlement. Dropping the public
        // finalize_live future only detaches this JoinHandle; it cannot drop the finalizer child.
        let finalizer = tokio::spawn(async move {
            finish_claimed_interrupted_live_session(
                child,
                pid,
                finish_invocation,
                shared,
                api_state,
                session_id,
                inspection.source,
                generation,
                process_terminator,
            )
            .await
        });
        match finalizer.await {
            Ok(result) => result,
            Err(_) => {
                live_seal::publish_live_finish_failure(
                    &self.shared,
                    &self.api_state,
                    &caller_session_id,
                    generation,
                    "meeting_live_finish_failed",
                    false,
                )
                .await;
                Err(MeetingTranscriptionPortError::failed())
            }
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum InspectionCommandFailure {
    Unavailable,
    Failed,
    StdoutLineTooLarge { cleanup_confirmed: bool },
}

async fn run_inspection_command(
    mut child: Child,
    pid: u32,
    invocation: &FunAsrInvocation,
    timeout: Duration,
    process_terminator: &dyn MeetingProcessTerminator,
) -> Result<std::process::Output, InspectionCommandFailure> {
    let stdout = child
        .stdout
        .take()
        .ok_or(InspectionCommandFailure::Unavailable)?;
    let line_limit = invocation.stdout_line_limit;
    let mut stdout_reader = tokio::spawn(async move {
        read_bounded_stdout_to_end(&mut BufReader::new(stdout), line_limit).await
    });
    match tokio::time::timeout(timeout, async {
        tokio::select! {
            read = &mut stdout_reader => {
                let stdout = read.map_err(|_| InspectionCommandFailure::Unavailable)?;
                match stdout {
                    Ok(stdout) => {
                        let status = child.wait().await.map_err(|_| InspectionCommandFailure::Unavailable)?;
                        Ok((status, stdout))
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
                            tracing::error!(pid, "oversize meeting inspection process was not confirmed stopped");
                        }
                        Err(InspectionCommandFailure::StdoutLineTooLarge { cleanup_confirmed })
                    }
                    Err(_) => Err(InspectionCommandFailure::Unavailable),
                }
            }
            status = child.wait() => {
                let status = status.map_err(|_| InspectionCommandFailure::Unavailable)?;
                let stdout = match (&mut stdout_reader)
                    .await
                    .map_err(|_| InspectionCommandFailure::Unavailable)?
                {
                    Ok(stdout) => stdout,
                    Err(MeetingTranscriptionError::StdoutLineTooLarge) => {
                        let cleanup_confirmed = terminate_pid_bounded(
                            pid,
                            process_terminator,
                            PROCESS_CLEANUP_TIMEOUT,
                        )
                        .await;
                        return Err(InspectionCommandFailure::StdoutLineTooLarge {
                            cleanup_confirmed,
                        });
                    }
                    Err(_) => return Err(InspectionCommandFailure::Unavailable),
                };
                Ok((status, stdout))
            }
        }
    })
    .await
    {
        Ok(Ok((status, stdout))) => Ok(std::process::Output {
            status,
            stdout,
            stderr: Vec::new(),
        }),
        Ok(Err(error)) => Err(error),
        Err(_) => {
            stdout_reader.abort();
            let cleanup_timeout = timeout.min(Duration::from_secs(2));
            let terminated = matches!(
                tokio::time::timeout(
                    cleanup_timeout,
                    process_terminator.terminate_child(&mut child),
                )
                .await,
                Ok(Ok(()))
            );
            let reaped = terminated
                || matches!(
                    tokio::time::timeout(cleanup_timeout, child.wait()).await,
                    Ok(Ok(_))
                );
            if !terminated || !reaped {
                tracing::error!(
                    pid,
                    terminated,
                    reaped,
                    "hung meeting inspection process tree was not confirmed stopped"
                );
                return Err(InspectionCommandFailure::Unavailable);
            }
            Err(InspectionCommandFailure::Failed)
        }
    }
}

fn spawn_inspection_command(
    invocation: &FunAsrInvocation,
) -> Result<(Child, u32), InspectionCommandFailure> {
    let (mut command, pending_control) =
        meeting_command(invocation).map_err(|_| InspectionCommandFailure::Unavailable)?;
    command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    configure_meeting_command(&mut command);
    let mut child = command
        .spawn()
        .map_err(|_| InspectionCommandFailure::Unavailable)?;
    let pid = child.id().ok_or(InspectionCommandFailure::Unavailable)?;
    if attach_meeting_child(pid, pending_control).is_err() {
        let _ = child.start_kill();
        return Err(InspectionCommandFailure::Unavailable);
    }
    Ok((child, pid))
}

#[cfg(test)]
mod inspection_timeout_tests {
    use super::*;

    #[cfg(windows)]
    struct TestProcessTreeTerminator;

    #[cfg(windows)]
    impl MeetingProcessTerminator for TestProcessTreeTerminator {
        fn terminate_child<'a>(&'a self, child: &'a mut Child) -> TerminationFuture<'a> {
            Box::pin(async move {
                let pid = child
                    .id()
                    .ok_or_else(|| std::io::Error::other("test child pid unavailable"))?;
                self.terminate_pid(pid).await?;
                child.wait().await?;
                Ok(())
            })
        }

        fn terminate_pid(&self, pid: u32) -> TerminationFuture<'_> {
            Box::pin(async move {
                let status = Command::new("taskkill.exe")
                    .args(["/PID", &pid.to_string(), "/T", "/F"])
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .status()
                    .await?;
                if status.success() {
                    Ok(())
                } else {
                    Err(std::io::Error::other("test process-tree cleanup failed"))
                }
            })
        }
    }

    #[tokio::test]
    async fn bounded_inspection_kills_a_hung_command() {
        #[cfg(windows)]
        let (invocation, child_pid_file, _temp) = {
            let temp = tempfile::tempdir().expect("create inspection fixture");
            let script = temp.path().join("hung-inspection.ps1");
            let child_pid_file = temp.path().join("child.pid");
            std::fs::write(
                &script,
                r#"$child = Start-Process powershell.exe -ArgumentList @('-NoProfile', '-Command', 'Start-Sleep -Seconds 60') -PassThru
Set-Content -LiteralPath $args[0] -Value $child.Id
Wait-Process -Id $child.Id
"#,
            )
            .expect("write inspection fixture");
            (
                FunAsrInvocation {
                    program: "powershell.exe".into(),
                    args: vec![
                        "-NoProfile".to_owned(),
                        "-NonInteractive".to_owned(),
                        "-ExecutionPolicy".to_owned(),
                        "Bypass".to_owned(),
                        "-File".to_owned(),
                        script.to_string_lossy().into_owned(),
                        child_pid_file.to_string_lossy().into_owned(),
                    ],
                    output: temp.path().to_owned(),
                    stdout_line_limit: DEFAULT_STDOUT_LINE_LIMIT,
                    process_supervisor: None,
                },
                child_pid_file,
                temp,
            )
        };
        #[cfg(not(windows))]
        let invocation = FunAsrInvocation {
            program: "/bin/sleep".into(),
            args: vec!["60".to_owned()],
            output: std::env::temp_dir(),
            stdout_line_limit: DEFAULT_STDOUT_LINE_LIMIT,
            process_supervisor: None,
        };
        let started = Instant::now();
        #[cfg(windows)]
        let (child, pid) = {
            let mut command = Command::new(&invocation.program);
            command
                .args(&invocation.args)
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::null());
            configure_meeting_command(&mut command);
            let child = command.spawn().expect("spawn raw test inspection");
            let pid = child.id().expect("raw test inspection pid");
            (child, pid)
        };
        #[cfg(not(windows))]
        let (child, pid) = spawn_inspection_command(&invocation).expect("spawn inspection");
        #[cfg(windows)]
        let process_terminator = TestProcessTreeTerminator;
        #[cfg(not(windows))]
        let process_terminator = SystemMeetingProcessTerminator;
        let result = run_inspection_command(
            child,
            pid,
            &invocation,
            Duration::from_millis(500),
            &process_terminator,
        )
        .await;

        assert!(result.is_err());
        assert!(started.elapsed() < Duration::from_secs(2));
        #[cfg(windows)]
        {
            let child_pid = std::fs::read_to_string(&child_pid_file)
                .expect("read inspection child pid")
                .trim()
                .parse::<u32>()
                .expect("parse inspection child pid");
            let child_check = format!(
                "if (Get-Process -Id {child_pid} -ErrorAction SilentlyContinue) {{ exit 1 }}"
            );
            assert!(
                Command::new("powershell.exe")
                    .args(["-NoProfile", "-Command", child_check.as_str()])
                    .status()
                    .await
                    .expect("check inspection child")
                    .success(),
                "inspection timeout should terminate the descendant process"
            );
        }
    }
}

fn interrupted_finish_resource(
    session_id: &str,
    source: MeetingTranscriptionSource,
    state: MeetingTranscriptionState,
    elapsed_ms: u64,
) -> MeetingTranscriptionResource {
    MeetingTranscriptionResource {
        session_id: Some(session_id.to_owned()),
        source: Some(source),
        state,
        elapsed_ms,
        ..MeetingTranscriptionResource::default()
    }
}

#[allow(
    clippy::too_many_arguments,
    reason = "live-session recovery keeps process ownership, API state, and generation fencing explicit"
)]
async fn finish_claimed_interrupted_live_session(
    child: Child,
    pid: u32,
    invocation: FunAsrInvocation,
    shared: Arc<Mutex<ManagedSession>>,
    api_state: ApiState,
    session_id: String,
    source: MeetingTranscriptionSource,
    generation: u64,
    process_terminator: Arc<dyn MeetingProcessTerminator>,
) -> Result<MeetingTranscriptionResource, MeetingTranscriptionPortError> {
    let recording = match live_seal::collect_finish_live_command(
        child,
        pid,
        &invocation,
        &session_id,
        source,
        process_terminator.as_ref(),
    )
    .await
    {
        Ok(recording) => recording,
        Err(failure) => {
            if failure.cleanup_failed {
                let mut current = shared.lock().await;
                quarantine_process_owner(&mut current, generation, Some(pid));
            }
            let code = if matches!(failure.error, MeetingTranscriptionError::StdoutLineTooLarge) {
                STDOUT_LINE_TOO_LARGE
            } else {
                "meeting_live_finish_failed"
            };
            live_seal::publish_live_finish_failure(
                &shared,
                &api_state,
                &session_id,
                generation,
                code,
                false,
            )
            .await;
            return Err(MeetingTranscriptionPortError::failed());
        }
    };
    // A valid M4A must remain publishable even if transcript enrichment is damaged.
    let recovered_segments = live_seal::read_recovered_live_segments(&invocation.output).ok();
    let resource = {
        let mut shared = shared.lock().await;
        if shared.resource.session_id.as_deref() != Some(session_id.as_str())
            || shared.generation != generation
            || shared.resource.state != MeetingTranscriptionState::Stopping
            || shared.stdout_failure_generation == Some(generation)
        {
            clear_process_owner(&mut shared, generation, Some(pid));
            return Err(MeetingTranscriptionPortError::active());
        }
        shared.resource.state = MeetingTranscriptionState::Completed;
        if let Some(segments) = recovered_segments {
            shared.resource.segments = segments;
        }
        shared.resource.transcript_path = None;
        shared.resource.progress = None;
        shared.resource.recording_paths = vec![recording];
        shared.resource.recording_available = true;
        set_transcription_failure(&mut shared.resource, None);
        clear_process_owner(&mut shared, generation, Some(pid));
        shared.resource.clone()
    };
    publish(&api_state, &resource);
    Ok(resource)
}

fn inspection_failure(
    event: &FunAsrInspectionEvent,
) -> Result<Option<FailureSnapshotResource>, MeetingTranscriptionPortError> {
    match event.error_code.as_deref() {
        Some(code) => {
            let Some(occurred_at_ms) = event.failure_at_ms else {
                return Ok(None);
            };
            if !(0..=catalyst_local_api::MAX_PUBLIC_TIMESTAMP_MS).contains(&occurred_at_ms) {
                return Err(MeetingTranscriptionPortError::failed());
            }
            Ok(Some(transcription_failure_snapshot_at(
                code,
                occurred_at_ms,
            )))
        }
        None => {
            if event.failure_at_ms.is_some() {
                return Err(MeetingTranscriptionPortError::failed());
            }
            Ok(None)
        }
    }
}

#[cfg(test)]
mod failure_time_tests {
    use super::*;

    fn event(error_code: Option<&str>, failure_at_ms: Option<i64>) -> FunAsrInspectionEvent {
        FunAsrInspectionEvent {
            kind: "live.inspection.completed".into(),
            session_id: "session".into(),
            source: "offline".into(),
            state: "capture-stopped".into(),
            sample_rate: LIVE_SAMPLE_RATE,
            captured_end_sample: 0,
            mono_complete_samples: Some(0),
            microphone_complete_samples: None,
            system_complete_samples: None,
            recoverable: true,
            error_code: error_code.map(str::to_owned),
            failure_at_ms,
        }
    }

    #[test]
    fn durable_inspection_uses_only_its_persisted_failure_time() {
        let failure = inspection_failure(&event(Some("capture_failed"), Some(42)))
            .unwrap()
            .unwrap();
        assert_eq!(failure.occurred_at_ms, 42);
        assert_eq!(
            inspection_failure(&event(Some("capture_failed"), None)).unwrap(),
            None
        );
        assert!(inspection_failure(&event(None, Some(42))).is_err());
    }
}
