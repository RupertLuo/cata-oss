#![cfg(unix)]

use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use catalyst_core_service::{
    LocalBackendMeetingTranscriptionPort, MeetingProcessTerminator, MeetingTranscriptionConfig,
    TerminationFuture,
};
use catalyst_local_api::{
    AccountSnapshot, ApiState, BootstrapSnapshot, CapabilityToken, EventJournal,
    MeetingTranscriptionContinueRequest, MeetingTranscriptionPort, MeetingTranscriptionSource,
    MeetingTranscriptionStartRequest, MeetingTranscriptionState, ProductSnapshot, ProductState,
    RequestAuthenticator, RuntimeSnapshot,
};
use tempfile::TempDir;
use tokio::process::{Child, Command};

struct CompletedLiveFixture {
    _temp: TempDir,
    config: MeetingTranscriptionConfig,
    output: PathBuf,
}

#[tokio::test]
async fn completed_durable_session_runs_one_m4a_finish() {
    let fixture = completed_live_fixture(false);
    let port = LocalBackendMeetingTranscriptionPort::new(fixture.config, test_api_state());

    let completed = port
        .finalize_live(MeetingTranscriptionContinueRequest {
            session_id: "session-completed".to_owned(),
        })
        .await
        .unwrap();

    assert_eq!(completed.state, MeetingTranscriptionState::Completed);
    assert_eq!(completed.session_id.as_deref(), Some("session-completed"));
    assert_eq!(completed.recording_paths.len(), 1);
    assert_eq!(
        completed.recording_paths[0]
            .file_name()
            .and_then(|name| name.to_str()),
        Some("recording.m4a")
    );
    assert!(completed.recording_available);
    assert_eq!(
        fs::read_to_string(fixture.output.join("commands.log")).unwrap(),
        "inspect-live\nfinish-live\n"
    );
}

#[tokio::test]
async fn completed_session_with_stale_wav_finishes_without_wav_artifacts() {
    let fixture = completed_live_fixture(true);
    let port = LocalBackendMeetingTranscriptionPort::new(fixture.config, test_api_state());

    let completed = port
        .finalize_live(MeetingTranscriptionContinueRequest {
            session_id: "session-completed".to_owned(),
        })
        .await
        .unwrap();

    assert_eq!(completed.state, MeetingTranscriptionState::Completed);
    assert_eq!(completed.recording_paths.len(), 1);
    assert_eq!(
        completed.recording_paths[0]
            .file_name()
            .and_then(|name| name.to_str()),
        Some("recording.m4a")
    );
    assert!(!fixture.output.join("recording-microphone.wav").exists());
    assert_eq!(
        fs::read_to_string(fixture.output.join("commands.log")).unwrap(),
        "inspect-live\nfinish-live\n"
    );
}

#[tokio::test]
async fn completed_durable_session_saves_m4a_when_transcript_is_invalid() {
    let fixture = completed_live_fixture(false);
    fs::write(
        fixture.output.join("segments.jsonl"),
        r#"{"decoder_end_sample":32000,"decoder_start_sample":0,"end_sample":32000,"segment_id":"segment-1","sequence":1,"source":"mono","speaker":"SPK0","speaker_committed":true,"start_sample":0,"text":""}
"#,
    )
    .unwrap();
    let port = LocalBackendMeetingTranscriptionPort::new(fixture.config, test_api_state());

    let completed = port
        .finalize_live(MeetingTranscriptionContinueRequest {
            session_id: "session-completed".to_owned(),
        })
        .await
        .unwrap();

    assert_eq!(completed.state, MeetingTranscriptionState::Completed);
    assert_eq!(completed.recording_paths.len(), 1);
    assert!(completed.recording_available);
    assert_eq!(
        fs::read_to_string(fixture.output.join("commands.log")).unwrap(),
        "inspect-live\nfinish-live\n"
    );
}

