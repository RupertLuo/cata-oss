use std::fs;
use std::io::ErrorKind;

use catalyst_local_api::{MeetingTranscriptionPortError, MeetingTranscriptionResource};

use super::{
    LocalBackendMeetingTranscriptionPort, ManagedSession, active_state, publish, valid_session_id,
};

impl LocalBackendMeetingTranscriptionPort {
    pub(super) async fn cleanup_live_session(
        &self,
        session_id: &str,
    ) -> Result<(), MeetingTranscriptionPortError> {
        if !valid_session_id(session_id) {
            return Err(MeetingTranscriptionPortError::invalid_request());
        }
        let session_path = self.config.root.join(session_id);
        if session_path.parent() != Some(self.config.root.as_path()) {
            return Err(MeetingTranscriptionPortError::invalid_request());
        }

        let mut shared = self.shared.lock().await;
        let matches_current = shared.resource.session_id.as_deref() == Some(session_id);
        if matches_current && (active_state(shared.resource.state) || shared.child.is_some()) {
            return Err(MeetingTranscriptionPortError::active());
        }

        match fs::symlink_metadata(&session_path) {
            Ok(metadata) if metadata.file_type().is_symlink() || !metadata.is_dir() => {
                return Err(MeetingTranscriptionPortError::invalid_request());
            }
            Ok(_) => fs::remove_dir_all(&session_path)
                .map_err(|_| MeetingTranscriptionPortError::failed())?,
            Err(error) if error.kind() == ErrorKind::NotFound => {}
            Err(_) => return Err(MeetingTranscriptionPortError::failed()),
        }

        if matches_current {
            let admission_open = shared.admission_open;
            *shared = ManagedSession::default();
            shared.admission_open = admission_open;
            let idle = MeetingTranscriptionResource::idle();
            drop(shared);
            publish(&self.api_state, &idle);
        }
        Ok(())
    }
}
