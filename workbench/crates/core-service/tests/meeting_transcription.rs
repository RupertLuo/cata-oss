use std::fs;
#[cfg(unix)]
use std::io;
use std::path::{Path, PathBuf};
#[cfg(unix)]
use std::sync::Arc;
#[cfg(unix)]
use std::sync::Mutex as StdMutex;
#[cfg(unix)]
use std::sync::atomic::{AtomicUsize, Ordering};
#[cfg(unix)]
use std::time::Duration;

#[cfg(unix)]
use catalyst_core_service::{
    LocalBackendMeetingTranscriptionPort, MeetingProcessTerminator, TerminationFuture,
    run_finish_live_command,
};
use catalyst_core_service::{
    MeetingTranscriptionConfig, ParsedMeetingStreamEvent, parse_stream_event,
    read_final_transcript, read_final_transcript_after_exit, select_finished_live_recording,
};
#[cfg(unix)]
use catalyst_local_api::{
    AccountSnapshot, ApiState, BootstrapSnapshot, CapabilityToken, EventJournal,
    MeetingTranscriptionContinueRequest, MeetingTranscriptionPort, MeetingTranscriptionState,
    ProductSnapshot, ProductState, RequestAuthenticator, RuntimeSnapshot,
};
use catalyst_local_api::{
    MeetingTranscriptSegmentResource, MeetingTranscriptionSource, MeetingTranscriptionStartRequest,
};
use tempfile::TempDir;
#[cfg(unix)]
use tokio::process::{Child, Command};
#[cfg(unix)]
use tokio::sync::Notify;

#[cfg(unix)]
const ASYNC_EVENT_TIMEOUT: Duration = Duration::from_secs(5);

struct Fixture {
    _temp: TempDir,
    config: MeetingTranscriptionConfig,
    audio: PathBuf,
}

fn fixture() -> Fixture {
    let temp = tempfile::tempdir().expect("tempdir");
    let binary = temp.path().join("funasr");
    let config_path = temp.path().join("config.json");
    let audio = temp.path().join("meeting.m4a");
    fs::write(&binary, "fixture").expect("binary");
    fs::write(&config_path, "{}").expect("config");
    fs::write(&audio, "audio").expect("audio");
    let config = MeetingTranscriptionConfig::new(
        binary,
        config_path,
        temp.path().join("meeting-transcriptions-v1"),
    )
    .expect("valid config");
    Fixture {
        _temp: temp,
        config,
        audio,
    }
}

/// The host resolves the process supervisor once and passes it in; every FunASR
/// launch must carry that exact path instead of re-deriving one from the core
/// executable's directory, which does not hold in a source-development layout.
#[test]
fn every_invocation_carries_the_supervisor_the_host_resolved() {
    let fixture = fixture();
    let supervisor = fixture._temp.path().join("Catalyst Process Supervisor.exe");
    fs::write(&supervisor, "fixture").expect("supervisor");
    let config = fixture
        .config
        .clone()
        .with_process_supervisor(Some(supervisor.clone()));
    let live = config
        .invocation(
            "session-supervisor",
            &MeetingTranscriptionStartRequest {
                source: MeetingTranscriptionSource::OfflineLive,
                input_path: None,
            },
        )
        .expect("invocation");
    fs::create_dir_all(&live.output).expect("session output");

    assert_eq!(
        live.process_supervisor.as_deref(),
        Some(supervisor.as_path())
    );
    assert_eq!(
        config
            .continue_live_invocation("session-supervisor")
            .expect("continue invocation")
            .process_supervisor
            .as_deref(),
        Some(supervisor.as_path())
    );
    assert_eq!(
        config
            .inspect_live_invocation("session-supervisor")
            .expect("inspect invocation")
            .process_supervisor
            .as_deref(),
        Some(supervisor.as_path())
    );
    assert_eq!(
        config
            .finish_live_invocation(&live.output)
            .expect("finish invocation")
            .process_supervisor
            .as_deref(),
        Some(supervisor.as_path())
    );
    // A core started without a supervisor keeps the development fallback.
    assert_eq!(
        fixture
            .config
            .invocation(
                "session-supervisor",
                &MeetingTranscriptionStartRequest {
                    source: MeetingTranscriptionSource::OfflineLive,
                    input_path: None,
                },
            )
            .expect("invocation")
            .process_supervisor,
        None
    );
}

#[test]
fn online_live_uses_conference_and_isolated_output() {
    let fixture = fixture();
    let invocation = fixture
        .config
        .invocation(
            "session-1",
            &MeetingTranscriptionStartRequest {
                source: MeetingTranscriptionSource::OnlineLive,
                input_path: None,
            },
        )
        .expect("invocation");
    assert_eq!(invocation.program, fixture.config.binary());
    assert_eq!(
        invocation.args,
        vec![
            "listen",
            "--conference",
            "--speaker",
            "--jsonl-events",
            "--control-stdin",
            "--session-id",
            "session-1",
            "--config",
            fixture.config.config().to_str().unwrap(),
            "--output",
            fixture.config.root().join("session-1").to_str().unwrap(),
        ]
    );
}

#[test]
fn finish_live_invocation_uses_the_strict_m4a_boundary() {
    let fixture = fixture();
    let output = fixture.config.root().join("session-finished");
    fs::create_dir_all(&output).unwrap();

    let invocation = fixture.config.finish_live_invocation(&output).unwrap();

    assert_eq!(invocation.program, fixture.config.binary());
    assert_eq!(
        invocation.args,
        vec![
            "finish-live",
            "--output",
            output.canonicalize().unwrap().to_str().unwrap(),
            "--config",
            fixture.config.config().to_str().unwrap(),
            "--m4a",
            "--jsonl-events",
        ]
    );
    assert!(
        invocation
            .args
            .iter()
            .all(|argument| argument != "recover-live" && argument != "seal-live")
    );
}

#[test]
fn finish_live_invocation_maps_invalid_output_paths_to_the_finish_failure_code() {
    let fixture = fixture();
    let missing = fixture.config.root().join("missing-session");
    let not_a_directory = fixture.config.root().join("not-a-directory");
    let outside = fixture
        .config
        .root()
        .parent()
        .unwrap()
        .join("outside-session");
    fs::write(&not_a_directory, "not a directory").unwrap();
    fs::create_dir_all(&outside).unwrap();

    for output in [&missing, &not_a_directory, &outside] {
        let error = fixture.config.finish_live_invocation(output).unwrap_err();
        assert_eq!(error.code(), "meeting_live_finish_failed");
    }
}

#[cfg(target_os = "linux")]
#[test]
fn finish_live_invocation_maps_non_unicode_output_and_config_paths_to_the_finish_failure_code() {
    use std::ffi::OsString;
    use std::os::unix::ffi::OsStringExt;

    let fixture = fixture();
    let non_unicode_output = fixture
        .config
        .root()
        .join(OsString::from_vec(b"session-\xff".to_vec()));
    fs::create_dir_all(&non_unicode_output).unwrap();
    let output_error = fixture
        .config
        .finish_live_invocation(&non_unicode_output)
        .unwrap_err();
    assert_eq!(output_error.code(), "meeting_live_finish_failed");

    let temp = tempfile::tempdir().unwrap();
    let binary = temp.path().join("funasr");
    let non_unicode_config = temp
        .path()
        .join(OsString::from_vec(b"config-\xff.json".to_vec()));
    fs::write(&binary, "fixture").unwrap();
    fs::write(&non_unicode_config, "{}").unwrap();
    let config = MeetingTranscriptionConfig::new(
        binary,
        non_unicode_config,
        temp.path().join("meeting-transcriptions-v1"),
    )
    .unwrap();
    let output = config.root().join("session-finished");
    fs::create_dir_all(&output).unwrap();

    let config_error = config.finish_live_invocation(&output).unwrap_err();
    assert_eq!(config_error.code(), "meeting_live_finish_failed");
}

#[test]
fn finish_live_selector_accepts_one_matching_playback_artifact() {
    let fixture = fixture();
    let output = fixture.config.root().join("session-finished");
    fs::create_dir_all(&output).unwrap();
    let recording = output.join("recording.m4a");
    fs::write(&recording, "m4a").unwrap();

    let selected = select_finished_live_recording(
        true,
        br#"{"kind":"live.finished","sessionId":"session-finished","state":"completed","manifestPath":"artifacts.json","artifacts":[{"role":"authoritative","source":"microphone","path":"recording-microphone.wav"},{"role":"playback","source":"microphone","path":"recording.m4a"}]}"#,
        "session-finished",
        MeetingTranscriptionSource::OfflineLive,
        &output,
    )
    .unwrap();

    assert_eq!(selected, recording.canonicalize().unwrap());
}

#[test]
fn finish_live_selector_rejects_invalid_finish_events_and_playback_paths() {
    let fixture = fixture();
    let output = fixture.config.root().join("session-finished");
    let outside = fixture.config.root().join("outside.m4a");
    fs::create_dir_all(&output).unwrap();
    fs::write(output.join("recording.m4a"), "m4a").unwrap();
    fs::write(output.join("recording.wav"), "wav").unwrap();
    fs::write(output.join("recording.tmp.m4a"), "temporary m4a").unwrap();
    fs::write(&outside, "outside m4a").unwrap();

    let event = |session_id: &str, state: &str, artifacts: &str| {
        format!(
            r#"{{"kind":"live.finished","sessionId":"{session_id}","state":"{state}","manifestPath":"artifacts.json","artifacts":[{artifacts}]}}"#
        )
    };
    let playback = |source: &str, path: &str| {
        serde_json::json!({"role": "playback", "source": source, "path": path}).to_string()
    };
    let valid = event(
        "session-finished",
        "completed",
        &playback("microphone", "recording.m4a"),
    );
    let duplicate = format!(
        "{valid}\n{}",
        event(
            "session-finished",
            "completed",
            &playback("microphone", "recording.m4a")
        )
    );

    let cases = vec![
        (
            false,
            valid.clone(),
            MeetingTranscriptionSource::OfflineLive,
        ),
        (true, String::new(), MeetingTranscriptionSource::OfflineLive),
        (true, duplicate, MeetingTranscriptionSource::OfflineLive),
        (
            true,
            event(
                "another-session",
                "completed",
                &playback("microphone", "recording.m4a"),
            ),
            MeetingTranscriptionSource::OfflineLive,
        ),
        (
            true,
            event(
                "session-finished",
                "capture-stopped",
                &playback("microphone", "recording.m4a"),
            ),
            MeetingTranscriptionSource::OfflineLive,
        ),
        (
            true,
            event(
                "session-finished",
                "completed",
                r#"{"role":"authoritative","source":"microphone","path":"recording-microphone.wav"}"#,
            ),
            MeetingTranscriptionSource::OfflineLive,
        ),
        (
            true,
            event(
                "session-finished",
                "completed",
                &format!(
                    "{},{}",
                    playback("microphone", "recording.m4a"),
                    playback("microphone", "recording.m4a")
                ),
            ),
            MeetingTranscriptionSource::OfflineLive,
        ),
        (
            true,
            event(
                "session-finished",
                "completed",
                &playback("mixed", "recording.m4a"),
            ),
            MeetingTranscriptionSource::OfflineLive,
        ),
        (
            true,
            event(
                "session-finished",
                "completed",
                &playback("microphone", "recording.m4a"),
            ),
            MeetingTranscriptionSource::OnlineLive,
        ),
        (
            true,
            event(
                "session-finished",
                "completed",
                &playback("microphone", "recording.wav"),
            ),
            MeetingTranscriptionSource::OfflineLive,
        ),
        (
            true,
            event(
                "session-finished",
                "completed",
                &playback(
                    "microphone",
                    &output.join("recording.m4a").display().to_string(),
                ),
            ),
            MeetingTranscriptionSource::OfflineLive,
        ),
        (
            true,
            event(
                "session-finished",
                "completed",
                &playback("microphone", "../outside.m4a"),
            ),
            MeetingTranscriptionSource::OfflineLive,
        ),
        (
            true,
            event(
                "session-finished",
                "completed",
                &playback("microphone", "recording.tmp.m4a"),
            ),
            MeetingTranscriptionSource::OfflineLive,
        ),
    ];

    for (process_succeeded, stdout, source) in cases {
        let error = select_finished_live_recording(
            process_succeeded,
            stdout.as_bytes(),
            "session-finished",
            source,
            &output,
        )
        .unwrap_err();
        assert_eq!(error.code(), "meeting_live_finish_failed");
    }

    assert!(outside.is_file());
}