#[tokio::test]
async fn normal_stop_saves_m4a_after_nonzero_listener_exit() {
    let fixture = completed_live_fixture(false);
    fs::write(
        fixture.output.parent().unwrap().join("listener-exit-code"),
        "4",
    )
    .unwrap();
    let port = LocalBackendMeetingTranscriptionPort::new(fixture.config, test_api_state());

    let started = port
        .start(MeetingTranscriptionStartRequest {
            source: MeetingTranscriptionSource::OfflineLive,
            input_path: None,
        })
        .await
        .unwrap();
    assert_eq!(started.state, MeetingTranscriptionState::Recording);
    assert_eq!(
        port.seal_live().await.unwrap().state,
        MeetingTranscriptionState::Stopping
    );

    let completed = tokio::time::timeout(Duration::from_secs(5), async {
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
    .unwrap();

    assert_eq!(completed.state, MeetingTranscriptionState::Completed);
    assert_eq!(completed.recording_paths.len(), 1);
    assert_eq!(
        completed.recording_paths[0]
            .file_name()
            .and_then(|name| name.to_str()),
        Some("recording.m4a")
    );
    assert!(completed.recording_available);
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
}

/// Known flaky: passes in isolation but occasionally fails under full workspace
/// parallel execution (resource/timing contention with the mock process terminator).
/// Re-run in isolation: `cargo test -p catalyst-core-service --test meeting_live_seal_recovery hung_listener_is_terminated_and_durable_pcm_is_finished`
#[tokio::test]
async fn hung_listener_is_terminated_and_durable_pcm_is_finished() {
    let fixture = completed_live_fixture(false);
    fs::write(fixture.output.parent().unwrap().join("listener-hang"), "1").unwrap();
    let terminator = Arc::new(RecordingTreeTerminator::default());
    let port = LocalBackendMeetingTranscriptionPort::new_with_process_terminator_and_timeouts(
        fixture.config,
        test_api_state(),
        terminator.clone(),
        Duration::from_secs(1),
        Duration::from_millis(50),
        Duration::from_secs(1),
    );

    let started = port
        .start(MeetingTranscriptionStartRequest {
            source: MeetingTranscriptionSource::OfflineLive,
            input_path: None,
        })
        .await
        .unwrap();
    assert_eq!(started.state, MeetingTranscriptionState::Recording);
    assert_eq!(
        port.seal_live().await.unwrap().state,
        MeetingTranscriptionState::Stopping
    );

    let completed = tokio::time::timeout(Duration::from_secs(5), async {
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
    .unwrap();

    assert_eq!(completed.state, MeetingTranscriptionState::Completed);
    assert_eq!(completed.recording_paths.len(), 1);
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
    assert!(terminator.child_calls.lock().unwrap().is_empty());
    assert_eq!(terminator.pid_calls.lock().unwrap().len(), 1);
}

#[derive(Default)]
struct RecordingTreeTerminator {
    child_calls: Mutex<Vec<u32>>,
    pid_calls: Mutex<Vec<u32>>,
}

impl MeetingProcessTerminator for RecordingTreeTerminator {
    fn terminate_child<'a>(&'a self, child: &'a mut Child) -> TerminationFuture<'a> {
        self.child_calls
            .lock()
            .unwrap()
            .push(child.id().unwrap_or_default());
        Box::pin(async { Err(std::io::Error::other("direct child termination is unsafe")) })
    }

    fn terminate_pid(&self, pid: u32) -> TerminationFuture<'_> {
        self.pid_calls.lock().unwrap().push(pid);
        Box::pin(async move {
            let status = Command::new("/bin/kill")
                .args(["-TERM", &pid.to_string()])
                .status()
                .await?;
            status
                .success()
                .then_some(())
                .ok_or_else(|| std::io::Error::other("listener tree termination failed"))
        })
    }
}

fn completed_live_fixture(already_sealed: bool) -> CompletedLiveFixture {
    let temp = tempfile::tempdir().unwrap();
    let binary = temp.path().join("fake-completed-live.sh");
    let config_path = temp.path().join("config.json");
    let root = temp.path().join("meeting-transcriptions-v1");
    let output = root.join("session-completed");
    fs::create_dir_all(&output).unwrap();
    fs::write(&config_path, "{}").unwrap();
    fs::write(
        output.join("session.json"),
        r#"{"captured_end_sample":32000,"nano_completed_sequence":1,"sample_rate":16000,"schema_version":1,"session_id":"session-completed","sidecar_acked_sample":32000,"source":"offline","speaker_commit_sample":32000,"state":"completed","vad_consumed_sample":32000}"#,
    )
    .unwrap();
    fs::write(output.join("audio.pcm"), "durable pcm").unwrap();
    fs::write(
        output.join("segments.jsonl"),
        r#"{"decoder_end_sample":32000,"decoder_start_sample":0,"end_sample":32000,"segment_id":"segment-1","sequence":1,"source":"mono","speaker":"SPK0","speaker_committed":true,"start_sample":0,"text":"完整内容"}
"#,
    )
    .unwrap();
    if already_sealed {
        fs::write(output.join("recording-microphone.wav"), "recording").unwrap();
    }
    fs::write(
        &binary,
        r#"#!/bin/sh
command="$1"
shift
output=""
m4a=0
while [ "$#" -gt 0 ]; do
  case "$1" in
    --output) output="$2"; shift 2 ;;
    --m4a) m4a=1; shift ;;
    *) shift ;;
  esac
done
printf '%s\n' "$command" >> "$output/commands.log"
if [ "$command" = "listen" ]; then
  printf '%s\n' '{"kind":"ready"}'
  while IFS= read -r line; do
    if [ "$line" = '{"schema":1,"command":"interrupt"}' ]; then
      session_id=$(basename "$output")
      printf '%s' 'durable pcm' > "$output/audio.pcm"
      printf '%s\n' '{"decoder_end_sample":16000,"decoder_start_sample":0,"end_sample":16000,"segment_id":"segment-1","sequence":1,"source":"mono","speaker":"SPK0","speaker_committed":true,"start_sample":0,"text":""}' > "$output/segments.jsonl"
      printf '%s\n' "{\"captured_end_sample\":16000,\"nano_completed_sequence\":1,\"sample_rate\":16000,\"schema_version\":1,\"session_id\":\"$session_id\",\"sidecar_acked_sample\":16000,\"source\":\"offline\",\"speaker_commit_sample\":16000,\"state\":\"capture-stopped\",\"vad_consumed_sample\":16000}" > "$output/session.json"
      if [ -f "$output/../listener-hang" ]; then
        while :; do sleep 1; done
      fi
      if [ -f "$output/../listener-exit-code" ]; then
        exit "$(cat "$output/../listener-exit-code")"
      fi
      exit 0
    fi
  done
fi
if [ "$command" = "inspect-live" ]; then
  printf '%s\n' '{"kind":"live.inspection.completed","sessionId":"session-completed","source":"offline","state":"completed","sampleRate":16000,"capturedEndSample":32000,"monoCompleteSamples":32000,"microphoneCompleteSamples":null,"systemCompleteSamples":null,"recoverable":false,"errorCode":null}'
  exit 0
fi
if [ "$command" = "recover-live" ] || [ "$command" = "seal-live" ]; then
  exit 91
fi
if [ "$command" = "finish-live" ]; then
  if [ "$m4a" -ne 1 ]; then exit 92; fi
  session_id=$(basename "$output")
  rm -f "$output/recording-microphone.wav" "$output/recording-system.wav"
  if ! grep -q '"state":"completed"' "$output/session.json"; then
    printf '%s\n' "{\"captured_end_sample\":16000,\"nano_completed_sequence\":1,\"sample_rate\":16000,\"schema_version\":1,\"session_id\":\"$session_id\",\"sidecar_acked_sample\":16000,\"source\":\"offline\",\"speaker_commit_sample\":16000,\"state\":\"completed\",\"vad_consumed_sample\":16000}" > "$output/session.json"
  fi
  printf '%s' 'recording' > "$output/recording.m4a"
  printf '%s\n' "{\"kind\":\"live.finished\",\"sessionId\":\"$session_id\",\"state\":\"completed\",\"manifestPath\":\"artifacts.json\",\"artifacts\":[{\"role\":\"playback\",\"source\":\"microphone\",\"path\":\"recording.m4a\"}]}"
  exit 0
fi
exit 93
"#,
    )
    .unwrap();
    let mut permissions = fs::metadata(&binary).unwrap().permissions();
    permissions.set_mode(0o755);
    fs::set_permissions(&binary, permissions).unwrap();
    let config = MeetingTranscriptionConfig::new(binary, config_path, root).unwrap();
    CompletedLiveFixture {
        _temp: temp,
        config,
        output,
    }
}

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
