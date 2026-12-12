use rusqlite::OptionalExtension;

use crate::{MeetingError, MeetingId, MeetingRecord, MeetingStore};

impl MeetingStore {
    pub(crate) fn meeting_by_id(
        &self,
        meeting_id: &MeetingId,
    ) -> Result<Option<MeetingRecord>, MeetingError> {
        let account_id = self
            .connection
            .query_row(
                "SELECT account_id FROM meetings WHERE meeting_id = ?1",
                [meeting_id.as_str()],
                |row| row.get::<_, String>(0),
            )
            .optional()?;
        account_id
            .map(|account_id| self.meeting(&account_id, meeting_id))
            .transpose()
    }
}
