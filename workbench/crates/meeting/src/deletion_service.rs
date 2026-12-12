use std::path::PathBuf;

use crate::paths::{record_delete_root, record_root};
use crate::{MeetingDetail, MeetingError, MeetingId, MeetingRecord, MeetingService};

impl MeetingService {
    pub fn meeting_by_id(
        &self,
        meeting_id: &MeetingId,
    ) -> Result<Option<MeetingRecord>, MeetingError> {
        self.store.meeting_by_id(meeting_id)
    }

    pub fn permanently_delete(
        &mut self,
        account_id: &str,
        meeting_id: &MeetingId,
    ) -> Result<MeetingDetail, MeetingError> {
        let detail = self.store.detail(account_id, meeting_id)?;
        self.store.permanently_delete(account_id, meeting_id)?;
        Ok(detail)
    }

    pub fn record_directory(&self, meeting_id: &MeetingId) -> PathBuf {
        record_root(&self.root, meeting_id)
    }

    pub fn record_delete_directory(&self, meeting_id: &MeetingId) -> PathBuf {
        record_delete_root(&self.root, meeting_id)
    }
}
