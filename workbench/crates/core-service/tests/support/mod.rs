use std::fs;
use std::path::PathBuf;
use std::sync::{Mutex, MutexGuard};

use catalyst_local_api::{
    MeetingTranscriptSegmentResource, MeetingTranscriptionPort, MeetingTranscriptionPortFuture,
    MeetingTranscriptionResource, MeetingTranscriptionSource, MeetingTranscriptionStartRequest,
    MeetingTranscriptionState,
};

#[derive(Default)]
pub struct CompletedAudioTranscription {
    starts: Mutex<Vec<PathBuf>>,
}

impl CompletedAudioTranscription {
    pub fn start_count(&self) -> usize {
        lock(&self.starts).len()
    }
}

impl MeetingTranscriptionPort for CompletedAudioTranscription {
    fn status(&self) -> MeetingTranscriptionPortFuture<'_, MeetingTranscriptionResource> {
        Box::pin(async { Ok(MeetingTranscriptionResource::idle()) })
    }

    fn start(
        &self,
        request: MeetingTranscriptionStartRequest,
    ) -> MeetingTranscriptionPortFuture<'_, MeetingTranscriptionResource> {
        Box::pin(async move {
            let path = request.input_path.unwrap();
            lock(&self.starts).push(path.clone());
            let (start_ms, end_ms, speaker, text) = if fs::read(&path).unwrap() == b"system" {
                (1_000, 1_500, "SYS", "系统先说")
            } else {
                (2_000, 2_500, "MIC", "麦克风后说")
            };
            Ok(MeetingTranscriptionResource {
                session_id: Some(format!("session-{}", lock(&self.starts).len())),
                source: Some(MeetingTranscriptionSource::AudioUpload),
                state: MeetingTranscriptionState::Completed,
                segments: vec![MeetingTranscriptSegmentResource {
                    start_ms,
                    end_ms: Some(end_ms),
                    speaker: Some(speaker.to_owned()),
                    text: text.to_owned(),
                }],
                transcript_path: Some(path.with_extension("does-not-exist")),
                ..MeetingTranscriptionResource::default()
            })
        })
    }

    fn stop(&self) -> MeetingTranscriptionPortFuture<'_, MeetingTranscriptionResource> {
        Box::pin(async { Ok(MeetingTranscriptionResource::idle()) })
    }

    fn cleanup_live(&self, _session_id: &str) -> MeetingTranscriptionPortFuture<'_, ()> {
        Box::pin(async { Ok(()) })
    }
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}