#[test]
fn finish_live_selector_rejects_symlinked_playback_artifacts_inside_or_outside_the_session() {
    #[cfg(unix)]
    use std::os::unix::fs::symlink as symlink_file;
    #[cfg(windows)]
    use std::os::windows::fs::symlink_file;

    let fixture = fixture();
    let output = fixture.config.root().join("session-finished");
    let inside = output.join("inside-target.m4a");
    let outside = fixture.config.root().join("outside.m4a");
    fs::create_dir_all(&output).unwrap();
    fs::write(&inside, "m4a").unwrap();
    fs::write(&outside, "outside m4a").unwrap();
    let recording = output.join("recording.m4a");

    for target in [&inside, &outside] {
        symlink_file(target, &recording).unwrap();
        let stdout = r#"{"kind":"live.finished","sessionId":"session-finished","state":"completed","manifestPath":"artifacts.json","artifacts":[{"role":"playback","source":"microphone","path":"recording.m4a"}]}"#.to_string();
        let error = select_finished_live_recording(
            true,
            stdout.as_bytes(),
            "session-finished",
            MeetingTranscriptionSource::OfflineLive,
            &output,
        )
        .unwrap_err();
        assert_eq!(error.code(), "meeting_live_finish_failed");
        fs::remove_file(&recording).unwrap();
    }
}

#[test]
fn offline_live_and_audio_upload_use_distinct_commands() {
    let fixture = fixture();
    let offline = fixture
        .config
        .invocation(
            "session-2",
            &MeetingTranscriptionStartRequest {
                source: MeetingTranscriptionSource::OfflineLive,
                input_path: None,
            },
        )
        .unwrap();
    assert_eq!(offline.args[0], "listen");
    assert!(!offline.args.iter().any(|value| value == "--conference"));
    assert!(offline.args.iter().any(|value| value == "--control-stdin"));
    assert!(
        offline
            .args
            .windows(2)
            .any(|values| values == ["--session-id", "session-2"])
    );

    let upload = fixture
        .config
        .invocation(
            "session-3",
            &MeetingTranscriptionStartRequest {
                source: MeetingTranscriptionSource::AudioUpload,
                input_path: Some(fixture.audio.clone()),
            },
        )
        .unwrap();
    assert_eq!(
        &upload.args[..2],
        [
            "transcribe",
            fixture.audio.canonicalize().unwrap().to_str().unwrap()
        ]
    );
    assert!(upload.args.iter().any(|value| value == "--jsonl-events"));
    assert!(!upload.args.iter().any(|value| value == "--control-stdin"));
}

#[test]
fn existing_live_session_uses_read_only_inspection_and_cross_process_continue_commands() {
    let fixture = fixture();
    let output = fixture.config.root().join("session-existing");
    fs::create_dir_all(&output).unwrap();

    let inspect = fixture
        .config
        .inspect_live_invocation("session-existing")
        .unwrap();
    assert_eq!(
        inspect.args,
        vec![
            "inspect-live",
            "--output",
            output.to_str().unwrap(),
            "--jsonl-events",
        ]
    );
    assert!(!inspect.args.iter().any(|value| value == "--config"));

    let continuation = fixture
        .config
        .continue_live_invocation("session-existing")
        .unwrap();
    assert_eq!(
        continuation.args,
        vec![
            "continue-live",
            "--output",
            output.to_str().unwrap(),
            "--config",
            fixture.config.config().to_str().unwrap(),
            "--speaker",
            "--jsonl-events",
            "--control-stdin",
        ]
    );
    assert!(
        !continuation
            .args
            .iter()
            .any(|value| value == "--conference")
    );
}

#[test]
fn existing_live_session_commands_reject_empty_traversal_and_missing_sessions() {
    let fixture = fixture();
    for session_id in ["", "../outside", "missing"] {
        assert!(fixture.config.inspect_live_invocation(session_id).is_err());
        assert!(fixture.config.continue_live_invocation(session_id).is_err());
    }
}

#[cfg(unix)]
#[tokio::test]
async fn inspects_and_continues_an_existing_live_session_in_place() {
    use std::os::unix::fs::PermissionsExt;

    let temp = tempfile::tempdir().unwrap();
    let binary = temp.path().join("fake-live-continue.sh");
    let config_path = temp.path().join("config.json");
    let root = temp.path().join("meeting-transcriptions-v1");
    let output = root.join("session-existing");
    fs::create_dir_all(&output).unwrap();
    fs::write(
        output.join("session.json"),
        r#"{"captured_end_sample":32000,"nano_completed_sequence":1,"sample_rate":16000,"schema_version":1,"session_id":"session-existing","sidecar_acked_sample":32000,"source":"offline","speaker_commit_sample":16000,"state":"capture-stopped","vad_consumed_sample":16000}"#,
    )
    .unwrap();
    fs::write(
        output.join("segments.jsonl"),
        r#"{"decoder_end_sample":16000,"decoder_start_sample":0,"end_sample":16000,"segment_id":"segment-1","sequence":1,"source":"mono","speaker":"SPK0","speaker_committed":true,"start_sample":0,"text":"退出前内容"}
"#,
    )
    .unwrap();
    fs::write(&config_path, "{}").unwrap();
    fs::write(
        &binary,
        r#"#!/bin/sh
command="$1"
if [ "$command" = "inspect-live" ]; then
  printf '%s\n' '{"kind":"live.inspection.completed","sessionId":"session-existing","source":"offline","state":"capture-stopped","sampleRate":16000,"capturedEndSample":32000,"monoCompleteSamples":32000,"microphoneCompleteSamples":null,"systemCompleteSamples":null,"recoverable":true,"errorCode":null}'
  exit 0
fi
if [ "$command" = "continue-live" ]; then
  printf '%s\n' "$@" > "$PWD/continue-args.log"
  printf '%s\n' '{"kind":"ready"}'
  while IFS= read -r line; do
    if [ "$line" = '{"schema":1,"command":"pause"}' ]; then continue; fi
    if [ "$line" = '{"schema":1,"command":"resume"}' ]; then continue; fi
    if [ "$line" = '{"schema":1,"command":"interrupt"}' ]; then exit 0; fi
  done
fi
exit 2
"#,
    )
    .unwrap();
    let mut permissions = fs::metadata(&binary).unwrap().permissions();
    permissions.set_mode(0o755);
    fs::set_permissions(&binary, permissions).unwrap();
    let config = MeetingTranscriptionConfig::new(binary, config_path, root).unwrap();
    let port = LocalBackendMeetingTranscriptionPort::new(config, test_api_state());

    let inspection = port.inspect_live("session-existing").await.unwrap();
    assert_eq!(inspection.session_id, "session-existing");
    assert_eq!(inspection.source, MeetingTranscriptionSource::OfflineLive);
    assert_eq!(inspection.captured_samples, 32_000);
    assert!(inspection.recoverable);
    let inspected = port.status().await.unwrap();
    assert_eq!(inspected.state, MeetingTranscriptionState::Aborted);
    assert_eq!(inspected.elapsed_ms, 2_000);
    assert_eq!(inspected.segments.len(), 1);
    assert_eq!(inspected.segments[0].text, "退出前内容");

    let continued = port
        .continue_live(MeetingTranscriptionContinueRequest {
            session_id: "session-existing".to_owned(),
        })
        .await
        .unwrap();
    assert_eq!(continued.session_id.as_deref(), Some("session-existing"));
    assert_eq!(continued.state, MeetingTranscriptionState::Recording);
    assert!(continued.elapsed_ms >= 2_000);
    assert_eq!(continued.segments.len(), 1);
    assert_eq!(continued.segments[0].text, "退出前内容");
    assert_eq!(
        port.pause().await.unwrap().state,
        MeetingTranscriptionState::Paused
    );
    assert_eq!(
        port.resume().await.unwrap().state,
        MeetingTranscriptionState::Recording
    );
}

#[cfg(unix)]
#[tokio::test]
async fn stale_continue_stdout_cannot_mutate_a_newer_generation() {
    use std::os::unix::fs::PermissionsExt;

    let temp = tempfile::tempdir().unwrap();
    let binary = temp.path().join("fake-stale-continue.sh");
    let config_path = temp.path().join("config.json");
    let root = temp.path().join("meeting-transcriptions-v1");
    let output = root.join("session-existing");
    fs::create_dir_all(&output).unwrap();
    fs::write(&config_path, "{}").unwrap();
    fs::write(
        output.join("session.json"),
        r#"{"captured_end_sample":16000,"sample_rate":16000,"session_id":"session-existing","source":"offline","state":"capture-stopped","vad_consumed_sample":16000}"#,
    )
    .unwrap();
    fs::write(
        output.join("segments.jsonl"),
        r#"{"segment_id":"durable-1","sequence":1,"start_sample":0,"end_sample":16000,"text":"durable","speaker":"SPK0","source":"mono"}
"#,
    )
    .unwrap();
    fs::write(
        &binary,
        r#"#!/bin/sh
command="$1"
shift
output=""
while [ "$#" -gt 0 ]; do
  if [ "$1" = "--output" ]; then output="$2"; shift 2; else shift; fi
done
if [ "$command" = "inspect-live" ]; then
  printf '%s\n' '{"kind":"live.inspection.completed","sessionId":"session-existing","source":"offline","state":"capture-stopped","sampleRate":16000,"capturedEndSample":16000,"monoCompleteSamples":16000,"microphoneCompleteSamples":null,"systemCompleteSamples":null,"recoverable":true,"errorCode":null,"failureAtMs":null}'
  exit 0
fi
count=0
if [ -f "$output/continue-count" ]; then read -r count < "$output/continue-count"; fi
count=$((count + 1))
printf '%s\n' "$count" > "$output/continue-count"
printf '%s\n' '{"kind":"ready"}'
if [ "$count" -eq 1 ]; then
  (while [ ! -f "$output/emit-stale" ]; do sleep 1; done; printf '%s\n' '{"kind":"final","segmentId":"stale","startMs":2000,"endMs":3000,"speaker":"SPK0","text":"stale"}') &
  printf '%s\n' "$!" > "$output/stale-child.pid"
else
  printf '%s\n' '{"kind":"final","segmentId":"current","startMs":1000,"endMs":2000,"speaker":"SPK0","text":"current"}'
  : > "$output/current-emitted"
fi
while IFS= read -r line; do
  if [ "$line" = '{"schema":1,"command":"interrupt"}' ]; then exit 0; fi
done
"#,
    )
    .unwrap();
    let mut permissions = fs::metadata(&binary).unwrap().permissions();
    permissions.set_mode(0o755);
    fs::set_permissions(&binary, permissions).unwrap();
    let config =
        MeetingTranscriptionConfig::new_with_stdout_line_limit(binary, config_path, root, 512)
            .unwrap();
    let port = test_port(config);
    let request = MeetingTranscriptionContinueRequest {
        session_id: "session-existing".to_owned(),
    };

    port.continue_live(request.clone()).await.unwrap();
    let stale_pid = wait_for_pid_file(&output.join("stale-child.pid")).await;
    port.interrupt_live().await.unwrap();
    port.continue_live(request).await.unwrap();
    wait_for_marker(&output.join("current-emitted")).await;
    fs::write(output.join("emit-stale"), "emit").unwrap();
    wait_for_process_exit(stale_pid).await;

    let status = port.status().await.unwrap();
    assert_eq!(status.state, MeetingTranscriptionState::Recording);
    assert!(
        status
            .segments
            .iter()
            .any(|segment| segment.text == "current")
    );
    assert!(
        status
            .segments
            .iter()
            .all(|segment| segment.text != "stale")
    );
    port.interrupt_live().await.unwrap();
}

