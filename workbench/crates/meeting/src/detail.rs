use crate::{
    JobRecord, LiveSessionRecord, MeetingError, MeetingId, MeetingRecord, MeetingStore,
    MinuteVersion, SourceRecord, TranscriptRecord,
};

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct MeetingDetail {
    pub meeting: MeetingRecord,
    pub live_session: Option<LiveSessionRecord>,
    pub sources: Vec<SourceRecord>,
    pub transcript: Option<TranscriptRecord>,
    pub minute_versions: Vec<MinuteVersion>,
    pub active_job: Option<JobRecord>,
}

impl MeetingStore {
    pub fn detail(
        &self,
        account_id: &str,
        meeting_id: &MeetingId,
    ) -> Result<MeetingDetail, MeetingError> {
        Ok(MeetingDetail {
            meeting: self.meeting(account_id, meeting_id)?,
            live_session: self.live_session(meeting_id)?,
            sources: self.sources(meeting_id)?,
            transcript: self.transcript(meeting_id)?,
            minute_versions: self.minute_versions(meeting_id)?,
            active_job: self.active_job(meeting_id)?,
        })
    }
}