#[cfg(unix)]
#[tokio::test]
async fn inspection_and_finish_collectors_reject_oversize_stdout_and_reap_children() {
    use std::os::unix::fs::PermissionsExt;

    let temp = tempfile::tempdir().unwrap();
    let binary = temp.path().join("fake-oversize-commands.sh");
    let config_path = temp.path().join("config.json");
    let root = temp.path().join("meeting-transcriptions-v1");
    let output = root.join("session-existing");
    fs::create_dir_all(&output).unwrap();
    fs::write(&config_path, "{}").unwrap();
    fs::write(
        output.join("recording-microphone.wav"),
        "retained recording",
    )
    .unwrap();
    fs::write(
        &binary,
        r#"#!/bin/sh
command="$1"
shift
output=""
while [ "$#" -gt 0 ]; do
  if [ "$1" = "--output" ]; then output="$2"; shift 2; else shift; fi
done
printf '%s' "$$" > "$output/$command.pid"
if [ "$command" = "listen" ]; then
  printf '%s\n' '{"kind":"ready"}'
  while IFS= read -r line; do
    if [ "$line" = '{"schema":1,"command":"interrupt"}' ]; then
      printf '%s' 'retained listener recording' > "$output/recording-microphone.wav"
      exit 0
    fi
  done
fi
sleep 60 &
printf '%s\n' "$!" > "$output/$command-child.pid"
i=0
while [ "$i" -lt 65 ]; do printf x; i=$((i + 1)); done
printf '\n'
trap 'exit 0' TERM
while true; do sleep 1; done
"#,
    )
    .unwrap();
    let mut permissions = fs::metadata(&binary).unwrap().permissions();
    permissions.set_mode(0o755);
    fs::set_permissions(&binary, permissions).unwrap();
    let config =
        MeetingTranscriptionConfig::new_with_stdout_line_limit(binary, config_path, root, 64)
            .unwrap();
    let port = LocalBackendMeetingTranscriptionPort::new(config.clone(), test_api_state());

    assert!(port.inspect_live("session-existing").await.is_err());
    let failed = port.status().await.unwrap();
    assert_eq!(failed.state, MeetingTranscriptionState::Failed);
    assert_eq!(
        failed.error_code.as_deref(),
        Some("meeting_funasr_stdout_line_too_large")
    );
    assert!(failed.recording_available);
    assert!(output.join("recording-microphone.wav").is_file());
    let inspection_child = wait_for_pid_file(&output.join("inspect-live-child.pid")).await;
    wait_for_process_exit(inspection_child).await;
    let inspection_pid = fs::read_to_string(output.join("inspect-live.pid")).unwrap();
    assert!(
        !Command::new("/bin/kill")
            .args(["-0", inspection_pid.as_str()])
            .status()
            .await
            .unwrap()
            .success()
    );

    fs::write(output.join("recording.m4a"), "retained m4a").unwrap();
    let invocation = config.finish_live_invocation(&output).unwrap();
    let error = run_finish_live_command(
        &invocation,
        "session-existing",
        MeetingTranscriptionSource::OfflineLive,
    )
    .await
    .unwrap_err();
    assert_eq!(error.code(), "meeting_funasr_stdout_line_too_large");
    assert!(output.join("recording.m4a").is_file());
    let finish_child = wait_for_pid_file(&output.join("finish-live-child.pid")).await;
    wait_for_process_exit(finish_child).await;
    let finish_pid = fs::read_to_string(output.join("finish-live.pid")).unwrap();
    assert!(
        !Command::new("/bin/kill")
            .args(["-0", finish_pid.as_str()])
            .status()
            .await
            .unwrap()
            .success()
    );

    let tracked_port = test_port(config);
    let started = tracked_port
        .start(MeetingTranscriptionStartRequest {
            source: MeetingTranscriptionSource::OfflineLive,
            input_path: None,
        })
        .await
        .unwrap();
    let tracked_output = output.parent().unwrap().join(started.session_id.unwrap());
    tracked_port.seal_live().await.unwrap();
    let tracked_failure = tokio::time::timeout(ASYNC_EVENT_TIMEOUT, async {
        loop {
            let status = tracked_port.status().await.unwrap();
            if status.state == MeetingTranscriptionState::Failed {
                break status;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("tracked finish oversize settlement");
    assert_eq!(
        tracked_failure.error_code.as_deref(),
        Some("meeting_funasr_stdout_line_too_large")
    );
    assert!(tracked_output.join("recording-microphone.wav").is_file());
    let tracked_finish_child =
        wait_for_pid_file(&tracked_output.join("finish-live-child.pid")).await;
    wait_for_process_exit(tracked_finish_child).await;
}

#[test]
fn audio_upload_rejects_relative_or_missing_files() {
    let fixture = fixture();
    for path in [
        PathBuf::from("relative.m4a"),
        fixture.config.root().join("missing.m4a"),
    ] {
        let error = fixture
            .config
            .invocation(
                "session-invalid",
                &MeetingTranscriptionStartRequest {
                    source: MeetingTranscriptionSource::AudioUpload,
                    input_path: Some(path),
                },
            )
            .unwrap_err();
        assert_eq!(error.code(), "meeting_audio_input_invalid");
    }
}

#[test]
fn parses_partial_and_final_jsonl_events() {
    assert_eq!(
        parse_stream_event(br#"{"kind":"ready"}"#),
        Some(ParsedMeetingStreamEvent::Ready)
    );
    assert_eq!(
        parse_stream_event(r#"{"kind":"partial","text":"实时草稿","speaker":"SPK2"}"#.as_bytes()),
        Some(ParsedMeetingStreamEvent::Partial {
            text: "实时草稿".into(),
            speaker: Some("SPK2".into()),
        })
    );
    assert_eq!(
        parse_stream_event(
            r#"{"kind":"final","text":"最终内容","startMs":3660,"endMs":7750}"#.as_bytes(),
        ),
        Some(ParsedMeetingStreamEvent::Final {
            segment_id: "legacy-3660-7750".into(),
            segment: MeetingTranscriptSegmentResource {
                start_ms: 3_660,
                end_ms: Some(7_750),
                speaker: None,
                text: "最终内容".into(),
            },
        })
    );
    assert_eq!(
        parse_stream_event(b"listening; press Ctrl+C to stop\n"),
        None
    );
}

#[test]
fn parses_strict_file_progress_and_completion_events() {
    assert_eq!(
        parse_stream_event(
            br#"{"protocolVersion":1,"type":"progress","id":"file-1","stage":"transcribing","processedMs":120000,"totalMs":300000,"completedSegments":8,"totalSegments":20}"#,
        ),
        Some(ParsedMeetingStreamEvent::Progress(
            catalyst_local_api::MeetingTranscriptionProgressResource {
                stage: catalyst_local_api::MeetingTranscriptionStage::Transcribing,
                processed_ms: 120_000,
                total_ms: Some(300_000),
                completed_segments: 8,
                total_segments: Some(20),
                estimated_remaining_ms: None,
            }
        ))
    );
    assert_eq!(
        parse_stream_event(
            br#"{"kind":"capture.stopped","complete":false,"finalizing":true,"recordingMicrophone":"/recording.wav","recordingSystem":null}"#,
        ),
        Some(ParsedMeetingStreamEvent::CaptureStopped)
    );
    assert_eq!(
        parse_stream_event(
            br#"{"protocolVersion":1,"type":"file.completed","id":"file-1","complete":true,"audioMs":300000,"segments":20,"outputDirectory":"/out"}"#,
        ),
        Some(ParsedMeetingStreamEvent::Completed)
    );
    assert!(parse_stream_event(
        br#"{"kind":"progress","stage":"transcribing","processedMs":300001,"totalMs":300000,"completedSegments":8,"totalSegments":20}"#,
    ).is_none());
}

#[test]
fn accepts_dual_track_speaker_labels_from_stream_events() {
    assert_eq!(
        parse_stream_event(
            r#"{"kind":"partial","text":"本地发言","speaker":"MIC-SPK2"}"#.as_bytes(),
        ),
        Some(ParsedMeetingStreamEvent::Partial {
            text: "本地发言".into(),
            speaker: Some("MIC-SPK2".into()),
        })
    );
    assert_eq!(
        parse_stream_event(
            r#"{"kind":"speaker.update","windowId":"system-1","assignments":{"system-42":"SYS-SPK3"}}"#
                .as_bytes(),
        ),
        Some(ParsedMeetingStreamEvent::SpeakerUpdate(
            [("system-42".into(), "SYS-SPK3".into())]
                .into_iter()
                .collect(),
        ))
    );
}

#[test]
fn normalizes_final_json_to_timestamp_speaker_content() {
    let output = tempfile::tempdir().unwrap();
    write_transcript(
        output.path(),
        serde_json::json!({
            "schema_version": 1,
            "complete": true,
            "audio_ms": 7750,
            "segments": [{
                "start_ms": 3660,
                "end_ms": 7750,
                "speaker": "SPK2",
                "text": "最终内容"
            }]
        }),
    );
    let report = read_final_transcript(output.path()).unwrap();
    assert_eq!(
        report.markdown,
        "[00:00:03.660 - 00:00:07.750] SPK2 最终内容\n"
    );
    assert_eq!(report.segments[0].end_ms, Some(7_750));
    assert!(report.path.ends_with("agent-transcript.md"));
    assert_eq!(fs::read_to_string(report.path).unwrap(), report.markdown);
}

#[test]
fn ignores_empty_segments_in_an_otherwise_valid_final_transcript() {
    let output = tempfile::tempdir().unwrap();
    write_transcript(
        output.path(),
        serde_json::json!({
            "schema_version": 1,
            "complete": true,
            "audio_ms": 3000,
            "segments": [
                {"start_ms":0,"end_ms":1000,"speaker":"SPK0","text":"第一段"},
                {"start_ms":1000,"end_ms":2000,"speaker":"SPK0","text":"  \n\t "},
                {"start_ms":2000,"end_ms":3000,"speaker":"SPK1","text":"第二段"}
            ]
        }),
    );

    let report = read_final_transcript(output.path()).unwrap();

    assert_eq!(report.segments.len(), 2);
    assert_eq!(report.segments[0].text, "第一段");
    assert_eq!(report.segments[1].text, "第二段");
    assert_eq!(
        report.markdown,
        concat!(
            "[00:00:00.000 - 00:00:01.000] SPK0 第一段\n",
            "[00:00:02.000 - 00:00:03.000] SPK1 第二段\n",
        )
    );
}

#[test]
fn accepts_complete_final_transcript_after_nonzero_process_exit() {
    let output = tempfile::tempdir().unwrap();
    write_transcript(
        output.path(),
        serde_json::json!({
            "schema_version": 1,
            "complete": true,
            "audio_ms": 1000,
            "segments": [{
                "start_ms": 0,
                "end_ms": 1000,
                "speaker": "SPK0",
                "text": "喂喂喂"
            }]
        }),
    );

    let report = read_final_transcript_after_exit(output.path(), false).unwrap();

    assert_eq!(report.segments[0].text, "喂喂喂");
}

#[test]
fn normalizes_dual_track_speakers_in_final_transcript() {
    let output = tempfile::tempdir().unwrap();
    write_transcript(
        output.path(),
        serde_json::json!({
            "complete": true,
            "segments": [
                {"start_ms":0,"end_ms":1000,"speaker":"MIC-SPK0","text":"本地发言"},
                {"start_ms":1100,"end_ms":2200,"speaker":"SYS-SPK0","text":"远端发言"}
            ]
        }),
    );

    let report = read_final_transcript(output.path()).unwrap();

    assert_eq!(report.segments.len(), 2);
    assert_eq!(report.segments[0].speaker.as_deref(), Some("MIC-SPK0"));
    assert_eq!(report.segments[1].speaker.as_deref(), Some("SYS-SPK0"));
    assert_eq!(
        report.markdown,
        concat!(
            "[00:00:00.000 - 00:00:01.000] MIC-SPK0 本地发言\n",
            "[00:00:01.100 - 00:00:02.200] SYS-SPK0 远端发言\n",
        )
    );
}

#[test]
fn keeps_finalized_segments_as_separate_transcript_lines() {
    let output = tempfile::tempdir().unwrap();
    write_transcript(
        output.path(),
        serde_json::json!({
            "complete": true,
            "segments": [
                {"start_ms":0,"end_ms":9040,"speaker":"SPK0","text":" 改前端 "},
                {"start_ms":9920,"end_ms":11360,"speaker":"SPK1","text":"呢"},
                {"start_ms":11640,"end_ms":17650,"speaker":"SPK0","text":"，继续改，改"},
                {"start_ms":18000,"end_ms":19000,"speaker":"SPK0","text":"，完成"}
            ]
        }),
    );

    let report = read_final_transcript(output.path()).unwrap();

    assert_eq!(report.segments.len(), 4);
    assert_eq!(report.segments[0].text, "改前端");
    assert_eq!(report.segments[1].speaker.as_deref(), Some("SPK0"));
    assert_eq!(report.segments[1].text, "呢");
    assert_eq!(report.segments[2].text, "继续改，改");
    assert_eq!(report.segments[3].text, "完成");
    assert_eq!(
        report.markdown,
        concat!(
            "[00:00:00.000 - 00:00:09.040] SPK0 改前端\n",
            "[00:00:09.920 - 00:00:11.360] SPK0 呢\n",
            "[00:00:11.640 - 00:00:17.650] SPK0 继续改，改\n",
            "[00:00:18.000 - 00:00:19.000] SPK0 完成\n",
        ),
    );
    assert_eq!(fs::read_to_string(report.path).unwrap(), report.markdown);
}

#[test]
fn keeps_real_short_speaker_turns_and_repeated_words() {
    let output = tempfile::tempdir().unwrap();
    write_transcript(
        output.path(),
        serde_json::json!({
            "complete": true,
            "segments": [
                {"start_ms":0,"end_ms":1000,"speaker":"SPK0","text":"开始"},
                {"start_ms":1100,"end_ms":2300,"speaker":"SPK1","text":"不同意见"},
                {"start_ms":2400,"end_ms":3500,"speaker":"SPK0","text":"反正反正继续"}
            ]
        }),
    );

    let report = read_final_transcript(output.path()).unwrap();
    assert_eq!(report.segments.len(), 3);
    assert_eq!(report.segments[2].text, "反正反正继续");
}

#[test]
fn keeps_same_speaker_sentences_on_separate_lines() {
    let output = tempfile::tempdir().unwrap();
    write_transcript(
        output.path(),
        serde_json::json!({
            "complete": true,
            "segments": [
                {"start_ms":0,"end_ms":1000,"speaker":"SPK0","text":"第一句"},
                {"start_ms":1100,"end_ms":2000,"speaker":"SPK0","text":"第二句"}
            ]
        }),
    );

    let report = read_final_transcript(output.path()).unwrap();
    assert_eq!(report.segments.len(), 2);
    assert_eq!(report.segments[0].text, "第一句");
    assert_eq!(report.segments[1].text, "第二句");
}

#[test]
fn preserves_raw_transcript_json_when_writing_normalized_markdown() {
    let output = tempfile::tempdir().unwrap();
    let raw = serde_json::json!({
        "complete": true,
        "segments": [
            {"start_ms":0,"end_ms":1000,"speaker":"SPK0","text":"，原始内容"}
        ]
    });
    write_transcript(output.path(), raw.clone());

    read_final_transcript(output.path()).unwrap();

    let persisted: serde_json::Value =
        serde_json::from_slice(&fs::read(output.path().join("transcript.json")).unwrap()).unwrap();
    assert_eq!(persisted, raw);
}

#[test]
fn fills_an_unlabelled_short_segment_from_the_nearest_speaker() {
    let output = tempfile::tempdir().unwrap();
    write_transcript(
        output.path(),
        serde_json::json!({
            "complete": true,
            "segments": [
                {"start_ms":7280,"end_ms":9000,"speaker":"SPK0","text":"什么呢"},
                {"start_ms":12840,"end_ms":13740,"speaker":"","text":"对吧"}
            ]
        }),
    );

    let report = read_final_transcript(output.path()).unwrap();
    assert_eq!(
        report.markdown,
        concat!(
            "[00:00:07.280 - 00:00:09.000] SPK0 什么呢\n",
            "[00:00:12.840 - 00:00:13.740] SPK0 对吧\n",
        )
    );
    assert_eq!(report.segments[0].speaker.as_deref(), Some("SPK0"));
    assert_eq!(report.segments[1].speaker.as_deref(), Some("SPK0"));
}

#[test]
fn rejects_incomplete_final_transcripts() {
    let output = tempfile::tempdir().unwrap();
    write_transcript(
        output.path(),
        serde_json::json!({"complete":false,"segments":[]}),
    );
    assert!(read_final_transcript(output.path()).is_err());
}

#[test]
fn accepts_a_complete_transcript_when_no_speech_was_detected() {
    let output = tempfile::tempdir().unwrap();
    write_transcript(
        output.path(),
        serde_json::json!({"complete":true,"segments":[]}),
    );

    let report = read_final_transcript(output.path()).unwrap();
    assert!(report.segments.is_empty());
    assert!(report.markdown.is_empty());
    assert_eq!(fs::read_to_string(report.path).unwrap(), "");
}

fn write_transcript(output: &Path, value: serde_json::Value) {
    fs::write(
        output.join("transcript.json"),
        serde_json::to_vec(&value).unwrap(),
    )
    .unwrap();
}

#[cfg(unix)]
struct FailOnceTerminator {
    child_calls: AtomicUsize,
}

#[cfg(unix)]
impl MeetingProcessTerminator for FailOnceTerminator {
    fn terminate_child<'a>(&'a self, child: &'a mut Child) -> TerminationFuture<'a> {
        Box::pin(async move {
            if self.child_calls.fetch_add(1, Ordering::SeqCst) == 0 {
                return Err(io::Error::other("injected termination failure"));
            }
            child.kill().await
        })
    }

    fn terminate_pid(&self, _pid: u32) -> TerminationFuture<'_> {
        Box::pin(async { Err(io::Error::other("unexpected PID termination")) })
    }
}

#[cfg(unix)]
struct BlockingTerminator {
    child_calls: AtomicUsize,
    entered: Notify,
    release: Notify,
}

#[cfg(unix)]
struct FailAfterReapTerminator {
    child_calls: AtomicUsize,
    pid_calls: AtomicUsize,
}

#[cfg(unix)]
impl MeetingProcessTerminator for FailAfterReapTerminator {
    fn terminate_child<'a>(&'a self, child: &'a mut Child) -> TerminationFuture<'a> {
        Box::pin(async move {
            self.child_calls.fetch_add(1, Ordering::SeqCst);
            child.kill().await?;
            Err(io::Error::other("injected tree termination failure"))
        })
    }

    fn terminate_pid(&self, _pid: u32) -> TerminationFuture<'_> {
        self.pid_calls.fetch_add(1, Ordering::SeqCst);
        Box::pin(async { Err(io::Error::other("injected tree cleanup failure")) })
    }
}

#[cfg(unix)]
impl MeetingProcessTerminator for BlockingTerminator {
    fn terminate_child<'a>(&'a self, child: &'a mut Child) -> TerminationFuture<'a> {
        Box::pin(async move {
            self.child_calls.fetch_add(1, Ordering::SeqCst);
            self.entered.notify_one();
            self.release.notified().await;
            child.kill().await
        })
    }

    fn terminate_pid(&self, _pid: u32) -> TerminationFuture<'_> {
        Box::pin(async { Err(io::Error::other("unexpected PID termination")) })
    }
}

#[cfg(unix)]
fn abort_fixture() -> (TempDir, MeetingTranscriptionConfig, PathBuf) {
    use std::os::unix::fs::PermissionsExt;

    let temp = tempfile::tempdir().unwrap();
    let binary = temp.path().join("fake-abort.sh");
    let config_path = temp.path().join("config.json");
    let root = temp.path().join("meeting-transcriptions-v1");
    fs::write(&config_path, "{}").unwrap();
    fs::write(
        &binary,
        "#!/bin/sh\nprintf '%s\\n' '{\"kind\":\"ready\"}'\nwhile true; do sleep 1; done\n",
    )
    .unwrap();
    let mut permissions = fs::metadata(&binary).unwrap().permissions();
    permissions.set_mode(0o755);
    fs::set_permissions(&binary, permissions).unwrap();
    let config = MeetingTranscriptionConfig::new(binary, config_path, root.clone()).unwrap();
    (temp, config, root)
}

#[cfg(unix)]
fn live_start_fixture(script: &str) -> (TempDir, MeetingTranscriptionConfig, PathBuf) {
    use std::os::unix::fs::PermissionsExt;

    let temp = tempfile::tempdir().unwrap();
    let binary = temp.path().join("fake-live-start.sh");
    let config_path = temp.path().join("config.json");
    let root = temp.path().join("meeting-transcriptions-v1");
    fs::write(&config_path, "{}").unwrap();
    fs::write(&binary, script).unwrap();
    let mut permissions = fs::metadata(&binary).unwrap().permissions();
    permissions.set_mode(0o755);
    fs::set_permissions(&binary, permissions).unwrap();
    let config = MeetingTranscriptionConfig::new(binary, config_path, root.clone()).unwrap();
    (temp, config, root)
}

#[cfg(unix)]
#[tokio::test]
async fn live_start_exiting_before_ready_fails_instead_of_staying_active() {
    let (_temp, config, root) = live_start_fixture("#!/bin/sh\nexit 2\n");
    let port = LocalBackendMeetingTranscriptionPort::new(config, test_api_state());

    let error = port
        .start(MeetingTranscriptionStartRequest {
            source: MeetingTranscriptionSource::OfflineLive,
            input_path: None,
        })
        .await
        .unwrap_err();

    assert_eq!(error.code(), "meeting_transcription_failed");
    let status = port.status().await.unwrap();
    assert_eq!(status.state, MeetingTranscriptionState::Failed);
    assert_eq!(
        status.error_code.as_deref(),
        Some("meeting_funasr_start_failed")
    );
    assert_eq!(status.elapsed_ms, 0);
    assert!(root.read_dir().unwrap().next().is_none());
}

#[cfg(unix)]
#[tokio::test]
async fn live_start_times_out_and_releases_the_empty_session() {
    let (_temp, config, root) = live_start_fixture("#!/bin/sh\nwhile true; do sleep 1; done\n");
    let port = LocalBackendMeetingTranscriptionPort::new_with_start_timeout(
        config,
        test_api_state(),
        Duration::from_millis(100),
    );

    let error = tokio::time::timeout(
        ASYNC_EVENT_TIMEOUT,
        port.start(MeetingTranscriptionStartRequest {
            source: MeetingTranscriptionSource::OfflineLive,
            input_path: None,
        }),
    )
    .await
    .expect("bounded live start")
    .unwrap_err();

    assert_eq!(error.code(), "meeting_transcription_failed");
    let status = port.status().await.unwrap();
    assert_eq!(status.state, MeetingTranscriptionState::Failed);
    assert_eq!(
        status.error_code.as_deref(),
        Some("meeting_funasr_start_timeout")
    );
    assert_eq!(status.elapsed_ms, 0);
    assert!(root.read_dir().unwrap().next().is_none());
}

#[cfg(unix)]
#[tokio::test]
async fn live_stdout_oversize_before_ready_fails_and_retains_recording_evidence() {
    let script = r#"#!/bin/sh
shift
output=""
while [ "$#" -gt 0 ]; do
  if [ "$1" = "--output" ]; then output="$2"; shift 2; else shift; fi
done
mkdir -p "$output"
printf '%s' "$$" > "$output/live.pid"
sleep 60 &
printf '%s\n' "$!" > "$output/live-child.pid"
printf '%s' 'accepted recording' > "$output/recording-microphone.wav"
i=0
while [ "$i" -lt 65 ]; do printf x; i=$((i + 1)); done
printf '\n'
exit 0
"#;
    let (_temp, config, root) = live_start_fixture(script);
    let config = MeetingTranscriptionConfig::new_with_stdout_line_limit(
        config.binary().to_path_buf(),
        config.config().to_path_buf(),
        root.clone(),
        64,
    )
    .unwrap();
    let port = LocalBackendMeetingTranscriptionPort::new(config, test_api_state());

    assert!(
        port.start(MeetingTranscriptionStartRequest {
            source: MeetingTranscriptionSource::OfflineLive,
            input_path: None,
        })
        .await
        .is_err()
    );

    let status = port.status().await.unwrap();
    assert_eq!(status.state, MeetingTranscriptionState::Failed);
    assert_eq!(
        status.error_code.as_deref(),
        Some("meeting_funasr_stdout_line_too_large")
    );
    assert!(status.recording_available);
    assert_eq!(status.recording_paths.len(), 1);
    assert!(status.recording_paths[0].is_file());
    let output = root.join(status.session_id.unwrap());
    assert!(output.is_dir());
    let live_pid = fs::read_to_string(output.join("live.pid")).unwrap();
    assert!(
        !Command::new("/bin/kill")
            .args(["-0", live_pid.as_str()])
            .status()
            .await
            .unwrap()
            .success()
    );
    let live_child = wait_for_pid_file(&output.join("live-child.pid")).await;
    wait_for_process_exit(live_child).await;
}

#[cfg(unix)]
#[tokio::test]
async fn cancelling_live_start_aborts_the_pending_request() {
    let (_temp, config, root) = live_start_fixture("#!/bin/sh\nwhile true; do sleep 1; done\n");
    let port = Arc::new(
        LocalBackendMeetingTranscriptionPort::new_with_start_timeout(
            config,
            test_api_state(),
            Duration::from_secs(5),
        ),
    );
    let start_port = port.clone();
    let start = tokio::spawn(async move {
        start_port
            .start(MeetingTranscriptionStartRequest {
                source: MeetingTranscriptionSource::OfflineLive,
                input_path: None,
            })
            .await
    });
    tokio::time::timeout(ASYNC_EVENT_TIMEOUT, async {
        loop {
            if port.status().await.unwrap().state == MeetingTranscriptionState::Starting {
                return;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("starting state");

    assert_eq!(
        port.abort().await.unwrap().state,
        MeetingTranscriptionState::Aborted
    );
    assert!(start.await.unwrap().is_err());
    assert_eq!(
        port.status().await.unwrap().state,
        MeetingTranscriptionState::Aborted
    );
    assert!(root.read_dir().unwrap().next().is_none());
}

#[cfg(unix)]
async fn wait_until_recording(port: &LocalBackendMeetingTranscriptionPort) {
    tokio::time::timeout(ASYNC_EVENT_TIMEOUT, async {
        loop {
            if port.status().await.unwrap().state == MeetingTranscriptionState::Recording {
                return;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("recording state");
}

#[cfg(unix)]
async fn wait_for_pid_file(path: &Path) -> u32 {
    tokio::time::timeout(ASYNC_EVENT_TIMEOUT, async {
        loop {
            if let Ok(value) = fs::read_to_string(path)
                && let Ok(pid) = value.trim().parse::<u32>()
            {
                return pid;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("process pid marker")
}

#[cfg(unix)]
async fn wait_for_marker(path: &Path) {
    tokio::time::timeout(ASYNC_EVENT_TIMEOUT, async {
        while !path.is_file() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("process marker");
}

#[cfg(unix)]
async fn wait_for_process_exit(pid: u32) {
    tokio::time::timeout(ASYNC_EVENT_TIMEOUT, async {
        loop {
            let alive = Command::new("/bin/kill")
                .args(["-0", &pid.to_string()])
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .status()
                .await
                .is_ok_and(|status| status.success());
            if !alive {
                return;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("process generation exit");
}

#[cfg(unix)]
#[tokio::test]
async fn failed_abort_keeps_process_ownership_and_can_be_retried() {
    let (_temp, config, root) = abort_fixture();
    let terminator = Arc::new(FailOnceTerminator {
        child_calls: AtomicUsize::new(0),
    });
    let port = Arc::new(
        LocalBackendMeetingTranscriptionPort::new_with_process_terminator(
            config,
            test_api_state(),
            terminator.clone(),
        ),
    );
    let started = port
        .start(MeetingTranscriptionStartRequest {
            source: MeetingTranscriptionSource::OfflineLive,
            input_path: None,
        })
        .await
        .unwrap();
    let session_id = started.session_id.unwrap();
    wait_until_recording(&port).await;

    assert!(port.abort().await.is_err());
    let active = port.status().await.unwrap();
    assert_eq!(active.state, MeetingTranscriptionState::Recording);
    assert_eq!(active.session_id.as_deref(), Some(session_id.as_str()));

    let aborted = port.abort().await.unwrap();
    assert_eq!(aborted.state, MeetingTranscriptionState::Aborted);
    assert_eq!(aborted.session_id.as_deref(), Some(session_id.as_str()));
    assert_eq!(terminator.child_calls.load(Ordering::SeqCst), 2);
    assert!(!root.join(&session_id).exists());
}

#[cfg(unix)]
#[tokio::test]
async fn concurrent_abort_has_exactly_one_process_owner() {
    let (_temp, config, _root) = abort_fixture();
    let terminator = Arc::new(BlockingTerminator {
        child_calls: AtomicUsize::new(0),
        entered: Notify::new(),
        release: Notify::new(),
    });
    let port = Arc::new(
        LocalBackendMeetingTranscriptionPort::new_with_process_terminator(
            config,
            test_api_state(),
            terminator.clone(),
        ),
    );
    port.start(MeetingTranscriptionStartRequest {
        source: MeetingTranscriptionSource::OfflineLive,
        input_path: None,
    })
    .await
    .unwrap();
    wait_until_recording(&port).await;

    let first_port = port.clone();
    let first_abort = tokio::spawn(async move { first_port.abort().await });
    terminator.entered.notified().await;
    let second = port.abort().await.unwrap_err();
    assert_eq!(second.code(), "meeting_transcription_active");
    assert_eq!(terminator.child_calls.load(Ordering::SeqCst), 1);

    terminator.release.notify_one();
    assert_eq!(
        first_abort.await.unwrap().unwrap().state,
        MeetingTranscriptionState::Aborted,
    );
    assert_eq!(terminator.child_calls.load(Ordering::SeqCst), 1);
}

#[cfg(unix)]
#[tokio::test]
async fn failed_shutdown_cleanup_is_bounded_and_keeps_admission_closed() {
    let (_temp, config, _root) = abort_fixture();
    let terminator = Arc::new(FailAfterReapTerminator {
        child_calls: AtomicUsize::new(0),
        pid_calls: AtomicUsize::new(0),
    });
    let port = LocalBackendMeetingTranscriptionPort::new_with_process_terminator(
        config,
        test_api_state(),
        terminator.clone(),
    );
    port.start(MeetingTranscriptionStartRequest {
        source: MeetingTranscriptionSource::OfflineLive,
        input_path: None,
    })
    .await
    .unwrap();
    wait_until_recording(&port).await;

    tokio::time::timeout(Duration::from_secs(3), port.shutdown())
        .await
        .expect("shutdown cleanup must be bounded");
    let replacement = port
        .start(MeetingTranscriptionStartRequest {
            source: MeetingTranscriptionSource::OfflineLive,
            input_path: None,
        })
        .await
        .unwrap_err();

    assert_eq!(replacement.code(), "meeting_transcription_active");
    assert_eq!(terminator.child_calls.load(Ordering::SeqCst), 1);
    assert_eq!(terminator.pid_calls.load(Ordering::SeqCst), 1);
}

#[cfg(unix)]
#[tokio::test]
async fn failed_stdout_oversize_cleanup_quarantines_the_generation() {
    let script = r#"#!/bin/sh
printf '%s\n' '{"kind":"ready"}'
sleep 1
i=0
while [ "$i" -lt 65 ]; do printf x; i=$((i + 1)); done
printf '\n'
while true; do sleep 1; done
"#;
    let (_temp, config, root) = live_start_fixture(script);
    let config = MeetingTranscriptionConfig::new_with_stdout_line_limit(
        config.binary().to_path_buf(),
        config.config().to_path_buf(),
        root,
        64,
    )
    .unwrap();
    let terminator = Arc::new(FailAfterReapTerminator {
        child_calls: AtomicUsize::new(0),
        pid_calls: AtomicUsize::new(0),
    });
    let port = LocalBackendMeetingTranscriptionPort::new_with_process_terminator(
        config,
        test_api_state(),
        terminator.clone(),
    );
    port.start(MeetingTranscriptionStartRequest {
        source: MeetingTranscriptionSource::OfflineLive,
        input_path: None,
    })
    .await
    .unwrap();

    let failed = tokio::time::timeout(ASYNC_EVENT_TIMEOUT, async {
        loop {
            let status = port.status().await.unwrap();
            if status.state == MeetingTranscriptionState::Failed {
                break status;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("oversize failure settlement");
    let replacement = port
        .start(MeetingTranscriptionStartRequest {
            source: MeetingTranscriptionSource::OfflineLive,
            input_path: None,
        })
        .await
        .unwrap_err();

    assert_eq!(
        failed.error_code.as_deref(),
        Some("meeting_funasr_stdout_line_too_large")
    );
    assert_eq!(replacement.code(), "meeting_transcription_active");
    assert_eq!(terminator.child_calls.load(Ordering::SeqCst), 1);
    assert_eq!(terminator.pid_calls.load(Ordering::SeqCst), 1);
}

#[cfg(unix)]
#[tokio::test]
async fn live_stream_normalizes_stable_prefix() {
    use std::os::unix::fs::PermissionsExt;

    let temp = tempfile::tempdir().unwrap();
    let binary = temp.path().join("fake-stream.sh");
    let config_path = temp.path().join("config.json");
    fs::write(&config_path, "{}").unwrap();
    fs::write(
        &binary,
        r#"#!/bin/sh
printf '%s\n' '{"kind":"ready"}'
printf '%s\n' '{"kind":"final","startMs":0,"endMs":1000,"speaker":"SPK0","text":"开始"}'
printf '%s\n' '{"kind":"final","startMs":1100,"endMs":2000,"speaker":"SPK1","text":"呢"}'
printf '%s\n' '{"kind":"final","startMs":2100,"endMs":3000,"speaker":"SPK0","text":"，继续"}'
printf '%s\n' '{"kind":"partial","speaker":"SPK0","text":"当前草稿"}'
trap 'exit 0' INT
while true; do sleep 1; done
"#,
    )
    .unwrap();
    let mut permissions = fs::metadata(&binary).unwrap().permissions();
    permissions.set_mode(0o755);
    fs::set_permissions(&binary, permissions).unwrap();
    let port = test_port(
        MeetingTranscriptionConfig::new(
            binary,
            config_path,
            temp.path().join("meeting-transcriptions-v1"),
        )
        .unwrap(),
    );

    port.start(MeetingTranscriptionStartRequest {
        source: MeetingTranscriptionSource::OfflineLive,
        input_path: None,
    })
    .await
    .unwrap();
    let status = tokio::time::timeout(ASYNC_EVENT_TIMEOUT, async {
        loop {
            let status = port.status().await.unwrap();
            if status
                .segments
                .last()
                .is_some_and(|segment| segment.end_ms.is_none())
            {
                break status;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("streamed stable prefix and partial");

    assert_eq!(status.segments.len(), 4);
    assert_eq!(
        status.segments[0],
        MeetingTranscriptSegmentResource {
            start_ms: 0,
            end_ms: Some(1_000),
            speaker: Some("SPK0".into()),
            text: "开始".into(),
        }
    );
    assert_eq!(status.segments[1].speaker.as_deref(), Some("SPK0"));
    assert_eq!(status.segments[1].text, "呢");
    assert_eq!(status.segments[2].text, "继续");
    assert_eq!(status.segments[3].speaker.as_deref(), Some("SPK0"));
    assert_eq!(status.segments[3].text, "当前草稿");
    assert_eq!(status.segments[3].end_ms, None);

    port.shutdown().await;
}

#[cfg(unix)]
#[tokio::test]
async fn bounded_stdout_retains_only_the_latest_live_transcript_window() {
    use std::os::unix::fs::PermissionsExt;

    let temp = tempfile::tempdir().unwrap();
    let binary = temp.path().join("fake-many-segments.sh");
    let config_path = temp.path().join("config.json");
    fs::write(&config_path, "{}").unwrap();
    fs::write(
        &binary,
        r#"#!/bin/sh
printf '%s\n' '{"kind":"ready"}'
i=0
while [ "$i" -lt 250 ]; do
  end=$((i + 1))
  printf '{"kind":"final","segmentId":"segment-%s","startMs":%s,"endMs":%s,"speaker":"SPK0","text":"segment-%s"}\n' "$i" "$i" "$end" "$i"
  i=$end
done
while IFS= read -r line; do
  if [ "$line" = '{"schema":1,"command":"interrupt"}' ]; then exit 0; fi
done
"#,
    )
    .unwrap();
    let mut permissions = fs::metadata(&binary).unwrap().permissions();
    permissions.set_mode(0o755);
    fs::set_permissions(&binary, permissions).unwrap();
    let config = MeetingTranscriptionConfig::new_with_stdout_line_limit(
        binary,
        config_path,
        temp.path().join("meeting-transcriptions-v1"),
        160,
    )
    .unwrap();
    let port = test_port(config);

    port.start(MeetingTranscriptionStartRequest {
        source: MeetingTranscriptionSource::OfflineLive,
        input_path: None,
    })
    .await
    .unwrap();
    let status = tokio::time::timeout(ASYNC_EVENT_TIMEOUT, async {
        loop {
            let status = port.status().await.unwrap();
            if status.segments.len() == 200
                && status
                    .segments
                    .last()
                    .is_some_and(|segment| segment.text == "segment-249")
            {
                break status;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("latest legal segment window retained");

    assert_eq!(status.segments.len(), 200);
    assert_eq!(status.segments.first().unwrap().text, "segment-50");
    assert_eq!(status.segments.last().unwrap().text, "segment-249");
    port.interrupt_live().await.unwrap();
}

#[cfg(unix)]
#[tokio::test]
async fn live_stop_waits_for_final_report_and_rejects_a_second_session() {
    use std::os::unix::fs::PermissionsExt;

    let temp = tempfile::tempdir().unwrap();
    let binary = temp.path().join("fake-funasr.sh");
    let config_path = temp.path().join("config.json");
    fs::write(&config_path, "{}").unwrap();
    fs::write(
        &binary,
        r#"#!/bin/sh
output=""
while [ "$#" -gt 0 ]; do
  if [ "$1" = "--output" ]; then output="$2"; shift 2; else shift; fi
done
finish() {
  mkdir -p "$output"
  printf '%s' 'recording' > "$output/recording-microphone.wav"
  printf '%s\n' '{"kind":"capture.stopped","complete":false,"finalizing":true,"recordingMicrophone":"recording-microphone.wav","recordingSystem":null}'
  printf '%s\n' '{"kind":"progress","stage":"transcribing","processedMs":1000,"totalMs":5000,"completedSegments":2,"totalSegments":10}'
  sleep 1
  printf '%s' '{"complete":true,"segments":[{"start_ms":3660,"end_ms":7750,"speaker":"SPK1","text":"最终内容"}]}' > "$output/transcript.json"
  exit 0
}
printf '%s\n' '{"kind":"ready"}'
printf '%s\n' '{"kind":"partial","text":"实时内容","speaker":"SPK1"}'
while IFS= read -r line; do
  if [ "$line" = '{"schema":1,"command":"stop"}' ]; then finish; fi
done
"#,
    )
    .unwrap();
    let mut permissions = fs::metadata(&binary).unwrap().permissions();
    permissions.set_mode(0o755);
    fs::set_permissions(&binary, permissions).unwrap();

    let config = MeetingTranscriptionConfig::new(
        binary,
        config_path,
        temp.path().join("meeting-transcriptions-v1"),
    )
    .unwrap();
    let token = CapabilityToken::generate().unwrap();
    let journal = EventJournal::new("service-1", 32);
    let mut events = journal.subscribe();
    let state = ApiState::new(
        RequestAuthenticator::new(token, ["http://tauri.localhost"]),
        BootstrapSnapshot::new("service-1", ProductState::Ready, 36),
        ProductSnapshot::new(
            1,
            ProductState::Ready,
            AccountSnapshot::active(),
            RuntimeSnapshot::ready(36),
        ),
        journal,
    );
    let port = Arc::new(LocalBackendMeetingTranscriptionPort::new(config, state));
    let request = MeetingTranscriptionStartRequest {
        source: MeetingTranscriptionSource::OfflineLive,
        input_path: None,
    };
    let started = port.start(request.clone()).await.unwrap();
    assert_eq!(started.state, MeetingTranscriptionState::Recording);
    assert_eq!(
        port.start(request).await.unwrap_err().code(),
        "meeting_transcription_active"
    );

    tokio::time::timeout(ASYNC_EVENT_TIMEOUT, async {
        loop {
            if !port.status().await.unwrap().segments.is_empty() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("streamed segment");
    assert_eq!(
        port.status().await.unwrap().segments[0].speaker.as_deref(),
        Some("SPK1")
    );

    let stopping = port.stop().await.unwrap();
    assert_eq!(stopping.state, MeetingTranscriptionState::Stopping);
    let transcribing = tokio::time::timeout(ASYNC_EVENT_TIMEOUT, async {
        loop {
            let status = port.status().await.unwrap();
            if status.state == MeetingTranscriptionState::Transcribing
                && status
                    .progress
                    .as_ref()
                    .is_some_and(|value| value.completed_segments == 2)
            {
                break status;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("post-meeting transcription progress");
    assert!(transcribing.recording_available);
    assert_eq!(transcribing.segments[0].text, "实时内容");
    let completed = tokio::time::timeout(ASYNC_EVENT_TIMEOUT, async {
        loop {
            let status = port.status().await.unwrap();
            if status.state == MeetingTranscriptionState::Completed {
                break status;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("background finalization");
    assert_eq!(completed.state, MeetingTranscriptionState::Completed);
    assert_eq!(completed.segments[0].speaker.as_deref(), Some("SPK1"));
    assert!(
        completed
            .transcript_path
            .as_deref()
            .unwrap()
            .ends_with("agent-transcript.md")
    );

    let mut states = Vec::new();
    while let Ok(Ok(event)) = tokio::time::timeout(Duration::from_millis(10), events.recv()).await {
        let value = serde_json::to_value(event).unwrap();
        if value["kind"] == "meetingTranscription.updated" {
            states.push(value["payload"]["state"].as_str().unwrap().to_owned());
        }
    }
    assert!(states.starts_with(&["starting".into(), "recording".into()]));
    assert!(states.contains(&"stopping".into()));
    assert_eq!(states.last().map(String::as_str), Some("completed"));
}

#[cfg(unix)]
fn normal_live_finish_fixture() -> (TempDir, MeetingTranscriptionConfig, PathBuf) {
    use std::os::unix::fs::PermissionsExt;

    let temp = tempfile::tempdir().unwrap();
    let binary = temp.path().join("fake-normal-finish-live.sh");
    let config_path = temp.path().join("config.json");
    let root = temp.path().join("meeting-transcriptions-v1");
    fs::write(&config_path, "{}").unwrap();
    fs::write(
        &binary,
        r#"#!/bin/sh
command="$1"
shift
output=""
while [ "$#" -gt 0 ]; do
  if [ "$1" = "--output" ]; then output="$2"; shift 2; else shift; fi
done
mkdir -p "$output"
printf '%s\n' "$command" >> "$output/commands.log"
if [ "$command" = "finish-live" ]; then
  session_id=$(basename "$output")
  if [ -f "$output/block-finish" ]; then
    printf '%s' "$$" > "$output/finish.pid"
    : > "$output/finish-started"
    trap 'exit 0' TERM
    while [ ! -f "$output/release-finish" ]; do sleep 1; done
  fi
  if [ -f "$output/fail-finish" ]; then
    printf '%s' 'temporary microphone wav' > "$output/recording-microphone.wav"
    printf '%s' 'temporary system wav' > "$output/recording-system.wav"
    exit 4
  fi
  printf '%s' 'recording' > "$output/recording.m4a"
  printf '%s\n' '{"captured_end_sample":16000,"nano_completed_sequence":1,"sample_rate":16000,"schema_version":1,"session_id":"listen","sidecar_acked_sample":16000,"source":"offline","speaker_commit_sample":16000,"state":"completed","vad_consumed_sample":16000}' > "$output/session.json"
  printf '%s\n' "{\"kind\":\"live.finished\",\"sessionId\":\"$session_id\",\"state\":\"completed\",\"manifestPath\":\"artifacts.json\",\"artifacts\":[{\"role\":\"playback\",\"source\":\"microphone\",\"path\":\"recording.m4a\"}]}"
  exit 0
fi
printf '%s\n' '{"kind":"ready"}'
while IFS= read -r line; do
  if [ "$line" = '{"schema":1,"command":"interrupt"}' ]; then
    printf '%s' 'durable pcm' > "$output/audio.pcm"
    printf '%s\n' '{"decoder_end_sample":16000,"decoder_start_sample":0,"end_sample":16000,"segment_id":"segment-1","sequence":1,"source":"mono","speaker":"SPK0","speaker_committed":true,"start_sample":0,"text":"现场内容"}' > "$output/segments.jsonl"
    printf '%s\n' '{"captured_end_sample":16000,"nano_completed_sequence":1,"sample_rate":16000,"schema_version":1,"session_id":"listen","sidecar_acked_sample":16000,"source":"offline","speaker_commit_sample":16000,"state":"capture-stopped","vad_consumed_sample":16000}' > "$output/session.json"
    exit 0
  fi
done
"#,
    )
    .unwrap();
    let mut permissions = fs::metadata(&binary).unwrap().permissions();
    permissions.set_mode(0o755);
    fs::set_permissions(&binary, permissions).unwrap();
    let config = MeetingTranscriptionConfig::new(binary, config_path, root.clone()).unwrap();
    (temp, config, root)
}

#[cfg(unix)]
struct RecordingPidTerminator {
    pids: StdMutex<Vec<u32>>,
}

#[cfg(unix)]
impl MeetingProcessTerminator for RecordingPidTerminator {
    fn terminate_child<'a>(&'a self, _child: &'a mut Child) -> TerminationFuture<'a> {
        Box::pin(async { Err(io::Error::other("unexpected child termination")) })
    }

    fn terminate_pid(&self, pid: u32) -> TerminationFuture<'_> {
        self.pids.lock().unwrap().push(pid);
        Box::pin(async move {
            let status = Command::new("/bin/kill")
                .arg("-KILL")
                .arg(format!("-{pid}"))
                .status()
                .await?;
            status
                .success()
                .then_some(())
                .ok_or_else(|| io::Error::other("finish termination failed"))
        })
    }
}

#[cfg(unix)]
#[tokio::test]
async fn cleanup_live_removes_a_completed_session_and_resets_the_resource() {
    use std::os::unix::fs::PermissionsExt;

    let temp = tempfile::tempdir().unwrap();
    let binary = temp.path().join("fake-finish-live.sh");
    let config_path = temp.path().join("config.json");
    let root = temp.path().join("meeting-transcriptions-v1");
    fs::write(&config_path, "{}").unwrap();
    fs::write(
        &binary,
        r#"#!/bin/sh
command="$1"
shift
output=""
while [ "$#" -gt 0 ]; do
  if [ "$1" = "--output" ]; then output="$2"; shift 2; else shift; fi
done
mkdir -p "$output"
printf '%s\n' "$command" >> "$output/commands.log"
if [ "$command" = "finish-live" ]; then
  session_id=$(basename "$output")
  if [ -f "$output/fail-finish" ]; then
    printf '%s' 'temporary microphone wav' > "$output/recording-microphone.wav"
    printf '%s' 'temporary system wav' > "$output/recording-system.wav"
    exit 4
  fi
  printf '%s' 'recording' > "$output/recording.m4a"
  printf '%s\n' '{"captured_end_sample":16000,"nano_completed_sequence":1,"sample_rate":16000,"schema_version":1,"session_id":"listen","sidecar_acked_sample":16000,"source":"offline","speaker_commit_sample":16000,"state":"completed","vad_consumed_sample":16000}' > "$output/session.json"
  printf '%s\n' "{\"kind\":\"live.finished\",\"sessionId\":\"$session_id\",\"state\":\"completed\",\"manifestPath\":\"artifacts.json\",\"artifacts\":[{\"role\":\"playback\",\"source\":\"microphone\",\"path\":\"recording.m4a\"}]}"
  exit 0
fi
printf '%s\n' '{"kind":"ready"}'
printf '%s\n' '{"kind":"final","segmentId":"segment-1","startMs":0,"endMs":1000,"speaker":"SPK0","text":"现场内容"}'
while IFS= read -r line; do
  if [ "$line" = '{"schema":1,"command":"interrupt"}' ]; then
    printf '%s' 'durable pcm' > "$output/audio.pcm"
    printf '%s\n' '{"decoder_end_sample":16000,"decoder_start_sample":0,"end_sample":16000,"segment_id":"segment-1","sequence":1,"source":"mono","speaker":"SPK0","speaker_committed":true,"start_sample":0,"text":"现场内容"}' > "$output/segments.jsonl"
    printf '%s\n' '{"captured_end_sample":32000,"nano_completed_sequence":1,"sample_rate":16000,"schema_version":1,"session_id":"listen","sidecar_acked_sample":16000,"source":"offline","speaker_commit_sample":16000,"state":"capture-stopped","vad_consumed_sample":16000}' > "$output/session.json"
    printf '%s' '{"complete":false,"segments":[]}' > "$output/draft-transcript.json"
    exit 0
  fi
done
"#,
    )
    .unwrap();
    let mut permissions = fs::metadata(&binary).unwrap().permissions();
    permissions.set_mode(0o755);
    fs::set_permissions(&binary, permissions).unwrap();
    let port =
        test_port(MeetingTranscriptionConfig::new(binary, config_path, root.clone()).unwrap());

    port.start(MeetingTranscriptionStartRequest {
        source: MeetingTranscriptionSource::OfflineLive,
        input_path: None,
    })
    .await
    .unwrap();
    wait_until_recording(&port).await;

    let sealing = port.seal_live().await.unwrap();
    assert_eq!(sealing.state, MeetingTranscriptionState::Stopping);
    let completed = tokio::time::timeout(ASYNC_EVENT_TIMEOUT, async {
        loop {
            let status = port.status().await.unwrap();
            if matches!(
                status.state,
                MeetingTranscriptionState::Completed | MeetingTranscriptionState::Failed
            ) {
                break status;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("live seal completion");

    assert_eq!(completed.state, MeetingTranscriptionState::Completed);
    assert_eq!(completed.recording_paths.len(), 1);
    assert_eq!(
        completed.recording_paths[0]
            .file_name()
            .and_then(|name| name.to_str()),
        Some("recording.m4a")
    );
    assert!(completed.recording_available);
    assert_eq!(completed.transcript_path, None);
    assert_eq!(
        completed
            .segments
            .iter()
            .map(|segment| segment.text.as_str())
            .collect::<Vec<_>>(),
        ["现场内容"]
    );
    assert!(completed.progress.is_none());
    assert_eq!(
        fs::read_to_string(
            completed.recording_paths[0]
                .parent()
                .unwrap()
                .join("commands.log")
        )
        .unwrap(),
        "listen\nfinish-live\n"
    );
    let session_id = completed.session_id.as_deref().unwrap();
    let session_path = root.join(session_id);
    assert!(session_path.is_dir());

    port.cleanup_live(session_id).await.unwrap();

    assert!(!session_path.exists());
    assert_eq!(
        port.status().await.unwrap(),
        catalyst_local_api::MeetingTranscriptionResource::idle()
    );
    port.cleanup_live(session_id).await.unwrap();

    let restarted = port
        .start(MeetingTranscriptionStartRequest {
            source: MeetingTranscriptionSource::OfflineLive,
            input_path: None,
        })
        .await
        .unwrap();
    let failed_session_id = restarted.session_id.unwrap();
    wait_until_recording(&port).await;
    fs::write(root.join(&failed_session_id).join("fail-finish"), "fail").unwrap();
    port.seal_live().await.unwrap();
    let failed = tokio::time::timeout(ASYNC_EVENT_TIMEOUT, async {
        loop {
            let status = port.status().await.unwrap();
            if status.state == MeetingTranscriptionState::Failed {
                break status;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("live finish failure");
    assert_eq!(
        failed.error_code.as_deref(),
        Some("meeting_live_finish_failed")
    );
    assert!(failed.recording_paths.is_empty());
    assert!(!failed.recording_available);
    assert!(
        root.join(&failed_session_id)
            .join("recording-microphone.wav")
            .is_file()
    );
    assert!(root.join(&failed_session_id).is_dir());
}

#[cfg(unix)]
#[tokio::test]
async fn concurrent_live_stops_share_one_finish_live_finalizer() {
    let (_temp, config, root) = normal_live_finish_fixture();
    let port = test_port(config);
    let started = port
        .start(MeetingTranscriptionStartRequest {
            source: MeetingTranscriptionSource::OfflineLive,
            input_path: None,
        })
        .await
        .unwrap();
    let session_id = started.session_id.unwrap();
    wait_until_recording(&port).await;
    let output = root.join(&session_id);
    fs::write(output.join("block-finish"), "block").unwrap();

    let first_port = Arc::clone(&port);
    let first_stop = tokio::spawn(async move { first_port.seal_live().await });
    tokio::time::timeout(ASYNC_EVENT_TIMEOUT, async {
        loop {
            if port.status().await.unwrap().state == MeetingTranscriptionState::Stopping {
                return;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("first Stop settlement");

    let second = port.seal_live().await.unwrap_err();
    assert_eq!(second.code(), "meeting_transcription_request_invalid");
    assert_eq!(
        first_stop.await.unwrap().unwrap().state,
        MeetingTranscriptionState::Stopping
    );
    tokio::time::timeout(ASYNC_EVENT_TIMEOUT, async {
        loop {
            if output.join("finish-started").is_file() {
                return;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("finish-live start");
    assert_eq!(
        fs::read_to_string(output.join("commands.log")).unwrap(),
        "listen\nfinish-live\n"
    );

    fs::write(output.join("release-finish"), "release").unwrap();
    tokio::time::timeout(ASYNC_EVENT_TIMEOUT, async {
        loop {
            if port.status().await.unwrap().state == MeetingTranscriptionState::Completed {
                return;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("finish-live completion");
}

#[cfg(unix)]
#[tokio::test]
async fn normal_finish_registers_its_pid_before_shutdown() {
    let (_temp, config, root) = normal_live_finish_fixture();
    let terminator = Arc::new(RecordingPidTerminator {
        pids: StdMutex::new(Vec::new()),
    });
    let port = Arc::new(
        LocalBackendMeetingTranscriptionPort::new_with_process_terminator(
            config,
            test_api_state(),
            terminator.clone(),
        ),
    );
    let started = port
        .start(MeetingTranscriptionStartRequest {
            source: MeetingTranscriptionSource::OfflineLive,
            input_path: None,
        })
        .await
        .unwrap();
    let output = root.join(started.session_id.unwrap());
    wait_until_recording(&port).await;
    fs::write(output.join("block-finish"), "block").unwrap();
    port.seal_live().await.unwrap();
    tokio::time::timeout(ASYNC_EVENT_TIMEOUT, async {
        loop {
            if output.join("finish-started").is_file() {
                return;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("finish-live start");
    let expected_pid = fs::read_to_string(output.join("finish.pid"))
        .unwrap()
        .parse::<u32>()
        .unwrap();

    tokio::time::timeout(ASYNC_EVENT_TIMEOUT, port.shutdown())
        .await
        .expect("finish-live shutdown must release its process owner");
    assert!(terminator.pids.lock().unwrap().contains(&expected_pid));
}

#[cfg(unix)]
#[tokio::test]
async fn invalid_finish_invocation_settles_the_owned_live_session() {
    let (_temp, config, root) = normal_live_finish_fixture();
    let port = test_port(config);
    let started = port
        .start(MeetingTranscriptionStartRequest {
            source: MeetingTranscriptionSource::OfflineLive,
            input_path: None,
        })
        .await
        .unwrap();
    let output = root.join(started.session_id.unwrap());
    wait_until_recording(&port).await;
    fs::remove_dir_all(&output).unwrap();

    assert!(port.seal_live().await.is_err());
    let failed = port.status().await.unwrap();
    assert_eq!(failed.state, MeetingTranscriptionState::Failed);
    assert_eq!(
        failed.error_code.as_deref(),
        Some("meeting_live_finish_failed")
    );
    assert!(failed.recording_paths.is_empty());
    assert!(!failed.recording_available);
}

#[cfg(unix)]
#[tokio::test]
async fn failed_normal_stop_interrupt_hides_temporary_wavs_and_releases_listener() {
    use std::os::unix::fs::PermissionsExt;

    let temp = tempfile::tempdir().unwrap();
    let binary = temp.path().join("fake-interrupt-failure.sh");
    let config_path = temp.path().join("config.json");
    let root = temp.path().join("meeting-transcriptions-v1");
    fs::write(&config_path, "{}").unwrap();
    fs::write(
        &binary,
        r#"#!/bin/sh
output=""
while [ "$#" -gt 0 ]; do
  if [ "$1" = "--output" ]; then output="$2"; shift 2; else shift; fi
done
mkdir -p "$output"
printf '%s' "$$" > "$output/listener.pid"
printf '%s' 'temporary microphone wav' > "$output/recording-microphone.wav"
printf '%s' 'temporary system wav' > "$output/recording-system.wav"
printf '%s\n' '{"kind":"ready"}'
exec 0<&-
while true; do sleep 1; done
"#,
    )
    .unwrap();
    let mut permissions = fs::metadata(&binary).unwrap().permissions();
    permissions.set_mode(0o755);
    fs::set_permissions(&binary, permissions).unwrap();
    let port =
        test_port(MeetingTranscriptionConfig::new(binary, config_path, root.clone()).unwrap());

    let started = port
        .start(MeetingTranscriptionStartRequest {
            source: MeetingTranscriptionSource::OfflineLive,
            input_path: None,
        })
        .await
        .unwrap();
    let output = root.join(started.session_id.unwrap());
    wait_until_recording(&port).await;
    let listener_pid = fs::read_to_string(output.join("listener.pid"))
        .unwrap()
        .parse::<u32>()
        .unwrap();

    assert!(port.seal_live().await.is_err());
    let failed = port.status().await.unwrap();
    assert_eq!(failed.state, MeetingTranscriptionState::Failed);
    assert_eq!(
        failed.error_code.as_deref(),
        Some("meeting_live_finish_failed")
    );
    assert!(failed.recording_paths.is_empty());
    assert!(!failed.recording_available);
    assert!(output.join("recording-microphone.wav").is_file());
    assert!(output.join("recording-system.wav").is_file());
    assert!(output.is_dir());
    tokio::time::timeout(ASYNC_EVENT_TIMEOUT, async {
        loop {
            if !Command::new("/bin/kill")
                .args(["-0", &listener_pid.to_string()])
                .status()
                .await
                .unwrap()
                .success()
            {
                return;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("listener release");
}

#[cfg(unix)]
#[tokio::test]
async fn cleanup_live_rejects_invalid_symlinked_and_active_sessions() {
    use std::os::unix::fs::{PermissionsExt, symlink};

    let temp = tempfile::tempdir().unwrap();
    let binary = temp.path().join("fake-active-live.sh");
    let config_path = temp.path().join("config.json");
    let root = temp.path().join("meeting-transcriptions-v1");
    let outside = temp.path().join("outside");
    fs::write(&config_path, "{}").unwrap();
    fs::create_dir(&outside).unwrap();
    fs::write(outside.join("keep.txt"), "keep").unwrap();
    fs::write(
        &binary,
        r#"#!/bin/sh
output=""
while [ "$#" -gt 0 ]; do
  if [ "$1" = "--output" ]; then output="$2"; shift 2; else shift; fi
done
mkdir -p "$output"
printf '%s\n' '{"kind":"ready"}'
while IFS= read -r line; do
  if [ "$line" = '{"schema":1,"command":"interrupt"}' ]; then exit 0; fi
done
"#,
    )
    .unwrap();
    let mut permissions = fs::metadata(&binary).unwrap().permissions();
    permissions.set_mode(0o755);
    fs::set_permissions(&binary, permissions).unwrap();
    fs::create_dir_all(&root).unwrap();
    symlink(&outside, root.join("symlinked")).unwrap();
    let port =
        test_port(MeetingTranscriptionConfig::new(binary, config_path, root.clone()).unwrap());

    for session_id in ["", "../outside", "symlinked"] {
        assert!(port.cleanup_live(session_id).await.is_err());
    }
    assert!(outside.join("keep.txt").is_file());

    let started = port
        .start(MeetingTranscriptionStartRequest {
            source: MeetingTranscriptionSource::OfflineLive,
            input_path: None,
        })
        .await
        .unwrap();
    assert_eq!(started.state, MeetingTranscriptionState::Recording);
    let session_id = started.session_id.as_deref().unwrap();
    assert!(port.cleanup_live(session_id).await.is_err());
    assert!(root.join(session_id).is_dir());
    port.interrupt_live().await.unwrap();
}

#[cfg(unix)]
#[tokio::test]
async fn cancelling_post_meeting_transcription_preserves_the_recording() {
    use std::os::unix::fs::PermissionsExt;

    let temp = tempfile::tempdir().unwrap();
    let binary = temp.path().join("fake-finalizing.sh");
    let config_path = temp.path().join("config.json");
    let root = temp.path().join("meeting-transcriptions-v1");
    fs::write(&config_path, "{}").unwrap();
    fs::write(
        &binary,
        r#"#!/bin/sh
output=""
while [ "$#" -gt 0 ]; do
  if [ "$1" = "--output" ]; then output="$2"; shift 2; else shift; fi
done
finish() {
  mkdir -p "$output"
  printf '%s' 'recording' > "$output/recording-microphone.wav"
  printf '%s\n' '{"kind":"capture.stopped","complete":false,"finalizing":true,"recordingMicrophone":"recording-microphone.wav","recordingSystem":null}'
  printf '%s\n' '{"kind":"progress","stage":"transcribing","processedMs":1000,"totalMs":5000,"completedSegments":2,"totalSegments":10}'
  trap 'exit 0' TERM
  while true; do sleep 1; done
}
trap finish INT
printf '%s\n' '{"kind":"ready"}'
while IFS= read -r command; do
  case "$command" in
    *'"command":"stop"'*) finish ;;
  esac
done
"#,
    )
    .unwrap();
    let mut permissions = fs::metadata(&binary).unwrap().permissions();
    permissions.set_mode(0o755);
    fs::set_permissions(&binary, permissions).unwrap();
    let port =
        test_port(MeetingTranscriptionConfig::new(binary, config_path, root.clone()).unwrap());

    let started = port
        .start(MeetingTranscriptionStartRequest {
            source: MeetingTranscriptionSource::OfflineLive,
            input_path: None,
        })
        .await
        .unwrap();
    let session_id = started.session_id.unwrap();
    wait_until_recording(&port).await;
    port.stop().await.unwrap();
    tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            if port.status().await.unwrap().state == MeetingTranscriptionState::Transcribing {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("entered post-meeting transcription");

    let aborted = port.abort().await.unwrap();
    assert_eq!(aborted.state, MeetingTranscriptionState::Aborted);
    assert!(aborted.recording_available);
    assert_eq!(
        aborted.error_code.as_deref(),
        Some("meeting_transcription_cancelled")
    );
    assert!(
        root.join(session_id)
            .join("recording-microphone.wav")
            .is_file()
    );
}

#[cfg(unix)]
#[tokio::test]
async fn audio_upload_completes_without_a_stop_request() {
    use std::os::unix::fs::PermissionsExt;

    let temp = tempfile::tempdir().unwrap();
    let binary = temp.path().join("fake-upload.sh");
    let config_path = temp.path().join("config.json");
    let audio = temp.path().join("meeting.m4a");
    fs::write(&config_path, "{}").unwrap();
    fs::write(&audio, "audio").unwrap();
    fs::write(
        &binary,
        r#"#!/bin/sh
output=""
while [ "$#" -gt 0 ]; do
  if [ "$1" = "--output" ]; then output="$2"; shift 2; else shift; fi
done
printf '%s\n' '{"protocolVersion":1,"type":"progress","id":"file-1","stage":"transcribing","processedMs":1000,"totalMs":5000,"completedSegments":2,"totalSegments":10}'
sleep 1
mkdir -p "$output"
printf '%s' '{"complete":true,"segments":[{"start_ms":0,"end_ms":1000,"speaker":"SPK0","text":"上传内容"}]}' > "$output/transcript.json"
exit 0
"#,
    )
    .unwrap();
    let mut permissions = fs::metadata(&binary).unwrap().permissions();
    permissions.set_mode(0o755);
    fs::set_permissions(&binary, permissions).unwrap();
    let port = test_port(
        MeetingTranscriptionConfig::new(
            binary,
            config_path,
            temp.path().join("meeting-transcriptions-v1"),
        )
        .unwrap(),
    );

    let started = port
        .start(MeetingTranscriptionStartRequest {
            source: MeetingTranscriptionSource::AudioUpload,
            input_path: Some(audio.clone()),
        })
        .await
        .unwrap();
    assert_eq!(started.state, MeetingTranscriptionState::Transcribing);
    assert_eq!(started.input_name.as_deref(), Some("meeting.m4a"));
    let progressing = tokio::time::timeout(ASYNC_EVENT_TIMEOUT, async {
        loop {
            let status = port.status().await.unwrap();
            if status
                .progress
                .as_ref()
                .is_some_and(|value| value.completed_segments == 2)
            {
                break status;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("upload progress");
    assert_eq!(progressing.progress.unwrap().processed_ms, 1_000);
    assert!(audio.is_file());
    let completed = tokio::time::timeout(ASYNC_EVENT_TIMEOUT, async {
        loop {
            let status = port.status().await.unwrap();
            if status.state == MeetingTranscriptionState::Completed {
                break status;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("upload completion");
    assert_eq!(completed.segments[0].text, "上传内容");
}

#[cfg(unix)]
#[tokio::test]
async fn upload_stdout_oversize_fails_only_the_child_and_retains_source_evidence() {
    use std::os::unix::fs::PermissionsExt;

    let temp = tempfile::tempdir().unwrap();
    let binary = temp.path().join("fake-upload-oversize.sh");
    let config_path = temp.path().join("config.json");
    let audio = temp.path().join("meeting.m4a");
    let root = temp.path().join("meeting-transcriptions-v1");
    fs::write(&config_path, "{}").unwrap();
    fs::write(&audio, "accepted audio source").unwrap();
    fs::write(
        &binary,
        r#"#!/bin/sh
output=""
while [ "$#" -gt 0 ]; do
  if [ "$1" = "--output" ]; then output="$2"; shift 2; else shift; fi
done
mkdir -p "$output"
printf '%s' "$$" > "$output/upload.pid"
sleep 60 &
printf '%s\n' "$!" > "$output/upload-child.pid"
printf '%s' 'retained evidence' > "$output/recording-microphone.wav"
i=0
while [ "$i" -lt 65 ]; do printf x; i=$((i + 1)); done
printf '\n'
trap 'exit 0' TERM
while true; do sleep 1; done
"#,
    )
    .unwrap();
    let mut permissions = fs::metadata(&binary).unwrap().permissions();
    permissions.set_mode(0o755);
    fs::set_permissions(&binary, permissions).unwrap();
    let config = MeetingTranscriptionConfig::new_with_stdout_line_limit(
        binary,
        config_path,
        root.clone(),
        64,
    )
    .unwrap();
    let port = test_port(config);

    let started = port
        .start(MeetingTranscriptionStartRequest {
            source: MeetingTranscriptionSource::AudioUpload,
            input_path: Some(audio.clone()),
        })
        .await
        .unwrap();
    let session_id = started.session_id.unwrap();
    let failed = tokio::time::timeout(ASYNC_EVENT_TIMEOUT, async {
        loop {
            let status = port.status().await.unwrap();
            if status.state == MeetingTranscriptionState::Failed {
                break status;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("oversize upload settlement");

    assert_eq!(
        failed.error_code.as_deref(),
        Some("meeting_funasr_stdout_line_too_large")
    );
    assert!(failed.recording_available);
    assert!(audio.is_file());
    assert!(
        root.join(&session_id)
            .join("recording-microphone.wav")
            .is_file()
    );
    let upload_pid = fs::read_to_string(root.join(&session_id).join("upload.pid")).unwrap();
    tokio::time::timeout(ASYNC_EVENT_TIMEOUT, async {
        loop {
            if !Command::new("/bin/kill")
                .args(["-0", upload_pid.as_str()])
                .status()
                .await
                .unwrap()
                .success()
            {
                return;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("oversize upload child reaped");
    let upload_child = wait_for_pid_file(&root.join(session_id).join("upload-child.pid")).await;
    wait_for_process_exit(upload_child).await;
}

#[cfg(unix)]
fn test_port(config: MeetingTranscriptionConfig) -> Arc<LocalBackendMeetingTranscriptionPort> {
    Arc::new(LocalBackendMeetingTranscriptionPort::new(
        config,
        test_api_state(),
    ))
}

#[cfg(unix)]
fn test_api_state() -> ApiState {
    let token = CapabilityToken::generate().unwrap();
    ApiState::new(
        RequestAuthenticator::new(token, ["http://tauri.localhost"]),
        BootstrapSnapshot::new("service-1", ProductState::Ready, 36),
        ProductSnapshot::new(
            1,
            ProductState::Ready,
            AccountSnapshot::active(),
            RuntimeSnapshot::ready(36),
        ),
        EventJournal::new("service-1", 32),
    )
}

#[cfg(unix)]
#[tokio::test]
async fn missing_final_report_marks_the_session_failed() {
    use std::os::unix::fs::PermissionsExt;

    let temp = tempfile::tempdir().unwrap();
    let binary = temp.path().join("fake-missing-report.sh");
    let config_path = temp.path().join("config.json");
    fs::write(&config_path, "{}").unwrap();
    fs::write(
        &binary,
        "#!/bin/sh\nprintf '%s\\n' '{\"kind\":\"ready\"}'\nwhile IFS= read -r command; do case \"$command\" in *'\"command\":\"stop\"'*) exit 0 ;; esac; done\n",
    )
    .unwrap();
    let mut permissions = fs::metadata(&binary).unwrap().permissions();
    permissions.set_mode(0o755);
    fs::set_permissions(&binary, permissions).unwrap();
    let port = test_port(
        MeetingTranscriptionConfig::new(
            binary,
            config_path,
            temp.path().join("meeting-transcriptions-v1"),
        )
        .unwrap(),
    );
    port.start(MeetingTranscriptionStartRequest {
        source: MeetingTranscriptionSource::OfflineLive,
        input_path: None,
    })
    .await
    .unwrap();
    assert_eq!(
        port.stop().await.unwrap().state,
        MeetingTranscriptionState::Stopping
    );
    let status = tokio::time::timeout(ASYNC_EVENT_TIMEOUT, async {
        loop {
            let status = port.status().await.unwrap();
            if status.state == MeetingTranscriptionState::Failed {
                break status;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("background failure");
    assert_eq!(status.state, MeetingTranscriptionState::Failed);
    assert!(status.error_code.as_deref().is_some_and(|code| {
        code == "meeting_transcript_invalid" || code == "meeting_funasr_exit_failed"
    }));
}
